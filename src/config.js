// src/config.js — centralised, validated environment configuration.
// Every module reads tunables from here so there is exactly one place where
// env vars are interpreted. Secrets never get a default value in code.

const bool = (v, dflt = false) => {
  if (v === undefined || v === null || v === "") return dflt;
  return ["1", "true", "yes", "on"].includes(String(v).toLowerCase());
};
const int = (v, dflt, { min = undefined, max = undefined } = {}) => {
  const n = Number(v);
  let out = Number.isFinite(n) ? Math.floor(n) : dflt;
  if (min !== undefined) out = Math.max(min, out);
  if (max !== undefined) out = Math.min(max, out);
  return out;
};
const str = (v, dflt = "") => (v === undefined || v === null || v === "" ? dflt : String(v));

function load() {
  const env = (typeof process !== "undefined" && process.env) || {};

  const config = {
    nodeEnv: str(env.NODE_ENV, "production"),
    isDev: str(env.NODE_ENV, "production") === "development",

    // ---- HTTP ----
    port: int(env.PORT, 3000, { min: 1, max: 65535 }),
    host: str(env.HOST, "0.0.0.0"),
    trustProxy: bool(env.TRUSTED_PROXY, false),

    // ---- PostgreSQL ----
    pg: {
      host: str(env.PGHOST, "127.0.0.1"),
      port: int(env.PGPORT, 5432, { min: 1, max: 65535 }),
      database: str(env.PGDATABASE, "atomic"),
      user: str(env.PGUSER, "atomic"),
      password: str(env.PGPASSWORD, ""),
      // Pool sizing: a few busy workers + the HTTP app. 2 CPUs ≈ 10 conns.
      max: int(env.PGPOOL_MAX, 20, { min: 2, max: 200 }),
      idleTimeoutMs: int(env.PG_IDLE_TIMEOUT_MS, 30000, { min: 1000 }),
      connTimeoutMs: int(env.PG_CONNECT_TIMEOUT_MS, 10000, { min: 1000 }),
      // Retry/backoff for transient outages (Round 2 failure simulation).
      maxReconnectRetries: int(env.PG_MAX_RETRIES, 12, { min: 0 }),
    },

    // ---- Redis / BullMQ ----
    redis: {
      url: str(env.REDIS_URL, "redis://127.0.0.1:6379"),
      keyPrefix: str(env.REDIS_KEY_PREFIX, "atomic:"),
      maxRetriesPerRequest: null, // BullMQ requirement: block forever on commands
      connectTimeoutMs: int(env.REDIS_CONNECT_TIMEOUT_MS, 10000, { min: 1000 }),
    },
    queue: {
      // When Redis is unavailable the crawler falls back to a direct
      // Postgres-frontier mode so crawling keeps working (degraded).
      driver: str(env.QUEUE_DRIVER, "auto"), // auto | bullmq | direct
      crawlConcurrency: int(env.CRAWLER_CONCURRENCY, 4, { min: 1, max: 64 }),
      dispatchBatch: int(env.CRAWLER_DISPATCH_BATCH, 25, { min: 1, max: 500 }),
      dispatchIntervalMs: int(env.CRAWLER_DISPATCH_INTERVAL_MS, 1500, { min: 100 }),
      maxAttempts: int(env.CRAWLER_MAX_ATTEMPTS, 3, { min: 1, max: 10 }),
      backoffBaseMs: int(env.CRAWLER_BACKOFF_BASE_MS, 30000, { min: 1000 }),
    },

    // ---- Typesense ----
    typesense: {
      host: str(env.TYPESENSE_HOST, "127.0.0.1"),
      port: int(env.TYPESENSE_PORT, 8108, { min: 1, max: 65535 }),
      protocol: str(env.TYPESENSE_PROTOCOL, "http"),
      apiKey: str(env.TYPESENSE_API_KEY, ""),
      collection: str(env.TYPESENSE_COLLECTION, "pages"),
      timeoutSeconds: int(env.TYPESENSE_TIMEOUT_SECONDS, 10, { min: 1, max: 120 }),
      // Max chars of extracted body text stored in the *search* index.
      // Full text always lives in PostgreSQL. Lower = less RAM per doc.
      maxTextFieldChars: int(env.TYPESENSE_MAX_TEXT_CHARS, 12000, { min: 500, max: 60000 }),
      // How many documents per /documents/import call.
      importBatchSize: int(env.TYPESENSE_IMPORT_BATCH, 500, { min: 10, max: 5000 }),
    },

    // ---- Crawler ----
    crawler: {
      enabled: bool(env.CRAWLER_ENABLED, true),
      // Politeness: per-host floor between two requests (robots.txt may raise it).
      perHostDelayMs: int(env.CRAWLER_PER_HOST_DELAY_MS, 1000, { min: 100, max: 60000 }),
      perHostConcurrency: int(env.CRAWLER_PER_HOST_CONCURRENCY, 1, { min: 1, max: 8 }),
      fetchTimeoutMs: int(env.CRAWLER_FETCH_TIMEOUT_MS, 15000, { min: 1000, max: 60000 }),
      maxHtmlBytes: int(env.CRAWLER_MAX_HTML_BYTES, 2_500_000, { min: 50_000, max: 20_000_000 }),
      maxTextChars: int(env.CRAWLER_MAX_TEXT_CHARS, 200_000, { min: 1000, max: 2_000_000 }),
      minTextChars: int(env.CRAWLER_MIN_TEXT_CHARS, 140, { min: 0, max: 100000 }),
      maxDepth: int(env.CRAWLER_MAX_DEPTH, 12, { min: 1, max: 100 }),
      linksPerPage: int(env.CRAWLER_LINKS_PER_PAGE, 120, { min: 0, max: 1000 }),
      maxAttempts: int(env.CRAWLER_MAX_ATTEMPTS, 3, { min: 1, max: 10 }),
      // Stale-page re-crawl sweep.
      refreshDays: int(env.CRAWLER_REFRESH_DAYS, 30, { min: 1, max: 365 }),
      refreshBatch: int(env.CRAWLER_REFRESH_BATCH, 200, { min: 1, max: 10000 }),
      refreshIntervalHours: int(env.CRAWLER_REFRESH_INTERVAL_H, 6, { min: 1, max: 168 }),
      // Per-domain caps: a domain can never occupy more than N queue slots
      // and N indexed pages? (indexed caps disabled by default — millions).
      maxQueuePerDomain: int(env.CRAWLER_MAX_QUEUE_PER_DOMAIN, 5000, { min: 10, max: 1_000_000 }),
      robotsTtlHours: int(env.CRAWLER_ROBOTS_TTL_H, 24, { min: 1, max: 168 }),
      userAgentToken: str(env.CRAWLER_UA_TOKEN, "AtomicSearch"),
      userAgent: str(
        env.CRAWLER_USER_AGENT,
        "Mozilla/5.0 (compatible; AtomicSearchBot/4.0; +https://github.com/kay816577-hue/Atomic-Search-)"
      ),
      // Optional discovery sources.
      seedUrls: str(env.SEED_URLS, "https://en.wikipedia.org/wiki/Main_Page,https://developer.mozilla.org/en-US/,https://news.ycombinator.com/,https://www.wikipedia.org/,https://www.w3.org/")
        .split(",").map((s) => s.trim()).filter(Boolean),
      sitemapDiscovery: bool(env.CRAWLER_SITEMAP_DISCOVERY, true),
      feedDiscovery: bool(env.CRAWLER_FEED_DISCOVERY, true),
      commonCrawlEnabled: bool(env.COMMON_CRAWL_ENABLED, false),
      commonCrawlIndex: str(env.COMMON_CRAWL_INDEX, "CC-MAIN-2024-30"),
      commonCrawlEndpoint: str(env.COMMON_CRAWL_ENDPOINT, "https://index.commoncrawl.org/"),
      // Trusted discovery sources for link fan-out ("anyone can submit" is
      // rate-limited separately). Remote discovery URLs fetched on schedule.
      trustedDiscoveryUrls: str(env.TRUSTED_DISCOVERY_URLS, "").split(",").map((s) => s.trim()).filter(Boolean),
      enqueuePerSubmit: int(env.CRAWLER_ENQUEUE_PER_SUBMIT, 200, { min: 0, max: 1000 }),
    },

    // ---- Search ----
    search: {
      cacheTtlSeconds: int(env.SEARCH_CACHE_TTL_SECONDS, 600, { min: 0, max: 86400 }),
      // L1 in-process cache (small, hot queries) in front of Redis.
      l1MaxEntries: int(env.SEARCH_L1_MAX_ENTRIES, 512, { min: 10, max: 100000 }),
      defaultPerPage: int(env.SEARCH_PER_PAGE, 20, { min: 5, max: 100 }),
      maxHitsCap: int(env.SEARCH_MAX_HITS_CAP, 1000, { min: 100, max: 10000 }),
      candidatesPerQuery: int(env.SEARCH_CANDIDATES, 250, { min: 50, max: 1000 }),
      // Meta providers merged by default (can be disabled per request or env).
      providersEnabled: bool(env.META_PROVIDERS_ENABLED, true),
      // HARD budget for the provider merge: the local index answers
      // immediately; external results only enrich the response when they
      // arrive within this window.
      providerTimeoutMs: int(env.PROVIDER_TIMEOUT_MS, 3500, { min: 500, max: 30000 }),
      pagesPerEngine: int(env.PROVIDER_PAGES_PER_ENGINE, 2, { min: 1, max: 5 }),
    },

    // ---- Ranking weights (configurable via env, documented in README) ----
    ranking: {
      wBm25: parseFloat(env.RANK_W_BM25 ?? "1.0"),
      wPhrase: parseFloat(env.RANK_W_PHRASE ?? "2.2"),
      wTitle: parseFloat(env.RANK_W_TITLE ?? "1.6"),
      wAuthority: parseFloat(env.RANK_W_AUTHORITY ?? "0.9"),
      wFreshness: parseFloat(env.RANK_W_FRESHNESS ?? "0.35"),
      wSemantic: parseFloat(env.RANK_W_SEMANTIC ?? "0.8"),
      wProximity: parseFloat(env.RANK_W_PROXIMITY ?? "0.8"),
      duplicatePenalty: parseFloat(env.RANK_DUP_PENALTY ?? "4.0"),
      spamPenalty: parseFloat(env.RANK_SPAM_PENALTY ?? "6.0"),
      thinPenalty: parseFloat(env.RANK_THIN_PENALTY ?? "1.5"),
    },

    // ---- Embeddings / semantic search ----
    embeddings: {
      enabled: bool(env.EMBEDDINGS_ENABLED, false),
      provider: str(env.EMBEDDINGS_PROVIDER, "hashed"), // hashed | transformers
      model: str(env.EMBEDDINGS_MODEL, "Xenova/all-MiniLM-L6-v2"),
      dim: int(env.EMBEDDINGS_DIM, 256, { min: 32, max: 1024 }),
      cacheMax: int(env.EMBEDDINGS_QUERY_CACHE_MAX, 512, { min: 10, max: 10000 }),
    },

    // ---- Atomic AI ----
    ai: {
      enabled: bool(env.ATOMIC_AI_ENABLED, true),
      // Model identifier sent to the GLM endpoint (configurable so a newer
      // GLM version can be selected without touching the app).
      model: str(env.ATOMIC_AI_MODEL, "glm-5.2"),
      // Direct OpenAI-compatible GLM endpoint (Z.ai). Takes precedence when set.
      baseUrl: str(env.ZAI_BASE_URL, ""),
      apiKey: str(env.ZAI_API_KEY, ""),
      // Fallback: use the z-ai-web-dev-sdk if it is installed (self-hosted
      // z.ai deployments). Dynamic import — never a hard dependency.
      useSdkFallback: bool(env.ZAI_USE_SDK_FALLBACK, true),
      maxOutputTokens: int(env.AI_MAX_OUTPUT_TOKENS, 4096, { min: 256, max: 32768 }),
      temperature: parseFloat(env.AI_TEMPERATURE ?? "0.4"),
      requestTimeoutMs: int(env.AI_REQUEST_TIMEOUT_MS, 120000, { min: 5000, max: 600000 }),
      // Conversations
      maxMessagesPerConversation: int(env.AI_MAX_MESSAGES, 200, { min: 10, max: 2000 }),
      contextMaxChars: int(env.AI_CONTEXT_MAX_CHARS, 24000, { min: 1000, max: 120000 }),
      // Deep research pulls more sources.
      researchSourceCount: int(env.AI_RESEARCH_SOURCES, 12, { min: 4, max: 40 }),
      chatRatePerHour: int(env.AI_CHAT_RATE_PER_HOUR, 30, { min: 1, max: 10000 }),
      // Google Programmable Search (legitimate, officially supported API).
      google: {
        apiKey: str(env.GOOGLE_API_KEY, ""),
        cseId: str(env.GOOGLE_CSE_ID, ""),
      },
      // Optional supplementary meta providers for AI answers.
      useWebSearchTool: bool(env.AI_WEB_SEARCH_TOOL, true),
      toolsEnabled: bool(env.AI_TOOLS_ENABLED, true),
      maxToolCalls: int(env.AI_MAX_TOOL_CALLS, 6, { min: 1, max: 20 }),
    },

    // ---- Rate limiting ----
    rateLimit: {
      capacity: int(env.RATE_CAPACITY, 120, { min: 5, max: 100000 }),
      submitPerHour: int(env.SUBMIT_RATE_PER_HOUR, 20, { min: 1, max: 10000 }),
      aiPerHour: int(env.AI_RATE_PER_HOUR, 30, { min: 1, max: 10000 }),
    },

    // ---- Admin ----
    admin: {
      // When unset, all admin endpoints are disabled (403). Never a default.
      token: str(env.ADMIN_TOKEN, ""),
    },

    // ---- Persistence / backups ----
    backup: {
      dir: str(env.BACKUP_DIR, "data/backups"),
      keep: int(env.BACKUP_KEEP, 14, { min: 1, max: 365 }),
      // Legacy GitHub snapshot sync is OFF by default in v4 — PostgreSQL is
      // the primary persistence. Can be re-enabled explicitly.
      legacyGithubSync: bool(env.GH_INDEX_SYNC, false),
      legacyRepo: str(env.GH_INDEX_REPO, "kay816577-hue/Atomic-Search-"),
      legacyBranch: str(env.GH_INDEX_BRANCH, "atomic-search-index"),
      legacyPat: str(env.GH_INDEX_PAT, ""),
      legacyIntervalSec: int(env.GH_INDEX_INTERVAL, 900, { min: 300 }),
    },

    // ---- Old SQLite compat (one-time migration source) ----
    legacySqlite: {
      dataDir: str(env.DATA_DIR, "data"),
      dbPath: str(env.DB_PATH, ""), // explicit path wins when set
    },

    // ---- Privacy / safety (unchanged posture) ----
    virusTotalKey: str(env.VIRUSTOTAL_API_KEY, ""),
    enableMarginalia: bool(env.ENABLE_MARGINALIA, false),
    searxngUrl: str(env.SEARXNG_URL, ""),
  };

  return config;
}

let _cfg = null;
export function getConfig() {
  if (!_cfg) _cfg = load();
  return _cfg;
}
export function resetConfigForTests() {
  _cfg = null;
}
export const config = getConfig();
export default config;
