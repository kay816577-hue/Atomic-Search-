#!/usr/bin/env node
// scripts/restore.mjs — restore a PostgreSQL backup created by backup.mjs.
//   node scripts/restore.mjs data/backups/atomic-manual-<stamp>.dump
//
// pg_dump -Fc archives restore via pg_restore; .json dumps (the no-pg_dump
// fallback) are re-inserted row-by-row through the same repositories.
// Post-restore, run `npm run reindex` to rebuild Typesense from PostgreSQL.

import fs from "node:fs";
import { spawn } from "node:child_process";
import { getConfig } from "../src/config.js";
import { q, closePg, waitUntilReady } from "../src/db/pg.js";
import { runMigrations } from "../src/db/migrate.js";

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: "inherit" });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`))));
  });
}

async function restoreJson(file) {
  const dump = JSON.parse(fs.readFileSync(file, "utf8"));
  // BUGFIX (Round 2): a fresh database has no schema — run migrations first,
  // and count real successes instead of swallowing insert errors.
  await runMigrations();
  let domains = 0, urls = 0, pages = 0, failed = 0;
  for (const d of dump.domains || []) {
    const ok = await q(
      `INSERT INTO domains (host, robots_txt, disallow_all, crawl_delay_ms, is_seed, authority)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (host) DO NOTHING`,
      [d.host, d.robots_txt || null, !!d.disallow_all, d.crawl_delay_ms || 0, !!d.is_seed, d.authority || 0]
    ).then((r) => r.rowCount > 0).catch(() => false);
    if (ok) domains += 1; else failed += 1;
  }
  for (const u of dump.urls || []) {
    const ok = await q(
      `INSERT INTO urls (url, host, status, priority, depth, discovered_via, submitted, attempts)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (url) DO NOTHING`,
      [u.url, u.host, u.status, u.priority || 0, u.depth || 0, u.discovered_via || "link", !!u.submitted, u.attempts || 0]
    ).then((r) => r.rowCount > 0).catch(() => false);
    if (ok) urls += 1; else failed += 1;
  }
  for (const p of dump.pages || []) {
    const ok = await q(
      `INSERT INTO pages (url, doc_id, title, description, text_content, headings, lang, published_at,
         last_modified, content_type, http_status, word_count, content_hash, links_out, authority,
         spam_score, quality_score, index_state)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,'pending')
       ON CONFLICT (url) DO NOTHING`,
      [p.url, p.doc_id, p.title || "", p.description || "", p.text_content || "",
       p.headings || [], p.lang || null, p.published_at || null, p.last_modified || null,
       p.content_type || null, p.http_status || null, p.word_count || 0, p.content_hash || null,
       p.links_out || [], p.authority || 0, p.spam_score || 0, p.quality_score || 0]
    ).then((r) => r.rowCount > 0).catch(() => false);
    if (ok) pages += 1; else failed += 1;
  }
  // Outbox rows so the connector re-syncs everything into Typesense.
  await q(`INSERT INTO index_outbox (doc_id, url, op)
           SELECT doc_id, url, 'upsert' FROM pages WHERE index_state = 'pending'
           AND NOT EXISTS (SELECT 1 FROM index_outbox o WHERE o.doc_id = pages.doc_id)
           ON CONFLICT DO NOTHING`).catch(() => {});
  console.log(`restored from JSON: ${pages} pages, ${urls} urls, ${domains} domains (${failed} conflicts/skipped)`);
  if (pages === 0 && (dump.pages || []).length > 0) {
    throw new Error("restore wrote zero pages — refusing to claim success");
  }
}

async function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) {
    console.error("usage: node scripts/restore.mjs <backup file>");
    process.exit(1);
  }
  const ok = await waitUntilReady({ timeoutMs: 15000 });
  if (!ok) { console.error("restore: PostgreSQL unreachable"); process.exit(1); }
  const cfg = getConfig().pg;

  if (file.endsWith(".json")) {
    await restoreJson(file);
  } else {
    // pg_dump custom-format archive.
    await run("pg_restore", [
      "--no-owner", "--no-privileges", "--clean", "--if-exists",
      "-h", cfg.host, "-p", String(cfg.port), "-U", cfg.user, "-d", cfg.database,
      file,
    ]).catch((err) => {
      console.error("pg_restore failed (is postgresql-client installed?):", err?.message);
      process.exit(1);
    });
  }
  console.log("restore complete — now run `npm run reindex` to rebuild the Typesense collection.");
  await closePg();
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
