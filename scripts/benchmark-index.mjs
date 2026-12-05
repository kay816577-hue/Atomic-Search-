#!/usr/bin/env node
// scripts/benchmark-index.mjs — synthetic indexing + search-latency benchmark.
//
//   SCALE=100000  node scripts/benchmark-index.mjs      # default 100k
//   SCALE=500000  node scripts/benchmark-index.mjs
//   SCALE=1000000 node scripts/benchmark-index.mjs      # needs ~6GB+ RAM budget
//   FRESH=1       ...                                  # recreate collection/db first
//   QUERIES=200   ...                                  # latency sample size
//
// Measures with REAL infrastructure (no mocks):
//   1. PG bulk-insert throughput (batched multi-row INSERTs)
//   2. Typesense bulk-import throughput (paged /documents/import)
//   3. Search latency p50/p95/p99 — cold (L1+L2 caches cleared per query)
//      and warm (L1 hit), over a realistic query mix
//   4. Index consistency (PG vs Typesense counts)
//
// Results are printed as a table AND appended to benchmark-results.md.
// Hardware/config context is printed so numbers are reproducible.

import fs from "node:fs";
import os from "node:os";
import { waitUntilReady, closePg, q } from "../src/db/pg.js";
import { runMigrations } from "../src/db/migrate.js";
import { ensureCollection, importDocs, collectionStats, getClient, currentDim } from "../src/index/typesense.js";
import { localSearch, resetL1 } from "../src/search/engine.js";
import { getRedis } from "../src/queue/queues.js";

const SCALE = Number(process.env.SCALE || 100_000);
const QUERIES = Number(process.env.QUERIES || 200);
const FRESH = process.env.FRESH === "1";
const PG_BATCH = Number(process.env.PG_BATCH || 2000);
const TS_BATCH = Number(process.env.TS_BATCH || 1000);

// ---- synthetic corpus ------------------------------------------------------
// Deterministic pseudo-random corpus (seeded LCG) so runs are comparable.
function lcg(seed) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 0x100000000;
}
const rnd = lcg(42);

const TOPICS = ["search engine", "database index", "web crawler", "ranking algorithm", "distributed systems",
  "machine learning", "information retrieval", "bm25 ranking", "vector embeddings", "postgresql",
  "typesense", "redis queue", "http protocol", "rust compiler", "javascript runtime", "kubernetes cluster",
  "data pipeline", "query optimization", "cache invalidation", "robotics control"];
const MODIFIERS = ["guide", "tutorial", "reference", "explained", "deep dive", "best practices",
  "performance analysis", "architecture", "case study", "comparison"];
const HOSTS = Array.from({ length: 500 }, (_, i) => `site${i}.example.org`);
const ADJ = ["practical", "modern", "complete", "fast", "scalable", "reliable", "open-source", "production-grade"];

function makeDoc(i) {
  const topic = TOPICS[Math.floor(rnd() * TOPICS.length)];
  const mod = MODIFIERS[Math.floor(rnd() * MODIFIERS.length)];
  const adj = ADJ[Math.floor(rnd() * ADJ.length)];
  const host = HOSTS[Math.floor(rnd() * HOSTS.length)];
  const url = `https://${host}/${topic.replace(/\s+/g, "-")}/${mod}-${i}`;
  const title = `${adj} ${topic} ${mod} (part ${i % 97})`;
  // Body text ~700 chars: realistic snippet sizes for the search field cap.
  const para = (n) =>
    `This ${adj} ${mod} about ${topic} covers concept ${n} in depth with examples and measured results. `;
  const text = Array.from({ length: 12 }, (_, n) => para(n + 1)).join("") +
    `Chapter ${i % 50}: scaling ${topic} beyond ${(i % 100) * 1000} documents per node.`;
  return {
    url,
    host,
    title,
    description: `A ${adj} ${mod} covering ${topic} end to end.`,
    text,
    word_count: text.split(/\s+/).length,
    published_at: Date.now() - Math.floor(rnd() * 400) * 86400000,
  };
}

const QUERY_MIX = () => {
  const t1 = TOPICS[Math.floor(rnd() * TOPICS.length)];
  const t2 = TOPICS[Math.floor(rnd() * TOPICS.length)];
  const r = rnd();
  if (r < 0.4) return t1;
  if (r < 0.7) return `${t1} ${MODIFIERS[Math.floor(rnd() * MODIFIERS.length)]}`;
  if (r < 0.9) return `${t1} vs ${t2}`;
  return `${ADJ[Math.floor(rnd() * ADJ.length)]} ${t1}`;
};

function pct(sorted, p) {
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
}
function stats(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    n: arr.length,
    p50: Math.round(pct(s, 0.5) * 100) / 100,
    p95: Math.round(pct(s, 0.95) * 100) / 100,
    p99: Math.round(pct(s, 0.99) * 100) / 100,
    mean: Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100,
    max: Math.round(s[s.length - 1] * 100) / 100,
  };
}

async function main() {
  console.log("Atomic Search benchmark");
  console.log(`  scale=${SCALE.toLocaleString()} queries=${QUERIES} fresh=${FRESH}`);
  console.log(`  node=${process.version} cpus=${os.cpus().length} mem=${(os.totalmem() / 1e9).toFixed(1)}GB free=${(os.freemem() / 1e9).toFixed(1)}GB`);
  console.log(`  platform=${os.platform()} ${os.arch()}`);

  if (!(await waitUntilReady({ timeoutMs: 20000 }))) throw new Error("PostgreSQL unreachable");
  await runMigrations();
  const tsClient = getClient();
  try { await tsClient.health.retrieve(); } catch { throw new Error("Typesense unreachable"); }

  if (FRESH) {
    console.log("\n[1/5] fresh run: truncating pages…");
    await q(`TRUNCATE index_outbox, pages, urls, crawl_events`);
    try { await tsClient.collections("pages").delete(); } catch { /* ignore */ }
  }
  await ensureCollection();
  console.log(`collection ready (dim=${currentDim()})`);

  const existing = await q(`SELECT count(*)::int AS n FROM pages`);
  const already = existing.rows[0].n;

  // ---- 1/5: PG bulk insert --------------------------------------------------
  console.log(`\n[1/5] PostgreSQL bulk insert (${SCALE.toLocaleString()} docs, batch=${PG_BATCH})…`);
  const t0 = Date.now();
  let inserted = 0;
  const batchStart = already;
  const urlRows = [];
  const pageRows = [];
  for (let i = 0; i < SCALE; i++) {
    const doc = makeDoc(batchStart + i);
    const docId = `bm${(batchStart + i).toString(36)}${Math.floor(rnd() * 1e6).toString(36)}`;
    urlRows.push({ url: doc.url, host: doc.host });
    pageRows.push({
      url: doc.url, doc_id: docId, title: doc.title, description: doc.description,
      text_content: doc.text, lang: "en", published_ms: doc.published_at,
      word_count: doc.word_count, content_hash: `bmh${i % 10000}`, quality_score: 2,
    });
    inserted++;
    if (urlRows.length >= PG_BATCH) await flushPgBatch(urlRows, pageRows);
  }
  await flushPgBatch(urlRows, pageRows);
  const pgSeconds = (Date.now() - t0) / 1000;
  console.log(`\r  pg done: ${inserted.toLocaleString()} rows in ${pgSeconds.toFixed(1)}s → ${(inserted / pgSeconds).toFixed(0)} rows/s`);

async function flushPgBatch(urlRows, pageRows) {
  if (!urlRows.length) return;
  const { tx, bulkInsert } = await import("../src/db/pg.js");
  await tx(async (c) => {
    await bulkInsert(c, "urls",
      ["url", "host", "status", "priority", "discovered_via"],
      urlRows.map((r) => ({ ...r, status: "indexed", priority: 1, discovered_via: "benchmark" })),
      { conflictTarget: "(url)", chunk: 1000 });
    await bulkInsert(c, "pages",
      ["url", "doc_id", "title", "description", "text_content", "lang", "published_at", "http_status", "word_count", "content_hash", "quality_score", "index_state"],
      pageRows.map((r) => ({
        ...r,
        published_at: new Date(r.published_ms).toISOString(),
        http_status: 200, index_state: "pending",
      })),
      { conflictTarget: "(url)", chunk: 1000 });
  }).catch((err) => {
    console.error("\n  pg batch error:", err.message);
  });
  urlRows.length = 0;
  pageRows.length = 0;
}

  // ---- 2/5: Typesense bulk import -------------------------------------------
  console.log(`\n[2/5] Typesense bulk import (batch=${TS_BATCH})…`);
  const t1 = Date.now();
  let tsPushed = 0;
  const OFFSET_BATCH = 5000;
  for (let off = 0; off < SCALE; off += OFFSET_BATCH) {
    const rows = await q(
      `SELECT p.url, p.title, p.description, p.text_content, p.lang, p.published_at, p.word_count,
              u.host, p.quality_score
       FROM pages p JOIN urls u ON u.url = p.url
       WHERE p.index_state = 'pending'
       ORDER BY p.fetched_at, p.url
       LIMIT $1`,
      [Math.min(OFFSET_BATCH, SCALE - off)]
    );
    if (!rows.rows.length) break;
    const docs = rows.rows.map((row) => ({
      id: require2id(row.url),
      url: row.url,
      host: row.host,
      domain_root: row.host.split(".").slice(-2).join("."),
      title: row.title,
      description: row.description,
      text: (row.text_content || "").slice(0, 4000),
      lang: row.lang || "en",
      published_at: row.published_at ? new Date(row.published_at).getTime() : undefined,
      indexed_at: Date.now(),
      word_count: row.word_count || 0,
      authority: 0,
      inlink_count: 0,
      quality: row.quality_score || 0,
    }));
    const res = await importDocs(docs, { action: "upsert", batchSize: TS_BATCH });
    tsPushed += res.imported;
    if (res.errors.length) console.log(`  ts import errors: ${res.errors.length} (${String(res.errors[0]?.error).slice(0, 120)})`);
    await q(`UPDATE pages SET index_state='indexed', indexed_at=now() WHERE url = ANY($1::text[])`,
      [rows.rows.map((r2) => r2.url)]).catch(() => {});
    const rate = tsPushed / ((Date.now() - t1) / 1000);
    process.stdout.write(`\r  ts: ${tsPushed.toLocaleString()} (${rate.toFixed(0)} docs/s)`);
  }
  const tsSeconds = (Date.now() - t1) / 1000;
  console.log(`\r  ts done: ${tsPushed.toLocaleString()} docs in ${tsSeconds.toFixed(1)}s → ${(tsPushed / tsSeconds).toFixed(0)} docs/s`);

  // ---- 3/5: consistency ------------------------------------------------------
  console.log(`\n[3/5] consistency check…`);
  const pgCount = await q(`SELECT count(*)::int AS n FROM pages WHERE index_state='indexed'`);
  const tsCount = await collectionStats();
  console.log(`  pg indexed=${pgCount.rows[0].n.toLocaleString()}  typesense=${tsCount.documents.toLocaleString()}`);

  // ---- 4/5: search latency (cold) --------------------------------------------
  console.log(`\n[4/5] search latency — cold (caches cleared per query), n=${QUERIES}…`);
  const redis = getRedis();
  const cold = [];
  const querySamples = [];
  for (let i = 0; i < QUERIES; i++) {
    const query = QUERY_MIX();
    querySamples.push(query);
    resetL1();
    if (redis) { try { await redis.del(`atomic:cache:s:4:${query}:1:20:`); } catch { /* ignore */ } }
    const t = Date.now();
    const out = await localSearch(query, { perPage: 20 });
    cold.push(Date.now() - t);
    if (out.error) console.log(`  query error: ${out.error}`);
  }
  const coldStats = stats(cold);

  // ---- 5/5: search latency (warm) --------------------------------------------
  console.log(`[5/5] search latency — warm (L1 cache hit)…`);
  const warm = [];
  for (const query of querySamples.slice(0, Math.min(QUERIES, 100))) {
    const t = Date.now();
    await localSearch(query, { perPage: 20 });
    warm.push(Date.now() - t);
  }
  const warmStats = stats(warm);

  // ---- report ------------------------------------------------------------------
  const report = [
    "## Benchmark — " + new Date().toISOString(),
    `- scale: **${SCALE.toLocaleString()}** docs (fresh=${FRESH})`,
    `- hardware: ${os.cpus().length}× ${os.cpus()[0]?.model || "cpu"}, ${(os.totalmem() / 1e9).toFixed(1)}GB RAM (free ${(os.freemem() / 1e9).toFixed(1)}GB), ${os.platform()}/${os.arch()}, node ${process.version}`,
    `- pg insert: **${(inserted / pgSeconds).toFixed(0)} rows/s** (${inserted.toLocaleString()} rows / ${pgSeconds.toFixed(1)}s)`,
    `- typesense import: **${(tsPushed / tsSeconds).toFixed(0)} docs/s** (${tsPushed.toLocaleString()} docs / ${tsSeconds.toFixed(1)}s)`,
    `- search cold: p50=**${coldStats.p50}ms** p95=**${coldStats.p95}ms** p99=**${coldStats.p99}ms** mean=${coldStats.mean}ms max=${coldStats.max}ms (n=${coldStats.n})`,
    `- search warm: p50=**${warmStats.p50}ms** p95=**${warmStats.p95}ms** p99=**${warmStats.p99}ms** mean=${warmStats.mean}ms (n=${warmStats.n})`,
    `- consistency: pg=${pgCount.rows[0].n} typesense=${tsCount.documents}`,
    "",
  ].join("\n");
  console.log("\n" + report);
  fs.appendFileSync("benchmark-results.md", report);
  console.log("appended to benchmark-results.md");
  await closePg();
}

function require2id(url) {
  // deterministic id matching the pg doc_id pattern used above is not needed —
  // typesense only needs stable unique ids; sha1-derived:
  let h = 0x811c9dc5;
  for (let i = 0; i < url.length; i++) {
    h ^= url.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return "bm" + h.toString(36) + (url.length % 1296).toString(36);
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
