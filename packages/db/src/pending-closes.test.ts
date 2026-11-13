/**
 * The `pending_closes` table (migration 0008) against a real Postgres: what it holds, and what
 * the app's role may do with it (docs/connections-and-approvals.md, Storage rule 3: every
 * migration that adds a table grants bench_app exactly what the app needs there).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, asc, eq } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { pendingCloses } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_pending_closes";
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
const NOT_NULL_VIOLATION = "23502";
const NO_PRIVILEGE = "42501"; // insufficient_privilege

describe("migration 0008", () => {
  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[8];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 8, tag: "0008_pending_closes" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 8)) expect(entry.when).toBeLessThan(own.when);
  });

  test("creates the table and grants the app's role, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0008_pending_closes.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toHaveLength(2);
    expect(statements[0]).toStartWith('CREATE TABLE "pending_closes"');
    expect(statements[1]).toBe('GRANT SELECT, INSERT, DELETE ON TABLE "pending_closes" TO "bench_app";');
  });
});

run("pending_closes", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let appDb: PostgresJsDatabase;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();

    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });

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
    await owner`truncate table pending_closes`;
  });

  // ---- what the table holds ------------------------------------------------------------------

  describe("the table", () => {
    test("holds the nonce account, the signed transaction and when the row was made: nothing else", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'pending_closes'
        order by ordinal_position`;
      expect(columns.map((column) => ({ ...column }))).toEqual([
        { column_name: "nonce_account", data_type: "text", is_nullable: "NO", column_default: null },
        { column_name: "transaction", data_type: "text", is_nullable: "NO", column_default: null },
        { column_name: "created_at", data_type: "timestamp with time zone", is_nullable: "NO", column_default: "now()" },
      ]);
    });

    test("names no member: no reference to any other table", async () => {
      // Its only constraint is the primary key (Postgres 18 also lists each NOT NULL, as type n).
      const constraints = await owner`
        select conname, contype from pg_constraint
        where conrelid = 'pending_closes'::regclass and contype <> 'n' order by conname`;
      expect(constraints.map((constraint) => [constraint.conname, constraint.contype])).toEqual([
        ["pending_closes_pkey", "p"],
      ]);
      const references = await owner`
        select conname from pg_constraint where confrelid = 'pending_closes'::regclass`;
      expect(references).toHaveLength(0);
    });

    test("the nonce account is the primary key: a second claim fails", async () => {
      await owner`insert into pending_closes (nonce_account, transaction) values ('nonce-a', 'first')`;
      expect(
        await failure(() => owner`insert into pending_closes (nonce_account, transaction) values ('nonce-a', 'second')`),
      ).toBe(UNIQUE_VIOLATION);
      // Another nonce account is another claim.
      await owner`insert into pending_closes (nonce_account, transaction) values ('nonce-b', 'second')`;
      const rows = await owner`select nonce_account, transaction from pending_closes order by nonce_account`;
      expect(rows.map((row) => [row.nonce_account, row.transaction])).toEqual([
        ["nonce-a", "first"],
        ["nonce-b", "second"],
      ]);
    });

    test("a row needs its transaction", async () => {
      expect(await failure(() => owner`insert into pending_closes (nonce_account) values ('nonce-a')`)).toBe(
        NOT_NULL_VIOLATION,
      );
    });
  });

  // ---- the app's role ------------------------------------------------------------------------

  describe("the app's role (bench_app)", () => {
    test("is what the app connection runs as, without superuser rights", async () => {
      const [role] = await app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`;
      expect(role).toEqual({ name: "bench_app", superuser: false });
    });

    test("is granted exactly select, insert and delete", async () => {
      const grants = await owner`
        select privilege_type from information_schema.role_table_grants
        where table_schema = 'public' and table_name = 'pending_closes' and grantee = 'bench_app'
        order by privilege_type`;
      expect(grants.map((grant) => grant.privilege_type)).toEqual(["DELETE", "INSERT", "SELECT"]);
      // Nothing reaches it through PUBLIC either.
      const [rights] = await owner`
        select has_table_privilege('bench_app', 'pending_closes', 'UPDATE') as update,
               has_table_privilege('bench_app', 'pending_closes', 'TRUNCATE') as truncate,
               has_table_privilege('bench_app', 'pending_closes', 'REFERENCES') as reference,
               has_table_privilege('bench_app', 'pending_closes', 'TRIGGER') as trigger`;
      expect({ ...rights }).toEqual({ update: false, truncate: false, reference: false, trigger: false });
    });

    test("can claim, read and release, as the app does", async () => {
      // The claim: an insert that does nothing when the nonce account is taken.
      const claim = (nonceAccount: string, transaction: string) =>
        appDb
          .insert(pendingCloses)
          .values({ nonceAccount, transaction })
          .onConflictDoNothing({ target: pendingCloses.nonceAccount })
          .returning({ nonceAccount: pendingCloses.nonceAccount });
      expect(await claim("nonce-a", "first")).toEqual([{ nonceAccount: "nonce-a" }]);
      expect(await claim("nonce-a", "second")).toEqual([]);
      expect(await claim("nonce-b", "third")).toEqual([{ nonceAccount: "nonce-b" }]);

      const rows = await appDb.select().from(pendingCloses).orderBy(asc(pendingCloses.nonceAccount));
      expect(rows.map((row) => [row.nonceAccount, row.transaction])).toEqual([
        ["nonce-a", "first"],
        ["nonce-b", "third"],
      ]);
      expect(rows[0].createdAt).toBeInstanceOf(Date);

      // The release: only the row that still holds the transaction the app read.
      const release = (nonceAccount: string, transaction: string) =>
        appDb
          .delete(pendingCloses)
          .where(and(eq(pendingCloses.nonceAccount, nonceAccount), eq(pendingCloses.transaction, transaction)))
          .returning({ nonceAccount: pendingCloses.nonceAccount });
      expect(await release("nonce-a", "second")).toEqual([]);
      expect(await release("nonce-a", "first")).toEqual([{ nonceAccount: "nonce-a" }]);
      const [{ total }] = await owner`select count(*)::int as total from pending_closes`;
      expect(total).toBe(1);
    });

    test("can't change a row, empty the table or alter it", async () => {
      await owner`insert into pending_closes (nonce_account, transaction) values ('nonce-a', 'first')`;
      const forbidden = [
        () => app`update pending_closes set transaction = 'another'`,
        () => app`update pending_closes set created_at = now()`,
        () => app`truncate table pending_closes`,
        () => app`alter table pending_closes add column member_id uuid`,
        () => app`drop table pending_closes`,
        // An upsert that would change the row needs UPDATE too.
        () => app`insert into pending_closes (nonce_account, transaction) values ('nonce-a', 'another')
                  on conflict (nonce_account) do update set transaction = excluded.transaction`,
      ];
      for (const statement of forbidden) expect(await failure(statement)).toBe(NO_PRIVILEGE);
      const rows = await owner`select nonce_account, transaction from pending_closes`;
      expect(rows.map((row) => [row.nonce_account, row.transaction])).toEqual([["nonce-a", "first"]]);
    });

    test("0007's grants on the other tables are as they were", async () => {
      // Every table the app's role can reach, later migrations' tables included (0009's are
      // checked in token-events.test.ts, 0011's in onboarding-and-publishing.test.ts, 0012's in
      // token-holders.test.ts).
      const grants = await owner`
        select table_name, string_agg(privilege_type, ',' order by privilege_type) as privileges
        from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'bench_app'
        group by table_name order by table_name`;
      expect(grants.map((grant) => [grant.table_name, grant.privileges])).toEqual([
        ["access_requests", "INSERT,SELECT,UPDATE"],
        ["connection_requests", "INSERT,SELECT,UPDATE"],
        ["connections", "INSERT,SELECT"],
        ["pending_closes", "DELETE,INSERT,SELECT"],
        ["pull_check_outflows", "INSERT,SELECT"],
        ["pull_checks", "INSERT,SELECT"],
        ["sessions", "DELETE,INSERT,SELECT"],
        ["terms_acceptances", "INSERT,SELECT"],
        ["token_event_cursors", "INSERT,SELECT,UPDATE"],
        ["token_events", "INSERT,SELECT"],
        ["token_holder_reads", "INSERT,SELECT,UPDATE"],
        ["token_holders", "DELETE,INSERT,SELECT"],
        ["users", "INSERT,SELECT,UPDATE"],
        ["wallet_claims", "DELETE,INSERT,SELECT,UPDATE"],
      ]);
    });
  });
});
