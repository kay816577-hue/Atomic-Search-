// src/crawler/ssrf.js — SSRF-safe fetching for the crawler and proxy.
//
// Extends the existing isSafeUrl() URL filter with:
//   1. DNS resolution + validation of EVERY resolved address (DNS rebinding
//      protection — a hostname that resolves to a private IP is rejected).
//   2. Manual redirect handling: each hop is re-validated (URL scheme/host/IP),
//      so a public URL can't redirect us into the internal network.
//   3. Response size caps + content-type validation + hard timeouts.
//
// Node's global fetch cannot pin a resolved IP, so the accepted residual risk
// is a sub-second TOCTOU window between dns.lookup() and connect() — the same
// trade-off made by most SSRF guards that run behind real DNS. Redirect hops
// are fully validated, which is the more exploitable vector.

import dns from "node:dns/promises";
import { isSafeUrl } from "../safeurl.js";

const private4 = (ip) => {
  const p = ip.split(".").map((x) => parseInt(x, 10));
  if (p.length !== 4 || p.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const n = ((p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]) >>> 0;
  const inCidr = (base, bits) => {
    const b = ((base[0] << 24) | (base[1] << 16) | (base[2] << 8) | base[3]) >>> 0;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (n & mask) === (b & mask);
  };
  return (
    inCidr([0, 0, 0, 0], 8) || inCidr([10, 0, 0, 0], 8) || inCidr([100, 64, 0, 0], 10) ||
    inCidr([127, 0, 0, 0], 8) || inCidr([169, 254, 0, 0], 16) || inCidr([172, 16, 0, 0], 12) ||
    inCidr([192, 0, 0, 0], 24) || inCidr([192, 168, 0, 0], 16) || inCidr([198, 18, 0, 0], 15) ||
    inCidr([224, 0, 0, 0], 4) || inCidr([240, 0, 0, 0], 4)
  );
};

const private6 = (ip) => {
  const h = ip.toLowerCase().split("%")[0];
  if (h === "::" || h === "::1" || h === "::") return true;
  if (/^f[cd]/.test(h)) return true; // fc00::/7 unique local
  if (/^fe[89ab]/.test(h)) return true; // fe80::/10 link-local
  const mapped = h.match(/^::ffff:([0-9.]+)$/);
  if (mapped) return private4(mapped[1]);
  if (/^64:ff9b::/.test(h)) return false; // NAT64 → public v4 space
  return false;
};

// Resolve every address for a host and make sure none is private.
// ATOMIC_ALLOW_LOOPBACK=1 (test-only, default off) permits 127.0.0.1 so the
// integration suite can crawl a local fixture server.
export async function assertResolvablePublic(url) {
  let u;
  try { u = new URL(url); } catch { throw new Error("unparsable-url"); }
  const allowLoopback = process.env.ATOMIC_ALLOW_LOOPBACK === "1";
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  // Literal IPs already validated by isSafeUrl — but re-check here so the
  // crawler can call this on every hop uniformly.
  if (net.isLiteralV4(host)) {
    if (private4(host) && !(allowLoopback && host.startsWith("127."))) throw new Error("private-ip");
    return;
  }
  if (host.includes(":")) { if (private6(host)) throw new Error("private-ip6"); return; }
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    throw new Error(`dns-failed: ${err?.code || err?.message || "unknown"}`);
  }
  if (!addrs.length) throw new Error("no-dns-addresses");
  for (const a of addrs) {
    if (a.family === 4 && private4(a.address) && !(allowLoopback && a.address.startsWith("127."))) throw new Error(`private-ip:${a.address}`);
    if (a.family === 6 && private6(a.address)) throw new Error(`private-ip6:${a.address}`);
  }
}

const net = {
  isLiteralV4: (h) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h),
};

export const DEFAULT_UA =
  "Mozilla/5.0 (compatible; AtomicSearchBot/4.0; +https://github.com/kay816577-hue/Atomic-Search-)";

const MAX_REDIRECTS = 5;

/**
 * SSRF-hardened fetch. Options:
 *   timeoutMs      — total time budget across redirects (default 15000)
 *   maxBytes       — response body cap (default 2.5MB); larger bodies abort
 *   allowedTypes   — array of content-type prefixes to accept (default any)
 *   headers        — extra request headers
 *   method         — HTTP method (default GET)
 * Returns { status, headers, url (final), body, contentType, redirects, truncated }.
 * Throws Error with a stable code prefix for every rejection.
 */
export async function safeFetch(rawUrl, {
  timeoutMs = 15000,
  maxBytes = 2_500_000,
  allowedTypes = null,
  headers = {},
  method = "GET",
  body = undefined,
  userAgent = DEFAULT_UA,
  redirect = "validate", // validate | manual (caller handles)
} = {}) {
  let current = String(rawUrl);
  if (!isSafeUrl(current)) throw new Error("unsafe-url");
  await assertResolvablePublic(current);

  const deadline = Date.now() + timeoutMs;
  let hops = 0;

  for (;;) {
    if (Date.now() > deadline) throw new Error("timeout-budget-exceeded");
    const perAttempt = Math.max(1000, deadline - Date.now());
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), perAttempt);
    let res;
    try {
      res = await fetch(current, {
        method,
        body,
        redirect: "manual",
        headers: {
          "User-Agent": userAgent,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Accept-Encoding": "gzip, deflate",
          ...headers,
        },
        signal: ctrl.signal,
      });
    } catch (err) {
      clearTimeout(timer);
      const cause = err?.cause?.code || err?.message || "fetch-failed";
      if (err?.name === "AbortError") throw new Error("timeout");
      throw new Error(`fetch-failed: ${String(cause).slice(0, 120)}`);
    }
    clearTimeout(timer);

    // Redirect handling — validate every destination before following.
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      try { await res.body?.cancel(); } catch { /* ignore */ }
      if (!loc) throw new Error(`redirect-without-location:${res.status}`);
      let next;
      try { next = new URL(loc, current).toString(); } catch { throw new Error("bad-redirect-location"); }
      if (redirect === "manual") return { status: res.status, headers: res.headers, url: current, body: null, contentType: res.headers.get("content-type") || "", redirects: hops, truncated: false, location: next };
      if (!isSafeUrl(next)) throw new Error(`unsafe-redirect:${next.slice(0, 120)}`);
      await assertResolvablePublic(next);
      hops += 1;
      if (hops > MAX_REDIRECTS) throw new Error("too-many-redirects");
      current = next;
      continue;
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    if (allowedTypes && !allowedTypes.some((t) => contentType.startsWith(t))) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      throw new Error(`content-type-not-allowed:${contentType || "unknown"}`);
    }

    // Stream the body with a byte cap — never trust Content-Length.
    const capped = await readCapped(res, maxBytes, deadline);
    return {
      status: res.status,
      headers: res.headers,
      url: current,
      body: capped.buf,
      contentType,
      redirects: hops,
      truncated: capped.truncated,
    };
  }
}

async function readCapped(res, maxBytes, deadline) {
  const reader = res.body?.getReader();
  if (!reader) return { buf: Buffer.alloc(0), truncated: false };
  const chunks = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) { truncated = true; try { await reader.cancel(); } catch {} break; }
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - (size - value.byteLength)));
      truncated = true;
      try { await reader.cancel(); } catch { /* ignore */ }
      break;
    }
    chunks.push(value);
  }
  return { buf: Buffer.concat(chunks), truncated };
}

export { private4, private6 };
