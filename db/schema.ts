import { sql } from "drizzle-orm";
import { pgTable, text, bigint, integer, jsonb, index, customType } from "drizzle-orm/pg-core";

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

// Pages in Atomic's own search index. `tsv` is a generated full-text vector
// (title weighted above body) backed by a GIN index, so own-index lookups
// are a single indexed query instead of a table scan.
export const pages = pgTable(
  "pages",
  {
    url: text().primaryKey(),
    host: text().notNull().default(""),
    title: text().notNull().default(""),
    body: text().notNull().default(""),
    indexedAt: bigint("indexed_at", { mode: "number" }).notNull(),
    tsv: tsvector("tsv").generatedAlwaysAs(
      sql`setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(body, '')), 'B')`
    ),
  },
  (t) => [
    index("pages_tsv_idx").using("gin", t.tsv),
    index("pages_host_idx").on(t.host),
    index("pages_indexed_at_idx").on(t.indexedAt),
  ]
);

// URLs waiting to be crawled by the scheduled crawler.
export const crawlQueue = pgTable(
  "crawl_queue",
  {
    url: text().primaryKey(),
    enqueuedAt: bigint("enqueued_at", { mode: "number" }).notNull(),
    attempts: integer().notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [index("crawl_queue_enqueued_idx").on(t.enqueuedAt)]
);

// URLs people submitted for indexing. No submitter data is stored.
export const submissions = pgTable("submissions", {
  url: text().primaryKey(),
  createdAt: bigint("created_at", { mode: "number" }).notNull(),
});

// Small shared cache (safety verdicts). Keys are SHA-256 hashes, never raw
// URLs or queries.
export const cache = pgTable(
  "cache",
  {
    key: text().primaryKey(),
    value: jsonb().notNull(),
    expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
  },
  (t) => [index("cache_expires_idx").on(t.expiresAt)]
);
