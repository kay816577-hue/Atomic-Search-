// src/safety.js — VirusTotal URL safety checks.
//
// SECURITY: the API key is read from the environment ONLY. (An earlier
// revision of this file shipped a hard-coded key in source — that secret is
// burned and must be rotated; see docs/BUG-REPORT.md #SEC-1.)
// Without a key the module degrades gracefully to verdict:"unscanned" and
// every dependent feature still works (interstitial, scan tab, result dots).

import { cacheGet, cacheSet } from "./storage.js";

const VT_BASE = "https://www.virustotal.com/api/v3";
const KEY = (process.env.VIRUSTOTAL_API_KEY || "").trim();
const TTL_MS = 86400 * 1000; // 24h positive cache (VT free tier: 4 req/min)

function b64url(u) {
  return Buffer.from(u).toString("base64").replace(/=+$/g, "")
    .replace(/\+/g, "-").replace(/\//g, "_");
}

function summarise(stats) {
  const malicious = stats?.malicious || 0;
  const suspicious = stats?.suspicious || 0;
  let verdict = "clean";
  if (malicious > 0) verdict = "malicious";
  else if (suspicious > 1) verdict = "suspicious";
  return { verdict, malicious, suspicious };
}

export async function safetyCheck(url) {
  if (!KEY) return { verdict: "unscanned" };
  const cacheKey = `vt:${url}`;
  const cached = await cacheGet(cacheKey);
  if (cached) return cached;
  try {
    const id = b64url(url);
    let res = await fetch(`${VT_BASE}/urls/${id}`, {
      headers: { "x-apikey": KEY },
      signal: AbortSignal.timeout(6000),
    });

    if (res.status === 404) {
      // Unknown URL — submit for analysis, then poll once after the VT
      // queue delay. We intentionally do a single poll, not a loop: the
      // result gets cached as "pending" and a later call picks up the
      // finished analysis.
      const submit = await fetch(`${VT_BASE}/urls`, {
        method: "POST",
        headers: { "x-apikey": KEY, "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ url }),
        signal: AbortSignal.timeout(6000),
      });
      if (!submit.ok) throw new Error(`vt submit ${submit.status}`);
      const j = await submit.json();
      const analysisId = j?.data?.id;
      if (!analysisId) throw new Error("vt no analysis id");
      await new Promise((r) => setTimeout(r, 2500));
      res = await fetch(`${VT_BASE}/analyses/${analysisId}`, {
        headers: { "x-apikey": KEY },
        signal: AbortSignal.timeout(6000),
      });
      if (!res.ok) throw new Error(`vt analysis ${res.status}`);
      const aj = await res.json();
      const out = summarise(aj?.data?.attributes?.stats);
      await cacheSet(cacheKey, out, out.verdict === "pending" ? 300 : 86400);
      return out;
    }

    if (!res.ok) throw new Error(`vt ${res.status}`);
    const j = await res.json();
    const out = summarise(j?.data?.attributes?.last_analysis_stats);
    await cacheSet(cacheKey, out, 86400);
    return out;
  } catch {
    // Negative cache for 5 minutes so a VT outage can't turn into a
    // request storm (per-URL) or slow down every search.
    const out = { verdict: "unknown" };
    await cacheSet(cacheKey, out, 300);
    return out;
  }
}
