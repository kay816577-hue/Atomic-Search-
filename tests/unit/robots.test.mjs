// tests/unit/robots.test.mjs — robots.txt parsing + matching (RFC 9309).
import test from "node:test";
import assert from "node:assert/strict";
import { parseRobots, isPathAllowed } from "../../src/crawler/robots.js";

const ROBOTS = `
User-agent: *
Disallow: /admin
Disallow: /private/
Disallow: /search?
Crawl-delay: 2

User-agent: AtomicSearch
Disallow:
Allow: /docs

Sitemap: https://example.com/sitemap.xml
`;

test("parses user-agent groups", () => {
  const p = parseRobots(ROBOTS);
  assert.equal(p.groups.length, 2);
  assert.equal(p.crawlDelaySeconds, 2);
  assert.deepEqual(p.sitemaps, ["https://example.com/sitemap.xml"]);
});

test("generic agent blocked on /admin", () => {
  const p = parseRobots(ROBOTS);
  assert.equal(isPathAllowed(p, "someotherbot", "https://example.com/admin/settings"), false);
  assert.equal(isPathAllowed(p, "someotherbot", "https://example.com/public"), true);
});

test("AtomicSearch explicitly allowed everywhere (empty Disallow)", () => {
  const p = parseRobots(ROBOTS);
  assert.equal(isPathAllowed(p, "atomicsearch", "https://example.com/admin/panel"), true);
});

test("disallow-all on /", () => {
  const p = parseRobots("User-agent: *\nDisallow: /");
  assert.equal(isPathAllowed(p, "atomicsearch", "https://example.com/anything"), false);
});

test("wildcard rules", () => {
  const p = parseRobots("User-agent: *\nDisallow: /*.pdf$");
  assert.equal(isPathAllowed(p, "bot", "https://example.com/doc.pdf"), false);
  assert.equal(isPathAllowed(p, "bot", "https://example.com/doc.pdfx"), true);
});

test("allow beats disallow on equal length", () => {
  const p = parseRobots("User-agent: *\nDisallow: /folder\nAllow: /folder");
  assert.equal(isPathAllowed(p, "bot", "https://example.com/folder/page"), true);
});

test("malformed lines are tolerated", () => {
  const p = parseRobots("garbage line\nUser-agent: *\n:::\nDisallow: /x");
  assert.equal(isPathAllowed(p, "bot", "https://example.com/x/y"), false);
});
