CREATE TABLE "token_files" (
	"token_number" integer PRIMARY KEY NOT NULL,
	"uri" text NOT NULL,
	"content_sha256" text NOT NULL,
	"storage_kind" text NOT NULL,
	"uploaded_at" timestamp with time zone NOT NULL,
	CONSTRAINT "token_files_number" CHECK ("token_files"."token_number" between 1 and 99999999),
	CONSTRAINT "token_files_uri" CHECK ("token_files"."uri" ~ '^https://arweave\.net/[A-Za-z0-9_-]{43}$'),
	CONSTRAINT "token_files_sha256" CHECK ("token_files"."content_sha256" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "token_files_storage_kind" CHECK ("token_files"."storage_kind" in ('arweave', 'fake'))
);--> statement-breakpoint
-- The app reads a number's file, stores one and replaces a stale one (an upsert), so bench_app gets
-- SELECT, INSERT and UPDATE: no DELETE and, as everywhere, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON TABLE "token_files" TO "bench_app";
