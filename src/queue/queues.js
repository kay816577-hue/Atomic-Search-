// src/queue/queues.js — Redis / BullMQ layer + crawl scheduling.
//
// - `initQueues()` connects to Redis (when reachable) and, in bullmq mode,
//   starts a dispatcher that claims frontier batches and distributes them as
//   BullMQ jobs. Worker entrypoints (`worker.js`) attach processors.
// - When Redis is unreachable the system automatically falls back to the
//   direct in-process engine loop so crawling never stops (degraded mode is
//   reported in /health).
// - The scheduler owns the periodic jobs: stale-task requeue, freshness
//   refresh, dead-outbox retry, trusted feed discovery.

import { Queue, Worker, QueueEvents } from "bullmq";
import Redis from "ioredis";
import { getConfig } from "../config.js";
import * as repo from "../db/repo.js";
import { crawlTask, startDirectWorkers, stopDirectWorkers, crawlerStats, seedFrontier, pauseCrawler, resumeCrawler, setCrawlerMode } from "../crawler/engine.js";
import { flushOutbox } from "../index/connector.js";
import { harvestFeed, harvestSitemap } from "../crawler/discover.js";
import { normaliseUrl } from "../util.js";
import { isSafeUrl } from "../safeurl.js";
import { hostOf } from "../db/repo.js";

const state = {
  redis: null,       // ioredis connection (for cache + probes)
  mode: "none",      // bullmq | direct | none
  crawlQueue: null,
  crawlWorker: null,
  queueEvents: null,
  dispatcherTimer: null,
  schedulerTimer: null,
  healthy: false,
  lastError: null,
};

export function queueStatus() {
  return {
    mode: state.mode,
    healthy: state.healthy,
    lastError: state.lastError,
    redisUp: !!(state.redis && state.redis.status === "ready"),
  };
}

export async function redisPing() {
  if (!state.redis) return false;
  try { return (await state.redis.ping()) === "PONG"; } catch { return false; }
}

export async function getRedis() {
  return state.redis;
}

async function connectRedis(timeoutMs) {
  const cfg = getConfig().redis;
  return new Promise((resolve, reject) => {
    const conn = new Redis(cfg.url, {
      maxRetriesPerRequest: null,
      enableReadyCheck: true,
      connectTimeout: timeoutMs,
      lazyConnect: true,
      retryStrategy: (times) => Math.min(times * 500, 5000),
    });
    const t = setTimeout(() => {
      conn.disconnect(false);
      reject(new Error("redis-connect-timeout"));
    }, timeoutMs);
    conn.once("ready", () => {
      clearTimeout(t);
      resolve(conn);
    });
    conn.once("error", (err) => {
      clearTimeout(t);
      conn.disconnect(false);
      reject(err);
    });
    conn.connect().catch((err) => {
      clearTimeout(t);
      reject(err);
    });
  });
}

// Probe Redis and pick the queue mode. Called once at startup.
export async function initQueues({ processJobsInApp = true } = {}) {
  const cfg = getConfig();
  const driver = cfg.queue.driver;
  if (driver === "direct") {
    state.mode = "direct";
    startDirectWorkers();
    state.healthy = true;
    return state.mode;
  }
  try {
    state.redis = await connectRedis(cfg.redis.connectTimeoutMs);
    state.healthy = true;
    state.lastError = null;
  } catch (err) {
    state.healthy = false;
    state.lastError = String(err?.message || err);
    if (driver === "bullmq") throw err;
    // Degraded mode: continue crawling with in-process workers.
    state.mode = "direct";
    startDirectWorkers();
    console.warn("[queue] Redis unavailable — running crawler in direct (degraded) mode");
    return state.mode;
  }

  state.mode = "bullmq";
  const qCfg = { prefix: `${cfg.redis.keyPrefix}q` };

  state.crawlQueue = new Queue("crawl", {
    connection: state.redis.duplicate(),
    ...qCfg,
    defaultJobOptions: {
      attempts: cfg.queue.maxAttempts,
      backoff: { type: "exponential", delay: cfg.queue.backoffBaseMs },
      removeOnComplete: { age: 600, count: 2000 },
      removeOnFail: { age: 3600 * 24, count: 5000 },
    },
  });
  state.queueEvents = new QueueEvents("crawl", { connection: state.redis.duplicate(), ...qCfg });
  // Dead-letter visibility: failed jobs already recorded in the frontier
  // (failWithRetry); this hook additionally logs the pattern.
  state.queueEvents.on("failed", ({ jobId, failedReason }) => {
    console.error(`[queue] crawl job ${jobId} failed permanently:`, String(failedReason).slice(0, 160));
  });

  // Dispatcher: frontier → BullMQ jobs.
  state.dispatcherTimer = setInterval(() => {
    dispatchFrontier().catch((err) => {
      state.lastError = `dispatch: ${err?.message || err}`;
    });
  }, cfg.queue.dispatchIntervalMs);
  state.dispatcherTimer.unref?.();

  // Optionally the HTTP app also processes jobs (single-box deployments).
  if (processJobsInApp) attachCrawlWorker();
  else if (state.mode === "bullmq") setCrawlerMode("bullmq");

  // If no worker is attached anywhere (worker-only deployments set
  // CRAWLER_IN_APP=0), the dispatcher alone is enough — jobs wait in Redis.
  return state.mode;
}

// Attach a BullMQ processor in this process (used by server.js and worker.js).
export function attachCrawlWorker({ concurrency } = {}) {
  if (state.crawlWorker) return state.crawlWorker;
  const cfg = getConfig();
  const n = concurrency || cfg.queue.crawlConcurrency;
  setCrawlerMode("bullmq");
  state.crawlWorker = new Worker(
    "crawl",
    async (job) => {
      const task = job.data;
      const res = await crawlTask(task);
      return { ok: res.ok, reason: res.reason || null };
    },
    {
      connection: state.redis.duplicate(),
      prefix: `${cfg.redis.keyPrefix}q`,
      concurrency: n,
    }
  );
  state.crawlWorker.on("error", (err) => {
    state.lastError = String(err?.message || err);
  });
  return state.crawlWorker;
}

async function dispatchFrontier() {
  if (crawlerStats().paused) return;
  const cfg = getConfig().queue;
  // Only dispatch when jobs are actually being drained, otherwise we pile
  // up duplicate jobs in Redis.
  const counts = await state.crawlQueue.getJobCounts("waiting", "active", "delayed").catch(() => null);
  if (counts && counts.waiting + counts.active > cfg.dispatchBatch * 2) return;
  const tasks = await repo.claimCrawlTasks(cfg.dispatchBatch, "dispatcher");
  if (!tasks.length) return;
  await state.crawlQueue.addBulk(
    tasks.map((t, i) => ({ name: "crawl", data: t, opts: { jobId: `c:${t.url}` } }))
  ).catch((err) => {
    state.lastError = `addBulk: ${err?.message || err}`;
  });
}

/* --------------------------------------------------------------- scheduler */

export function startScheduler() {
  const cfg = getConfig().crawler;
  if (state.schedulerTimer) return;
  const run = async () => {
    try {
      const requeued = await repo.requeueStale(100);
      const refreshed = await repo.scheduleRefresh(cfg.refreshDays, cfg.refreshBatch);
      const deadOutbox = await repo.requeueDeadOutbox(200);
      if (requeued || refreshed || deadOutbox) {
        console.log(`[scheduler] requeued=${requeued} refreshed=${refreshed} outbox-retried=${deadOutbox}`);
      }
      await runTrustedDiscovery();
    } catch (err) {
      console.error("[scheduler] sweep failed:", err?.message || err);
    }
  };
  run().catch(() => {});
  state.schedulerTimer = setInterval(() => { run().catch(() => {}); }, Math.max(60, cfg.refreshIntervalHours) * 60 * 60 * 1000 / 4);
  state.schedulerTimer.unref?.();
}

async function runTrustedDiscovery() {
  const cfg = getConfig().crawler;
  if (!cfg.trustedDiscoveryUrls.length) return;
  const items = [];
  await Promise.all(cfg.trustedDiscoveryUrls.slice(0, 20).map(async (u) => {
    try {
      if (/\.xml(\.gz)?($|\?)/i.test(u)) {
        const found = await harvestSitemap(u);
        for (const f of found.slice(0, 200)) items.push({ url: f.url, host: hostOf(f.url), priority: 1, via: "sitemap" });
      } else {
        const entries = await harvestFeed(u);
        for (const e of entries.slice(0, 100)) {
          let norm;
          try { norm = normaliseUrl(e.url); } catch { return; }
          if (isSafeUrl(norm)) items.push({ url: norm, host: hostOf(norm), priority: 2, via: "feed" });
        }
      }
    } catch { /* trusted source temporarily down — fine */ }
  }));
  if (items.length) await repo.enqueueUrls(items.slice(0, 2000));
}

export async function stopQueues() {
  if (state.dispatcherTimer) { clearInterval(state.dispatcherTimer); state.dispatcherTimer = null; }
  if (state.schedulerTimer) { clearInterval(state.schedulerTimer); state.schedulerTimer = null; }
  stopDirectWorkers();
  try { await state.crawlWorker?.close(); } catch { /* ignore */ }
  try { await state.crawlQueue?.close(); } catch { /* ignore */ }
  try { await state.queueEvents?.close(); } catch { /* ignore */ }
  try { state.redis?.disconnect(); } catch { /* ignore */ }
  state.crawlWorker = null;
  state.crawlQueue = null;
  state.queueEvents = null;
  state.redis = null;
  state.mode = "none";
  state.healthy = false;
}

/* --------------------------------------------------- search result cache */

// Redis-backed TTL cache with a JSON codec. Never throws — cache misses just
// return null so a Redis outage degrades to slower searches, not failures.
export async function cacheGet(key) {
  try {
    const raw = await state.redis?.get(`${getConfig().redis.keyPrefix}cache:${key}`);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export async function cacheSet(key, value, ttlSeconds) {
  try {
    await state.redis?.set(
      `${getConfig().redis.keyPrefix}cache:${key}`,
      JSON.stringify(value),
      "EX",
      Math.max(5, ttlSeconds)
    );
  } catch { /* cache is best-effort */ }
}

export async function cacheInvalidatePrefix(prefix) {
  try {
    const full = `${getConfig().redis.keyPrefix}cache:${prefix}`;
    let cursor = "0";
    do {
      const [next, keys] = await state.redis.scan(cursor, "MATCH", `${full}*`, "COUNT", 200);
      cursor = next;
      if (keys.length) await state.redis.del(...keys);
    } while (cursor !== "0");
  } catch { /* best-effort */ }
}

export { seedFrontier, pauseCrawler, resumeCrawler };
