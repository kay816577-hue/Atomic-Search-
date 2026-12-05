// tests/unit/extract.test.mjs — main-content extraction & boilerplate removal.
import test from "node:test";
import assert from "node:assert/strict";
import { extractPage } from "../../src/crawler/extract.js";

const PAGE = `<!doctype html><html lang="en"><head><title>Test Page — Cooking Pasta</title>
<meta name="description" content="How to cook pasta perfectly every time.">
<link rel="canonical" href="https://example.com/cooking/pasta">
<meta property="article:published_time" content="2024-06-01T10:00:00Z">
<script>var junk = "navigation tracking analytics";</script>
<style>.nav{display:none}</style></head><body>
<nav><a href="/home">Home</a><a href="/about">About</a><a href="/products">Products</a></nav>
<header><h1>Site Header</h1><a href="/login">Login</a></header>
<aside>Related: ads and more ads</aside>
<footer>© 2024 Example Corp. All rights reserved. Privacy policy. Terms.</footer>
<main>
  <h1>Cooking Pasta</h1>
  <p>Pasta is a type of Italian food made from wheat flour and water. The perfect pasta is al dente, which means firm to the bite when cooked properly with enough salt in the water.</p>
  <p>Bring a large pot of salted water to a rolling boil before adding the pasta. Stir occasionally so it does not stick together during the first minutes of cooking time.</p>
  <p>Reserve a cup of the starchy cooking water before draining; it helps the sauce cling to every piece of pasta on the plate tonight.</p>
  <h2>Timing</h2>
  <p>Fresh pasta cooks in two minutes, while dried pasta takes eight to twelve minutes depending on its shape and thickness.</p>
</main>
</body></html>`;

test("extracts title, description, canonical", () => {
  const { ok, doc } = extractPage(PAGE, "https://example.com/cooking/pasta");
  assert.equal(ok, true);
  assert.equal(doc.title, "Test Page — Cooking Pasta");
  assert.equal(doc.description, "How to cook pasta perfectly every time.");
  assert.equal(doc.canonicalUrl, "https://example.com/cooking/pasta");
});

test("removes navigation boilerplate from main text", () => {
  const { ok, doc } = extractPage(PAGE, "https://example.com/cooking/pasta");
  assert.equal(ok, true);
  assert.ok(doc.text.includes("al dente"));
  assert.ok(!doc.text.includes("Home About Products"));
  assert.ok(!doc.text.includes("Related: ads"));
  assert.ok(!doc.text.includes("All rights reserved"));
  assert.ok(!doc.text.includes("junk"));
});

test("extracts headings", () => {
  const { doc } = extractPage(PAGE, "https://example.com/cooking/pasta");
  assert.ok(doc.headings.includes("Cooking Pasta"));
  assert.ok(doc.headings.includes("Timing"));
});

test("extracts language and published date", () => {
  const { doc } = extractPage(PAGE, "https://example.com/cooking/pasta");
  assert.equal(doc.lang, "en");
  assert.ok(doc.publishedAt);
});

test("extracts links from nav, header AND main content (discovery uses the raw DOM)", () => {
  const { doc } = extractPage(PAGE, "https://example.com/cooking/pasta");
  // Link discovery runs on the raw document — nav/header links are prime
  // crawl targets. Boilerplate removal only applies to text extraction.
  assert.ok(doc.links.includes("https://example.com/home"));
  assert.ok(doc.links.includes("https://example.com/login"));
  assert.ok(doc.links.length >= 3);
});

test("rejects empty/thin bodies", () => {
  assert.equal(extractPage("", "https://example.com/x").ok, false);
  assert.equal(extractPage("<html><body><p>hi</p></body></html>", "https://example.com/x").ok, false);
});

test("never throws on hostile input", () => {
  for (const hostile of ["<html>", "<<<<", "\u0000\u0001", "<script>only script</script>"]) {
    const out = extractPage(hostile, "https://example.com/x");
    assert.ok(out && typeof out.ok === "boolean");
  }
});
