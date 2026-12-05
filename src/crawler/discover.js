// src/crawler/discover.js — URL discovery beyond plain links.
//
//   parseSitemap()      — handles sitemap index files (nested) + urlsets,
//                         with lastmod extraction.
//   parseFeed()         — RSS 2.0 + Atom feeds (title/link/pubDate/updated).
//   commonCrawlUrls()   — opt-in Common Crawl index lookup per domain.
//
// All parsing is XML-tolerant (regex-free where possible, linkedom for
// HTML-ish feeds, plain DOMParser-free XML slicing for sitemaps) and size
// capped so a hostile "sitemap" cannot exhaust memory.

import { safeFetch } from "./ssrf.js";
import { isNsfwUrl } from "../nsfw.js";
import { getConfig } from "../config.js";

const MAX_SITEMAP_BYTES = 8 * 1024 * 1024;
const MAX_URLS_PER_SITEMAP = 5000;

function stripTags(xml) {
  return String(xml || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

// Lightweight, namespace-tolerant XML element scan: yields { tag, attrs, text }
// for each wanted tag. Scans per-tag (NOT one global pass) so a wrapping
// element can never swallow nested matches, and handles namespace prefixes
// (`sitemap:loc` == `loc`) plus self-closing forms (`<link href=... />`).
function* scanXml(xml, wantedTags) {
  const wanted = [...new Set(wantedTags.map((t) => t.toLowerCase()))];
  for (const tag of wanted) {
    const name = `(?:[\\w.-]+:)?${tag}`;
    const paired = new RegExp(`<${name}((?:\\s[^<>]*?)?)>([\\s\\S]*?)</${name}>`, "gi");
    let m;
    while ((m = paired.exec(xml)) !== null) {
      yield { tag, attrs: m[1] || "", text: m[2] };
    }
    const selfClosing = new RegExp(`<${name}((?:\\s[^<>]*?)?)/>`, "gi");
    while ((m = selfClosing.exec(xml)) !== null) {
      yield { tag, attrs: m[1] || "", text: "" };
    }
  }
}

function attrValue(attrs, name) {
  const m = attrs.match(new RegExp(`${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i"));
  return m ? (m[2] ?? m[3] ?? "") : "";
}

export function parseSitemap(xmlText, { sourceUrl = "" } = {}) {
  const xml = String(xmlText || "");
  const isIndex = /<sitemapindex[\s>]/i.test(xml) || xml.toLowerCase().includes("<sitemapindex");
  const urls = [];
  const sitemaps = [];

  if (isIndex) {
    for (const el of scanXml(xml, ["sitemap"])) {
      const loc = stripTags((scanXml(el.text, ["loc"]).next().value || {}).text || "");
      if (/^https?:\/\//i.test(loc)) sitemaps.push(loc);
      if (sitemaps.length >= 500) break;
    }
    return { isIndex: true, sitemaps, urls };
  }

  for (const el of scanXml(xml, ["url", "loc", "lastmod"])) {
    if (el.tag === "url") {
      const inner = el.text;
      const loc = stripTags((scanXml(inner, ["loc"]).next().value || {}).text || "");
      if (!/^https?:\/\//i.test(loc)) continue;
      const lastmodMatch = scanXml(inner, ["lastmod"]).next().value;
      urls.push({
        loc,
        lastmod: lastmodMatch ? parseDateSafe(lastmodMatch.text) : null,
      });
      if (urls.length >= MAX_URLS_PER_SITEMAP) break;
    }
  }
  void sourceUrl;
  return { isIndex: false, sitemaps: [], urls };
}

function parseDateSafe(s) {
  const t = Date.parse(stripTags(s));
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

export function parseFeed(xmlText) {
  const xml = String(xmlText || "");
  const isAtom = /<feed[\s>]/i.test(xml);
  const entries = [];
  if (isAtom) {
    for (const el of scanXml(xml, ["entry"])) {
      const inner = el.text;
      const links = [];
      for (const l of scanXml(inner, ["link"])) {
        const href = attrValue(l.attrs, "href");
        if (/^https?:\/\//i.test(href)) links.push(href);
      }
      const title = stripTags((scanXml(inner, ["title"]).next().value || {}).text || "");
      const updated = (scanXml(inner, ["updated", "published"]).next().value || {}).text || "";
      if (links.length) {
        entries.push({ link: links[0], title: title.slice(0, 300), published: parseDateSafe(updated) });
      }
      if (entries.length >= 500) break;
    }
  } else {
    // RSS 2.0
    for (const el of scanXml(xml, ["item"])) {
      const inner = el.text;
      const link = stripTags((scanXml(inner, ["link"]).next().value || {}).text || "");
      const title = stripTags((scanXml(inner, ["title"]).next().value || {}).text || "");
      const pubDate = (scanXml(inner, ["pubdate", "date", "dc:date"]).next().value || {}).text || "";
      if (/^https?:\/\//i.test(link)) {
        entries.push({ link, title: title.slice(0, 300), published: parseDateSafe(pubDate) });
      }
      if (entries.length >= 500) break;
    }
  }
  return { entries };
}

// Fetch a sitemap (recursing into index files up to depth 2) and return
// candidate URLs. Never throws.
export async function harvestSitemap(sitemapUrl, { depth = 0, maxUrls = 20000, seen = null } = {}) {
  const own = seen || new Set();
  const out = [];
  try {
    if (depth > 2 || own.has(sitemapUrl)) return out;
    own.add(sitemapUrl);
    const res = await safeFetch(sitemapUrl, {
      timeoutMs: 20000,
      maxBytes: MAX_SITEMAP_BYTES,
      allowedTypes: ["text/xml", "application/xml", "application/rss", "text/plain", "application/gzip"],
    });
    if (res.status !== 200) return out;
    const body = res.body.toString("utf8");
    const parsed = parseSitemap(body);
    if (parsed.isIndex) {
      for (const sm of parsed.sitemaps.slice(0, 20)) {
        const nested = await harvestSitemap(sm, { depth: depth + 1, maxUrls: maxUrls - out.length, seen: own });
        out.push(...nested);
        if (out.length >= maxUrls) break;
      }
    } else {
      for (const u of parsed.urls) {
        if (own.has(u.loc)) continue;
        own.add(u.loc);
        if (!isNsfwUrl(u.loc)) out.push({ url: u.loc, lastmod: u.lastmod, via: "sitemap" });
        if (out.length >= maxUrls) break;
      }
    }
  } catch { /* sitemap failures are expected and non-fatal */ }
  return out;
}

// Fetch an RSS/Atom feed and return candidate URLs.
export async function harvestFeed(feedUrl, { maxEntries = 200 } = {}) {
  try {
    const res = await safeFetch(feedUrl, {
      timeoutMs: 15000,
      maxBytes: 4 * 1024 * 1024,
      allowedTypes: ["text/xml", "application/xml", "application/rss", "application/atom", "text/plain"],
    });
    if (res.status !== 200) return [];
    const { entries } = parseFeed(res.body.toString("utf8"));
    return entries
      .filter((e) => !isNsfwUrl(e.link))
      .slice(0, maxEntries)
      .map((e) => ({ url: e.link, title: e.title, publishedAt: e.published, via: "feed" }));
  } catch {
    return [];
  }
}

// Opt-in Common Crawl discovery: fetch the CC index for a domain (paginated
// CDX-style API). Disabled unless COMMON_CRAWL_ENABLED=1. Returns candidate
// URLs capped at maxUrls.
export async function commonCrawlUrls(domain, { maxUrls = 2000 } = {}) {
  const cfg = getConfig().crawler;
  if (!cfg.commonCrawlEnabled) return [];
  try {
    const url = `${cfg.commonCrawlEndpoint}collinfo.json`;
    const res = await safeFetch(url, { timeoutMs: 15000, maxBytes: 512 * 1024 });
    if (res.status !== 200) return [];
    const info = JSON.parse(res.body.toString("utf8"));
    const wanted = info.find((i) => i.id === cfg.commonCrawlIndex) || info[0];
    if (!wanted?.cdx_api) return [];
    const cdx = `${wanted.cdx_api}?url=${encodeURIComponent(`${domain}/*`)}&output=json&filter=status:200&filter=mime:text/html&collapse=urlkey&limit=${maxUrls}`;
    const res2 = await safeFetch(cdx, { timeoutMs: 30000, maxBytes: MAX_SITEMAP_BYTES });
    if (res2.status !== 200) return [];
    const lines = res2.body.toString("utf8").split("\n").filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        const j = JSON.parse(line);
        if (j.url && /^https?:\/\//i.test(j.url)) {
          const u = new URL(j.url);
          if (u.protocol !== "https:") continue; // prefer stable URLs
          out.push({ url: u.toString().replace(/\/$/, ""), via: "commoncrawl" });
        }
      } catch { /* skip malformed */ }
      if (out.length >= maxUrls) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function discoverFeedLinksFromHtml(html, baseUrl) {
  // Covered by extract.js extractFeedUrls; kept for API symmetry.
  void html; void baseUrl;
  return [];
}
