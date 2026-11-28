/**
 * The preflight (preflight.ts): phase 2 may only migrate phase 1's database.
 *
 * The comparison runs without a database. The database tests need a superuser URL and create
 * and drop their own databases, like permanence.test.ts:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import {
  compareMigrations,
  MIGRATIONS_FOLDER,
  PHASE_1_MIGRATION_COUNT,
  preflight,
  readMigrationFiles,
} from "./preflight";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const run = ADMIN_URL ? describe : describe.skip;

describe("comparing recorded migrations with our files", () => {
  const files = readMigrationFiles();
  const recordedUpTo = (count: number) =>
    files.slice(0, count).map((file) => ({ hash: file.hash, createdAt: file.when }));

  test("phase 1's six, or all of ours, match", () => {
    expect(files.slice(0, PHASE_1_MIGRATION_COUNT).map((file) => file.tag)).toEqual([
      "0000_root",
      "0001_email_verification",
      "0002_user_wallets",
      "0003_drop_plain_wallet",
      "0004_encrypted_wallet",
      "0005_wallet_claims",
    ]);
    expect(compareMigrations(files, recordedUpTo(PHASE_1_MIGRATION_COUNT))).toEqual([]);
    expect(compareMigrations(files, recordedUpTo(files.length))).toEqual([]);
  });

  test("fewer than phase 1's six is refused", () => {
    expect(compareMigrations(files, recordedUpTo(5))).toHaveLength(1);
    expect(compareMigrations(files, [])).toHaveLength(1);
  });

  test("a different hash or timestamp is refused", () => {
    const otherHash = recordedUpTo(PHASE_1_MIGRATION_COUNT);
    otherHash[3] = { ...otherHash[3], hash: "0".repeat(64) };
    expect(compareMigrations(files, otherHash)).toEqual(["migration 4 in the database is not 0003_drop_plain_wallet"]);

    const otherTime = recordedUpTo(PHASE_1_MIGRATION_COUNT);
    otherTime[5] = { ...otherTime[5], createdAt: otherTime[5].createdAt + 1 };
    expect(compareMigrations(files, otherTime)).toEqual(["migration 6 in the database is not 0005_wallet_claims"]);
  });

  test("a recorded migration we don't have is refused", () => {
    const extra = [...recordedUpTo(files.length), { hash: "f".repeat(64), createdAt: Date.now() }];
    expect(compareMigrations(files, extra)).toEqual([`migration ${files.length + 1} in the database has no file here`]);
  });
});

run("the preflight against real databases", () => {
  const names = {
    phase1: "bench_test_preflight_phase1",
    empty: "bench_test_preflight_empty",
    tampered: "bench_test_preflight_tampered",
  };
  let admin: postgres.Sql;
  let phase1Folder: string;

  const urlFor = (name: string) => {
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${name}`;
    return url.toString();
  };

  async function migrateTo(name: string, migrationsFolder: string) {
    const sql = postgres(urlFor(name), { max: 1, onnotice: () => {} });
    await migrate(drizzle(sql), { migrationsFolder });
    await sql.end();
  }

  async function recordedCount(name: string) {
    const sql = postgres(urlFor(name), { max: 1, onnotice: () => {} });
    const [{ n }] = await sql<[{ n: string }]>`select count(*) as n from drizzle.__drizzle_migrations`;
    await sql.end();
    return Number(n);
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    for (const name of Object.values(names)) {
      await admin.unsafe(`drop database if exists "${name}" with (force)`).simple();
      await admin.unsafe(`create database "${name}"`).simple();
    }
    // Phase 1's state: a copy of our migrations folder whose journal stops after 0005.
    phase1Folder = mkdtempSync(join(tmpdir(), "bench-phase1-migrations-"));
    cpSync(MIGRATIONS_FOLDER, phase1Folder, { recursive: true });
    const journalPath = join(phase1Folder, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as { entries: unknown[] };
    journal.entries = journal.entries.slice(0, PHASE_1_MIGRATION_COUNT);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    await migrateTo(names.phase1, phase1Folder);
  }, 60_000);

  afterAll(async () => {
    for (const name of Object.values(names)) {
      await admin?.unsafe(`drop database if exists "${name}" with (force)`).simple();
    }
    await admin?.end();
    if (phase1Folder) rmSync(phase1Folder, { recursive: true, force: true });
  }, 60_000);

  test("phase 1's database passes, with phase 2's migrations still to apply", async () => {
    const report = await preflight(urlFor(names.phase1));
    expect(report.problems).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.applied).toHaveLength(PHASE_1_MIGRATION_COUNT);
    expect(report.pending).toEqual([
      "0006_permanent_connections",
      "0007_app_role",
      "0008_pending_closes",
      "0009_token_events",
      "0010_whole_slot_cursors",
      "0011_onboarding_and_publishing",
      "0012_token_holders",
      "0013_drop_pending_closes",
      "0014_passkeys",
      "0015_token_files",
      "0016_trust_levels",
      "0017_closing_soon",
      "0018_member_rules",
      "0019_one_passkey",
      "0020_daily_budgets",
    ]);
    expect(report.counts).toEqual({ members: 0, membersWithoutWallet: 0, connections: 0, pendingInvites: 0 });
  });

  test("it only reads: the database still has just phase 1's migrations", async () => {
    await preflight(urlFor(names.phase1));
    expect(await recordedCount(names.phase1)).toBe(PHASE_1_MIGRATION_COUNT);
  });

  test("after phase 2's migrations it still passes, with nothing left to apply", async () => {
    await migrateTo(names.phase1, MIGRATIONS_FOLDER);
    const report = await preflight(urlFor(names.phase1));
    expect(report.ok).toBe(true);
    expect(report.pending).toEqual([]);
  });

  test("an empty database is refused", async () => {
    const report = await preflight(urlFor(names.empty));
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual(["no drizzle migrations table: this is not phase 1's database"]);
  });

  test("a database whose records differ from phase 1's is refused", async () => {
    await migrateTo(names.tampered, MIGRATIONS_FOLDER);
    const sql = postgres(urlFor(names.tampered), { max: 1, onnotice: () => {} });
    await sql`update drizzle.__drizzle_migrations set hash = ${"0".repeat(64)}
      where created_at = (select min(created_at) from drizzle.__drizzle_migrations)`;
    await sql.end();
    const report = await preflight(urlFor(names.tampered));
    expect(report.ok).toBe(false);
    expect(report.problems).toEqual(["migration 1 in the database is not 0000_root"]);
  });
});
