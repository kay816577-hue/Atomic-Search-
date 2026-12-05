# Deploying Atomic Search

## Render (free plan) — recommended path

1. Push this repo to GitHub, then in Render: **New → Blueprint**, point it at
   the repo. `render.yaml` defines the service with a health check on
   `/api/health`.
2. Set these env vars in the Render dashboard:
   - `ADMIN_TOKEN` — `openssl rand -hex 24` (enables the admin API)
   - `ZAI_API_KEY` — optional, enables Atomic AI
   - `VIRUSTOTAL_API_KEY` — optional, enables safety verdicts
   - `GH_INDEX_PAT` — optional; a GitHub **fine-grained** token with
     **contents:write on this repo only**, so the SQLite index snapshot
     survives free-tier restarts (restores on boot, pushes every few minutes)
3. `TRUSTED_PROXY=1` (already set in render.yaml) is important on Render —
   otherwise rate limiting falls back to one shared bucket.
4. `RENDER_KEEPALIVE=1` (default in render.yaml) self-pings `/api/health`
   every 10 min so the free service doesn't spin down after 15 idle minutes.

### Free-plan speed profile (measured on the reference sandbox)

| Operation | Latency |
|---|---|
| Boot → healthy | ~1–2 s (npm deps prebuilt, no external services at boot) |
| `/api/health` | p50 0.9 ms |
| Search, warm cache | p50 **6 ms** |
| Search, cold (10 providers, live) | p50 ≈ 1.4 s, worst ≈ 4.3 s (hard 3 s budget + 1.2 s eager-crawl overlap) |
| Page weight (first search response) | ~28 KB gzipped (was ~122 KB) |

## Docker

```bash
docker compose up -d --build     # http://localhost:3000
```

- Non-root container, `/data` volume for `atomic.db`, built-in HEALTHCHECK.
- Or plain `docker run`: mount a volume at `/data`, publish `PORT`.

## Bare VPS

```bash
npm install
DATA_DIR=/var/lib/atomic PORT=3000 node server.js   # systemd unit recommended
```

## Index persistence options

| Mode | Config | Behaviour |
|---|---|---|
| Volume | mount `DATA_DIR` | Plain local persistence |
| GitHub branch | `GH_INDEX_PAT`, `GH_INDEX_REPO`, `GH_INDEX_BRANCH` | Snapshot restore at boot + periodic push (Render free tier has no disk) |
| Neither | — | Index rebuilds organically from searches + seeds |

Old databases (v1–v3 schema) are migrated in place on first boot.

## AI setup

Any OpenAI-compatible chat endpoint works:

```bash
ZAI_API_KEY=...            # https://api.z.ai/api/paas/v4 (GLM)
# or
OPENAI_API_KEY=...
OPENAI_API_BASE=https://api.z.ai/api/paas/v4
ATOMIC_AI_MODEL=glm-5.2
```

Without keys, `/api/ai/status` reports `configured:false` and the UI hides
the assistant — answers are never faked. The model name degrades gracefully
through real GLM models (`glm-4.6`, `glm-4.5-air`, `glm-4-flash`) if the
endpoint rejects the configured name.

## Operations runbook

```bash
# Index counters (real numbers, never faked)
curl -s $URL/api/stats | jq

# Force a snapshot push
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $URL/api/admin/push-index

# Prune junk pages (error walls, thin bodies, dead queue rows)
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $URL/api/admin/prune-index

# Wipe the index (cache + submissions survive)
curl -s -X POST -H "Authorization: Bearer $ADMIN_TOKEN" $URL/api/admin/clear-index
```

Graceful shutdown: SIGTERM closes the HTTP server and stops the crawler;
SQLite WAL keeps every committed page. Kubernetes/Compose restarts are safe.

## Smoke-testing a deployment

```bash
npm run smoke          # boots a second instance locally and runs 18 checks
```

Checks cover: health/ready, favicon.ico + favicon.svg content types, strict
CSP + security headers, search shape, stats truthfulness, submit validation,
image-relay SSRF guards, favicon relay validation, AI status/chat behaviour,
admin auth, NSFW refusal, v1 attribution and the storage round-trip.
