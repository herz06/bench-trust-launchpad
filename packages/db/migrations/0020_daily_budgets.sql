CREATE TABLE "mail_day_counts" (
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"sent" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "mail_day_counts_day_kind_scope_pk" PRIMARY KEY("day","kind","scope"),
	CONSTRAINT "mail_day_counts_sent" CHECK ("mail_day_counts"."sent" >= 0)
);
--> statement-breakpoint
CREATE TABLE "payer_day_spend" (
	"day" date NOT NULL,
	"kind" text NOT NULL,
	"scope" text NOT NULL,
	"lamports" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "payer_day_spend_day_kind_scope_pk" PRIMARY KEY("day","kind","scope"),
	CONSTRAINT "payer_day_spend_lamports" CHECK ("payer_day_spend"."lamports" >= 0)
);
--> statement-breakpoint
-- How many mails of each kind went out on a day (UTC), for every server together ("all"), and of each
-- security kind to one address (its keyed hash, never the address): counted up before a mail goes, read
-- back with it; an address's rows older than a week deleted, the kinds' own kept. So bench_app gets
-- SELECT, INSERT, UPDATE and DELETE; as everywhere, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "mail_day_counts" TO "bench_app";--> statement-breakpoint
-- What Bench's payer paid for members on a day (UTC), by kind, for everyone ("all") and per member (their
-- id), and the settle job's day ("job"): counted up before the payer signs, counted down only by the job
-- for what a run had set aside and didn't spend, and days older than a week deleted. So bench_app gets
-- SELECT, INSERT, UPDATE and DELETE; as everywhere, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "payer_day_spend" TO "bench_app";
