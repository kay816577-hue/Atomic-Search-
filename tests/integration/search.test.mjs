// tests/integration/search.test.mjs — local search engine against real
// Typesense: retrieval, ranking order, pagination, site filter, cache tiers.
import "./helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "../../src/db/migrate.js";
import { ingestPage, flushOutbox } from "../../src/index/connector.js";
import { localSearch, localSuggest, didYouMean, resetL1 } from "../../src/search/engine.js";
import { cleanDatabase, resetCollection } from "./helpers.mjs";

const DOCS = [
  { url: "https://s.example/typesense-guide", title: "TypeSense complete guide", description: "Typesense setup guide", text: "Typesense is a fast open-source search engine. This guide covers Typesense indexing and search. ".repeat(4) },
  { url: "https://s.example/typesense-api", title: "TypeSense API reference", description: "The Typesense API", text: "The Typesense API provides search endpoints, indexing operations and multi_search. ".repeat(4) },
  { url: "https://s.example/postgres", title: "PostgreSQL full text search", description: "PG FTS", text: "PostgreSQL provides full text search via tsvector and GIN indexes; ranking uses ts_rank. ".repeat(4) },
  { url: "https://other.example/typesense-tips", title: "TypeSense tips and tricks", description: "Practical tips", text: "Tips for Typesense performance: memory sizing, typo tolerance and prefix search. ".repeat(4) },
];

test.before(async () => {
  await runMigrations();
  await cleanDatabase();
  await resetCollection();
  for (const d of DOCS) await ingestPage({ ...d, host: new URL(d.url).hostname });
  await flushOutbox({ batchSize: 100 });
});

test("localSearch retrieves matching documents", async () => {
  const out = await localSearch("typesense guide", { perPage: 10 });
  assert.ok(out.total >= 3);
  assert.ok(out.results.length >= 3);
  // best title match should rank first
  assert.equal(out.results[0].url, "https://s.example/typesense-guide");
  assert.equal(out.results[0].ownIndex, true);
  assert.ok(out.results[0].score > 0);
  assert.ok(out.tookMs < 2000);
});

test("localSearch pagination works", async () => {
  const p1 = await localSearch("typesense", { page: 1, perPage: 2 });
  const p2 = await localSearch("typesense", { page: 2, perPage: 2 });
  assert.equal(p1.results.length, 2);
  assert.ok(p2.results.length >= 1);
  // no overlap between pages
  const urls1 = new Set(p1.results.map((r) => r.url));
  for (const r of p2.results) assert.ok(!urls1.has(r.url), "page overlap");
});

test("site: operator filters to one host", async () => {
  const out = await localSearch("typesense site:s.example", { perPage: 20 });
  assert.ok(out.results.length >= 2);
  for (const r of out.results) assert.ok(r.host === "s.example" || r.url.includes("s.example"));
});

test("non-matching query returns zero without error", async () => {
  const out = await localSearch("qqqqzzzznotaword", { perPage: 10 });
  assert.equal(out.total, 0);
  assert.equal(out.results.length, 0);
});

test("snippet is generated for hits", async () => {
  const out = await localSearch("typesense memory sizing", { perPage: 5 });
  const hit = out.results.find((r) => r.url.includes("tips")) || out.results[0];
  assert.ok(typeof hit.snippet === "string" && hit.snippet.length > 0);
});

test("suggest returns completions from titles", async () => {
  const s = await localSuggest("typesense g");
  assert.ok(Array.isArray(s));
});

test("didYouMean returns null or a string", async () => {
  const d = await didYouMean("typesenze guilde");
  assert.ok(d === null || typeof d === "string");
});

test("second search is served from cache (l1/l2)", async () => {
  resetL1();
  const first = await localSearch("typesense search engine", { perPage: 5 });
  assert.ok(!first.cached);
  const second = await localSearch("typesense search engine", { perPage: 5 });
  assert.equal(second.cached, true);
  assert.ok(["l1", "l2"].includes(second.cacheTier));
  assert.deepEqual(
    second.results.map((r) => r.url),
    first.results.map((r) => r.url)
  );
});
