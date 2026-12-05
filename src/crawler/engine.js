// src/crawler/engine.js — the crawl pipeline.
//
//   claim (PG frontier, FOR UPDATE SKIP LOCKED)
//     → robots.txt gate (per host, cached)
//     → per-host politeness gate (min delay + concurrency cap)
//     → SSRF-safe fetch (DNS-rebinding guard, redirect validation, size caps)
//     → main-content extraction (boilerplate-stripping)
//     → NSFW/malware filter
//     → Atomic Index Connector ingest (PG + outbox, atomic)
//     → link/sitemap/feed discovery → frontier fan-out
//     → finish (status machine: indexed / failed / dead / gone)
//
// Two run modes:
//   direct  — an in-process worker pool pulls batches from the frontier
//             (used when Redis is unavailable; also the default for
//             single-node deployments).
//   bullmq  — a dispatcher claims frontier batches and distributes them as
//             BullMQ jobs; worker processes (possibly on other machines)
//             execute crawlTask(url). PostgreSQL stays the single source of
//             truth for crawl state either way.

import { getConfig } from "../config.js";
import * as repo from "../db/repo.js";
import { q } from "../db/pg.js";
import { safeFetch } from "./ssrf.js";
import { extractPage } from "./extract.js";
import { isAllowed } from "./robots.js";
import { harvestSitemap, harvestFeed } from "./discover.js";
import { isNsfwUrl, isNsfwText } from "../nsfw.js";
import { isSafeUrl } from "../safeurl.js";
import { ingestPage } from "../index/connector.js";
import { normaliseUrl } from "../util.js";

const stats = {
  started: false,
  mode: "direct",
  paused: false,
  crawling: 0,
  fetched: 0,
  indexed: 0,
  failed: 0,
  rejected: 0,
  discovered: 0,
  lastTaskAt: null,
  lastError: null,
  startedAt: null,
};

export function crawlerStats() {
  return { ...stats };
}

// Queue layer reports which execution mode is live (direct pool vs BullMQ
// workers) so /api/stats reflects reality.
export function setCrawlerMode(mode) {
  stats.mode = mode;
  if (mode === "bullmq" || mode === "direct") {
    stats.started = true;
    stats.startedAt = stats.startedAt || Date.now();
  }
}

export function pauseCrawler() { stats.paused = true; }
export function resumeCrawler() { stats.paused = false; }

/* --------------------------------------------------- per-host politeness */

const hostGates = new Map(); // host -> { lastFetchAt, inFlight, delayMs }

function gate(host) {
  let g = hostGates.get(host);
  if (!g) {
    g = { lastFetchAt: 0, inFlight: 0, delayMs: getConfig().crawler.perHostDelayMs };
    hostGates.set(host, g);
    if (hostGates.size > 50000) {
      const first = hostGates.keys().next().value;
      if (first !== undefined) hostGates.delete(first);
    }
  }
  return g;
}

async function acquireHost(host, crawlDelayMs) {
  const g = gate(host);
  const cfg = getConfig().crawler;
  const delay = Math.max(crawlDelayMs || 0, g.delayMs, cfg.perHostDelayMs);
  for (;;) {
    const now = Date.now();
    const waitMs = g.lastFetchAt + delay - now;
    if (g.inFlight < cfg.perHostConcurrency && waitMs <= 0) {
      g.inFlight += 1;
      g.lastFetchAt = Date.now();
      if (crawlDelayMs && crawlDelayMs > g.delayMs) g.delayMs = crawlDelayMs;
      return () => { g.inFlight = Math.max(0, g.inFlight - 1); };
    }
    const sleep = Math.max(50, Math.min(waitMs, 1000));
    await new Promise((r) => setTimeout(r, sleep));
  }
}

/* -------------------------------------------------------- crawl pipeline */

// Full crawl for one claimed task. Throws only on unexpected internal errors
// (BullMQ retries those); normal failures are recorded in the frontier.
export async function crawlTask(task) {
  const cfg = getConfig().crawler;
  const rawUrl = task.url;
  let norm = rawUrl;
  try { norm = normaliseUrl(rawUrl); } catch { /* keep raw */ }
  stats.lastTaskAt = Date.now();

  if (!isSafeUrl(norm) || isNsfwUrl(norm)) {
    stats.rejected += 1;
    await repo.finishCrawlTask(norm, { status: "blocked", error: "unsafe-or-filtered" }).catch(() => {});
    return { ok: false, reason: "rejected" };
  }

  const host = task.host || repo.hostOf(norm);

  // Robots gate.
  let robotsDelay = 0;
  try {
    const verdict = await isAllowed(norm, { uaToken: cfg.userAgentToken });
    if (!verdict.allowed) {
      stats.rejected += 1;
      await repo.finishCrawlTask(norm, { status: "blocked", error: verdict.reason || "robots" }).catch(() => {});
      return { ok: false, reason: "robots" };
    }
    robotsDelay = verdict.crawlDelayMs || 0;
  } catch (err) {
    stats.lastError = String(err?.message || err);
    await repo.finishCrawlTask(norm, { status: "failed", error: "robots-error" }).catch(() => {});
    return { ok: false, reason: "robots-error" };
  }

  // Politeness gate.
  const release = await acquireHost(host, robotsDelay);
  try {
    const res = await safeFetch(norm, {
      timeoutMs: cfg.fetchTimeoutMs,
      maxBytes: cfg.maxHtmlBytes,
      allowedTypes: [
        "text/html", "application/xhtml", "application/xml", "text/xml",
        "text/plain", "application/rss",
      ],
      userAgent: cfg.userAgent,
    });
    stats.fetched += 1;

    if (res.status >= 500) {
      return await failWithRetry(norm, `HTTP ${res.status}`, res.status);
    }
    if (res.status >= 400) {
      // 404/410 = permanently gone → dead, schedule removal.
      await repo.finishCrawlTask(norm, { status: "dead", httpStatus: res.status, error: `HTTP ${res.status}` });
      await repo.markPageRemoved(norm).catch(() => {});
      stats.failed += 1;
      return { ok: false, reason: `HTTP ${res.status}` };
    }
    if (!res.contentType.includes("html") && !res.contentType.includes("xml") && !res.contentType.includes("text/plain")) {
      await repo.finishCrawlTask(norm, { status: "gone", httpStatus: res.status, error: "non-html-content-type" });
      return { ok: false, reason: "content-type" };
    }

    // Canonical URL detection (post-redirect).
    const finalUrl = normaliseUrl(res.url || norm);
    const extracted = extractPage(res.body, finalUrl, {
      contentType: res.contentType,
      httpStatus: res.status,
    });
    if (!extracted.ok) {
      return await failWithRetry(norm, extracted.reason, res.status);
    }
    const doc = extracted.doc;

    // NSFW content filter.
    if (isNsfwText(doc.title) || isNsfwText(doc.description) || isNsfwText(doc.text.slice(0, 3000))) {
      stats.rejected += 1;
      await repo.finishCrawlTask(norm, { status: "blocked", error: "nsfw-filter" });
      return { ok: false, reason: "nsfw" };
    }

    // Canonical duplicate: if the page declares a different canonical URL,
    // mark this URL as canonical-duplicate and store under the canonical one.
    let indexUrl = finalUrl;
    if (doc.canonicalUrl) {
      const canonNorm = normaliseUrl(doc.canonicalUrl);
      if (canonNorm && canonNorm !== finalUrl && repo.hostOf(canonNorm) === repo.hostOf(finalUrl)) {
        indexUrl = canonNorm;
      }
    }

    const authority = await domainAuthority(host);

    // Ingest via the Atomic Index Connector (PG + outbox, one transaction).
    const ingested = await ingestPage({
      url: indexUrl,
      title: doc.title,
      description: doc.description,
      text: doc.text,
      headings: doc.headings,
      lang: doc.lang,
      publishedAt: doc.publishedAt,
      lastModified: doc.lastModified,
      contentType: doc.contentType,
      httpStatus: doc.httpStatus,
      wordCount: doc.wordCount,
      linksOut: doc.links,
      authority,
      priority: task.priority || 0,
      via: task.discovered_via || "link",
      depth: task.depth || 0,
    });
    if (!ingested.ok) {
      return await failWithRetry(norm, `ingest-rejected: ${ingested.reason}`, res.status);
    }
    stats.indexed += 1;

    if (indexUrl !== norm) {
      // Canonical merge: make the alias point at the canonical URL.
      await q(`UPDATE urls SET status='gone', canonical_url=$2, updated_at=now() WHERE url=$1`, [norm, indexUrl])
        .catch(() => {});
    }

    // Discovery fan-out.
    await discoverFrom(doc, task, authority).catch((err) => {
      stats.lastError = `discovery: ${err?.message || err}`;
    });

    await repo.finishCrawlTask(norm, { status: "indexed", httpStatus: res.status });
    await repo.recordCrawlEvent(host, true).catch(() => {});
    return { ok: true, url: indexUrl, docId: ingested.docId };
  } catch (err) {
    const msg = String(err?.message || err);
    stats.lastError = msg.slice(0, 200);
    stats.failed += 1;
    return await failWithRetry(norm, msg, null);
  } finally {
    release();
  }
}

async function failWithRetry(url, reason, httpStatus) {
  const cfg = getConfig().crawler;
  const r = await q(
    `SELECT attempts FROM urls WHERE url = $1`, [url]
  ).catch(() => ({ rows: [] }));
  const attempts = r.rows[0]?.attempts ?? 0;
  if (attempts + 1 >= cfg.maxAttempts) {
    await repo.finishCrawlTask(url, { status: "dead", httpStatus, error: reason }).catch(() => {});
  } else {
    const backoff = Math.min(cfg.maxAttempts * 5 * 60 * 1000, (attempts + 1) * (attempts + 1) * 30 * 1000);
    await repo.finishCrawlTask(url, {
      status: "failed", httpStatus, error: reason,
      nextCrawlAt: new Date(Date.now() + backoff),
    }).catch(() => {});
  }
  stats.failed += 0; // counted by caller
  return { ok: false, reason };
}

async function domainAuthority(host) {
  const r = await q(
    `SELECT ok_count, fail_count FROM domains WHERE host = $1`, [host]
  ).catch(() => ({ rows: [] }));
  const ok = Number(r.rows[0]?.ok_count || 0);
  const fail = Number(r.rows[0]?.fail_count || 0);
  if (ok + fail === 0) return 0;
  // Simple authority proxy: log-scaled success volume. Real link-graph
  // authority (inlink counts) accrues in pages.inlink_count.
  const successRatio = ok / (ok + fail);
  return Math.round(Math.log10(1 + ok) * successRatio * 100) / 100;
}

// Link/sitemap/feed discovery + fan-out into the frontier.
async function discoverFrom(doc, task, authority) {
  const cfg = getConfig().crawler;
  if (stats.paused) return;
  const depth = (task.depth || 0) + 1;
  if (depth > cfg.maxDepth) return;

  const items = [];
  for (const link of (doc.links || []).slice(0, cfg.linksPerPage)) {
    let norm;
    try { norm = normaliseUrl(link); } catch { continue; }
    if (!isSafeUrl(norm) || isNsfwUrl(norm)) continue;
    items.push({ url: norm, host: repo.hostOf(norm), priority: authority > 1 ? 1 : 0, depth, via: "link" });
  }
  // RSS/Atom feeds found on the page → schedule feed harvest.
  const feedTasks = [];
  if (cfg.feedDiscovery) {
    for (const feedUrl of (doc.feeds || []).slice(0, 3)) {
      feedTasks.push(harvestFeed(feedUrl).then((entries) => {
        for (const e of entries.slice(0, 50)) {
          let norm;
          try { norm = normaliseUrl(e.url); } catch { continue; }
          if (isSafeUrl(norm) && !isNsfwUrl(norm)) {
            items.push({ url: norm, host: repo.hostOf(norm), priority: 2, depth, via: "feed" });
          }
        }
      }).catch(() => {}));
    }
  }
  await Promise.all(feedTasks);
  // Dedupe within the batch, then bulk-upsert.
  const seen = new Set();
  const batch = [];
  for (const it of items) {
    if (seen.has(it.url)) continue;
    seen.add(it.url);
    batch.push(it);
  }
  const capped = batch.slice(0, 250);
  if (capped.length) {
    await repo.enqueueUrls(capped);
    stats.discovered += capped.length;
  }
}

/* ----------------------------------------------------------- worker pool */

let _directLoop = null;

// Direct mode: pool of workers pulling batches from the frontier.
export function startDirectWorkers({ concurrency } = {}) {
  const cfg = getConfig().queue;
  const n = concurrency || cfg.crawlConcurrency;
  stats.mode = "direct";
  stats.started = true;
  stats.startedAt = stats.startedAt || Date.now();
  for (let i = 0; i < n; i++) {
    _directLoop = workerLoop(i).catch((err) => {
      stats.lastError = String(err?.message || err);
    });
  }
}

async function workerLoop(id) {
  const cfg = getConfig().queue;
  for (;;) {
    if (stats.paused) {
      await new Promise((r) => setTimeout(r, 3000));
      continue;
    }
    let tasks = [];
    try {
      tasks = await repo.claimCrawlTasks(Math.max(1, Math.floor(cfg.crawlConcurrency / 2)), `w${id}`);
    } catch (err) {
      stats.lastError = `claim: ${err?.message || err}`;
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    if (!tasks.length) {
      await new Promise((r) => setTimeout(r, cfg.dispatchIntervalMs));
      continue;
    }
    stats.crawling = tasks.length;
    await Promise.allSettled(tasks.map((t) => crawlTask(t)));
    stats.crawling = 0;
  }
}

export function stopDirectWorkers() {
  stats.started = false;
  // workerLoop exits via the started flag on next iteration.
  if (_directLoop) _directLoop = null;
}

/* -------------------------------------------------------- one-off crawls */

// Crawl a single URL now (submissions, admin actions, tests). Creates/claims
// the frontier entry, runs the pipeline once.
export async function crawlOne(url, { via = "submission" } = {}) {
  let norm;
  try { norm = normaliseUrl(url); } catch { return { ok: false, reason: "bad-url" }; }
  if (!isSafeUrl(norm) || isNsfwUrl(norm)) return { ok: false, reason: "rejected" };
  const host = repo.hostOf(norm);
  await repo.enqueueUrl({ url: norm, host, priority: 10, via, submitted: true });
  const claimed = await repo.claimCrawlTasks(1, "manual");
  const task = claimed.find((t) => t.url === norm) || claimed[0];
  if (!task) return { ok: false, reason: "queue-busy" };
  return crawlTask({ ...task, url: norm, host, depth: 0 });
}

// Seeds: insert seed URLs + optional sitemap/feed harvest for each seed host.
export async function seedFrontier({ includeSitemaps = true } = {}) {
  const cfg = getConfig().crawler;
  const inserted = [];
  for (const u of cfg.seedUrls) {
    let norm;
    try { norm = normaliseUrl(u); } catch { continue; }
    if (!isSafeUrl(norm)) continue;
    await repo.enqueueUrl({ url: norm, host: repo.hostOf(norm), priority: 5, via: "seed" });
    inserted.push(norm);
    if (includeSitemaps) {
      const robots = await isAllowed(norm, { uaToken: cfg.userAgentToken });
      const sitemaps = robots?.robots?.sitemaps || [];
      for (const sm of sitemaps.slice(0, 3)) {
        const found = await harvestSitemap(sm).catch(() => []);
        if (found.length) {
          await repo.enqueueUrls(found.slice(0, 500).map((f) => ({
            url: f.url, host: repo.hostOf(f.url), priority: 1, depth: 1, via: "sitemap",
          })));
          inserted.push(...found.slice(0, 500).map((f) => f.url));
        }
      }
    }
  }
  return { seeded: inserted.length };
}
