// server.js — Node entrypoint (Render, Railway, Fly, Docker, bare VPS).
//
// Boot order matters and is deliberate:
//   1. restore the SQLite index snapshot from the GitHub data branch (if
//      GH_INDEX_PAT is set) BEFORE any request or crawler write — restoring
//      into a live DB would either race WAL writes or push an empty index
//      back up and wipe the remote snapshot
//   2. build the Hono app and register static assets FIRST so /css, /js,
//      /favicon.svg etc. are served by the same process with no route
//      interception (this is what keeps the favicon + every icon working)
//   3. start HTTP
//   4. start the private crawler (self-growing index)
//   5. optional keepalive self-ping (RENDER_KEEPALIVE=1) to dodge Render's
//      15-minute free-tier spin-down — see docs/DEPLOYMENT.md
//
// No request logging anywhere: queries and clicks are never written to disk.

import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { buildApp } from "./src/app.js";
import { startCrawler } from "./src/crawler.js";
import { startIndexSync } from "./src/git_sync.js";

const port = Number(process.env.PORT) || 10000;

function log(msg) {
  console.log(`[atomic] ${msg}`);
}

async function main() {
  // ---- 1. snapshot restore (must finish before any DB access) ----
  await startIndexSync().catch((err) =>
    log(`index-sync init failed: ${err?.message || err}`)
  );

  const app = buildApp();

  // ---- 2. static assets FIRST (favicon, css, js, icons, manifest) ----
  // Long cache for versioned assets; index.html stays no-store so deploys
  // land immediately.
  app.use("/css/*", (c, next) => {
    c.header("Cache-Control", "public, max-age=604800, immutable");
    return next();
  });
  app.use("/js/*", (c, next) => {
    c.header("Cache-Control", "public, max-age=604800, immutable");
    return next();
  });
  app.use("/fonts/*", (c, next) => {
    c.header("Cache-Control", "public, max-age=2592000");
    return next();
  });

  app.use("/*", serveStatic({ root: "./public" }));

  // Pretty URL for /tools — must come before the SPA fallback below.
  app.get("/tools", serveStatic({ path: "./public/tools.html" }));

  // SPA fallback: anything that is not an API route or a real file gets the
  // app shell. Files with extensions never fall through (that used to make
  // /favicon.svg return HTML — the "favicon broken" bug).
  app.get("*", (c) => {
    const p = c.req.path;
    if (p !== "/" && /\.[a-zA-Z0-9]{1,8}$/.test(p)) {
      return c.notFound();
    }
    return serveStatic({ path: "./public/index.html" })(c, async () => {});
  });

  // ---- 3. HTTP ----
  const server = serve({ fetch: app.fetch, port, hostname: "0.0.0.0" }, (info) => {
    log(`listening on http://localhost:${info.port} (privacy: no request logging)`);
  });

  // ---- 4. crawler (after restore) ----
  startCrawler();

  // ---- 5. optional keepalive (Render free tier spins down after 15 idle
  // minutes; a self-ping every 10 keeps the app warm for real users) ----
  if (process.env.RENDER_KEEPALIVE === "1") {
    const everyMin = Number(process.env.RENDER_KEEPALIVE_MIN) || 10;
    setInterval(async () => {
      try {
        await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(3000) });
      } catch { /* boot in progress — fine */ }
    }, everyMin * 60 * 1000).unref?.();
    log(`keepalive enabled: self-ping every ${everyMin} min`);
  }

  // ---- graceful shutdown ----
  let shuttingDown = false;
  const shutdown = (sig) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log(`${sig} received — closing server`);
    server.close(() => process.exit(0));
    // Hard exit if close hangs (pending keep-alive sockets etc.)
    setTimeout(() => process.exit(0), 4000).unref?.();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

process.on("uncaughtException", (err) => {
  console.error("[atomic] CRASH:", err?.stack || err);
  process.exit(1);
});

main().catch((err) => {
  console.error("[atomic] boot failed:", err?.stack || err);
  process.exit(1);
});
