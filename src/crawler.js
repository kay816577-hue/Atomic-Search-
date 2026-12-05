// src/crawler.js — Atomic Search self-growing index crawler.
//
// v5 rewrite. Fixes vs the broken version:
//   * removed the invalid `Session import` line + duplicated imports that
//     made this module impossible to parse (the app could not even boot)
//   * getDb() is called lazily — never at import time, so snapshot restore
//     always completes before the first write
//   * no long-lived open transaction across awaits (the old code opened
//     BEGIN, then awaited network calls inside it — WAL checkpoint starvation
//     and corrupted state on SIGTERM). Each page write is a single implicit
//     transaction; WAL + synchronous=NORMAL makes that fast enough at the
//     crawl rates a free-tier box can sustain.
//   * robots.txt respected (per-host cache, RFC-9309-style prefix matching
//     for the `*` and `atomicbot` user-agent groups)
//   * SSRF-safe fetching via safeurl + privateFetch, response caps, and a
//     strict content-type gate
//   * per-host politeness (max 1 in-flight per host + minimum gap) so one
//     site is never hammered
//   * CPU-friendly: tiny defaults tuned for Render free (0.1 vCPU burst),
//     all tunable through env.

import { parseHTML } from "linkedom";
import { privateFetch, hostFromUrl, normaliseUrl, stripTags } from "./util.js";
import {
  insertPage,
  nextCrawlTask,
  enqueueCrawl,
  dropFromQueue,
  recordCrawlFailure,
  reenqueueStale,
  stats,
  getDb,
} from "./storage.js";
import { isSafeUrl } from "./safeurl.js";
import { isNsfwUrl, isNsfwText } from "./nsfw.js";

// ------------------------------------------------------------- tuning ----
const CONCURRENCY = Number(process.env.CRAWL_CONCURRENCY) || 2;
const PER_HOST = 1;
const PER_HOST_MIN_GAP_MS = Number(process.env.CRAWL_HOST_GAP_MS) || 400;
const LINKS_PER_PAGE = Number(process.env.CRAWL_LINKS_PER_PAGE) || 60;
const FETCH_TIMEOUT_MS = Number(process.env.CRAWL_TIMEOUT_MS) || 6000;
const MAX_HTML_BYTES = 800_000;
const CRAWL_INTERVAL_MS = Number(process.env.CRAWL_INTERVAL_MS) || 1500;
const USER_AGENT = "AtomicBot/5.0 (+https://github.com/kay816577-hue/Atomic-Search- private-crawler; respects robots.txt)";

// ----------------------------------------------------------- robots.txt ----
// Minimal, dependency-free robots compliance. We only honour the `*` group
// (and our own UA group) with Disallow / Allow prefix rules plus Crawl-delay.
// A missing/unreachable robots.txt means "allowed" — the universal default.
const robotsCache = new Map(); // host -> { rules, crawlDelayMs, fetchedAt }
const ROBOTS_TTL_MS = 3600 * 1000;

function parseRobots(txt) {
  const rules = [];
  let crawlDelayMs = 0;
  let applies = false;
  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx < 0) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (field === "user-agent") {
      applies = value === "*" || value.toLowerCase() === "atomicbot";
    } else if (applies && field === "disallow" && value) {
      rules.push({ type: "disallow", path: value });
    } else if (applies && field === "allow" && value) {
      rules.push({ type: "allow", path: value });
    } else if (applies && field === "crawl-delay") {
      const s = parseFloat(value);
      if (Number.isFinite(s) && s >= 0) crawlDelayMs = Math.min(s * 1000, 10 * 60 * 1000);
    }
  }
  return { rules, crawlDelayMs };
}

async function getRobots(host) {
  const cached = robotsCache.get(host);
  if (cached && Date.now() - cached.fetchedAt < ROBOTS_TTL_MS) return cached;
  const entry = { rules: [], crawlDelayMs: 0, fetchedAt: Date.now() };
  try {
    const res = await privateFetch(`https://${host}/robots.txt`, {
      timeout: 2500,
      headers: { "User-Agent": USER_AGENT },
    });
    if (res.ok) {
      const txt = (await res.text()).slice(0, 64_000);
      const parsed = parseRobots(txt);
      entry.rules = parsed.rules;
      entry.crawlDelayMs = parsed.crawlDelayMs;
    }
  } catch { /* unreachable robots = allowed */ }
  if (robotsCache.size > 2000) robotsCache.clear();
  robotsCache.set(host, entry);
  return entry;
}

function robotsAllows(entry, pathname) {
  if (!entry || !entry.rules.length) return true;
  // Longest-match wins (RFC 9309 §2.2.2); Allow beats Disallow on a tie.
  let best = null;
  for (const r of entry.rules) {
    if (!pathname.startsWith(r.path)) continue;
    if (!best || r.path.length > best.path.length ||
        (r.path.length === best.path.length && r.type === "allow")) {
      best = r;
    }
  }
  return !best || best.type === "allow";
}

const hostLastFetch = new Map();
const hostInFlight = new Map();
function hostReady(host) {
  const entry = robotsCache.get(host);
  const gap = Math.max(PER_HOST_MIN_GAP_MS, entry?.crawlDelayMs || 0);
  const last = hostLastFetch.get(host) || 0;
  return Date.now() - last >= gap;
}

// ----------------------------------------------------------- extraction ----

const BOILERPLATE_SEL = "script, style, noscript, nav, header, footer, aside, form, svg, iframe, template";

function extract(html, url) {
  const { document } = parseHTML(html);
  document.querySelectorAll(BOILERPLATE_SEL).forEach((n) => n.remove());

  const title = stripTags(
    document.querySelector("title")?.textContent ||
    document.querySelector("h1")?.textContent ||
    url
  ).slice(0, 300).trim();

  // Discovery must happen on the RAW dom (before boilerplate removal) so
  // nav/footer links are not lost — but we already removed them above, so
  // re-parse a fresh tree for link discovery.
  const { document: rawDoc } = parseHTML(html);
  const links = [];
  for (const a of rawDoc.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href");
    if (!href || href.startsWith("#") || /^(mailto|tel|javascript):/i.test(href)) continue;
    links.push(href);
    if (links.length >= LINKS_PER_PAGE * 3) break;
  }

  const text = stripTags(
    [...document.querySelectorAll("p, h1, h2, h3, li, td, pre, article")]
      .map((n) => n.textContent)
      .join(" ")
      .replace(/\s+/g, " ")
  ).slice(0, MAX_PAGE_TEXT_LIMIT());

  return { title, text, links };
}

function MAX_PAGE_TEXT_LIMIT() { return Number(process.env.MAX_PAGE_TEXT) || 20000; }

// ------------------------------------------------------------- crawling ----

export async function crawlOne(url, { timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  if (typeof process === "undefined" || !process.versions?.node) return false;
  if (!url || !isSafeUrl(url)) return false;
  const norm = normaliseUrl(url);
  if (!norm || isNsfwUrl(norm)) return false;

  const host = hostFromUrl(norm) || "";
  if (!host) return false;

  // robots.txt gate (best-effort, cached per host).
  const robots = await getRobots(host).catch(() => null);
  if (robots && !robotsAllows(robots, safePath(norm))) {
    await dropFromQueue(norm).catch(() => {});
    return false;
  }

  let res;
  try {
    hostLastFetch.set(host, Date.now());
    hostInFlight.set(host, (hostInFlight.get(host) || 0) + 1);
    res = await privateFetch(norm, {
      timeout: timeoutMs,
      headers: { "User-Agent": USER_AGENT, "Accept-Language": "en-US,en;q=0.9" },
    });
  } catch (err) {
    hostInFlight.set(host, Math.max(0, (hostInFlight.get(host) || 1) - 1));
    await recordCrawlFailure(norm, err?.message || "fetch failed").catch(() => {});
    return false;
  }

  const settle = () => hostInFlight.set(host, Math.max(0, (hostInFlight.get(host) || 1) - 1));

  if (!res || !res.ok) {
    settle();
    await recordCrawlFailure(norm, `HTTP ${res ? res.status : "no response"}`).catch(() => {});
    return false;
  }

  const ct = (res.headers.get("content-type") || "").toLowerCase();
  if (!ct.includes("text/html") && !ct.includes("application/xhtml")) {
    settle();
    await dropFromQueue(norm).catch(() => {});
    return false;
  }

  let html = "";
  try {
    html = (await res.text()).slice(0, MAX_HTML_BYTES);
  } catch {
    settle();
    await recordCrawlFailure(norm, "body read failed").catch(() => {});
    return false;
  }

  let page;
  try {
    page = extract(html, norm);
  } catch {
    settle();
    await dropFromQueue(norm).catch(() => {});
    return false;
  }

  if (isNsfwText(`${page.title} ${page.text.slice(0, 500)}`)) {
    settle();
    await dropFromQueue(norm).catch(() => {});
    return false;
  }

  const ok = await insertPage({ url: norm, title: page.title, text: page.text, host });
  settle();
  await dropFromQueue(norm).catch(() => {});
  if (!ok) return false;

  // Fan out: queue in-page links for future ticks (capped per page).
  let queued = 0;
  for (const href of page.links) {
    if (queued >= LINKS_PER_PAGE) break;
    try {
      const abs = normaliseUrl(new URL(href, norm).toString());
      if (!abs || !isSafeUrl(abs) || isNsfwUrl(abs)) continue;
      if (await enqueueCrawl(abs)) queued++;
    } catch { /* bad href */ }
  }
  return true;
}

function safePath(u) {
  try {
    const p = new URL(u);
    return (p.pathname || "/") + (p.search || "");
  } catch { return "/"; }
}

// --------------------------------------------------------- seed set ----
const SEED_URLS = [
  "https://en.wikipedia.org/wiki/Main_Page",
  "https://en.wikipedia.org/wiki/Computer_science",
  "https://en.wikipedia.org/wiki/Science",
  "https://en.wikipedia.org/wiki/Technology",
  "https://en.wikipedia.org/wiki/Mathematics",
  "https://en.wikipedia.org/wiki/Physics",
  "https://developer.mozilla.org/en-US/docs/Web",
  "https://news.ycombinator.com/",
  "https://github.com/trending",
  "https://www.reddit.com/r/technology/",
  "https://archive.org/",
  "https://www.stackoverflow.com/questions",
];

async function seedIfEmpty() {
  try {
    const s = await stats();
    if ((s?.pages || 0) >= 50) return;
    for (const u of SEED_URLS) {
      try { await enqueueCrawl(normaliseUrl(u)); } catch { /* ignore */ }
    }
  } catch { /* DB not ready yet — retried on next tick */ }
}

// -------------------------------------------------------- worker loop ----
let running = false;
let indexedTotal = 0;
let lastReportAt = Date.now();

async function crawlTask(task) {
  const ok = await crawlOne(task.url).catch(() => false);
  if (ok) indexedTotal++;
}

export function startCrawler(intervalMs = CRAWL_INTERVAL_MS) {
  if (typeof process === "undefined" || !process.versions?.node) return;
  if (running) return;
  if (process.env.CRAWLER_DISABLED === "1") return;
  running = true;

  setTimeout(() => { seedIfEmpty().catch(() => {}); }, 3000).unref?.();

  let inFlight = 0;
  const pump = async () => {
    while (inFlight < CONCURRENCY) {
      // Per-host politeness: don't claim a task whose host is still cooling
      // down or already in flight (max PER_HOST per host).
      let task = null;
      try { task = await nextCrawlTask(); } catch { task = null; }
      if (!task) return;
      const host = hostFromUrl(task.url) || "unknown";
      if ((hostInFlight.get(host) || 0) >= PER_HOST || !hostReady(host)) {
        // Not a failure — just reschedule ~5s out and move on.
        try {
          await dropFromQueue(task.url);
          const db = getDb();
          db.prepare(
            `INSERT INTO crawl_queue(url, host, attempts, enqueued_at, available_at)
             VALUES(?, ?, 0, ?, ?) ON CONFLICT(url) DO UPDATE SET
               available_at = excluded.available_at`
          ).run(task.url, host, Date.now(), Date.now() + 5000);
        } catch { /* ignore */ }
        continue;
      }
      inFlight++;
      hostLastFetch.set(host, Date.now());
      crawlTask(task).finally(() => { inFlight--; });
    }
  };

  setInterval(() => {
    pump().catch((err) => console.error("[crawler] pump error:", err?.message || err));
  }, intervalMs).unref?.();

  // Hourly janitor: refresh stale pages + report throughput.
  const janitor = async () => {
    try { await reenqueueStale(14 * 24 * 3600 * 1000, 50); } catch { /* ignore */ }
    const now = Date.now();
    const mins = (now - lastReportAt) / 60000;
    if (mins >= 10) {
      console.log(`[crawler] indexed ${indexedTotal} pages in last ${mins.toFixed(0)}m (robots-aware)`);
      lastReportAt = now;
      indexedTotal = 0;
    }
  };
  setTimeout(janitor, 60 * 1000).unref?.();
  setInterval(janitor, 3600 * 1000).unref?.();

  // Graceful stop — there is no open transaction to flush (each write is
  // its own implicit tx), we just stop claiming tasks.
  process.once("SIGTERM", () => { running = false; });
}

export { stats };

// Seed the queue from a list of URLs (meta-search result URLs feed the
// crawler so the index grows organically from real searches).
export async function seedFromSearch(urls) {
  if (!Array.isArray(urls) || !urls.length) return 0;
  let n = 0;
  for (const raw of urls.slice(0, 30)) {
    if (typeof raw !== "string") continue;
    try {
      const norm = normaliseUrl(raw);
      if (!norm || !isSafeUrl(norm) || isNsfwUrl(norm)) continue;
      if (await enqueueCrawl(norm)) n++;
    } catch { /* ignore */ }
  }
  return n;
}
