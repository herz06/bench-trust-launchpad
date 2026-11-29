-- A member's lost-passkey code (the verification round's N-19): one at a time, the member's, not one
-- sign-in step's, so any of their steps takes a code mailed in its 10 minutes. Its keyed hash is
-- bound to the member and to when it was sent; five wrong tries end it, across steps.
CREATE TABLE "recovery_codes" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"code_hash" text NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- A member's session epoch (N-24), which every session row's MAC covers (app/lib/server/session.ts);
-- 0 for a member without a row. Ending the member's sessions adds one, so a row deleted then and put
-- back as it was opens nothing. A table of its own, not a column of `users`: it changes where the
-- member's passkeys are locked, which must not wait on their row (an email change holds the row and
-- then waits for the passkeys).
CREATE TABLE "session_epochs" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"epoch" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "session_epochs_epoch" CHECK ("session_epochs"."epoch" >= 0)
);
--> statement-breakpoint
-- A step's confirmed code is bound under the server's key (N-04): a MAC over the step's id, member,
-- step, `code_confirmed_at` and `expires_at` (app/lib/server/pending-sign-in.ts). A confirmation
-- written without the key confirms nothing.
ALTER TABLE "pending_sign_ins" ADD COLUMN "confirmation_mac" text;--> statement-breakpoint
-- The confirmed address is bound under the server's key (N-04, R-H-08): codes go only to an address
-- whose MAC holds, which only Bench's own code confirmation writes, and security notices go there
-- first (to the address on file where none holds: the follow-up round's F-H003-V1). Every address
-- confirmed before this migration has none, phase 1's backfilled ones among them, and is confirmed
-- once more in Settings before it gets a lost-passkey code.
ALTER TABLE "users" ADD COLUMN "email_mac" text;--> statement-breakpoint
-- The address's epoch (the follow-up round's F-R-H-08-V2): every confirmation of an address, and an
-- undo, moves it on by one, and the MAC above covers it, so a proof read earlier and written back
-- holds no more. The member trigger below lets it only move on, one at a time, for every role.
ALTER TABLE "users" ADD COLUMN "email_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
-- The address a confirmed change replaced, for 7 days, and the keyed hash of the undo link mailed to
-- it (R-H-08-V1).
ALTER TABLE "users" ADD COLUMN "email_undo_address" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_undo_hash" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "email_undo_until" timestamp with time zone;--> statement-breakpoint
-- The address a code waits at is bound under the server's key too (the re-check round's T-02-1-V1):
-- a MAC over the member, `pending_email` and `email_code_sent_at`, written with every code Bench
-- mails to it and cleared with the code. Bench shows a waiting address, or sends it a new code, only
-- where the MAC holds: one a writer put there is no waiting address.
ALTER TABLE "users" ADD COLUMN "pending_email_mac" text;--> statement-breakpoint
-- Bench handles (decided 2026-11-28): when the sign-up saved the handle, so that one held by a sign-up
-- that never confirmed its email is freed 7 days later; and what a handle reads as, so that a new
-- one reading as a held one is refused. Not unique: phase 1's members may hold such pairs, and keep
-- them.
ALTER TABLE "users" ADD COLUMN "bench_handle_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "bench_handle_reads_as" text GENERATED ALWAYS AS (translate(replace(regexp_replace(lower(bench_handle), '[._]', '', 'g'), 'rn', 'm'), '01i', 'oll')) STORED;--> statement-breakpoint
ALTER TABLE "recovery_codes" ADD CONSTRAINT "recovery_codes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session_epochs" ADD CONSTRAINT "session_epochs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
-- One passkey per member (decided 2026-11-28): a member who has more than one active passkey keeps
-- the oldest, the one made at sign-up, and the others end as removed. Production has none such; it
-- is test data. A waiting replacement stays as it is. Done before the unique index below, which
-- would refuse them otherwise. 0014's CHECKs still allow the challenges of an add and a removal:
-- nothing makes them any more.
UPDATE "passkeys" SET "state" = 'removed', "ended_at" = now()
WHERE "id" IN (
	SELECT "ranked"."id" FROM (
		SELECT "id", row_number() OVER (PARTITION BY "user_id" ORDER BY "created_at", "id") AS "rank"
		FROM "passkeys" WHERE "state" = 'active'
	) AS "ranked"
	WHERE "ranked"."rank" > 1
);--> statement-breakpoint
CREATE UNIQUE INDEX "passkeys_one_active" ON "passkeys" USING btree ("user_id") WHERE "passkeys"."state" = 'active';--> statement-breakpoint
CREATE INDEX "users_bench_handle_reads_as_index" ON "users" USING btree ("bench_handle_reads_as");--> statement-breakpoint
-- A member is their row for good (N-02): besides 0018's rules, the row's id, its token number and
-- when it was made never change, for every role, the owner included. A writer who could swap two
-- rows' ids would put a member's X account and wallet on a row without their passkeys, where X alone
-- makes a first one. And the address's epoch only moves on, by one at a time (F-R-H-08-V2): a writer
-- who could put it back would make an earlier proof of an address hold again, and one who could make
-- it jump to the top of `integer` would leave the member's address unprovable for good. And a
-- finished sign-up stays finished (the re-check round's T-02-1-V1): once `onboarded_at` is set it
-- never changes, so no writer opens a member's sign-up again to have it offer an address of the
-- writer's to confirm.
CREATE OR REPLACE FUNCTION "public"."check_member_identity_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.x_user_id IS DISTINCT FROM OLD.x_user_id THEN
		RAISE EXCEPTION 'a member stays their X account: x_user_id never changes'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF (NEW.id, NEW.token_number, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.token_number, OLD.created_at) THEN
		RAISE EXCEPTION 'a member stays their row: id, token_number and created_at never change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.email_epoch <> OLD.email_epoch AND NEW.email_epoch::bigint <> OLD.email_epoch::bigint + 1 THEN
		RAISE EXCEPTION 'a member''s address epoch only moves on: email_epoch grows by one at a time'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF OLD.onboarded_at IS NOT NULL AND NEW.onboarded_at IS DISTINCT FROM OLD.onboarded_at THEN
		RAISE EXCEPTION 'a member''s sign-up stays finished: onboarded_at never changes once it is set'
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
-- A member's session epoch stays theirs and only grows, and its row never goes, for every role: a
-- row put back at a lower epoch, or none (0), would let a session the member ended open again.
CREATE FUNCTION "public"."check_session_epoch_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.user_id IS DISTINCT FROM OLD.user_id OR NEW.epoch < OLD.epoch THEN
		RAISE EXCEPTION 'a member''s session epoch stays theirs and only grows'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "session_epochs_change" BEFORE UPDATE ON "session_epochs" FOR EACH ROW EXECUTE FUNCTION "public"."check_session_epoch_change"();--> statement-breakpoint
CREATE TRIGGER "session_epochs_no_delete" BEFORE DELETE ON "session_epochs" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
CREATE TRIGGER "session_epochs_no_truncate" BEFORE TRUNCATE ON "session_epochs" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
-- A sign-up that saved its handle before this migration: from its row's last change, so that no
-- handle held by an unfinished sign-up is freed sooner than 7 days after it was saved.
UPDATE "users" SET "bench_handle_at" = "updated_at" WHERE "bench_handle" IS NOT NULL AND "onboarded_at" IS NULL;--> statement-breakpoint
-- The app writes, reads, changes and deletes a member's code (a right one is taken once); it reads,
-- adds and moves on a member's session epoch, never deletes one.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "recovery_codes" TO "bench_app";--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON TABLE "session_epochs" TO "bench_app";
