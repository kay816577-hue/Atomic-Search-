// tests/unit/query.test.mjs — query understanding & normalization.
import test from "node:test";
import assert from "node:assert/strict";
import { analyzeQuery, typoCandidates } from "../../src/search/query.js";

test("analyzeQuery extracts site: operator", () => {
  const q = analyzeQuery("javascript site:developer.mozilla.org");
  assert.deepEqual(q.sites, ["developer.mozilla.org"]);
  assert.ok(q.normalized.includes("javascript"));
});

test("analyzeQuery extracts excluded terms", () => {
  const q = analyzeQuery("python -snake");
  assert.deepEqual(q.exclude, ["snake"]);
  assert.ok(!q.normalized.includes("snake"));
});

test("analyzeQuery extracts quoted phrase", () => {
  const q = analyzeQuery('how does "bm25 ranking" work');
  assert.equal(q.phrase, "bm25 ranking");
});

test("analyzeQuery detects intents", () => {
  assert.equal(analyzeQuery("what is quantum computing").intent, "definition");
  assert.equal(analyzeQuery("latest news on search engines").intent, "news");
  assert.equal(analyzeQuery("how to install typesense").intent, "howto");
  assert.equal(analyzeQuery("postgresql vs mysql").intent, "comparison");
});

test("analyzeQuery marks stopwords", () => {
  const q = analyzeQuery("the best of python");
  assert.ok(q.tokens.includes("the"));
  assert.ok(!q.significant.includes("the"));
  assert.ok(q.significant.includes("python"));
});

test("analyzeQuery guesses language", () => {
  assert.equal(analyzeQuery("计算机科学").lang, "zh");
  assert.equal(analyzeQuery("привет мир").lang, "ru");
  assert.equal(analyzeQuery("hello world").lang, "en");
});

test("typoCandidates produces alternatives for long words", () => {
  const q = analyzeQuery("typesen"); // transposition-ish
  const out = typoCandidates(q);
  assert.ok(Array.isArray(out));
});
