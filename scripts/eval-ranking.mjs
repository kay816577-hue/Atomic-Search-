#!/usr/bin/env node
// scripts/eval-ranking.mjs — search quality evaluation against the LIVE
// Atomic index. Hand-labeled relevance judgments (ideal orderings) are
// compared with the engine's actual ranking: NDCG@10, MRR, precision@10.
//
//   node scripts/eval-ranking.mjs
//
// Labels below are written for the MDN-heavy sandbox corpus; on a production
// index, swap the JUDGMENTS for your own labeled set.

import { getConfig } from "../src/config.js";
import { waitUntilReady, closePg } from "../src/db/pg.js";
import { localSearch, resetL1 } from "../src/search/engine.js";
import { evaluateRanking } from "../src/search/rerank.js";

// query → ideal URL ordering (best first), labeled by hand.
const JUDGMENTS = {
  "javascript guide": ["https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide"],
  "javascript modules": ["https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Modules"],
  "web apis": ["https://developer.mozilla.org/en-US/docs/Web/API"],
  "css reference": ["https://developer.mozilla.org/en-US/docs/Web/CSS/Reference"],
};

async function main() {
  if (!(await waitUntilReady({ timeoutMs: 10000 }))) throw new Error("PG unreachable");
  const results = [];
  for (const [query, ideal] of Object.entries(JUDGMENTS)) {
    resetL1();
    const out = await localSearch(query, { perPage: 10, page: 1 });
    const ranked = out.results.map((r) => r.url);
    const m = evaluateRanking(ideal, ranked, 10);
    results.push({ query, ideal, ranked: ranked.slice(0, 5), ...m });
  }

  console.log("\nSearch quality evaluation (live index)\n");
  for (const r of results) {
    console.log(`query: "${r.query}"`);
    console.log(`  NDCG@10=${r.ndcg}  MRR=${r.mrr}  P@10=${r.precisionAtK}`);
    console.log(`  top result: ${r.ranked[0] || "(none)"}`);
  }
  const avg = (f) => (results.reduce((a, b) => a + b[f], 0) / results.length).toFixed(3);
  console.log(`\nAVERAGE: NDCG@10=${avg("ndcg")} MRR=${avg("mrr")} P@10=${avg("precisionAtK")} over ${results.length} queries`);
  await closePg();
}

main().catch((err) => { console.error(err?.stack || err); process.exit(1); });
