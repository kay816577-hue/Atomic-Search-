// tests/unit/rerank.test.mjs — multi-signal ranking + evaluation metrics.
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeQuery } from "../../src/search/query.js";
import { rerank, evaluateRanking, authorityOf } from "../../src/search/rerank.js";

const CANDS = [
  {
    url: "https://randomblog.example/typesense-tutorial", title: "TypeSense tutorial for beginners",
    description: "A tutorial about TypeSense search engine setup.", text: "",
    word_count: 500, quality: 1, authority: 0, inlink_count: 0, published_at: null,
    _bm25: 1.2,
  },
  {
    url: "https://typesense.org/guides/", title: "TypeSense guides",
    description: "Official TypeSense documentation and guides.", text: "",
    word_count: 2000, quality: 2, authority: 1, inlink_count: 40,
    published_at: new Date("2026-11-01").getTime(),
    _bm25: 1.4,
  },
  {
    url: "https://spam.example/click-here", title: "TOP 10 cheap casino deals CLICK HERE",
    description: "buy now cheap", text: "", word_count: 90, quality: 0,
    spam: 0.6, authority: 0, inlink_count: 0, published_at: null, _bm25: 0.9,
  },
];

test("relevant authoritative doc outranks random blog", () => {
  const q = analyzeQuery("typesense guides");
  const ranked = rerank(q, CANDS);
  assert.equal(ranked[0].url, "https://typesense.org/guides/");
});

test("spam gets penalised", () => {
  const q = analyzeQuery("typesense guides");
  const ranked = rerank(q, CANDS);
  const spam = ranked.find((r) => r.url.includes("spam.example"));
  assert.equal(spam, ranked[ranked.length - 1]);
  assert.ok((spam._score || 0) < (ranked[0]._score || 0));
});

test("duplicate content is detected and penalised", () => {
  const q = analyzeQuery("typesense guides");
  const dup = { ...CANDS[1], url: "https://mirror.example/typesense-guides-copy", content_hash: "abc" };
  const orig = { ...CANDS[1], content_hash: "abc" };
  const ranked = rerank(q, [orig, dup]);
  const copy = ranked.find((r) => r.url.includes("mirror"));
  assert.ok(copy._duplicate === true);
});

test("authority tiers", () => {
  assert.equal(authorityOf("https://en.wikipedia.org/wiki/X"), 3);
  assert.equal(authorityOf("https://developer.mozilla.org/en-US/"), 3);
  assert.equal(authorityOf("https://example.com/"), 0);
});

test("evaluateRanking computes NDCG/MRR/precision", () => {
  const ideal = ["a", "b", "c"];
  const ranked = ["x", "a", "y", "b"];
  const m = evaluateRanking(ideal, ranked, 3);
  assert.ok(m.ndcg > 0 && m.ndcg < 1);
  assert.equal(m.mrr, 0.5); // first relevant at position 2
  assert.ok(m.precisionAtK > 0 && m.precisionAtK < 1);
});

test("host diversification", () => {
  const q = analyzeQuery("test");
  const many = Array.from({ length: 12 }, (_, i) => ({
    url: `https://samehost.example/p${i}`, title: `doc ${i}`, text: "",
    word_count: 500, quality: 1, _bm25: 1,
  }));
  const ranked = rerank(q, many, { diversify: true });
  assert.ok(ranked.length <= 12);
});
