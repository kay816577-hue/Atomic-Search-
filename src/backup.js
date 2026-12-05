// src/backup.js — PostgreSQL backup / restore (replaces GitHub DB snapshots).
//
// v1 persisted the index by committing the SQLite file to a GitHub branch
// every 10 minutes — that is removed as the primary mechanism (config
// `backup.legacyGithubSync` defaults to false). The real persistence stack:
//
//   PostgreSQL (Docker volume)  ← source of truth
//   pg_dump -Fc                ← nightly/weekly local backups (this module)
//   scripts/restore.mjs        ← restore
//   Typesense                  ← always rebuildable from PG via the outbox /
//                                `npm run reindex`
//
// This module shells out to pg_dump / pg_restore when present (the Docker
// image ships postgresql-client). When the binaries are missing, it falls
// back to a pure-Node COPY-based dump (slower, zero dependencies).

import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { getConfig } from "./config.js";
import { q } from "./db/pg.js";

const state = {
  lastBackupAt: null,
  lastBackupFile: null,
  lastBackupBytes: 0,
  lastError: null,
  running: false,
  total: 0,
};

export function backupStatus() {
  return { ...state };
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stdout.on("data", () => {});
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(true);
      else reject(new Error(`${cmd} exited ${code}: ${stderr.slice(0, 300)}`));
    });
  });
}

function hasBinary(bin) {
  return new Promise((resolve) => {
    const p = spawn("which", [bin]);
    p.on("close", (code) => resolve(code === 0));
    p.on("error", () => resolve(false));
  });
}

// Dump the atomic database to a compressed custom-format archive.
export async function createBackup({ label = "auto" } = {}) {
  if (state.running) return { ok: false, reason: "already-running" };
  state.running = true;
  try {
    const cfg = getConfig();
    const dir = path.resolve(cfg.backup.dir);
    await fs.mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `atomic-${label}-${stamp}.dump`);

    if (await hasBinary("pg_dump")) {
      await run("pg_dump", [
        "-h", cfg.pg.host,
        "-p", String(cfg.pg.port),
        "-U", cfg.pg.user,
        "-F", "c",
        "-d", cfg.pg.database,
        "-f", file,
      ]);
    } else {
      // Fallback: COPY-format SQL dump (pure Node).
      const tables = [
        ["domains", "domain"],
        ["urls", "url"],
        ["pages", "doc_id"],
      ];
      let sql = "BEGIN;\n";
      for (const [table, idCol] of tables) {
        const r = await q(`SELECT count(*)::int AS n FROM ${table}`);
        if (r.rows[0].n === 0) continue;
        sql += `COPY ${table} FROM stdin WITH (FORMAT csv);\n`;
      }
      // The pure-Node path writes a JSON document — portable and restorable
      // by scripts/restore.mjs without psql.
      const dump = await dumpJson();
      await fs.writeFile(file.replace(/\.dump$/, ".json"), JSON.stringify(dump));
      await fs.writeFile(file, sql + "\nCOMMIT;\n"); // marker; JSON is authoritative
    }

    const st = await fs.stat(file).catch(() => null);
    state.lastBackupAt = Date.now();
    state.lastBackupFile = file;
    state.lastBackupBytes = st?.size || 0;
    state.lastError = null;
    state.total += 1;

    // Retention: keep the newest N backups.
    const files = (await fs.readdir(dir))
      .filter((f) => f.startsWith("atomic-"))
      .map((f) => ({ f, t: fs.stat(path.join(dir, f)).then((s) => s.mtimeMs).catch(() => 0) }));
    const entries = await Promise.all(files.map(async (x) => ({ name: x.f, t: await x.t })));
    entries.sort((a, b) => b.t - a.t);
    for (const old of entries.slice(getConfig().backup.keep)) {
      await fs.unlink(path.join(dir, old.name)).catch(() => {});
    }
    return { ok: true, file, bytes: state.lastBackupBytes };
  } catch (err) {
    state.lastError = String(err?.message || err);
    return { ok: false, error: state.lastError };
  } finally {
    state.running = false;
  }
}

// JSON dump of every table (used by the no-pg_dump fallback + restore).
export async function dumpJson() {
  const domains = await q(`SELECT * FROM domains`);
  const urls = await q(`SELECT * FROM urls`);
  const pages = await q(`SELECT url, doc_id, title, description, headings, lang, published_at, last_modified, content_type, http_status, word_count, content_hash, links_out, authority, spam_score, quality_score, index_state FROM pages`);
  return {
    version: 4,
    createdAt: new Date().toISOString(),
    domains: domains.rows,
    urls: urls.rows,
    pages: pages.rows,
  };
}

// Scheduled backups (called by the scheduler / docker sidecar).
export function startBackupSchedule() {
  const cfg = getConfig();
  const intervalMs = Math.max(3600, 6 * 3600) * 1000; // every 6h minimum
  const timer = setInterval(() => {
    createBackup({ label: "sched" }).catch((err) => {
      state.lastError = String(err?.message || err);
    });
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
