#!/usr/bin/env node
/**
 * retrieval-probe.mjs — deterministic retrieval comparison harness (RC0.2-T1).
 *
 * Drives the clean payload's own exported `readKnowledge()` over one or two scratch corpora with a
 * fixed query set. No model calls, no network, no session. Output is a comparison table plus
 * aggregate counts; record bodies are never printed.
 *
 * Usage:
 *   node retrieval-probe.mjs --payload <payload-dir> --corpus <dir> [--corpus <dir>] --queries <json>
 */

import { promises as fs } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

function parseArgs(argv) {
  const out = { corpora: [], queries: null, out: null };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--payload") out.payload = argv[++i];
    else if (flag === "--corpus") out.corpora.push(argv[++i]);
    else if (flag === "--queries") out.queries = argv[++i];
    else if (flag === "--out") out.out = argv[++i];
    else throw new Error(`unknown argument: ${flag}`);
  }
  if (!out.payload || !out.corpora.length || !out.queries) {
    throw new Error("--payload, at least one --corpus, and --queries are required");
  }
  return out;
}

async function loadPayload(payloadDir) {
  const modulePath = path.join(payloadDir, "adapters/pi/knowledge-capture-core.mjs");
  const mod = await import(pathToFileURL(modulePath).href);
  if (typeof mod.readKnowledge !== "function") {
    throw new Error("payload does not export readKnowledge");
  }
  return mod.readKnowledge;
}

function topIds(result, limit = 3) {
  return (result.matches ?? []).slice(0, limit).map((match) => match.id);
}

async function evaluateCorpus(readKnowledge, corpus, queries) {
  const rows = [];
  for (const entry of queries) {
    const result = await readKnowledge(
      corpus,
      { query: entry.query, limit: 8 },
      { expectedRoot: corpus },
    );
    const ids = topIds(result, 3);
    const top1 = (result.matches ?? [])[0]?.id ?? null;
    const rank = entry.expect
      ? (result.matches ?? []).findIndex((match) => match.id === entry.expect) + 1
      : 0;
    rows.push({
      query_id: entry.id,
      kind: entry.kind,
      expect: entry.expect ?? "",
      status: result.status,
      count: result.count ?? 0,
      top1: top1 ?? "",
      top3: ids.join("|"),
      expected_rank: entry.expect ? (rank === 0 ? "absent" : rank) : "",
      top1_correct: entry.expect ? (top1 === entry.expect ? "yes" : "no") : "",
      expected_in_top3: entry.expect ? (ids.includes(entry.expect) ? "yes" : "no") : "",
      negative_leak: entry.kind === "negative" ? ((result.count ?? 0) > 0 ? "yes" : "no") : "",
    });
  }
  return rows;
}

function summarise(rows) {
  const scored = rows.filter((row) => row.expect);
  return {
    top1_correct: scored.filter((row) => row.top1_correct === "yes").length,
    expected_in_top3: scored.filter((row) => row.expected_in_top3 === "yes").length,
    scored_queries: scored.length,
    ambiguous_wins: scored.filter((row) => row.kind === "adjacent" && row.top1_correct === "yes").length,
    ambiguous_total: scored.filter((row) => row.kind === "adjacent").length,
    negative_leakage: rows.filter((row) => row.negative_leak === "yes").length,
    negative_total: rows.filter((row) => row.negative_leak !== "").length,
  };
}

function toCsv(rows) {
  if (!rows.length) return "";
  const columns = Object.keys(rows[0]);
  const escape = (value) => (/[",\n]/.test(String(value)) ? `"${String(value).replace(/"/g, '""')}"` : String(value));
  return [columns.join(","), ...rows.map((row) => columns.map((column) => escape(row[column])).join(","))].join("\n") + "\n";
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const readKnowledge = await loadPayload(args.payload);
  const queries = JSON.parse(await fs.readFile(args.queries, "utf8"));
  const report = { corpora: {}, queries: queries.length };
  const allRows = [];

  for (const corpus of args.corpora) {
    const label = path.basename(corpus);
    const rows = await evaluateCorpus(readKnowledge, path.resolve(corpus), queries);
    report.corpora[label] = summarise(rows);
    for (const row of rows) allRows.push({ corpus: label, ...row });
  }

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    await fs.mkdir(path.dirname(args.out), { recursive: true });
    await fs.writeFile(args.out, toCsv(allRows), "utf8");
    await fs.writeFile(`${args.out.replace(/\.csv$/, "")}-summary.json`, json, "utf8");
  }
  process.stdout.write(json);
}

main().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
});
