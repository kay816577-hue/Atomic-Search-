// src/crawler/extract.js — HTML → structured page document.
//
// Main-content extraction strategy (no external readability dep):
//   1. Drop <script>, <style>, <nav>, <header>, <footer>, <aside>, <form>,
//      <noscript>, <svg>, <template> subtrees outright.
//   2. Score candidate containers (<article>, <main>, role=main, and plain
//      <div>s) by text density + paragraph count; pick the best block.
//   3. Extract headings, paragraph text, meta description, canonical URL,
//      language, publication/modified dates (JSON-LD first, then meta tags).
//   4. Everything is size-capped (chars) so a hostile page cannot blow up
//      memory or the index.

import { parseHTML } from "linkedom";
import { getConfig } from "../config.js";

const DROP_TAGS = new Set([
  "script", "style", "nav", "header", "footer", "aside", "form", "noscript",
  "svg", "template", "iframe", "button", "select", "option", "dialog", "menu",
]);

let _cfg = null;
function cfg() {
  if (!_cfg) _cfg = getConfig();
  return _cfg;
}

function decodeEntities(s) {
  return String(s || "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&hellip;/g, "…");
}

function textOf(el) {
  if (!el) return "";
  return decodeEntities(el.textContent || "").replace(/\s+/g, " ").trim();
}

function dropJunk(document) {
  for (const t of DROP_TAGS) {
    for (const el of [...document.querySelectorAll(t)]) el.remove();
  }
  // hidden elements
  for (const el of [...document.querySelectorAll("[hidden],[aria-hidden='true']")]) el.remove();
  return document;
}

// Text-density scoring for main container selection.
function scoreContainer(el) {
  const ps = el.querySelectorAll("p");
  if (!ps.length) return 0;
  let textLen = 0;
  let linkLen = 0;
  for (const p of ps) textLen += textOf(p).length;
  for (const a of el.querySelectorAll("a")) linkLen += textOf(a).length;
  const total = textOf(el).length || 1;
  // Penalise link farms: nav-like blocks are mostly anchor text.
  const linkRatio = linkLen / total;
  const density = textLen / total;
  return textLen * density * (linkRatio > 0.6 ? 0.25 : 1);
}

function extractMainText(document) {
  const candidates = [];
  const article = document.querySelector("article");
  if (article) candidates.push(article);
  const main = document.querySelector("main,[role='main'],#content,#main,.content,.post,.entry-content");
  if (main) candidates.push(main);
  const divs = [...document.querySelectorAll("div,section,td")].slice(0, 300);
  for (const d of divs) {
    const t = textOf(d);
    if (t.length < 400) continue;
    candidates.push(d);
  }
  let best = null;
  let bestScore = 0;
  for (const c of candidates) {
    const s = scoreContainer(c);
    if (s > bestScore) { bestScore = s; best = c; }
  }
  const scope = best || document.body || document.documentElement;
  const parts = [];
  for (const p of scope.querySelectorAll("p,h1,h2,h3,h4,li,blockquote,pre,td,figcaption")) {
    const t = textOf(p);
    if (t.length < 25) continue; // skip crumbs/labels
    parts.push(t);
    if (parts.length >= 1600) break;
  }
  let text = parts.join("\n");
  if (text.length < 200) {
    // Last resort: whole-body text (some sites don't use <p>).
    text = textOf(scope);
  }
  return text.slice(0, cfg().crawler.maxTextChars);
}

function extractHeadings(document) {
  const out = [];
  for (const h of document.querySelectorAll("h1,h2,h3")) {
    const t = textOf(h);
    if (t && t.length >= 3 && t.length <= 200) out.push(t);
    if (out.length >= 40) break;
  }
  return out;
}

function metaContent(document, ...names) {
  for (const n of names) {
    const el =
      document.querySelector(`meta[name="${n}" i]`) ||
      document.querySelector(`meta[property="${n}" i]`) ||
      document.querySelector(`meta[itemprop="${n}" i]`);
    const v = el?.getAttribute("content");
    if (v && v.trim()) return decodeEntities(v).trim();
  }
  return null;
}

function parseDate(s) {
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t) : null;
}

// JSON-LD date extraction (most reliable for articles).
function jsonLdDate(document) {
  for (const el of document.querySelectorAll('script[type="application/ld+json"]')) {
    try {
      const data = JSON.parse(textOf(el) || el.textContent || "");
      const nodes = Array.isArray(data) ? data : [data];
      for (const n of nodes) {
        const graph = n?.["@graph"];
        const items = graph || [n];
        for (const item of items) {
          const d = item?.datePublished || item?.dateModified;
          if (d) { const p = parseDate(d); if (p) return p; }
        }
      }
    } catch { /* malformed JSON-LD: ignore */ }
  }
  return null;
}

function detectLang(document, html) {
  const el = document.querySelector("html");
  const lang = el?.getAttribute?.("lang") || el?.attributes?.lang?.value;
  if (lang) return String(lang).slice(0, 8).toLowerCase();
  const httpEquiv = document.querySelector('meta[http-equiv="content-language" i]');
  if (httpEquiv) return String(httpEquiv.getAttribute("content") || "").slice(0, 8).toLowerCase();
  void html;
  return null;
}

function extractLinks(document, baseUrl) {
  const out = [];
  for (const a of document.querySelectorAll("a[href]")) {
    const href = a.getAttribute("href");
    if (!href) continue;
    try {
      const url = new URL(href, baseUrl);
      if (url.protocol !== "http:" && url.protocol !== "https:") continue;
      if (url.hostname.includes("localhost")) continue;
      out.push(url.toString());
    } catch { /* skip bad hrefs */ }
    if (out.length >= cfg().crawler.linksPerPage) break;
  }
  return out;
}

function extractFeedUrls(document, baseUrl) {
  const out = [];
  for (const l of document.querySelectorAll('link[rel="alternate"][type*="rss"],link[rel="alternate"][type*="atom"],link[rel="alternate"][type*="xml"],link[rel="alternate"][type*="feed"]')) {
    const href = l.getAttribute("href");
    if (!href) continue;
    try { out.push(new URL(href, baseUrl).toString()); } catch { /* skip */ }
    if (out.length >= 5) break;
  }
  return out;
}

function extractSitemapUrlsFromHtml() { return []; }

/**
 * Extract a structured page document from raw HTML.
 * Returns { ok, doc, reason } — never throws (hostile input tolerated).
 */
export function extractPage(html, finalUrl, { contentType = "text/html", httpStatus = 200 } = {}) {
  try {
    const htmlStr = String(html || "");
    if (htmlStr.length < 80) return { ok: false, reason: "empty-body" };
    const { document } = parseHTML(htmlStr.slice(0, cfg().crawler.maxHtmlBytes));

    // Link + feed discovery runs on the RAW document (nav links are prime
    // crawl targets); boilerplate removal below only affects text extraction.
    const links = extractLinks(document, finalUrl);
    const feeds = extractFeedUrls(document, finalUrl);

    dropJunk(document);

    const title = (textOf(document.querySelector("title")) ||
      metaContent(document, "og:title", "twitter:title") ||
      textOf(document.querySelector("h1")) ||
      "").slice(0, 300).trim();

    const description = (metaContent(document, "description", "og:description", "twitter:description") || "").slice(0, 800);

    const canonicalRaw = document.querySelector('link[rel="canonical"]')?.getAttribute("href");
    let canonicalUrl = null;
    if (canonicalRaw) {
      try { canonicalUrl = new URL(canonicalRaw, finalUrl).toString(); } catch { /* ignore */ }
    }

    const text = extractMainText(document);
    const headings = extractHeadings(document);
    const lang = detectLang(document, htmlStr);

    const publishedAt = jsonLdDate(document) ||
      parseDate(metaContent(document, "article:published_time", "date", "og:article:published_time", "pubdate"));
    const lastModified = parseDate(metaContent(document, "article:modified_time", "last-modified", "og:updated_time"));

    const wordCount = text ? text.split(/\s+/).length : 0;

    return {
      ok: true,
      doc: {
        url: finalUrl,
        title,
        description,
        text,
        headings,
        lang,
        canonicalUrl,
        publishedAt,
        lastModified,
        contentType,
        httpStatus,
        wordCount,
        links,
        feeds,
      },
    };
  } catch (err) {
    return { ok: false, reason: `extract-error: ${String(err?.message || err).slice(0, 120)}` };
  }
}

export { extractSitemapUrlsFromHtml };
