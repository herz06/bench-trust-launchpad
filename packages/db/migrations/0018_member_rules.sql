CREATE TABLE "unkeyed_sessions" (
	"id" text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
-- A session row is bound to its member and its expiry (the passkey review's finding 1): `mac` is an
-- HMAC over the row's id, member and expiry under a subkey of WALLET_ENCRYPTION_KEY of its own
-- (app/lib/server/session.ts), checked on every lookup. The keyed id alone only proves that some
-- token made it: the app's role may delete a row and insert one under any id it has read, so
-- without the MAC its own session's id put onto another member's row would open that member's
-- session. Empty on the rows listed below, which get theirs when stored again keyed, and on what
-- phase 1 still writes; a row without one opens nothing.
ALTER TABLE "sessions" ADD COLUMN "mac" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "barred_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "unkeyed_sessions" ADD CONSTRAINT "unkeyed_sessions_id_sessions_id_fk" FOREIGN KEY ("id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
-- Session ids become keyed (the second review's H-31): from now on a session's id is the HMAC-SHA256
-- of its cookie's token under a key derived from WALLET_ENCRYPTION_KEY (app/lib/server/session.ts),
-- so nobody without that key makes an id for a token of their own; with `mac` above, a row written
-- into the database without that key opens no session. Until now an id was the token's plain
-- SHA-256, which anyone can compute for a token of their own. The sessions stored so are listed
-- here, once, by this migration: only these are still found by the old hash, and the app stores
-- each again under its keyed id, with its MAC, at its first use. The app may read the list and
-- never writes it (a row goes with its session), so no session written later can join it.
INSERT INTO "unkeyed_sessions" ("id") SELECT "id" FROM "sessions";--> statement-breakpoint
GRANT SELECT ON TABLE "unkeyed_sessions" TO "bench_app";--> statement-breakpoint
-- A member is their X account for good (the second review's H-31). x_user_id never changes, for
-- every role, the owner included: a member whose X id was rewritten would sign in as someone new,
-- with no passkey and the same Turnkey wallet, and X alone makes a first passkey. The wallet's two
-- columns are set once, from empty (null, or an empty text, which the go-live job counts as no
-- wallet), and never changed or emptied afterwards: one wallet per member (Storage, rule 4). Every
-- other column of a member's row can still change, barred_at included.
CREATE FUNCTION "public"."check_member_identity_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.x_user_id IS DISTINCT FROM OLD.x_user_id THEN
		RAISE EXCEPTION 'a member stays their X account: x_user_id never changes'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF coalesce(OLD.wallet_ciphertext, '') <> '' AND NEW.wallet_ciphertext IS DISTINCT FROM OLD.wallet_ciphertext THEN
		RAISE EXCEPTION 'a member''s wallet is set once: wallet_ciphertext changes only from empty'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF coalesce(OLD.wallet_lookup_hash, '') <> '' AND NEW.wallet_lookup_hash IS DISTINCT FROM OLD.wallet_lookup_hash THEN
		RAISE EXCEPTION 'a member''s wallet is set once: wallet_lookup_hash changes only from empty'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "users_identity_permanent" BEFORE UPDATE ON "users" FOR EACH ROW EXECUTE FUNCTION "public"."check_member_identity_change"();--> statement-breakpoint
-- Only the schema's owner makes objects in it (the second review's H-31): a role that may create a
-- function or a table in schema public could put one in the app's way. Databases made before
-- Postgres 15 let every role create there; later ones don't. The REVOKE does nothing where it was
-- never granted, and only warns where the migrating role doesn't own the schema, so the check after
-- it stops the migration if every role still can.
REVOKE CREATE ON SCHEMA "public" FROM PUBLIC;--> statement-breakpoint
DO $$
BEGIN
	IF has_schema_privilege('public', 'public', 'CREATE') THEN
		RAISE EXCEPTION 'every role may still create objects in schema public: run REVOKE CREATE ON SCHEMA public FROM PUBLIC as the schema''s owner, then migrate again';
	END IF;
END $$;
