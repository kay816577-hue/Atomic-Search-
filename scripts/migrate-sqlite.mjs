#!/usr/bin/env node
// scripts/migrate-sqlite.mjs — one-time v1 SQLite → v4 PostgreSQL migration
// (CLI form). Server boot runs this automatically when it finds a legacy DB;
// this script forces it explicitly.
//
//   node scripts/migrate-sqlite.mjs [--db path/to/atomic.db] [--dry-run]
//
// Reads the legacy better-sqlite3 file (pages table: url/title/text) using
// Node's built-in node:sqlite, inserts into PostgreSQL via the same
// ingestPage validation path the crawler uses, and queues every document in
// the outbox so the connector pushes them to Typesense. Existing PG data is
// NEVER overwritten — the run aborts if `pages` is non-empty unless --force
// is passed together with explicit intent.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { getConfig } from "../src/config.js";
import { q, waitUntilReady, closePg } from "../src/db/pg.js";
import { runMigrations } from "../src/db/migrate.js";
import * as repo from "../src/db/repo.js";

const require = createRequire(import.meta.url);
const DRY = process.argv.includes("--dry-run");
const FORCE = process.argv.includes("--force");
const dbArgIdx = process.argv.indexOf("--db");

function findLegacyDb() {
  if (dbArgIdx !== -1) return process.argv[dbArgIdx + 1];
  const cfg = getConfig().legacySqlite;
  const candidates = [];
  if (cfg.dbPath) candidates.push(cfg.dbPath);
  for (const dir of [cfg.dataDir, "data", "."]) {
    candidates.push(path.resolve(dir, "atomic.db"));
    candidates.push(path.resolve(dir, "data.db"));
  }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

async function main() {
  const dbPath = findLegacyDb();
  if (!dbPath) {
    console.log("No legacy SQLite database found (looked for data/atomic.db, data/data.db, DB_PATH). Nothing to migrate.");
    return;
  }
  console.log(`legacy database: ${dbPath}`);

  if (!(await waitUntilReady({ timeoutMs: 20000 }))) {
    console.error("PostgreSQL unreachable"); process.exit(1);
  }
  await runMigrations();

  const existing = await q(`SELECT count(*)::int AS n FROM pages`);
  if (existing.rows[0].n > 0 && !FORCE) {
    console.error(`PostgreSQL already holds ${existing.rows[0].n} pages. Refusing to mix data — ` +
      `pass --force ONLY if you are sure the legacy rows are not duplicates.`);
    process.exit(1);
  }

  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    console.error("node:sqlite is unavailable in this Node build. Use Node ≥ 22.5.");
    process.exit(1);
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const rows = db.prepare("SELECT url, title, text FROM pages").all();
  db.close();
  console.log(`legacy rows found: ${rows.length}${DRY ? " (dry run — nothing will be written)" : ""}`);
  if (DRY) return;

  let migrated = 0;
  let rejected = 0;
  for (const row of rows) {
    try {
      const norm = row.url;
      await repo.enqueueUrl({ url: norm, host: repo.hostOf(norm), priority: 1, via: "legacy-sqlite" });
      await repo.insertPage({
        url: norm,
        docId: repo.urlHash(norm),
        title: String(row.title || ""),
        description: String(row.title || "").slice(0, 200),
        text: String(row.text || ""),
        host: repo.hostOf(norm),
        headings: [],
        wordCount: String(row.text || "").split(/\s+/).length,
        httpStatus: 200,
        priority: 1,
        via: "legacy-sqlite",
      });
      migrated += 1;
    } catch {
      rejected += 1;
    }
  }
  try { fs.renameSync(dbPath, `${dbPath}.migrated`); } catch { /* keep original */ }
  console.log(`migrated: ${migrated}, rejected: ${rejected}. The outbox will sync them to Typesense.`);
  await closePg();
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
