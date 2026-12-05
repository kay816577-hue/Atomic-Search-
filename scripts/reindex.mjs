#!/usr/bin/env node
// scripts/reindex.mjs — full Typesense rebuild from PostgreSQL.
//   node scripts/reindex.mjs [--batch 500] [--limit N]
// The outbox keeps PG the source of truth; this tool pushes every page into
// a freshly-created collection. Safe to run while the app is down or up
// (writes route through the outbox; the rebuild reads a stable snapshot).

import { waitUntilReady, closePg } from "../src/db/pg.js";
import { waitUntilReady as tsWait, ensureCollection } from "../src/index/typesense.js";
import { rebuildIndex } from "../src/index/connector.js";

function arg(name, dflt) {
  const i = process.argv.indexOf(`--${name}`);
  return i !== -1 ? Number(process.argv[i + 1]) || dflt : dflt;
}

async function main() {
  if (!(await waitUntilReady({ timeoutMs: 20000 }))) {
    console.error("reindex: PostgreSQL unreachable"); process.exit(1);
  }
  if (!(await tsWait({ timeoutMs: 20000 }))) {
    console.error("reindex: Typesense unreachable"); process.exit(1);
  }
  await ensureCollection();
  const t0 = Date.now();
  const out = await rebuildIndex({
    batchSize: arg("batch", 500),
    limit: arg("limit", Infinity),
    onProgress: ({ pushed, cursor }) => {
      process.stdout.write(`\rreindexed: ${pushed} (scanned ${cursor})`);
    },
  });
  console.log(`\nreindex complete: ${out.pushed} documents in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
  await closePg();
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
