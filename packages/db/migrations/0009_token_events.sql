CREATE TABLE "pull_check_outflows" (
	"pull_signature" text NOT NULL,
	"mint" text NOT NULL,
	"signature" text NOT NULL,
	"slot" bigint NOT NULL,
	"block_time" timestamp with time zone,
	"tx_index" integer,
	"leader" text,
	"sol_out_lamports" bigint NOT NULL,
	"token_delta" bigint NOT NULL,
	CONSTRAINT "pull_check_outflows_pk" PRIMARY KEY("pull_signature","mint","signature")
);
--> statement-breakpoint
CREATE TABLE "pull_checks" (
	"pull_signature" text NOT NULL,
	"mint" text NOT NULL,
	"slot" bigint NOT NULL,
	"tx_index" integer NOT NULL,
	"leader" text,
	"window_start_slot" bigint,
	"context_start_time" timestamp with time zone NOT NULL,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pull_checks_pull_signature_mint_pk" PRIMARY KEY("pull_signature","mint")
);
--> statement-breakpoint
CREATE TABLE "token_event_cursors" (
	"mint" text PRIMARY KEY NOT NULL,
	"signature" text NOT NULL,
	"slot" bigint NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "token_events" (
	"mint" text NOT NULL,
	"signature" text NOT NULL,
	"ordinal" integer NOT NULL,
	"kind" text NOT NULL,
	"slot" bigint NOT NULL,
	"block_time" timestamp with time zone NOT NULL,
	"pull_number" integer,
	"paid_lamports" bigint,
	"kept_lamports" bigint,
	"fees_lamports" bigint,
	"bench_fees_lamports" bigint,
	"tokens_sold" bigint,
	"reseed_lamports" bigint,
	"restart_pending" boolean,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "token_events_mint_signature_ordinal_pk" PRIMARY KEY("mint","signature","ordinal"),
	CONSTRAINT "token_events_kind" CHECK ("token_events"."kind" in ('pulled', 'reseeded', 'fees_claimed', 'fees_collected', 'unreadable'))
);
--> statement-breakpoint
ALTER TABLE "pull_check_outflows" ADD CONSTRAINT "pull_check_outflows_pull_fk" FOREIGN KEY ("pull_signature","mint") REFERENCES "public"."pull_checks"("pull_signature","mint") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "token_events_pull_number_unique" ON "token_events" USING btree ("mint","pull_number");--> statement-breakpoint
CREATE INDEX "token_events_mint_slot_index" ON "token_events" USING btree ("mint","slot");--> statement-breakpoint
-- What Bench's own program did on live tokens (pulls, restarts, fee claims and collections), and
-- the check of each pull for front-running (docs/docs-index.md, step 8;
-- docs/creator-withdrawal-model.md, Pull without warning 7). Copies of public chain data: no
-- wallet, no member, no lookup hash. The app only ever adds rows to token_events, pull_checks and
-- pull_check_outflows, so bench_app gets no UPDATE and no DELETE there. It moves a token's cursor
-- forward, so token_event_cursors gets UPDATE, and no DELETE. No TRUNCATE, as everywhere.
GRANT SELECT, INSERT ON TABLE "token_events" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "token_event_cursors" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "pull_checks" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "pull_check_outflows" TO "bench_app";
