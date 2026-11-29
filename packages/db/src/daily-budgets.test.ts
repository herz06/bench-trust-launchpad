/**
 * The two tables of migration 0020 against a real Postgres: `mail_day_counts`, how many of Bench's
 * mails of each kind went out on a day, for everyone and of each security kind to one address (the
 * verification round's N-06; the follow-up round's 05-2), and `payer_day_spend`, what
 * Bench's payer paid on a day, by kind, for everyone, per member and for the settle job (N-07). What
 * they hold, that they hold nothing of a mail, a wallet or a token, and what the app's role may do
 * with them. How the app counts against them is tested with app/lib/server/mail-caps.ts and
 * payer-budget.ts.
 *
 * Run on Linux, with a superuser URL; the test creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_daily_budgets";
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const TAG = "0020_daily_budgets";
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
const CHECK_VIOLATION = "23514";
const NO_PRIVILEGE = "42501"; // insufficient_privilege

describe("migration 0020", () => {
  const journal = () => JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
  const snapshot = (tag: string) =>
    JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag.slice(0, 4)}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const entries = journal().entries;
    const own = entries.find((entry) => entry.tag === TAG);
    expect(own?.idx).toBe(20);
    // Last in the journal, and newer than every one before it: Drizzle applies a migration only if
    // it is newer than the last one the database recorded.
    expect(entries[entries.length - 1].tag).toBe(TAG);
    for (const entry of entries.slice(0, -1)) expect(entry.when).toBeLessThan(own!.when);
  });

  test("creates the two tables and the app's grants, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/${TAG}.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual([
      [
        'CREATE TABLE "mail_day_counts" (',
        '\t"day" date NOT NULL,',
        '\t"kind" text NOT NULL,',
        '\t"scope" text NOT NULL,',
        '\t"sent" integer DEFAULT 0 NOT NULL,',
        '\tCONSTRAINT "mail_day_counts_day_kind_scope_pk" PRIMARY KEY("day","kind","scope"),',
        '\tCONSTRAINT "mail_day_counts_sent" CHECK ("mail_day_counts"."sent" >= 0)',
        ");",
      ].join("\n"),
      [
        'CREATE TABLE "payer_day_spend" (',
        '\t"day" date NOT NULL,',
        '\t"kind" text NOT NULL,',
        '\t"scope" text NOT NULL,',
        '\t"lamports" bigint DEFAULT 0 NOT NULL,',
        '\tCONSTRAINT "payer_day_spend_day_kind_scope_pk" PRIMARY KEY("day","kind","scope"),',
        '\tCONSTRAINT "payer_day_spend_lamports" CHECK ("payer_day_spend"."lamports" >= 0)',
        ");",
      ].join("\n"),
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "mail_day_counts" TO "bench_app";',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE "payer_day_spend" TO "bench_app";',
    ]);
  });

  test("its snapshot is the one before it plus the two tables", () => {
    const entries = journal().entries;
    const at = entries.findIndex((entry) => entry.tag === TAG);
    const before = snapshot(entries[at - 1].tag);
    const after = snapshot(TAG);
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(Object.keys(after.tables["public.mail_day_counts"].columns)).toEqual(["day", "kind", "scope", "sent"]);
    expect(Object.keys(after.tables["public.payer_day_spend"].columns)).toEqual([
      "day",
      "kind",
      "scope",
      "lamports",
    ]);
    delete after.tables["public.mail_day_counts"];
    delete after.tables["public.payer_day_spend"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("the daily counts", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`truncate table mail_day_counts, payer_day_spend`;
  });

  test("they hold a day, a kind, a scope and a number: nothing of a mail, a wallet or a token", async () => {
    const columns = await owner`
      select table_name, column_name, data_type, is_nullable, column_default
      from information_schema.columns
      where table_schema = 'public' and table_name in ('mail_day_counts', 'payer_day_spend')
      order by table_name, ordinal_position`;
    expect(columns.map((c) => [c.table_name, c.column_name, c.data_type, c.is_nullable, c.column_default])).toEqual([
      ["mail_day_counts", "day", "date", "NO", null],
      ["mail_day_counts", "kind", "text", "NO", null],
      ["mail_day_counts", "scope", "text", "NO", null],
      ["mail_day_counts", "sent", "integer", "NO", "0"],
      ["payer_day_spend", "day", "date", "NO", null],
      ["payer_day_spend", "kind", "text", "NO", null],
      ["payer_day_spend", "scope", "text", "NO", null],
      ["payer_day_spend", "lamports", "bigint", "NO", "0"],
    ]);
    for (const column of columns)
      expect(String(column.column_name)).not.toMatch(/wallet|mint|token|email|address|handle/);
  });

  test("one row a day, a kind and a scope, in both; never below nothing", async () => {
    await app`insert into mail_day_counts (day, kind, scope, sent) values ('2026-11-28', 'code', 'all', 1)`;
    expect(
      await failure(() => app`insert into mail_day_counts (day, kind, scope) values ('2026-11-28', 'code', 'all')`),
    ).toBe(UNIQUE_VIOLATION);
    // An address's row beside the kind's, and the next day's.
    await app`insert into mail_day_counts (day, kind, scope) values ('2026-11-28', 'code', 'a.x')`;
    await app`insert into mail_day_counts (day, kind, scope) values ('2026-11-29', 'code', 'all')`;
    expect(await failure(() => app`insert into mail_day_counts (day, kind) values ('2026-11-30', 'code')`)).toBe(
      NOT_NULL_VIOLATION,
    );
    expect(await failure(() => app`update mail_day_counts set sent = -1 where kind = 'code'`)).toBe(CHECK_VIOLATION);

    await app`insert into payer_day_spend (day, kind, scope, lamports) values ('2026-11-28', 'deposit', 'all', 15000)`;
    await app`insert into payer_day_spend (day, kind, scope, lamports) values ('2026-11-28', 'deposit', 'm-1', 15000)`;
    expect(
      await failure(() => app`insert into payer_day_spend (day, kind, scope) values ('2026-11-28', 'deposit', 'all')`),
    ).toBe(UNIQUE_VIOLATION);
    expect(await failure(() => app`update payer_day_spend set lamports = -1`)).toBe(CHECK_VIOLATION);
  });

  test("the app's role reads, adds, counts up and removes old days of both; truncates neither", async () => {
    await app`insert into mail_day_counts (day, kind, scope, sent) values ('2026-11-28', 'notice', 'all', 1)`;
    await app`update mail_day_counts set sent = sent + 1 where kind = 'notice'`;
    const [{ sent }] = await app`select sent from mail_day_counts where kind = 'notice'`;
    expect(sent).toBe(2);
    // An address's old rows go (mail-caps.ts prunes them after a week).
    await app`insert into mail_day_counts (day, kind, scope, sent) values ('2026-11-01', 'notice', 'a.x', 3)`;
    await app`delete from mail_day_counts where scope <> 'all' and day < '2026-11-21'`;
    const [{ kept }] = await app`select count(*)::int as kept from mail_day_counts`;
    expect(kept).toBe(1);
    expect(await failure(() => app`truncate table mail_day_counts`)).toBe(NO_PRIVILEGE);

    await app`insert into payer_day_spend (day, kind, scope, lamports) values ('2026-11-01', 'settle_job', 'job', 5)`;
    await app`update payer_day_spend set lamports = lamports + 5`;
    await app`delete from payer_day_spend where day < '2026-11-21'`;
    const [{ rows }] = await app`select count(*)::int as rows from payer_day_spend`;
    expect(rows).toBe(0);
    expect(await failure(() => app`truncate table payer_day_spend`)).toBe(NO_PRIVILEGE);
  });
});
