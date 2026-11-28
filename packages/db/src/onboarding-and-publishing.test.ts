/**
 * Migration 0011 against a real Postgres: `users.profile_published_at`, which is set once and
 * never changes again, and `terms_acceptances`, whose rows are only ever added. What they hold,
 * and what every role can and can't do with them, the database owner included
 * (docs/connections-and-approvals.md, Storage rule 3; docs/README__Bench.md, Profile).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { termsAcceptances, users } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_onboarding_publishing";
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

const PERMANENT = "23001"; // restrict_violation, raised by the permanence triggers
// An ON DELETE RESTRICT violation is foreign_key_violation (23503) up to Postgres 17 and
// restrict_violation (23001) from Postgres 18, so tests tell it apart by its message.
const RESTRICT_FOREIGN_KEY = ["23503", "23001"];
const UNIQUE_VIOLATION = "23505";
const FOREIGN_KEY_VIOLATION = "23503";
const NOT_NULL_VIOLATION = "23502";
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const PUBLISHED_FOR_GOOD = "a published profile is permanent: profile_published_at never changes once it is set";

describe("migration 0011", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[11];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 11, tag: "0011_onboarding_and_publishing" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 11)) expect(entry.when).toBeLessThan(own.when);
  });

  test("adds the column and the table, their triggers and the app's grant, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0011_onboarding_and_publishing.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements.map((statement) => statement.split("(")[0].trim())).toEqual([
      'CREATE TABLE "terms_acceptances"',
      'ALTER TABLE "users" ADD COLUMN "profile_published_at" timestamp with time zone;',
      'ALTER TABLE "terms_acceptances" ADD CONSTRAINT "terms_acceptances_user_id_users_id_fk" FOREIGN KEY',
      'CREATE FUNCTION "public"."check_profile_published_change"',
      'CREATE TRIGGER "users_profile_published_permanent" BEFORE UPDATE ON "users" FOR EACH ROW EXECUTE FUNCTION "public"."check_profile_published_change"',
      'CREATE TRIGGER "terms_acceptances_permanent" BEFORE UPDATE OR DELETE ON "terms_acceptances" FOR EACH ROW EXECUTE FUNCTION "public"."reject_permanent_change"',
      'CREATE TRIGGER "terms_acceptances_no_truncate" BEFORE TRUNCATE ON "terms_acceptances" FOR EACH STATEMENT EXECUTE FUNCTION "public"."reject_permanent_change"',
      'GRANT SELECT, INSERT ON TABLE "terms_acceptances" TO "bench_app";',
    ]);
    // The member's reference can't cascade: a member who accepted can't be deleted.
    expect(statements[2]).toEndWith('REFERENCES "public"."users"("id") ON DELETE restrict ON UPDATE no action;');
  });

  test("its snapshot is 0010's plus the column and the table", () => {
    const before = snapshot("0010");
    const after = snapshot("0011");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(after.tables["public.users"].columns.profile_published_at).toEqual({
      name: "profile_published_at",
      type: "timestamp with time zone",
      primaryKey: false,
      notNull: false,
    });
    expect(Object.keys(after.tables["public.terms_acceptances"].columns)).toEqual(["user_id", "version", "accepted_at"]);
    // Without the two, nothing but the ids differs.
    delete after.tables["public.users"].columns.profile_published_at;
    delete after.tables["public.terms_acceptances"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("publishing a profile and accepting terms", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let ownerDb: PostgresJsDatabase;
  let appDb: PostgresJsDatabase;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();

    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    ownerDb = drizzle(owner);
    await migrate(ownerDb, { migrationsFolder: MIGRATIONS });

    // One connection, switched to the app's role for its whole life.
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
    appDb = drizzle(app);
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    // Triggers (the permanence rules included) don't fire in replica mode. Test resets only.
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`truncate table terms_acceptances, connections, connection_requests, sessions, users restart identity cascade`;
    });
  });

  type Db = PostgresJsDatabase;

  /** A member as sign-up leaves them: no profile published, no terms accepted. */
  async function addMember(db: Db, handle: string) {
    const [created] = await db
      .insert(users)
      .values({ xUserId: `x_${handle}`, xHandle: handle, xName: handle.toUpperCase() })
      .returning({ id: users.id });
    return created.id;
  }

  /** The app's way to publish: only a profile that is still private, at the database's time. */
  function publish(db: Db, userId: string) {
    return db
      .update(users)
      .set({ profilePublishedAt: sql`now()` })
      .where(and(eq(users.id, userId), isNull(users.profilePublishedAt)))
      .returning({ id: users.id, profilePublishedAt: users.profilePublishedAt });
  }

  /** When a member's profile was published, to the microsecond, as text; null while private. */
  async function publishedAt(userId: string) {
    const [row] = await owner`select profile_published_at::text as at from users where id = ${userId}`;
    return row.at as string | null;
  }

  // ---- what the migration made ---------------------------------------------------------------

  describe("the column and the table", () => {
    test("users gets profile_published_at: a time, empty until the member publishes", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'users' and column_name = 'profile_published_at'`;
      expect(columns.map((column) => ({ ...column }))).toEqual([
        { column_name: "profile_published_at", data_type: "timestamp with time zone", is_nullable: "YES", column_default: null },
      ]);
      const lena = await addMember(appDb, "lena");
      expect(await publishedAt(lena)).toBeNull();
    });

    test("terms_acceptances holds a member, a version and when: nothing else", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'terms_acceptances'
        order by ordinal_position`;
      expect(columns.map((column) => ({ ...column }))).toEqual([
        { column_name: "user_id", data_type: "uuid", is_nullable: "NO", column_default: null },
        { column_name: "version", data_type: "text", is_nullable: "NO", column_default: null },
        { column_name: "accepted_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" },
      ]);
    });

    test("its key is the member and the version, and its only reference is the member, with ON DELETE RESTRICT", async () => {
      // Postgres 18 also lists each NOT NULL, as type n.
      const constraints = await owner`
        select conname, contype, confrelid::regclass::text as refers_to, confdeltype,
               pg_get_constraintdef(oid) as definition
        from pg_constraint
        where conrelid = 'terms_acceptances'::regclass and contype <> 'n' order by conname`;
      expect(constraints.map((c) => [c.conname, c.contype, c.refers_to, c.confdeltype])).toEqual([
        ["terms_acceptances_user_id_users_id_fk", "f", "users", "r"],
        ["terms_acceptances_user_id_version_pk", "p", "-", " "],
      ]);
      expect(constraints[1].definition).toBe("PRIMARY KEY (user_id, version)");
      const references = await owner`select conname from pg_constraint where confrelid = 'terms_acceptances'::regclass`;
      expect(references).toHaveLength(0);
    });

    test("the triggers: two on every update of a member's row, two that keep accepted terms as they are", async () => {
      const triggers = await owner`
        select c.relname as on_table, t.tgname as name, p.proname as calls, t.tgenabled as enabled,
               (t.tgtype & 1) <> 0 as each_row, (t.tgtype & 2) <> 0 as before,
               (t.tgtype & 4) <> 0 as on_insert, (t.tgtype & 8) <> 0 as on_delete,
               (t.tgtype & 16) <> 0 as on_update, (t.tgtype & 32) <> 0 as on_truncate,
               t.tgattr::text as only_columns
        from pg_trigger t
        join pg_class c on c.oid = t.tgrelid
        join pg_proc p on p.oid = t.tgfoid
        where not t.tgisinternal and c.relname in ('users', 'terms_acceptances')
        order by c.relname, t.tgname`;
      const all = { enabled: "O", before: true, on_insert: false, only_columns: "" };
      expect(triggers.map((trigger) => ({ ...trigger }))).toEqual([
        { on_table: "terms_acceptances", name: "terms_acceptances_no_truncate", calls: "reject_permanent_change", ...all, each_row: false, on_delete: false, on_update: false, on_truncate: true },
        { on_table: "terms_acceptances", name: "terms_acceptances_permanent", calls: "reject_permanent_change", ...all, each_row: true, on_delete: true, on_update: true, on_truncate: false },
        // 0018's: a member's X account and wallet (member-rules.test.ts).
        { on_table: "users", name: "users_identity_permanent", calls: "check_member_identity_change", ...all, each_row: true, on_delete: false, on_update: true, on_truncate: false },
        // Not limited to statements that name the column (only_columns is empty): it compares
        // the row before and after, whatever the statement set.
        { on_table: "users", name: "users_profile_published_permanent", calls: "check_profile_published_change", ...all, each_row: true, on_delete: false, on_update: true, on_truncate: false },
      ]);
    });
  });

  // ---- publishing ------------------------------------------------------------------------------

  describe("a profile is published once", () => {
    test("the app's role publishes a private profile, and only that one", async () => {
      const lena = await addMember(appDb, "lena");
      const mira = await addMember(appDb, "mira");
      const before = Date.now();
      const published = await publish(appDb, lena);
      expect(published).toHaveLength(1);
      expect(published[0].id).toBe(lena);
      expect(published[0].profilePublishedAt).toBeInstanceOf(Date);
      // The database's clock may differ a little from this process's.
      expect(Math.abs(published[0].profilePublishedAt!.getTime() - before)).toBeLessThan(60_000);
      expect(await publishedAt(lena)).not.toBeNull();
      expect(await publishedAt(mira)).toBeNull();
    });

    test("publishing again finds nothing to do: the first time stays", async () => {
      const lena = await addMember(appDb, "lena");
      await publish(appDb, lena);
      const first = await publishedAt(lena);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(await publish(appDb, lena)).toEqual([]);
      expect(await publish(ownerDb, lena)).toEqual([]);
      expect(await publishedAt(lena)).toBe(first);
    });

    test("nobody unpublishes or re-dates a published profile: not the app's role, not the owner", async () => {
      const lena = await addMember(appDb, "lena");
      const mira = await addMember(appDb, "mira");
      await publish(appDb, lena);
      const first = await publishedAt(lena);
      expect(first).not.toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));

      for (const [role, as] of [
        ["bench_app", app],
        ["the owner", owner],
      ] as const) {
        const changes = [
          // Back to private.
          () => as`update users set profile_published_at = null where id = ${lena}`,
          () => as`update users set profile_published_at = default where id = ${lena}`,
          // Another time: later, earlier, or by a microsecond.
          () => as`update users set profile_published_at = now() where id = ${lena}`,
          () => as`update users set profile_published_at = '2020-01-01T00:00:00Z' where id = ${lena}`,
          () => as`update users set profile_published_at = profile_published_at + interval '1 microsecond' where id = ${lena}`,
          // Together with a column that may change: the whole statement is refused.
          () => as`update users set x_handle = 'renamed', profile_published_at = null where id = ${lena}`,
          // Over every row at once: the published one stops it.
          () => as`update users set profile_published_at = null`,
          () => as`update users set profile_published_at = now()`,
          // Through an upsert, which changes the row it finds.
          () => as`insert into users (x_user_id, x_handle) values ('x_lena', 'lena')
                   on conflict (x_user_id) do update set profile_published_at = null`,
          () => as`insert into users (x_user_id, x_handle, profile_published_at) values ('x_lena', 'lena', now())
                   on conflict (x_user_id) do update set profile_published_at = excluded.profile_published_at`,
          // Through a merge, which updates the row it matches.
          () => as`merge into users using (select 'x_lena' as x_user_id) found on users.x_user_id = found.x_user_id
                   when matched then update set profile_published_at = null`,
        ];
        for (const change of changes) {
          const refused = await failure(change);
          expect([role, refused.code]).toEqual([role, PERMANENT]);
          expect(refused.message).toContain(PUBLISHED_FOR_GOOD);
        }
        // The same through drizzle, as the app would send it.
        const viaDrizzle = role === "bench_app" ? appDb : ownerDb;
        expect((await failure(() => viaDrizzle.update(users).set({ profilePublishedAt: null }).where(eq(users.id, lena)))).code).toBe(PERMANENT);
        expect((await failure(() => viaDrizzle.update(users).set({ profilePublishedAt: new Date() }).where(eq(users.id, lena)))).code).toBe(PERMANENT);
      }

      // Nothing moved: the first time to the microsecond, the name, and the member who never published.
      expect(await publishedAt(lena)).toBe(first);
      const [row] = await owner`select x_handle from users where id = ${lena}`;
      expect(row.x_handle).toBe("lena");
      expect(await publishedAt(mira)).toBeNull();
      const [{ total }] = await owner`select count(*)::int as total from users`;
      expect(total).toBe(2);
    });

    test("writing the very same time back is no change, and passes", async () => {
      const lena = await addMember(appDb, "lena");
      await publish(appDb, lena);
      const first = await publishedAt(lena);
      await app`update users set profile_published_at = profile_published_at where id = ${lena}`;
      await app`update users set profile_published_at = ${first}::timestamptz where id = ${lena}`;
      expect(await publishedAt(lena)).toBe(first);
    });

    test("every other column of a published member's row can still change", async () => {
      const lena = await addMember(appDb, "lena");
      await publish(appDb, lena);
      const first = await publishedAt(lena);
      const now = new Date();
      // signup.ts: the member signs in again, and X's handle, name and picture are refreshed.
      await appDb
        .update(users)
        .set({ xHandle: "lena_new", xName: "Lena New", xAvatarUrl: "https://example.com/lena.png", lastLoginAt: now, updatedAt: now })
        .where(eq(users.id, lena));
      // onboarding.ts: the Bench handle, the name and the confirmed email.
      await appDb
        .update(users)
        .set({ benchHandle: "lena_b", name: "Lena", pendingEmail: "lena@example.com", emailCodeHash: "code-hash", emailCodeAttempts: 1, updatedAt: now })
        .where(eq(users.id, lena));
      await appDb
        .update(users)
        .set({ email: "lena@example.com", emailVerifiedAt: now, onboardedAt: now, pendingEmail: null, emailCodeHash: null, emailCodeAttempts: 0 })
        .where(eq(users.id, lena));
      // The wallet, for a member from before wallets.
      await appDb.update(users).set({ walletCiphertext: "v1.iv.tag.lena", walletLookupHash: "lookup-lena" }).where(eq(users.id, lena));

      const [row] = await appDb.select().from(users).where(eq(users.id, lena));
      expect([row.xHandle, row.xName, row.xAvatarUrl, row.benchHandle, row.name, row.email, row.walletLookupHash]).toEqual([
        "lena_new",
        "Lena New",
        "https://example.com/lena.png",
        "lena_b",
        "Lena",
        "lena@example.com",
        "lookup-lena",
      ]);
      expect(row.onboardedAt).toEqual(now);
      expect(await publishedAt(lena)).toBe(first);
    });

    test("a private profile is bound by nothing until it is published, and can be published later", async () => {
      const lena = await addMember(appDb, "lena");
      await app`update users set profile_published_at = null where id = ${lena}`;
      await appDb.update(users).set({ name: "Lena", profilePublishedAt: null }).where(eq(users.id, lena));
      expect(await publishedAt(lena)).toBeNull();
      expect(await publish(appDb, lena)).toHaveLength(1);
      expect((await failure(() => app`update users set profile_published_at = null where id = ${lena}`)).code).toBe(PERMANENT);
    });

    test("a row that is inserted with the time set is bound from then on", async () => {
      const [row] = await owner`
        insert into users (x_user_id, x_handle, profile_published_at) values ('x_early', 'early', '2026-11-11T12:00:00Z')
        returning id`;
      for (const as of [app, owner]) {
        expect((await failure(() => as`update users set profile_published_at = null where id = ${row.id}`)).code).toBe(PERMANENT);
      }
      expect(await publishedAt(row.id)).not.toBeNull();
    });

    test("the app's role can't take the rule away", async () => {
      const lena = await addMember(appDb, "lena");
      await publish(appDb, lena);
      const first = await publishedAt(lena);
      const forbidden = [
        () => app`alter table users disable trigger users_profile_published_permanent`,
        () => app`alter table users disable trigger all`,
        () => app`drop trigger users_profile_published_permanent on users`,
        () => app`drop function check_profile_published_change() cascade`,
        () => app`create or replace function check_profile_published_change() returns trigger language plpgsql as 'begin return new; end;'`,
        () => app`alter table users drop column profile_published_at`,
        () => app`alter table users alter column profile_published_at set default now()`,
        // Triggers don't fire in replica mode: only a superuser may switch to it.
        () => app`set session_replication_role = replica`,
        // Removing the row and writing it anew would be a way around: the app can't delete members.
        () => app`delete from users where id = ${lena}`,
        () => app`truncate table users cascade`,
      ];
      for (const statement of forbidden) expect((await failure(statement)).code).toBe(NO_PRIVILEGE);
      expect((await failure(() => app`update users set profile_published_at = null where id = ${lena}`)).code).toBe(PERMANENT);
      expect(await publishedAt(lena)).toBe(first);
    });
  });

  // ---- accepted terms --------------------------------------------------------------------------

  describe("accepted terms are only added", () => {
    test("the app's role records an acceptance and reads it back", async () => {
      const lena = await addMember(appDb, "lena");
      const before = Date.now();
      const [recorded] = await appDb.insert(termsAcceptances).values({ userId: lena, version: "2026-11" }).returning();
      expect(Object.keys(recorded).sort()).toEqual(["acceptedAt", "userId", "version"]);
      expect([recorded.userId, recorded.version]).toEqual([lena, "2026-11"]);
      expect(recorded.acceptedAt).toBeInstanceOf(Date);
      expect(Math.abs(recorded.acceptedAt.getTime() - before)).toBeLessThan(60_000);
      const rows = await appDb.select().from(termsAcceptances).where(eq(termsAcceptances.userId, lena));
      expect(rows).toEqual([recorded]);
    });

    test("the same member and version twice is refused; another version or another member is its own row", async () => {
      const lena = await addMember(appDb, "lena");
      const mira = await addMember(appDb, "mira");
      await appDb.insert(termsAcceptances).values({ userId: lena, version: "2026-11" });
      const [{ first }] = await owner`select accepted_at::text as first from terms_acceptances where user_id = ${lena}`;
      await new Promise((resolve) => setTimeout(resolve, 20));

      for (const db of [appDb, ownerDb]) {
        const twice = await failure(() => db.insert(termsAcceptances).values({ userId: lena, version: "2026-11" }));
        expect(twice.code).toBe(UNIQUE_VIOLATION);
        expect(twice.message).toContain("terms_acceptances_user_id_version_pk");
      }
      // The app's way to say it again without an error: nothing is written, the first time stays.
      expect(await appDb.insert(termsAcceptances).values({ userId: lena, version: "2026-11" }).onConflictDoNothing().returning()).toEqual([]);

      await appDb.insert(termsAcceptances).values({ userId: lena, version: "2027-01" });
      await appDb.insert(termsAcceptances).values({ userId: mira, version: "2026-11" });
      const rows = await appDb
        .select({ userId: termsAcceptances.userId, version: termsAcceptances.version })
        .from(termsAcceptances)
        .orderBy(asc(termsAcceptances.version), asc(termsAcceptances.acceptedAt));
      expect(rows).toEqual([
        { userId: lena, version: "2026-11" },
        { userId: mira, version: "2026-11" },
        { userId: lena, version: "2027-01" },
      ]);
      const [{ still }] = await owner`select accepted_at::text as still from terms_acceptances where user_id = ${lena} and version = '2026-11'`;
      expect(still).toBe(first);
    });

    test("an acceptance needs a member that exists, and a version", async () => {
      const lena = await addMember(appDb, "lena");
      const nobody = await failure(() => appDb.insert(termsAcceptances).values({ userId: "00000000-0000-4000-8000-000000000000", version: "2026-11" }));
      expect(nobody.code).toBe(FOREIGN_KEY_VIOLATION);
      expect((await failure(() => app`insert into terms_acceptances (user_id) values (${lena})`)).code).toBe(NOT_NULL_VIOLATION);
      expect((await failure(() => app`insert into terms_acceptances (version) values ('2026-11')`)).code).toBe(NOT_NULL_VIOLATION);
      const [{ total }] = await owner`select count(*)::int as total from terms_acceptances`;
      expect(total).toBe(0);
    });

    test("nobody changes or removes one: the owner is stopped by the triggers", async () => {
      const lena = await addMember(appDb, "lena");
      const mira = await addMember(appDb, "mira");
      await appDb.insert(termsAcceptances).values({ userId: lena, version: "2026-11" });
      const [{ first }] = await owner`select accepted_at::text as first from terms_acceptances`;

      const update = await failure(() => owner`update terms_acceptances set accepted_at = now()`);
      expect(update.code).toBe(PERMANENT);
      expect(update.message).toContain("rows in terms_acceptances are permanent: UPDATE is not allowed");
      const deleted = await failure(() => owner`delete from terms_acceptances`);
      expect(deleted.code).toBe(PERMANENT);
      expect(deleted.message).toContain("rows in terms_acceptances are permanent: DELETE is not allowed");
      const truncated = await failure(() => owner`truncate table terms_acceptances`);
      expect(truncated.code).toBe(PERMANENT);
      expect(truncated.message).toContain("rows in terms_acceptances are permanent: TRUNCATE is not allowed");

      const others = [
        () => owner`update terms_acceptances set version = '2027-01' where user_id = ${lena}`,
        () => owner`update terms_acceptances set user_id = ${mira} where user_id = ${lena}`,
        () => owner`delete from terms_acceptances where user_id = ${lena} and version = '2026-11'`,
        () => owner`truncate table terms_acceptances cascade`,
        () => owner`truncate table terms_acceptances restart identity`,
        // Emptying the members' table would take the acceptances with it.
        () => owner`truncate table users cascade`,
        // An upsert that would move the time of an acceptance.
        () => owner`insert into terms_acceptances (user_id, version) values (${lena}, '2026-11')
                    on conflict (user_id, version) do update set accepted_at = now()`,
        () => ownerDb.update(termsAcceptances).set({ acceptedAt: new Date() }).where(eq(termsAcceptances.userId, lena)),
        () => ownerDb.delete(termsAcceptances).where(eq(termsAcceptances.userId, lena)),
      ];
      for (const statement of others) expect((await failure(statement)).code).toBe(PERMANENT);

      const rows = await owner`select user_id, version, accepted_at::text as at from terms_acceptances`;
      expect(rows.map((row) => [row.user_id, row.version, row.at])).toEqual([[lena, "2026-11", first]]);
    });

    test("nobody changes or removes one: the app's role has no right to try", async () => {
      const lena = await addMember(appDb, "lena");
      await appDb.insert(termsAcceptances).values({ userId: lena, version: "2026-11" });
      const [{ first }] = await owner`select accepted_at::text as first from terms_acceptances`;
      const forbidden = [
        () => app`update terms_acceptances set accepted_at = now()`,
        () => app`update terms_acceptances set version = '2027-01'`,
        () => app`delete from terms_acceptances`,
        () => app`delete from terms_acceptances where user_id = ${lena}`,
        () => app`truncate table terms_acceptances`,
        () => app`truncate table terms_acceptances cascade`,
        // An upsert that would change the row needs UPDATE too.
        () => app`insert into terms_acceptances (user_id, version) values (${lena}, '2026-11')
                  on conflict (user_id, version) do update set accepted_at = now()`,
        () => appDb.update(termsAcceptances).set({ acceptedAt: new Date() }).where(eq(termsAcceptances.userId, lena)),
        () => appDb.delete(termsAcceptances).where(eq(termsAcceptances.userId, lena)),
        () => app`alter table terms_acceptances disable trigger terms_acceptances_permanent`,
        () => app`alter table terms_acceptances disable trigger all`,
        () => app`drop trigger terms_acceptances_no_truncate on terms_acceptances`,
        () => app`alter table terms_acceptances add column wallet text`,
        () => app`drop table terms_acceptances`,
      ];
      for (const statement of forbidden) expect((await failure(statement)).code).toBe(NO_PRIVILEGE);
      const rows = await owner`select user_id, version, accepted_at::text as at from terms_acceptances`;
      expect(rows.map((row) => [row.user_id, row.version, row.at])).toEqual([[lena, "2026-11", first]]);
    });

    test("a member who accepted can't be deleted", async () => {
      const lena = await addMember(appDb, "lena");
      const mira = await addMember(appDb, "mira");
      await appDb.insert(termsAcceptances).values({ userId: lena, version: "2026-11" });
      // Lena has no invite and no connection, so only the acceptance holds her row.
      const deleted = await failure(() => owner`delete from users where id = ${lena}`);
      expect(RESTRICT_FOREIGN_KEY).toContain(deleted.code ?? "");
      expect(deleted.message).toContain('foreign key constraint "terms_acceptances_user_id_users_id_fk"');
      // A member with nothing that holds their row can still be removed by the owner.
      await owner`delete from users where id = ${mira}`;
      const members = await owner`select id from users`;
      expect(members.map((member) => member.id)).toEqual([lena]);
    });

    test("bench_app is granted exactly select and insert there", async () => {
      const grants = await owner`
        select privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'terms_acceptances' and grantee = 'bench_app'
        order by privilege_type`;
      expect(grants.map((grant) => grant.privilege_type)).toEqual(["INSERT", "SELECT"]);
      // Nothing reaches it through PUBLIC either.
      const [rights] = await owner`
        select has_table_privilege('bench_app', 'terms_acceptances', 'UPDATE') as update,
               has_table_privilege('bench_app', 'terms_acceptances', 'DELETE') as delete,
               has_table_privilege('bench_app', 'terms_acceptances', 'TRUNCATE') as truncate,
               has_table_privilege('bench_app', 'terms_acceptances', 'REFERENCES') as reference,
               has_table_privilege('bench_app', 'terms_acceptances', 'TRIGGER') as trigger`;
      expect({ ...rights }).toEqual({ update: false, delete: false, truncate: false, reference: false, trigger: false });
      // The members' table is as 0007 left it: publishing needed no new right.
      const members = await owner`
        select privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'users' and grantee = 'bench_app'
        order by privilege_type`;
      expect(members.map((grant) => grant.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);
    });

    test("the app connection runs as bench_app, without superuser rights", async () => {
      const [role] = await app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`;
      expect(role).toEqual({ name: "bench_app", superuser: false });
    });
  });
});
