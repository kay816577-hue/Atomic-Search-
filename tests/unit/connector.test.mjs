// tests/unit/connector.test.mjs — connector document validation (pure logic).
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDocument, sha256 } from "../../src/index/connector.js";

const BASE = {
  url: "https://example.com/page",
  title: "A real page title",
  description: "Description",
  text: "x".repeat(300),
};

test("normalizes a valid document", () => {
  const out = normalizeDocument(BASE);
  assert.equal(out.ok, true);
  assert.equal(out.doc.docId.length, 24);
  assert.equal(out.doc.host, "example.com");
  assert.ok(out.doc.contentHash);
  assert.ok(out.doc.wordCount >= 1);
});

test("rejects bad URLs", () => {
  assert.equal(normalizeDocument({ ...BASE, url: "javascript:alert(1)" }).ok, false);
  assert.equal(normalizeDocument({ ...BASE, url: "not a url" }).ok, false);
});

test("rejects thin content", () => {
  assert.equal(normalizeDocument({ ...BASE, text: "short" }).ok, false);
});

test("rejects pages without title and description", () => {
  assert.equal(normalizeDocument({ ...BASE, title: "", description: "" }).ok, false);
});

test("computes spam score for clickbait", () => {
  const a = normalizeDocument(BASE);
  const b = normalizeDocument({ ...BASE, title: "TOP 10 cheap casino CLICK HERE" });
  assert.ok(b.doc.spamScore > a.doc.spamScore);
});

test("sha256 is deterministic", () => {
  assert.equal(sha256("x"), sha256("x"));
  assert.notEqual(sha256("x"), sha256("y"));
});
