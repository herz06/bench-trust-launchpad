/**
 * Migration 0013 against a real Postgres: it drops the `pending_closes` table, and nothing else.
 * Migration 0008 made the table for the owners' signed closes on Bench's durable nonce accounts,
 * which Bench kept and sent again until they landed. Since 2026-11-15 a close runs on a recent
 * blockhash, so one that hasn't landed can't land later, and nothing is kept
 * (docs/creator-withdrawal-model.md, Launch reliability, item 1).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_drop_pending_closes";
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const run = ADMIN_URL ? describe : describe.skip;

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

/** The migration's statements, as Drizzle runs them, without the comment lines. */
const statements = () =>
  readFileSync(`${MIGRATIONS}/0013_drop_pending_closes.sql`, "utf8")
    .split("--> statement-breakpoint")
    .map((statement) => statement.replace(/^--.*$/gm, "").trim())
    .filter((statement) => statement !== "");

describe("migration 0013", () => {
  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[13];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 13, tag: "0013_drop_pending_closes" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 13)) expect(entry.when).toBeLessThan(own.when);
    // Later migrations (0014 on) come after it.
    for (const entry of journal.entries.slice(14)) expect(entry.when).toBeGreaterThan(own.when);
  });

  test("drops pending_closes once it is empty, and touches nothing else", () => {
    const [guard, drop, ...rest] = statements();
    expect(guard).toStartWith("DO $$");
    expect(guard).toContain('IF EXISTS (SELECT 1 FROM "pending_closes") THEN');
    expect(guard).toContain("RAISE EXCEPTION");
    // No CASCADE: nothing else may go with it.
    expect(drop).toBe('DROP TABLE "pending_closes";');
    expect(rest).toEqual([]);
  });
});

run("after migration 0013", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();

    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
  }, 60_000);

  afterAll(async () => {
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin?.end();
  }, 60_000);

  test("pending_closes is gone", async () => {
    const [row] = await owner`select to_regclass('public.pending_closes') as found`;
    expect(row.found).toBeNull();
  });

  test("0007's grants on the other tables are as they were", async () => {
    // Every table the app's role can reach, later migrations' tables included (0009's are
    // checked in token-events.test.ts, 0011's in onboarding-and-publishing.test.ts, 0012's in
    // token-holders.test.ts, 0014's in passkeys.test.ts, 0016's in trust-levels.test.ts, 0018's
    // in member-rules.test.ts, 0019's in one-passkey.test.ts, 0020's in
    // daily-budgets.test.ts).
    const grants = await owner`
      select table_name, string_agg(privilege_type, ',' order by privilege_type) as privileges
      from information_schema.role_table_grants
      where table_schema = 'public' and grantee = 'bench_app'
      group by table_name order by table_name`;
    expect(grants.map((grant) => [grant.table_name, grant.privileges])).toEqual([
      ["access_requests", "INSERT,SELECT,UPDATE"],
      ["closing_soon", "INSERT,SELECT,UPDATE"],
      ["connection_requests", "INSERT,SELECT,UPDATE"],
      ["connections", "INSERT,SELECT"],
      ["mail_day_counts", "DELETE,INSERT,SELECT,UPDATE"],
      ["passkeys", "INSERT,SELECT,UPDATE"],
      ["payer_day_spend", "DELETE,INSERT,SELECT,UPDATE"],
      ["pending_sign_ins", "DELETE,INSERT,SELECT,UPDATE"],
      ["pull_check_outflows", "INSERT,SELECT"],
      ["pull_checks", "INSERT,SELECT"],
      ["recovery_code_events", "DELETE,INSERT,SELECT"],
      ["recovery_codes", "DELETE,INSERT,SELECT,UPDATE"],
      ["session_epochs", "INSERT,SELECT,UPDATE"],
      ["sessions", "DELETE,INSERT,SELECT"],
      ["terms_acceptances", "INSERT,SELECT"],
      ["token_event_cursors", "INSERT,SELECT,UPDATE"],
      ["token_events", "INSERT,SELECT"],
      ["token_files", "INSERT,SELECT,UPDATE"],
      ["token_holder_reads", "INSERT,SELECT,UPDATE"],
      ["token_holders", "DELETE,INSERT,SELECT"],
      ["trust_levels", "DELETE,INSERT,SELECT"],
      ["unkeyed_sessions", "SELECT"],
      ["users", "INSERT,SELECT,UPDATE"],
      ["wallet_claims", "DELETE,INSERT,SELECT,UPDATE"],
      ["webauthn_challenges", "DELETE,INSERT,SELECT"],
    ]);
  });

  test("refuses to drop the table while it still holds a signed close, and drops it once empty", async () => {
    // A row left from 0008's time: a signed close on a durable nonce account, which can still land
    // until that account is closed. The guard reads nothing but whether a row exists.
    await owner.unsafe(`create table "pending_closes" ("nonce_account" text primary key, "transaction" text not null)`);
    await owner.unsafe(`insert into "pending_closes" values ('nonce account', 'signed close')`);
    const [guard, drop] = statements();
    // postgres.js's query is only promise-like: caught as it is awaited.
    let refusal: unknown;
    try {
      await owner.unsafe(guard);
    } catch (error) {
      refusal = error;
    }
    expect(String(refusal)).toContain("close Bench's durable nonce accounts first");
    const [kept] = await owner`select to_regclass('public.pending_closes') as found`;
    expect(kept.found).not.toBeNull();

    await owner.unsafe(`delete from "pending_closes"`);
    await owner.unsafe(guard);
    await owner.unsafe(drop);
    const [row] = await owner`select to_regclass('public.pending_closes') as found`;
    expect(row.found).toBeNull();
  });
});
