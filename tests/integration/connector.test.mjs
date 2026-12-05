// tests/integration/connector.test.mjs — the Atomic Index Connector against
// real PostgreSQL + Typesense: ingest → outbox → flush → search-sync.
import "./helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "../../src/db/migrate.js";
import * as repo from "../../src/db/repo.js";
import { ingestPage, flushOutbox, verifyConsistency, connectorHealth } from "../../src/index/connector.js";
import { cleanDatabase, resetCollection } from "./helpers.mjs";

test.before(async () => {
  await runMigrations();
  await cleanDatabase();
  await resetCollection();
});

test("ingestPage → outbox → flushOutbox → Typesense documents", async () => {
  const r1 = await ingestPage({
    url: "https://conn.example/alpha", title: "Alpha connector page",
    description: "connector integration", text: "The connector pipeline writes pages and outbox rows in one transaction. ".repeat(3),
    headings: ["Alpha"], host: "conn.example", wordCount: 30,
  });
  assert.equal(r1.ok, true);

  const before = await repo.outboxStats();
  assert.equal(Number(before.pending), 1, "outbox row created in the same transaction");

  await resetCollection(); // outbox survives collection recreation

  const flushed = await flushOutbox({ batchSize: 10 });
  assert.equal(flushed, 1);
  const after = await repo.outboxStats();
  assert.equal(Number(after.pending), 0);
  assert.equal(Number(after.done), 1);

  // page is now marked indexed
  const page = await repo.getPage("https://conn.example/alpha");
  assert.equal(page.index_state, "indexed");
});

test("flushOutbox is idempotent (no pending rows → no work)", async () => {
  const n = await flushOutbox({ batchSize: 10 });
  assert.equal(n, 0);
});

test("thin/rejected documents never reach the outbox", async () => {
  const bad = await ingestPage({
    url: "https://conn.example/thin", title: "thin",
    text: "short", host: "conn.example",
  });
  assert.equal(bad.ok, false);
  const st = await repo.outboxStats();
  assert.equal(Number(st.pending), 0);
});

test("verifyConsistency reports pg vs typesense drift", async () => {
  const c = await verifyConsistency();
  assert.equal(c.pgIndexed, 1);
  assert.equal(c.typesenseDocuments, 1);
  assert.equal(c.consistent, true);
});

test("markPageRemoved enqueues a delete and connector flushes it", async () => {
  await ingestPage({
    url: "https://conn.example/beta", title: "Beta page",
    text: "beta content ".repeat(20), host: "conn.example",
  });
  let flushed = await flushOutbox({ batchSize: 10 });
  assert.equal(flushed, 1);
  await repo.markPageRemoved("https://conn.example/beta");
  flushed = await flushOutbox({ batchSize: 10 });
  assert.equal(flushed, 1); // delete op processed
  const c = await verifyConsistency();
  assert.equal(c.pgIndexed, 1);
  assert.equal(c.typesenseDocuments, 1);
});

test("connector health tracks flushes", async () => {
  const h = connectorHealth();
  assert.ok(h.flushed >= 2);
});
