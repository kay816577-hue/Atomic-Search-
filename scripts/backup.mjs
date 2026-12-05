#!/usr/bin/env node
// scripts/backup.mjs — create a PostgreSQL backup now.
//   node scripts/backup.mjs [--label name]
// Uses pg_dump when available (Docker image ships it), otherwise falls back
// to a JSON dump handled by src/backup.js. Output goes to BACKUP_DIR
// (default data/backups) with automatic retention.

import { createBackup } from "../src/backup.js";
import { waitUntilReady, closePg } from "../src/db/pg.js";

const labelIdx = process.argv.indexOf("--label");
const label = labelIdx !== -1 ? (process.argv[labelIdx + 1] || "manual") : "manual";

async function main() {
  const ok = await waitUntilReady({ timeoutMs: 15000 });
  if (!ok) {
    console.error("backup: PostgreSQL unreachable — aborting");
    process.exit(1);
  }
  const out = await createBackup({ label });
  if (!out.ok) {
    console.error("backup failed:", out.error);
    process.exit(1);
  }
  console.log(`backup OK: ${out.file} (${(out.bytes / 1024).toFixed(1)} KiB)`);
  await closePg();
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
