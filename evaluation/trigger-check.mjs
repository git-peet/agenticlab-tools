#!/usr/bin/env node
/**
 * trigger-check.mjs — external content-free diagnostic for knowledge-record triggers.
 *
 * Reads active project records, extracts only their Use when / Load when trigger line, and reports
 * aggregate flags plus preregistered similarity thresholds. It never prints record bodies or
 * trigger text. Metrics are aggregated from existing session CSVs only.
 *
 * No dependencies. No payload code. No record writes.
 */

import { promises as fs } from "node:fs";
import path from "node:path";

const COLLISION_WARN = 0.5;
const COLLISION_HIGH = 0.75;
const SHORT_TRIGGER_MIN_WORDS = 8;

const STOPWORDS = new Set([
  "a", "an", "and", "any", "are", "as", "at", "be", "because", "before", "by",
  "can", "do", "does", "for", "from", "has", "have", "if", "in", "into", "is",
  "it", "its", "may", "need", "needs", "not", "of", "on", "or", "our", "should",
  "that", "the", "their", "them", "this", "to", "use", "used", "when", "where",
  "which", "with", "you", "your",
]);

const GENERIC_TERMS = new Set([
  "change", "changes", "code", "data", "feature", "features", "file", "files",
  "project", "task", "tasks", "test", "tests", "testing", "work", "working",
]);

function parseArgs(argv) {
  const out = {
    records: "/home/peet/Projects/AlphaProject/AgenticLab/knowledge/records",
    metricsRoot: "/home/peet/Projects/AgenticLab-v5/evaluation/experiments",
    out: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--records") out.records = argv[++i];
    else if (argv[i] === "--metrics-root") out.metricsRoot = argv[++i];
    else if (argv[i] === "--out") out.out = argv[++i];
    else throw new Error(`Unknown argument: ${argv[i]}`);
  }
  return out;
}

function stem(token) {
  let t = token;
  for (const suffix of ["ally", "ing", "ed", "es", "al"]) {
    if (t.length > suffix.length + 3 && t.endsWith(suffix)) {
      t = t.slice(0, -suffix.length);
      break;
    }
  }
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) t = t.slice(0, -1);
  if (t.length > 4 && t.endsWith("e")) t = t.slice(0, -1);
  if (t.length > 4 && t[t.length - 1] === t[t.length - 2] && !"aeiou".includes(t[t.length - 1])) {
    t = t.slice(0, -1);
  }
  if (t.length > 3 && t.endsWith("y")) t = `${t.slice(0, -1)}i`;
  return t;
}

function tokenize(text) {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((token) => token.length > 2 && !STOPWORDS.has(token))
    .map(stem);
}

function termFreq(tokens) {
  const tf = new Map();
  for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1);
  return tf;
}

function cosine(a, b) {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [term, weight] of a) {
    normA += weight * weight;
    const other = b.get(term);
    if (other) dot += weight * other;
  }
  for (const weight of b.values()) normB += weight * weight;
  if (!normA || !normB) return 0;
  return dot / Math.sqrt(normA * normB);
}

function extractFrontmatter(text) {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!match) return {};
  const result = {};
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim().replace(/^["']|["']$/g, "");
    if (key) result[key] = value;
  }
  return result;
}

function extractTrigger(text) {
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
  const match = body.match(/^\s*>?\s*(?:use when|load when)\s*[:\-]\s*(.+)$/im);
  return match ? match[1].trim() : null;
}

async function readRecords(recordsDir) {
  const files = (await fs.readdir(recordsDir)).filter((file) => file.endsWith(".md")).sort();
  const records = [];
  for (const file of files) {
    const text = await fs.readFile(path.join(recordsDir, file), "utf8");
    const frontmatter = extractFrontmatter(text);
    if (frontmatter.status && frontmatter.status !== "active") continue;
    const trigger = extractTrigger(text);
    const tokens = trigger ? tokenize(trigger) : [];
    records.push({
      id: frontmatter.id ?? path.basename(file, ".md"),
      trigger_present: Boolean(trigger),
      content_words: tokens.length,
      tokens,
    });
  }
  return records;
}

function analyzeTriggers(records) {
  const missing = [];
  const short = [];
  const broad = [];
  for (const record of records) {
    if (!record.trigger_present) missing.push({ id: record.id });
    else if (record.content_words < SHORT_TRIGGER_MIN_WORDS) {
      short.push({ id: record.id, content_words: record.content_words });
    }
    const unique = new Set(record.tokens);
    if (record.trigger_present && unique.size > 0 && [...unique].every((token) => GENERIC_TERMS.has(token))) {
      broad.push({ id: record.id });
    }
  }

  const docs = new Map(records.map((record) => [record.id, termFreq(record.tokens)]));
  const df = new Map();
  for (const tf of docs.values()) {
    for (const term of tf.keys()) df.set(term, (df.get(term) ?? 0) + 1);
  }
  const n = docs.size;
  const idf = (term) => Math.log(1 + n / (1 + (df.get(term) ?? 0)));
  const vectors = new Map();
  for (const [id, tf] of docs) {
    const vector = new Map();
    for (const [term, frequency] of tf) vector.set(term, frequency * idf(term));
    vectors.set(id, vector);
  }

  const pairs = [];
  const ids = records.map((record) => record.id);
  for (let i = 0; i < ids.length; i += 1) {
    for (let j = i + 1; j < ids.length; j += 1) {
      const score = cosine(vectors.get(ids[i]), vectors.get(ids[j]));
      if (score >= COLLISION_WARN) {
        pairs.push({ a: ids[i], b: ids[j], score: Number(score.toFixed(3)), high: score >= COLLISION_HIGH });
      }
    }
  }
  pairs.sort((left, right) => right.score - left.score);
  return {
    records_scanned: records.length,
    trigger_present: records.filter((record) => record.trigger_present).length,
    missing,
    short,
    broad,
    pairwise: {
      warn_count: pairs.length,
      high_count: pairs.filter((pair) => pair.high).length,
      pairs,
    },
  };
}

async function readCsv(file) {
  const text = await fs.readFile(file, "utf8");
  const [header, ...rows] = text.trim().split(/\r?\n/);
  const columns = header.split(",");
  return rows.map((row) => {
    const values = row.split(",");
    return Object.fromEntries(columns.map((column, index) => [column, values[index] ?? ""]));
  });
}

async function aggregateRetrieval(metricsRoot) {
  const wanted = new Set(["ALPHA-PBI2", "ALPHA-PBI3", "RC0.1-P1", "RC0.1-P1b"]);
  const byExperiment = new Map();
  const candidates = (await fs.readdir(metricsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && wanted.has(entry.name))
    .map((entry) => path.join(metricsRoot, entry.name, "metrics"));
  const dirs = [];
  for (const dir of candidates) {
    try {
      await fs.access(dir);
      dirs.push(dir);
    } catch {
      // No metrics directory for this experiment; skip it.
    }
  }

  for (const dir of dirs) {
    const files = (await fs.readdir(dir)).filter((file) => file.endsWith("-session-metrics.csv"));
    for (const file of files) {
      const rows = await readCsv(path.join(dir, file));
      for (const row of rows) {
        const experiment = row.experiment_id;
        if (!wanted.has(experiment)) continue;
        const current = byExperiment.get(experiment) ?? { calls: 0, applicable: 0, no_match: 0, runs: 0 };
        current.calls += Number(row.retrieval_calls ?? 0);
        current.applicable += Number(row.retrieval_applicable ?? 0);
        current.no_match += Number(row.retrieval_no_match ?? 0);
        current.runs += 1;
        byExperiment.set(experiment, current);
      }
    }
  }
  return Object.fromEntries([...byExperiment].sort());
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const records = await readRecords(args.records);
  const report = {
    schema: 1,
    config: {
      collision_warn: COLLISION_WARN,
      collision_high: COLLISION_HIGH,
      short_trigger_min_words: SHORT_TRIGGER_MIN_WORDS,
      generic_terms_are_explicit: true,
      output_is_content_free: true,
    },
    triggers: analyzeTriggers(records),
    retrieval: await aggregateRetrieval(args.metricsRoot),
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) await fs.writeFile(args.out, json, "utf8");
  else process.stdout.write(json);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
