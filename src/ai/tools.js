// src/ai/tools.js — controlled tool access for Atomic AI.
//
// Tools expose read-only views of Atomic's own infrastructure plus two
// search sources (Atomic's index + Google via officially supported APIs).
// Strict limits: input validation on every argument, bounded result sizes,
// execution caps, no secrets in responses, no arbitrary server commands, no
// direct database mutation. Tool failures return a structured error string
// the model can relay — they never crash the assistant.

import { getConfig } from "../config.js";
import { localSearch, semanticSearch, indexCount } from "../search/engine.js";
import { q } from "../db/pg.js";
import * as repo from "../db/repo.js";
import { getPage } from "../db/repo.js";
import { crawlerStats } from "../crawler/engine.js";
import { queueStatus } from "../queue/queues.js";
import { safeFetch } from "../crawler/ssrf.js";
import { isSafeUrl } from "../safeurl.js";

const MAX_STR = (s, n) => String(s ?? "").slice(0, n);

function clip(text, n) {
  const s = String(text || "");
  return s.length > n ? s.slice(0, n) + "…" : s;
}

/* ------------------------------------------------------------ tool registry */

const tools = {
  atomic_search: {
    description: "Search Atomic Search's own web index (millions of locally crawled pages). Input: { query: string, limit?: number }. Returns url/title/snippet/host results with real relevance scores.",
    input: { query: "string", limit: "number (1-25, default 8)" },
    async run({ query, limit }) {
      const qv = MAX_STR(query, 256);
      if (!qv.trim()) return toolError("query required");
      const res = await localSearch(qv, { page: 1, perPage: Math.min(Math.max(1, Number(limit) || 8), 25) });
      return {
        total: res.total,
        results: res.results.map((r) => ({
          url: r.url, title: r.title, snippet: clip(r.snippet, 300),
          host: r.host, published: r.publishedAt, score: r.score,
        })),
        note: res.total === 0 ? "No pages in the Atomic index matched. Consider google_search or web results." : undefined,
      };
    },
  },

  semantic_search: {
    description: "Semantic (vector similarity) search over Atomic's own index. Finds pages by meaning, not exact keywords. Input: { query: string, limit?: number }.",
    input: { query: "string", limit: "number (1-25, default 8)" },
    async run({ query, limit }) {
      const res = await semanticSearch(MAX_STR(query, 256), { limit: Math.min(Math.max(1, Number(limit) || 8), 25) });
      if (!res.enabled) {
        return { enabled: false, note: "Semantic search is disabled on this deployment (EMBEDDINGS_ENABLED=0). Use atomic_search for keyword retrieval." };
      }
      return {
        enabled: true,
        results: res.results.map((r) => ({ url: r.url, title: r.title, host: r.host })),
      };
    },
  },

  google_search: {
    description: "Search the public web via Google (Programmable Search Engine — the officially supported API). Use for current events, news, or anything Atomic's index may not cover. Input: { query: string, limit?: number }.",
    input: { query: "string", limit: "number (1-10, default 5)" },
    async run({ query, limit }) {
      const cfg = getConfig().ai.google;
      const qv = MAX_STR(query, 256);
      if (!qv.trim()) return toolError("query required");
      if (!cfg.apiKey || !cfg.cseId) {
        return {
          enabled: false,
          note: "Google search is not configured on this deployment (GOOGLE_API_KEY + GOOGLE_CSE_ID unset). Fall back to Atomic's index and clearly state that live web results were unavailable.",
        };
      }
      const url = `https://www.googleapis.com/customsearch/v1?key=${encodeURIComponent(cfg.apiKey)}&cx=${encodeURIComponent(cfg.cseId)}&num=${Math.min(10, Math.max(1, Number(limit) || 5))}&q=${encodeURIComponent(qv)}`;
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 8000);
      try {
        const res = await fetch(url, { signal: ctrl.signal });
        clearTimeout(t);
        if (!res.ok) return toolError(`Google API HTTP ${res.status}`);
        const j = await res.json();
        const items = (j.items || []).map((it) => ({
          url: it.link, title: it.title,
          snippet: clip(it.snippet || "", 300),
          host: safeHost(it.link),
        }));
        return { total: Number(j.searchInformation?.totalResults || items.length), results: items };
      } catch (err) {
        clearTimeout(t);
        return toolError(`Google search failed: ${err?.name === "AbortError" ? "timeout" : String(err?.message || err).slice(0, 120)}`);
      }
    },
  },

  get_page_content: {
    description: "Retrieve the stored full text of a page ALREADY in Atomic's index. Input: { url: string }. Prefer this over re-fetching.",
    input: { url: "string (must be an indexed URL)" },
    async run({ url }) {
      const u = MAX_STR(url, 2048);
      let page = await getPage(u);
      if (!page) {
        // allow doc-id lookup too
        const byId = await q(`SELECT * FROM pages WHERE doc_id = $1`, [u]).catch(() => null);
        page = byId?.rows?.[0] || null;
      }
      if (!page) return toolError("URL not found in Atomic's index. Only indexed pages can be retrieved this way.");
      return {
        url: page.url,
        title: page.title,
        description: page.description,
        lang: page.lang,
        published: page.published_at,
        content: clip(page.text_content, 8000),
      };
    },
  },

  get_domain_information: {
    description: "Crawl + index statistics for one domain in Atomic's index. Input: { host: string }.",
    input: { host: "string (e.g. en.wikipedia.org)" },
    async run({ host }) {
      const h = MAX_STR(String(host || "").replace(/^www\./, ""), 200);
      const r = await q(
        `SELECT
           (SELECT count(*) FROM urls WHERE host = $1)::int AS known_urls,
           (SELECT count(*) FROM pages p JOIN urls u ON u.url = p.url WHERE u.host = $1 AND p.index_state = 'indexed')::int AS indexed_pages,
           (SELECT COALESCE(avg(quality_score), 0) FROM pages p JOIN urls u ON u.url = p.url WHERE u.host = $1)::float AS avg_quality,
           (SELECT ok_count FROM domains WHERE host = $1)::int AS crawl_ok,
           (SELECT fail_count FROM domains WHERE host = $1)::int AS crawl_fail,
           (SELECT crawl_delay_ms FROM domains WHERE host = $1)::int AS crawl_delay_ms
        `, [h]);
      const row = r.rows[0] || {};
      if (!row.known_urls && !row.indexed_pages) return toolError("domain not present in Atomic's index");
      return {
        host: h,
        known_urls: row.known_urls,
        indexed_pages: row.indexed_pages,
        avg_quality: Math.round((row.avg_quality || 0) * 100) / 100,
        crawl_ok: row.crawl_ok || 0,
        crawl_fail: row.crawl_fail || 0,
        crawl_delay_ms: row.crawl_delay_ms || 0,
      };
    },
  },

  get_index_statistics: {
    description: "Overall Atomic Search index + infrastructure statistics. No input.",
    input: {},
    async run() {
      const s = await repo.indexStats();
      const count = await indexCount();
      return {
        indexed_pages: Number(s.pages),
        indexed_last_24h: Number(s.added),
        crawl_queue: Number(s.queue),
        domains: Number(s.domains),
        typesense_documents: count,
      };
    },
  },

  get_crawl_status: {
    description: "Live crawler + queue status. No input.",
    input: {},
    async run() {
      const c = crawlerStats();
      const qs = queueStatus();
      const counts = await repo.frontierCounts().catch(() => ({}));
      return {
        crawler: {
          running: c.started, paused: c.paused, mode: c.mode,
          fetched: c.fetched, indexed: c.indexed, failed: c.failed,
          discovered: c.discovered, rejected: c.rejected,
        },
        frontier: counts,
        queue: { mode: qs.mode, healthy: qs.healthy, redisUp: qs.redisUp },
      };
    },
  },
};

function toolError(msg) {
  return { error: String(msg).slice(0, 300) };
}

function safeHost(url) {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

/* ------------------------------------------------------------ dispatch API */

export function toolSchemas() {
  return Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description,
    input: t.input,
  }));
}

export function isTool(name) {
  return Object.prototype.hasOwnProperty.call(tools, name);
}

const callCounts = new Map();

export async function runTool(name, args = {}, { maxCalls = null } = {}) {
  const cfg = getConfig().ai;
  const cap = maxCalls ?? cfg.maxToolCalls;
  const tool = tools[name];
  if (!tool) return toolError(`unknown tool: ${String(name).slice(0, 40)}`);
  const n = (callCounts.get(name) || 0) + 1;
  callCounts.set(name, n);
  if (n > cap) return toolError(`tool call budget exceeded (${cap} per request)`);
  try {
    const out = await tool.run(args || {});
    return out;
  } catch (err) {
    return toolError(`tool execution failed: ${String(err?.message || err).slice(0, 160)}`);
  }
}

export function resetToolBudgets() {
  callCounts.clear();
}

export { safeFetch, isSafeUrl };
