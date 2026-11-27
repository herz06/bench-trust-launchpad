CREATE TABLE "closing_soon" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"activated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "closing_soon" ADD CONSTRAINT "closing_soon_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- One row per owner: written by their first press, moved forward by a press once its 3 days are over,
-- and read for their My Token and their connections' Connections page. So bench_app gets SELECT,
-- INSERT and UPDATE: no DELETE (a signal can't be taken back early) and, as everywhere, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON TABLE "closing_soon" TO "bench_app";