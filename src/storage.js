// Storage layer — Netlify Database (managed Postgres).
//
// Holds Atomic's own search index (full-text searchable via a generated
// tsvector + GIN index), the crawl queue, URL submissions and a tiny shared
// cache for safety verdicts. Search queries are NEVER written here: search
// result caching lives in process memory and on the CDN only.

import { createHash } from "node:crypto";
import { getDatabase } from "@netlify/database";

let _db = null;
function pool() {
  if (!_db) _db = getDatabase();
  return _db.pool;
}

async function q(text, params = []) {
  const res = await pool().query(text, params);
  return res.rows || [];
}

const MAX_TITLE = 300;
const MAX_BODY = 6000;
const MAX_QUEUE = 50_000;
const MIN_BODY_CHARS = 200;

// ---------------------------------------------------------------- pages

export async function insertPage({ url, title, text, host }) {
  const body = String(text || "").slice(0, MAX_BODY);
  if (body.length < MIN_BODY_CHARS) return false;
  if (isJunkPage(title, body)) return false;
  await q(
    `INSERT INTO pages (url, host, title, body, indexed_at)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (url) DO UPDATE
       SET host = EXCLUDED.host, title = EXCLUDED.title,
           body = EXCLUDED.body, indexed_at = EXCLUDED.indexed_at`,
    [url, host || "", String(title || "").slice(0, MAX_TITLE), body, Date.now()]
  );
  return true;
}

// Full-text search over the own index. `websearch_to_tsquery` accepts raw
// user input safely (quotes, -exclusions, OR) and never throws on syntax.
export async function searchPages(query, limit = 30) {
  const text = String(query || "").trim().slice(0, 200);
  if (!text) return [];
  const rows = await q(
    `WITH qq AS (
       SELECT websearch_to_tsquery('english', $1) AS qe,
              websearch_to_tsquery('simple', $1)  AS qs
     )
     SELECT url, host, title, left(body, 1500) AS text, indexed_at,
            ts_rank_cd(tsv, qe) + ts_rank_cd(tsv, qs) AS rank
       FROM pages, qq
      WHERE tsv @@ qe OR tsv @@ qs
      ORDER BY rank DESC
      LIMIT $2`,
    [text, Math.max(1, Math.min(100, limit))]
  );
  return rows.map((r) => ({ ...r, indexed_at: Number(r.indexed_at) }));
}

// ---------------------------------------------------------------- queue

export async function enqueueCrawl(url) {
  return enqueueMany([url]);
}

export async function enqueueMany(urls) {
  const list = [...new Set((urls || []).filter((u) => typeof u === "string" && u.length < 2048))];
  if (!list.length) return 0;
  const now = Date.now();
  // Skip URLs that are already indexed recently, cap the queue size.
  const rows = await q(
    `WITH cap AS (SELECT count(*) AS n FROM crawl_queue)
     INSERT INTO crawl_queue (url, enqueued_at)
     SELECT u, $2 FROM unnest($1::text[]) AS u, cap
      WHERE cap.n < $3
        AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.url = u AND p.indexed_at > $4)
     ON CONFLICT (url) DO NOTHING
     RETURNING url`,
    [list, now, MAX_QUEUE, now - 14 * 24 * 3600 * 1000]
  );
  return rows.length;
}

// Atomically claim a batch of queue items (safe with concurrent crawlers).
export async function claimCrawlBatch(n = 10) {
  return q(
    `DELETE FROM crawl_queue
      WHERE url IN (
        SELECT url FROM crawl_queue
         ORDER BY attempts ASC, enqueued_at ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED)
     RETURNING url, attempts`,
    [n]
  );
}

export async function recordCrawlFailure(url, err) {
  // Retry up to 2 more times, then give up on the URL.
  await q(
    `INSERT INTO crawl_queue (url, enqueued_at, attempts, last_error)
     VALUES ($1, $2, 1, $3)
     ON CONFLICT (url) DO UPDATE
       SET attempts = crawl_queue.attempts + 1, last_error = EXCLUDED.last_error,
           enqueued_at = EXCLUDED.enqueued_at`,
    [url, Date.now(), String(err || "").slice(0, 200)]
  );
  await q(`DELETE FROM crawl_queue WHERE url = $1 AND attempts >= 3`, [url]);
}

export async function dropFromQueue(url) {
  await q(`DELETE FROM crawl_queue WHERE url = $1`, [url]);
}

export async function reenqueueStale(maxAgeMs = 14 * 24 * 3600 * 1000, limit = 50) {
  const rows = await q(
    `SELECT url FROM pages WHERE indexed_at < $1 ORDER BY indexed_at ASC LIMIT $2`,
    [Date.now() - maxAgeMs, limit]
  );
  if (!rows.length) return 0;
  await q(
    `INSERT INTO crawl_queue (url, enqueued_at) SELECT u, $2 FROM unnest($1::text[]) AS u
     ON CONFLICT (url) DO NOTHING`,
    [rows.map((r) => r.url), Date.now()]
  );
  return rows.length;
}

// ---------------------------------------------------------------- submissions

export async function addSubmission(url) {
  await q(
    `INSERT INTO submissions (url, created_at) VALUES ($1, $2) ON CONFLICT (url) DO NOTHING`,
    [url, Date.now()]
  );
  await enqueueCrawl(url);
}

// ---------------------------------------------------------------- stats

export async function stats() {
  // reltuples is an instant estimate; fall back to an exact count while the
  // table is small / not yet analysed.
  const [r] = await q(
    `SELECT
       (SELECT CASE WHEN reltuples < 1000 THEN (SELECT count(*) FROM pages)
                    ELSE reltuples::bigint END FROM pg_class WHERE relname = 'pages') AS pages,
       (SELECT count(*) FROM crawl_queue) AS queued,
       (SELECT count(*) FROM submissions) AS submissions,
       (SELECT max(indexed_at) FROM pages) AS last_indexed_at`
  );
  return {
    pages: Number(r?.pages || 0),
    queued: Number(r?.queued || 0),
    submissions: Number(r?.submissions || 0),
    lastIndexedAt: r?.last_indexed_at ? Number(r.last_indexed_at) : null,
  };
}

// ---------------------------------------------------------------- admin

const JUNK_TITLE_RE =
  /^(404|403|500|502|503|error|page not found|not found|access denied|forbidden|just a moment|attention required|log ?in|sign ?in|are you a robot|captcha|request blocked)\b/i;

function isJunkPage(title, body) {
  const t = String(title || "").trim();
  if (JUNK_TITLE_RE.test(t)) return true;
  if (/enable javascript|checking your browser|verify you are human/i.test(String(body).slice(0, 400))) return true;
  return false;
}

export async function pruneIndex() {
  const rows = await q(
    `DELETE FROM pages
      WHERE length(body) < $1
         OR title ~* '^(404|403|500|502|503|error|page not found|not found|access denied|forbidden|just a moment|attention required|log ?in|sign ?in|are you a robot|captcha|request blocked)'
     RETURNING url`,
    [MIN_BODY_CHARS]
  );
  return { removed: rows.length };
}

export async function clearIndex() {
  await q(`TRUNCATE pages, crawl_queue`);
  return true;
}

// ---------------------------------------------------------------- cache

const hashKey = (k) => createHash("sha256").update(String(k)).digest("hex");

export async function cacheGet(key) {
  try {
    const [r] = await q(`SELECT value FROM cache WHERE key = $1 AND expires_at > $2`, [hashKey(key), Date.now()]);
    return r ? r.value : null;
  } catch {
    return null;
  }
}

// ttlMs is in MILLISECONDS.
export async function cacheSet(key, value, ttlMs = 3600_000) {
  try {
    await q(
      `INSERT INTO cache (key, value, expires_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, expires_at = EXCLUDED.expires_at`,
      [hashKey(key), JSON.stringify(value), Date.now() + ttlMs]
    );
  } catch {
    /* cache is best-effort */
  }
}

export async function cacheSweep() {
  await q(`DELETE FROM cache WHERE expires_at < $1`, [Date.now()]);
}
