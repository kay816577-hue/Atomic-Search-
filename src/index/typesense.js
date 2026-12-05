// src/index/typesense.js — Typesense client wrapper + collection management.
// Uses the official `typesense` npm client. The collection schema is created
// automatically on first boot and upgraded (drop+recreate only when the dim
// changes — an operator-triggered reindex covers that case).

import Typesense from "typesense";
import { getConfig } from "../config.js";

let _client = null;
let _healthy = false;
let _lastError = null;

export function tsStatus() {
  return { healthy: _healthy, lastError: _lastError };
}

export function getClient() {
  if (_client) return _client;
  const cfg = getConfig().typesense;
  _client = new Typesense.Client({
    nodes: [{ host: cfg.host, port: cfg.port, protocol: cfg.protocol }],
    apiKey: cfg.apiKey,
    connectionTimeoutSeconds: cfg.timeoutSeconds,
    numRetries: 3,
    retryIntervalSeconds: 0.5,
  });
  return _client;
}

export async function waitUntilReady({ timeoutMs = 60000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const h = await getClient().health.retrieve();
      _healthy = !!h?.ok;
      if (_healthy) return true;
    } catch (err) {
      _lastError = String(err?.message || err);
    }
    await new Promise((r) => setTimeout(r, 800));
  }
  _healthy = false;
  return false;
}

// Embeddings dim (0 = no vector field). Collection is rebuilt when dim changes.
export function currentDim() {
  const cfg = getConfig().embeddings;
  return cfg.enabled ? cfg.dim : 0;
}

export function schemaFor(dim) {
  const cfg = getConfig().typesense;
  const fields = [
    { name: "url", type: "string", index: true },
    { name: "host", type: "string", facet: true },
    { name: "domain_root", type: "string", facet: true },
    { name: "title", type: "string" },
    { name: "description", type: "string", optional: true },
    { name: "text", type: "string", optional: true },
    { name: "headings", type: "string[]", optional: true, facet: false },
    { name: "lang", type: "string", facet: true, optional: true },
    { name: "published_at", type: "int64", optional: true },
    { name: "indexed_at", type: "int64" },
    { name: "word_count", type: "int32", optional: true },
    { name: "authority", type: "float", optional: true },
    { name: "inlink_count", type: "int32", optional: true },
    { name: "content_hash", type: "string", optional: true, index: true },
    { name: "quality", type: "float", optional: true },
  ];
  if (dim > 0) {
    fields.push({
      name: "embedding",
      type: "float[]",
      num_dim: dim,
      optional: true,
      // Vector search over text projection; flat index (exact) is plenty fast
      // up to ~1M docs and avoids HNSW recall loss.
      vec_dist: "cosine",
    });
  }
  return {
    name: cfg.collection,
    fields,
    enable_nested_fields: false,
    // No default sorting field: ranking is computed at query time.
    symbols_to_index: ["+"],
    token_separators: ["-", "_", "/"],
  };
}

export async function ensureCollection() {
  const client = getClient();
  const cfg = getConfig().typesense;
  const dim = currentDim();
  let existing = null;
  try {
    existing = await client.collections(cfg.collection).retrieve();
  } catch (err) {
    if (!/not found|404/i.test(String(err))) {
      _lastError = String(err?.message || err);
      throw err;
    }
  }
  if (existing) {
    const existingDim =
      existing.fields?.find((f) => f.name === "embedding")?.num_dim || 0;
    if (existingDim === dim) return { created: false, existing: true };
    // Dimension changed — recreate (documents are re-imported by the outbox /
    // reindex tool; PostgreSQL remains the source of truth).
    await client.collections(cfg.collection).delete();
  }
  await client.collections().create(schemaFor(dim));
  return { created: true, dim };
}

export async function collectionStats() {
  const cfg = getConfig().typesense;
  try {
    const c = await getClient().collections(cfg.collection).retrieve();
    return {
      documents: c.num_documents || 0,
      memoryMb: Math.round((c.num_memory_shards || 0)),
      created: c.created_at || null,
    };
  } catch (err) {
    _lastError = String(err?.message || err);
    return { documents: 0, memoryMb: 0, error: _lastError };
  }
}

// Bulk import. action=create is fastest for fresh docs; upsert handles updates.
export async function importDocs(docs, { action = "upsert", batchSize } = {}) {
  const cfg = getConfig().typesense;
  const size = batchSize || cfg.importBatchSize;
  let imported = 0;
  const errors = [];
  for (let i = 0; i < docs.length; i += size) {
    const slice = docs.slice(i, i + size);
    const res = await getClient()
      .collections(cfg.collection)
      .documents()
      .import(slice, { action });
    // import() returns an array of per-doc results (some may be individual
    // failures with {success:false}).
    if (Array.isArray(res)) {
      for (const r of res) {
        if (r && r.success === false) errors.push({ code: r.code, error: r.error, doc: r.doc?.id || r.doc?.url });
        else imported += 1;
      }
    } else imported += slice.length;
  }
  return { imported, errors };
}

export async function deleteDoc(docId) {
  const cfg = getConfig().typesense;
  try {
    await getClient().collections(cfg.collection).documents(docId).delete({ ignore_not_found: 404 });
    return true;
  } catch (err) {
    if (/not found|404/i.test(String(err))) return true;
    throw err;
  }
}

export async function deleteAllDocs() {
  const cfg = getConfig().typesense;
  await getClient().collections(cfg.collection).delete();
  await client_collections_create();
  async function client_collections_create() {
    await ensureCollection();
  }
}

export async function search(params) {
  const cfg = getConfig().typesense;
  _healthy = true;
  _lastError = null;
  return getClient().collections(cfg.collection).documents().search(params);
}

// multi_search keeps one HTTP round trip for the keyword+phrase+vector passes.
// Each inner search must carry the collection name.
export async function multiSearch(queries, { perPage = 10 } = {}) {
  const cfg = getConfig().typesense;
  const body = {
    searches: queries.map((sq) => ({ collection: cfg.collection, per_page: perPage, ...sq })),
  };
  return getClient().multiSearch.perform(body, {});
}

export async function closeTypesense() {
  _client = null;
  _healthy = false;
}
