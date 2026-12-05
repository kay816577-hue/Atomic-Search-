// tests/unit/ssrf.test.mjs — SSRF protection: URL filter + DNS + redirect logic.
import test from "node:test";
import assert from "node:assert/strict";
import { isSafeUrl } from "../../src/safeurl.js";
import { assertResolvablePublic, private4, private6 } from "../../src/crawler/ssrf.js";

test("blocks private IPv4 literals", () => {
  for (const ip of ["10.0.0.1", "192.168.1.1", "127.0.0.1", "169.254.1.1", "172.16.0.1", "0.0.0.0"]) {
    assert.equal(isSafeUrl(`http://${ip}/`), false, ip);
  }
});

test("blocks IPv6 loopback and unique-local literals", () => {
  assert.equal(isSafeUrl("http://[::1]/"), false);
  assert.equal(isSafeUrl("http://[fc00::1]/"), false);
  assert.equal(isSafeUrl("http://[fe80::1]/"), false);
});

test("blocks localhost and internal names", () => {
  assert.equal(isSafeUrl("http://localhost/"), false);
  assert.equal(isSafeUrl("http://localhost.localdomain/"), false);
  assert.equal(isSafeUrl("http://api.internal/"), false);
  assert.equal(isSafeUrl("http://service.local/"), false);
  assert.equal(isSafeUrl("http://metadata.google.internal/"), false);
});

test("blocks cloud metadata endpoints", () => {
  assert.equal(isSafeUrl("http://169.254.169.254/latest/meta-data/"), false);
});

test("blocks non-http schemes", () => {
  assert.equal(isSafeUrl("file:///etc/passwd"), false);
  assert.equal(isSafeUrl("ftp://example.com/"), false);
  assert.equal(isSafeUrl("gopher://example.com/"), false);
});

test("blocks odd ports", () => {
  assert.equal(isSafeUrl("http://example.com:22/"), false);
  assert.equal(isSafeUrl("http://example.com:6379/"), false);
});

test("allows normal public URLs", () => {
  assert.equal(isSafeUrl("https://example.com/"), true);
  assert.equal(isSafeUrl("https://developer.mozilla.org/en-US/"), true);
});

test("private4 catches ranges", () => {
  assert.equal(private4("172.16.0.1"), true);
  assert.equal(private4("172.32.0.1"), false);
  assert.equal(private4("8.8.8.8"), false);
});

test("private6 catches mapped v4", () => {
  assert.equal(private6("::ffff:127.0.0.1"), true);
  assert.equal(private6("::ffff:8.8.8.8"), false);
});

test("assertResolvablePublic rejects loopback hostnames", async () => {
  await assert.rejects(() => assertResolvablePublic("http://127.0.0.1:3000/"), /private-ip/);
  await assert.rejects(() => assertResolvablePublic("http://localhost:3000/"), /private-ip|dns/);
});

test("assertResolvablePublic accepts public DNS", async () => {
  await assert.doesNotReject(() => assertResolvablePublic("https://example.com/"));
});
