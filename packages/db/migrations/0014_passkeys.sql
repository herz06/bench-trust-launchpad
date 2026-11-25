CREATE TABLE "passkeys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"credential_id" text NOT NULL,
	"key_ciphertext" text NOT NULL,
	"transports" text[] DEFAULT '{}'::text[] NOT NULL,
	"state" text NOT NULL,
	"activates_at" timestamp with time zone,
	"announced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	CONSTRAINT "passkeys_credential_id_unique" UNIQUE("credential_id"),
	CONSTRAINT "passkeys_state" CHECK ("passkeys"."state" in ('active', 'pending', 'replaced', 'removed', 'cancelled')),
	CONSTRAINT "passkeys_credential_id" CHECK (length("passkeys"."credential_id") between 2 and 1364 and "passkeys"."credential_id" ~ '^[A-Za-z0-9_-]+$'),
	CONSTRAINT "passkeys_pending_date" CHECK ("passkeys"."state" <> 'pending' or "passkeys"."activates_at" is not null),
	CONSTRAINT "passkeys_ended" CHECK (("passkeys"."state" in ('active', 'pending')) = ("passkeys"."ended_at" is null)),
	CONSTRAINT "passkeys_replacement_delay" CHECK ("passkeys"."activates_at" is null or "passkeys"."activates_at" >= "passkeys"."created_at" + interval '7 days'),
	CONSTRAINT "passkeys_announced" CHECK ("passkeys"."announced_at" is null or "passkeys"."activates_at" is not null)
);
--> statement-breakpoint
CREATE TABLE "pending_sign_ins" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"session_public_key" text NOT NULL,
	"oidc_token_ciphertext" text,
	"step" text NOT NULL,
	"challenge" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"code_hash" text,
	"code_expires_at" timestamp with time zone,
	"code_sent_at" timestamp with time zone,
	"code_attempts" integer DEFAULT 0 NOT NULL,
	"code_confirmed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pending_sign_ins_step" CHECK ("pending_sign_ins"."step" in ('passkey', 'create', 'recovery')),
	CONSTRAINT "pending_sign_ins_token" CHECK (("pending_sign_ins"."step" = 'recovery') = ("pending_sign_ins"."oidc_token_ciphertext" is null)),
	CONSTRAINT "pending_sign_ins_session_key" CHECK ("pending_sign_ins"."session_public_key" ~ '^0[23][0-9a-f]{64}$'),
	CONSTRAINT "pending_sign_ins_challenge" CHECK ("pending_sign_ins"."challenge" ~ '^[A-Za-z0-9_-]{43}$')
);
--> statement-breakpoint
CREATE TABLE "recovery_code_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recovery_code_events_kind" CHECK ("recovery_code_events"."kind" in ('sent', 'wrong'))
);
--> statement-breakpoint
CREATE TABLE "webauthn_challenges" (
	"challenge" text PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"purpose" text NOT NULL,
	"passkey_id" uuid,
	"target" text,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webauthn_challenges_purpose" CHECK ("webauthn_challenges"."purpose" in ('add', 'remove', 'stop', 'email', 'stop_page')),
	CONSTRAINT "webauthn_challenges_member" CHECK (("webauthn_challenges"."purpose" = 'stop_page') = ("webauthn_challenges"."user_id" is null)),
	CONSTRAINT "webauthn_challenges_passkey" CHECK (("webauthn_challenges"."purpose" = 'remove') = ("webauthn_challenges"."passkey_id" is not null)),
	CONSTRAINT "webauthn_challenges_target" CHECK (("webauthn_challenges"."purpose" = 'email') = ("webauthn_challenges"."target" is not null))
);
--> statement-breakpoint
ALTER TABLE "passkeys" ADD CONSTRAINT "passkeys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_sign_ins" ADD CONSTRAINT "pending_sign_ins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_code_events" ADD CONSTRAINT "recovery_code_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "webauthn_challenges" ADD CONSTRAINT "webauthn_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "passkeys_one_pending" ON "passkeys" USING btree ("user_id") WHERE "passkeys"."state" = 'pending';--> statement-breakpoint
CREATE INDEX "passkeys_user_id_index" ON "passkeys" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "pending_sign_ins_user_id_index" ON "pending_sign_ins" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "recovery_code_events_user_at_index" ON "recovery_code_events" USING btree ("user_id","at");--> statement-breakpoint
CREATE INDEX "webauthn_challenges_user_id_index" ON "webauthn_challenges" USING btree ("user_id");--> statement-breakpoint
-- A member's sign-in passkeys (docs/connections-and-approvals.md, Wallet authority). What a row is
-- never changes: its member, its credential, its key, its transports, when it was made and when a
-- replacement takes effect. Its state only moves forward: a waiting replacement takes effect or
-- is stopped (pending to active or cancelled), and a passkey in use is removed or replaced
-- (active to removed or replaced). While a passkey counts, its last use and its end may be
-- written; an ended passkey stays exactly as it ended. A replacement is announced once, while it
-- waits (the mail that warns the member went out), and takes effect only if it was. Rows are never
-- deleted, for every role, the owner included: whether a member ever had a passkey decides whether
-- X alone may set up their first one, so that must not come back.
CREATE FUNCTION "public"."check_passkey_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.user_id, NEW.credential_id, NEW.key_ciphertext, NEW.transports, NEW.activates_at, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.credential_id, OLD.key_ciphertext, OLD.transports, OLD.activates_at, OLD.created_at) THEN
		RAISE EXCEPTION 'a passkey stays what it was made as: only its state, last use, announcement and end change'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF OLD.state NOT IN ('active', 'pending') THEN
		RAISE EXCEPTION 'an ended passkey stays as it ended'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.state IS DISTINCT FROM OLD.state AND NOT (
		(OLD.state = 'pending' AND NEW.state IN ('active', 'cancelled'))
		OR (OLD.state = 'active' AND NEW.state IN ('removed', 'replaced'))
	) THEN
		RAISE EXCEPTION 'a passkey can''t go from % to %', OLD.state, NEW.state
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.announced_at IS DISTINCT FROM OLD.announced_at
		AND NOT (OLD.announced_at IS NULL AND OLD.state = 'pending' AND NEW.state = 'pending') THEN
		RAISE EXCEPTION 'a replacement is announced once, while it waits'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF OLD.state = 'pending' AND NEW.state = 'active' AND OLD.announced_at IS NULL THEN
		RAISE EXCEPTION 'a replacement the member wasn''t told of can''t take effect'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "passkeys_change" BEFORE UPDATE ON "passkeys" FOR EACH ROW EXECUTE FUNCTION "public"."check_passkey_change"();--> statement-breakpoint
CREATE TRIGGER "passkeys_no_delete" BEFORE DELETE ON "passkeys" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
CREATE TRIGGER "passkeys_no_truncate" BEFORE TRUNCATE ON "passkeys" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();--> statement-breakpoint
-- A sign-in step between X and the passkey is what it was made for: its member, the browser's
-- session key and when it runs out never change. Only a step to sign in with a passkey can become
-- a lost-passkey request, never back, and X's token is dropped in the same change: once a member
-- asked for a code, nothing in this row can open a signing session (the CHECK above holds that).
CREATE FUNCTION "public"."check_pending_sign_in_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF (NEW.id, NEW.user_id, NEW.session_public_key, NEW.expires_at, NEW.created_at)
		IS DISTINCT FROM (OLD.id, OLD.user_id, OLD.session_public_key, OLD.expires_at, OLD.created_at) THEN
		RAISE EXCEPTION 'a sign-in step stays the one it was made as'
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.step IS DISTINCT FROM OLD.step AND NOT (OLD.step = 'passkey' AND NEW.step = 'recovery') THEN
		RAISE EXCEPTION 'a sign-in step can''t go from % to %', OLD.step, NEW.step
			USING ERRCODE = 'restrict_violation';
	END IF;
	IF NEW.oidc_token_ciphertext IS NOT NULL AND NEW.oidc_token_ciphertext IS DISTINCT FROM OLD.oidc_token_ciphertext THEN
		RAISE EXCEPTION 'X''s token in a sign-in step is only ever dropped'
			USING ERRCODE = 'restrict_violation';
	END IF;
	RETURN NEW;
END;
$$;--> statement-breakpoint
CREATE TRIGGER "pending_sign_ins_change" BEFORE UPDATE ON "pending_sign_ins" FOR EACH ROW EXECUTE FUNCTION "public"."check_pending_sign_in_change"();--> statement-breakpoint
-- The app adds passkeys, reads them and moves their state, so bench_app gets SELECT, INSERT and
-- UPDATE there: no DELETE and, as everywhere, no TRUNCATE.
GRANT SELECT, INSERT, UPDATE ON TABLE "passkeys" TO "bench_app";--> statement-breakpoint
-- The step between X and the passkey: written at X, read and changed at the passkey, deleted when
-- the step ends or runs out.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "pending_sign_ins" TO "bench_app";--> statement-breakpoint
-- One-time challenges: put in, then taken once (DELETE ... RETURNING); expired ones are deleted.
GRANT SELECT, INSERT, DELETE ON TABLE "webauthn_challenges" TO "bench_app";--> statement-breakpoint
-- Lost-passkey codes sent and wrong codes entered: counted, and deleted once older than the
-- longest window they count in.
GRANT SELECT, INSERT, DELETE ON TABLE "recovery_code_events" TO "bench_app";
