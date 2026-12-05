// tests/unit/sitemap.test.mjs — sitemap + feed parsing.
import test from "node:test";
import assert from "node:assert/strict";
import { parseSitemap, parseFeed } from "../../src/crawler/discover.js";

test("parses urlset sitemap with lastmod", () => {
  const xml = `<?xml version="1.0"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>https://example.com/a</loc><lastmod>2024-05-01</lastmod></url>
  <url><loc>https://example.com/b</loc></url>
</urlset>`;
  const out = parseSitemap(xml);
  assert.equal(out.isIndex, false);
  assert.equal(out.urls.length, 2);
  assert.equal(out.urls[0].loc, "https://example.com/a");
  assert.ok(out.urls[0].lastmod);
});

test("parses sitemap index", () => {
  const xml = `<?xml version="1.0"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>https://example.com/sitemap-1.xml</loc></sitemap>
  <sitemap><loc>https://example.com/sitemap-2.xml</loc></sitemap>
</sitemapindex>`;
  const out = parseSitemap(xml);
  assert.equal(out.isIndex, true);
  assert.equal(out.sitemaps.length, 2);
});

test("parses RSS 2.0 feed", () => {
  const xml = `<?xml version="1.0"?>
<rss version="2.0"><channel><title>Test</title>
<item><title>Post A</title><link>https://example.com/a</link><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate></item>
<item><title>Post B</title><link>https://example.com/b</link></item>
</channel></rss>`;
  const { entries } = parseFeed(xml);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].link, "https://example.com/a");
  assert.ok(entries[0].published);
});

test("parses Atom feed", () => {
  const xml = `<?xml version="1.0"?>
<feed xmlns="http://www.w3.org/2005/Atom">
<entry><title>Entry</title><link href="https://example.com/e"/><updated>2024-05-05T00:00:00Z</updated></entry>
</feed>`;
  const { entries } = parseFeed(xml);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].link, "https://example.com/e");
});

test("tolerates malformed xml", () => {
  assert.doesNotThrow(() => parseSitemap("<<<not xml"));
  assert.doesNotThrow(() => parseFeed("</broken>"));
});
