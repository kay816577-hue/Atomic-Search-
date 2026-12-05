// src/search/engine.js — the local query engine (stages 5–11).
//
//   retrieval: Typesense multi_search in ONE round trip
//     A. keyword/BM25F pass (title,description,text,host,url weighted,
//        typo-tolerant, prefix on title)
//     B. exact-phrase pass (quoted query, when the query contains a phrase)
//     C. semantic pass (vector search, when embeddings enabled)
//   → merge + URL dedupe
//   → multi-signal rerank (rerank.js)
//   → snippet generation with <mark> highlighting
//   → pagination + host diversification
//
// Latency: two-tier cache — L1 in-process LRU (sub-ms) over L2 Redis
// (sub-ms after RTT). Cold path is one Typesense multi_search + rerank of a
// few hundred candidates.

import { getConfig } from "../config.js";
import { multiSearch, collectionStats } from "../index/typesense.js";
import { analyzeQuery, typoCandidates } from "./query.js";
import { rerank } from "./rerank.js";
import { embedQuery, enabled as embeddingsEnabled } from "../index/embeddings.js";
import { cacheGet, cacheSet } from "../queue/queues.js";
import { hostOf } from "../db/repo.js";

/* ---------------------------------------------------------------- L1 cache */

class LruTtl {
  constructor(max) {
    this.max = max;
    this.map = new Map();
  }
  get(key) {
    const e = this.map.get(key);
    if (!e) return null;
    if (Date.now() > e.expires) { this.map.delete(key); return null; }
    // refresh LRU position
    this.map.delete(key);
    this.map.set(key, e);
    return e.value;
  }
  set(key, value, ttlMs) {
    if (this.map.size >= this.max) {
      const first = this.map.keys().next().value;
      if (first !== undefined) this.map.delete(first);
    }
    this.map.set(key, { value, expires: Date.now() + ttlMs });
  }
  clear() { this.map.clear(); }
  get size() { return this.map.size; }
}

let l1 = new LruTtl(getConfig().search.l1MaxEntries);
export function resetL1() { l1.clear(); }

/* -------------------------------------------------------------- retrieval */

function buildFilterBy(q) {
  const parts = [];
  if (q.sites.length) {
    const conds = q.sites.map((s) => `host:=${s.replace(/[^a-z0-9.*-]/gi, "")} || domain_root:=${s.replace(/[^a-z0-9.*-]/gi, "")}`);
    parts.push(`(${conds.join(" || ")})`);
  }
  if (q.exclude.length) {
    for (const t of q.exclude) parts.push(`title:!=${t} && text:!=${t}`);
  }
  return parts.join(" && ");
}

async function retrieve(q, { candidates, offset }) {
  const searches = [];
  const filterBy = buildFilterBy(q);
  const common = {
    query_by: "title,description,text,host,url",
    query_by_weights: "14,6,3,4,2",
    filter_by: filterBy || undefined,
    prefix: "true",
    num_typos: 2,
    typo_tokens_threshold: 1,
    // Recall: if fewer than this many hits, progressively drop query tokens
    // (so "typesense guide" still returns pure-"typesense" pages).
    drop_tokens_threshold: 10,
    prioritize_exact_match: true,
    prioritize_token_position: true,
    prioritize_num_matching_fields: true,
    exclude_fields: "text,embedding",
    highlight_full_fields: "title,description",
    highlight_affix_num_tokens: 6,
    max_candidates: candidates,
  };
  // A — keyword pass
  searches.push({
    q: q.normalized || q.raw,
    ...common,
    per_page: candidates,
  });
  // B — exact phrase pass (quoted queries in Typesense = exact match)
  if (q.phrase) {
    searches.push({
      q: `"${q.phrase}"`,
      ...common,
      per_page: Math.min(candidates, 100),
    });
  }
  // C — semantic pass (vector)
  if (embeddingsEnabled()) {
    const vec = await embedQuery(q.raw);
    if (vec) {
      searches.push({
        q: "*",
        vector_query: `embedding:([${Array.from(vec).map((x) => x.toFixed(5)).join(",")}], k:${Math.min(candidates, 120)})`,
        exclude_fields: "text,embedding",
        per_page: Math.min(candidates, 120),
        filter_by: filterBy || undefined,
      });
    }
  }
  void offset;
  const res = await multiSearch(searches);
  return res.results || [];
}

function mergeCandidates(q, passes) {
  const byUrl = new Map();
  passes.forEach((pass, passIdx) => {
    const hits = pass?.hits || [];
    hits.forEach((hit, i) => {
      const d = hit.document;
      const url = d.url;
      if (!url) return;
      const textMatch = hit.text_match || 0;
      // Normalise text_match into a 0..1 scale-ish value. Typesense text_match
      // is a raw BM25F-ish score — log-scale to tame outliers.
      const bm25 = Math.log2(1 + textMatch) / 10;
      const semantic = passIdx === 2 ? 1 - Math.min(1, i / Math.max(1, hits.length)) : 0;
      const existing = byUrl.get(url);
      if (!existing) {
        byUrl.set(url, {
          url,
          title: d.title || "",
          description: d.description || "",
          host: d.host || hostOf(url),
          domain_root: d.domain_root || "",
          lang: d.lang || null,
          published_at: d.published_at || null,
          indexed_at: d.indexed_at || null,
          word_count: d.word_count || 0,
          authority: d.authority || 0,
          inlink_count: d.inlink_count || 0,
          content_hash: d.content_hash || null,
          quality: d.quality || 0,
          text: "",
          _bm25: bm25,
          _semantic: semantic,
          _highlights: hit.highlight || {},
          _snippet: hit.highlight?.description?.snippet || null,
        });
      } else {
        // Candidate merging: keep the best of each signal.
        existing._bm25 = Math.max(existing._bm25, bm25);
        existing._semantic = Math.max(existing._semantic, semantic);
        if (!existing._snippet && hit.highlight?.description?.snippet) {
          existing._snippet = hit.highlight.description.snippet;
        }
        existing._highlights = { ...existing._highlights, ...(hit.highlight || {}) };
      }
    });
  });
  return [...byUrl.values()];
}

/* -------------------------------------------------------------- snippets */

function buildSnippet(q, cand, maxLen = 260) {
  if (cand._snippet) {
    return cleanSnippet(cand._snippet, maxLen);
  }
  const desc = cand.description || "";
  if (desc && (desc.length >= 60 || q.significant.some((t) => desc.toLowerCase().includes(t)))) {
    return cleanSnippet(desc, maxLen);
  }
  return cleanSnippet(desc || "", maxLen);
}

function cleanSnippet(s, maxLen) {
  let out = String(s || "").replace(/\s+/g, " ").trim();
  if (out.length > maxLen) out = out.slice(0, maxLen - 1).replace(/\s+\S*$/, "") + "…";
  return out;
}

/* -------------------------------------------------------------- the API */

export async function localSearch(rawQuery, {
  page = 1,
  perPage,
  freshCallback = null, // hook for latency instrumentation
} = {}) {
  const cfg = getConfig().search;
  const per = Math.min(perPage || cfg.defaultPerPage, 100);
  const pageNum = Math.max(1, Math.floor(page) || 1);
  const q = analyzeQuery(rawQuery);

  if (!q.raw || (!q.significant.length && !q.phrase && !q.sites.length)) {
    return { query: q.raw, results: [], total: 0, page: pageNum, perPage: per, ownIndexCount: 0, cached: false };
  }

  const cacheKey = `s:${cfgVersion()}:${q.raw}:${pageNum}:${per}:${q.sites.join(",")}:${q.exclude.join(",")}`;
  const cached = l1.get(cacheKey);
  if (cached) {
    if (freshCallback) freshCallback({ cached: true, tier: "l1" });
    return { ...cached, cached: true, cacheTier: "l1" };
  }
  const l2 = await cacheGet(cacheKey).catch(() => null);
  if (l2) {
    l1.set(cacheKey, l2, Math.min(cfg.cacheTtlSeconds * 1000, 60000));
    if (freshCallback) freshCallback({ cached: true, tier: "l2" });
    return { ...l2, cached: true, cacheTier: "l2" };
  }

  const t0 = process.hrtime.bigint();
  const passes = await retrieve(q, { candidates: cfg.candidatesPerQuery, offset: 0 });
  const merged = mergeCandidates(q, passes);
  const ranked = rerank(q, merged);

  // Pagination over the ranked candidate list, capped at maxHitsCap.
  const capped = ranked.slice(0, cfg.maxHitsCap);
  const start = (pageNum - 1) * per;
  const slice = capped.slice(start, start + per);
  const retrievalMs = Number(process.hrtime.bigint() - t0) / 1e6;

  const results = slice.map((r, i) => ({
    url: r.url,
    title: r.title,
    snippet: buildSnippet(q, r),
    host: r.host,
    engine: "atomic",
    ownIndex: true,
    lang: r.lang,
    publishedAt: r.published_at || null,
    score: Math.round((r._score || 0) * 100) / 100,
    rank: start + i + 1,
  }));

  const out = {
    query: q.raw,
    results,
    total: capped.length,
    page: pageNum,
    perPage: per,
    ownIndexCount: capped.length,
    intent: q.intent,
    tookMs: Math.round(retrievalMs * 100) / 100,
  };
  l1.set(cacheKey, out, 30 * 1000);
  await cacheSet(cacheKey, out, cfg.cacheTtlSeconds).catch(() => {});
  if (freshCallback) freshCallback({ cached: false, ms: retrievalMs });
  return out;
}

function cfgVersion() {
  return 4; // bump to invalidate cache shape changes
}

// Suggestions: prefix search on titles, return the distinct dominant terms.
export async function localSuggest(rawQuery, { limit = 8 } = {}) {
  const q = analyzeQuery(rawQuery);
  if (!q.significant.length && !q.tokens.length) return [];
  const last = q.tokens[q.tokens.length - 1] || "";
  const head = q.tokens.slice(0, -1).join(" ");
  try {
    const res = await multiSearch([{
      q: last || q.raw,
      query_by: "title",
      prefix: "true",
      num_typos: 1,
      per_page: 20,
      exclude_fields: "text,description,embedding,headings",
    }]);
    const hits = res.results?.[0]?.hits || [];
    const out = [];
    const seen = new Set();
    for (const h of hits) {
      const t = h.document?.title || "";
      if (!t) continue;
      let sugg = (head ? head + " " : "") + t.toLowerCase().split(/\s+/).slice(0, 8).join(" ");
      sugg = sugg.replace(/[^\p{L}\p{N}\s-]/gu, "").trim();
      if (!sugg || seen.has(sugg)) continue;
      seen.add(sugg);
      out.push({ text: sugg, kind: "title", host: h.document?.host || null });
      if (out.length >= limit) break;
    }
    return out;
  } catch {
    return [];
  }
}

export async function semanticSearch(rawQuery, { limit = 10 } = {}) {
  if (!embeddingsEnabled()) return { enabled: false, results: [] };
  const q = analyzeQuery(rawQuery);
  const vec = await embedQuery(q.raw);
  if (!vec) return { enabled: false, results: [] };
  const res = await multiSearch([{
    q: "*",
    vector_query: `embedding:([${Array.from(vec).map((x) => x.toFixed(5)).join(",")}], k:${limit * 2})`,
    per_page: limit * 2,
    exclude_fields: "text,embedding",
  }]).catch(() => null);
  const hits = res?.results?.[0]?.hits || [];
  return {
    enabled: true,
    results: hits.map((h) => ({
      url: h.document.url,
      title: h.document.title,
      host: h.document.host,
      similarity: 1, // vector score already ranks the list
    })),
  };
}

export async function indexCount() {
  const s = await collectionStats();
  return s.documents || 0;
}

// did-you-mean: run typo candidates against the index, keep the first that
// returns results.
export async function didYouMean(rawQuery) {
  const q = analyzeQuery(rawQuery);
  for (const cand of typoCandidates(q)) {
    try {
      const probe = await multiSearch([{
        q: cand,
        query_by: "title,text",
        per_page: 1,
        exclude_fields: "text,description,embedding,headings",
      }]);
      const n = probe?.results?.[0]?.found || 0;
      if (n > 0) return q.normalized.replace(/\S+$/, cand);
    } catch { /* ignore */ }
  }
  return null;
}
