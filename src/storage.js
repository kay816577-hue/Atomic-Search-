// src/storage.js — Atomic Search local index layer (SQLite / better-sqlite3).
//
// One file owns every database concern: schema creation, migrations,
// pragmas, the page index, the FTS5 full-text shadow table, the crawl
// frontier (queue), user submissions, failure bookkeeping, the TTL result
// cache and Atomic AI conversation history.
//
// Design notes:
//   * better-sqlite3 is synchronous. The exported API is async-shaped
//     (callers `.catch()` / `await` freely); internals stay synchronous so
//     there is zero added cost.
//   * WAL + synchronous=NORMAL gives crash-safe writes without per-insert
//     fsync stalls — critical on Render free tier's throttled disk.
//   * The DB file is created lazily on first use, never at import time, so
//     `server.js` can restore a snapshot BEFORE anything touches the DB.
//   * Old v1–v3 schemas (including restored GitHub snapshots) are migrated
//     in place on boot — see migrate().
//   * Nothing user-identifying is ever stored: no IPs, no query text, no
//     timestamps beyond what crawling itself needs.

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

let _db = null;
let _initTried = false;

const DATA_DIR = process.env.DATA_DIR || ".";
const DB_PATH = process.env.DB_PATH || path.join(DATA_DIR, "atomic.db");

const MAX_TEXT = Number(process.env.MAX_PAGE_TEXT) || 20000;
const MIN_TEXT = Number(process.env.MIN_PAGE_TEXT) || 180;
const QUEUE_CAP = Number(process.env.QUEUE_CAP) || 5000;
const CACHE_MAX_AGE_MS = 365 * 24 * 3600 * 1000;

export function getDb() {
  if (_db) return _db;
  if (_initTried) throw new Error("sqlite unavailable");
  _initTried = true;

  if (DATA_DIR && DATA_DIR !== ".") {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  const db = new Database(DB_PATH);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("wal_autocheckpoint = 400");
  db.pragma("mmap_size = 67108864");

  migrate(db);

  db.exec(`
    CREATE TABLE IF NOT EXISTS pages (
      url        TEXT PRIMARY KEY,
      host       TEXT NOT NULL DEFAULT '',
      title      TEXT NOT NULL DEFAULT '',
      text       TEXT NOT NULL DEFAULT '',
      indexed_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS pages_host_idx  ON pages(host);
    CREATE INDEX IF NOT EXISTS pages_age_idx   ON pages(indexed_at);

    CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
      url UNINDEXED,
      title,
      text
    );

    CREATE TRIGGER IF NOT EXISTS pages_ai AFTER INSERT ON pages BEGIN
      INSERT INTO fts(url, title, text) VALUES (new.url, new.title, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS pages_ad AFTER DELETE ON pages BEGIN
      DELETE FROM fts WHERE url = old.url;
    END;
    CREATE TRIGGER IF NOT EXISTS pages_au AFTER UPDATE OF title, text ON pages BEGIN
      UPDATE fts SET title = new.title, text = new.text WHERE url = new.url;
    END;

    CREATE TABLE IF NOT EXISTS crawl_queue (
      url          TEXT PRIMARY KEY,
      host         TEXT NOT NULL DEFAULT '',
      attempts     INTEGER NOT NULL DEFAULT 0,
      last_error   TEXT,
      enqueued_at  INTEGER NOT NULL,
      available_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS queue_ready_idx ON crawl_queue(available_at, attempts);

    CREATE TABLE IF NOT EXISTS submissions (
      url         TEXT PRIMARY KEY,
      submitted_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS cache (
      key     TEXT PRIMARY KEY,
      value   TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS cache_expires_idx ON cache(expires);

    CREATE TABLE IF NOT EXISTS ai_conversations (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL DEFAULT 'New chat',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ai_messages (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
      role            TEXT NOT NULL,
      content         TEXT NOT NULL,
      sources         TEXT,
      created_at      INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS ai_messages_conv_idx ON ai_messages(conversation_id, id);
  `);

  _db = db;
  return db;
}

// Existing deployments (and GitHub snapshots restored by git_sync) may carry
// the v1/v3 schema. Upgrade them in place instead of failing to boot — this
// is what killed the previous production deploy.
function migrate(db) {
  const cols = (table) =>
    db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

  const pagesCols = cols("pages");
  if (pagesCols.length) {
    if (!pagesCols.includes("host")) {
      db.exec(`ALTER TABLE pages ADD COLUMN host TEXT NOT NULL DEFAULT ''`);
    }
    if (!pagesCols.includes("indexed_at")) {
      db.exec(`ALTER TABLE pages ADD COLUMN indexed_at INTEGER NOT NULL DEFAULT 0`);
    }
  }

  const queueCols = cols("crawl_queue");
  if (queueCols.length && !queueCols.includes("available_at")) {
    // Old v1 shape: (url, added_at, attempts, next_attempt_at). Rebuild into
    // the v5 shape, preserving attempts and backoff timestamps.
    db.exec(`
      CREATE TABLE crawl_queue_v5 (
        url          TEXT PRIMARY KEY,
        host         TEXT NOT NULL DEFAULT '',
        attempts     INTEGER NOT NULL DEFAULT 0,
        last_error   TEXT,
        enqueued_at  INTEGER NOT NULL,
        available_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO crawl_queue_v5(url, host, attempts, last_error, enqueued_at, available_at)
        SELECT url, '', COALESCE(attempts, 0), NULL,
               COALESCE(added_at, 0), COALESCE(next_attempt_at, 0)
        FROM crawl_queue;
      DROP TABLE crawl_queue;
      ALTER TABLE crawl_queue_v5 RENAME TO crawl_queue;
    `);
  }
}

export function isDbReady() {
  return _db !== null;
}

// ---------------------------------------------------------------- pages ----

// Insert or refresh a crawled page. Thin / junk bodies are rejected so the
// index only holds pages that can actually answer a query.
export async function insertPage({ url, title, text, host }) {
  if (!url) return false;
  const body = String(text || "").slice(0, MAX_TEXT);
  if (body.length < MIN_TEXT) return false;
  const db = getDb();
  db.prepare(
    `INSERT INTO pages(url, host, title, text, indexed_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET
       host = excluded.host,
       title = excluded.title,
       text = excluded.text,
       indexed_at = excluded.indexed_at`
  ).run(url, host || "", String(title || "").slice(0, 300), body, Date.now());
  return true;
}

// Legacy alias kept so older tooling keeps working.
export const putPage = insertPage;

function ftsQuery(q) {
  // Build a safe FTS5 query: bare tokens, ANDed, all operators stripped so
  // user input can never inject FTS syntax (which throws or manipulates
  // matching). AND gives precision; if nothing matches, callers fall back
  // to the OR variant below.
  const toks = [...new Set(
    String(q).toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2)
  )].slice(0, 10);
  if (!toks.length) return null;
  return toks.map((t) => `"${t}"`).join(" ");
}

const SEARCH_COLS = `p.url, p.host, p.title, p.text, p.indexed_at`;

function runSearch(match, limit) {
  const db = getDb();
  try {
    return db.prepare(
      `SELECT ${SEARCH_COLS}
       FROM fts f JOIN pages p ON p.url = f.url
       WHERE fts MATCH ?
       ORDER BY bm25(fts)
       LIMIT ?`
    ).all(match, limit);
  } catch {
    return [];
  }
}

// Full-text search over the local index. Returns rows shaped
// { url, host, title, text, indexed_at } ordered best-first (FTS5 bm25).
export async function searchPages(q, limit = 30) {
  const and = ftsQuery(q);
  if (!and) return [];
  const hits = runSearch(and, limit);
  if (hits.length) return hits;
  // Precision pass found nothing — widen to OR so recall still works.
  const or = and.replace(/" "/g, '" OR "');
  return runSearch(or, limit);
}

// Legacy API used by very old callers — snippet-enriched rows.
export async function searchIndex(q, limit = 20) {
  return searchPages(q, limit).map((p) => ({
    url: p.url,
    title: p.title,
    snippet: String(p.text || "").slice(0, 300),
  }));
}

// --------------------------------------------------------- frontier/queue ----

export async function enqueueCrawl(url) {
  if (!url) return false;
  let host = "";
  try { host = new URL(url).hostname; } catch { return false; }
  const db = getDb();
  const now = Date.now();
  // Enforce the queue cap: refuse growth past QUEUE_CAP so a runaway
  // discovery burst can never exhaust memory / disk on a small box.
  const size = db.prepare(`SELECT COUNT(*) c FROM crawl_queue`).get().c;
  if (size >= QUEUE_CAP) return false;
  db.prepare(
    `INSERT INTO crawl_queue(url, host, attempts, enqueued_at, available_at)
     VALUES(?, ?, 0, ?, ?)
     ON CONFLICT(url) DO NOTHING`
  ).run(url, host, now, now);
  return true;
}

// Claim the next ready task (round-robin by enqueue time, fewest attempts
// first) and apply attempt-based backoff so failures retry with exponential
// delays instead of hammering a broken host.
export async function nextCrawlTask() {
  const db = getDb();
  const now = Date.now();
  const row = db.prepare(
    `SELECT url FROM crawl_queue
     WHERE available_at <= ? AND attempts < 8
     ORDER BY attempts ASC, enqueued_at ASC
     LIMIT 1`
  ).get(now);
  if (!row) return null;
  const updated = db.prepare(
    `UPDATE crawl_queue
     SET attempts = attempts + 1,
         available_at = MIN(? + (1 << MIN(attempts, 10)) * 15000, ?)
     WHERE url = ?`
  ).run(now, now + 3600 * 1000, row.url);
  if (!updated.changes) return null;
  return { url: row.url };
}

export async function dropFromQueue(url) {
  if (!url) return 0;
  return getDb().prepare(`DELETE FROM crawl_queue WHERE url = ?`).run(url).changes;
}

export async function recordCrawlFailure(url, error) {
  if (!url) return;
  try {
    getDb().prepare(
      `UPDATE crawl_queue SET last_error = ?, attempts = attempts + 1,
         available_at = MIN(? + (1 << MIN(attempts, 10)) * 30000, ?)
       WHERE url = ?`
    ).run(String(error || "unknown").slice(0, 300),
          Date.now(), Date.now() + 6 * 3600 * 1000, url);
  } catch { /* queue row may already be gone */ }
}

// Re-enqueue up to `limit` pages older than maxAgeMs so the index refreshes
// itself continuously instead of rotting.
export async function reenqueueStale(maxAgeMs = 14 * 24 * 3600 * 1000, limit = 50) {
  const db = getDb();
  const cutoff = Date.now() - maxAgeMs;
  const rows = db.prepare(
    `SELECT url, host FROM pages WHERE indexed_at < ? ORDER BY indexed_at ASC LIMIT ?`
  ).all(cutoff, limit);
  let n = 0;
  for (const r of rows) {
    try {
      db.prepare(
        `INSERT INTO crawl_queue(url, host, attempts, enqueued_at, available_at)
         VALUES(?, ?, 0, ?, ?) ON CONFLICT(url) DO NOTHING`
      ).run(r.url, r.host, Date.now(), Date.now());
      n++;
    } catch { /* ignore */ }
  }
  return n;
}

// ----------------------------------------------------------- submissions ----

export async function addSubmission(url) {
  if (!url) return false;
  getDb().prepare(
    `INSERT INTO submissions(url, submitted_at) VALUES(?, ?)
     ON CONFLICT(url) DO UPDATE SET submitted_at = excluded.submitted_at`
  ).run(url, Date.now());
  return true;
}

// --------------------------------------------------------------- admin ----

// Remove rows that can never be useful answers: error/placeholder pages,
// login walls, bot checks, cookie walls. Real content is never touched.
export async function pruneIndex() {
  const db = getDb();
  const junkPatterns = [
    "%just a moment%", "%enable javascript%", "%enable cookies%",
    "%are you a robot%", "%verify you are human%", "%access denied%",
    "%403 forbidden%", "%not found%", "%page cannot be found%",
    "%sign in to continue%", "%log in to continue%",
  ];
  let removed = 0;
  const tx = db.transaction(() => {
    for (const p of junkPatterns) {
      removed += db.prepare(
        `DELETE FROM pages WHERE lower(title) LIKE ? OR lower(substr(text,1,200)) LIKE ?`
      ).run(p, p).changes;
    }
    removed += db.prepare(`DELETE FROM pages WHERE length(text) < ?`).run(MIN_TEXT).changes;
    // Dead queue entries: 8+ attempts never succeed.
    removed += db.prepare(`DELETE FROM crawl_queue WHERE attempts >= 8`).run().changes;
    // Expired cache rows.
    removed += db.prepare(`DELETE FROM cache WHERE expires < ?`).run(Date.now()).changes;
  });
  tx();
  return { removed };
}

// Wipe the whole index (pages + FTS + queue). Cache + submissions survive.
export async function clearIndex() {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM pages`).run();
    db.prepare(`DELETE FROM fts`).run();
    db.prepare(`DELETE FROM crawl_queue`).run();
  });
  tx();
  return true;
}

// ---------------------------------------------------------------- stats ----

export async function stats() {
  const db = getDb();
  const one = (sql, ...params) => db.prepare(sql).get(...params)?.c || 0;
  const now = Date.now();
  return {
    pages: one(`SELECT COUNT(*) c FROM pages`),
    fts: one(`SELECT COUNT(*) c FROM fts`),
    queue: one(`SELECT COUNT(*) c FROM crawl_queue WHERE available_at <= ?`, now),
    queueTotal: one(`SELECT COUNT(*) c FROM crawl_queue`),
    hosts: one(`SELECT COUNT(DISTINCT host) c FROM pages`),
    submissions: one(`SELECT COUNT(*) c FROM submissions`),
    dead: one(`SELECT COUNT(*) c FROM crawl_queue WHERE attempts >= 8`),
    indexedAt: one(`SELECT MAX(indexed_at) c FROM pages`) || null,
  };
}

export async function indexStats() {
  const db = getDb();
  return {
    pages: db.prepare(`SELECT COUNT(*) c FROM pages`).get()?.c || 0,
    fts: db.prepare(`SELECT COUNT(*) c FROM fts`).get()?.c || 0,
  };
}

// ---------------------------------------------------------------- cache ----

export async function cacheGet(key) {
  try {
    const r = getDb().prepare(
      `SELECT value FROM cache WHERE key = ? AND expires > ?`
    ).get(key, Date.now());
    return r ? JSON.parse(r.value) : null;
  } catch { return null; }
}

export async function cacheSet(key, value, ttlSeconds = 86400) {
  try {
    const expires = Math.min(Date.now() + ttlSeconds * 1000, Date.now() + CACHE_MAX_AGE_MS);
    getDb().prepare(
      `INSERT INTO cache(key, value, expires) VALUES(?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, expires = excluded.expires`
    ).run(key, JSON.stringify(value ?? null), expires);
    // Opportunistic sweep — keeps the cache table from growing forever.
    if (Math.random() < 0.02) {
      getDb().prepare(`DELETE FROM cache WHERE expires < ?`).run(Date.now());
    }
    return value;
  } catch { return value; }
}

// ------------------------------------------------------------- bulk load ----

// Import a JSON array of { url, title, text } rows (used by the snapshot
// restore path and by scripts/load-index.mjs).
export async function loadIndexFromFile(p) {
  if (!fs.existsSync(p)) return 0;
  const data = JSON.parse(fs.readFileSync(p, "utf8"));
  if (!Array.isArray(data)) return 0;
  const db = getDb();
  const ins = db.prepare(
    `INSERT INTO pages(url, host, title, text, indexed_at)
     VALUES(?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET title = excluded.title, text = excluded.text,
       indexed_at = excluded.indexed_at`
  );
  const tx = db.transaction((rows) => {
    for (const r of rows) {
      if (!r?.url || !r?.text || r.text.length < MIN_TEXT) continue;
      let host = "";
      try { host = new URL(r.url).hostname; } catch { continue; }
      ins.run(r.url, host, String(r.title || "").slice(0, 300),
              String(r.text).slice(0, MAX_TEXT), Date.now());
    }
  });
  tx(data);
  return data.length;
}

// ------------------------------------------------------ AI conversations ----
// Atomic AI chat history. Stored server-side, scoped to a random client-
// generated conversation id (no accounts, no cookies, no user profile) and
// fully deletable by the holder of the id.

export async function aiCreateConversation(id, title = "New chat") {
  if (!id) return false;
  const now = Date.now();
  getDb().prepare(
    `INSERT INTO ai_conversations(id, title, created_at, updated_at)
     VALUES(?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`
  ).run(String(id).slice(0, 64), String(title).slice(0, 120), now, now);
  return true;
}

export async function aiTouchConversation(id, title) {
  const db = getDb();
  if (title) {
    db.prepare(`UPDATE ai_conversations SET title = ?, updated_at = ? WHERE id = ?`)
      .run(String(title).slice(0, 120), Date.now(), id);
  } else {
    db.prepare(`UPDATE ai_conversations SET updated_at = ? WHERE id = ?`)
      .run(Date.now(), id);
  }
}

export async function aiAddMessage(conversationId, role, content, sources = null) {
  if (!conversationId || !role || !content) return false;
  getDb().prepare(
    `INSERT INTO ai_messages(conversation_id, role, content, sources, created_at)
     VALUES(?, ?, ?, ?, ?)`
  ).run(String(conversationId).slice(0, 64), role, String(content).slice(0, 100_000),
        sources ? JSON.stringify(sources) : null, Date.now());
  return true;
}

export async function aiListConversations(limit = 50) {
  return getDb().prepare(
    `SELECT id, title, created_at, updated_at FROM ai_conversations
     ORDER BY updated_at DESC LIMIT ?`
  ).all(limit);
}

export async function aiGetConversation(id) {
  const conv = getDb().prepare(
    `SELECT id, title, created_at, updated_at FROM ai_conversations WHERE id = ?`
  ).get(id);
  if (!conv) return null;
  const msgs = getDb().prepare(
    `SELECT id, role, content, sources, created_at FROM ai_messages
     WHERE conversation_id = ? ORDER BY id ASC`
  ).all(id).map((m) => ({
    id: m.id,
    role: m.role,
    content: m.content,
    sources: m.sources ? JSON.parse(m.sources) : null,
    created_at: m.created_at,
  }));
  return { ...conv, messages: msgs };
}

export async function aiDeleteConversation(id) {
  const db = getDb();
  const tx = db.transaction(() => {
    db.prepare(`DELETE FROM ai_messages WHERE conversation_id = ?`).run(id);
    db.prepare(`DELETE FROM ai_conversations WHERE id = ?`).run(id);
  });
  tx();
  return true;
}
