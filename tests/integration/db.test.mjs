// tests/integration/db.test.mjs — migrations, repositories, frontier,
// outbox transactionality, duplicate prevention, bulk writes.
import "./helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "../../src/db/migrate.js";
import { q } from "../../src/db/pg.js";
import * as repo from "../../src/db/repo.js";
import { cleanDatabase } from "./helpers.mjs";

test("migrations are idempotent", async () => {
  const first = await runMigrations();
  const second = await runMigrations();
  assert.ok(first.applied.length + first.skipped.length >= 1);
  assert.equal(second.applied.length, 0); // nothing re-applies
});

test("insertPage writes pages + urls + outbox atomically", async () => {
  await cleanDatabase();
  await repo.insertPage({
    url: "https://dbtest.example/page", docId: repo.urlHash("https://dbtest.example/page"),
    title: "DB Test Page", description: "testing", text: "word ".repeat(60),
    host: "dbtest.example", headings: ["H"], wordCount: 60, httpStatus: 200,
    contentHash: "hash-1", linksOut: [], priority: 0, via: "test",
  });
  const page = await repo.getPage("https://dbtest.example/page");
  assert.equal(page.title, "DB Test Page");
  const outbox = await repo.outboxStats();
  assert.equal(Number(outbox.pending), 1);
  const urls = await q(`SELECT status FROM urls WHERE url = $1`, ["https://dbtest.example/page"]);
  assert.equal(urls.rows[0].status, "indexed");
});

test("duplicate URL insert does not create a second row", async () => {
  await repo.insertPage({
    url: "https://dbtest.example/page", docId: repo.urlHash("https://dbtest.example/page"),
    title: "DB Test Page v2", description: "testing", text: "word ".repeat(60),
    host: "dbtest.example", headings: [], wordCount: 60, httpStatus: 200,
    contentHash: "hash-2", linksOut: [], priority: 0, via: "test",
  });
  const n = await q(`SELECT count(*)::int AS n FROM pages WHERE url = $1`, ["https://dbtest.example/page"]);
  assert.equal(n.rows[0].n, 1);
});

test("frontier claim returns pending tasks and marks them crawling", async () => {
  // Clean first: integration files share the test DB, and leftovers from
  // other files (e.g. priority-8 submissions) would win the priority order.
  await cleanDatabase();
  await repo.enqueueUrl({ url: "https://f.example/a", host: "f.example", priority: 1, via: "link" });
  await repo.enqueueUrl({ url: "https://f.example/b", host: "f.example", priority: 5, via: "link" });
  const tasks = await repo.claimCrawlTasks(10, "w1");
  assert.equal(tasks.length, 2);
  // higher priority first
  assert.equal(tasks[0].url, "https://f.example/b");
  const st = await q(`SELECT status FROM urls WHERE url = $1`, ["https://f.example/a"]);
  assert.equal(st.rows[0].status, "crawling");
  // second claim gets nothing (both taken)
  const more = await repo.claimCrawlTasks(10, "w2");
  assert.equal(more.length, 0);
});

test("enqueueUrls bulk upsert is conflict-safe", async () => {
  await repo.enqueueUrls([
    { url: "https://bulk.example/1", host: "bulk.example", priority: 1 },
    { url: "https://bulk.example/2", host: "bulk.example", priority: 1 },
  ]);
  const again = await repo.enqueueUrls([
    { url: "https://bulk.example/1", host: "bulk.example", priority: 9 },
    { url: "https://bulk.example/3", host: "bulk.example", priority: 1 },
  ]);
  assert.ok(again.processed >= 1);
  const n = await q(`SELECT count(*)::int AS n FROM urls WHERE url LIKE 'https://bulk.example/%'`);
  assert.equal(n.rows[0].n, 3);
  const p = await q(`SELECT priority FROM urls WHERE url = 'https://bulk.example/1'`);
  assert.equal(p.rows[0].priority, 9);
});

test("finishCrawlTask drives the status machine", async () => {
  await repo.enqueueUrl({ url: "https://sm.example/x", host: "sm.example" });
  const [t] = await repo.claimCrawlTasks(1, "w");
  await repo.finishCrawlTask(t.url, { status: "dead", httpStatus: 404, error: "not found" });
  const row = await q(`SELECT status, attempts, last_error FROM urls WHERE url = $1`, [t.url]);
  assert.equal(row.rows[0].status, "dead");
  assert.ok(row.rows[0].attempts >= 1);
  // dead letters are requeueable
  const re = await repo.reenqueueDead(10);
  assert.ok(re >= 1);
});

test("outbox claim/complete/fail cycle", async () => {
  await cleanDatabase();
  const url = "https://ob.example/z";
  await repo.insertPage({
    url, docId: repo.urlHash(url), title: "outbox", description: "", text: "t ".repeat(100),
    host: "ob.example", headings: [], wordCount: 100, contentHash: "h", linksOut: [],
  });
  const batch = await repo.claimOutboxBatch(10);
  assert.equal(batch.length, 1);
  await repo.failOutbox(batch.map((b) => b.id), "simulated typesense outage", 0, 2);
  const st = await repo.outboxStats();
  assert.equal(Number(st.pending), 1); // failed → back to pending for retry
  const batch2 = await repo.claimOutboxBatch(10);
  assert.ok(batch2.length >= 1);
  await repo.completeOutbox(batch2.map((b) => b.id));
  const st2 = await repo.outboxStats();
  assert.equal(Number(st2.done), 1);
});

test("ai conversation storage", async () => {
  const conv = await repo.createConversation("conv-1", "chat", "Test");
  assert.equal(conv.id, "conv-1");
  await repo.addMessage("conv-1", "user", "hello");
  await repo.addMessage("conv-1", "assistant", "hi", [{ n: 1, url: "https://x" }]);
  const msgs = await repo.getMessages("conv-1");
  assert.equal(msgs.length, 2);
  const list = await repo.listConversations();
  assert.ok(list.find((c) => c.id === "conv-1"));
  assert.ok(await repo.deleteConversation("conv-1"));
  const gone = await repo.getConversation("conv-1");
  assert.equal(gone, null);
});
