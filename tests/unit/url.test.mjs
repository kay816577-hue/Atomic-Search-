// tests/unit/url.test.mjs — URL normalization (privacy + dedup correctness).
import test from "node:test";
import assert from "node:assert/strict";
import { normaliseUrl } from "../../src/util.js";

test("strips tracking params", () => {
  assert.equal(
    normaliseUrl("https://example.com/page?utm_source=x&id=7"),
    "https://example.com/page?id=7"
  );
});

test("strips hash", () => {
  assert.equal(normaliseUrl("https://example.com/a#section"), "https://example.com/a");
});

test("canonicalises host prefixes", () => {
  assert.equal(
    normaliseUrl("https://www.example.com/a"),
    normaliseUrl("https://example.com/a")
  );
});

test("unwraps Google AMP wrappers", () => {
  const out = normaliseUrl("https://www.google.com/amp/s/example.com/article");
  assert.ok(out.startsWith("https://example.com/article"), out);
});

test("invalid URLs are returned unchanged (lenient v1 behaviour callers rely on)", () => {
  // normaliseUrl never throws — unparsable input passes through untouched.
  // Safety checks happen in isSafeUrl/extract before anything is fetched.
  assert.equal(normaliseUrl("not a url"), "not a url");
});
