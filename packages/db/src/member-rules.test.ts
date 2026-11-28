/**
 * Migration 0018 against a real Postgres (the second review's H-31 and the bar): the database's own
 * rules for a member's row, the sessions stored before session ids became keyed, and who may create
 * objects in schema public. What the database now holds for every role, and what stays the app's
 * (docs/connections-and-approvals.md, Storage rule 3):
 *
 * - the database: a member's X account id never changes; the wallet's two columns are set once,
 *   from empty; the sessions listed in `unkeyed_sessions` are exactly those the migration found, and
 *   the app may read the list, never add to it; no role but the schema's owner creates in public.
 * - the app: when a waiting replacement takes effect, when a recovery code's counts are cleared,
 *   and a step's confirmed code. The app stamps those rows with its own clock (and its tests run a
 *   fake one), so a trigger reading the database's clock would refuse the app's own writes. The
 *   tests below pin that the database lets the app's role do them. And a session row's MAC over
 *   its id, member and expiry (`sessions.mac`): the database keeps it, the app makes and checks it
 *   with a key the database never holds (app/lib/server/session.test.ts).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test creates
 * and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_member_rules";
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const run = ADMIN_URL ? describe : describe.skip;

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

/** The SQLSTATE and message of a statement that must fail. */
async function failure(statement: () => Promise<unknown>) {
  try {
    await statement();
  } catch (error) {
    const e = error as { code?: string; message?: string; cause?: { code?: string; message?: string } };
    return { code: e.cause?.code ?? e.code, message: e.cause?.message ?? e.message ?? "" };
  }
  throw new Error("The statement was expected to fail");
}

const RESTRICT_VIOLATION = "23001"; // raised by the member trigger
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const X_ID_FOR_GOOD = "a member stays their X account: x_user_id never changes";
const CIPHERTEXT_ONCE = "a member's wallet is set once: wallet_ciphertext changes only from empty";
const LOOKUP_ONCE = "a member's wallet is set once: wallet_lookup_hash changes only from empty";

/** A session id as phase 1 and phase 2 stored them until now: a token's SHA-256, in hex. */
const PLAIN_ID_A = "a".repeat(64);
const PLAIN_ID_B = "b".repeat(64);

describe("migration 0018", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[18];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 18, tag: "0018_member_rules" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 18)) expect(entry.when).toBeLessThan(own.when);
  });

  test("adds the two columns, the list of unkeyed sessions, the member trigger and the schema's revoke, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0018_member_rules.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements.map((statement) => statement.split("\n")[0].split(" AS ")[0])).toEqual([
      'CREATE TABLE "unkeyed_sessions" (',
      'ALTER TABLE "sessions" ADD COLUMN "mac" text;',
      'ALTER TABLE "users" ADD COLUMN "barred_at" timestamp with time zone;',
      'ALTER TABLE "unkeyed_sessions" ADD CONSTRAINT "unkeyed_sessions_id_sessions_id_fk" FOREIGN KEY ("id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;',
      'INSERT INTO "unkeyed_sessions" ("id") SELECT "id" FROM "sessions";',
      'GRANT SELECT ON TABLE "unkeyed_sessions" TO "bench_app";',
      'CREATE FUNCTION "public"."check_member_identity_change"() RETURNS trigger LANGUAGE plpgsql',
      'CREATE TRIGGER "users_identity_permanent" BEFORE UPDATE ON "users" FOR EACH ROW EXECUTE FUNCTION "public"."check_member_identity_change"();',
      'REVOKE CREATE ON SCHEMA "public" FROM PUBLIC;',
      "DO $$",
    ]);
  });

  test("its snapshot is 0017's plus the two columns and the table", () => {
    const before = snapshot("0017");
    const after = snapshot("0018");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(after.tables["public.users"].columns.barred_at).toEqual({
      name: "barred_at",
      type: "timestamp with time zone",
      primaryKey: false,
      notNull: false,
    });
    expect(after.tables["public.sessions"].columns.mac).toEqual({
      name: "mac",
      type: "text",
      primaryKey: false,
      notNull: false,
    });
    expect(Object.keys(after.tables["public.unkeyed_sessions"].columns)).toEqual(["id"]);
    expect(after.tables["public.unkeyed_sessions"].foreignKeys).toEqual({
      unkeyed_sessions_id_sessions_id_fk: {
        name: "unkeyed_sessions_id_sessions_id_fk",
        tableFrom: "unkeyed_sessions",
        tableTo: "sessions",
        columnsFrom: ["id"],
        columnsTo: ["id"],
        onDelete: "cascade",
        onUpdate: "no action",
      },
    });
    // Without the three, nothing but the ids differs.
    delete after.tables["public.users"].columns.barred_at;
    delete after.tables["public.sessions"].columns.mac;
    delete after.tables["public.unkeyed_sessions"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("a member's rules, the unkeyed sessions and schema public", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let before0018: string;
  /** The member whose sessions were there when 0018 ran. */
  let earlier: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });

    // A database as it stood before 0018: every migration up to 0017, a member signed in twice,
    // and, as in a database made before Postgres 15, every role allowed to create in public.
    before0018 = mkdtempSync(join(tmpdir(), "bench-before-0018-"));
    cpSync(MIGRATIONS, before0018, { recursive: true });
    const journalPath = join(before0018, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.slice(0, 18);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    await migrate(drizzle(owner), { migrationsFolder: before0018 });
    [{ id: earlier }] = await owner`insert into users (x_user_id, x_handle) values ('x-earlier', 'earlier') returning id`;
    await owner`
      insert into sessions (id, user_id, expires_at)
      values (${PLAIN_ID_A}, ${earlier}, now() + interval '1 day'), (${PLAIN_ID_B}, ${earlier}, now() + interval '2 days')`;
    await owner`grant create on schema public to public`;
    expect((await owner`select has_schema_privilege('public', 'public', 'CREATE') as open`)[0].open).toBe(true);

    // Then 0018, as a migrated database gets it.
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });

    // One connection, switched to the app's role for its whole life.
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin?.end();
    if (before0018) rmSync(before0018, { recursive: true, force: true });
  }, 60_000);

  let member: string;
  let noWallet: string;

  beforeEach(async () => {
    // The triggers refuse taking a wallet away and deleting a passkey, so tests clear rows as a
    // replica does (no trigger, no foreign key action fires there). Test resets only.
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from passkeys`;
      await tx`delete from pending_sign_ins`;
      await tx`delete from recovery_code_events`;
      await tx`delete from sessions where user_id <> ${earlier}`;
      await tx`delete from users where id <> ${earlier}`;
    });
    [{ id: member }] = await owner`
      insert into users (x_user_id, x_handle, wallet_ciphertext, wallet_lookup_hash)
      values ('x-member', 'member', 'v1.iv.tag.member', 'lookup-member') returning id`;
    [{ id: noWallet }] = await owner`insert into users (x_user_id, x_handle) values ('x-new', 'new') returning id`;
  });

  // ---- the member's row ------------------------------------------------------------------------

  for (const role of ["bench_app", "the owner"] as const) {
    describe(`a member's X account and wallet, for ${role}`, () => {
      const as = () => (role === "bench_app" ? app : owner);

      test("x_user_id never changes: a rename is refused, to anything", async () => {
        for (const renamed of ["x-someone-else", "", "X-MEMBER"]) {
          const refused = await failure(() => as()`update users set x_user_id = ${renamed} where id = ${member}`);
          expect(refused).toEqual({ code: RESTRICT_VIOLATION, message: X_ID_FOR_GOOD });
        }
        // A member without a wallet keeps theirs too: their next sign-in would find no one.
        expect((await failure(() => as()`update users set x_user_id = 'x-taken' where id = ${noWallet}`)).code).toBe(RESTRICT_VIOLATION);
        const [row] = await owner`select x_user_id from users where id = ${member}`;
        expect(row.x_user_id).toBe("x-member");
      });

      test("a wallet is never overwritten, nor taken away", async () => {
        for (const [statement, message] of [
          [as()`update users set wallet_ciphertext = 'v1.iv.tag.other' where id = ${member}`, CIPHERTEXT_ONCE],
          [as()`update users set wallet_ciphertext = null where id = ${member}`, CIPHERTEXT_ONCE],
          [as()`update users set wallet_ciphertext = '' where id = ${member}`, CIPHERTEXT_ONCE],
          [as()`update users set wallet_lookup_hash = 'lookup-other' where id = ${member}`, LOOKUP_ONCE],
          [as()`update users set wallet_lookup_hash = null where id = ${member}`, LOOKUP_ONCE],
        ] as const) {
          expect(await failure(() => statement)).toEqual({ code: RESTRICT_VIOLATION, message });
        }
        const [row] = await owner`select wallet_ciphertext, wallet_lookup_hash from users where id = ${member}`;
        expect({ ...row }).toEqual({ wallet_ciphertext: "v1.iv.tag.member", wallet_lookup_hash: "lookup-member" });
      });

      test("a member without a wallet gets one once, from null or an empty text", async () => {
        await as()`update users set wallet_ciphertext = '' where id = ${noWallet}`;
        await as()`update users set wallet_ciphertext = 'v1.iv.tag.new', wallet_lookup_hash = 'lookup-new' where id = ${noWallet}`;
        const [row] = await owner`select wallet_ciphertext, wallet_lookup_hash from users where id = ${noWallet}`;
        expect({ ...row }).toEqual({ wallet_ciphertext: "v1.iv.tag.new", wallet_lookup_hash: "lookup-new" });
        expect((await failure(() => as()`update users set wallet_ciphertext = 'v1.iv.tag.again' where id = ${noWallet}`)).code).toBe(
          RESTRICT_VIOLATION,
        );
      });

      test("everything else of the row still changes, a bar included, and a write of the same values passes", async () => {
        await as()`
          update users set x_handle = 'renamed', x_name = 'Renamed', email = 'member@example.com', bench_handle = 'member_b',
            barred_at = now(), x_user_id = x_user_id, wallet_ciphertext = wallet_ciphertext, wallet_lookup_hash = wallet_lookup_hash
          where id = ${member}`;
        await as()`update users set barred_at = null where id = ${member}`;
        const [row] = await owner`select x_handle, bench_handle, barred_at from users where id = ${member}`;
        expect({ ...row }).toEqual({ x_handle: "renamed", bench_handle: "member_b", barred_at: null });
      });
    });
  }

  test("barred_at is a time, empty until Bench bars the member", async () => {
    const columns = await owner`
      select column_name, data_type, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public' and table_name = 'users' and column_name = 'barred_at'`;
    expect(columns.map((column) => ({ ...column }))).toEqual([
      { column_name: "barred_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
    ]);
    const [row] = await owner`select barred_at from users where id = ${member}`;
    expect(row.barred_at).toBeNull();
  });

  test("the trigger fires on every update of a member's row, whatever the statement names", async () => {
    const triggers = await owner`
      select t.tgname as name, p.proname as calls, t.tgenabled as enabled,
             (t.tgtype & 1) <> 0 as each_row, (t.tgtype & 2) <> 0 as before,
             (t.tgtype & 4) <> 0 as on_insert, (t.tgtype & 8) <> 0 as on_delete,
             (t.tgtype & 16) <> 0 as on_update, t.tgattr::text as only_columns
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_proc p on p.oid = t.tgfoid
      where not t.tgisinternal and c.relname = 'users'
      order by t.tgname`;
    const each = { enabled: "O", each_row: true, before: true, on_insert: false, on_delete: false, on_update: true, only_columns: "" };
    expect(triggers.map((trigger) => ({ ...trigger }))).toEqual([
      { name: "users_identity_permanent", calls: "check_member_identity_change", ...each },
      { name: "users_profile_published_permanent", calls: "check_profile_published_change", ...each },
    ]);
  });

  // ---- the sessions stored before keyed ids --------------------------------------------------------

  describe("unkeyed_sessions", () => {
    test("lists exactly the sessions that were there when 0018 ran", async () => {
      const rows = await owner`select id from unkeyed_sessions order by id`;
      expect(rows.map((row) => row.id)).toEqual([PLAIN_ID_A, PLAIN_ID_B]);
      const columns = await owner`
        select column_name, data_type, is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'unkeyed_sessions'`;
      expect(columns.map((column) => [column.column_name, column.data_type, column.is_nullable])).toEqual([["id", "text", "NO"]]);
    });

    test("the app's role reads the list and can't add to it, change it or empty it", async () => {
      expect((await app`select count(*)::int as listed from unkeyed_sessions`)[0].listed).toBe(2);
      // A session written by the app's role, in the old form: it opens nothing, since the app finds
      // an old-form id only on this list (app/lib/server/session.ts), and the list takes no row from it.
      await app`insert into sessions (id, user_id, expires_at) values (${"c".repeat(64)}, ${member}, now() + interval '1 day')`;
      for (const statement of [
        app`insert into unkeyed_sessions (id) values (${"c".repeat(64)})`,
        app`update unkeyed_sessions set id = ${"c".repeat(64)}`,
        app`delete from unkeyed_sessions`,
        app`truncate table unkeyed_sessions`,
      ]) {
        expect((await failure(() => statement)).code).toBe(NO_PRIVILEGE);
      }
      const grants = await owner`
        select string_agg(privilege_type, ', ' order by privilege_type) as rights
        from information_schema.role_table_grants
        where grantee = 'bench_app' and table_name = 'unkeyed_sessions'`;
      expect(grants[0].rights).toBe("SELECT");
      await owner`delete from sessions where id = ${"c".repeat(64)}`;
    });

    test("a session's MAC is a text the app writes, empty on the sessions from before and on rows written without one", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'sessions' and column_name = 'mac'`;
      expect(columns.map((column) => ({ ...column }))).toEqual([
        { column_name: "mac", data_type: "text", is_nullable: "YES", column_default: null },
      ]);
      // The sessions from before have none: the app gives each one when it stores it again keyed.
      const listed = await owner`select s.mac from sessions s join unkeyed_sessions u on u.id = s.id`;
      expect(listed.map((row) => row.mac)).toEqual([null, null]);
      // Phase 1's insert, without the column, still works (permanence.test.ts), as does the app's with it.
      await app`insert into sessions (id, user_id, expires_at) values (${"d".repeat(64)}, ${member}, now() + interval '1 day')`;
      await app`insert into sessions (id, user_id, expires_at, mac) values (${"k1.e"}, ${member}, now() + interval '1 day', ${"k1.mac"})`;
      const [written] = await owner`select mac from sessions where id = ${"k1.e"}`;
      expect(written.mac).toBe("k1.mac");
      await owner`delete from sessions where id in (${"d".repeat(64)}, ${"k1.e"})`;
    });

    test("a listed session goes from the list with its session, also when the app's role ends it", async () => {
      await app`delete from sessions where id = ${PLAIN_ID_A}`;
      expect((await owner`select id from unkeyed_sessions`).map((row) => row.id)).toEqual([PLAIN_ID_B]);
      // Put back for the other tests, as it was.
      await owner`insert into sessions (id, user_id, expires_at) values (${PLAIN_ID_A}, ${earlier}, now() + interval '1 day')`;
      await owner`insert into unkeyed_sessions (id) values (${PLAIN_ID_A})`;
    });
  });

  // ---- schema public -----------------------------------------------------------------------------

  test("no role but the owner creates objects in schema public any more", async () => {
    expect((await owner`select has_schema_privilege('public', 'public', 'CREATE') as open`)[0].open).toBe(false);
    for (const statement of [
      app`create table app_made (id int)`,
      app`create function app_made() returns int language sql as 'select 1'`,
      app`create view app_made as select 1 as one`,
    ]) {
      expect((await failure(() => statement)).code).toBe(NO_PRIVILEGE);
    }
    // The owner still can: later migrations make tables.
    await owner`create table owner_made (id int)`;
    await owner`drop table owner_made`;
  });

  // ---- what stays the app's (H-31's fixes 1, 3 and 4 were left out) -----------------------------

  describe("rules the app holds, not the database", () => {
    const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

    test("a waiting replacement, once announced, may be made active before its date: the app decides when", async () => {
      // passkey-store.ts settles a replacement the first time the member's passkeys are read after
      // its date, by the app's clock.
      const [{ id }] = await app`
        insert into passkeys (user_id, credential_id, key_ciphertext, state, activates_at)
        values (${member}, 'credential-early', 'sealed', 'pending', ${new Date(Date.now() + WEEK_MS + 60_000).toISOString()})
        returning id`;
      await app`update passkeys set announced_at = now() where id = ${id}`;
      await app`update passkeys set state = 'active' where id = ${id}`;
      const [row] = await owner`select state from passkeys where id = ${id}`;
      expect(row.state).toBe("active");
    });

    test("a lost-passkey code's counts may all be cleared: the app clears only those past their week", async () => {
      // passkey-flows.ts deletes a member's events older than the longest window they count in.
      await app`insert into recovery_code_events (user_id, kind) values (${member}, 'sent'), (${member}, 'sent')`;
      await app`delete from recovery_code_events where user_id = ${member}`;
      expect((await owner`select count(*)::int as left from recovery_code_events where user_id = ${member}`)[0].left).toBe(0);
    });

    test("a step's code may be marked confirmed: the app does so only for the right code", async () => {
      // passkey-flows.ts confirms a code it checked against the step's keyed hash.
      await app`
        insert into pending_sign_ins (id, user_id, session_public_key, step, challenge, code_hash, expires_at)
        values ('step-1', ${member}, ${`02${"ab".repeat(32)}`}, 'recovery', ${"A".repeat(43)}, 'k1.hash', now() + interval '10 minutes')`;
      await app`update pending_sign_ins set code_confirmed_at = now(), code_hash = null where id = 'step-1'`;
      const [row] = await owner`select code_confirmed_at from pending_sign_ins where id = 'step-1'`;
      expect(row.code_confirmed_at).not.toBeNull();
      await owner`delete from pending_sign_ins`;
    });
  });
});
