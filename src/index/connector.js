// src/index/connector.js — THE ATOMIC INDEX CONNECTOR.
//
// Architecture (per requirement 17-D):
//   Crawler → Index Connector → PostgreSQL (source of truth)
//                              → index_outbox (same transaction)
//                              → flush loop → Typesense
//                              → Query Engine → Search API → Frontend
//
// The connector:
//   - validates + normalises every document before persistence,
//   - assigns deterministic doc IDs (sha1-derived, 24 hex),
//   - detects duplicate documents by content hash,
//   - writes pages + outbox rows atomically to PostgreSQL,
//   - flushes the outbox to Typesense in batches with retries and a
//     dead-letter state (no document can be silently lost),
//   - tracks success/failure counters and exposes health + stats,
//   - supports bulk (re)index and consistency verification.

import crypto from "node:crypto";
import { getConfig } from "../config.js";
import * as repo from "../db/repo.js";
import { q } from "../db/pg.js";
import { hostOf, domainRootOf } from "../db/repo.js";
import {
  importDocs, deleteDoc, collectionStats, ensureCollection, currentDim,
} from "./typesense.js";
import { embedDocuments, enabled as embeddingsEnabled } from "./embeddings.js";

const health = {
  started: false,
  lastFlushAt: null,
  lastFlushCount: 0,
  lastError: null,
  flushed: 0,
  failed: 0,
  duplicatesSkipped: 0,
  consecutiveErrors: 0,
};

export function connectorHealth() {
  return { ...health };
}

export function resetHealth() {
  health.started = false;
  health.lastFlushAt = null;
  health.lastFlushCount = 0;
  health.lastError = null;
  health.flushed = 0;
  health.failed = 0;
  health.duplicatesSkipped = 0;
  health.consecutiveErrors = 0;
}

/* --------------------------------------------------------------- intake */

const MAX_TITLE = 300;
const MAX_DESC = 800;
const URL_RE = /^https?:\/\/[^\s"'<>]+$/i;

// Validate + normalise a raw crawled page into a canonical document.
// Returns null when the doc must be rejected (with reason in stats).
export function normalizeDocument(raw) {
  if (!raw || typeof raw !== "object") return { ok: false, reason: "not-an-object" };
  const url = String(raw.url || "").trim();
  if (!URL_RE.test(url)) return { ok: false, reason: "bad-url" };
  const host = hostOf(url);
  if (!host) return { ok: false, reason: "bad-host" };
  const title = String(raw.title || "").replace(/\s+/g, " ").trim().slice(0, MAX_TITLE);
  const text = String(raw.text || "").replace(/[ \t]+/g, " ").trim();
  const description = String(raw.description || "").replace(/\s+/g, " ").trim().slice(0, MAX_DESC);
  const headings = (Array.isArray(raw.headings) ? raw.headings : [])
    .map((h) => String(h).trim().slice(0, 200)).filter(Boolean).slice(0, 40);
  // Quality gate mirrors the crawler's: reject error/empty/JS-wall pages.
  if (!title && !description) return { ok: false, reason: "no-title" };
  if (text.length < getConfig().crawler.minTextChars) return { ok: false, reason: "thin-content" };

  const wordCount = text ? text.split(/\s+/).length : 0;
  const contentHash = raw.contentHash || sha256(title + "\n" + description + "\n" + text.slice(0, 20000));
  const spamScore = raw.spamScore ?? spamSignals(url, title, text);
  const quality = qualityScore({ title, description, text, wordCount, spamScore });

  return {
    ok: true,
    doc: {
      url,
      host,
      domainRoot: domainRootOf(host),
      docId: repo.urlHash(url),
      title,
      description,
      text,
      headings,
      lang: raw.lang || null,
      publishedAt: raw.publishedAt || null,
      lastModified: raw.lastModified || null,
      contentType: raw.contentType || null,
      httpStatus: raw.httpStatus ?? 200,
      wordCount,
      contentHash,
      linksOut: (raw.linksOut || []).slice(0, 500),
      authority: raw.authority ?? 0,
      inlinkCount: raw.inlinkCount ?? 0,
      spamScore,
      qualityScore: quality,
      priority: raw.priority ?? 0,
      via: raw.via || "link",
      depth: raw.depth ?? 0,
    },
  };
}

export function sha256(s) {
  return crypto.createHash("sha256").update(String(s)).digest("hex");
}

function spamSignals(url, title, text) {
  let p = 0;
  const t = (title || "").toLowerCase();
  if (/(top 10|you won'?t believe|secret trick|buy now|cheap|casino|porn|viagra)/i.test(t)) p += 0.4;
  if (/\?gclid=|\?utm_/.test(url)) p += 0.1;
  const letters = (text.match(/\p{L}/gu) || []).length;
  if (letters && text.length && letters / Math.max(1, text.length) < 0.4) p += 0.3;
  if (/\b(app|download|install)\b.{0,40}\.(apk|exe|dmg)\b/i.test(t)) p += 0.2;
  return Math.min(1, p);
}

function qualityScore({ title, description, text, wordCount, spamScore }) {
  let s = 0;
  if (title) s += 1;
  if (description) s += 0.5;
  s += Math.min(1.5, wordCount / 400);
  s -= spamScore * 2;
  return Math.max(0, Math.round(s * 100) / 100);
}

// Intake: normalize → dedupe-check → persist (+outbox). Called by the crawler
// for every fetched page and by the submission path.
export async function ingestPage(raw) {
  const { ok, doc, reason } = normalizeDocument(raw);
  if (!ok) return { ok: false, reason };
  // Duplicate-content detection: identical content hash on a DIFFERENT url
  // (canonical duplicates). We still index it (the URLs are distinct pages),
  // but tag it so ranking can apply the duplicate penalty.
  const dup = await q(
    `SELECT url FROM pages WHERE content_hash = $1 AND url <> $2 LIMIT 1`,
    [doc.contentHash, doc.url]
  );
  const isDuplicate = dup.rows.length > 0;
  if (isDuplicate) health.duplicatesSkipped += 1;
  await repo.insertPage({ ...doc, duplicateOf: isDuplicate ? dup.rows[0].url : null });
  return { ok: true, docId: doc.docId, duplicate: isDuplicate };
}

/* --------------------------------------------------------------- flush loop */

let _flushRunning = false;
let _flushTimer = null;

// Move one outbox batch → Typesense. Returns number of docs synced.
export async function flushOutbox({ batchSize } = {}) {
  if (_flushRunning) return 0;
  _flushRunning = true;
  try {
    const cfg = getConfig().typesense;
    const batch = await repo.claimOutboxBatch(batchSize || cfg.importBatchSize);
    if (!batch.length) return 0;

    const upsertRows = batch.filter((b) => b.op === "upsert");
    const deleteRows = batch.filter((b) => b.op === "delete");
    const doneIds = [];
    let failedIds = [];
    let lastErr = null;

    // Deletes are cheap — do them first.
    for (const d of deleteRows) {
      try {
        await deleteDoc(d.doc_id);
        doneIds.push(d.id);
      } catch (err) {
        failedIds.push(d.id);
        lastErr = err;
      }
    }

    if (upsertRows.length) {
      const urls = upsertRows.map((r) => r.url);
      const pages = await q(
        `SELECT p.*, u.host AS url_host, u.canonical_url FROM pages p
         LEFT JOIN urls u ON u.url = p.url
         WHERE p.url = ANY($1::text[])`,
        [urls]
      );
      const byUrl = new Map(pages.rows.map((p) => [p.url, p]));
      const tsDocs = [];
      const missing = [];
      for (const row of upsertRows) {
        const p = byUrl.get(row.url);
        if (!p) { missing.push(row); continue; } // page vanished → requeue/delete
        tsDocs.push(await toTypesenseDoc(p));
      }
      if (tsDocs.length) {
        const res = await importDocs(tsDocs, { action: "upsert" });
        if (res.errors.length) {
          // Partial failure: retry the batch unless every doc failed with a
          // permanent field error — keep it simple: treat as batch failure,
          // the retry loop will pick it up again (attempts → dead after 12).
          lastErr = new Error(`import errors: ${JSON.stringify(res.errors.slice(0, 3))}`);
          // mark only succeeded ones done
          void res.imported;
          failedIds = upsertRows.map((r) => r.id);
        } else {
          for (const row of upsertRows) {
            doneIds.push(row.id);
            try { await repo.markIndexed(row.doc_id); } catch { /* non-fatal */ }
          }
          health.flushed += res.imported;
        }
      } else if (missing.length === upsertRows.length) {
        // Page rows vanished between claim and flush → nothing to index.
        doneIds.push(...upsertRows.map((r) => r.id));
      }
    }

    if (doneIds.length) await repo.completeOutbox(doneIds);
    if (failedIds.length) {
      await repo.failOutbox(failedIds, lastErr?.message || "flush failed");
      health.failed += failedIds.length;
    }

    health.lastFlushAt = Date.now();
    health.lastFlushCount = doneIds.length;
    if (lastErr && failedIds.length) {
      health.lastError = String(lastErr.message || lastErr).slice(0, 300);
      health.consecutiveErrors += 1;
    } else {
      health.consecutiveErrors = 0;
      health.lastError = null;
    }
    return doneIds.length;
  } finally {
    _flushRunning = false;
  }
}

export function startFlushLoop({ intervalMs = 2000 } = {}) {
  if (health.started) return;
  health.started = true;
  const tick = async () => {
    try {
      const n = await flushOutbox();
      if (n > 0) health.consecutiveErrors = Math.min(health.consecutiveErrors, 1);
    } catch (err) {
      health.consecutiveErrors += 1;
      health.lastError = String(err?.message || err).slice(0, 300);
      console.error("[connector] flush error:", err?.message || err);
    }
  };
  _flushTimer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
  _flushTimer.unref?.();
}

export function stopFlushLoop() {
  if (_flushTimer) { clearInterval(_flushTimer); _flushTimer = null; }
  health.started = false;
}

/* --------------------------------------------------------------- doc shape */

export async function toTypesenseDoc(pageRow) {
  const cfg = getConfig().typesense;
  const url = pageRow.url;
  const host = pageRow.url_host || hostOf(url);
  const text = (pageRow.text_content || "").slice(0, cfg.maxTextFieldChars);
  const doc = {
    id: pageRow.doc_id,
    url,
    host,
    domain_root: domainRootOf(host),
    title: (pageRow.title || "").slice(0, MAX_TITLE),
    description: (pageRow.description || "").slice(0, MAX_DESC),
    text,
    headings: (pageRow.headings || []).slice(0, 40),
    lang: pageRow.lang || undefined,
    published_at: pageRow.published_at ? new Date(pageRow.published_at).getTime() : undefined,
    indexed_at: Date.now(),
    word_count: pageRow.word_count || 0,
    authority: pageRow.authority || 0,
    inlink_count: pageRow.inlink_count || 0,
    content_hash: pageRow.content_hash || undefined,
    quality: pageRow.quality_score || 0,
  };
  if (embeddingsEnabled() && currentDim() > 0) {
    const embInput = `${pageRow.title || ""}\n${pageRow.description || ""}\n${text.slice(0, 1500)}`;
    const [vec] = await embedDocuments([embInput]);
    if (vec) doc.embedding = Array.from(vec);
  }
  return doc;
}

/* --------------------------------------------------------------- rebuild */

// Full rebuild: re-push every indexed page from PostgreSQL into Typesense.
// Used after a collection recreation or a dimension change.
export async function rebuildIndex({ batchSize = 500, limit = Infinity, onProgress = null } = {}) {
  await ensureCollection();
  let cursor = 0;
  let pushed = 0;
  for (;;) {
    const r = await q(
      `SELECT p.*, u.host AS url_host FROM pages p
       LEFT JOIN urls u ON u.url = p.url
       WHERE p.index_state IN ('pending','indexed')
       ORDER BY p.url
       OFFSET $1 LIMIT $2`,
      [cursor, batchSize]
    );
    if (!r.rows.length) break;
    const docs = [];
    for (const row of r.rows) docs.push(await toTypesenseDoc(row));
    const res = await importDocs(docs, { action: "upsert" });
    pushed += res.imported;
    if (res.errors.length) {
      health.failed += res.errors.length;
      health.lastError = `rebuild import errors: ${res.errors.length}`;
    }
    cursor += r.rows.length;
    if (onProgress) onProgress({ pushed, cursor, total: cursor });
    if (cursor >= limit) break;
  }
  return { pushed };
}

/* --------------------------------------------------------------- verify */

// Consistency verification: compares PostgreSQL indexed count with the
// Typesense collection count and reports drift (no fake numbers anywhere).
export async function verifyConsistency() {
  const pgRes = await q(
    `SELECT count(*)::bigint AS pg_indexed FROM pages WHERE index_state = 'indexed'`
  );
  const ts = await collectionStats();
  const outbox = await repo.outboxStats();
  return {
    pgIndexed: Number(pgRes.rows[0].pg_indexed),
    typesenseDocuments: ts.documents,
    drift: Number(pgRes.rows[0].pg_indexed) - (ts.documents || 0),
    outbox,
    consistent: Math.abs(Number(pgRes.rows[0].pg_indexed) - (ts.documents || 0)) <= Math.max(50, (outbox.pending || 0)),
  };
}

export async function connectorStats() {
  const [outbox, consistency] = await Promise.all([
    repo.outboxStats(),
    q(`SELECT (SELECT count(*) FROM pages WHERE index_state='indexed')::bigint AS indexed,
              (SELECT count(*) FROM pages WHERE index_state='pending')::bigint AS pending,
              (SELECT count(*) FROM pages WHERE index_state='failed')::bigint AS failed
       `),
  ]);
  return {
    ...health,
    outbox,
    pages: consistency.rows[0],
    embeddings: embeddingsEnabled() ? "on" : "off",
  };
}
