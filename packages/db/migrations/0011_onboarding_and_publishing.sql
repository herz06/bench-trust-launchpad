CREATE TABLE "terms_acceptances" (
	"user_id" uuid NOT NULL,
	"version" text NOT NULL,
	"accepted_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "terms_acceptances_user_id_version_pk" PRIMARY KEY("user_id","version")
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "profile_published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- Publishing a profile shows everyone whose token it is, and it is permanent
-- (docs/README__Bench.md, Profile, "Publish Profile"; docs/connections-and-approvals.md, section 1).
-- users.profile_published_at is null while a profile is private. Once it is set, no role can
-- change it again, the database owner included: not back to null, which would unpublish, and
-- not to another time. Every other column of a published member's row can still change.
CREATE FUNCTION "public"."check_profile_published_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF OLD.profile_published_at IS NOT NULL AND NEW.profile_published_at IS DISTINCT FROM OLD.profile_published_at THEN
		RAISE EXCEPTION 'a published profile is permanent: profile_published_at never changes once it is set'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "users_profile_published_permanent" BEFORE UPDATE ON "users" FOR EACH ROW EXECUTE FUNCTION "public"."check_profile_published_change"();--> statement-breakpoint
-- Which version of Bench's terms a member accepted, and when: one row per member and version.
-- What a member agreed to is never changed or removed afterwards, so rows are only added: the
-- same triggers as on connections (0006) refuse UPDATE, DELETE and TRUNCATE for every role, the
-- owner included. A member with a row here can't be deleted (ON DELETE RESTRICT): members are
-- anonymized, never deleted.
CREATE TRIGGER "terms_acceptances_permanent" BEFORE UPDATE OR DELETE ON "terms_acceptances" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
CREATE TRIGGER "terms_acceptances_no_truncate" BEFORE TRUNCATE ON "terms_acceptances" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
-- The app records an acceptance and reads them, so bench_app gets SELECT and INSERT there: no
-- UPDATE, no DELETE and, as everywhere, no TRUNCATE. Publishing needs no new grant: bench_app
-- has UPDATE on users since 0007, and the trigger above binds it like every other role.
GRANT SELECT, INSERT ON TABLE "terms_acceptances" TO "bench_app";
