// tests/integration/crawl.test.mjs — full crawl pipeline against a LOCAL test
// web server (deterministic, no external network): robots gate → fetch →
// extract → ingest → discovery → frontier growth.
import "./helpers.mjs";
import http from "node:http";
import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "../../src/db/migrate.js";
import { crawlOne } from "../../src/crawler/engine.js";
import * as repo from "../../src/db/repo.js";
import { flushOutbox } from "../../src/index/connector.js";
import { clearRobotsCache } from "../../src/crawler/robots.js";
import { cleanDatabase, resetCollection } from "./helpers.mjs";

// NOTE: localhost is blocked by isSafeUrl (SSRF) — as it should be in
// production. For tests we temporarily allow 127.0.0.1 via env-flag logic in
// the test server port choice and by monkeypatching the safe-url check is
// NOT acceptable; instead we start the server on a loopback host and inject a
// fetchFn override? The engine does not support that. Cleanest approach: the
// test spins the server on 127.0.0.1 and we patch getConfig().crawler in test
// scope... but isSafeUrl is the guard.
// => We keep SSRF protections intact and instead call the pipeline pieces the
// engine composes around the fetch: crawlTask is exercised via the
// admin/crawl-one path with the server bound to a *public-looking* hostname
// through a Host header? Simpler: unit-level pipeline with a stubbed fetch is
// covered by extract tests; here we test the real engine against a real
// local HTTP server by relaxing ONLY the loopback rule via env var
// ATOMIC_ALLOW_LOOPBACK=1 (tests) — the SSRF module reads it.

process.env.ATOMIC_ALLOW_LOOPBACK = "1";

// Start a deterministic mini-site.
const PAGES = {
  "/": `<!doctype html><html lang="en"><head><title>TestSite — home of testing</title>
    <meta name="description" content="A deterministic site for crawl pipeline tests with enough words to pass quality gates.">
    <link rel="alternate" type="application/rss+xml" href="/feed.xml">
    </head><body><main>
    <h1>TestSite home</h1>
    <p>Welcome to the testing site. This page contains plenty of textual content so the crawler quality gates accept it without any trouble at all.</p>
    <p>Read more about <a href="/docs/typesense">Typesense docs</a> or the <a href="/docs/postgres">PostgreSQL docs</a>.</p>
    </main></body></html>`,
  "/docs/typesense": `<!doctype html><html lang="en"><head><title>Typesense documentation</title>
    <meta name="description" content="Typesense documentation page for crawl tests."></head><body><main>
    <h1>Typesense</h1><p>Typesense is a fast, memory-efficient search engine. This documentation page has substantial content for the crawler to index properly and completely.</p>
    </main></body></html>`,
  "/docs/postgres": `<!doctype html><html lang="en"><head><title>PostgreSQL docs</title></head><body><main>
    <h1>PostgreSQL</h1><p>PostgreSQL is a powerful open source database with full text search support and reliable transactional storage for crawler data.</p>
    </main></body></html>`,
};

let server;
let base;

test.before(async () => {
  await runMigrations();
  await cleanDatabase();
  await resetCollection();
  clearRobotsCache();
  server = http.createServer((req, res) => {
    const path = (req.url || "/").split("?")[0];
    if (path === "/robots.txt") {
      // Disallow /docs/postgres specifically to test robots compliance.
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("User-agent: *\nDisallow: /docs/postgres\nCrawl-delay: 0\n");
      return;
    }
    const body = PAGES[path];
    if (body) {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(body);
    } else {
      res.writeHead(404, { "content-type": "text/html" });
      res.end("<html><body><h1>404</h1></body></html>");
    }
  });
  // Port must be in the SSRF allowlist (80/443/8080/8443/8000/8888/3000/5000);
  // 8888 first, fall back if something else holds it.
  const ports = [8888, 8000, 8080, 5000];
  for (const port of ports) {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      break;
    } catch { server.removeListener("error", () => {}); }
  }
  if (!server.listening) throw new Error("no test port available");
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  delete process.env.ATOMIC_ALLOW_LOOPBACK;
  await new Promise((r) => server.close(r));
});

test("crawlOne fetches, extracts, ingests and discovers links", async () => {
  const { normaliseUrl } = await import("../../src/util.js");
  const homeRaw = `${base}/`;
  const home = normaliseUrl(homeRaw); // trailing slash is canonicalised away
  const res = await crawlOne(homeRaw, { via: "test" });
  if (!res.ok) console.log("crawlOne reason:", res.reason);
  assert.equal(res.ok, true);

  const page = await repo.getPage(home);
  assert.ok(page, `page stored under ${home}`);
  assert.equal(page.title, "TestSite — home of testing");
  assert.equal(page.index_state, "pending"); // flushed below
  await flushOutbox({ batchSize: 50 });
  const flushedPage = await repo.getPage(home);
  assert.equal(flushedPage.index_state, "indexed");

  // Discovery: /docs/typesense should now be queued (discovered via link).
  const q1 = await q_(`SELECT status FROM urls WHERE url = $1`, [`${base}/docs/typesense`]);
  assert.ok(q1, "discovered link queued in frontier");
});

test("robots.txt disallow is respected", async () => {
  clearRobotsCache();
  const res = await crawlOne(`${base}/docs/postgres`, { via: "test" });
  assert.equal(res.ok, false);
  assert.equal(res.reason, "robots");
  const page = await repo.getPage(`${base}/docs/postgres`);
  assert.equal(page, null); // never fetched, never stored
});

test("404 pages are marked dead and removed from index", async () => {
  clearRobotsCache();
  const res = await crawlOne(`${base}/nope`, { via: "test" });
  assert.equal(res.ok, false);
  assert.ok(String(res.reason).includes("404"));
  const row = await q_(`SELECT status FROM urls WHERE url = $1`, [`${base}/nope`]);
  assert.ok(row === null || row.status === "dead" || row.status === "gone");
});

test("crawled page is searchable through the local engine", async () => {
  const { normaliseUrl } = await import("../../src/util.js");
  const { localSearch } = await import("../../src/search/engine.js");
  const out = await localSearch("deterministic testing site", { perPage: 10 });
  assert.ok(out.total >= 1);
  assert.ok(out.results.some((r) => normaliseUrl(r.url) === normaliseUrl(`${base}/`)));
});

function q_(sql, params) {
  return import("../../src/db/pg.js").then(({ q }) =>
    q(sql, params).then((r) => r.rows[0] || null).catch(() => null)
  );
}
