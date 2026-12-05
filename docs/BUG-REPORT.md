# Bug Report — Atomic Search v5 rebuild

Every finding below was **reproduced against the deployed repo state**
(commit `ef530a0`, the "v4 production rebuild" push) and then fixed in this
tree. Severity classes: P0 = broken/dead, SEC = security, P1 = degraded,
P2 = hygiene. Verification notes at the bottom.

## P0 — the app could not boot

| # | Bug | Evidence | Fix |
|---|-----|----------|-----|
| B-1 | `src/crawler.js` line 4 contains `Session import { parseHTML } …` — invalid JavaScript; the module could not parse, so `server.js` (which imports it) crashed on boot | `node --check src/crawler.js` → SyntaxError | Full rewrite of `src/crawler.js` |
| B-2 | Same file: duplicated `isSafeUrl`/`isNsfw` imports, duplicated `let running`, and `getDb()` called **at import time** (DB writes before snapshot restore) | file inspection | Lazy `getDb()`, single import block |
| B-3 | `src/storage.js` did not export the 11 functions `app.js`/`crawler.js` import (`searchPages`, `addSubmission`, `enqueueCrawl`, `stats`, `pruneIndex`, `clearIndex`, `insertPage`, `nextCrawlTask`, `dropFromQueue`, `recordCrawlFailure`, `reenqueueStale`) — ESM named-import mismatch crashed boot even without B-1 | static import/export analysis (`scripts/check-syntax.mjs`) | Complete storage rewrite with the full API surface |
| B-4 | `package.json` had `postinstall: npm rebuild better-sqlite3 --build-from-source` → `npm install` fails on any machine without a full native toolchain (verified failing in a clean environment), which kills the Render build before the app ever starts; `engines: 18.x` also contradicted the v4 docs | failed npm install output | Modern deps, prebuilt binaries, postinstall removed, `node >= 20` |
| B-5 | Old-schema databases: restored GitHub snapshots carry the v1 `crawl_queue(url, added_at, attempts, next_attempt_at)` shape; the new schema's `CREATE INDEX … (available_at, …)` then fails → the original error is swallowed by the init latch and every later call dies with "sqlite unavailable" | reproduced: restored 59 MB snapshot from the data branch, boot crashed | `migrate(db)` in storage.js upgrades `pages`/`crawl_queue` in place |
| B-6 | Crawler transaction logic opened `BEGIN TRANSACTION`, then ran network fetches **inside** it, committing every 1000 pages — crash/scale-up between commits left a stale open transaction (WAL starvation, SIGTERM data loss) | code inspection | Removed: each page write is its own implicit transaction (WAL + synchronous=NORMAL) |
| B-7 | `stats()` bound a SQL placeholder without a parameter (`WHERE available_at <= ?`) — the crawler's `seedIfEmpty` threw `Too few parameter values were provided` and the process exited via the uncaught-exception handler | smoke run log | Fixed; smoke suite now asserts the whole surface |

## SEC — security

| # | Bug | Evidence | Fix |
|---|-----|----------|-----|
| S-1 | **Hard-coded VirusTotal API key in source** (`src/safety.js` shipped a 64-hex key as an env fallback) in a public repo | `grep -o "[a-f0-9]\{64\}" src/safety.js` | Env-only; the key must be **rotated** — it is burned. A static check now fails the build on any `process.env.X || "<32+ hex>"` pattern |
| S-2 | Admin endpoints (`/api/admin/prune-index`, `clear-index`, `push-index`) were **unauthenticated** — anyone could wipe the index | route inspection | `ADMIN_TOKEN` bearer auth, constant-time compare; unset token ⇒ 503 |
| S-3 | CSP allowed third-party image origins (`https://www.google.com https://*.gstatic.com https://*.googleusercontent.com`) — and the old frontend loaded Bing/DDG/Wikimedia images **directly**, which the CSP silently blocked (the "broken images" symptom) while favicon chips leaked the user's IP to Google's favicon service | CSP header + frontend `img` srcs | `/api/img` + `/api/favicon` relays (SSRF-guarded: scheme check, `isSafeUrl`, image-only content-type, 3 MB cap, 5 s timeout, rate limit); CSP now `img-src 'self' data:` with zero third-party origins |
| S-4 | Corrupted CI (`branches: ain]` — invalid YAML in both `ci.yml` and `deploy.yml`) meant **no CI ever ran**, so all of the above shipped unnoticed | YAML parse | Working `ci.yml`: install → icon regen → syntax/import check → 18-check live smoke |

## P1 — user-visible breakage

| # | Bug | Symptom | Fix |
|---|-----|---------|-----|
| U-1 | Favicon: with the old boot crash (B-1/B-4) nothing was served at all; additionally unknown assets fell through to `index.html` HTML responses | broken tab icon | Static-first serving; extension-bearing paths 404 instead of returning the app shell; real `.ico` + `.svg` + PNG + manifest set generated (`scripts/make-icons.py`) |
| U-2 | Image relay: result thumbnails, Wikipedia preview thumbs and the whole Images tab requested raw third-party URLs | empty image grid, console `Refused to load` errors | Frontend `imgSrc()` helper routes every external image through `/api/img` (verified in a real browser: 35/35 image cards load via the relay) |
| U-3 | Meta-search waited on `Promise.allSettled` of all providers × pages (each up to 8 s) — p95 over 10 s measured | very slow first search | 3 s hard provider budget (env-tunable), instant answers parallelised, eager-crawl budget 2.5 s → 1.2 s: cold p50 3.34 s → **1.36 s**, p95 10.0 s → **4.2 s**, warm cache 6 ms |
| U-4 | AI panel loaded `@xenova/transformers` from jsdelivr **inside a CSP `script-src 'self'` page** — the dynamic import was silently blocked; the panel could never work | dead "Ask AI" flow | Server-side Atomic AI (`src/ai.js` + `public/js/ai.js` rewrite): SSE streaming, [n] citations, conversations; no third-party JS |
| U-5 | Duplicate `/go` route (registered twice; the first, half-translated Dutch version won) | wrong interstitial | Kept the full English interstitial only |
| U-6 | `Cache-Control: no-store` was stamped over static assets, defeating caching | slower repeat visits | Explicit Cache-Control wins for `/css/*`, `/js/*`, versioned assets; index.html stays `no-store` |
| U-7 | In-browser AI suggestion in cmdk referenced `window.AtomicAI.isEnabled()` against a model that could never load | command palette noise | Aligned with the new server-backed module |

## P2 — hygiene

| # | Issue | Fix |
|---|-------|-----|
| H-1 | `package.json` (v1.0.0) and `package-lock.json` (v2.0.0) disagreed | lockfile regenerated against the v5 package.json |
| H-2 | Dead v4 stack (`src/db`, `src/index`, `src/queue`, `src/search`, `src/crawler/*`, `src/ai/*`, worker.js, Vercel/CF adapters) imported packages (`pg`, `bullmq`, `ioredis`) that were never dependencies — unbootable code shipped as if production | removed from the repo; the shipped architecture is the one that actually runs (single-container SQLite) |
| H-3 | `vercel.json`/`wrangler.toml`/deploy.yml promised Vercel/Cloudflare targets that couldn't work (native better-sqlite3) | removed; Node/Docker/Render are the documented targets |
| H-4 | Test suite (`tests/`) exercised the dead stack with `node:test` but no `test` script existed | replaced by `scripts/check-syntax.mjs` (syntax + import/export resolution + secret scan) and `scripts/smoke.mjs` (real boot, 18 endpoint/storage checks, adaptive to AI availability) |
| H-5 | Per-page `console.log("[CRAWLER] Indexed: …")` spam | 10-minute summary logging instead |

## Verification

- `npm run check` — 20 files: syntax, every local import resolves, every
  named import exists, no leftover markers, no hard-coded key fallbacks.
- `npm run smoke` — 18/18 green: boot, health/ready, favicon.ico (real ICO
  magic bytes) + favicon.svg, strict CSP, 404 for missing assets, cache
  headers, search shape, stats, submit validation, image-relay SSRF guards,
  favicon relay, AI status/chat (live against GLM when available), admin
  auth, NSFW refusal, v1 attribution, storage round-trip.
- Browser (Playwright/Chromium, real page): 29 results with relayed favicon
  chips, AI answer streamed with `model: glm-5.2` line, images tab 35/35
  cards loaded through the relay, mobile 390 px overflow-free.
- Crawling verified live: index grew 0 → 446 pages during the session with
  robots.txt gating and a queue cap holding at 5,000.
