# Atomic Search — Production Deployment

## Contents
1. [Docker Compose (recommended)](#1-docker-compose)
2. [Single VPS without Docker](#2-single-vps)
3. [Scaling to millions of pages](#3-million-page-deployments)
4. [Environment variables](#4-environment-variables)
5. [Operations runbook](#5-operations-runbook)
6. [Upgrading & migrating data](#6-upgrading)

---

## 1. Docker Compose

```bash
git clone https://github.com/kay816577-hue/Atomic-Search-.git
cd Atomic-Search-
cp .env.example .env
```

Minimum edits to `.env`:

```ini
PGPASSWORD=<strong password>
TYPESENSE_API_KEY=<random 32+ chars>
ADMIN_TOKEN=<random 32+ chars>     # admin API is DISABLED until this is set
```

Start and verify:

```bash
docker compose up -d
docker compose ps                  # app, worker, postgres, typesense, redis, backup
curl -s localhost:3000/api/ready   # {"ready":true,...} once PG+Typesense are up
curl -s localhost:3000/api/health  # component status
```

What you get:

| Service | Purpose | Persistence |
|---|---|---|
| `app` | HTTP API, frontend, crawler, connector flush loop | `app-data` volume (backups) |
| `worker` | dedicated crawl workers (scale: `docker compose up -d --scale worker=3`) | — |
| `postgres` | the index (source of truth), migrations on boot | `pgdata` volume |
| `typesense` | full-text search index | `tsdata` volume |
| `redis` | BullMQ queues + search cache | `redisdata` volume |
| `backup` | `pg_dump` every 6h + retention | `app-data` volume → `./data` bind |

On a single box the `app` service crawls on its own (it attaches a BullMQ
worker). To dedicate crawling to workers only, set `CRAWLER_ENABLED=0` for the
`app` service in `docker-compose.yml`.

**Restoring:** `node scripts/restore.mjs data/backups/<file>.dump && npm run reindex`.

---

## 2. Single VPS (no Docker)

Requirements: Node 22+, PostgreSQL 14+, Redis 7+ (optional), Typesense 26+.

```bash
# PostgreSQL
sudo -u postgres createdb atomic
sudo -u postgres createuser atomic -P

# Typesense
mkdir -p /var/lib/typesense && ./typesense-server \
  --data-dir=/var/lib/typesense --api-key=<KEY> &

# Redis (optional — without it the crawler runs in direct mode)
redis-server --daemonize yes

# Atomic
npm install --omit=dev
cp .env.example .env  # point PGHOST, TYPESENSE_*, REDIS_URL at your services
npm start
```

Run under systemd (example):

```ini
[Unit]
Description=Atomic Search
After=network.target postgresql.service

[Service]
WorkingDirectory=/opt/atomic
EnvironmentFile=/opt/atomic/.env
ExecStart=/usr/bin/node server.js
Restart=always
User=atomic

[Install]
WantedBy=multi-user.target
```

Add a `worker.service` with `ExecStart=/usr/bin/node worker.js` on any machine
that should share the crawl load — the PostgreSQL frontier hands out
disjoint work batches.

---

## 3. Million-page deployments

Hardware that the stack is tuned for (and benchmarked against — see
`benchmark-results.md`):

| Corpus | Suggested node | PostgreSQL | Typesense RAM |
|---|---|---|---|
| 100k pages | 2 vCPU / 4GB | defaults | 1GB (`TYPESENSE_MEMORY=1024m`) |
| 500k pages | 4 vCPU / 8GB | defaults + 8GB disk | 2GB |
| 1–2M pages | 8 vCPU / 16GB | `shared_buffers=2GB`, 40GB+ disk | 4–6GB |

Knobs:

```ini
TYPESENSE_MAX_TEXT_CHARS=6000    # RAM per document (full text stays in PG)
PGPOOL_MAX=40                    # more workers → more connections
CRAWLER_CONCURRENCY=16           # fetch/extract parallelism per worker
WORKER_REPLICAS=4                # docker compose worker scale
TYPESENSE_MEMORY=4096m           # typesense container
```

Sizing rule of thumb: Typesense RAM ≈ documents × (title + description +
`TYPESENSE_MAX_TEXT_CHARS` average fill) × 1.6. The connector reads pages in
batches of 500–1000; a full 1M-document reindex runs at the rates recorded in
`benchmark-results.md` on the reference machine.

---

## 4. Environment variables

Complete reference lives in [`.env.example`](../.env.example). Critical ones:

| Variable | Meaning |
|---|---|
| `PGHOST/PGPORT/PGDATABASE/PGUSER/PGPASSWORD` | PostgreSQL (required) |
| `TYPESENSE_HOST/PORT/API_KEY/COLLECTION` | search engine (required) |
| `REDIS_URL`, `QUEUE_DRIVER` | `auto` falls back to direct crawl mode without Redis |
| `ADMIN_TOKEN` | enables `/api/admin/*` (disabled while unset) |
| `ATOMIC_AI_MODEL` | GLM model id (`glm-5.2` default; swap versions freely) |
| `ZAI_BASE_URL` + `ZAI_API_KEY` | direct OpenAI-compatible GLM endpoint |
| `GOOGLE_API_KEY` + `GOOGLE_CSE_ID` | Google Programmable Search for Atomic AI |
| `CRAWLER_*` | politeness, timeouts, sizes, refresh interval, seeds |
| `EMBEDDINGS_ENABLED` | vector/semantic search (adds RAM per doc) |

Secrets are only read from the environment. v1's hard-coded VirusTotal key is
gone; `VIRUSTOTAL_API_KEY` is now optional.

---

## 5. Operations runbook

```bash
# Liveness / readiness
curl -s localhost:3000/api/live
curl -s localhost:3000/api/ready

# Real index statistics (never fabricated — PG + Typesense counts)
curl -s localhost:3000/api/stats | jq '.pages, .typesenseDocuments, .queue'

# Crawl/queue/connector detail (admin)
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/admin/stats | jq

# Consistency: PG vs Typesense drift
curl -s -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/admin/consistency

# Pause/resume crawling, retry dead letters
curl -XPOST -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/admin/crawler/pause
curl -XPOST -H "Authorization: Bearer $ADMIN_TOKEN" localhost:3000/api/admin/retry-dead

# Full Typesense rebuild from PostgreSQL
npm run reindex

# Backup / restore
node scripts/backup.mjs --label pre-upgrade
node scripts/restore.mjs data/backups/<file>.dump
```

Failure behavior (verified by integration tests):

- **Typesense down** → searches return a JSON error (never a 500 crash); the
  outbox retains every document; on return, pending work flushes automatically.
- **Redis down** → crawler switches to direct in-process mode (degraded, logged
  on `/api/health`); search cache falls back to L1 in-process.
- **PostgreSQL down** → `/api/ready` goes 503; app retries with backoff.

---

## 6. Upgrading

**From v1 (SQLite + GitHub snapshots):** v4 migrates automatically on first
boot — if a legacy `data/atomic.db` (or `data.db`) exists and PostgreSQL is
empty, every page is moved into PostgreSQL and queued for Typesense, and the
file is renamed `*.db.migrated`. GitHub snapshot sync is off by default
(`GH_INDEX_SYNC=0`); PostgreSQL volumes + backups replace it.

```bash
# Inspect first:
node scripts/migrate-sqlite.mjs --dry-run
```

**Between v4 versions:** `docker compose pull && docker compose up -d` —
migrations run on boot, data volumes persist, and a pre-upgrade backup is one
command away.
