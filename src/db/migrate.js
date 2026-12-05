// src/db/migrate.js — repeatable, safe database migrations.
//
// A migration is a numbered SQL block recorded in schema_migrations. Each one
// runs inside a transaction; if it fails the transaction rolls back and the
// version is not recorded, so a partial migration can never happen. Re-running
// is a no-op because applied versions are skipped.

import { q, tx } from "./pg.js";
import { getConfig } from "../config.js";

// Migration 001 — the complete v4 schema. Big but single-purpose: every
// subsystem (frontier, pages, outbox, AI conversations, ops) lands together
// so the app never runs against a half-built schema.
const M001 = `
-- ---------------------------------------------------------------- domains
-- Per-host crawl policy + politeness state. One row per host, maintained
-- by the crawler. robots_txt caches the parsed-relevant raw file.
CREATE TABLE IF NOT EXISTS domains (
  host                TEXT PRIMARY KEY,
  robots_txt          TEXT,
  robots_fetched_at   TIMESTAMPTZ,
  crawl_delay_ms      INT NOT NULL DEFAULT 0,
  disallow_all        BOOLEAN NOT NULL DEFAULT FALSE,
  blocked             BOOLEAN NOT NULL DEFAULT FALSE,
  is_seed             BOOLEAN NOT NULL DEFAULT FALSE,
  authority           REAL NOT NULL DEFAULT 0,
  in_flight           INT NOT NULL DEFAULT 0,
  consecutive_errors  INT NOT NULL DEFAULT 0,
  ok_count            BIGINT NOT NULL DEFAULT 0,
  fail_count          BIGINT NOT NULL DEFAULT 0,
  last_fetch_at       TIMESTAMPTZ,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- urls
-- The URL frontier: canonical dedup table AND crawl scheduler.
CREATE TABLE IF NOT EXISTS urls (
  url             TEXT PRIMARY KEY,
  host            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','scheduled','crawling','indexed','failed','dead','gone','blocked')),
  priority        INT NOT NULL DEFAULT 0,
  depth           INT NOT NULL DEFAULT 0,
  discovered_via  TEXT NOT NULL DEFAULT 'link',
  submitted       BOOLEAN NOT NULL DEFAULT FALSE,
  next_crawl_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  scheduled_at    TIMESTAMPTZ,
  last_crawled_at TIMESTAMPTZ,
  last_http_status INT,
  last_error      TEXT,
  attempts        INT NOT NULL DEFAULT 0,
  canonical_url   TEXT,
  content_hash    TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS urls_claim_idx   ON urls (priority DESC, next_crawl_at)
  WHERE status IN ('pending','scheduled');
CREATE INDEX IF NOT EXISTS urls_status_idx  ON urls (status);
CREATE INDEX IF NOT EXISTS urls_host_idx    ON urls (host);
CREATE INDEX IF NOT EXISTS urls_content_idx ON urls (content_hash);
CREATE INDEX IF NOT EXISTS urls_refresh_idx ON urls (last_crawled_at)
  WHERE status = 'indexed';

-- ---------------------------------------------------------------- pages
-- Extracted document store (source of truth). Typesense holds a
-- search-optimised projection; recovery is always possible from here.
CREATE TABLE IF NOT EXISTS pages (
  url             TEXT PRIMARY KEY REFERENCES urls(url) ON DELETE CASCADE,
  doc_id          TEXT NOT NULL UNIQUE,
  title           TEXT NOT NULL DEFAULT '',
  description     TEXT NOT NULL DEFAULT '',
  text_content    TEXT NOT NULL DEFAULT '',
  headings        TEXT[] NOT NULL DEFAULT '{}',
  lang            TEXT,
  published_at    TIMESTAMPTZ,
  last_modified   TIMESTAMPTZ,
  content_type    TEXT,
  http_status     INT,
  word_count      INT NOT NULL DEFAULT 0,
  content_hash    TEXT,
  links_out       TEXT[] NOT NULL DEFAULT '{}',
  inlink_count    INT NOT NULL DEFAULT 0,
  authority       REAL NOT NULL DEFAULT 0,
  spam_score      REAL NOT NULL DEFAULT 0,
  quality_score   REAL NOT NULL DEFAULT 0,
  index_state     TEXT NOT NULL DEFAULT 'pending'
                  CHECK (index_state IN ('pending','indexed','failed','removed')),
  index_error     TEXT,
  indexed_at      TIMESTAMPTZ,
  fetched_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pages_state_idx   ON pages (index_state);
CREATE INDEX IF NOT EXISTS pages_host_idx    ON pages (url) WITH (fillfactor = 90);
CREATE INDEX IF NOT EXISTS pages_quality_idx ON pages (quality_score DESC);
CREATE INDEX IF NOT EXISTS pages_hash_idx    ON pages (content_hash);

-- ---------------------------------------------------------------- outbox
-- Transactional outbox: every page write records a pending index operation
-- in the SAME transaction, so a Typesense outage can never silently lose a
-- document. The connector flushes outbox rows in batches and retries with
-- backoff; only after Typesense confirms is the row marked done.
CREATE TABLE IF NOT EXISTS index_outbox (
  id              BIGSERIAL PRIMARY KEY,
  doc_id          TEXT NOT NULL,
  url             TEXT NOT NULL,
  op              TEXT NOT NULL CHECK (op IN ('upsert','delete')),
  payload         JSONB,
  state           TEXT NOT NULL DEFAULT 'pending'
                  CHECK (state IN ('pending','processing','done','dead')),
  attempts        INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outbox_pending_idx ON index_outbox (next_attempt_at)
  WHERE state IN ('pending','processing');
CREATE INDEX IF NOT EXISTS outbox_state_idx ON index_outbox (state);

-- ---------------------------------------------------------------- cache
-- Computed stats cache (crawl/index counters) — refreshed lazily.
CREATE TABLE IF NOT EXISTS meta_counters (
  key   TEXT PRIMARY KEY,
  value BIGINT NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------- submissions
-- Public URL submissions (rate limited at the API edge).
CREATE TABLE IF NOT EXISTS submissions (
  id          BIGSERIAL PRIMARY KEY,
  url         TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS submissions_time_idx ON submissions (created_at DESC);

-- ---------------------------------------------------------------- crawl ops
-- Counters for the crawl dashboard (per-day rollups).
CREATE TABLE IF NOT EXISTS crawl_events (
  day         DATE NOT NULL,
  host        TEXT NOT NULL,
  ok          BIGINT NOT NULL DEFAULT 0,
  fail        BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (day, host)
);

-- ---------------------------------------------------------------- Atomic AI
CREATE TABLE IF NOT EXISTS ai_conversations (
  id          TEXT PRIMARY KEY,
  title       TEXT NOT NULL DEFAULT 'New conversation',
  mode        TEXT NOT NULL DEFAULT 'chat' CHECK (mode IN ('chat','research')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_conv_updated_idx ON ai_conversations (updated_at DESC);

CREATE TABLE IF NOT EXISTS ai_messages (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id TEXT NOT NULL REFERENCES ai_conversations(id) ON DELETE CASCADE,
  role            TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  content         TEXT NOT NULL DEFAULT '',
  sources         JSONB,
  tokens_in       INT,
  tokens_out      INT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_msg_conv_idx ON ai_messages (conversation_id, id);

-- ---------------------------------------------------------------- migrations
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

const MIGRATIONS = [
  { version: "001_init", sql: M001 },
];

export async function currentVersion() {
  try {
    const r = await q(
      `SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1`
    );
    return r.rows[0]?.version || null;
  } catch {
    return null;
  }
}

export async function appliedVersions() {
  const r = await q(`SELECT version, applied_at FROM schema_migrations ORDER BY version`);
  return r.rows;
}

// Runs all pending migrations. Returns { applied: [..], skipped: [..] }.
export async function runMigrations() {
  // Bootstrap table first — fresh databases don't have it yet, and the
  // version check below queries it.
  await q(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`);
  const applied = [];
  const skipped = [];
  for (const m of MIGRATIONS) {
    const done = await tx(async (c) => {
      const rec = await c.query(
        `SELECT 1 FROM schema_migrations WHERE version = $1`, [m.version]
      );
      if (rec.rowCount) return false;
      await c.query(m.sql);
      await c.query(
        `INSERT INTO schema_migrations (version) VALUES ($1)`, [m.version]
      );
      return true;
    });
    if (done) applied.push(m.version); else skipped.push(m.version);
  }
  return { applied, skipped };
}

export { getConfig };
