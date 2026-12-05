// src/ai/rag.js — retrieval-augmented generation for Atomic AI.
//
// Pipeline (requirement 20-C):
//   1. question understanding (GLM classifies: needs_search, needs_atomic,
//      needs_google, topics) — ONE cheap non-streaming call
//   2. parallel retrieval (Atomic index + semantic + Google when selected)
//   3. passage ranking + dedup + grounded context build (char budget)
//   4. GLM answer generation (streamed to the client)
//   5. citations: every retrieved source keeps title/host/url/date + which
//      knowledge source produced it; the model is instructed to cite [n]
//      markers that map 1:1 onto the source list — never fabricated.
//
// Model-knowledge-only answers are explicitly labelled (sources: none).

import { getConfig } from "../config.js";
import { chat } from "./glm.js";
import { localSearch, semanticSearch } from "../search/engine.js";
import { runTool } from "./tools.js";
import { getPage } from "../db/repo.js";

/* -------------------------------------------------- stage 1: understanding */

// Cheap classifier: decides which knowledge sources to consult.
// Never sends the question anywhere unless a source is actually needed.
export async function understandQuestion(question, { history = [] } = {}) {
  const cfg = getConfig().ai;
  const shortHistory = history
    .slice(-4)
    .map((m) => `${m.role === "user" ? "Q" : "A"}: ${String(m.content).slice(0, 200)}`)
    .join("\n");
  const prompt = [
    "You route search-assistant questions. Classify the user's question.",
    "Reply with ONLY minified JSON, no prose, in this shape:",
    '{"needs_atomic":bool,"needs_google":bool,"needs_semantic":bool,"intent":"news|definition|technical|howto|comparison|general","keywords":"3-8 search keywords","lang":"en"}',
    "needs_atomic: the Atomic web index (crawled pages, good for technical/wiki/article content) would help.",
    "needs_google: current/niche information beyond a small index (news, prices, versions, local facts).",
    "needs_semantic: meaning-based lookup would beat keyword lookup.",
    shortHistory ? `Conversation so far:\n${shortHistory}` : "",
    `Question: ${question}`,
  ].filter(Boolean).join("\n");
  try {
    const out = await chat([{ role: "user", content: prompt }], {
      temperature: 0,
      maxTokens: 120,
    });
    const json = out.content.match(/\{[\s\S]*\}/)?.[0];
    const parsed = JSON.parse(json);
    return {
      needsAtomic: !!parsed.needs_atomic,
      needsGoogle: !!parsed.needs_google,
      needsSemantic: !!parsed.needs_semantic,
      intent: String(parsed.intent || "general").slice(0, 20),
      keywords: String(parsed.keywords || question).slice(0, 160),
      lang: String(parsed.lang || "en").slice(0, 8),
    };
  } catch {
    // Understanding failed → sensible defaults: consult Atomic first.
    return {
      needsAtomic: true,
      needsGoogle: cfg.useWebSearchTool,
      needsSemantic: false,
      intent: "general",
      keywords: String(question).slice(0, 160),
      lang: "en",
    };
  }
}

/* -------------------------------------------------- stage 2-3: retrieval */

export async function retrieveSources(plan, { research = false, budget = null } = {}) {
  const cfg = getConfig().ai;
  const maxSources = budget ?? (research ? cfg.researchSourceCount : 6);
  const query = plan.keywords || plan.question || "";
  const jobs = [];

  const atomicJob = (async () => {
    const res = await localSearch(query, { page: 1, perPage: Math.min(12, maxSources) });
    return res.results.map((r) => ({
      kind: "atomic",
      label: "Atomic index",
      url: r.url,
      title: r.title,
      host: r.host,
      snippet: r.snippet,
      score: r.score,
      published: r.publishedAt || null,
    }));
  })().catch(() => []);

  const semanticJob = plan.needsSemantic
    ? (async () => {
        const res = await semanticSearch(query, { limit: Math.min(8, maxSources) });
        return (res.results || []).map((r) => ({
          kind: "semantic",
          label: "Atomic index (semantic)",
          url: r.url,
          title: r.title,
          host: r.host,
          snippet: "",
          score: null,
          published: null,
        }));
      })().catch(() => [])
    : Promise.resolve([]);

  const googleJob = plan.needsGoogle
    ? (async () => {
        const out = await runTool("google_search", { query, limit: research ? 8 : 5 });
        return (out?.results || []).map((r) => ({
          kind: "google",
          label: "Google",
          url: r.url,
          title: r.title,
          host: r.host,
          snippet: r.snippet,
          score: null,
          published: null,
        }));
      })().catch(() => [])
    : Promise.resolve([]);

  jobs.push(atomicJob, semanticJob, googleJob);
  const [atomic, semantic, google] = await Promise.all(jobs);

  // Merge + URL-dedup + passage dedup (first 80 chars of snippet).
  const byUrl = new Map();
  const seenSnippet = new Set();
  const merged = [];
  for (const s of [...google, ...atomic, ...semantic]) {
    if (!s?.url) continue;
    if (byUrl.has(s.url)) {
      // Google + Atomic agreeing on a URL is a strong relevance signal.
      const existing = byUrl.get(s.url);
      existing.labels = [...new Set([...(existing.labels || [existing.label]), s.label])];
      existing.agreement = (existing.agreement || 1) + 1;
      continue;
    }
    const sn = String(s.snippet || "").replace(/\s+/g, " ").trim().slice(0, 80).toLowerCase();
    if (sn && seenSnippet.has(sn)) continue;
    if (sn) seenSnippet.add(sn);
    byUrl.set(s.url, {
      kind: s.kind,
      label: s.label,
      labels: [s.label],
      url: s.url,
      title: s.title || "",
      host: s.host || "",
      snippet: s.snippet || "",
      score: s.score ?? null,
      published: s.published,
      agreement: 1,
    });
    merged.push(byUrl.get(s.url));
  }

  // Rank: source agreement > atomic relevance score > google position.
  merged.sort((a, b) => {
    const ag = (b.agreement || 1) - (a.agreement || 1);
    if (ag !== 0) return ag;
    const sc = (b.score || 0) - (a.score || 0);
    if (sc !== 0) return sc;
    return a.kind === "google" ? 1 : -1;
  });
  return merged.slice(0, maxSources);
}

/* -------------------------------------------------- context construction */

export function buildGroundedContext(question, sources, { history = [], research = false } = {}) {
  const cfg = getConfig().ai;
  const ctx = [];
  const perSourceBudget = Math.floor(cfg.contextMaxChars / Math.max(1, sources.length));

  sources.forEach((s, i) => {
    const text = String(s.snippet || "").slice(0, Math.max(200, perSourceBudget - 200));
    ctx.push(
      `[${i + 1}] ${s.title || s.url}\n` +
      `URL: ${s.url}\n` +
      `Source: ${s.labels ? s.labels.join(" + ") : s.label}${s.published ? ` · published ${new Date(s.published).toISOString().slice(0, 10)}` : ""}\n` +
      (text ? `Excerpt: ${text}\n` : "")
    );
  });

  const historyBlock = history.length
    ? "\nConversation so far (for follow-ups):\n" +
      history.slice(-6).map((m) => `${m.role === "user" ? "User" : "Assistant"}: ${String(m.content).slice(0, 500)}`).join("\n") + "\n"
    : "";

  return {
    system: SYSTEM_PROMPT,
    user: [
      historyBlock,
      sources.length
        ? `Retrieved sources (cite them as [n]):\n\n${ctx.join("\n")}`
        : `No sources were retrieved. Answer from your own knowledge and say so — do not invent sources.`,
      "",
      research
        ? `User question (deep research — analyse thoroughly, compare sources, note conflicts): ${question}`
        : `User question: ${question}`,
    ].join("\n"),
    sources,
  };
}

const SYSTEM_PROMPT = `You are Atomic AI, the assistant of Atomic Search.
Rules:
1. Ground every factual claim about retrieved content in the provided sources, citing them as [1], [2]… matching the source numbers exactly.
2. Never fabricate a source, URL, date or quote. If the sources do not answer the question, say so plainly and answer from your own knowledge, labelled as model knowledge without citations.
3. Prefer multiple independent sources for important claims. Note disagreements between sources when they conflict.
4. For time-sensitive questions prefer the most recent source and say when the information dates from.
5. Summarise; do not reproduce long passages verbatim. Respect copyright.
6. Be concise, technically accurate, and write in the user's language. Use Markdown.`;

export { SYSTEM_PROMPT };

/* --------------------------------------------- optional passage enrichment */

// Deep research mode: pull the full stored text of the top atomic sources.
export async function enrichWithContent(sources, { max = 3 } = {}) {
  const cfg = getConfig().ai;
  const perSource = Math.floor(cfg.contextMaxChars / (max + 1));
  for (const s of sources.slice(0, max)) {
    if (s.kind !== "atomic" && s.kind !== "semantic") continue;
    const page = await getPage(s.url).catch(() => null);
    if (page?.text_content) {
      s.snippet = clipText(page.text_content, perSource);
    }
  }
  return sources;
}

function clipText(t, n) {
  const s = String(t || "").replace(/\s+/g, " ");
  return s.length > n ? s.slice(0, n) + "…" : s;
}
