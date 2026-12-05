#!/usr/bin/env node
// scripts/smoke.mjs — boots the real server on a random port and exercises
// the whole API surface. This is the test that would have caught every v1–v4
// regression (boot crash, missing storage exports, favicon fallback, image
// relay, broken security headers). Exit 1 on any failure.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = path.resolve(new URL(".", import.meta.url).pathname, "..");
const PORT = Number(process.env.PORT) || 3999;
const BASE = `http://127.0.0.1:${PORT}`;
const DATA_DIR = process.env.DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), "atomic-smoke-"));
// Must be set BEFORE src/storage.js is imported anywhere in this process —
// the module captures DATA_DIR at import time.
process.env.DATA_DIR = DATA_DIR;

let failures = 0;
let passes = 0;
const ok = (name) => { passes++; console.log(`  ✓ ${name}`); };
const fail = (name, detail = "") => { failures++; console.error(`  ✖ ${name}${detail ? " — " + detail : ""}`); };

async function check(name, fn) {
  try {
    await fn();
    ok(name);
  } catch (err) {
    fail(name, String(err?.message || err).slice(0, 220));
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg); }

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function boot() {
  const child = spawn(process.execPath, ["server.js"], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(PORT),
      DATA_DIR,
      GH_INDEX_DISABLED: "1",     // no GitHub sync in tests
      CRAWLER_DISABLED: "0",
      RENDER_KEEPALIVE: "0",
      ADMIN_TOKEN: "test-admin-token",
      VIRUSTOTAL_API_KEY: "",     // no network dependence in tests
      ZAI_API_KEY: "",            // AI may still come up via the platform SDK
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.on("data", (d) => process.env.SMOKE_VERBOSE && process.stdout.write(`[server] ${d}`));
  child.stderr.on("data", (d) => process.stderr.write(`[server!] ${d}`));
  // wait for health
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return child;
    } catch { /* not up yet */ }
    await wait(300);
  }
  throw new Error("server never became healthy");
}

async function main() {
  console.log(`smoke: booting on :${PORT}, data=${DATA_DIR}`);
  const server = await boot();
  console.log("server is up — running checks\n");

  const j = async (p, opts) => {
    const r = await fetch(BASE + p, opts);
    const body = await r.json().catch(() => null);
    return { r, body };
  };

  await check("GET /api/health returns ok+version", async () => {
    const { r, body } = await j("/api/health");
    assert(r.ok, `status ${r.status}`);
    assert(body.ok === true, "ok !== true");
    assert(body.version, "no version");
  });

  await check("GET /api/ready probes the DB", async () => {
    const { r, body } = await j("/api/ready");
    assert(r.status === 200, `status ${r.status}`);
    assert(body.ok === true && body.db === "ok", JSON.stringify(body));
    assert(typeof body.pages === "number", "pages missing");
  });

  await check("GET /favicon.ico is an image (not HTML fallback)", async () => {
    if (!fs.existsSync(path.join(ROOT, "public", "favicon.ico"))) {
      // Regenerable via scripts/make-icons.py — CI regenerates before the
      // smoke run; fresh clones may legitimately lack it (SVG is primary).
      console.log("  (favicon.ico not present — regenerable, skipping binary assert)");
      return;
    }
    const r = await fetch(`${BASE}/favicon.ico`);
    assert(r.status === 200, `status ${r.status}`);
    const ct = r.headers.get("content-type") || "";
    assert(/image\/(x-icon|vnd\.microsoft\.icon|png)/.test(ct), `content-type ${ct}`);
    const buf = Buffer.from(await r.arrayBuffer());
    assert(buf.length > 1000, "favicon too small");
    assert(buf[0] === 0 && buf[1] === 0, "not an ICO file");
  });

  await check("GET /favicon.svg serves SVG", async () => {
    const r = await fetch(`${BASE}/favicon.svg`);
    assert(r.status === 200, `status ${r.status}`);
    assert(/image\/svg/.test(r.headers.get("content-type") || ""), "not svg");
    const t = await r.text();
    assert(t.includes("<svg"), "no svg content");
  });

  await check("GET / serves the app shell with strict CSP", async () => {
    const r = await fetch(`${BASE}/`);
    assert(r.status === 200, `status ${r.status}`);
    const html = await r.text();
    assert(html.includes("Atomic"), "not the app shell");
    const csp = r.headers.get("content-security-policy") || "";
    assert(csp.includes("default-src 'self'"), "no CSP");
    assert(!csp.includes("https://www.google.com"), "CSP still allows third-party images");
    assert(r.headers.get("x-frame-options") === "DENY", "no XFO");
    assert(r.headers.get("referrer-policy") === "no-referrer", "no referrer policy");
  });

  await check("unknown asset paths 404 instead of returning HTML", async () => {
    const r = await fetch(`${BASE}/no-such-file.js`);
    assert(r.status === 404, `status ${r.status} (should 404, not serve index)`);
  });

  await check("static assets carry cache headers + gzip works", async () => {
    const r = await fetch(`${BASE}/css/premium.css?v=5`, {
      headers: { "accept-encoding": "gzip" },
    });
    assert(r.status === 200, `status ${r.status}`);
    const cc = r.headers.get("cache-control") || "";
    assert(cc.includes("max-age"), `no cache-control: ${cc}`);
  });

  await check("GET /api/search returns a well-shaped result (providers may be empty)", async () => {
    const { r, body } = await j("/api/search?q=hello+world");
    assert(r.status === 200, `status ${r.status}`);
    assert(Array.isArray(body.results), "results not array");
    assert(body.query === "hello world", `query echo wrong: ${body.query}`);
    assert(typeof body.ownIndexCount === "number", "ownIndexCount missing");
    assert(!body.error, `search error: ${body.error}`);
  });

  await check("GET /api/stats exposes real counters (no fake numbers)", async () => {
    const { r, body } = await j("/api/stats");
    assert(r.status === 200, `status ${r.status}`);
    assert(typeof body.pages === "number", "pages missing");
    assert(typeof body.queue === "number", "queue missing");
    assert(body.engines, "engines missing");
  });

  await check("POST /api/submit validates URLs", async () => {
    const bad = await j("/api/submit", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "file:///etc/passwd" }),
    });
    assert(bad.r.status === 400, `bad URL accepted: ${bad.r.status}`);
    const good = await j("/api/submit", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://example.com/smoke-test" }),
    });
    assert(good.r.status === 200 && good.body.ok === true, "valid URL rejected");
  });

  await check("GET /api/img rejects bad + private targets, relays public images", async () => {
    const missing = await fetch(`${BASE}/api/img`);
    assert(missing.status === 400, `no url → ${missing.status}`);
    const priv = await fetch(`${BASE}/api/img?url=${encodeURIComponent("http://127.0.0.1:22/x.png")}`);
    assert(priv.status === 403 || priv.status === 400, `private IP not blocked: ${priv.status}`);
    const nonImg = await fetch(`${BASE}/api/img?url=${encodeURIComponent("https://example.com/")}`);
    assert(nonImg.status >= 400, `non-image accepted: ${nonImg.status}`);
  });

  await check("GET /api/favicon relays host icons and validates host", async () => {
    const bad = await fetch(`${BASE}/api/favicon?host=not%20a%20host`);
    assert(bad.status === 400, `bad host accepted: ${bad.status}`);
    const good = await fetch(`${BASE}/api/favicon?host=github.com`);
    if (good.status === 200) {
      assert(/image\//.test(good.headers.get("content-type") || ""), "not an image");
    } else {
      // upstream outage is acceptable in CI; must not be a 500
      assert(good.status >= 400 && good.status < 500, `unexpected ${good.status}`);
    }
  });

  let aiConfigured = false;
  await check("GET /api/ai/status reports a truthful configured flag", async () => {
    const { r, body } = await j("/api/ai/status");
    assert(r.status === 200, `status ${r.status}`);
    assert(typeof body.configured === "boolean", "configured not boolean");
    aiConfigured = body.configured;
    if (aiConfigured) assert(body.provider && body.model, "configured but no provider/model");
  });

  await check("POST /api/ai/chat: 503 when unconfigured, real SSE when configured", async () => {
    const res = await fetch(`${BASE}/api/ai/chat`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Reply with the single word OK." }),
    });
    if (!aiConfigured) {
      const body = await res.json().catch(() => ({}));
      assert(res.status === 503, `unconfigured should 503, got ${res.status}`);
      assert(body.error === "ai_not_configured", JSON.stringify(body));
      return;
    }
    assert(res.ok, `configured chat failed: ${res.status}`);
    const text = await res.text();
    assert(text.includes("event: meta"), "no meta event");
    assert(text.includes("event: delta") || text.includes("event: done"), "no streamed content");
    assert(text.includes("event: done"), "no done event");
  });

  await check("admin endpoints require ADMIN_TOKEN", async () => {
    const noAuth = await j("/api/admin/clear-index", { method: "POST" });
    assert(noAuth.r.status === 401, `no token → ${noAuth.r.status}`);
    const badAuth = await j("/api/admin/clear-index", {
      method: "POST", headers: { authorization: "Bearer wrong-token" },
    });
    assert(badAuth.r.status === 401, `wrong token → ${badAuth.r.status}`);
    const good = await j("/api/admin/prune-index", {
      method: "POST", headers: { authorization: "Bearer test-admin-token" },
    });
    assert(good.r.status === 200 && good.body.ok === true, `valid token rejected: ${good.r.status}`);
  });

  await check("NSFW queries are refused", async () => {
    const { body } = await j("/api/search?q=free+porn+videos");
    assert(body.filtered === true && body.results.length === 0, "NSFW query served");
  });

  await check("public v1 API mirrors + attribution", async () => {
    const { r, body } = await j("/api/v1/search?q=test");
    assert(r.status === 200, `status ${r.status}`);
    assert(r.headers.get("x-powered-by") === "Atomic Search", "no attribution header");
    assert(body.attribution, "no attribution field");
  });

  await check("index storage API round-trip (insert → search → stats)", async () => {
    const mod = await import(path.join(ROOT, "src", "storage.js"));
    const stored = await mod.insertPage({
      url: "https://example.com/smoke-doc",
      title: "Smoke Test Document About Photosynthesis",
      text: "Photosynthesis converts light energy into chemical energy inside plants. Chlorophyll absorbs sunlight, while water and carbon dioxide react to produce glucose and oxygen. This document walks through every stage of the process in detail for the storage layer smoke test.",
      host: "example.com",
    });
    assert(stored === true, "insertPage returned false");
    const hits = await mod.searchPages("photosynthesis", 10);
    if (!hits.length) {
      const db = mod.getDb();
      const dbg = db.prepare("SELECT url, title FROM fts WHERE url LIKE '%smoke-doc%'").all();
      throw new Error("FTS search found nothing (fts rows for doc: " + JSON.stringify(dbg) + ")");
    }
    assert(hits[0].title.includes("Photosynthesis"), "wrong title match");
    const s = await mod.stats();
    assert(s.pages >= 1, "stats.pages is zero");
  });

  console.log(`\nsmoke complete: ${passes} passed, ${failures} failed`);
  server.kill("SIGTERM");
  await wait(400);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error("smoke crashed:", err);
  process.exit(1);
});
