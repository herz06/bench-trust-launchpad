-- The app's database role (docs/connections-and-approvals.md, Storage rule 3). It gets only
-- the rights phase 1's code uses: no UPDATE or DELETE on connections, no DELETE on members or
-- invites, and no TRUNCATE anywhere. The app connects with a login role that is a member of
-- bench_app; that login is created at go-live with a password, never in a migration.
-- Every later migration that adds a table grants bench_app exactly what the app needs there.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'bench_app') THEN
		CREATE ROLE "bench_app" NOLOGIN;
	END IF;
END
$$;--> statement-breakpoint
GRANT USAGE ON SCHEMA "public" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "users" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, DELETE ON TABLE "sessions" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "connection_requests" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT ON TABLE "connections" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "access_requests" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "wallet_claims" TO "bench_app";
