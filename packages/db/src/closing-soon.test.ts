/**
 * The table of migration 0017 against a real Postgres: `closing_soon`, an owner's "closing soon" signal
 * (app/lib/server/closing-soon.ts; docs/creator-withdrawal-model.md, Closing the trusted sale, rule 7).
 * What it holds, that it holds no wallet and no token, that a row belongs to a member and goes with
 * them, and what the app's role may do with it: read a signal, add one and move it forward, never
 * remove one, so a signal can't be taken back early (docs/connections-and-approvals.md, Storage
 * rules 3 and 6). When a press may move it forward is the app's statement's to say, and is tested
 * with it (app/lib/server/closing-soon.test.ts).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { closingSoon } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_closing_soon";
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
const FOREIGN_KEY_VIOLATION = "23503";
const NOT_NULL_VIOLATION = "23502";
const NO_PRIVILEGE = "42501"; // insufficient_privilege

/** A member's id that no member has. */
const NOBODY = "00000000-0000-4000-8000-000000000000";
const PRESSED = new Date("2026-11-27T10:00:00.000Z");
const LATER = new Date("2026-11-30T10:00:00.000Z");

describe("migration 0017", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[17];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 17, tag: "0017_closing_soon" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 17)) expect(entry.when).toBeLessThan(own.when);
  });

  test("creates the one table, its key to the member and the app's grant, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0017_closing_soon.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual([
      [
        'CREATE TABLE "closing_soon" (',
        '\t"user_id" uuid PRIMARY KEY NOT NULL,',
        '\t"activated_at" timestamp with time zone NOT NULL',
        ");",
      ].join("\n"),
      'ALTER TABLE "closing_soon" ADD CONSTRAINT "closing_soon_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;',
      'GRANT SELECT, INSERT, UPDATE ON TABLE "closing_soon" TO "bench_app";',
    ]);
  });

  test("its snapshot is 0016's plus the table", () => {
    const before = snapshot("0016");
    const after = snapshot("0017");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(Object.keys(after.tables["public.closing_soon"].columns)).toEqual(["user_id", "activated_at"]);
    // Without it, nothing but the ids differs.
    delete after.tables["public.closing_soon"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("closing soon", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let appDb: PostgresJsDatabase;
  let member: string;
  let other: string;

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

  /** A member, by the owner: their id. */
  async function memberRow(xUserId: string): Promise<string> {
    const [row] = await owner`insert into users (x_user_id, x_handle) values (${xUserId}, ${`x${xUserId}`}) returning id`;
    return row.id as string;
  }

  beforeEach(async () => {
    await owner`truncate table closing_soon`;
    await owner`delete from users`;
    member = await memberRow("1001");
    other = await memberRow("1002");
  });

  /**
   * When a member's signal was activated, in Unix milliseconds, as Postgres counts them: the owner's
   * connection hands timestamps over as text since drizzle's migrator set its parsers.
   */
  async function signalMs(userId: string): Promise<number> {
    const [row] = await owner`
      select floor(extract(epoch from activated_at) * 1000)::bigint as ms from closing_soon where user_id = ${userId}`;
    return Number(row.ms);
  }

  /** A signal, by the owner. postgres.js takes a moment as its ISO text. */
  const signalOf = (userId: string, at: Date = PRESSED) =>
    owner`insert into closing_soon (user_id, activated_at) values (${userId}, ${at.toISOString()})`;

  describe("the table", () => {
    test("holds a member and a time: nothing else", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'closing_soon'
        order by ordinal_position`;
      expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable, c.column_default])).toEqual([
        ["user_id", "uuid", "NO", null],
        ["activated_at", "timestamp with time zone", "NO", null],
      ]);
      // Storage rule 6: no wallet, token or mint next to a member; nor anything a mail went to.
      for (const column of columns)
        expect(String(column.column_name)).not.toMatch(/wallet|lookup|mint|token|email|address|handle/);
    });

    test("its only constraints are the key and the member it belongs to, who takes it with them", async () => {
      // Postgres 18 also lists each NOT NULL, as type n.
      const constraints = await owner`
        select conname, contype, confdeltype, confrelid::regclass::text as refers_to from pg_constraint
        where conrelid = 'closing_soon'::regclass and contype <> 'n'
        order by conname`;
      expect(constraints.map((c) => [c.conname, c.contype, c.contype === "f" ? c.confdeltype : null, c.contype === "f" ? c.refers_to : null])).toEqual([
        ["closing_soon_pkey", "p", null, null],
        ["closing_soon_user_id_users_id_fk", "f", "c", "users"],
      ]);
    });

    test("one signal per member, and none without one", async () => {
      await signalOf(member);
      expect(await failure(() => signalOf(member, LATER))).toBe(UNIQUE_VIOLATION);
      await signalOf(other);
      expect(await failure(() => signalOf(NOBODY))).toBe(FOREIGN_KEY_VIOLATION);
      expect(await failure(() => owner`insert into closing_soon (user_id) values (${NOBODY})`)).toBe(NOT_NULL_VIOLATION);
      const [{ total }] = await owner`select count(*)::int as total from closing_soon`;
      expect(total).toBe(2);
    });

    test("keeps the moment to the millisecond, as a moment, not a local time", async () => {
      await signalOf(member, new Date("2026-11-27T10:00:00.123Z"));
      await owner`set time zone 'Pacific/Auckland'`;
      try {
        expect(await signalMs(member)).toBe(Date.parse("2026-11-27T10:00:00.123Z"));
      } finally {
        await owner`reset time zone`;
      }
    });

    test("a member's signal goes with the member", async () => {
      await signalOf(member);
      await signalOf(other);
      await owner`delete from users where id = ${member}`;
      const rows = await owner`select user_id from closing_soon`;
      expect(rows.map((row) => row.user_id)).toEqual([other]);
    });
  });

  describe("the app's role", () => {
    test("adds a signal, reads it and moves it forward", async () => {
      await appDb.insert(closingSoon).values({ userId: member, activatedAt: PRESSED });
      await appDb.update(closingSoon).set({ activatedAt: LATER }).where(eq(closingSoon.userId, member));
      const rows = await appDb.select().from(closingSoon);
      expect(rows).toEqual([{ userId: member, activatedAt: LATER }]);
    });

    test("may send an insert that moves a signal forward on conflict, as a press does", async () => {
      await signalOf(member);
      const moved = await appDb
        .insert(closingSoon)
        .values({ userId: member, activatedAt: LATER })
        .onConflictDoUpdate({ target: closingSoon.userId, set: { activatedAt: sql`excluded.activated_at` } })
        .returning({ activatedAt: closingSoon.activatedAt });
      expect(moved).toEqual([{ activatedAt: LATER }]);
    });

    test("can't remove a signal or empty the table: a signal can't be taken back", async () => {
      await signalOf(member);
      expect(await failure(() => appDb.delete(closingSoon).where(eq(closingSoon.userId, member)))).toBe(NO_PRIVILEGE);
      expect(await failure(() => appDb.delete(closingSoon))).toBe(NO_PRIVILEGE);
      expect(await failure(() => app`truncate table closing_soon`)).toBe(NO_PRIVILEGE);
      expect(await signalMs(member)).toBe(PRESSED.getTime());
    });
  });
});
