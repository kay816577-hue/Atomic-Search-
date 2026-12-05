// scripts-lib/migrate-legacy.js — one-time v1 SQLite → PostgreSQL migration.
//
// Preserves existing indexed data: if a legacy SQLite file exists (v1 wrote
// data/atomic.db or data.db per its inconsistent path config) and PostgreSQL
// has no pages yet, every row is moved into the new urls/pages/outbox tables
// so the connector pushes them into Typesense.
//
// Uses Node's built-in node:sqlite (Node ≥ 22.5) — no native rebuild needed.

import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { getConfig } from "../src/config.js";
import { q } from "../src/db/pg.js";
import * as repo from "../src/db/repo.js";

const require = createRequire(import.meta.url);

function openSqlite(p) {
  // node:sqlite requires the --experimental-sqlite flag on some 22.x, is
  // stable on 24; a missing module returns a falsy binding we handle here.
  try {
    const { DatabaseSync } = require("node:sqlite");
    return new DatabaseSync(p, { readOnly: true });
  } catch (err) {
    throw new Error(`node:sqlite unavailable (${err?.message || err}) — migrate with a Node build that includes it, or run scripts/migrate-sqlite.mjs --json`);
  }
}

function findLegacyDb() {
  const cfg = getConfig().legacySqlite;
  const candidates = [];
  if (cfg.dbPath) candidates.push(cfg.dbPath);
  for (const dir of [cfg.dataDir, "data", "."]) {
    candidates.push(path.resolve(dir, "atomic.db"));
    candidates.push(path.resolve(dir, "data.db"));
  }
  return candidates.find((p) => fs.existsSync(p)) || null;
}

export async function migrateLegacySqliteIfPresent() {
  const dbPath = findLegacyDb();
  if (!dbPath) return null;

  const existing = await q(`SELECT count(*)::int AS n FROM pages`);
  if (existing.rows[0].n > 0) {
    return null; // already migrated / not empty — never overwrite
  }

  const db = openSqlite(dbPath);
  try {
    const rows = db.prepare("SELECT url, title, text FROM pages").all();
    if (!rows.length) return { found: 0, migrated: 0, dbPath };
    let migrated = 0;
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
      } catch { /* skip malformed legacy rows */ }
    }
    // Rename the source file so the next boot doesn't re-run.
    try { fs.renameSync(dbPath, `${dbPath}.migrated`); } catch { /* ignore */ }
    return { found: rows.length, migrated, dbPath };
  } finally {
    db.close?.();
  }
}
