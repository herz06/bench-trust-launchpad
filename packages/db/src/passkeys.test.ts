/**
 * The tables of migration 0014 against a real Postgres: a member's sign-in passkeys, the step
 * between X and the passkey at sign-in, one-time WebAuthn challenges, and the lost-passkey code
 * counts (docs/connections-and-approvals.md, Wallet authority). What they hold, what can't change
 * once written, and what the app's role may do with them (Storage rules 3 and 6).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_passkeys";
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const run = ADMIN_URL ? describe : describe.skip;

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

/** The SQLSTATE of a statement that must fail. */
async function failure(statement: () => Promise<unknown>) {
  try {
    await statement();
  } catch (error) {
    const e = error as { code?: string; cause?: { code?: string } };
    return e.cause?.code ?? e.code;
  }
  throw new Error("The statement was expected to fail");
}

const UNIQUE_VIOLATION = "23505";
const CHECK_VIOLATION = "23514";
const RESTRICT_VIOLATION = "23001";
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const TABLES = [
  "passkeys",
  "pending_sign_ins",
  "webauthn_challenges",
  "recovery_code_events",
] as const;

describe("migration 0014", () => {
  const snapshot = (tag: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(
      readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")
    ) as Journal;
    const own = journal.entries[14];
    expect({ idx: own.idx, tag: own.tag }).toEqual({
      idx: 14,
      tag: "0014_passkeys",
    });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 14))
      expect(entry.when).toBeLessThan(own.when);
  });

  test("creates the four tables, their triggers and the app's grants, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0014_passkeys.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual([
      [
        'CREATE TABLE "passkeys" (',
        '\t"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,',
        '\t"user_id" uuid NOT NULL,',
        '\t"credential_id" text NOT NULL,',
        '\t"key_ciphertext" text NOT NULL,',
        "\t\"transports\" text[] DEFAULT '{}'::text[] NOT NULL,",
        '\t"state" text NOT NULL,',
        '\t"activates_at" timestamp with time zone,',
        '\t"announced_at" timestamp with time zone,',
        '\t"created_at" timestamp with time zone DEFAULT now() NOT NULL,',
        '\t"last_used_at" timestamp with time zone,',
        '\t"ended_at" timestamp with time zone,',
        '\tCONSTRAINT "passkeys_credential_id_unique" UNIQUE("credential_id"),',
        "\tCONSTRAINT \"passkeys_state\" CHECK (\"passkeys\".\"state\" in ('active', 'pending', 'replaced', 'removed', 'cancelled')),",
        '\tCONSTRAINT "passkeys_credential_id" CHECK (length("passkeys"."credential_id") between 2 and 1364 and "passkeys"."credential_id" ~ \'^[A-Za-z0-9_-]+$\'),',
        '\tCONSTRAINT "passkeys_pending_date" CHECK ("passkeys"."state" <> \'pending\' or "passkeys"."activates_at" is not null),',
        '\tCONSTRAINT "passkeys_ended" CHECK (("passkeys"."state" in (\'active\', \'pending\')) = ("passkeys"."ended_at" is null)),',
        '\tCONSTRAINT "passkeys_replacement_delay" CHECK ("passkeys"."activates_at" is null or "passkeys"."activates_at" >= "passkeys"."created_at" + interval \'7 days\'),',
        '\tCONSTRAINT "passkeys_announced" CHECK ("passkeys"."announced_at" is null or "passkeys"."activates_at" is not null)',
        ");",
      ].join("\n"),
      [
        'CREATE TABLE "pending_sign_ins" (',
        '\t"id" text PRIMARY KEY NOT NULL,',
        '\t"user_id" uuid NOT NULL,',
        '\t"session_public_key" text NOT NULL,',
        '\t"oidc_token_ciphertext" text,',
        '\t"step" text NOT NULL,',
        '\t"challenge" text NOT NULL,',
        '\t"attempts" integer DEFAULT 0 NOT NULL,',
        '\t"code_hash" text,',
        '\t"code_expires_at" timestamp with time zone,',
        '\t"code_sent_at" timestamp with time zone,',
        '\t"code_attempts" integer DEFAULT 0 NOT NULL,',
        '\t"code_confirmed_at" timestamp with time zone,',
        '\t"expires_at" timestamp with time zone NOT NULL,',
        '\t"created_at" timestamp with time zone DEFAULT now() NOT NULL,',
        "\tCONSTRAINT \"pending_sign_ins_step\" CHECK (\"pending_sign_ins\".\"step\" in ('passkey', 'create', 'recovery')),",
        '\tCONSTRAINT "pending_sign_ins_token" CHECK (("pending_sign_ins"."step" = \'recovery\') = ("pending_sign_ins"."oidc_token_ciphertext" is null)),',
        '\tCONSTRAINT "pending_sign_ins_session_key" CHECK ("pending_sign_ins"."session_public_key" ~ \'^0[23][0-9a-f]{64}$\'),',
        '\tCONSTRAINT "pending_sign_ins_challenge" CHECK ("pending_sign_ins"."challenge" ~ \'^[A-Za-z0-9_-]{43}$\')',
        ");",
      ].join("\n"),
      [
        'CREATE TABLE "recovery_code_events" (',
        '\t"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,',
        '\t"user_id" uuid NOT NULL,',
        '\t"kind" text NOT NULL,',
        '\t"at" timestamp with time zone DEFAULT now() NOT NULL,',
        '\tCONSTRAINT "recovery_code_events_kind" CHECK ("recovery_code_events"."kind" in (\'sent\', \'wrong\'))',
        ");",
      ].join("\n"),
      [
        'CREATE TABLE "webauthn_challenges" (',
        '\t"challenge" text PRIMARY KEY NOT NULL,',
        '\t"user_id" uuid,',
        '\t"purpose" text NOT NULL,',
        '\t"passkey_id" uuid,',
        '\t"target" text,',
        '\t"expires_at" timestamp with time zone NOT NULL,',
        '\t"created_at" timestamp with time zone DEFAULT now() NOT NULL,',
        "\tCONSTRAINT \"webauthn_challenges_purpose\" CHECK (\"webauthn_challenges\".\"purpose\" in ('add', 'remove', 'stop', 'email', 'stop_page')),",
        '\tCONSTRAINT "webauthn_challenges_member" CHECK (("webauthn_challenges"."purpose" = \'stop_page\') = ("webauthn_challenges"."user_id" is null)),',
        '\tCONSTRAINT "webauthn_challenges_passkey" CHECK (("webauthn_challenges"."purpose" = \'remove\') = ("webauthn_challenges"."passkey_id" is not null)),',
        '\tCONSTRAINT "webauthn_challenges_target" CHECK (("webauthn_challenges"."purpose" = \'email\') = ("webauthn_challenges"."target" is not null))',
        ");",
      ].join("\n"),
      'ALTER TABLE "passkeys" ADD CONSTRAINT "passkeys_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;',
      'ALTER TABLE "pending_sign_ins" ADD CONSTRAINT "pending_sign_ins_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;',
      'ALTER TABLE "recovery_code_events" ADD CONSTRAINT "recovery_code_events_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;',
      'ALTER TABLE "webauthn_challenges" ADD CONSTRAINT "webauthn_challenges_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;',
      'CREATE UNIQUE INDEX "passkeys_one_pending" ON "passkeys" USING btree ("user_id") WHERE "passkeys"."state" = \'pending\';',
      'CREATE INDEX "passkeys_user_id_index" ON "passkeys" USING btree ("user_id");',
      'CREATE INDEX "pending_sign_ins_user_id_index" ON "pending_sign_ins" USING btree ("user_id");',
      'CREATE INDEX "recovery_code_events_user_at_index" ON "recovery_code_events" USING btree ("user_id","at");',
      'CREATE INDEX "webauthn_challenges_user_id_index" ON "webauthn_challenges" USING btree ("user_id");',
      [
        'CREATE FUNCTION "public"."check_passkey_change"() RETURNS trigger LANGUAGE plpgsql AS $$',
        "BEGIN",
        "\tIF (NEW.id, NEW.user_id, NEW.credential_id, NEW.key_ciphertext, NEW.transports, NEW.activates_at, NEW.created_at)",
        "\t\tIS DISTINCT FROM (OLD.id, OLD.user_id, OLD.credential_id, OLD.key_ciphertext, OLD.transports, OLD.activates_at, OLD.created_at) THEN",
        "\t\tRAISE EXCEPTION 'a passkey stays what it was made as: only its state, last use, announcement and end change'",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tIF OLD.state NOT IN ('active', 'pending') THEN",
        "\t\tRAISE EXCEPTION 'an ended passkey stays as it ended'",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tIF NEW.state IS DISTINCT FROM OLD.state AND NOT (",
        "\t\t(OLD.state = 'pending' AND NEW.state IN ('active', 'cancelled'))",
        "\t\tOR (OLD.state = 'active' AND NEW.state IN ('removed', 'replaced'))",
        "\t) THEN",
        "\t\tRAISE EXCEPTION 'a passkey can''t go from % to %', OLD.state, NEW.state",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tIF NEW.announced_at IS DISTINCT FROM OLD.announced_at",
        "\t\tAND NOT (OLD.announced_at IS NULL AND OLD.state = 'pending' AND NEW.state = 'pending') THEN",
        "\t\tRAISE EXCEPTION 'a replacement is announced once, while it waits'",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tIF OLD.state = 'pending' AND NEW.state = 'active' AND OLD.announced_at IS NULL THEN",
        "\t\tRAISE EXCEPTION 'a replacement the member wasn''t told of can''t take effect'",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tRETURN NEW;",
        "END;",
        "$$;",
      ].join("\n"),
      'CREATE TRIGGER "passkeys_change" BEFORE UPDATE ON "passkeys" FOR EACH ROW EXECUTE FUNCTION "public"."check_passkey_change"();',
      'CREATE TRIGGER "passkeys_no_delete" BEFORE DELETE ON "passkeys" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"();',
      'CREATE TRIGGER "passkeys_no_truncate" BEFORE TRUNCATE ON "passkeys" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"();',
      [
        'CREATE FUNCTION "public"."check_pending_sign_in_change"() RETURNS trigger LANGUAGE plpgsql AS $$',
        "BEGIN",
        "\tIF (NEW.id, NEW.user_id, NEW.session_public_key, NEW.expires_at, NEW.created_at)",
        "\t\tIS DISTINCT FROM (OLD.id, OLD.user_id, OLD.session_public_key, OLD.expires_at, OLD.created_at) THEN",
        "\t\tRAISE EXCEPTION 'a sign-in step stays the one it was made as'",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tIF NEW.step IS DISTINCT FROM OLD.step AND NOT (OLD.step = 'passkey' AND NEW.step = 'recovery') THEN",
        "\t\tRAISE EXCEPTION 'a sign-in step can''t go from % to %', OLD.step, NEW.step",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tIF NEW.oidc_token_ciphertext IS NOT NULL AND NEW.oidc_token_ciphertext IS DISTINCT FROM OLD.oidc_token_ciphertext THEN",
        "\t\tRAISE EXCEPTION 'X''s token in a sign-in step is only ever dropped'",
        "\t\t\tUSING ERRCODE = 'restrict_violation';",
        "\tEND IF;",
        "\tRETURN NEW;",
        "END;",
        "$$;",
      ].join("\n"),
      'CREATE TRIGGER "pending_sign_ins_change" BEFORE UPDATE ON "pending_sign_ins" FOR EACH ROW EXECUTE FUNCTION "public"."check_pending_sign_in_change"();',
      'GRANT SELECT, INSERT, UPDATE ON TABLE "passkeys" TO "bench_app";',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "pending_sign_ins" TO "bench_app";',
      'GRANT SELECT, INSERT, DELETE ON TABLE "webauthn_challenges" TO "bench_app";',
      'GRANT SELECT, INSERT, DELETE ON TABLE "recovery_code_events" TO "bench_app";',
    ]);
  });

  test("its snapshot is 0013's plus the four tables", () => {
    const before = snapshot("0013");
    const after = snapshot("0014");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(Object.keys(after.tables["public.passkeys"].columns)).toEqual([
      "id",
      "user_id",
      "credential_id",
      "key_ciphertext",
      "transports",
      "state",
      "activates_at",
      "announced_at",
      "created_at",
      "last_used_at",
      "ended_at",
    ]);
    // Without the four, nothing but the ids differs.
    for (const table of TABLES) delete after.tables[`public.${table}`];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("passkeys, sign-in steps, challenges and code counts", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let member: string;
  let other: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();

    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });

    // One connection, switched to the app's role for its whole life.
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    // The passkeys' triggers refuse TRUNCATE, so tests clear them as a replica does.
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`truncate table passkeys, pending_sign_ins, webauthn_challenges, recovery_code_events, users cascade`;
    });
    [{ id: member }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-member', 'member') returning id`;
    [{ id: other }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-other', 'other') returning id`;
  });

  const columnsOf = async (table: string) =>
    (
      await owner`
        select column_name, data_type, is_nullable
        from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
        order by ordinal_position`
    ).map((column) => [
      column.column_name,
      column.data_type,
      column.is_nullable,
    ]);

  let credentials = 0;
  /** A passkey row, by the given connection. */
  const passkeyOf = (
    sql: postgres.Sql,
    user: string,
    state = "active",
    activatesAt: Date | null = null
  ) =>
    sql<{ id: string }[]>`
      insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at)
      values (${user}, ${`credential-${++credentials}`}, 'sealed', ${state}, ${activatesAt?.toISOString() ?? null})
      returning id`.then(([row]) => row.id);

  /** A replacement's date: 7 days after it was asked for (now), and `ms` more. */
  const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
  const inAWeek = (ms: number) => new Date(Date.now() + WEEK_MS + ms);

  const SESSION_KEY = `02${"ab".repeat(32)}`;
  const CHALLENGE = "A".repeat(43);

  // ---- what the tables hold --------------------------------------------------------------------

  describe("the tables", () => {
    test("passkeys hold the member, the credential id, the sealed key and their state: no plain key", async () => {
      expect(await columnsOf("passkeys")).toEqual([
        ["id", "uuid", "NO"],
        ["user_id", "uuid", "NO"],
        ["credential_id", "text", "NO"],
        ["key_ciphertext", "text", "NO"],
        ["transports", "ARRAY", "NO"],
        ["state", "text", "NO"],
        ["activates_at", "timestamp with time zone", "YES"],
        ["announced_at", "timestamp with time zone", "YES"],
        ["created_at", "timestamp with time zone", "NO"],
        ["last_used_at", "timestamp with time zone", "YES"],
        ["ended_at", "timestamp with time zone", "YES"],
      ]);
    });

    test("no table names a wallet, a plain public key or a sign counter", async () => {
      // Storage rule 6: a passkey's key is sealed, because the same key may be a pull key on
      // the wallet's public account.
      for (const table of TABLES) {
        const names = (await columnsOf(table)).map(([name]) => String(name));
        for (const name of names)
          expect(name).not.toMatch(
            /wallet|address|^public_key$|sign_count|counter|sub_?org/
          );
      }
    });

    test("a sign-in step holds the browser's key, the sealed X token, the challenge and the code: no wallet", async () => {
      expect(
        (await columnsOf("pending_sign_ins")).map(([name]) => name)
      ).toEqual([
        "id",
        "user_id",
        "session_public_key",
        "oidc_token_ciphertext",
        "step",
        "challenge",
        "attempts",
        "code_hash",
        "code_expires_at",
        "code_sent_at",
        "code_attempts",
        "code_confirmed_at",
        "expires_at",
        "created_at",
        // Migration 0019 (one-passkey.test.ts): the MAC over a confirmed code.
        "confirmation_mac",
      ]);
    });
  });

  // ---- the checks ------------------------------------------------------------------------------

  describe("passkeys' checks", () => {
    test("a state is one of five", async () => {
      expect(await failure(() => passkeyOf(owner, member, "lost"))).toBe(
        CHECK_VIOLATION
      );
    });

    test("a credential id is base64url", async () => {
      expect(
        await failure(
          () =>
            owner`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'not base64url!', 'sealed', 'active')`
        )
      ).toBe(CHECK_VIOLATION);
    });

    test("a credential belongs to one passkey, across members", async () => {
      await owner`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'same-id', 'sealed', 'active')`;
      expect(
        await failure(
          () =>
            owner`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${other}, 'same-id', 'sealed', 'active')`
        )
      ).toBe(UNIQUE_VIOLATION);
    });

    test("a waiting replacement has the date it takes effect", async () => {
      expect(
        await failure(() => passkeyOf(owner, member, "pending", null))
      ).toBe(CHECK_VIOLATION);
      await passkeyOf(owner, member, "pending", inAWeek(1000));
    });

    test("a replacement waits 7 days from when it was asked for, never less", async () => {
      expect(
        await failure(() =>
          passkeyOf(owner, member, "pending", inAWeek(-60_000))
        )
      ).toBe(CHECK_VIOLATION);
      expect(
        await failure(
          () => owner`insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at, created_at)
            values (${member}, 'early-1', 'sealed', 'pending', ${new Date(Date.UTC(2026, 0, 8)).toISOString()}, ${new Date(Date.UTC(2026, 0, 1, 0, 0, 1)).toISOString()})`
        )
      ).toBe(CHECK_VIOLATION);
      // Exactly 7 days is the rule's own.
      await owner`insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at, created_at)
        values (${member}, 'on-time-1', 'sealed', 'pending', ${new Date(Date.UTC(2026, 0, 8)).toISOString()}, ${new Date(Date.UTC(2026, 0, 1)).toISOString()})`;
    });

    test("only a replacement is announced", async () => {
      expect(
        await failure(
          () =>
            owner`insert into passkeys (user_id, credential_id, key_ciphertext, state, announced_at) values (${member}, 'told-1', 'sealed', 'active', now())`
        )
      ).toBe(CHECK_VIOLATION);
    });

    test("one replacement waits per member at a time", async () => {
      await passkeyOf(owner, member, "pending", inAWeek(1000));
      expect(
        await failure(() => passkeyOf(owner, member, "pending", inAWeek(2000)))
      ).toBe(UNIQUE_VIOLATION);
      // Another member's replacement is their own.
      await passkeyOf(owner, other, "pending", inAWeek(1000));
    });

    test("an ended passkey has the time it ended, and only an ended one", async () => {
      expect(
        await failure(
          () =>
            owner`insert into passkeys (user_id, credential_id, key_ciphertext, state) values (${member}, 'ended-1', 'sealed', 'removed')`
        )
      ).toBe(CHECK_VIOLATION);
      expect(
        await failure(
          () =>
            owner`insert into passkeys (user_id, credential_id, key_ciphertext, state, ended_at) values (${member}, 'ended-2', 'sealed', 'active', now())`
        )
      ).toBe(CHECK_VIOLATION);
    });
  });

  // ---- the trigger -----------------------------------------------------------------------------

  for (const [role, sqlOf] of [
    ["the owner", () => owner],
    ["the app's role", () => app],
  ] as const) {
    describe(`what a passkey is never changes, for ${role}`, () => {
      test("its member, credential, key, transports, date and creation stay", async () => {
        const id = await passkeyOf(owner, member);
        const sql = sqlOf();
        for (const change of [
          () => sql`update passkeys set user_id = ${other} where id = ${id}`,
          () =>
            sql`update passkeys set credential_id = 'another' where id = ${id}`,
          () =>
            sql`update passkeys set key_ciphertext = 'another' where id = ${id}`,
          () => sql`update passkeys set transports = '{usb}' where id = ${id}`,
          () => sql`update passkeys set activates_at = now() where id = ${id}`,
          () =>
            sql`update passkeys set created_at = now() - interval '1 day' where id = ${id}`,
        ]) {
          expect(await failure(change)).toBe(RESTRICT_VIOLATION);
        }
      });

      test("its state only moves forward", async () => {
        const sql = sqlOf();
        const active = await passkeyOf(owner, member);
        await sql`update passkeys set last_used_at = now() where id = ${active}`;
        expect(
          await failure(
            () =>
              sql`update passkeys set state = 'pending' where id = ${active}`
          )
        ).toBe(RESTRICT_VIOLATION);
        expect(
          await failure(
            () =>
              sql`update passkeys set state = 'cancelled', ended_at = now() where id = ${active}`
          )
        ).toBe(RESTRICT_VIOLATION);
        await sql`update passkeys set state = 'removed', ended_at = now() where id = ${active}`;

        const pending = await passkeyOf(
          owner,
          member,
          "pending",
          inAWeek(1000)
        );
        expect(
          await failure(
            () =>
              sql`update passkeys set state = 'replaced', ended_at = now() where id = ${pending}`
          )
        ).toBe(RESTRICT_VIOLATION);
        // Not before the member was told of it.
        expect(
          await failure(
            () =>
              sql`update passkeys set state = 'active' where id = ${pending}`
          )
        ).toBe(RESTRICT_VIOLATION);
        await sql`update passkeys set announced_at = now() where id = ${pending}`;
        // A week before its date: when a replacement takes effect is the app's rule, by its own
        // clock (passkey-store.ts), not the database's. The second review's H-31 asked for a date
        // check here; it was left out, since the app's tests run a fake clock (member-rules.test.ts).
        await sql`update passkeys set state = 'active' where id = ${pending}`;
        await sql`update passkeys set state = 'replaced', ended_at = now() where id = ${pending}`;

        const stopped = await passkeyOf(
          owner,
          member,
          "pending",
          inAWeek(1000)
        );
        await sql`update passkeys set state = 'cancelled', ended_at = now() where id = ${stopped}`;
      });

      test("a replacement is announced once, while it waits", async () => {
        const sql = sqlOf();
        const pending = await passkeyOf(
          owner,
          member,
          "pending",
          inAWeek(1000)
        );
        await sql`update passkeys set announced_at = now() where id = ${pending}`;
        expect(
          await failure(
            () =>
              sql`update passkeys set announced_at = now() + interval '1 hour' where id = ${pending}`
          )
        ).toBe(RESTRICT_VIOLATION);
        expect(
          await failure(
            () =>
              sql`update passkeys set announced_at = null where id = ${pending}`
          )
        ).toBe(RESTRICT_VIOLATION);
        // Announcing is a change of its own: not with the one that ends it.
        const unannounced = await passkeyOf(
          owner,
          other,
          "pending",
          inAWeek(1000)
        );
        expect(
          await failure(
            () =>
              sql`update passkeys set announced_at = now(), state = 'cancelled', ended_at = now() where id = ${unannounced}`
          )
        ).toBe(RESTRICT_VIOLATION);
      });

      test("an ended passkey stays as it ended", async () => {
        const sql = sqlOf();
        const id = await passkeyOf(owner, member);
        await sql`update passkeys set state = 'removed', ended_at = now() where id = ${id}`;
        expect(
          await failure(
            () =>
              sql`update passkeys set state = 'active', ended_at = null where id = ${id}`
          )
        ).toBe(RESTRICT_VIOLATION);
        expect(
          await failure(
            () => sql`update passkeys set last_used_at = now() where id = ${id}`
          )
        ).toBe(RESTRICT_VIOLATION);
      });
    });
  }

  test("no role deletes or truncates a passkey: whether a member ever had one can't come back", async () => {
    const id = await passkeyOf(owner, member);
    expect(
      await failure(() => owner`delete from passkeys where id = ${id}`)
    ).toBe(RESTRICT_VIOLATION);
    expect(await failure(() => owner`truncate table passkeys`)).toBe(
      RESTRICT_VIOLATION
    );
    expect(
      await failure(() => app`delete from passkeys where id = ${id}`)
    ).toBe(NO_PRIVILEGE);
    // A member with a passkey can't be deleted either (members are anonymized, never deleted).
    // An ON DELETE RESTRICT violation is foreign_key_violation (23503) up to Postgres 17 and
    // restrict_violation (23001) from Postgres 18, so it is told apart by its constraint.
    let refused: { code?: string; message?: string } | null = null;
    try {
      await owner`delete from users where id = ${member}`;
    } catch (error) {
      refused = error as { code?: string; message?: string };
    }
    expect(["23503", "23001"]).toContain(refused?.code ?? "");
    expect(refused?.message).toContain(
      'foreign key constraint "passkeys_user_id_users_id_fk"'
    );
  });

  // ---- the sign-in step ------------------------------------------------------------------------

  describe("a sign-in step", () => {
    const stepOf = (
      sql: postgres.Sql,
      values: {
        step?: string;
        token?: string | null;
        key?: string;
        challenge?: string;
      } = {}
    ) =>
      sql`
        insert into pending_sign_ins (id, user_id, session_public_key, oidc_token_ciphertext, step, challenge, expires_at)
        values (${`step-${++credentials}`}, ${member}, ${values.key ?? SESSION_KEY}, ${values.token === undefined ? "sealed" : values.token},
          ${values.step ?? "passkey"}, ${values.challenge ?? CHALLENGE}, now() + interval '10 minutes')`;

    test("holds X's token until it becomes a lost-passkey request, and never after", async () => {
      await stepOf(app);
      await stepOf(app, { step: "create" });
      expect(await failure(() => stepOf(app, { token: null }))).toBe(
        CHECK_VIOLATION
      );
      expect(await failure(() => stepOf(app, { step: "recovery" }))).toBe(
        CHECK_VIOLATION
      );
      await stepOf(app, { step: "recovery", token: null });
      const [{ id }] =
        await owner`select id from pending_sign_ins where step = 'passkey' limit 1`;
      // Turning a step into a request drops the token in the same change.
      expect(
        await failure(
          () =>
            app`update pending_sign_ins set step = 'recovery' where id = ${id}`
        )
      ).toBe(CHECK_VIOLATION);
      await app`update pending_sign_ins set step = 'recovery', oidc_token_ciphertext = null where id = ${id}`;
      // And never back, for every role: X and a code never open a session.
      for (const sql of [app, owner]) {
        expect(
          await failure(
            () =>
              sql`update pending_sign_ins set step = 'passkey', oidc_token_ciphertext = 'sealed' where id = ${id}`
          )
        ).toBe(RESTRICT_VIOLATION);
      }
    });

    test("only a passkey step becomes a request, and X's token is only ever dropped", async () => {
      await stepOf(app, { step: "create" });
      const [{ id }] =
        await owner`select id from pending_sign_ins where step = 'create' limit 1`;
      expect(
        await failure(
          () =>
            app`update pending_sign_ins set step = 'recovery', oidc_token_ciphertext = null where id = ${id}`
        )
      ).toBe(RESTRICT_VIOLATION);
      expect(
        await failure(
          () =>
            app`update pending_sign_ins set step = 'passkey' where id = ${id}`
        )
      ).toBe(RESTRICT_VIOLATION);
      expect(
        await failure(
          () =>
            app`update pending_sign_ins set oidc_token_ciphertext = 'another' where id = ${id}`
        )
      ).toBe(RESTRICT_VIOLATION);
    });

    test("its member, the browser's key and when it runs out never change", async () => {
      await stepOf(app);
      const [{ id }] = await owner`select id from pending_sign_ins limit 1`;
      for (const change of [
        () =>
          app`update pending_sign_ins set user_id = ${other} where id = ${id}`,
        () =>
          app`update pending_sign_ins set session_public_key = ${`03${"cd".repeat(32)}`} where id = ${id}`,
        () =>
          app`update pending_sign_ins set expires_at = now() + interval '1 day' where id = ${id}`,
      ]) {
        expect(await failure(change)).toBe(RESTRICT_VIOLATION);
      }
      // What a step moves through: the challenge, the tries and the code.
      await app`update pending_sign_ins set challenge = ${"B".repeat(43)}, attempts = attempts + 1, code_attempts = 1 where id = ${id}`;
      // A confirmed code too, whatever was typed: that only the right code confirms it is the
      // app's rule (passkey-flows.ts), not the database's (the second review's H-31,
      // member-rules.test.ts).
      await app`update pending_sign_ins set code_confirmed_at = now() where id = ${id}`;
    });

    test("names the browser's session key and a 32-byte challenge", async () => {
      expect(await failure(() => stepOf(app, { key: "04abcd" }))).toBe(
        CHECK_VIOLATION
      );
      expect(await failure(() => stepOf(app, { challenge: "short" }))).toBe(
        CHECK_VIOLATION
      );
      expect(await failure(() => stepOf(app, { step: "other" }))).toBe(
        CHECK_VIOLATION
      );
    });

    test("the app writes, changes and deletes steps", async () => {
      await stepOf(app);
      await app`update pending_sign_ins set attempts = attempts + 1`;
      await app`delete from pending_sign_ins`;
    });
  });

  // ---- challenges and code counts ----------------------------------------------------------------

  test("a removal's challenge names its passkey, an email change's its address, and no other names either", async () => {
    const passkey = await passkeyOf(owner, member);
    await app`insert into webauthn_challenges (challenge, user_id, purpose, passkey_id, expires_at) values ('r1', ${member}, 'remove', ${passkey}, now())`;
    await app`insert into webauthn_challenges (challenge, user_id, purpose, target, expires_at) values ('e1', ${member}, 'email', 'address-hash', now())`;
    for (const refused of [
      () =>
        app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('r2', ${member}, 'remove', now())`,
      () =>
        app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('e2', ${member}, 'email', now())`,
      () =>
        app`insert into webauthn_challenges (challenge, user_id, purpose, passkey_id, expires_at) values ('a1', ${member}, 'add', ${passkey}, now())`,
      () =>
        app`insert into webauthn_challenges (challenge, user_id, purpose, target, expires_at) values ('s1', ${member}, 'stop', 'address-hash', now())`,
      () =>
        app`insert into webauthn_challenges (challenge, user_id, purpose, passkey_id, target, expires_at) values ('r3', ${member}, 'remove', ${passkey}, 'address-hash', now())`,
    ])
      expect(await failure(refused)).toBe(CHECK_VIOLATION);
  });

  test("a challenge names its member, except on the signed-out stop page", async () => {
    await app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('c1', ${member}, 'add', now())`;
    await app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('c2', null, 'stop_page', now())`;
    expect(
      await failure(
        () =>
          app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('c3', null, 'add', now())`
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        () =>
          app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('c4', ${member}, 'stop_page', now())`
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(
        () =>
          app`insert into webauthn_challenges (challenge, user_id, purpose, expires_at) values ('c5', ${member}, 'sign_in', now())`
      )
    ).toBe(CHECK_VIOLATION);
    // Taken once: deleted when used. Never changed.
    expect(
      await failure(
        () =>
          app`update webauthn_challenges set expires_at = now() where challenge = 'c1'`
      )
    ).toBe(NO_PRIVILEGE);
    const taken =
      await app`delete from webauthn_challenges where challenge = 'c1' returning purpose`;
    expect(taken.map((row) => row.purpose)).toEqual(["add"]);
  });

  test("code counts are added, read and cleared, never changed", async () => {
    await app`insert into recovery_code_events (user_id, kind) values (${member}, 'sent'), (${member}, 'wrong')`;
    expect(
      await failure(
        () =>
          app`insert into recovery_code_events (user_id, kind) values (${member}, 'other')`
      )
    ).toBe(CHECK_VIOLATION);
    expect(
      await failure(() => app`update recovery_code_events set kind = 'sent'`)
    ).toBe(NO_PRIVILEGE);
    await app`delete from recovery_code_events where at < now() - interval '7 days'`;
    // Every one of them, too: that only those past their week go is the app's rule
    // (passkey-flows.ts), not the database's (the second review's H-31, member-rules.test.ts).
    await app`delete from recovery_code_events where user_id = ${member}`;
    expect(
      (
        await owner`select count(*)::int as left from recovery_code_events where user_id = ${member}`
      )[0].left
    ).toBe(0);
  });

  test("the app's role has exactly these rights on the four tables", async () => {
    const grants = await owner`
      select table_name, string_agg(privilege_type, ', ' order by privilege_type) as rights
      from information_schema.role_table_grants
      where grantee = 'bench_app' and table_name = any(${TABLES as unknown as string[]})
      group by table_name
      order by table_name`;
    expect(grants.map((grant) => [grant.table_name, grant.rights])).toEqual([
      ["passkeys", "INSERT, SELECT, UPDATE"],
      ["pending_sign_ins", "DELETE, INSERT, SELECT, UPDATE"],
      ["recovery_code_events", "DELETE, INSERT, SELECT"],
      ["webauthn_challenges", "DELETE, INSERT, SELECT"],
    ]);
  });
});
