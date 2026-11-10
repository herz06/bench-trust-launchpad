CREATE TABLE "pending_closes" (
	"nonce_account" text PRIMARY KEY NOT NULL,
	"transaction" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
-- Owners' signed close_sale transactions that Bench is still resending
-- (docs/creator-withdrawal-model.md, Launch reliability, item 1): one row per durable nonce
-- account in use, and no member id. The app claims a nonce account by inserting its row, reads
-- the rows to resend them, and deletes a row once its transaction has landed or can't land
-- anymore. It never changes a row, so bench_app gets no UPDATE here (and no TRUNCATE, as everywhere).
GRANT SELECT, INSERT, DELETE ON TABLE "pending_closes" TO "bench_app";
