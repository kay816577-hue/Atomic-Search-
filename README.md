# Atomic Search v5 — "Warp"

A privacy-first search engine with its own growing anonymous index. One
search box, a premium multi-theme UI, zero tracking, **zero external
services** — the whole stack is one Node process.

```
   Browser ──► Atomic (Hono, single container)
                 ├─ Meta-search: Startpage · Brave · Bing · DuckDuckGo ·
                 │  Wikipedia · Hacker News · Reddit · SearXNG · Marginalia
                 │  (parallel, 3s hard budget, circuit-breaker cooldowns)
                 ├─ Own index: SQLite (FTS5) ← self-growing crawler
                 │  (robots.txt aware, per-host politeness, backoff queue)
                 ├─ Image + favicon relays (/api/img, /api/favicon)
                 │  → the browser never talks to third-party hosts
                 ├─ Atomic AI (optional): GLM via OpenAI-compatible API or
                 │  z-ai-web-dev-sdk — streaming answers with [n] citations
                 └─ Persistence: GitHub data-branch snapshot (free-tier safe)
```

## What's new in v5

| Area | Change |
|---|---|
| **Boot crash** | Fixed: missing `storage.js` exports, invalid crawler syntax, import-time DB init. The app now boots and boots **fast**. |
| **Schema migration** | Old v1–v3 databases (incl. restored GitHub snapshots) are upgraded in place — `crawl_queue`/`pages` migrate automatically. |
| **Favicon** | Full icon set: crisp `favicon.svg`, real `favicon.ico` (16/32/48/64), `apple-touch-icon`, PWA `site.webmanifest`. Verified served with correct content types. |
| **Image relay** | New `/api/img?url=` + `/api/favicon?host=` endpoints: SSRF-guarded, image-only, 3 MB cap, cached. The frontend routes **every** third-party image through them, so the CSP is `img-src 'self' data:` and image hosts never see users' IPs. |
| **Atomic AI** | Server-side GLM assistant (SSE streaming, real `[n]` citations, conversation history, deletable). Env-gated: `ZAI_API_KEY` or an OpenAI-compatible endpoint — never fabricated sources. |
| **Security** | Hard-coded VirusTotal key removed from source (env-only now), admin API authenticated (`ADMIN_TOKEN`, 401/503 semantics), CSP tightened to zero third-party origins, `COOP/CORP/Origin-Agent-Cluster` headers, rate limits on every relay. |
| **Speed** | gzip everywhere, 3 s hard provider budget (search p50 **1.4 s cold / 6 ms warm-cache**), parallel instant answers, 1.2 s eager-crawl budget, prebuilt SQLite, optional keepalive (`RENDER_KEEPALIVE=1`). |
| **UI** | New `premium.css` design system: glass topbar, animated hero, refined result cards, masonry image grid, AI panel, reduced-motion support. 56 themes still work. |
| **Hygiene** | Broken CI YAML fixed (`branches: ain]` → real pipeline), dead v4 PG/Typesense/Redis stack removed from the boot path, no secrets in source, `npm test` = syntax + 18-check live smoke suite. |

## Quick start

```bash
npm install
npm start            # http://localhost:3000
npm test             # static check + live smoke suite
```

Docker:

```bash
docker compose up -d --build
```

Render (free plan): the repo ships `render.yaml` — create a **Blueprint**
deployment and set `ADMIN_TOKEN` (+ optional `ZAI_API_KEY`,
`VIRUSTOTAL_API_KEY`, `GH_INDEX_PAT`). See `docs/DEPLOYMENT.md`.

## Configuration

Everything is env-driven; copy `.env.example`. Highlights:

| Var | Default | Purpose |
|---|---|---|
| `PORT` | `10000` | HTTP port (Render sets it) |
| `DATA_DIR` | `.` | Where `atomic.db` lives |
| `TRUSTED_PROXY` | `0` | Trust `x-forwarded-for` for rate limits (set `1` on Render) |
| `ADMIN_TOKEN` | unset | Enables `/api/admin/*` (unset = endpoints answer 503) |
| `VIRUSTOTAL_API_KEY` | unset | URL/file safety verdicts (unset = "unscanned") |
| `ZAI_API_KEY` / `OPENAI_API_BASE` | unset | Atomic AI backend (OpenAI-compatible) |
| `ATOMIC_AI_MODEL` | `glm-5.2` | Model name (falls back through real GLM models) |
| `GH_INDEX_PAT` + `GH_INDEX_REPO` + `GH_INDEX_BRANCH` | unset | GitHub snapshot persistence |
| `RENDER_KEEPALIVE` | `0` | `1` = self-ping to dodge free-tier spin-down |
| `PROVIDER_TIMEOUT_MS` | `3000` | Hard meta-search budget per query |
| `CRAWL_CONCURRENCY` / `CRAWL_INTERVAL_MS` | `2` / `1500` | Crawler pacing |

## Privacy model

- No accounts, no cookies, no query logging, no click logging.
- Rate limiting uses a **non-reversible hash** of the client IP, kept in
  memory only.
- All third-party images (thumbnails, favicons) load through the server
  relay — image hosts never see the user.
- AI chats live under a random conversation id held by the client and are
  deletable via the panel; nothing is logged server-side.

## API surface

```
GET  /api/health              liveness (microseconds, no DB)
GET  /api/ready               DB probe
GET  /api/search?q=&page=     meta + own-index fusion, related, did-you-mean
GET  /api/images?q=           image search
GET  /api/img?url=            image relay (SSRF-guarded)
GET  /api/favicon?host=       favicon relay
GET  /api/stats               real index counters
POST /api/submit              suggest a URL to the crawler
GET  /api/safety?url=         VirusTotal verdict
POST /api/safety/batch        up to 20 verdicts at once
POST /api/scan/url|file|upload  download/file scanning
GET  /api/ai/status           AI availability (no secrets)
POST /api/ai/chat             SSE stream: meta → delta* → done
GET/DELETE /api/ai/conversations/:id
POST /api/admin/prune-index   auth: Bearer $ADMIN_TOKEN
POST /api/admin/clear-index   auth
POST /api/admin/push-index    auth (force snapshot)
GET  /api/v1/*                CORS-open public mirror with attribution
```

## Repo layout

```
server.js            boot: restore → static → HTTP → crawler → keepalive
src/app.js           all HTTP routes (Hono)
src/storage.js       SQLite layer: pages, FTS5, queue, cache, AI chats + migrations
src/crawler.js       robots-aware polite crawler
src/aggregator.js    meta-search + ranking fusion + provider budget
src/ai.js            Atomic AI (RAG + SSE + citations)
src/proxy.js         anonymising /proxy (safe view)
src/safety.js        VirusTotal (env key only)
src/images.js        image meta-search
src/git_sync.js      GitHub data-branch snapshot/restore
public/              frontend (index.html, tools.html, 9 JS modules, 5 CSS layers)
scripts/             check-syntax.mjs · smoke.mjs · make-icons.py · refresh-blocklists.mjs
docs/                DEPLOYMENT.md · BUG-REPORT.md · FINAL-REPORT-v5.md
```

Icons (`favicon.ico`, `icon-192.png`, `icon-512.png`,
`apple-touch-icon.png`) are generated by `scripts/make-icons.py` — CI
regenerates them on every run; locally: `python3 scripts/make-icons.py`
(requires Pillow).

## License

MIT — UCX Industry project, founded 2023 by Kayan Erkama.
