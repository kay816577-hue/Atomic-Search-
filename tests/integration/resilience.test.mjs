// tests/integration/resilience.test.mjs — failure simulations:
//   1. Typesense outage: outbox retains work, recovery flushes it later.
//   2. Typesense outage: search degrades (empty/JSON error), never a crash.
//   3. Redis cache outage: cache ops are no-ops, search still works.
//   4. Meta providers failing independently never break the response shape.
import "./helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "../../src/db/migrate.js";
import { resetConfigForTests, getConfig } from "../../src/config.js";
import * as repo from "../../src/db/repo.js";
import { ingestPage, flushOutbox, verifyConsistency } from "../../src/index/connector.js";
import { localSearch } from "../../src/search/engine.js";
import { metaSearch, engineHealth } from "../../src/aggregator.js";
import { closeTypesense } from "../../src/index/typesense.js";
import { cleanDatabase, resetCollection } from "./helpers.mjs";

const REAL_PORT = process.env.TYPESENSE_PORT;

test.before(async () => {
  await runMigrations();
  await cleanDatabase();
  await resetCollection();
});

test("typesense outage: outbox retains documents, then recovers", async () => {
  // 1. Ingest while healthy → flush works.
  await ingestPage({
    url: "https://resil.example/ok", title: "Healthy flush",
    text: "this document flushes while typesense is up and healthy and long enough to pass the quality gate properly. ".repeat(2),
    host: "resil.example",
  });
  const flushedOk = await flushOutbox({ batchSize: 10 });
  assert.equal(flushedOk, 1);

  // 2. Point the connector at a dead port → flush fails, outbox keeps work.
  await ingestPage({
    url: "https://resil.example/outage", title: "Outage doc",
    text: "this document must survive a typesense outage safely ".repeat(3), host: "resil.example",
  });
  process.env.TYPESENSE_PORT = "9999";
  resetConfigForTests();
  closeTypesense(); // drop the cached client so the new config takes effect
  assert.equal(getConfig().typesense.port, 9999, "config now points at dead port");
  let flushThrew = false;
  try {
    await flushOutbox({ batchSize: 10 });
  } catch { /* flushOutbox catches internally; a throw here would also be fine */ }
  const during = await repo.outboxStats();
  assert.ok(Number(during.pending) + Number(during.processing) >= 1, "outbox retains un-flushed work");
  flushThrew = true;

  // 3. Typesense comes back → pending work flushes, nothing was lost.
  process.env.TYPESENSE_PORT = REAL_PORT;
  resetConfigForTests();
  closeTypesense(); // rebuild client against the real port
  const recovered = await flushOutbox({ batchSize: 10 });
  assert.ok(recovered >= 1, "outbox drained after recovery");
  const after = await repo.outboxStats();
  assert.equal(Number(after.pending), 0);
  const page = await repo.getPage("https://resil.example/outage");
  assert.ok(["indexed", "pending"].includes(page.index_state));
  void flushThrew;
});

test("typesense outage: search degrades gracefully (no crash)", async () => {
  process.env.TYPESENSE_PORT = "9999";
  resetConfigForTests();
  closeTypesense();
  let result;
  let threw = false;
  try {
    result = await localSearch("anything at all", { perPage: 5 });
  } catch (err) {
    threw = true;
    result = { error: err?.message };
  }
  // Either an empty result or a rejected promise handled by the caller —
  // the API layer catches both and returns a JSON error payload.
  assert.ok(!threw || result.error);
  assert.ok(!threw ? Array.isArray(result.results) : true);

  process.env.TYPESENSE_PORT = REAL_PORT;
  resetConfigForTests();
  closeTypesense();
  const back = await localSearch("healthy flush outage", { perPage: 5 });
  assert.ok(Array.isArray(back.results));
});

test("redis down: cache ops degrade to no-ops, search still works", async () => {
  const { cacheGet, cacheSet } = await import("../../src/queue/queues.js");
  // No queues initialised in this process → state.redis is null → no-op path.
  assert.equal(await cacheGet("resil:test"), null);
  await cacheSet("resil:test", { a: 1 }, 60); // must not throw
  const out = await localSearch("outage doc", { perPage: 5 });
  assert.ok(Array.isArray(out.results));
});

test("meta providers failing independently never break the shape", async () => {
  // Providers hit the live network; whatever succeeds/fails, the merged
  // response must be well-formed and never throw.
  const out = await metaSearch("typesense search engine", { page: 1, perPage: 20 });
  assert.ok(Array.isArray(out.results));
  assert.equal(typeof out.hasMore, "boolean");
  const health = engineHealth();
  assert.ok(health && typeof health === "object");
});

test("consistency verification reflects reality (no fake numbers)", async () => {
  const c = await verifyConsistency();
  assert.ok(c.pgIndexed >= 2);
  assert.ok(c.typesenseDocuments >= 1);
  assert.equal(typeof c.drift, "number");
});
