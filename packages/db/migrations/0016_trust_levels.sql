CREATE TABLE "trust_levels" (
	"seal" text PRIMARY KEY NOT NULL,
	"mint" text NOT NULL,
	"level_ciphertext" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "trust_levels_seal" CHECK ("trust_levels"."seal" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "trust_levels_mint" CHECK ("trust_levels"."mint" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')
);
--> statement-breakpoint
CREATE INDEX "trust_levels_mint_index" ON "trust_levels" USING btree ("mint");--> statement-breakpoint
-- Each order's level is stored once, when Bench signs its approval; read to reveal the orders and
-- for the member's own view; and deleted once the token's payouts are done. So bench_app gets SELECT,
-- INSERT and DELETE: no UPDATE (what a seal stands for never changes) and, as everywhere, no TRUNCATE.
GRANT SELECT, INSERT, DELETE ON TABLE "trust_levels" TO "bench_app";
