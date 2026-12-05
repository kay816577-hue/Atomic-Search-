// src/ai.js — Atomic AI: server-side, private, citation-grounded assistant.
//
// Mounted at /api/ai by src/app.js. Everything runs on the server so the
// browser's CSP stays locked to 'self' (no third-party model JS — the old
// in-browser transformers.js approach violated our own CSP and leaked the
// user's queries to CDN hosts).
//
// Knowledge sources, in priority order:
//   1. Atomic's own index (our crawler)        — cited [n], url + title
//   2. Live meta-search (Startpage/Brave/Bing/DDG/Wikipedia/…) — cited [n]
//   3. The model's own knowledge               — must be labelled "model knowledge"
//
// Honesty rules baked into the system prompt:
//   * every factual claim gets an [n] citation when a source supports it
//   * when sources don't cover the question the model must say so and mark
//     the answer as coming from model knowledge — it is never allowed to
//     invent sources, URLs or quotes
//   * no query text is ever logged; conversations live in SQLite under a
//     random client-held id and are deletable
//
// Model backend: any OpenAI-compatible /chat/completions endpoint.
//   ZAI_API_KEY  + ZAI_BASE_URL (default https://api.z.ai/api/paas/v4)  — GLM
//   OPENAI_API_KEY + OPENAI_API_BASE                                    — generic
// ATOMIC_AI_MODEL defaults to "glm-5.2" and degrades to a real GLM model if
// the endpoint rejects the name. When no key is set, the z-ai-web-dev-sdk is
// used transparently if installed (it carries its own credentials).

import { Hono } from "hono";
import crypto from "node:crypto";
import { metaSearch } from "./aggregator.js";
import { searchPages, aiCreateConversation, aiAddMessage, aiListConversations, aiGetConversation, aiDeleteConversation, aiTouchConversation } from "./storage.js";
import { isNsfwText } from "./nsfw.js";

// ------------------------------------------------------------ config ----
const BASE_URL = (
  process.env.ZAI_BASE_URL ||
  process.env.OPENAI_API_BASE ||
  "https://api.z.ai/api/paas/v4"
).replace(/\/+$/, "");
const API_KEY = (process.env.ZAI_API_KEY || process.env.OPENAI_API_KEY || "").trim();
const PRIMARY_MODEL = (process.env.ATOMIC_AI_MODEL || "glm-5.2").trim();
// Ordered fallbacks — used only when the endpoint says the model is unknown.
const FALLBACK_MODELS = [PRIMARY_MODEL, "glm-4.6", "glm-4.5-air", "glm-4-flash"].filter(
  (m, i, a) => m && a.indexOf(m) === i
);
const REQUEST_TIMEOUT_MS = Number(process.env.AI_TIMEOUT_MS) || 60_000;
const MAX_CONTEXT_SOURCES = 6;
const MAX_SOURCE_CHARS = 700;

export function aiStatus() {
  return {
    configured: !!API_KEY || !!sdkBackend,
    provider: API_KEY ? (process.env.OPENAI_API_KEY && !process.env.ZAI_API_KEY ? "openai-compatible" : "glm") : (sdkBackend ? "glm-sdk" : null),
    model: API_KEY || sdkBackend ? PRIMARY_MODEL : null,
    baseUrl: API_KEY ? BASE_URL.replace(/\/\/[^@]+@/, "//***@") : null,
  };
}

// ---- z-ai SDK adapter (platform-native path, zero config) ----------------
// When no API key env vars are set, we transparently use the z-ai-web-dev-sdk
// if it is installed next to the app (it carries its own credentials). This
// gives working AI on managed platforms without ever touching a secret.
let sdkBackend = null;
let sdkTried = false;
async function getSdk() {
  if (sdkTried) return sdkBackend;
  sdkTried = true;
  try {
    const mod = await import("z-ai-web-dev-sdk");
    const ZAI = mod.default || mod;
    const client = await ZAI.create();
    sdkBackend = {
      async complete(messages) {
        const res = await client.chat.completions.create({
          model: PRIMARY_MODEL,
          messages,
          stream: false,
        });
        return res?.choices?.[0]?.message?.content || "";
      },
      async stream(messages, onDelta) {
        const res = await client.chat.completions.create({
          model: PRIMARY_MODEL,
          messages,
          stream: true,
        });
        // The SDK yields raw SSE bytes (Uint8Array) — parse incrementally.
        const reader = res.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let full = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (payload === "[DONE]") continue;
            try {
              const j = JSON.parse(payload);
              const delta = j?.choices?.[0]?.delta?.content;
              if (delta) { full += delta; onDelta(delta); }
            } catch { /* partial JSON */ }
          }
        }
        return full;
      },
    };
  } catch {
    sdkBackend = null; // SDK not installed — key path only
  }
  return sdkBackend;
}

// ------------------------------------------------------------- helpers ----

// Public probe used by /api/ai-status so the UI knows whether AI is live.
export async function probeAi() {
  try { await getSdk(); } catch { /* ignore */ }
  return aiStatus();
}

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function trimSnippet(text, n = MAX_SOURCE_CHARS) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n).trimEnd() + "…" : t;
}

// Collect grounding sources: own index first, then live meta results.
async function retrieveSources(query) {
  const sources = [];
  const seen = new Set();
  const push = (url, title, snippet, engine) => {
    if (!url || seen.has(url) || sources.length >= MAX_CONTEXT_SOURCES) return;
    if (!/^https?:\/\//i.test(url)) return;
    seen.add(url);
    sources.push({ n: sources.length + 1, url, title: trimSnippet(title, 120), snippet: trimSnippet(snippet), engine });
  };

  try {
    const own = await searchPages(query, 8);
    for (const p of own) push(p.url, p.title, p.text, "atomic-index");
  } catch { /* db not ready — meta still works */ }

  try {
    const meta = await metaSearch(query, { page: 1, perPage: 12 });
    for (const r of meta.results || []) push(r.url, r.title, r.text || r.snippet, r.engine);
  } catch { /* providers down — own index sources still usable */ }

  return sources;
}

function buildContext(sources) {
  if (!sources.length) return "";
  return sources
    .map((s) => `[${s.n}] (${s.engine}) ${s.title}\nURL: ${s.url}\n${s.snippet}`)
    .join("\n\n");
}

const SYSTEM_PROMPT = `You are Atomic AI, the assistant inside Atomic Search, a private search engine that does not track users.

Answer the user's question using the SOURCES block when it is relevant. Rules:
1. Ground every factual claim in the sources with [n] citations matching the bracketed numbers. Only cite numbers that exist in the SOURCES block — if the block is empty or irrelevant, answer WITHOUT bracket citations.
2. If the sources do not contain the answer, say so plainly, then answer from your own knowledge and explicitly mark that part as "(from model knowledge)". Never invent sources, URLs, quotes or numbers.
3. Be concise and direct: short paragraphs or tight bullets. No filler, no "as an AI" disclaimers.
4. Include the most relevant source links inline as markdown links when they help the user.
5. If the question is conversational (greeting, meta-question about yourself), just answer naturally without forced citations.`;

// ---- OpenAI-compatible SSE client (byte-chunk parser) --------------------
// Parses the upstream stream incrementally and calls onDelta(text) as tokens
// arrive. Returns the full text. Throws on hard HTTP errors.
async function streamChat({ model, messages, onDelta, signal }) {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${API_KEY}`,
    },
    body: JSON.stringify({ model, messages, stream: true, temperature: 0.4, max_tokens: 1200 }),
    signal,
  });

  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`upstream ${res.status}: ${body.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let full = "";

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (payload === "[DONE]") continue;
      try {
        const j = JSON.parse(payload);
        const delta = j?.choices?.[0]?.delta?.content;
        if (delta) {
          full += delta;
          onDelta(delta);
        }
      } catch { /* partial JSON across chunks — next chunk completes it */ }
    }
  }
  return full;
}

async function chatNonStreaming({ model, messages, signal }) {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
    body: JSON.stringify({ model, messages, stream: false, temperature: 0.4, max_tokens: 1200 }),
    signal,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    const err = new Error(`upstream ${res.status}: ${body.slice(0, 300)}`);
    err.status = res.status;
    throw err;
  }
  const j = await res.json();
  return j?.choices?.[0]?.message?.content || "";
}

// Try models in order; a 400/404 model error advances to the next candidate.
async function chatWithFallback({ messages, onDelta, signal }) {
  // Platform SDK path (no keys needed, SDK carries its own credentials).
  const sdk = await getSdk();
  if (sdk) {
    const text = onDelta
      ? await sdk.stream(messages, onDelta)
      : await sdk.complete(messages);
    return { text, model: PRIMARY_MODEL };
  }

  let lastErr = null;
  for (const model of FALLBACK_MODELS) {
    try {
      const text = onDelta
        ? await streamChat({ model, messages, onDelta, signal })
        : await chatNonStreaming({ model, messages, signal });
      return { text, model };
    } catch (err) {
      lastErr = err;
      const modelError = err.status === 400 || err.status === 404 ||
        /model/i.test(String(err?.message || ""));
      if (modelError && model !== FALLBACK_MODELS[FALLBACK_MODELS.length - 1]) continue;
      throw err;
    }
  }
  throw lastErr || new Error("no model available");
}

// ------------------------------------------------------------- routes ----

export function buildAiRoutes({ rateLimiter }) {
  const app = new Hono();

  const limited = (c) => (rateLimiter ? rateLimiter(c, 2) : true); // AI costs 2 tokens/search

  app.get("/status", async (c) => {
    // Probing the SDK here makes /status truthful on managed platforms
    // where credentials live inside the SDK rather than in env vars.
    await getSdk().catch(() => null);
    return c.json(aiStatus());
  });

  // POST /api/ai/chat  { conversationId?, message }
  // SSE: sources → delta* → done | error
  app.post("/chat", async (c) => {
    if (!API_KEY && !(await getSdk())) {
      return c.json({ ok: false, error: "ai_not_configured",
        message: "Atomic AI needs ZAI_API_KEY (or OPENAI_API_KEY + OPENAI_API_BASE) on the server." }, 503);
    }
    if (!limited(c)) {
      return c.json({ ok: false, error: "rate_limited" }, 429, { "Retry-After": "30" });
    }

    const body = await c.req.json().catch(() => ({}));
    const message = String(body.message || "").trim().slice(0, 4000);
    const conversationId = String(body.conversationId || crypto.randomUUID().replace(/-/g, "").slice(0, 16)).slice(0, 64);
    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];
    if (!message) return c.json({ ok: false, error: "empty message" }, 400);
    if (isNsfwText(message)) {
      return c.json({ ok: false, error: "Adult content is not served by Atomic Search." }, 400);
    }

    // Retrieval happens BEFORE the stream opens so the sources event can be
    // sent immediately and the model gets a stable context.
    const sources = await retrieveSources(message);
    const context = buildContext(sources);

    const messages = [
      { role: "system", content: context
        ? `${SYSTEM_PROMPT}\n\nSOURCES (retrieved live from Atomic Search for this question):\n\n${context}`
        : SYSTEM_PROMPT },
      ...history
        .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
        .map((m) => ({ role: m.role, content: String(m.content).slice(0, 4000) })),
      { role: "user", content: message },
    ];

    // Persist user turn (stream persists the assistant turn on completion).
    try {
      aiCreateConversation(conversationId, message.slice(0, 60));
      aiAddMessage(conversationId, "user", message);
    } catch { /* history is best-effort */ }

    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      async start(controller) {
        const send = (event, data) => controller.enqueue(encoder.encode(sse(event, data)));
        let assistantText = "";
        try {
          send("meta", { conversationId, sources });
          const { text, model } = await chatWithFallback({
            messages,
            onDelta: (d) => {
              assistantText += d;
              send("delta", { text: d });
            },
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          try {
            aiAddMessage(conversationId, "assistant", text || assistantText, sources);
            aiTouchConversation(conversationId);
          } catch { /* ignore */ }
          send("done", { conversationId, sources, model, chars: (text || assistantText).length });
        } catch (err) {
          send("error", { message: String(err?.message || "AI request failed") });
        } finally {
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-store",
        "x-accel-buffering": "no",
      },
    });
  });

  // ---- conversation management -------------------------------------------
  app.get("/conversations", (c) => c.json({ conversations: aiListConversations() }));

  app.get("/conversations/:id", (c) => {
    const conv = aiGetConversation(c.req.param("id"));
    if (!conv) return c.json({ ok: false, error: "not found" }, 404);
    return c.json(conv);
  });

  app.delete("/conversations/:id", (c) => {
    const ok = aiDeleteConversation(c.req.param("id"));
    return c.json({ ok });
  });

  app.patch("/conversations/:id", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const title = String(body.title || "").trim().slice(0, 120);
    if (!title) return c.json({ ok: false, error: "title required" }, 400);
    aiTouchConversation(c.req.param("id"), title);
    return c.json({ ok: true });
  });

  return app;
}
