// Atomic AI — server-side assistant client (SSE).
//
// The model runs on the Atomic server (GLM via an OpenAI-compatible API).
// Nothing is downloaded into the browser, no third-party JS is loaded, the
// CSP stays locked to 'self'. Answers stream in token-by-token with real
// citations [n]; the sources panel links every citation it references.
//
// Privacy: the chat request carries only the message + short history. The
// server never logs it; conversations live under a random id this browser
// keeps in localStorage and can be deleted from the panel at any time.

(function () {
  "use strict";

  var KEY_ENABLED = "atomic:ai:enabled";
  var KEY_CONV = "atomic:ai:conversation";
  var KEY_CONV_LIST = "atomic:ai:conversations";

  var state = {
    configured: false,
    conversationId: null,
    currentResults: [],
    isGenerating: false,
    statusChecked: false,
  };

  function $(id) { return document.getElementById(id); }

  function isEnabled() {
    try { return localStorage.getItem(KEY_ENABLED) === "1"; } catch (e) { return false; }
  }
  function setEnabled(v) {
    try { localStorage.setItem(KEY_ENABLED, v ? "1" : "0"); } catch (e) {}
    document.dispatchEvent(new Event("atomic:ai-toggled"));
  }

  function myConversations() {
    try { return JSON.parse(localStorage.getItem(KEY_CONV_LIST) || "[]"); } catch (e) { return []; }
  }
  function rememberConversation(id, title) {
    try {
      var list = myConversations().filter(function (c) { return c.id !== id; });
      list.unshift({ id: id, title: title || "Chat", at: Date.now() });
      localStorage.setItem(KEY_CONV_LIST, JSON.stringify(list.slice(0, 20)));
      localStorage.setItem(KEY_CONV, id);
    } catch (e) {}
  }
  function forgetConversation(id) {
    try {
      localStorage.setItem(KEY_CONV_LIST, JSON.stringify(
        myConversations().filter(function (c) { return c.id !== id; })
      ));
      if (localStorage.getItem(KEY_CONV) === id) localStorage.removeItem(KEY_CONV);
    } catch (e) {}
  }

  // ---- status probe ----------------------------------------------------
  async function checkStatus() {
    if (state.statusChecked) return state.configured;
    state.statusChecked = true;
    try {
      var r = await fetch("/api/ai/status");
      var s = await r.json();
      state.configured = !!(s && s.configured);
    } catch (e) { state.configured = false; }
    updateChrome();
    return state.configured;
  }

  function updateChrome() {
    var chip = document.querySelector("#ai-modal .ai-chip");
    if (chip) {
      chip.textContent = state.configured
        ? "server-side · private"
        : "not configured on this server";
      chip.title = state.configured
        ? "Runs on the Atomic server. Your chat is never logged."
        : "The operator needs to set ZAI_API_KEY to enable Atomic AI.";
    }
    var status = $("ai-status");
    if (status && state.configured && !status.dataset.custom) {
      status.textContent = "Answers stream with citations from Atomic's index and the live web.";
    }
    var toggle = $("setting-ai");
    if (toggle) {
      toggle.disabled = !state.configured;
      toggle.closest(".toggle")?.classList.toggle("ai-off", !state.configured);
    }
    var askBtns = document.querySelectorAll("[data-ask-ai]");
    askBtns.forEach(function (b) { b.hidden = !state.configured; });
  }

  // ---- rendering ---------------------------------------------------------
  function esc(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/\"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function renderMsg(role, html) {
    var box = $("ai-messages");
    if (!box) return null;
    var div = document.createElement("div");
    div.className = "ai-msg ai-msg-" + role;
    div.innerHTML = html;
    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
    return div;
  }

  function renderSources(sources, intoEl) {
    if (!sources || !sources.length || !intoEl) return;
    var host = function (u) { try { return new URL(u).hostname.replace(/^www\./, ""); } catch (e) { return u; } };
    var html = '<div class="ai-sources-title">Sources</div><ul class="ai-sources">';
    sources.forEach(function (s) {
      html += '<li><span class="ai-cite">[' + s.n + ']</span> ' +
        '<a href="/go?url=' + encodeURIComponent(s.url) + '" target="_top" rel="noreferrer noopener">' +
        esc(s.title || host(s.url)) + "</a>" +
        ' <span class="ai-engine">' + esc(s.engine || "") + "</span></li>";
    });
    html += "</ul>";
    intoEl.innerHTML = html;
  }

  // Inline [n] markers in the answer text become clickable citation chips.
  function linkifyCitations(text, sources) {
    var safe = esc(text);
    if (!sources || !sources.length) return safe;
    return safe.replace(/\[(\d+)\]/g, function (m, n) {
      var s = sources.find(function (x) { return String(x.n) === n; });
      if (!s) return m;
      return '<a class="ai-cite-chip" href="/go?url=' + encodeURIComponent(s.url) +
        '" target="_top" rel="noreferrer noopener" title="' + esc(s.title || s.url) + '">[' + n + "]</a>";
    });
  }

  // Simple markdown-ish rendering: bold, links, code, bullets.
  function mdLite(text) {
    var t = esc(text);
    t = t.replace(/```([\s\S]*?)```/g, function (m, code) { return "<pre><code>" + code + "</code></pre>"; });
    t = t.replace(/`([^`]+)`/g, "<code>$1</code>");
    t = t.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, function (m, label, url) {
      return '<a href="/go?url=' + encodeURIComponent(url) + '" target="_top" rel="noreferrer noopener">' + label + "</a>";
    });
    t = t.replace(/^- (.*)$/gm, "<li>$1</li>").replace(/(<li>[\s\S]*?<\/li>)/g, "<ul>$1</ul>");
    t = t.replace(/\n{2,}/g, "</p><p>").replace(/\n/g, "<br/>");
    return "<p>" + t + "</p>";
  }

  // ---- ask (SSE) ----------------------------------------------------------
  async function ask(question) {
    if (state.isGenerating) return;
    if (!state.configured) {
      openPanel();
      var st = $("ai-status");
      if (st) { st.dataset.custom = "1"; st.textContent = "Atomic AI is not configured on this server yet — the operator needs to set ZAI_API_KEY."; }
      return;
    }
    state.isGenerating = true;
    openPanel();
    var status = $("ai-status");
    var sendBtn = $("ai-send");
    if (status) { status.dataset.custom = "1"; status.textContent = "Searching Atomic's index, then thinking…"; }
    if (sendBtn) sendBtn.disabled = true;

    renderMsg("user", esc(question));
    var answerEl = renderMsg("assistant", '<div class="ai-streaming"><span class="loading"></span></div>');
    var sourcesEl = null;

    try {
      var res = await fetch("/api/ai/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          conversationId: state.conversationId || undefined,
          message: question,
          history: [],
        }),
      });

      if (!res.ok || !res.body) {
        var err = await res.json().catch(function () { return {}; });
        throw new Error(err.message || "AI request failed (" + res.status + ")");
      }

      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = "";
      var text = "";

      for (;;) {
        var chunk = await reader.read();
        if (chunk.done) break;
        buf += dec.decode(chunk.value, { stream: true });
        var parts = buf.split("\n\n");
        buf = parts.pop() || "";
        for (var i = 0; i < parts.length; i++) {
          var block = parts[i];
          var evMatch = block.match(/^event:\s*(\w+)/m);
          var dataMatch = block.match(/^data:\s*(.*)$/m);
          if (!evMatch || !dataMatch) continue;
          var ev = evMatch[1];
          var data;
          try { data = JSON.parse(dataMatch[1]); } catch (e) { continue; }

          if (ev === "meta") {
            state.conversationId = data.conversationId;
            rememberConversation(data.conversationId, question.slice(0, 60));
            if (data.sources && data.sources.length) {
              sourcesEl = renderMsg("sources", "");
              renderSources(data.sources, sourcesEl);
            }
          } else if (ev === "delta") {
            text += data.text || "";
            if (answerEl) {
              answerEl.innerHTML = '<div class="ai-answer-body">' + mdLite(text) + "</div>";
              boxScroll();
            }
            if (status) status.textContent = "Generating…";
          } else if (ev === "done") {
            if (answerEl) {
              answerEl.innerHTML =
                '<div class="ai-answer-body">' + linkifyCitations(text, data.sources) + "</div>" +
                (data.model ? '<div class="ai-model-line">model: ' + esc(data.model) + "</div>" : "");
            }
            if (status) status.textContent = "Ready.";
          } else if (ev === "error") {
            if (answerEl) answerEl.innerHTML = '<div class="ai-error">AI error: ' + esc(data.message || "unknown") + "</div>";
            if (status) status.textContent = "Error.";
          }
        }
      }
      if (!text) {
        if (answerEl) answerEl.innerHTML = '<div class="ai-error">(no answer returned)</div>';
        if (status) status.textContent = "No answer.";
      }
    } catch (err) {
      if (answerEl) answerEl.innerHTML = '<div class="ai-error">' + esc(err.message || "failed") + "</div>";
      if (status) status.textContent = "Error.";
    } finally {
      state.isGenerating = false;
      if (sendBtn) sendBtn.disabled = false;
      boxScroll();
    }
  }

  function boxScroll() {
    var box = $("ai-messages");
    if (box) box.scrollTop = box.scrollHeight;
  }

  // ---- conversations UI ------------------------------------------------------
  function renderConversationList() {
    var box = $("ai-conversations");
    if (!box) return;
    var list = myConversations();
    if (!list.length) { box.innerHTML = '<p class="hint">No conversations yet.</p>'; return; }
    box.innerHTML = list.map(function (c) {
      return '<div class="ai-conv" data-id="' + esc(c.id) + '">' +
        '<button type="button" class="ai-conv-open">' + esc(c.title || "Chat") + "</button>" +
        '<button type="button" class="ai-conv-del" title="Delete conversation" aria-label="Delete">×</button>' +
        "</div>";
    }).join("");
  }

  async function openConversation(id) {
    try {
      var r = await fetch("/api/ai/conversations/" + encodeURIComponent(id));
      if (!r.ok) { forgetConversation(id); renderConversationList(); return; }
      var conv = await r.json();
      state.conversationId = conv.id;
      rememberConversation(conv.id, conv.title);
      var box = $("ai-messages");
      if (box) box.innerHTML = "";
      (conv.messages || []).forEach(function (m) {
        if (m.role === "user") renderMsg("user", esc(m.content));
        else if (m.role === "assistant") {
          renderMsg("assistant", '<div class="ai-answer-body">' + mdLite(m.content) + "</div>");
          if (m.sources) {
            var src = renderMsg("sources", "");
            renderSources(m.sources, src);
          }
        }
      });
      boxScroll();
    } catch (e) {}
  }

  // ---- panel ------------------------------------------------------------------
  function openPanel() {
    var m = $("ai-modal");
    if (!m) return;
    m.hidden = false;
    document.documentElement.style.overflow = "hidden";
    renderConversationList();
    setTimeout(function () { $("ai-input")?.focus(); }, 50);
  }
  function closePanel() {
    var m = $("ai-modal");
    if (!m) return;
    m.hidden = true;
    document.documentElement.style.overflow = "";
  }
  function newConversation() {
    state.conversationId = null;
    try { localStorage.removeItem(KEY_CONV); } catch (e) {}
    var box = $("ai-messages");
    if (box) box.innerHTML = "";
    var st = $("ai-status");
    if (st) { st.dataset.custom = "1"; st.textContent = "New conversation — ask anything."; }
  }

  function hookSettingToggle() {
    var t = $("setting-ai");
    if (!t) return;
    t.checked = isEnabled();
    t.addEventListener("change", function () { setEnabled(!!t.checked); });
  }

  function hookFormAndClose() {
    var form = $("ai-form");
    if (form) {
      form.addEventListener("submit", function (e) {
        e.preventDefault();
        var input = $("ai-input");
        var q = (input?.value || "").trim();
        if (!q) return;
        input.value = "";
        ask(q);
      });
    }
    var modal = $("ai-modal");
    if (modal) {
      modal.addEventListener("click", function (e) {
        if (e.target === modal) closePanel();
        if (e.target.closest?.(".modal-close")) closePanel();
        var del = e.target.closest?.(".ai-conv-del");
        if (del) {
          var id = del.closest(".ai-conv")?.dataset.id;
          if (id) {
            fetch("/api/ai/conversations/" + encodeURIComponent(id), { method: "DELETE" })
              .catch(function () {});
            forgetConversation(id);
            renderConversationList();
          }
          return;
        }
        var open = e.target.closest?.(".ai-conv-open");
        if (open) {
          var cid = open.closest(".ai-conv")?.dataset.id;
          if (cid) openConversation(cid);
        }
      });
    }
    var newBtn = $("ai-new");
    if (newBtn) newBtn.addEventListener("click", newConversation);
  }

  document.addEventListener("DOMContentLoaded", function () {
    hookSettingToggle();
    hookFormAndClose();
    checkStatus();
    try { state.conversationId = localStorage.getItem(KEY_CONV) || null; } catch (e) {}
    // Any element with data-ask-ai opens the assistant panel.
    document.querySelectorAll("[data-ask-ai]").forEach(function (btn) {
      btn.addEventListener("click", function (e) {
        e.preventDefault();
        openPanel();
      });
      btn.hidden = false; // visibility refined once the status probe returns
    });
    checkStatus().then(function (ok) {
      document.querySelectorAll("[data-ask-ai]").forEach(function (b) { b.hidden = !ok; });
    });
  });

  // Public surface (cmdk.js + results renderer hook in).
  window.AtomicAI = {
    isEnabled: isEnabled,
    setEnabled: setEnabled,
    openPanel: openPanel,
    closePanel: closePanel,
    newConversation: newConversation,
    setResults: function (list) { state.currentResults = Array.isArray(list) ? list : []; },
    ask: ask,
    isConfigured: function () { return state.configured; },
  };
})();
