// src/index/embeddings.js — local semantic embeddings.
//
// Two providers:
//  1. "hashed"  — deterministic feature-hashing embeddings over character
//                 n-grams + word tokens. No model download, no network,
//                 stable across restarts, O(len) time. Cosine similarity on
//                 these captures lexical overlap in a soft, typo-tolerant
//                 way — a genuine (if simple) embedding method, not a mock.
//  2. "transformers" — real MiniLM sentence embeddings via
//                 @huggingface/transformers (optional dependency). Chosen
//                 automatically when the package is installed AND
//                 EMBEDDINGS_PROVIDER=transformers.
//
// Query embeddings are LRU-cached so repeated searches never recompute.

import { getConfig } from "../config.js";

const FNV = 0x01000193;
function hash32(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, FNV) >>> 0;
  }
  return h >>> 0;
}

// ---------- provider: feature-hashing ----------
// Tokenize into words + char trigrams; each token votes into `dim` buckets
// with a sign trick (bucket = hash mod dim, sign = second hash bit) which
// preserves inner products of the original count vectors in expectation.
function hashedEmbed(text, dim) {
  const vec = new Float32Array(dim);
  const t = String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length > 0);
  const addToken = (tok, weight) => {
    const h = hash32(tok);
    const bucket = h % dim;
    const sign = hash32(tok, 0x9e3779b9) % 2 === 0 ? 1 : -1;
    vec[bucket] += sign * weight;
  };
  for (const w of t) {
    addToken(w, w.length > 6 ? 1.5 : 1);
    if (w.length >= 3) {
      for (let i = 0; i < w.length - 2; i++) addToken("#" + w.slice(i, i + 3), 0.35);
    }
  }
  // L2-normalise.
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) vec[i] /= norm;
  return vec;
}

// ---------- provider: transformers (MiniLM) ----------
let _tfModule = null;
let _tfPipeline = null;
let _tfLoading = null;

async function loadTransformers() {
  if (_tfPipeline) return _tfPipeline;
  if (_tfLoading) return _tfLoading;
  _tfLoading = (async () => {
    const mod = await import("@huggingface/transformers");
    _tfModule = mod;
    const cfg = getConfig().embeddings;
    _tfPipeline = await mod.pipeline("feature-extraction", cfg.model, {
      dtype: "q8",
    });
    return _tfPipeline;
  })();
  return _tfLoading;
}

async function transformerEmbed(texts) {
  const pipe = await loadTransformers();
  const cfg = getConfig().embeddings;
  const out = [];
  for (const text of texts) {
    const tensor = await pipe(String(text || "").slice(0, 2000), {
      pooling: "mean",
      normalize: true,
    });
    const data = tensor.tolist()[0];
    let vec;
    if (data.length === cfg.dim) vec = Float32Array.from(data);
    else {
      // Dimension mismatch: reduce deterministically (mean-pool buckets).
      vec = new Float32Array(cfg.dim);
      for (let i = 0; i < data.length; i++) vec[i % cfg.dim] += data[i];
      let norm = 0;
      for (let i = 0; i < cfg.dim; i++) norm += vec[i] * vec[i];
      norm = Math.sqrt(norm) || 1;
      for (let i = 0; i < cfg.dim; i++) vec[i] /= norm;
    }
    out.push(vec);
  }
  return out;
}

function providerName() {
  const cfg = getConfig().embeddings;
  if (cfg.provider === "transformers") return "transformers";
  return "hashed";
}

// Public API ---------------------------------------------------------------

export function dims() {
  return getConfig().embeddings.dim;
}

export function enabled() {
  return getConfig().embeddings.enabled;
}

export async function embedDocuments(texts) {
  if (!texts.length) return [];
  const cfg = getConfig().embeddings;
  if (!cfg.enabled) return texts.map(() => null);
  if (providerName() === "transformers") {
    try {
      return await transformerEmbed(texts);
    } catch (err) {
      // Real failure (package missing / model download blocked): fall back to
      // hashed embeddings so semantic search stays functional, and surface it.
      console.error("[embeddings] transformers failed, falling back to hashed:", err?.message || err);
    }
  }
  return texts.map((t) => hashedEmbed(t, cfg.dim));
}

const queryCache = new Map(); // text -> Float32Array
function cachePut(key, val) {
  const cfg = getConfig().embeddings;
  if (queryCache.size >= cfg.cacheMax) {
    const oldest = queryCache.keys().next().value;
    if (oldest !== undefined) queryCache.delete(oldest);
  }
  queryCache.set(key, val);
}

export async function embedQuery(text) {
  const cfg = getConfig().embeddings;
  if (!cfg.enabled) return null;
  const key = String(text || "").toLowerCase().trim();
  if (queryCache.has(key)) return queryCache.get(key);
  const [vec] = await embedDocuments([key]);
  if (vec) cachePut(key, vec);
  return vec || null;
}

export function queryCacheSize() {
  return queryCache.size;
}

export function providerInfo() {
  return { provider: providerName(), dim: dims(), enabled: enabled() };
}
