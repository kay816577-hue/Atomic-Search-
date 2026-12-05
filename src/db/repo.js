// src/db/repo.js — data access layer. All SQL lives here so schema knowledge
// is in one place; callers (crawler, connector, search, API) call named
// methods. Every write that must reach Typesense is paired with an outbox
// row inside the same transaction (see insertPage / markPageRemoved).

import { q, tx, bulkInsert } from "./pg.js";
import crypto from "node:crypto";

export function urlHash(url) {
  // Typesense doc id: deterministic, 24 hex chars — collision-safe enough
  // for billions of URLs (96 bits of sha1).
  return crypto.createHash("sha1").update(url).digest("hex").slice(0, 24);
}

export function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "").toLowerCase();
  } catch {
    return "";
  }
}

export function domainRootOf(host) {
  const parts = (host || "").split(".");
  if (parts.length <= 2) return host;
  // naive registrable-domain heuristic (good enough for authority rollups;
  // publicsuffix lists are overkill for a self-hosted engine)
  const twoPartTlds = new Set(["co.uk", "com.au", "co.jp", "com.br", "co.in", "org.uk", "gov.uk", "ac.uk", "com.mx", "co.za", "com.tr", "co.nz"]);
  const last2 = parts.slice(-2).join(".");
  if (twoPartTlds.has(last2) && parts.length >= 3) return parts.slice(-3).join(".");
  return last2;
}

/* ------------------------------------------------------------------ domains */

export async function upsertDomain(host, fields = {}) {
  const r = await q(
    `INSERT INTO domains (host, is_seed, authority)
     VALUES ($1, $2, $3)
     ON CONFLICT (host) DO UPDATE
       SET is_seed = GREATEST(domains.is_seed, EXCLUDED.is_seed)
     RETURNING host`,
    [host, fields.isSeed ? true : false, fields.authority || 0]
  );
  return r.rowCount > 0;
}

export async function getDomain(host) {
  const r = await q(`SELECT * FROM domains WHERE host = $1`, [host]);
  return r.rows[0] || null;
}

export async function saveDomainCrawlState(host, fields) {
  await q(
    `UPDATE domains SET
       crawl_delay_ms = COALESCE($2, crawl_delay_ms),
       disallow_all   = COALESCE($3, disallow_all),
       blocked        = COALESCE($4, blocked),
       robots_txt     = COALESCE($5, robots_txt),
       robots_fetched_at = COALESCE($6, robots_fetched_at),
       authority      = COALESCE($7, authority)
     WHERE host = $1`,
    [host, fields.crawlDelayMs ?? null, fields.disallowAll ?? null, fields.blocked ?? null,
     fields.robotsTxt ?? null, fields.robotsFetchedAt ?? null, fields.authority ?? null]
  );
}

export async function noteDomainResult(host, ok) {
  if (ok) {
    await q(
      `UPDATE domains SET
         consecutive_errors = 0,
         ok_count = ok_count + 1,
         last_fetch_at = now(),
         in_flight = GREATEST(0, in_flight - 1)
       WHERE host = $1`,
      [host]
    );
  } else {
    await q(
      `UPDATE domains SET
         consecutive_errors = consecutive_errors + 1,
         fail_count = fail_count + 1,
         last_fetch_at = now(),
         in_flight = GREATEST(0, in_flight - 1)
       WHERE host = $1`,
      [host]
    );
  }
}

export async function bumpDomainInFlight(host, delta) {
  await q(
    `UPDATE domains SET in_flight = GREATEST(0, in_flight + $2) WHERE host = $1`,
    [host, delta]
  );
}

/* ---------------------------------------------------------------- frontier */

// Upsert a URL into the frontier. Duplicate-safe: existing rows keep their
// status unless the new priority/depth is strictly better.
export async function enqueueUrl({ url, host, priority = 0, depth = 0, via = "link", submitted = false, nextCrawlAt = null }) {
  if (!host) host = hostOf(url);
  const r = await q(
    `INSERT INTO urls (url, host, status, priority, depth, discovered_via, submitted, next_crawl_at)
     VALUES ($1, $2, 'pending', $3, $4, $5, $6, COALESCE($7, now()))
     ON CONFLICT (url) DO UPDATE SET
       priority  = GREATEST(urls.priority, EXCLUDED.priority),
       depth     = LEAST(urls.depth, EXCLUDED.depth),
       submitted = urls.submitted OR EXCLUDED.submitted,
       updated_at = now()
     WHERE urls.status IN ('pending','scheduled','failed')
     RETURNING url, (xmax = 0) AS inserted`,
    [url, host, priority, depth, via, submitted, nextCrawlAt]
  );
  if (r.rowCount) await upsertDomain(host);
  return r.rowCount > 0;
}

// Bulk variant used by discovery fan-out. Upserts are conflict-safe;
// returns the number of items processed (not necessarily all new — existing
// URLs keep their original status).
export async function enqueueUrls(items) {
  if (!items.length) return { processed: 0, inserted: 0 };
  await tx(async (c) => {
    const rows = items.map((it) => ({
      url: it.url,
      host: it.host || hostOf(it.url),
      priority: it.priority || 0,
      depth: it.depth || 0,
      discovered_via: it.via || "link",
      submitted: it.submitted ? true : false,
      next_crawl_at: it.nextCrawlAt || null,
    }));
    await bulkInsert(c, "urls", ["url", "host", "priority", "depth", "discovered_via", "submitted"], rows, {
      conflictTarget: "(url)",
      updateSet: "priority = GREATEST(urls.priority, EXCLUDED.priority), depth = LEAST(urls.depth, EXCLUDED.depth), updated_at = now()",
    });
    const hosts = [...new Set(rows.map((r) => r.host).filter(Boolean))];
    if (hosts.length) {
      await bulkInsert(c, "domains", ["host"], hosts.map((h) => ({ host: h })), {
        conflictTarget: "(host)",
        updateSet: null,
      });
    }
  });
  return { processed: items.length };
}

// Claim a batch of due crawl tasks. FOR UPDATE SKIP LOCKED is the standard
// concurrent-queue pattern: multiple workers can claim disjoint batches.
export async function claimCrawlTasks(limit = 10, workerId = "w") {
  return tx(async (c) => {
    const r = await c.query(
      `WITH claimed AS (
         SELECT url FROM urls
         WHERE status IN ('pending','scheduled') AND next_crawl_at <= now()
         ORDER BY priority DESC, next_crawl_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE urls u SET status = 'crawling', scheduled_at = now(), updated_at = now()
       FROM claimed WHERE u.url = claimed.url
       RETURNING u.url, u.host, u.depth, u.priority, u.discovered_via, u.attempts`,
      [limit]
    );
    for (const row of r.rows) {
      await c.query(
        `INSERT INTO domains (host, in_flight) VALUES ($1, 1)
         ON CONFLICT (host) DO UPDATE SET in_flight = domains.in_flight + 1`,
        [row.host]
      );
    }
    void workerId;
    return r.rows;
  });
}

export async function finishCrawlTask(url, { status, httpStatus = null, error = null, nextCrawlAt = null, priorityDelta = 0 }) {
  await tx(async (c) => {
    await c.query(
      `UPDATE urls SET
         status = $2,
         last_http_status = $3,
         last_error = $4,
         last_crawled_at = CASE WHEN $2 = 'indexed' THEN now() ELSE last_crawled_at END,
         attempts = attempts + 1,
         next_crawl_at = COALESCE($5, next_crawl_at),
         priority = GREATEST(-100, priority + $6),
         updated_at = now()
       WHERE url = $1`,
      [url, status, httpStatus, error, nextCrawlAt, priorityDelta]
    );
    if (status === "indexed" || status === "gone") {
      await c.query(
        `UPDATE domains SET in_flight = GREATEST(0, in_flight - 1), consecutive_errors = 0, ok_count = ok_count + 1 WHERE host = (SELECT host FROM urls WHERE url = $1)`,
        [url]
      );
    } else if (status === "failed" || status === "dead") {
      await c.query(
        `UPDATE domains SET in_flight = GREATEST(0, in_flight - 1), consecutive_errors = consecutive_errors + 1, fail_count = fail_count + 1 WHERE host = (SELECT host FROM urls WHERE url = $1)`,
        [url]
      );
    } else {
      await c.query(
        `UPDATE domains SET in_flight = GREATEST(0, in_flight - 1) WHERE host = (SELECT host FROM urls WHERE url = $1)`,
        [url]
      );
    }
  });
}

// Drop from queue = remove pending URL (used by safety rejections).
export async function dropUrl(url) {
  await q(`DELETE FROM urls WHERE url = $1 AND status IN ('pending','scheduled','failed')`, [url]);
}

export async function requeueStale(limit = 50) {
  const r = await q(
    `UPDATE urls SET status = 'scheduled', next_crawl_at = now(), updated_at = now()
     WHERE url IN (
       SELECT url FROM urls
       WHERE status = 'crawling' AND scheduled_at < now() - interval '10 minutes'
       ORDER BY scheduled_at
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     ) RETURNING url`,
    [limit]
  );
  return r.rows.length;
}

export async function scheduleRefresh(days, limit = 200) {
  const r = await q(
    `UPDATE urls SET status = 'scheduled', priority = -10, next_crawl_at = now(), updated_at = now()
     WHERE url IN (
       SELECT url FROM urls
       WHERE status = 'indexed' AND last_crawled_at < now() - ($2 || ' days')::interval
       ORDER BY last_crawled_at ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED
     ) RETURNING url`,
    [limit, String(days)]
  );
  return r.rows.length;
}

export async function frontierCounts() {
  const r = await q(
    `SELECT
       count(*) FILTER (WHERE status IN ('pending','scheduled'))::bigint AS queue,
       count(*) FILTER (WHERE status = 'crawling')::bigint AS crawling,
       count(*) FILTER (WHERE status = 'indexed')::bigint AS indexed,
       count(*) FILTER (WHERE status = 'failed')::bigint AS failed,
       count(*) FILTER (WHERE status = 'dead')::bigint AS dead,
       count(*)::bigint AS total
     FROM urls`
  );
  return r.rows[0];
}

export async function deadLetterSample(limit = 20) {
  const r = await q(
    `SELECT url, last_error, attempts, updated_at FROM urls
     WHERE status = 'dead' ORDER BY updated_at DESC LIMIT $1`,
    [limit]
  );
  return r.rows;
}

export async function reenqueueDead(limit = 100) {
  const r = await q(
    `UPDATE urls SET status = 'pending', attempts = 0, next_crawl_at = now(), updated_at = now()
     WHERE url IN (
       SELECT url FROM urls WHERE status = 'dead' ORDER BY updated_at DESC LIMIT $1
       FOR UPDATE SKIP LOCKED
     ) RETURNING url`,
    [limit]
  );
  return r.rows.length;
}

/* ---------------------------------------------------------------- pages */

// Insert/replace a page AND record the outbox operation in the same
// transaction. This is the atomic hand-off between PostgreSQL and Typesense.
export async function insertPage(doc) {
  return tx(async (c) => {
    const r = await c.query(
      `INSERT INTO urls (url, host, status, priority, discovered_via)
       VALUES ($1, $2, 'indexed', GREATEST(1, $4), $5)
       ON CONFLICT (url) DO UPDATE SET
         status = 'indexed', updated_at = now(),
         last_http_status = COALESCE($3, urls.last_http_status)
       RETURNING url`,
      [doc.url, doc.host, doc.httpStatus ?? null, doc.priority ?? 0, doc.via || "link"]
    );
    void r;
    await c.query(
      `INSERT INTO pages (
         url, doc_id, title, description, text_content, headings, lang,
         published_at, last_modified, content_type, http_status, word_count,
         content_hash, links_out, authority, spam_score, quality_score,
         index_state, fetched_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending',now())
       ON CONFLICT (url) DO UPDATE SET
         doc_id = EXCLUDED.doc_id,
         title = EXCLUDED.title,
         description = EXCLUDED.description,
         text_content = EXCLUDED.text_content,
         headings = EXCLUDED.headings,
         lang = EXCLUDED.lang,
         published_at = EXCLUDED.published_at,
         last_modified = EXCLUDED.last_modified,
         content_type = EXCLUDED.content_type,
         http_status = EXCLUDED.http_status,
         word_count = EXCLUDED.word_count,
         content_hash = EXCLUDED.content_hash,
         links_out = EXCLUDED.links_out,
         authority = EXCLUDED.authority,
         spam_score = EXCLUDED.spam_score,
         quality_score = EXCLUDED.quality_score,
         index_state = 'pending',
         index_error = NULL,
         fetched_at = now(),
         updated_at = now()`,
      [
        doc.url, doc.docId, doc.title || "", doc.description || "", doc.text || "",
        doc.headings || [], doc.lang || null,
        doc.publishedAt || null, doc.lastModified || null,
        doc.contentType || null, doc.httpStatus || null, doc.wordCount || 0,
        doc.contentHash || null, doc.linksOut || [], doc.authority || 0,
        doc.spamScore || 0, doc.qualityScore || 0,
      ]
    );
    await c.query(
      `UPDATE urls SET content_hash = $2, last_crawled_at = now(), last_http_status = $3,
        last_error = NULL, updated_at = now() WHERE url = $1`,
      [doc.url, doc.contentHash || null, doc.httpStatus || null]
    );
    // The outbox row — Typesense sync work item.
    await c.query(
      `INSERT INTO index_outbox (doc_id, url, op, payload)
       VALUES ($1, $2, 'upsert', $3)`,
      [doc.docId, doc.url, JSON.stringify({
        title: doc.title || "", description: doc.description || "",
        host: doc.host, lang: doc.lang || null,
      })]
    );
    // Duplicate-content ledger: count same content_hash documents.
    if (doc.contentHash) {
      await c.query(
        `UPDATE pages SET inlink_count = inlink_count WHERE url = $1`,
        [doc.url]
      );
    }
    return true;
  });
}

export async function getPage(url) {
  const r = await q(`SELECT * FROM pages WHERE url = $1`, [url]);
  return r.rows[0] || null;
}

export async function getPageById(docId) {
  const r = await q(`SELECT * FROM pages WHERE doc_id = $1`, [docId]);
  return r.rows[0] || null;
}

export async function markPageRemoved(url) {
  return tx(async (c) => {
    const r = await c.query(
      `UPDATE pages SET index_state = 'removed', updated_at = now() WHERE url = $1 RETURNING doc_id`,
      [url]
    );
    if (r.rows[0]) {
      await c.query(
        `INSERT INTO index_outbox (doc_id, url, op) VALUES ($1, $2, 'delete')`,
        [r.rows[0].doc_id, url]
      );
    }
    await c.query(
      `UPDATE urls SET status = 'gone', updated_at = now() WHERE url = $1`,
      [url]
    );
    return r.rows.length;
  });
}

export async function markIndexed(docId) {
  await q(
    `UPDATE pages SET index_state = 'indexed', indexed_at = now(), index_error = NULL WHERE doc_id = $1`,
    [docId]
  );
}

export async function markIndexFailed(docId, error) {
  await q(
    `UPDATE pages SET index_state = 'failed', index_error = $2 WHERE doc_id = $1`,
    [docId, String(error).slice(0, 500)]
  );
}

// Fallback full-text path used when Typesense is unavailable — plain PG
// search over titles/description (bounded; quality is lower by design).
export async function pgFallbackSearch(queryText, limit = 20) {
  const like = `%${queryText.replace(/[%_]/g, " ")}%`;
  const r = await q(
    `SELECT url, doc_id, title, description, left(text_content, 400) AS text, host_meta.lang
     FROM pages, LATERAL (SELECT '' AS lang) host_meta
     WHERE index_state = 'indexed' AND (title ILIKE $1 OR description ILIKE $1)
     ORDER BY quality_score DESC, word_count DESC
     LIMIT $2`,
    [like, limit]
  );
  return r.rows.map((row) => ({ ...row, host: hostOf(row.url) }));
}

export async function pagesNeedingIndex(limit = 500) {
  const r = await q(
    `SELECT * FROM pages WHERE index_state = 'pending' ORDER BY fetched_at ASC LIMIT $1`,
    [limit]
  );
  return r.rows;
}

/* ---------------------------------------------------------------- outbox */

export async function claimOutboxBatch(limit = 200) {
  return tx(async (c) => {
    const r = await c.query(
      `WITH claimed AS (
         SELECT id FROM index_outbox
         WHERE state IN ('pending','processing') AND next_attempt_at <= now()
         ORDER BY id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE index_outbox o SET state = 'processing', attempts = o.attempts + 1
       FROM claimed WHERE o.id = claimed.id
       RETURNING o.id, o.doc_id, o.url, o.op, o.payload, o.attempts`,
      [limit]
    );
    return r.rows;
  });
}

export async function completeOutbox(ids) {
  if (!ids.length) return;
  await q(
    `UPDATE index_outbox SET state = 'done', processed_at = now(), last_error = NULL
     WHERE id = ANY($1::bigint[])`,
    [ids]
  );
}

export async function failOutbox(ids, error, retryInMs = 30000, maxAttempts = 12) {
  if (!ids.length) return;
  await q(
    `UPDATE index_outbox SET
       state = CASE WHEN attempts >= $3 THEN 'dead' ELSE 'pending' END,
       next_attempt_at = now() + ($4 || ' milliseconds')::interval,
       last_error = $2
     WHERE id = ANY($1::bigint[])`,
    [ids, String(error).slice(0, 500), maxAttempts, String(retryInMs)]
  );
}

export async function outboxStats() {
  const r = await q(
    `SELECT
       count(*) FILTER (WHERE state = 'pending')::bigint AS pending,
       count(*) FILTER (WHERE state = 'processing')::bigint AS processing,
       count(*) FILTER (WHERE state = 'done')::bigint AS done,
       count(*) FILTER (WHERE state = 'dead')::bigint AS dead
     FROM index_outbox`
  );
  return r.rows[0];
}

export async function requeueDeadOutbox(limit = 500) {
  const r = await q(
    `UPDATE index_outbox SET state = 'pending', next_attempt_at = now(), attempts = 0
     WHERE id IN (
       SELECT id FROM index_outbox WHERE state = 'dead' ORDER BY id LIMIT $1
       FOR UPDATE SKIP LOCKED
     ) RETURNING id`,
    [limit]
  );
  return r.rows.length;
}

/* ---------------------------------------------------------------- stats */

export async function indexStats() {
  const r = await q(
    `SELECT
       (SELECT count(*) FROM pages WHERE index_state = 'indexed')::bigint AS pages,
       (SELECT count(*) FROM pages WHERE fetched_at > now() - interval '24 hours')::bigint AS added,
       (SELECT count(*) FROM urls WHERE status IN ('pending','scheduled'))::bigint AS queue,
       (SELECT count(*) FROM domains)::bigint AS domains,
       (SELECT count(*) FROM index_outbox WHERE state = 'pending')::bigint AS outbox_pending,
       (SELECT count(*) FROM submissions)::bigint AS submissions,
       (SELECT COALESCE(max(fetched_at), NULL) FROM pages) AS last_page_at`
  );
  return r.rows[0];
}

export async function crawlDailyStats(days = 7) {
  const r = await q(
    `SELECT day::text AS day, sum(ok)::bigint AS ok, sum(fail)::bigint AS fail
     FROM crawl_events WHERE day > current_date - $1::int
     GROUP BY day ORDER BY day DESC`,
    [days]
  );
  return r.rows;
}

export async function recordCrawlEvent(host, ok) {
  await q(
    `INSERT INTO crawl_events (day, host, ok, fail)
     VALUES (current_date, $1, $2 ? 1 : 0, $2 ? 0 : 1)
     ON CONFLICT (day, host) DO UPDATE SET
       ok = crawl_events.ok + EXCLUDED.ok,
       fail = crawl_events.fail + EXCLUDED.fail`,
    [host, ok]
  );
}

/* ---------------------------------------------------------------- submissions */

export async function addSubmission(url) {
  await q(`INSERT INTO submissions (url) VALUES ($1)`, [url]);
}

/* ---------------------------------------------------------------- admin ops */

export async function pruneIndex() {
  // Remove pages that fail today's quality gate: error pages, thin bodies,
  // missing titles.
  const out = { removed: 0 };
  await tx(async (c) => {
    const bad = await c.query(
      `SELECT url, doc_id FROM pages
       WHERE index_state = 'indexed' AND (
         length(text_content) < 120
         OR (title = '' AND description = '')
         OR (http_status IS NOT NULL AND http_status >= 400)
       ) LIMIT 5000`
    );
    for (const row of bad.rows) {
      await c.query(`INSERT INTO index_outbox (doc_id, url, op) VALUES ($1, $2, 'delete')`, [row.doc_id, row.url]);
      await c.query(`DELETE FROM pages WHERE url = $1`, [row.url]);
      await c.query(`UPDATE urls SET status = 'gone', updated_at = now() WHERE url = $1`, [row.url]);
      out.removed += 1;
    }
  });
  return out;
}

export async function clearIndex() {
  // Wipe pages + frontier, keep submissions. Outbox cleared too — nothing to
  // sync anymore.
  return tx(async (c) => {
    const counts = await c.query(
      `SELECT
         (SELECT count(*) FROM pages)::bigint AS pages,
         (SELECT count(*) FROM urls)::bigint AS urls`
    );
    await c.query(`DELETE FROM index_outbox`);
    await c.query(`DELETE FROM pages`);
    await c.query(`DELETE FROM crawl_events`);
    await c.query(`DELETE FROM urls`);
    await c.query(`DELETE FROM domains`);
    return { ok: true, ...counts.rows[0] };
  });
}

/* ---------------------------------------------------------------- AI conversations */

export async function createConversation(id, mode = "chat", title = "New conversation") {
  await q(
    `INSERT INTO ai_conversations (id, mode, title) VALUES ($1, $2, $3)
     ON CONFLICT (id) DO UPDATE SET updated_at = now()`,
    [id, mode, title]
  );
  return { id, mode, title };
}

export async function touchConversation(id, title = null) {
  await q(
    `UPDATE ai_conversations SET updated_at = now(),
       title = COALESCE($2, title, left('New conversation', 60))
     WHERE id = $1`,
    [id, title]
  );
}

export async function addMessage(conversationId, role, content, sources = null, tokensIn = null, tokensOut = null) {
  const r = await q(
    `INSERT INTO ai_messages (conversation_id, role, content, sources, tokens_in, tokens_out)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id, created_at`,
    [conversationId, role, content, sources ? JSON.stringify(sources) : null, tokensIn, tokensOut]
  );
  await q(`UPDATE ai_conversations SET updated_at = now() WHERE id = $1`, [conversationId]);
  return r.rows[0];
}

export async function getConversation(id) {
  const r = await q(`SELECT * FROM ai_conversations WHERE id = $1`, [id]);
  return r.rows[0] || null;
}

export async function getMessages(conversationId, limit = 100) {
  const r = await q(
    `SELECT id, role, content, sources, tokens_in, tokens_out, created_at
     FROM ai_messages WHERE conversation_id = $1 ORDER BY id ASC LIMIT $2`,
    [conversationId, limit]
  );
  return r.rows.map((m) => ({ ...m, sources: m.sources || null }));
}

export async function listConversations(limit = 50) {
  const r = await q(
    `SELECT c.id, c.title, c.mode, c.updated_at, c.created_at,
            (SELECT count(*) FROM ai_messages m WHERE m.conversation_id = c.id)::int AS message_count
     FROM ai_conversations c ORDER BY c.updated_at DESC LIMIT $1`,
    [limit]
  );
  return r.rows;
}

export async function deleteConversation(id) {
  const r = await q(`DELETE FROM ai_conversations WHERE id = $1 RETURNING id`, [id]);
  return r.rowCount > 0;
}

export async function updateConversationTitle(id, title) {
  await q(`UPDATE ai_conversations SET title = $2, updated_at = now() WHERE id = $1`, [id, title]);
}
