CREATE TABLE "cache" (
	"key" text PRIMARY KEY,
	"value" jsonb NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "crawl_queue" (
	"url" text PRIMARY KEY,
	"enqueued_at" bigint NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "pages" (
	"url" text PRIMARY KEY,
	"host" text DEFAULT '' NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"body" text DEFAULT '' NOT NULL,
	"indexed_at" bigint NOT NULL,
	"tsv" tsvector GENERATED ALWAYS AS (setweight(to_tsvector('simple', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(body, '')), 'B')) STORED
);
--> statement-breakpoint
CREATE TABLE "submissions" (
	"url" text PRIMARY KEY,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX "cache_expires_idx" ON "cache" ("expires_at");--> statement-breakpoint
CREATE INDEX "crawl_queue_enqueued_idx" ON "crawl_queue" ("enqueued_at");--> statement-breakpoint
CREATE INDEX "pages_tsv_idx" ON "pages" USING gin ("tsv");--> statement-breakpoint
CREATE INDEX "pages_host_idx" ON "pages" ("host");--> statement-breakpoint
CREATE INDEX "pages_indexed_at_idx" ON "pages" ("indexed_at");