CREATE TABLE "token_holder_reads" (
	"mint" text PRIMARY KEY NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	"holders" integer NOT NULL,
	"cut" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "token_holders" (
	"mint" text NOT NULL,
	"wallet" text NOT NULL,
	"amount" bigint NOT NULL,
	CONSTRAINT "token_holders_mint_wallet_pk" PRIMARY KEY("mint","wallet"),
	CONSTRAINT "token_holders_amount_positive" CHECK ("token_holders"."amount" > 0)
);
--> statement-breakpoint
ALTER TABLE "token_holders" ADD CONSTRAINT "token_holders_read_fk" FOREIGN KEY ("mint") REFERENCES "public"."token_holder_reads"("mint") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Who holds each live token, as the job that keeps them read it from the chain, and when each
-- token was last read: what the leaderboard is answered from once there are more live tokens than
-- it reads on demand (docs/docs-index.md, step 9, part 9). Chain data only: a mint, a wallet, an
-- amount; no member, no lookup hash. The job writes with the app's role. Each read replaces a
-- token's holders whole, deleting its rows and inserting the new ones in one transaction, so
-- token_holders gets SELECT, INSERT and DELETE, and no UPDATE: a row is replaced, never changed. A
-- token's read row is put in by its first read and brought up to date by every later one, so
-- token_holder_reads gets SELECT, INSERT and UPDATE, and no DELETE: a token once read keeps its
-- row. The leaderboard reads both. No TRUNCATE, as everywhere.
GRANT SELECT, INSERT, DELETE ON TABLE "token_holders" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "token_holder_reads" TO "bench_app";
