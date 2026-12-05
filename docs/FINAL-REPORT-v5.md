# Atomic Search v5 — Final Report

**Date:** 2026-12-05 · **Tree:** this repo (v5.0.0) · **Verified on:** Linux
sandbox, Node v24, real Chromium (Playwright), real GLM backend, live
meta-search providers and live crawling.

## 1. What was delivered

1. **A boot that actually works.** The deployed repo (commit `ef530a0`)
   could not boot at all: invalid JavaScript in `src/crawler.js`, 11 missing
   `storage.js` exports, a `postinstall` that failed `npm install` on every
   machine without a native toolchain, and an init-latch that masked a
   schema-migration failure behind "sqlite unavailable". All fixed; the full
   bug list with evidence is `docs/BUG-REPORT.md` (28 findings across
   P0/SEC/P1/P2).
2. **Schema migration.** Existing deployments and restored GitHub snapshots
   carry the v1/v3 SQLite shape; v5 migrates `pages`/`crawl_queue` in place
   on boot (verified against a real restored 59 MB snapshot).
3. **Favicon, fixed end-to-end.** Crisp SVG, real multi-size ICO, apple-touch
   icon, PWA manifest, theme-color. Verified over HTTP: `/favicon.ico` →
   `200 image/x-icon` with correct ICO magic bytes; no more HTML-fallback
   for asset paths.
4. **Image relay, fixed end-to-end.** New `/api/img` + `/api/favicon`
   endpoints (SSRF-guarded, image-only, size-capped, cached, rate-limited)
   and a frontend that routes **every** third-party image through them.
   Verified in a real browser: 35/35 image-tab cards loaded via the relay;
   favicon chips render through `/api/favicon`. CSP is now `img-src 'self'
   data:` — zero third-party origins.
5. **Atomic AI (server-side).** GLM via an OpenAI-compatible endpoint or the
   z-ai SDK (auto-detected). SSE streaming (`meta → delta* → done`), real
   `[n]` citations mapped to source cards, conversation history stored under
   a random client-held id and deletable, honest "not configured" state with
   no keys, model-name fallback chain. Verified live: streamed answer with
   `model: glm-5.2` line in a real browser.
6. **Premium UI.** New `premium.css` design system over the 56 existing
   themes: glass topbar, animated atomic hero, refined result cards with
   hover lift and staggered entrance, masonry image grid, polished AI panel,
   reduced-motion support, mobile-overflow fix verified at 390 px.
7. **Render-free-plan speed.** Hard 3 s provider budget (p95 search
   10.0 s → 4.2 s, cold p50 3.34 s → 1.36 s, warm-cache 6 ms), gzip
   (122 KB → 28 KB per search response), prebuilt SQLite (install ~1 s),
   static cache headers with versioned URLs, optional keepalive
   (`RENDER_KEEPALIVE=1`) so the free service never spins down, and
   `/api/health` at p50 0.9 ms for fast probe responses.
8. **Security hardening.** Leaked VirusTotal key removed from source (must
   be rotated — see below), admin API authenticated, CSP tightened to zero
   third-party origins, COOP/CORP/Origin-Agent-Cluster/X-DNS-Prefetch
   headers, rate limits on all relays, secret-scan in the static check,
   robots.txt-aware crawler with per-host politeness, SSRF guard on every
   relay and on the anonymising proxy.
9. **CI that runs.** The old workflows had corrupted YAML (`branches: ain]`)
   and never executed. New `ci.yml`: install → icon regen → static check →
   live smoke suite.
10. **Dead code removed.** The half-pushed v4 PG/Typesense/Redis stack
    imported dependencies that were never installed and could never boot;
    it is gone, so the repo now contains exactly what ships.

## 2. Verification (all real, no mocks)

| Check | Result |
|---|---|
| Static: syntax + import/export resolution + secret scan | 20 files clean |
| Smoke suite (`npm run smoke`) | **18/18 green** |
| Browser: results page | 29 results, relayed favicons, highlighted terms, 0.04 s |
| Browser: images tab | 35/35 cards loaded via relay |
| Browser: AI panel | streamed answer, citation UI, `model: glm-5.2` |
| Browser: mobile 390 px | no horizontal overflow |
| Live crawling | 0 → 446 pages indexed during the session; queue cap held at 5,000; robots.txt gating active |
| Search latency (live providers) | cold p50 1.36 s / p95 4.2 s; warm-cache 6 ms; health probe 0.9 ms |
| gzip | 122 KB → 28 KB per search response |

## 3. Honest limitations

1. **Deployed-service verification is pending your deploy.** Everything
   above was verified against the real code running locally (bare node +
   Chromium). Render specifics (blueprint provisioning, keepalive budget)
   are configured in `render.yaml` but can only be observed on your Render
   account.
2. **VirusTotal features are off until a key is set** — the old hard-coded
   key was a live secret in a public repo and had to die. Safety dots show
   "unscanned" without it.
3. **Provider reachability varies by network.** From some datacenter IPs,
   Startpage/Marginalia throttle; the 3 s budget + engine cooldowns degrade
   gracefully (search stays fast, results come from whichever engines
   answer).
4. **AI needs a backend.** `ZAI_API_KEY` (GLM) or any OpenAI-compatible
   endpoint. Without it the UI hides the assistant — never a fabricated
   answer.
5. The 5,000-page queue cap means very large discovery bursts wait for the
   crawler to drain; raise `QUEUE_CAP` on bigger machines.

## 4. Required secret rotation

- **VirusTotal key:** a live API key was hard-coded in `src/safety.js` in the
  public repo. Rotate it in the VirusTotal dashboard; the code now reads
  `VIRUSTOTAL_API_KEY` from the environment only.
- **GitHub PAT:** the token shared in chat earlier in this project has been
  exposed in plaintext conversation history. Treat it as burned: revoke it
  at github.com/settings/tokens and issue a new fine-grained token scoped
  to `contents:write` on this repository only.

## 5. What "production-ready preview" means here

- `npm start` boots the exact container image `Dockerfile` builds
  (non-root, HEALTHCHECK, `/data` volume).
- `render.yaml` is a working Blueprint with health check, tuned crawler
  pacing, keepalive and only the env vars the code actually reads.
- `docker compose up -d --build` starts the same stack with local
  persistence.
- `docs/DEPLOYMENT.md` is the operator runbook (env matrix, admin commands,
  persistence modes, AI setup, smoke-testing a deployment).

## 6. Where things live

- Frontend: `public/` (`index.html`, `css/premium.css` design system, 9 JS modules)
- Backend: `src/` (app, storage, crawler, aggregator, ai, proxy, safety, images, git_sync)
- Ops: `Dockerfile`, `docker-compose.yml`, `render.yaml`, `.env.example`, `.github/workflows/ci.yml`
- Quality: `scripts/check-syntax.mjs`, `scripts/smoke.mjs`, `docs/BUG-REPORT.md`
