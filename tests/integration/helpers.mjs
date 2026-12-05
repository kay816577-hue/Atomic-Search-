// tests/integration/helpers.mjs — shared test-environment isolation.
// Must be imported FIRST by every integration test (it configures env before
// any src module loads). Uses a dedicated database + Typesense collection +
// Redis prefix so integration runs never touch the live index.

process.env.PGHOST ||= "127.0.0.1";
process.env.PGPORT ||= "5432";
process.env.PGDATABASE = "atomic_test";
process.env.PGUSER ||= "atomic";
process.env.PGPASSWORD ||= "";
process.env.TYPESENSE_HOST ||= "127.0.0.1";
process.env.TYPESENSE_PORT ||= "8108";
process.env.TYPESENSE_API_KEY ||= "atomic-dev-key";
process.env.TYPESENSE_COLLECTION = "pages_test";
process.env.REDIS_URL ||= "redis://127.0.0.1:6379";
process.env.REDIS_KEY_PREFIX = "atomic_test:";
process.env.CRAWLER_ENABLED = "0";
process.env.ATOMIC_AI_ENABLED = "0";
process.env.NODE_ENV = "test";

export const TEST_TIMEOUT = 30000;
export const isIntegrationEnvReady = async () => {
  const { q } = await import("../../src/db/pg.js");
  await q("SELECT 1");
  const { waitUntilReady } = await import("../../src/index/typesense.js");
  return waitUntilReady({ timeoutMs: 8000 });
};

export async function cleanDatabase() {
  const { q } = await import("../../src/db/pg.js");
  await q(`TRUNCATE index_outbox, pages, urls, domains, crawl_events, submissions, ai_messages, ai_conversations`);
}

export async function resetCollection() {
  const { getClient, ensureCollection } = await import("../../src/index/typesense.js");
  const cfg = (await import("../../src/config.js")).getConfig();
  try {
    await getClient().collections(cfg.typesense.collection).delete();
  } catch { /* may not exist */ }
  await ensureCollection();
}
