// src/ai/routes.js — Atomic AI HTTP surface (mounted under /api/ai).
//
//   POST /api/ai/chat          — SSE stream: sources → answer tokens → done
//   GET  /api/ai/conversations — list conversations (id, title, updated)
//   GET  /api/ai/conversations/:id — messages
//   DELETE /api/ai/conversations/:id — delete conversation
//   PATCH /api/ai/conversations/:id — rename
//   GET  /api/ai/status        — model config (no secrets) + metrics
//
// Rate limited per IP (separate, tighter budget than search). No query
// logging: conversation content is stored ONLY for the owning conversation
// rows (which the user can delete); nothing is written to any log.

import { Hono } from "hono";
import crypto from "node:crypto";
import { getConfig } from "../config.js";
import { chatStream, chat, glmMetrics, activeProvider } from "./glm.js";
import { understandQuestion, retrieveSources, buildGroundedContext, enrichWithContent } from "./rag.js";
import { resetToolBudgets } from "./tools.js";
import * as repo from "../db/repo.js";

function sseChunk(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function buildAiRoutes({ rateLimiter }) {
  const app = new Hono();
  const cfg = getConfig();

  // Per-IP hourly budget for AI usage (token bucket, separate from search).
  const buckets = new Map();
  const capacity = cfg.rateLimit.aiPerHour;
  const refillPerMs = capacity / 3600000;

  function aiRateOk(ip) {
    const now = Date.now();
    let b = buckets.get(ip);
    if (!b) { b = { tokens: capacity, updated: now }; buckets.set(ip, b); }
    b.tokens = Math.min(capacity, b.tokens + (now - b.updated) * refillPerMs);
    b.updated = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    if (buckets.size > 4096) buckets.clear(); // privacy: no long-lived state
    return true;
  }

  app.use("*", async (c, next) => {
    const ip = c.env?.requestIp || "anon";
    if (!aiRateOk(ip)) return c.json({ error: "AI rate limit reached, try again later" }, 429);
    await next();
  });

  /* ------------------------------------------------------------- chat */

  app.post("/chat", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const question = String(body?.message || body?.q || "").trim().slice(0, 4000);
    const mode = body?.mode === "research" ? "research" : "chat";
    const conversationId = String(body?.conversation_id || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40);
    if (!question) return c.json({ error: "message required" }, 400);

    if (!cfg.ai.enabled) {
      return c.json({ error: "Atomic AI is disabled on this deployment" }, 503);
    }

    // Load or create the conversation.
    let convId = conversationId || crypto.randomUUID();
    let conv = await repo.getConversation(convId).catch(() => null);
    if (!conv) {
      conv = await repo.createConversation(convId, mode, question.slice(0, 60)).catch(() => null);
    }
    await repo.touchConversation(convId, question.slice(0, 60)).catch(() => {});
    const history = await repo.getMessages(convId, cfg.ai.maxMessagesPerConversation)
      .catch(() => []);
    await repo.addMessage(convId, "user", question).catch(() => {});
    resetToolBudgets();

    const stream = new ReadableStream({
      async start(controller) {
        const enc = new TextEncoder();
        const send = (event, data) => controller.enqueue(enc.encode(sseChunk(event, data)));
        const started = Date.now();
        try {
          send("start", { conversation_id: convId, mode });

          // Stage 1 — understand (needs_search routing).
          const plan = await understandQuestion(question, { history });
          send("plan", { intent: plan.intent, sources: {
            atomic: plan.needsAtomic, google: plan.needsGoogle, semantic: plan.needsSemantic,
          }});

          // Stage 2-3 — retrieve + build grounded context.
          let sources = await retrieveSources(plan, { research: mode === "research" });
          if (mode === "research" && sources.length) {
            sources = await enrichWithContent(sources, { max: 3 });
          }
          send("sources", sources.map((s, i) => ({
            n: i + 1, title: s.title, url: s.url, host: s.host,
            kind: s.kind, labels: s.labels, published: s.published,
          })));

          // Stage 4-5 — generate + stream tokens.
          const { system, user } = buildGroundedContext(question, sources, {
            history, research: mode === "research",
          });
          const messages = [{ role: "system", content: system }, { role: "user", content: user }];
          const out = await chatStream(messages, {
            temperature: mode === "research" ? 0.2 : cfg.ai.temperature,
            onChunk: (delta) => {
              try { send("delta", { text: delta }); } catch { /* client gone */ }
            },
          });
          let content = out.content;
          if (!content.trim()) {
            // Some GLM endpoints return reasoning in a non-delta field —
            // one retry, non-streaming, smaller ask.
            const retry = await chat(messages, { temperature: 0.2, maxTokens: 1024 }).catch(() => null);
            content = retry?.content || "I could not generate an answer right now (model returned no content). Please try again.";
          }

          await repo.addMessage(convId, "assistant", content, {
            sources: sources.map((s, i) => ({ n: i + 1, title: s.title, url: s.url, host: s.host, kind: s.kind })),
          }, null, null).catch(() => {});

          send("done", {
            conversation_id: convId,
            took_ms: Date.now() - started,
            source_count: sources.length,
          });
        } catch (err) {
          send("error", { message: "Atomic AI backend unavailable: " + String(err?.message || err).slice(0, 200) });
        } finally {
          try { controller.close(); } catch { /* already closed */ }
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

  /* --------------------------------------------------- conversations */

  app.get("/conversations", async (c) => {
    const list = await repo.listConversations(50).catch(() => []);
    return c.json({ conversations: list });
  });

  app.get("/conversations/:id", async (c) => {
    const id = c.req.param("id");
    const conv = await repo.getConversation(id).catch(() => null);
    if (!conv) return c.json({ error: "not found" }, 404);
    const messages = await repo.getMessages(id, 500).catch(() => []);
    return c.json({ conversation: conv, messages });
  });

  app.delete("/conversations/:id", async (c) => {
    const id = c.req.param("id");
    const ok = await repo.deleteConversation(id).catch(() => false);
    return c.json({ deleted: !!ok });
  });

  app.post("/conversations/new", async (c) => {
    const body = await c.req.json().catch(() => ({}));
    const mode = body?.mode === "research" ? "research" : "chat";
    const id = crypto.randomUUID();
    await repo.createConversation(id, mode).catch(() => {});
    return c.json({ id, mode });
  });

  /* ------------------------------------------------------------ status */

  app.get("/status", async (c) => {
    const m = glmMetrics();
    return c.json({
      enabled: cfg.ai.enabled,
      provider: activeProvider(),
      configured: activeProvider() === "direct" || !!cfg.ai.useSdkFallback,
      model: cfg.ai.model,
      google: !!(cfg.ai.google.apiKey && cfg.ai.google.cseId),
      metrics: {
        calls: m.calls, errors: m.errors, retries: m.retries,
        tokensIn: m.tokensIn, tokensOut: m.tokensOut,
        lastLatencyMs: m.lastLatencyMs,
      },
    });
  });

  void rateLimiter;
  return app;
}
