// tests/integration/api.test.mjs — HTTP API surface via the real Hono app
// (app.request — no socket needed): health, ready, stats, search, suggest,
// submit, admin auth, AI status, v1 API.
import "./helpers.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { runMigrations } from "../../src/db/migrate.js";
import { buildApp } from "../../src/app.js";
import { ingestPage, flushOutbox } from "../../src/index/connector.js";
import { cleanDatabase, resetCollection } from "./helpers.mjs";

test.before(async () => {
  await runMigrations();
  await cleanDatabase();
  await resetCollection();
  const app = buildApp({ dependencies: {} });
  ctx.app = app;
  // seed some searchable data
  await ingestPage({
    url: "https://api.example/typesense-docs", title: "Typesense docs",
    description: "api test doc", text: "Typesense search engine documentation with enough content to pass quality gates. ".repeat(3),
    host: "api.example", wordCount: 30,
  });
  await flushOutbox({ batchSize: 50 });
});

const ctx = { app: null };

async function GET(path, headers = {}) {
  return ctx.app.request(`http://localhost${path}`, { method: "GET", headers });
}
async function POST(path, body, headers = {}) {
  return ctx.app.request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("GET /api/health reports components", async () => {
  const res = await GET("/api/health");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(typeof j.ok, "boolean");
  assert.ok(j.components.postgres);
  assert.ok(j.components.typesense);
  assert.ok(j.degraded);
});

test("GET /api/ready is 200 when pg+typesense healthy", async () => {
  const res = await GET("/api/ready");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ready, true);
});

test("GET /api/live is always 200", async () => {
  const res = await GET("/api/live");
  assert.equal(res.status, 200);
  assert.equal((await res.json()).alive, true);
});

test("GET /api/stats returns real counters (pages is a number)", async () => {
  const res = await GET("/api/stats");
  const j = await res.json();
  assert.equal(typeof j.pages, "number");
  assert.equal(typeof j.queue, "number");
  assert.equal(j.persistent, true);
  assert.ok(j.pages >= 1);
});

test("GET /api/search returns own-index results with metadata", async () => {
  const res = await GET("/api/search?q=typesense%20docs&providers=0");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.ok(Array.isArray(j.results));
  assert.ok(j.results.length >= 1);
  const hit = j.results.find((r) => r.url.includes("api.example"));
  assert.ok(hit, "seeded own-index result present");
  assert.equal(hit.ownIndex, true);
  assert.ok(typeof hit.score === "number");
  assert.ok(hit.engines.includes("atomic"));
});

test("GET /api/search with empty q returns empty result", async () => {
  const res = await GET("/api/search?q=");
  const j = await res.json();
  assert.equal(j.results.length, 0);
});

test("GET /api/suggest returns suggestions", async () => {
  const res = await GET("/api/suggest?q=types");
  const j = await res.json();
  assert.ok(Array.isArray(j.suggestions));
});

test("POST /api/submit accepts a URL and queues it", async () => {
  const res = await POST("/api/submit", { url: "https://submit.example/" });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(j.ok, true);
  assert.ok(j.url.startsWith("https://submit.example"));
});

test("POST /api/submit rejects unsafe URLs", async () => {
  for (const bad of ["http://127.0.0.1:6379/", "file:///etc/passwd", "javascript:alert(1)", "ftp://x/y", "https://", ""]) {
    const res = await POST("/api/submit", { url: bad });
    assert.equal(res.status, 400, bad);
  }
});

test("admin endpoints reject unauthenticated callers", async () => {
  const res = await POST("/api/admin/prune-index", {});
  assert.equal(res.status, 403);
});

test("admin endpoints reject wrong tokens (401) when a token is configured", async () => {
  process.env.ADMIN_TOKEN = "test-admin";
  const { resetConfigForTests } = await import("../../src/config.js");
  resetConfigForTests();
  const { buildApp: rebuild } = await import("../../src/app.js");
  const app2 = rebuild({});
  const res = await app2.request("http://localhost/api/admin/prune-index", {
    method: "POST",
    headers: { authorization: "Bearer wrong-token", "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(res.status, 401);
  const res2 = await app2.request("http://localhost/api/admin/consistency", {
    headers: { authorization: "Bearer test-admin" },
  });
  assert.equal(res2.status, 200);
  const j = await res2.json();
  assert.ok(typeof j.pgIndexed === "number");
  delete process.env.ADMIN_TOKEN;
  resetConfigForTests();
});

test("admin endpoints accept the configured token", async () => {
  // helpers set no ADMIN_TOKEN → token unset → 403 disabled. Use env.
  process.env.ADMIN_TOKEN = "test-admin";
  const { resetConfigForTests } = await import("../../src/config.js");
  resetConfigForTests();
  const { buildApp: rebuild } = await import("../../src/app.js");
  const app2 = rebuild({});
  const res = await app2.request("http://localhost/api/admin/consistency", {
    headers: { authorization: "Bearer test-admin" },
  });
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.ok(typeof j.pgIndexed === "number");
  delete process.env.ADMIN_TOKEN;
  resetConfigForTests();
});

test("security headers are present on API responses", async () => {
  const res = await GET("/api/health");
  assert.ok(res.headers.get("Content-Security-Policy"));
  assert.equal(res.headers.get("X-Frame-Options"), "DENY");
  assert.ok(res.headers.get("Permissions-Policy"));
  assert.equal(res.headers.get("Referrer-Policy"), "no-referrer");
});

test("GET /api/ai/status responds (404 when AI is disabled in tests)", async () => {
  const res = await GET("/api/ai/status");
  if (res.status === 200) {
    const j = await res.json();
    assert.equal(typeof j.enabled, "boolean");
    assert.equal(typeof j.configured, "boolean");
  } else {
    assert.equal(res.status, 404); // ATOMIC_AI_ENABLED=0 → routes not mounted
  }
});

test("GET /api/v1/stats (public v1 API) works", async () => {
  const res = await GET("/api/v1/stats");
  assert.equal(res.status, 200);
  const j = await res.json();
  assert.equal(typeof j.pages, "number");
});

test("removed auth endpoints answer 410 with a clear message", async () => {
  const res = await GET("/api/auth/login");
  assert.equal(res.status, 410);
});
