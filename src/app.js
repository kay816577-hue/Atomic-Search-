// Unified Hono application — the same app file is mounted by the Node,
// Vercel and Cloudflare Pages adapters. Kept intentionally tiny. All routes
// are stateless and never log user-identifying information.

import { Hono } from "hono";
import { cors } from "hono/cors";
import { metaSearch, engineHealth } from "./aggregator.js";
import { metaImages } from "./images.js";
import { proxyHandler } from "./proxy.js";
import { safetyCheck } from "./safety.js";
import { resolveInstant } from "./instant.js";
import {
  cacheGet,
  cacheSet,
  searchPages,
  addSubmission,
  enqueueCrawl,
  stats as storageStats,
  pruneIndex,
  clearIndex,
} from "./storage.js";
import { isSafeUrl } from "./safeurl.js";
import { scanDownload, scanBuffer } from "./scan.js";
import { crawlOne, seedFromSearch } from "./crawler.js";
import { isNsfwResult, isNsfwText, isNsfwUrl } from "./nsfw.js";
import { requestSnapshot, forceSnapshot, getSyncStatus } from "./git_sync.js";
import { buildAiRoutes, aiStatus } from "./ai.js";
import { compress } from "hono/compress";

const SEARCH_TTL = 30 * 60 * 1000; // 30 min per page — good enough, not stale
const IMAGE_TTL = 30 * 60 * 1000;
const SAFETY_TTL = 60 * 60 * 1000; // 1h (under the 24h cache in safety.js)

function privacyHeaders() {
  return {
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
    // Disable every browser side-channel we can: FLoC, Topics, sensors,
    // autoplay, XR, payment, serial/USB/HID/MIDI, sync-xhr. Anything the
    // UI doesn't need is explicitly off.
    "Permissions-Policy":
      "interest-cohort=(), browsing-topics=(), attribution-reporting=(), " +
      "geolocation=(), camera=(), microphone=(), payment=(), " +
      "accelerometer=(), gyroscope=(), magnetometer=(), ambient-light-sensor=(), " +
      "usb=(), serial=(), hid=(), midi=(), bluetooth=(), " +
      "xr-spatial-tracking=(), autoplay=(), fullscreen=(self), picture-in-picture=(), " +
      "sync-xhr=(), display-capture=(), encrypted-media=(), screen-wake-lock=(), " +
      "clipboard-read=(), clipboard-write=(self), publickey-credentials-get=()",
    "Cache-Control": "no-store",
  };
}

function securityHeaders() {
  // Strict security posture. CSP allows only same-origin resources plus the
  // two things the UI actually uses: Google's favicon-service for host
  // icons, and inline CSS inside theme previews. No external scripts, no
  // frames, no connect-src beyond self so the frontend can't accidentally
  // beacon off-site.
  const csp =
    "default-src 'self'; " +
    "script-src 'self'; " +
    "style-src 'self' 'unsafe-inline'; " +
    // All third-party images (thumbnails, preview cards) are relayed through
    // /api/img so the browser only ever talks to us. Same for favicons if
    // the operator enables the built-in favicon endpoint.
    "img-src 'self' data:; " +
    "media-src 'self' data:; " +
    "connect-src 'self'; " +
    "worker-src 'self' blob:; " +
    "manifest-src 'self'; " +
    "frame-ancestors 'none'; " +
    "form-action 'self'; " +
    "base-uri 'self'; " +
    "upgrade-insecure-requests; " +
    "object-src 'none'";
  return {
    "Content-Security-Policy": csp,
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-DNS-Prefetch-Control": "off",
    "Origin-Agent-Cluster": "?1",
    // HSTS is only meaningful over TLS; safe to set anyway and let browsers
    // ignore it on HTTP. Two years, no preload (operators can opt in).
    "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  };
}

// ---------- Per-IP rate limiter (token bucket) ----------
// Keyed by a non-cryptographic hash of the client IP (we don't need it to
// be reversible — we just want NOT to store raw IPs). Bucket state is
// entirely in memory and is garbage-collected when the bucket refills.
const RATE_CAPACITY = Number(process.env.RATE_CAPACITY) || 120; // v3: 60 → 120 rpm
const RATE_REFILL_PER_MS = RATE_CAPACITY / 60000; // refills continuously at RATE_CAPACITY/min
const RATE_BUCKETS = new Map(); // hash -> { tokens, updated }
const RATE_MAX_BUCKETS = 8192;

function hashIp(ip) {
  // 32-bit FNV-1a. Fast, cross-runtime, no node:crypto dependency.
  let h = 0x811c9dc5;
  for (let i = 0; i < ip.length; i++) {
    h ^= ip.charCodeAt(i);
    h = (h * 0x01000193) >>> 0;
  }
  return h.toString(16);
}

function getClientIp(c) {
  // Honour common proxy headers when the deployment explicitly trusts them
  // (set TRUSTED_PROXY=1). Otherwise we fall back to a constant — we don't
  // want to rate-limit by a forgeable header.
  const trusted = (typeof process !== "undefined" && process.env?.TRUSTED_PROXY) === "1";
  if (trusted) {
    const xff = c.req.header("x-forwarded-for");
    if (xff) return xff.split(",")[0].trim();
    const cf = c.req.header("cf-connecting-ip");
    if (cf) return cf.trim();
  }
  return "anon"; // single bucket — better than a per-deployment flood
}

function rateLimitTake(c, cost = 1) {
  const key = hashIp(getClientIp(c));
  const now = Date.now();
  let b = RATE_BUCKETS.get(key);
  if (!b) {
    // Evict oldest bucket when we're about to exceed the cap (rough LRU —
    // Map preserves insertion order).
    if (RATE_BUCKETS.size >= RATE_MAX_BUCKETS) {
      const firstKey = RATE_BUCKETS.keys().next().value;
      if (firstKey) RATE_BUCKETS.delete(firstKey);
    }
    b = { tokens: RATE_CAPACITY, updated: now };
    RATE_BUCKETS.set(key, b);
  } else {
    const refill = (now - b.updated) * RATE_REFILL_PER_MS;
    if (refill > 0) {
      b.tokens = Math.min(RATE_CAPACITY, b.tokens + refill);
      b.updated = now;
    }
  }
  if (b.tokens < cost) return false;
  b.tokens -= cost;
  return true;
}

// Fire-and-forget: eagerly crawl the top result URLs in parallel so the
// Atomic index grows on every search (instead of waiting 5s per tick), and
// enqueue the rest for the background crawler to pick up. NSFW URLs are
// excluded from both the eager crawl and the queue — we never index them.
// Kicks off eager crawls for the top N URLs and queues the rest. Returns a
// promise that resolves when the top `awaitTop` eager crawls settle OR when
// `awaitBudgetMs` elapses (whichever comes first). Callers can `await` this
// slice to guarantee freshly-indexed Atomic hits surface on the very first
// search, while still letting the rest of the crawl run in the background.
function growIndex(
  results,
  { eager = 10, queueCap = 30, awaitTop = 0, awaitBudgetMs = 2500 } = {}
) {
  try {
    const urls = (results || [])
      .map((r) => r?.url)
      .filter((u) => u && isSafeUrl(u) && !isNsfwUrl(u));
    const head = urls.slice(0, eager);
    const eagerPromises = head.map((u) =>
      crawlOne(u, { timeoutMs: 5000 }).catch(() => false)
    );
    for (const u of urls.slice(eager, queueCap)) {
      enqueueCrawl(u).catch(() => {});
    }
    if (awaitTop > 0 && eagerPromises.length) {
      const topSlice = eagerPromises.slice(0, awaitTop);
      return Promise.race([
        Promise.all(topSlice),
        new Promise((r) => setTimeout(r, awaitBudgetMs)),
      ]).then(() => {});
    }
  } catch { /* ignore */ }
  return Promise.resolve();
}

// Build the Atomic-index-enriched result objects for a given query from the
// current storage snapshot. Pulled out so we can run it both before and
// after the eager crawl without duplicating the scoring/shaping logic.
async function buildOwnResults(q) {
  const ownRaw = await searchPages(q, 30).catch(() => []);
  return ownRaw.map((p) => {
    const score = scoreOwnIndexRow(p, q);
    const titleHit =
      (p.title || "").toLowerCase().includes((q || "").toLowerCase()) ||
      (q || "")
        .toLowerCase()
        .split(/\s+/)
        .filter((t) => t.length >= 2)
        .every((t) => (p.title || "").toLowerCase().includes(t));
    const snippet = (p.text || "").slice(0, 240);
    return {
      url: p.url,
      host: p.host,
      title: p.title,
      text: p.text,
      snippet,
      engine: "atomic-index",
      engines: ["atomic-index"],
      score,
      titleHit,
      ownIndex: true,
      // Per-signal diagnostics so the UI "Why this result?" panel has the
      // same shape as meta-fused results. Values are normalised 0..1 the
      // same way ranking.js produces them.
      subScores: {
        bm25: titleHit ? 0.9 : 0.3,
        titleMatch: titleHit ? 1.0 : 0.2,
        agreement: 0,
        authority: 0,
        rrf: 0,
        structure: 0,
        proximity: titleHit ? 0.5 : 0, // v5: shape parity with aggregator
      },
      signals: {
        agreement: 1,
        popularHostTier: 0,
        ownIndex: true,
        titleExact: !!titleHit,
        titlePrefix: false,
        homepage: false,
        keywordCoverage: titleHit ? 1 : 0,
      },
      // Rich preview block — same shape as aggregator.enrichPreviews
      // produces, so the frontend can render every result uniformly.
      preview: snippet
        ? {
            source: "Atomic index",
            title: p.title,
            text: snippet.length > 360 ? snippet.slice(0, 360).trimEnd() + "…" : snippet,
            thumbnail: null,
          }
        : null,
    };
  });
}

// Semantic-ish scoring for own-index rows. We don't have embeddings (no
// external API, no local model that fits in Render free RAM), so we
// approximate relevance with three cheap signals:
//   (a) token COVERAGE in the title — fraction of query tokens present
//   (b) token COVERAGE in the body
//   (c) PHRASE proximity — whole-query match in title/body
// Title matches dominate. A title that covers ALL query tokens beats a
// body that just mentions one of them. Recency is a small tie-breaker.
const STOPWORDS = new Set([
  "the", "a", "an", "of", "is", "are", "to", "in", "on", "for", "and", "or",
  "it", "be", "was", "were", "by", "at", "as", "this", "that", "with",
  "from", "what", "who", "why", "how", "do", "does", "did",
]);
// Cap how many results from a single host can appear in the top N, so
// one domain can't monopolise the top of the page even if it genuinely
// has many relevant pages. Results that exceed the cap get pushed below
// the top window (they're still returned, just ranked lower).
function diversifyByHost(list, opts = {}) {
  const topWindow = Math.max(5, Number(opts.topWindow) || 20);
  const perHost = Math.max(1, Number(opts.perHost) || 2);
  const head = [];
  const tail = [];
  const counts = new Map();
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } };
  for (const r of list) {
    if (head.length >= topWindow) { tail.push(r); continue; }
    const h = hostOf(r.url);
    const n = counts.get(h) || 0;
    if (h && n >= perHost) { tail.push(r); continue; }
    head.push(r);
    if (h) counts.set(h, n + 1);
  }
  return [...head, ...tail];
}

// Generate related-search suggestions from the query + top titles. Pure
// heuristic — no external API. Picks common intent-expanding suffixes
// and lifts out noun-ish tokens from top result titles so users see
// refinements that actually exist in the corpus, not random guesses.
const RELATED_SUFFIXES = [
  "tutorial",
  "explained",
  "examples",
  "vs",
  "documentation",
  "open source",
  "github",
  "wikipedia",
];
function buildRelated(q, results) {
  if (!q || q.length < 2) return [];
  const base = q.trim();
  const out = new Set();
  for (const suf of RELATED_SUFFIXES) {
    if (out.size >= 6) break;
    if (!base.toLowerCase().includes(suf)) out.add(`${base} ${suf}`);
  }
  // Mine prominent non-stopword tokens from top 5 titles as query expansions.
  const seenTok = new Set(base.toLowerCase().split(/\s+/));
  const tokFreq = new Map();
  for (const r of (results || []).slice(0, 8)) {
    const words = String(r?.title || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
    for (const w of words) {
      if (w.length < 4 || STOPWORDS.has(w) || seenTok.has(w)) continue;
      tokFreq.set(w, (tokFreq.get(w) || 0) + 1);
    }
  }
  const topTok = [...tokFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
  for (const [w] of topTok) {
    if (out.size >= 8) break;
    out.add(`${base} ${w}`);
  }
  return [...out];
}

// "Did you mean" — fires only when the user's query has zero strong
// matches in the merged result set OR when a single top-ranked result
// title has a close-but-not-exact match. This stays honest: we never
// invent a correction; we only surface one that exists in our corpus.
function buildDidYouMean(q, results) {
  if (!q) return null;
  const lower = q.toLowerCase().trim();
  // If any top-3 title starts with the same word sequence as the query,
  // there's nothing to suggest.
  for (const r of (results || []).slice(0, 3)) {
    const t = String(r?.title || "").toLowerCase();
    if (t.includes(lower)) return null;
  }
  // Fuzzy-match against top title tokens. Small edit distance over the
  // FIRST word of each title, looking for a near-match to the first
  // query token.
  const firstQ = lower.split(/\s+/)[0] || "";
  if (firstQ.length < 4) return null;
  let best = null;
  for (const r of (results || []).slice(0, 10)) {
    const firstT = String(r?.title || "").toLowerCase().split(/\s+/)[0] || "";
    if (!firstT || firstT === firstQ) continue;
    const d = levenshtein(firstQ, firstT);
    if (d <= 0 || d > 2) continue;
    if (!best || d < best.d) best = { d, word: firstT };
  }
  if (!best) return null;
  const suggested = q.replace(new RegExp("^" + firstQ, "i"), best.word);
  return { suggested, original: q };
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m) return n;
  if (!n) return m;
  const row = new Array(n + 1);
  for (let j = 0; j <= n; j++) row[j] = j;
  for (let i = 1; i <= m; i++) {
    let prev = row[0]; row[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = row[j];
      row[j] = a[i - 1] === b[j - 1]
        ? prev
        : 1 + Math.min(prev, row[j - 1], row[j]);
      prev = tmp;
    }
  }
  return row[n];
}

function scoreOwnIndexRow(row, query) {
  const q = (query || "").toLowerCase().trim();
  if (!q) return 0;
  const title = (row.title || "").toLowerCase();
  const text = (row.text || "").toLowerCase();
  const host = (row.host || "").toLowerCase();
  const url = (row.url || "").toLowerCase();
  const rawTokens = q.split(/\s+/).filter((t) => t.length >= 2);
  const tokens = rawTokens.filter((t) => !STOPWORDS.has(t));
  const denom = Math.max(1, tokens.length || rawTokens.length);
  const effTokens = tokens.length ? tokens : rawTokens;

  let titleHits = 0;
  let textHits = 0;
  let hostHits = 0;
  let urlHits = 0;
  for (const t of effTokens) {
    if (title.includes(t)) titleHits += 1;
    if (text.includes(t)) textHits += 1;
    if (host.includes(t)) hostHits += 1;
    else if (url.includes(t)) urlHits += 1;
  }
  const titleCoverage = titleHits / denom;
  const textCoverage = textHits / denom;
  const hostCoverage = hostHits / denom;

  // Base score: title dominates (~5x body). Host matches worth a lot —
  // a token appearing in the domain name is a very strong intent signal
  // (e.g. query "wikipedia" vs host en.wikipedia.org).
  let score = titleCoverage * 12 + textCoverage * 2 + hostCoverage * 6 + (urlHits / denom) * 1.5;
  if (titleCoverage === 1) score += 4; // all tokens present in title
  if (hostCoverage === 1 && denom <= 3) score += 2;
  if (textCoverage === 1) score += 1;

  // Phrase proximity — the whole query showing up verbatim is a strong
  // signal, especially in the title.
  if (q.length >= 4) {
    if (title.includes(q)) score += 5;
    else if (text.includes(q)) score += 2;
  }

  // Adjacent-token bonus: if two query tokens appear within a short
  // window in the title, that's a much tighter match than two random
  // tokens 40 words apart. We approximate this by checking each
  // consecutive pair as a bigram in the title.
  if (effTokens.length >= 2) {
    for (let i = 0; i < effTokens.length - 1; i++) {
      const bigram = effTokens[i] + " " + effTokens[i + 1];
      if (title.includes(bigram)) score += 1.5;
      else if (text.includes(bigram)) score += 0.5;
    }
  }

  // Title-length prior: a 3-word title with all 3 tokens is a much
  // tighter match than a 50-word title that happens to include the
  // tokens somewhere.
  const titleLen = Math.max(1, title.split(/\s+/).length);
  if (titleHits === denom && titleLen <= denom * 3) score += 1.5;

  // Authoritative-host bonus. These are broad reference hubs we trust
  // more than a random blog — a match there is worth extra. Tiny list
  // on purpose; full domain reputation is out of scope.
  const AUTH_HOSTS = /(^|\.)(wikipedia\.org|github\.com|mozilla\.org|mdn\.io|stackoverflow\.com|archive\.org|wikibooks\.org|wikiquote\.org|news\.ycombinator\.com|reddit\.com)$/;
  if (AUTH_HOSTS.test(host)) score += 1;

  // Small freshness bonus — pages crawled in the last week.
  const age = Math.max(0, Date.now() - (row.indexed_at || 0));
  if (age < 7 * 24 * 3600 * 1000) score += 0.5;
  else if (age > 90 * 24 * 3600 * 1000) score -= 0.3; // stale penalty

  // Thin-body penalty: we already reject <200-char bodies at insert
  // time, but older rows may slip through. Nudge them down.
  if ((row.text || "").length < 400) score -= 0.5;

  return score;
}

export function buildApp() {
  const app = new Hono();

  app.use("*", compress()); // gzip every text response — big win on slow links
  app.use("*", cors({ origin: "*", allowHeaders: ["Content-Type"] }));
  app.use("*", async (c, next) => {
    await next();
    for (const [k, v] of Object.entries(privacyHeaders())) {
      // Explicit Cache-Control (static assets) wins over the blanket no-store.
      if (k === "Cache-Control" && c.res.headers.get("cache-control")) continue;
      c.res.headers.set(k, v);
    }
    // /proxy responses are consumed inside the same-origin Safe-view iframe,
    // so we must NOT hand them DENY/frame-ancestors 'none'. The proxy
    // handler itself already strips upstream cookies + CSP + HSTS.
    if (!new URL(c.req.url).pathname.startsWith("/proxy")) {
      for (const [k, v] of Object.entries(securityHeaders())) c.res.headers.set(k, v);
    } else {
      c.res.headers.set("X-Frame-Options", "SAMEORIGIN");
      c.res.headers.set("Content-Security-Policy", "frame-ancestors 'self'");
      c.res.headers.set("Referrer-Policy", "no-referrer");
    }
  });

  // ---- Health / readiness -------------------------------------------------
  // /api/health: cheap liveness probe (Render health check). Never touches
  // the DB or network — must answer in microseconds so free-tier cold starts
  // and keepalive pings stay fast.
  const BOOTED_AT = Date.now();
  app.get("/api/health", (c) =>
    c.json({
      ok: true,
      version: "5.0.0",
      uptime_s: Math.floor((Date.now() - BOOTED_AT) / 1000),
      time: Date.now(),
    })
  );

  // /api/ready: deeper probe — actually opens the DB so operators learn
  // about a broken data dir instead of a green-but-dead instance.
  app.get("/api/ready", async (c) => {
    try {
      const s = await storageStats();
      return c.json({ ok: true, db: "ok", pages: s.pages, queue: s.queue });
    } catch (err) {
      return c.json({ ok: false, db: "error", message: String(err?.message || err) }, 503);
    }
  });

  // ---- Admin auth ----------------------------------------------------------
  // All mutating /api/admin/* routes require `Authorization: Bearer
  // $ADMIN_TOKEN`. When ADMIN_TOKEN is unset the endpoints answer 503
  // instead of silently working unauthenticated (secure default).
  function requireAdmin(c) {
    const expected = (process.env.ADMIN_TOKEN || "").trim();
    if (!expected) return { ok: false, why: "ADMIN_TOKEN is not configured on this server" };
    const got = (c.req.header("authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (got.length !== expected.length) return { ok: false, why: "unauthorized" };
    // Constant-time-ish compare (avoids trivial timing oracles).
    let diff = 0;
    for (let i = 0; i < expected.length; i++) diff |= got.charCodeAt(i) ^ expected.charCodeAt(i);
    if (diff !== 0) return { ok: false, why: "unauthorized" };
    return { ok: true };
  }

  const adminGuard = async (c, next) => {
    const { ok, why } = requireAdmin(c);
    if (!ok) {
      return c.json({ ok: false, error: why }, why === "unauthorized" ? 401 : 503);
    }
    await next();
  };
  app.use("/api/admin/*", adminGuard);

  app.get("/api/stats", async (c) => {
    const s = await storageStats();
    return c.json({
      ...s,
      engines: engineHealth(),
      // Lets the UI badge "snapshot synced N min ago" instead of leaving
      // the user guessing whether persistence is working.
      indexSync: getSyncStatus(),
    });
  });
  app.get("/api/health/engines", (c) => c.json(engineHealth()));

  // Admin: sweep junk rows that would fail today's quality gate (error
  // pages, login walls, thin placeholders, bot-check pages) without
  // touching the rest of the index.
  app.post("/api/admin/prune-index", async (c) => {
    const r = await pruneIndex();
    return c.json({ ok: true, ...r });
  });

  // Admin: wipe the Atomic index completely (pages + crawl queue + dead).
  // Use when the accumulated index is so messy you want a clean restart.
  // Cache and user submissions are preserved.
  app.post("/api/admin/clear-index", async (c) => {
    const ok = await clearIndex();
    return c.json({ ok });
  });

  // Admin: snapshot the index to the GitHub data branch right now. Used
  // when the operator has just submitted a batch of URLs and wants to
  // checkpoint the index immediately instead of waiting for the periodic
  // push. No-ops if GH_INDEX_PAT isn't configured.
  app.post("/api/admin/push-index", async (c) => {
    // Prefer the cheap path (re-uses the already-initialised clone).
    let kicked = await requestSnapshot();
    if (!kicked) {
      // Fall back to a full force-push (re-clones the data branch). Slower
      // but still correct if startIndexSync hasn't run yet.
      kicked = await forceSnapshot();
    }
    return c.json({ ok: kicked });
  });

  app.get("/api/search", async (c) => {
    try {
      return await searchHandler(c);
    } catch (err) {
      // Never let a thrown error bubble up as a 500 HTML page — the
      // frontend decodes JSON unconditionally, and a non-JSON body is
      // what causes the user-visible "Something went wrong" banner.
      // Log the root cause for ops but always reply with a shaped JSON
      // error the UI can render gracefully.
      console.error("/api/search error:", err?.stack || err);
      return c.json(
        {
          query: (c.req.query("q") || "").trim(),
          results: [],
          page: 1,
          hasMore: false,
          error: "search_failed",
          message: String(err?.message || err || "search failed"),
        },
        200
      );
    }
  });

  async function searchHandler(c) {
    // Rate limit — 60 rpm per client (hashed-IP token bucket, in-memory only).
    if (!rateLimitTake(c, 1)) {
      return c.json(
        { query: "", results: [], page: 1, hasMore: false, error: "rate_limited" },
        429,
        { "Retry-After": "30" }
      );
    }
    const qRaw = (c.req.query("q") || "").trim();
    if (!qRaw) return c.json({ query: "", results: [], page: 1, hasMore: false });
    // Support Google-style `site:domain.com` operator. We strip it from the
    // query before running meta / own-index search (so it doesn't pollute
    // token scoring) and then post-filter every result to that host suffix.
    // Multiple site: operators are ANDed, but pragmatically 1 is the norm.
    let siteFilter = null;
    const q = qRaw.replace(/\bsite:([\w.-]+)/gi, (_m, host) => {
      siteFilter = (siteFilter || []).concat([host.toLowerCase()]);
      return "";
    }).replace(/\s+/g, " ").trim();
    const matchesSite = (url) => {
      if (!siteFilter) return true;
      try {
        const h = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
        return siteFilter.some((s) => h === s || h.endsWith("." + s));
      } catch { return false; }
    };
    if (!q) return c.json({ query: "", results: [], page: 1, hasMore: false });
    // NSFW-intent queries get zero results. This is deliberate and not a
    // soft "safe search toggle" — the engine refuses to serve adult content
    // in any mode.
    if (isNsfwText(q)) {
      return c.json({
        query: q,
        results: [],
        page: 1,
        hasMore: false,
        filtered: true,
        message: "Adult content is not served by Atomic Search.",
      });
    }
    const page = Math.max(1, Math.min(20, Number(c.req.query("page")) || 1));
    const perPage = Math.max(10, Math.min(200, Number(c.req.query("per_page")) || 50));
    const key = `search:${q.toLowerCase()}:p${page}:n${perPage}`;

    // Helper: pulls the strong / tail Atomic-hit buckets out of the current
    // index state. Runs multiple times per request (before meta, after eager
    // crawl, and on cache hits) so every response reflects the freshest
    // index, not a stale snapshot from when the query was first cached.
    const splitOwn = async () => {
      const scored = await buildOwnResults(q);
      const fused = scored
        .filter((r) => r.titleHit && r.score >= 3)
        .sort((a, b) => b.score - a.score)
        .slice(0, 15);
      const tail = scored
        .filter((r) => r.titleHit && r.score >= 1 && !fused.find((f) => f.url === r.url))
        .sort((a, b) => b.score - a.score);
      return { fused, tail };
    };

    const cached = await cacheGet(key);
    if (cached) {
      // Re-run the own-index query LIVE even on cache hits. The meta slice
      // and ordering come from the cached response, but any pages we've
      // crawled since the cache was written get merged in so users actually
      // see the Atomic index growing instead of a frozen "0 from Atomic".
      const { fused, tail } = await splitOwn();
      const freshOwn = [...fused, ...tail];
      const seenCached = new Set();
      const ownTopFresh = [];
      const rest = [];
      for (const r of freshOwn) {
        if (!r.url || seenCached.has(r.url)) continue;
        seenCached.add(r.url);
        ownTopFresh.push(r);
      }
      for (const r of cached.results || []) {
        if (!r?.url) continue;
        if (r.ownIndex) continue; // replaced by freshOwn
        if (seenCached.has(r.url)) continue;
        seenCached.add(r.url);
        rest.push(r);
      }
      ownTopFresh.sort((a, b) => (b.score || 0) - (a.score || 0));
      const filteredFresh = [...ownTopFresh, ...rest].filter((r) => matchesSite(r.url));
      const diversifiedFresh = diversifyByHost(filteredFresh, { topWindow: 20, perHost: 2 });
      const mergedFresh = diversifiedFresh.slice(0, perPage);
      const ownIndexCount = mergedFresh.filter((r) => r.ownIndex).length;
      const relatedFresh = buildRelated(q, mergedFresh);
      const didYouMeanFresh = mergedFresh.length === 0 ? null : buildDidYouMean(q, mergedFresh);
      // Fire-and-forget: keep growing the index on repeat searches too.
      growIndex(mergedFresh).catch(() => {});
      return c.json({ ...cached, query: q, results: mergedFresh, ownIndexCount, related: relatedFresh, didYouMean: didYouMeanFresh, siteFilter, cached: true });
    }

    // Cold path: first time we've seen this query (in this cache window).
    // 1. Snapshot own-index hits we already have.
    // 2. Run meta search with strong hits fused into the RRF pool.
    // 3. Kick off eager crawl of top meta URLs and AWAIT a bounded slice so
    //    genuinely new results already exist in our index by the time we
    //    respond — i.e. the very first search for a new query can still
    //    show Atomic hits, not just on the repeat.
    // 4. Re-query own-index to pick up pages crawled during step 3.
    let { fused: ownFused, tail: ownTailPool } = await splitOwn();

    // Kick off tool-style instant answers IN PARALLEL with the provider
    // fan-out so they never add a serial wait to the response.
    const instantPromise =
      page === 1 ? resolveInstant(q).catch(() => null) : Promise.resolve(null);

    const meta = await metaSearch(q, {
      page,
      perPage,
      extraLists: ownFused.length ? [ownFused] : [],
    });

    // Eager-crawl top 3 meta URLs with a tight 1.2s budget. The rest are
    // queued for the background crawler as usual. Kept short: this is on
    // the critical path of a first-search response.
    await growIndex(meta.results, { awaitTop: 3, awaitBudgetMs: 1200 }).catch(() => {});
    // Re-query so newly-indexed pages surface on this same response.
    ({ fused: ownFused, tail: ownTailPool } = await splitOwn());

    // Order of precedence (top → bottom):
    //   1. Strong Atomic-index hits (our own crawler found & title-matched)
    //   2. Wikipedia knowledge card, if present
    //   3. Remaining Startpage / meta results in their RRF order
    //   4. Weaker Atomic-index tail matches (recall safety net)
    // The aggregator already fuses ownFused into its RRF pool, so "own"
    // items can appear anywhere in meta.results; we pull them to the top
    // here to honour the user's preference for Atomic-first surfacing.
    const seen = new Set();
    const ownTop = [];
    const wikiTop = [];
    const metaRest = [];
    // Seed ownTop from the *post-crawl* splitOwn so newly-indexed pages are
    // included even if they weren't in the meta.results RRF pool.
    for (const r of ownFused) {
      if (!r?.url || seen.has(r.url)) continue;
      seen.add(r.url);
      ownTop.push(r);
    }
    for (const r of meta.results) {
      if (!r?.url || seen.has(r.url)) continue;
      seen.add(r.url);
      if (r.ownIndex) { ownTop.push(r); continue; }
      if (/en\.wikipedia\.org\/wiki\//i.test(r.url)) { wikiTop.push(r); continue; }
      metaRest.push(r);
    }
    ownTop.sort((a, b) => (b.score || 0) - (a.score || 0));
    const wikiHead = wikiTop.slice(0, 1);
    const wikiRest = wikiTop.slice(1);

    const ownTail = [];
    const ownCap = page === 1 ? 10 : 20;
    for (const r of ownTailPool.slice(0, ownCap)) {
      if (seen.has(r.url)) continue;
      seen.add(r.url);
      ownTail.push({ ...r, engines: ["atomic-index"] });
    }

    const ordered = [...ownTop, ...wikiHead, ...metaRest, ...wikiRest, ...ownTail]
      .filter((r) => !isNsfwResult(r))
      .filter((r) => matchesSite(r.url));

    // Google-like domain diversity: in the top 20 positions, cap any single
    // host to 2 results so one domain can't monopolise the fold. Remaining
    // hits from that host still appear lower down — we just don't let them
    // stack. Wikipedia knowledge cards are exempt (they're already deduped).
    const diversified = diversifyByHost(ordered, { topWindow: 20, perHost: 2 });

    const merged = diversified.slice(0, perPage);
    const ownIndexCount = merged.filter((r) => r.ownIndex).length;

    // Did-you-mean + related searches are cheap and helpful hints. Neither
    // requires a separate API call — both are derived from the query itself
    // and the titles of the top results.
    const related = buildRelated(q, merged);
    const didYouMean = merged.length === 0 ? null : buildDidYouMean(q, merged);

    // Tool-style instant answers (calculator, time, unit / currency convert,
    // definition, weather, dice / coin / random) override the meta
    // Wikipedia-first instant slot on page 1 because they're more precise.
    // Already running in parallel — just wait for the tail (max 2s).
    let instantOverride = meta.instant;
    if (page === 1) {
      const tool = await Promise.race([
        instantPromise,
        new Promise((r) => setTimeout(() => r(null), 2000)),
      ]);
      if (tool) instantOverride = tool;
    }
    const out = { ...meta, query: q, results: merged, ownIndexCount, related, didYouMean, siteFilter, instant: instantOverride };
    await cacheSet(key, out, SEARCH_TTL);
    // The eager slice already awaited top-5; fire-and-forget the rest so the
    // index keeps growing in the background without adding latency.
    growIndex(merged, { eager: 10, queueCap: 40 }).catch(() => {});
    // Also seed every URL the meta engines returned (not just the
    // re-ranked, de-duplicated slice) so tail results feed the crawler.
    seedFromSearch((meta.results || []).map((r) => r.url)).catch(() => {});
    return c.json(out);
  }

  app.get("/api/images", async (c) => {
    const q = (c.req.query("q") || "").trim();
    if (!q) return c.json({ query: "", results: [] });
    const key = `images:${q.toLowerCase()}`;
    const cached = await cacheGet(key);
    if (cached) return c.json({ ...cached, cached: true });
    const data = await metaImages(q);
    await cacheSet(key, data, IMAGE_TTL);
    return c.json(data);
  });

  // ---- Image relay ----------------------------------------------------------
  // GET /api/img?url=<third-party image url>
  //
  // The ONLY way the frontend loads remote thumbnails. This keeps the CSP at
  // `img-src 'self' data:` (the browser never talks to ad networks, and the
  // remote host never sees the user's IP — a privacy win, not just CSP
  // hygiene; this is what "image relay" means end-to-end).
  //
  // Guards: SSRF-safe URL validation, http(s) only, image content-type only,
  // 3 MB size cap, 5 s timeout, per-IP rate limit, public cache 1 h.
  const IMG_MAX_BYTES = 3 * 1024 * 1024;
  app.get("/api/img", async (c) => {
    const raw = (c.req.query("url") || "").trim();
    if (!rateLimitTake(c, 1)) {
      return c.text("rate limited", 429, { "Retry-After": "30" });
    }
    let target;
    try { target = new URL(raw); } catch { return c.text("bad url", 400); }
    if (!/^https?:$/.test(target.protocol)) return c.text("bad protocol", 400);
    if (!isSafeUrl(target.toString())) return c.text("blocked", 403);

    try {
      const upstream = await fetch(target.toString(), {
        headers: {
          "User-Agent": "AtomicBot/5.0 (image relay)",
          "Accept": "image/*",
          "Referer": target.origin + "/",
        },
        redirect: "follow",
        signal: AbortSignal.timeout(5000),
      });
      if (!upstream.ok) return c.text("upstream error", 502);
      const ct = (upstream.headers.get("content-type") || "").toLowerCase();
      if (!ct.startsWith("image/") && !ct.includes("svg")) {
        return c.text("not an image", 415);
      }
      const len = Number(upstream.headers.get("content-length") || 0);
      if (len > IMG_MAX_BYTES) return c.text("too large", 413);
      const buf = await upstream.arrayBuffer();
      if (buf.byteLength > IMG_MAX_BYTES) return c.text("too large", 413);
      return new Response(buf, {
        status: 200,
        headers: {
          "Content-Type": ct || "image/jpeg",
          "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400",
          "X-Relayed-For": target.hostname.slice(0, 60),
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      return c.text("relay failed", 502);
    }
  });

  // ---- Favicon relay ---------------------------------------------------------
  // Host icons for result cards, relayed like /api/img so the browser never
  // contacts Google's favicon service directly (CSP img-src stays 'self').
  const FAVICON_MEM = new Map(); // host -> { buf, ct, at }
  const FAVICON_MEM_MAX = 512;
  app.get("/api/favicon", async (c) => {
    const host = (c.req.query("host") || "").trim().toLowerCase().replace(/^www\./, "").slice(0, 120);
    if (!rateLimitTake(c, 1)) return c.text("rate limited", 429);
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(host)) return c.text("bad host", 400);

    const hit = FAVICON_MEM.get(host);
    if (hit && Date.now() - hit.at < 86400 * 1000) {
      return new Response(hit.buf, { headers: { "Content-Type": hit.ct, "Cache-Control": "public, max-age=86400" } });
    }

    try {
      const upstream = await fetch(
        `https://www.google.com/s2/favicons?sz=32&domain=${encodeURIComponent(host)}`,
        { signal: AbortSignal.timeout(4000), redirect: "follow" }
      );
      if (!upstream.ok) return c.text("upstream error", 502);
      const buf = await upstream.arrayBuffer();
      const ct = (upstream.headers.get("content-type") || "image/png").toLowerCase();
      if (!ct.startsWith("image/")) return c.text("not an image", 415);
      if (FAVICON_MEM.size >= FAVICON_MEM_MAX) {
        const first = FAVICON_MEM.keys().next().value;
        if (first) FAVICON_MEM.delete(first);
      }
      FAVICON_MEM.set(host, { buf, ct, at: Date.now() });
      return new Response(buf, {
        headers: { "Content-Type": ct, "Cache-Control": "public, max-age=86400" },
      });
    } catch {
      return c.text("relay failed", 502);
    }
  });

  // --- Public v1 API ---
  // Zero-config, no-key, CORS-open mirror of the internal endpoints so
  // third-party apps can consume Atomic directly from any Render/Vercel
  // deployment. Shares the same per-IP rate limit (60 rpm) as the UI.
  // Intentionally just forwards to the existing handlers via app.fetch
  // so behaviour stays in lockstep.
  // Kept ASCII-only: HTTP header values are ByteString, so any char > 0xFF
  // (e.g. em-dash U+2014) makes Headers.set throw with a ByteString error.
  const ATTRIBUTION_TEXT =
    "Powered by Atomic Search - https://github.com/kay816577-hue/Atomic-Search-";
  const v1Forward = (inner) => async (c) => {
    const url = new URL(c.req.url);
    url.pathname = inner;
    // Strip accept-encoding: the inner response body is re-read (cloned +
    // parsed) to splice the attribution field, so it must arrive
    // uncompressed even when the original client asked for gzip.
    const innerHeaders = new Headers(c.req.raw.headers);
    innerHeaders.delete("accept-encoding");
    const req = new Request(url.toString(), {
      method: c.req.method,
      headers: innerHeaders,
    });
    const res = await app.fetch(req);
    // Ensure CORS-open for v1 regardless of caller origin.
    res.headers.set("Access-Control-Allow-Origin", "*");
    res.headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
    // Attribution — consumers are expected to credit Atomic Search. The
    // header is informational; the `attribution` JSON field is where
    // UI-rendering consumers should pull the credit text from.
    res.headers.set("X-Powered-By", "Atomic Search");
    res.headers.set("X-Atomic-Attribution", ATTRIBUTION_TEXT);
    // Splice the attribution field into JSON bodies only. Anything else
    // (health pings, plain-text errors) passes through unchanged.
    const ctype = res.headers.get("content-type") || "";
    if (ctype.includes("application/json")) {
      try {
        const body = await res.clone().json();
        if (body && typeof body === "object" && !Array.isArray(body)) {
          body.attribution = ATTRIBUTION_TEXT;
          const merged = new Response(JSON.stringify(body), {
            status: res.status,
            headers: res.headers,
          });
          merged.headers.set("content-type", "application/json; charset=utf-8");
          return merged;
        }
      } catch {
        // Body wasn't JSON after all — fall through to the original res.
      }
    }
    return res;
  };
  app.get("/api/v1/search", v1Forward("/api/search"));
  app.get("/api/v1/images", v1Forward("/api/images"));
  app.get("/api/v1/stats", v1Forward("/api/stats"));
  app.get("/api/v1/health", v1Forward("/api/health"));

  // AI feature removed — the synthesized-answer experience was unreliable
  // at this scale and the user asked to drop it entirely. If we ever want
  // it back, restore computeAi / /api/ai / rememberAnswer from git history.

  app.post("/api/submit", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const url = (body.url || "").trim();
    if (!isSafeUrl(url)) return c.json({ ok: false, error: "Invalid URL" }, 400);
    // v3: refuse 18+ and gambling domains at the submit edge too, not just
    // in the crawler. Keeps the submissions table clean from the start.
    if (isNsfwUrl(url)) return c.json({ ok: false, error: "URL domain is blocked" }, 400);
    await addSubmission(url);
    // Kick an eager crawl so the submitted URL enters the Atomic index on
    // the next tick, and fire-and-forget a snapshot request so the GitHub
    // data branch captures it within the normal interval window.
    crawlOne(url, { timeoutMs: 5000 }).catch(() => {});
    requestSnapshot().catch(() => {});
    return c.json({ ok: true });
  });

  // Batch safety lookup — clients call this with up to 20 URLs at a time so
  // we can overlay a risk dot on each result card without a request-per-URL.
  app.post("/api/safety/batch", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const urls = Array.isArray(body.urls) ? body.urls.slice(0, 20) : [];
    const results = await Promise.all(
      urls.map(async (u) => {
        if (!isSafeUrl(u)) return { url: u, verdict: "unknown" };
        const ck = `safetyapi:${u}`;
        const cached = await cacheGet(ck);
        if (cached) return { url: u, ...cached, cached: true };
        const s = await safetyCheck(u);
        await cacheSet(ck, s, SAFETY_TTL);
        return { url: u, ...s };
      })
    );
    return c.json({ results });
  });

  // Safety check — returns a VT verdict for a URL. Called by the /go
  // interstitial and by any client that wants to risk-rate a link.
  app.get("/api/safety", async (c) => {
    const url = (c.req.query("url") || "").trim();
    if (!isSafeUrl(url)) return c.json({ verdict: "unknown", error: "invalid-url" });
    const cacheKey = `safetyapi:${url}`;
    const cached = await cacheGet(cacheKey);
    if (cached) return c.json({ url, ...cached, cached: true });
    const summary = await safetyCheck(url);
    await cacheSet(cacheKey, summary, SAFETY_TTL);
    return c.json({ url, ...summary });
  });

  // /go is the click-through safety interstitial. It runs an instant VT
  // lookup (cached verdict is ~1ms; fresh lookups under 400ms) and then
  // offers the user two clearly-labelled choices:
  //   • View via Atomic proxy — secure & private (IP hidden, cookies stripped)
  //   • Open directly           — fast & reliable, leaks your IP to the site
  // The page is framework-free HTML + a tiny inline script (no external JS).
  app.get("/go", async (c) => {
    const target = (c.req.query("url") || "").trim();
    if (!isSafeUrl(target)) {
      return c.html(
        `<!doctype html><meta charset="utf-8"><title>Blocked</title>` +
          `<p>Blocked: target URL is not safe to load.</p>`,
        400
      );
    }
    let host = target;
    try { host = new URL(target).hostname.replace(/^www\./, ""); } catch { /* ignore */ }

    // Kick off the scan server-side so the HTML already has the verdict
    // (cached → <1ms, uncached → ~300ms). If it takes longer than 600ms we
    // serve the page with a "scanning…" state and let the browser refresh
    // the verdict via /api/safety.
    const scanStartedAt = Date.now();
    const summaryOrNull = await Promise.race([
      safetyCheck(target).catch(() => null),
      new Promise((r) => setTimeout(() => r(null), 600)),
    ]);
    const scanMs = Date.now() - scanStartedAt;
    const summary = summaryOrNull || { verdict: "pending" };
    const verdict = summary.verdict || "unknown";
    const color = verdict === "clean" ? "#16a34a"
      : verdict === "suspicious" ? "#f59e0b"
      : verdict === "malicious" ? "#dc2626"
      : verdict === "pending" ? "#6366f1"
      : "#6b7280";
    const blurb = verdict === "clean" ? `No security vendors flagged this URL.`
      : verdict === "suspicious" ? `${summary.suspicious || 0} vendor(s) flagged this URL as suspicious.`
      : verdict === "malicious" ? `${summary.malicious || 0} vendor(s) flagged this URL as malicious.`
      : verdict === "unscanned" ? `Safety scanning is not configured on this server.`
      : verdict === "pending" ? `Scanning with VirusTotal…`
      : `This URL has not been analysed yet.`;
    const proxyUrl = `/proxy?url=${encodeURIComponent(target)}`;
    const directUrl = target.replace(/"/g, "&quot;");
    const escHost = host.replace(/</g, "&lt;");
    const escTarget = target.replace(/</g, "&lt;").replace(/"/g, "&quot;");
    const proxyLabel = verdict === "malicious" ? "View via proxy anyway" : "View via Atomic proxy";
    const directLabel = verdict === "malicious" ? "Open directly (unsafe)" : "Open directly";
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>Safety check — Atomic Search</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="stylesheet" href="/css/themes.css">
<link rel="stylesheet" href="/css/styles.css">
<style>
  .go-card{max-width:640px;margin:56px auto;padding:28px;}
  .go-verdict{display:flex;align-items:center;gap:12px;margin-bottom:12px;flex-wrap:wrap}
  .go-dot{display:inline-block;width:12px;height:12px;border-radius:50%;background:${color};box-shadow:0 0 0 3px ${color}22}
  .go-dot.pending{animation:pulse 1.1s ease-in-out infinite}
  @keyframes pulse{0%,100%{transform:scale(1);opacity:1}50%{transform:scale(.72);opacity:.55}}
  .go-verdict-label{font-weight:700;text-transform:capitalize;font-size:15px}
  .go-scan-ms{margin-left:auto;font-size:12px;color:var(--text-dim)}
  .go-box{border:1px solid var(--border);border-radius:14px;padding:20px;margin:18px 0 22px;background:var(--bg-elev,#1a1a22)}
  .go-url{margin:4px 0 0;color:var(--text-dim);font-size:13px;word-break:break-all}
  .go-actions{display:grid;grid-template-columns:1fr 1fr;gap:12px}
  .go-btn{display:block;padding:14px 18px;border-radius:12px;text-decoration:none;border:1px solid var(--border);transition:transform .08s ease}
  .go-btn:hover{transform:translateY(-1px)}
  .go-btn strong{display:block;font-size:15px;margin-bottom:2px}
  .go-btn small{display:block;color:var(--text-dim);font-size:12px;line-height:1.4}
  .go-btn.primary{background:var(--accent);color:#fff;border-color:transparent}
  .go-btn.primary small{color:#ffffffcc}
  .go-btn.direct{background:var(--bg-elev-2,transparent);color:var(--text)}
  .go-foot{margin-top:18px;display:flex;gap:16px;align-items:center;color:var(--text-dim);font-size:12px}
  .go-foot a{color:var(--text-dim)}
  @media(max-width:520px){.go-actions{grid-template-columns:1fr}}
</style>
</head><body data-theme="atom-dark" class="interstitial">
<main class="go-card">
  <h1 style="margin:0 0 4px">Leaving Atomic Search</h1>
  <p style="color:var(--text-dim);margin:0 0 18px">Before we send you on, we scanned this link with VirusTotal.</p>
  <div class="go-box">
    <div class="go-verdict">
      <span id="go-dot" class="go-dot ${verdict === "pending" ? "pending" : ""}"></span>
      <span id="go-label" class="go-verdict-label">${verdict}</span>
      <span class="go-scan-ms" id="go-scan-ms">${verdict === "pending" ? "scanning…" : `scanned in ${scanMs}ms`}</span>
    </div>
    <p id="go-blurb" style="margin:2px 0 0">${blurb}</p>
    <p class="go-url"><strong>${escHost}</strong> &nbsp; <span>${escTarget}</span></p>
  </div>
  <div class="go-actions">
    <a class="go-btn primary" href="${proxyUrl}">
      <strong>View via Atomic proxy</strong>
      <small>Secure &amp; private — your IP and cookies stay hidden.</small>
    </a>
    <a class="go-btn direct" href="${directUrl}" rel="noreferrer noopener nofollow">
      <strong>Open directly</strong>
      <small>Fast &amp; reliable — but the site will see your IP.</small>
    </a>
  </div>
  <div class="go-foot">
    <a href="/">← Back to results</a>
    <span>No history saved. Atomic never logs which links you click.</span>
  </div>
</main>
${verdict === "pending" ? `<script>
(async () => {
  try {
    const r = await fetch('/api/safety?url=' + encodeURIComponent(${JSON.stringify(target)}));
    const s = await r.json();
    const dot = document.getElementById('go-dot');
    const label = document.getElementById('go-label');
    const blurb = document.getElementById('go-blurb');
    const ms = document.getElementById('go-scan-ms');
    const color = s.verdict === 'clean' ? '#16a34a'
      : s.verdict === 'suspicious' ? '#f59e0b'
      : s.verdict === 'malicious' ? '#dc2626'
      : '#6b7280';
    dot.classList.remove('pending');
    dot.style.background = color;
    dot.style.boxShadow = '0 0 0 3px ' + color + '22';
    label.textContent = s.verdict || 'unknown';
    ms.textContent = 'scanned';
    blurb.textContent = s.verdict === 'clean' ? 'No security vendors flagged this URL.'
      : s.verdict === 'suspicious' ? (s.suspicious || 0) + ' vendor(s) flagged this URL as suspicious.'
      : s.verdict === 'malicious' ? (s.malicious || 0) + ' vendor(s) flagged this URL as malicious.'
      : s.verdict === 'unscanned' ? 'Safety scanning is not configured on this server.'
      : 'This URL has not been analysed yet.';
  } catch (e) { /* ignore */ }
})();
</script>` : ""}
</body></html>`;
    return c.html(html);
  });

  app.all("/proxy", async (c) => {
    const url = c.req.query("url") || "";
    // `sv=1` marks the request as coming from the Safe-view sandbox, so
    // the proxy injects the warning banner on top.
    const safeView = c.req.query("sv") === "1";
    return proxyHandler(url, { safeView });
  });

  // Auth / sign-in was removed in the v2 redesign. Atomic is now strictly
  // anonymous — no accounts, no cookies, no per-user state on the server.
  // Any legacy `/api/auth/*` request just 410s so old links don't silently
  // succeed with stale cookies.
  app.all("/api/auth/*", (c) =>
    c.json({ ok: false, error: "Sign-in has been removed. Atomic is fully anonymous." }, 410)
  );

  // Safety scanner — public, no login required. The Scan tab uses these
  // endpoints to let anyone check a URL or upload a file against VirusTotal
  // before opening / running it. All three modes share hash-first caching so
  // "known" files/URLs return instantly and we don't hammer VT.
  //
  //   • POST /api/scan/url      — scan a URL (domain/resource-level verdict)
  //   • POST /api/scan/file     — download a URL, hash it, check the file
  //   • POST /api/scan/upload   — multipart upload a file directly, scan it
  app.post("/api/scan/url", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const url = (body.url || "").trim();
    if (!url) return c.json({ ok: false, error: "Missing URL." }, 400);
    if (!isSafeUrl(url)) return c.json({ ok: false, error: "URL is not allowed." }, 400);
    const s = await safetyCheck(url);
    return c.json({ ok: true, url, ...s });
  });

  app.post("/api/scan/file", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const url = (body.url || "").trim();
    if (!url) return c.json({ ok: false, error: "Missing URL." }, 400);
    const out = await scanDownload(url);
    return c.json(out);
  });

  app.post("/api/scan/upload", async (c) => {
    try {
      const form = await c.req.parseBody();
      const file = form?.file;
      if (!file || typeof file === "string") {
        return c.json({ ok: false, error: "No file uploaded." }, 400);
      }
      const buf = Buffer.from(await file.arrayBuffer());
      const name = file.name || "upload.bin";
      const out = await scanBuffer(buf, name);
      return c.json(out);
    } catch (e) {
      return c.json({ ok: false, error: String(e?.message || e) }, 400);
    }
  });

  // ---- Atomic AI -----------------------------------------------------------
  // Server-side AI assistant (SSE streaming). Sources, in priority order:
  //   1. Atomic's own index (crawler) — cited as [n] with links
  //   2. Live meta-search results — cited as [n]
  //   3. The GLM model's own knowledge — labelled as model knowledge
  // Env-gated: set ZAI_API_KEY / ZAI_BASE_URL (or OPENAI_API_KEY /
  // OPENAI_API_BASE) to enable. Without keys /api/ai/status reports
  // configured:false and the UI hides the mode — never a fake answer.
  try {
    const ai = buildAiRoutes({ rateLimiter: rateLimitTake });
    app.route("/api/ai", ai);
  } catch (err) {
    console.error("AI routes failed to mount:", err?.message || err);
  }
  app.get("/api/ai-status", async (c) => {
    try { const { probeAi } = await import("./ai.js"); await probeAi(); } catch { /* ignore */ }
    return c.json(aiStatus());
  });

  return app;
}
