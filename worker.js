// worker.js — standalone crawl/index worker entrypoint.
//
// Run alongside (or instead of) the HTTP app on dedicated boxes:
//   node worker.js
//
// Boots the same dependency stack minus HTTP: PG (migrations applied),
// Redis/BullMQ (workers attach), the connector flush loop and the
// outbox-driven Typesense sync. Scale horizontally with more processes — the
// frontier claims work with FOR UPDATE SKIP LOCKED, so multiple workers never
// double-crawl the same URL.

process.on("uncaughtException", (err) => {
  console.error("WORKER CRASH:", err);
  process.exit(1);
});

import { getConfig } from "./src/config.js";
import { waitUntilReady, closePg } from "./src/db/pg.js";
import { runMigrations } from "./src/db/migrate.js";
import { initQueues, stopQueues, startScheduler } from "./src/queue/queues.js";
import { waitUntilReady as tsWait, ensureCollection } from "./src/index/typesense.js";
import { startFlushLoop, stopFlushLoop, flushOutbox } from "./src/index/connector.js";
import { crawlerStats, startDirectWorkers } from "./src/crawler/engine.js";
import { seedFrontier } from "./src/crawler/engine.js";

async function main() {
  const config = getConfig();
  console.log("[worker] starting (node=%s, concurrency=%d)", process.version, config.queue.crawlConcurrency);

  const pgOk = await waitUntilReady({ timeoutMs: 60000 });
  if (!pgOk) { console.error("[worker] FATAL: PostgreSQL unreachable"); process.exit(1); }
  const mig = await runMigrations();
  console.log("[worker] migrations applied:", mig.applied.join(",") || "none");

  const tsOk = await tsWait({ timeoutMs: 60000 });
  if (!tsOk) { console.error("[worker] FATAL: Typesense unreachable"); process.exit(1); }
  await ensureCollection();
  console.log("[worker] typesense collection ready");

  const queueMode = await initQueues({ processJobsInApp: true });
  console.log(`[worker] queue mode: ${queueMode}`);

  startFlushLoop({ intervalMs: 1500 });
  if (process.env.WORKER_SCHEDULER !== "0") startScheduler();

  // Seed the frontier if it is completely empty (fresh installs).
  const counts = await import("./src/db/repo.js").then((m) => m.frontierCounts());
  if (Number(counts.queue) === 0 && Number(counts.total) === 0 && process.env.WORKER_SEED !== "0") {
    const r = await seedFrontier({ includeSitemaps: true });
    console.log(`[worker] seeded frontier with ${r.seeded} URLs`);
  }

  console.log("[worker] running (ctrl+c to stop)");

  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[worker] ${signal} — draining`);
    const t = setTimeout(() => process.exit(0), 15000);
    t.unref?.();
    stopFlushLoop();
    try { await flushOutbox({ batchSize: 2000 }); } catch { /* best-effort */ }
    await stopQueues();
    await closePg();
    console.log("[worker] shutdown complete");
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  setInterval(() => {
    console.log(`[worker] heartbeat fetched=${crawlerStats().fetched} indexed=${crawlerStats().indexed} queue=${crawlerStats().mode}`);
  }, 60000).unref?.();
  setInterval(() => {}, 1 << 30);
}

main().catch((err) => {
  console.error("worker boot failed:", err?.stack || err);
  process.exit(1);
});
