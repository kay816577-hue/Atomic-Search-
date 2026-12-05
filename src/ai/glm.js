// src/ai/glm.js — GLM model client for Atomic AI.
//
// Two adapters, in priority order:
//   1. direct    — any OpenAI-compatible GLM endpoint (Z.ai or self-hosted).
//                  Configured via ZAI_BASE_URL + ZAI_API_KEY; the model id
//                  comes from ATOMIC_AI_MODEL (default "glm-5.2") so a newer
//                  GLM version is a one-env-var change.
//   2. sdk       — the z-ai-web-dev-sdk when it is installed on the host
//                  (z.ai-managed deployments). Loaded via dynamic import so
//                  it is never a hard npm dependency.
//
// Both adapters expose: chat(), chatStream(). Timeouts, retries and token
// accounting are handled here; callers never touch HTTP details.

import { getConfig } from "../config.js";

const metrics = {
  calls: 0,
  streamCalls: 0,
  errors: 0,
  retries: 0,
  tokensIn: 0,
  tokensOut: 0,
  lastError: null,
  lastLatencyMs: null,
};

export function glmMetrics() {
  return { ...metrics, provider: activeProvider() };
}

export function activeProvider() {
  const cfg = getConfig().ai;
  if (cfg.baseUrl && cfg.apiKey) return "direct";
  return "sdk"; // resolved at call time; unavailable → chat() throws a clear error
}

let _sdk = null;
let _sdkLoading = null;

async function loadSdk() {
  if (_sdk) return _sdk;
  if (_sdkLoading) return _sdkLoading;
  _sdkLoading = (async () => {
    const mod = await import("z-ai-web-dev-sdk").catch(() => null);
    if (!mod) throw new Error("GLM backend unavailable: set ZAI_BASE_URL+ZAI_API_KEY or install z-ai-web-dev-sdk");
    _sdk = mod.default || mod;
    return _sdk;
  })();
  return _sdkLoading;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeMessages(messages) {
  // z-ai sdk uses role 'assistant' for system-style preamble in some
  // versions; OpenAI-compatible endpoints use 'system'. We send the same
  // payload and let each adapter fix roles.
  return messages
    .filter((m) => m && typeof m.content === "string")
    .slice(-40) // bounded context
    .map((m) => ({ role: m.role === "system" ? "system" : m.role, content: m.content.slice(0, 60000) }));
}

async function fetchWithTimeout(url, opts, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: ctrl.signal });
  } finally {
    clearTimeout(t);
  }
}

async function directChat(messages, { temperature, maxTokens, stream, onChunk }) {
  const cfg = getConfig().ai;
  const body = {
    model: cfg.model,
    messages: normalizeMessages(messages),
    temperature,
    max_tokens: maxTokens,
    stream: !!stream,
  };
  const doFetch = () =>
    fetchWithTimeout(
      `${cfg.baseUrl.replace(/\/$/, "")}/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify(body),
      },
      cfg.requestTimeoutMs
    );

  let res = await doFetch();
  if (res.status === 429 || res.status >= 500) {
    // one retry with backoff for rate limit / transient server errors
    metrics.retries += 1;
    await sleep(1200);
    res = await doFetch();
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`GLM HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  if (stream) {
    return streamSse(res, onChunk);
  }
  const json = await res.json();
  metrics.tokensIn += json?.usage?.prompt_tokens || 0;
  metrics.tokensOut += json?.usage?.completion_tokens || 0;
  return {
    content: json.choices?.[0]?.message?.content || "",
    model: json.model || cfg.model,
    usage: json.usage || null,
  };
}

// Parse an OpenAI-style SSE stream; onChunk receives text deltas.
async function streamSse(res, onChunk) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  let usage = null;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const j = JSON.parse(data);
        const delta = j.choices?.[0]?.delta?.content || j.choices?.[0]?.message?.content || "";
        if (delta) { content += delta; onChunk?.(delta); }
        if (j.usage) usage = j.usage;
      } catch { /* keep-alive line */ }
    }
  }
  if (usage) {
    metrics.tokensIn += usage.prompt_tokens || 0;
    metrics.tokensOut += usage.completion_tokens || 0;
  }
  return { content, model: null, usage };
}

async function sdkChat(messages, { temperature, maxTokens, stream, onChunk }) {
  const ZAI = await loadSdk();
  const zai = await ZAI.create();
  const payload = {
    messages: normalizeMessages(messages).map((m) =>
      m.role === "system" ? { role: "assistant", content: m.content } : m
    ),
    thinking: { type: "disabled" },
  };
  if (stream) {
    const iter = await zai.chat.completions.create({ ...payload, stream: true });
    let content = "";
    let buf = "";
    const handleLine = (line) => {
      const l = line.trim();
      if (!l || !l.startsWith("data:")) return;
      const data = l.slice(5).trim();
      if (data === "[DONE]") return;
      try {
        const j = JSON.parse(data);
        const delta =
          j?.choices?.[0]?.delta?.content ||
          j?.choices?.[0]?.message?.content || "";
        if (delta) { content += delta; onChunk?.(delta); }
      } catch { /* keep-alive or partial */ }
    };
    for await (const part of iter) {
      // The SDK yields raw SSE byte chunks (Uint8Array/Buffer of "data: {..}")
      // on some versions and structured objects on others — handle both.
      if (part && typeof part === "object" && part.byteLength !== undefined) {
        buf += Buffer.from(part).toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          handleLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      } else if (typeof part === "string") {
        buf += part;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          handleLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      } else {
        const delta =
          part?.choices?.[0]?.delta?.content ||
          part?.choices?.[0]?.message?.content || "";
        if (delta) { content += delta; onChunk?.(delta); }
      }
    }
    if (buf.trim()) handleLine(buf);
    metrics.streamCalls += 1;
    return { content, model: null, usage: null };
  }
  const completion = await zai.chat.completions.create(payload);
  const content = completion.choices?.[0]?.message?.content || "";
  return { content, model: completion.model || null, usage: null };
}

/**
 * One-shot chat completion. options: temperature, maxTokens.
 * Returns { content, model, usage }.
 */
export async function chat(messages, opts = {}) {
  const cfg = getConfig().ai;
  const t0 = Date.now();
  metrics.calls += 1;
  try {
    const out = activeProvider() === "direct"
      ? await directChat(messages, {
          temperature: opts.temperature ?? cfg.temperature,
          maxTokens: opts.maxTokens ?? cfg.maxOutputTokens,
          stream: false,
        })
      : await sdkChat(messages, {
          temperature: opts.temperature ?? cfg.temperature,
          maxTokens: opts.maxTokens ?? cfg.maxOutputTokens,
          stream: false,
        });
    metrics.lastLatencyMs = Date.now() - t0;
    metrics.lastError = null;
    return out;
  } catch (err) {
    metrics.errors += 1;
    metrics.lastError = String(err?.message || err).slice(0, 200);
    throw err;
  }
}

/**
 * Streaming chat. onChunk(deltaText) is called per token batch; resolves to
 * the full { content, model, usage } when the stream completes.
 */
export async function chatStream(messages, { onChunk, temperature, maxTokens } = {}) {
  const cfg = getConfig().ai;
  const t0 = Date.now();
  metrics.calls += 1;
  try {
    const out = activeProvider() === "direct"
      ? await directChat(messages, {
          temperature: temperature ?? cfg.temperature,
          maxTokens: maxTokens ?? cfg.maxOutputTokens,
          stream: true,
          onChunk,
        })
      : await sdkChat(messages, {
          temperature: temperature ?? cfg.temperature,
          maxTokens: maxTokens ?? cfg.maxOutputTokens,
          stream: true,
          onChunk,
        });
    metrics.lastLatencyMs = Date.now() - t0;
    metrics.lastError = null;
    return out;
  } catch (err) {
    metrics.errors += 1;
    metrics.lastError = String(err?.message || err).slice(0, 200);
    throw err;
  }
}

export function glmConfigured() {
  const cfg = getConfig().ai;
  return !!(cfg.baseUrl && cfg.apiKey);
}
