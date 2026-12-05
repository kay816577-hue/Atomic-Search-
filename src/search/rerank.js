// src/search/rerank.js — the multi-signal ranking pipeline (stage 10).
//
// Inputs: merged candidates from retrieval stages (keyword BM25F pass, exact
// phrase pass, semantic pass) + query analysis. Produces a final score that
// combines:
//   - normalised BM25F relevance (from Typesense text_match)
//   - exact-phrase coverage (title > description > body)
//   - title term coverage + position (earlier = better)
//   - authority (tier table + log-scaled inlink count)
//   - freshness (recency curve, amplified for news intent)
//   - semantic similarity (when vector pass ran)
//   - keyword proximity (min window over significant terms)
//   - penalties: duplicate content, spam score, thin bodies
// All weights are env-configurable (config.ranking) and every component is
// inspectable — /api/explain (admin) returns the full breakdown.

import { getConfig } from "../config.js";

const AUTHORITY_TIERS = {
  "en.wikipedia.org": 3, "wikipedia.org": 3, "developer.mozilla.org": 3, "mdn.io": 3,
  "docs.python.org": 3, "pkg.go.dev": 3, "cppreference.com": 3, "rust-lang.org": 3,
  "doc.rust-lang.org": 3, "kernel.org": 3, "w3.org": 3, "rfc-editor.org": 3,
  "iana.org": 3, "nist.gov": 3,
  "github.com": 2, "stackoverflow.com": 2, "stackexchange.com": 2, "arxiv.org": 2,
  "nature.com": 2, "science.org": 2, "nytimes.com": 2, "bbc.com": 2, "reuters.com": 2,
  "apnews.com": 2, "nasa.gov": 2, "who.int": 2, "cdc.gov": 2, "europa.eu": 2,
  "reddit.com": 1, "news.ycombinator.com": 1, "medium.com": 1, "dev.to": 1, "youtube.com": 1,
};

function hostOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ""; }
}

function domainRoot(host) {
  const parts = (host || "").split(".");
  if (parts.length <= 2) return host;
  const twoPart = new Set(["co.uk","com.au","co.jp","com.br","co.in","org.uk","gov.uk","ac.uk","co.nz","co.za"]);
  const last2 = parts.slice(-2).join(".");
  if (twoPart.has(last2) && parts.length >= 3) return parts.slice(-3).join(".");
  return last2;
}

export function authorityOf(url, extra = 0) {
  const host = hostOf(url);
  const tier = AUTHORITY_TIERS[host] ?? AUTHORITY_TIERS[domainRoot(host)] ?? 0;
  return Math.min(3, tier + extra);
}

function titleScore(q, title) {
  if (!title) return 0;
  const t = title.toLowerCase();
  let s = 0;
  const terms = q.significant.length ? q.significant : q.tokens;
  if (!terms.length) return 0;
  let covered = 0;
  let firstPos = Infinity;
  for (const term of terms) {
    const idx = t.indexOf(term);
    if (idx === -1) continue;
    covered += 1;
    firstPos = Math.min(firstPos, idx);
  }
  const coverage = covered / terms.length;
  s += coverage * 10;
  if (coverage === 1) s += 4; // full coverage beats partial
  if (firstPos < 25) s += 3; // term near start of title
  if (q.phrase && t.includes(q.phrase)) s += 8;
  if (t === (q.normalized || "").trim()) s += 6; // exact title match
  // Title leads with the full query ("javascript guide…") — canonical-page
  // signal that separates the real page from "…style guide/JavaScript".
  if (q.normalized && t.startsWith(q.normalized)) s += 5;
  const len = title.length;
  if (len >= 15 && len <= 80) s += 1.5;
  if (len > 120) s -= 1.5;
  if (/^home$|^index$|^untitled|^welcome to/i.test(title)) s -= 4;
  return s;
}

// URL-path quality: query terms present in a SHORT, clean path (canonical
// docs pages) outrank the same terms buried in long paths.
function urlScore(q, url) {
  let u;
  try { u = new URL(url); } catch { return 0; }
  const segments = u.pathname.split("/").filter(Boolean);
  const path = u.pathname.toLowerCase();
  let s = 0;
  const terms = q.significant.length ? q.significant : q.tokens;
  let hits = 0;
  for (const term of terms) {
    if (segments.some((seg) => seg === term || seg.startsWith(term))) hits += 1;
    else if (path.includes(term)) hits += 0.4;
  }
  s += (hits / Math.max(1, terms.length)) * 4;
  // Short canonical paths beat deep/blob URLs.
  if (segments.length <= 4) s += 2;
  if (segments.length > 6) s -= 1.5;
  if (/\/blob\/|raw\.(githubusercontent|github)/.test(u.hostname + u.pathname)) s -= 2; // source blobs are rarely canonical pages
  return s;
}

function phraseScore(q, doc) {
  if (!q.phrase) return 0;
  let s = 0;
  if ((doc.title || "").toLowerCase().includes(q.phrase)) s += 14;
  if ((doc.description || "").toLowerCase().includes(q.phrase)) s += 8;
  if ((doc.text || "").toLowerCase().includes(q.phrase)) s += 6;
  return s;
}

function proximityScore(q, doc) {
  // Minimum window covering all significant terms in the text body.
  const terms = q.significant.slice(0, 6);
  if (terms.length < 2) return 0;
  const text = (doc.text || doc.description || "").toLowerCase();
  if (!text) return 0;
  const positions = terms.map((t) => {
    const idx = text.indexOf(t);
    return idx === -1 ? Infinity : idx;
  }).filter((p) => p !== Infinity);
  if (positions.length < terms.length) return 0;
  const span = Math.max(...positions) - Math.min(...positions);
  if (span < 200) return 10;
  if (span < 600) return 7;
  if (span < 1500) return 4;
  if (span < 4000) return 2;
  return 0;
}

function freshnessScore(q, doc) {
  const d = doc.published_at || doc.indexed_at || null;
  if (!d) return 0;
  const ts = typeof d === "number" ? d : Date.parse(d);
  if (!Number.isFinite(ts)) return 0;
  const days = (Date.now() - ts) / 86400000;
  let s = 0;
  if (days < 2) s = 10;
  else if (days < 7) s = 8;
  else if (days < 30) s = 6;
  else if (days < 180) s = 3;
  else if (days < 365) s = 1.5;
  // News intent amplifies freshness; evergreen dampens it.
  if (q.intent === "news") s *= 1.35;
  if (q.intent === "definition" && days > 365) s *= 0.5;
  return s;
}

function linkAuthority(doc) {
  const inlinks = Number(doc.inlink_count || 0);
  const authority = Number(doc.authority || 0);
  return Math.log10(1 + inlinks) * 2 + authority;
}

export function scoreCandidate(q, cand, opts = {}) {
  const W = getConfig().ranking;
  const bm25 = cand._bm25 || 0;
  const sem = cand._semantic || 0;
  const parts = {
    bm25: bm25 * W.wBm25,
    phrase: phraseScore(q, cand) * W.wPhrase,
    title: titleScore(q, cand.title) * W.wTitle,
    authority: (authorityOf(cand.url, cand.authority || 0) + linkAuthority(cand)) * W.wAuthority,
    freshness: freshnessScore(q, cand) * W.wFreshness,
    semantic: sem * W.wSemantic,
    proximity: proximityScore(q, cand) * W.wProximity,
    url: urlScore(q, cand.url),
    quality: Number(cand.quality || 0),
    penalties: 0,
  };
  if (cand._duplicate) parts.penalties -= W.duplicatePenalty;
  if (Number(cand.spam ?? 0) > 0.05) parts.penalties -= W.spamPenalty * Number(cand.spam);
  if (Number(cand.word_count || 0) < 120) parts.penalties -= W.thinPenalty;
  const score = Object.values(parts).reduce((a, b) => a + b, 0);
  return { score, parts };
}

// Host diversification: at most maxPerHost results within any window of 10.
export function diversifyByHost(results, maxPerHost = 2) {
  const out = [];
  const hostWindow = new Map();
  for (const r of results) {
    const host = domainRoot(hostOf(r.url));
    const n = hostWindow.get(host) || 0;
    if (n >= maxPerHost) continue;
    hostWindow.set(host, n + 1);
    out.push(r);
    if (out.length % 10 === 0) hostWindow.clear(); // reset window each page-let
  }
  return out;
}

// Rerank the merged candidate set. `candidates` must already be deduped by
// URL; duplicate *content* (content_hash) gets the duplicate penalty.
export function rerank(q, candidates, { diversify = true } = {}) {
  const seenContent = new Map();
  for (const cand of candidates) {
    if (cand.content_hash) {
      if (seenContent.has(cand.content_hash) && seenContent.get(cand.content_hash) !== cand.url) {
        cand._duplicate = true;
      } else seenContent.set(cand.content_hash, cand.url);
    }
  }
  const scored = candidates.map((cand) => {
    const { score, parts } = scoreCandidate(q, cand);
    return { ...cand, _score: score, _scoreParts: parts };
  });
  scored.sort((a, b) => b._score - a._score);
  return diversify ? diversifyByHost(scored) : scored;
}

// NDCG / MRR / precision@k evaluation helpers for the ranking test suite.
export function evaluateRanking(idealUrlOrder, rankedUrlOrder, k = 10) {
  const ideal = idealUrlOrder.slice(0, k);
  const ranked = rankedUrlOrder.slice(0, k);
  // NDCG@k with binary gains.
  let dcg = 0;
  ranked.forEach((url, i) => {
    if (ideal.includes(url)) dcg += 1 / Math.log2(i + 2);
  });
  let idcg = 0;
  ideal.forEach((_, i) => { idcg += 1 / Math.log2(i + 2); });
  const ndcg = idcg > 0 ? dcg / idcg : 0;
  // MRR
  let rr = 0;
  for (let i = 0; i < ranked.length; i++) {
    if (ideal.includes(ranked[i])) { rr = 1 / (i + 1); break; }
  }
  // Precision@k
  const hits = ranked.filter((u) => ideal.includes(u)).length;
  return { ndcg: Math.round(ndcg * 1000) / 1000, mrr: Math.round(rr * 1000) / 1000, precisionAtK: hits / k, k };
}
