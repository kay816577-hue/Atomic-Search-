// src/crawler/robots.js — robots.txt compliance.
// Fetches + caches robots.txt per host (TTL configurable), parses User-agent,
// Disallow/Allow, Sitemap and Crawl-delay directives, and answers
// isAllowed(url) / crawlDelayMs(host) / sitemaps(host).
// We honour robots.txt strictly: disallowed URLs are never fetched, never
// parsed, never indexed.

import { safeFetch } from "./ssrf.js";

const DIRECTIVE_RE = /^([a-zA-Z-]+)\s*:\s*(.*)$/;

export function parseRobots(txt) {
  const groups = []; // { agents: string[], allow: [], disallow: [] }
  const sitemaps = [];
  let crawlDelay = null;
  let current = null;
  let lastWasAgent = false;

  for (const rawLine of String(txt || "").split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const m = DIRECTIVE_RE.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "user-agent") {
      if (!lastWasAgent || !current) {
        current = { agents: [], allow: [], disallow: [] };
        groups.push(current);
      }
      current.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) {
      // Directives before any User-agent group: ignore per RFC-ish behaviour.
      continue;
    }
    if (key === "allow") {
      if (val) current.allow.push(val);
    } else if (key === "disallow") {
      if (val) current.disallow.push(val);
      else current.disallow.push(""); // "Disallow:" with empty value = allow all (record for completeness)
    } else if (key === "crawl-delay") {
      const d = parseFloat(val);
      if (Number.isFinite(d)) crawlDelay = Math.min(60, Math.max(0, d));
    } else if (key === "sitemap") {
      if (/^https?:\/\//i.test(val)) sitemaps.push(val);
    }
  }
  return { groups, sitemaps, crawlDelaySeconds: crawlDelay };
}

function matchGroup(parsed, uaToken) {
  const ua = (uaToken || "*").toLowerCase();
  // Longest-match wins: pick the group whose agent name is the longest
  // prefix/suffix match of our token, else the '*' group.
  let best = null;
  let bestLen = -1;
  for (const g of parsed.groups) {
    for (const a of g.agents) {
      if (a === "*" && bestLen < 0) { best = g; bestLen = 0; continue; }
      if (ua.includes(a) || a.includes(ua)) {
        if (a.length > bestLen) { best = g; bestLen = a.length; }
      }
    }
  }
  return best;
}

function ruleMatches(rule, path) {
  // Google-style: '*' wildcard + '$' end anchor, prefix match otherwise.
  const hasWild = rule.includes("*") || rule.includes("$");
  if (!hasWild) return path.startsWith(rule);
  const re = new RegExp(
    "^" + rule.replace(/[.+?^{}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\$/, "$")
  );
  return re.test(path);
}

export function isPathAllowed(parsed, uaToken, url) {
  const group = matchGroup(parsed, uaToken);
  if (!group) return true;
  let u;
  try { u = new URL(url); } catch { return false; }
  const path = (u.pathname || "/") + (u.search || "");
  // Longest matching rule wins; Allow beats Disallow on equal length.
  let best = null; // { len, allow }
  for (const d of group.disallow) {
    if (d === "") continue; // empty disallow = allow all
    if (ruleMatches(d, path)) {
      const len = d.length;
      if (!best || len > best.len || (len === best.len && best.allow === false)) best = { len, allow: false };
    }
  }
  for (const a of group.allow) {
    if (ruleMatches(a, path)) {
      const len = a.length;
      if (!best || len > best.len || (len === best.len && best.allow === false)) best = { len, allow: true };
    }
  }
  return best ? best.allow : true;
}

/* ------------------------------------------------------ per-host manager */

const cache = new Map(); // host -> { parsed, fetchedAt, sitemaps, crawlDelayMs, disallowAll }
const inflight = new Map(); // host -> Promise

export function clearRobotsCache() {
  cache.clear();
  inflight.clear();
}

function cachePut(host, entry) {
  cache.set(host, entry);
  // Unbounded growth guard: drop oldest beyond 20k hosts.
  if (cache.size > 20000) {
    const first = cache.keys().next().value;
    if (first !== undefined) cache.delete(first);
  }
}

export function cachedEntry(host, ttlHours) {
  const e = cache.get(host);
  if (!e) return null;
  const ttl = (ttlHours || 24) * 3600 * 1000;
  if (Date.now() - e.fetchedAt > ttl) return null;
  return e;
}

export async function getRobots(host, { ttlHours = 24, timeoutMs = 8000, uaToken = "AtomicSearch", fetchFn = null, protocol = "https", hostWithPort = null } = {}) {
  const fresh = cachedEntry(host, ttlHours);
  if (fresh) return fresh;
  if (inflight.has(host)) return inflight.get(host);
  const p = (async () => {
    const doFetch = fetchFn || safeFetch;
    let entry = { parsed: null, fetchedAt: Date.now(), sitemaps: [], crawlDelayMs: 0, disallowAll: false, unreachable: false };
    try {
      const res = await doFetch(`${protocol}://${hostWithPort || host}/robots.txt`, {
        timeoutMs,
        maxBytes: 512 * 1024,
        userAgent: "AtomicSearchBot/4.0 (robots.txt fetch)",
      });
      if (res.status === 200 && res.body) {
        const parsed = parseRobots(res.body.toString("utf8"));
        const group = matchGroup(parsed, uaToken.toLowerCase());
        entry = {
          parsed,
          fetchedAt: Date.now(),
          sitemaps: parsed.sitemaps.slice(0, 20),
          crawlDelayMs: parsed.crawlDelaySeconds != null ? Math.round(parsed.crawlDelaySeconds * 1000) : 0,
          disallowAll: group ? group.disallow.includes("/") : false,
          unreachable: false,
        };
      } else if ([401, 403].includes(res.status)) {
        // Site refuses bots entirely — treat as disallow-all.
        entry = { parsed: null, fetchedAt: Date.now(), sitemaps: [], crawlDelayMs: 0, disallowAll: true, unreachable: false };
      }
      // 404/410 → no robots.txt → everything allowed (per RFC 9309).
    } catch {
      entry = { parsed: null, fetchedAt: Date.now(), sitemaps: [], crawlDelayMs: 0, disallowAll: false, unreachable: true };
    }
    cachePut(host, entry);
    inflight.delete(host);
    // Write-through to PostgreSQL so workers that restart reuse the policy
    // without hammering every host for robots.txt again.
    persistRobots(host, entry).catch(() => { /* policy persistence is best-effort */ });
    return entry;
  })();
  inflight.set(host, p);
  return p;
}

async function persistRobots(host, entry) {
  const { q } = await import("../db/pg.js");
  await q(
    `INSERT INTO domains (host, robots_txt, robots_fetched_at, disallow_all, crawl_delay_ms)
     VALUES ($1, $2, now(), $3, $4)
     ON CONFLICT (host) DO UPDATE SET
       robots_txt = EXCLUDED.robots_txt,
       robots_fetched_at = now(),
       disallow_all = EXCLUDED.disallow_all,
       crawl_delay_ms = EXCLUDED.crawl_delay_ms`,
    [
      host,
      entry.parsed ? JSON.stringify({ d: entry.parsed.groups }) : null,
      entry.disallowAll,
      entry.crawlDelayMs || 0,
    ]
  );
}

export async function isAllowed(url, { ttlHours, timeoutMs, uaToken } = {}) {
  let u;
  try { u = new URL(url); } catch { return { allowed: false, reason: "bad-url" }; }
  const host = u.hostname.replace(/^www\./, "");
  const e = await getRobots(host, {
    ttlHours, timeoutMs, uaToken,
    protocol: u.protocol.replace(":", ""),
    hostWithPort: u.host, // keep the port — robots.txt must come from the same origin
  });
  if (e.disallowAll) return { allowed: false, reason: "robots-disallow-all", crawlDelayMs: e.crawlDelayMs };
  if (!e.parsed) return { allowed: true, crawlDelayMs: e.crawlDelayMs, robots: e };
  const ok = isPathAllowed(e.parsed, (uaToken || "AtomicSearch").toLowerCase(), url);
  return { allowed: ok, reason: ok ? null : "robots-disallow", crawlDelayMs: e.crawlDelayMs, robots: e };
}

export function robotsCacheSize() {
  return cache.size;
}
