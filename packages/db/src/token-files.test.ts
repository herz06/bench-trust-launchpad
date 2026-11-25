/**
 * The table of migration 0015 against a real Postgres: `token_files`, each token number's metadata
 * file uploaded ahead of its token (app/lib/server/token-files.ts). What it holds, that it names no
 * member, wallet or lookup hash, the links and hashes it accepts, and what the app's role may do
 * with it (docs/creator-withdrawal-model.md, Token metadata; docs/connections-and-approvals.md,
 * Storage rule 6).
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
import { tokenFiles } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_token_files";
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
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const ID = "a".repeat(43);
const URI = `https://arweave.net/${ID}`;
const SHA = "0".repeat(64);

describe("migration 0015", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[15];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 15, tag: "0015_token_files" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 15)) expect(entry.when).toBeLessThan(own.when);
  });

  test("creates the one table and the app's grant, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0015_token_files.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual([
      [
        'CREATE TABLE "token_files" (',
        '\t"token_number" integer PRIMARY KEY NOT NULL,',
        '\t"uri" text NOT NULL,',
        '\t"content_sha256" text NOT NULL,',
        '\t"storage_kind" text NOT NULL,',
        '\t"uploaded_at" timestamp with time zone NOT NULL,',
        '\tCONSTRAINT "token_files_number" CHECK ("token_files"."token_number" between 1 and 99999999),',
        "\tCONSTRAINT \"token_files_uri\" CHECK (\"token_files\".\"uri\" ~ '^https://arweave\\.net/[A-Za-z0-9_-]{43}$'),",
        "\tCONSTRAINT \"token_files_sha256\" CHECK (\"token_files\".\"content_sha256\" ~ '^[0-9a-f]{64}$'),",
        "\tCONSTRAINT \"token_files_storage_kind\" CHECK (\"token_files\".\"storage_kind\" in ('arweave', 'fake'))",
        ");",
      ].join("\n"),
      'GRANT SELECT, INSERT, UPDATE ON TABLE "token_files" TO "bench_app";',
    ]);
  });

  test("its snapshot is 0014's plus the table", () => {
    const before = snapshot("0014");
    const after = snapshot("0015");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(Object.keys(after.tables["public.token_files"].columns)).toEqual([
      "token_number",
      "uri",
      "content_sha256",
      "storage_kind",
      "uploaded_at",
    ]);
    // Without it, nothing but the ids differs.
    delete after.tables["public.token_files"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("token files", () => {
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
    await owner`truncate table token_files`;
  });

  /** A row, by the owner. */
  const fileOf = (number: number, values: { uri?: string; sha?: string; kind?: string } = {}) =>
    owner`insert into token_files (token_number, uri, content_sha256, storage_kind, uploaded_at)
          values (${number}, ${values.uri ?? URI}, ${values.sha ?? SHA}, ${values.kind ?? "arweave"}, now())`;

  describe("the table", () => {
    test("holds a number, its file's link, the file's SHA-256, where it went and when: nothing else", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'token_files'
        order by ordinal_position`;
      expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable, c.column_default])).toEqual([
        ["token_number", "integer", "NO", null],
        ["uri", "text", "NO", null],
        ["content_sha256", "text", "NO", null],
        ["storage_kind", "text", "NO", null],
        ["uploaded_at", "timestamp with time zone", "NO", null],
      ]);
      // Storage rule 6: nothing here says whose the number is.
      for (const column of columns)
        expect(String(column.column_name)).not.toMatch(/owner|member|user|handle|wallet|lookup|email|x_/);
    });

    test("its only constraints are the key and the four checks: it points at no other table", async () => {
      // Postgres 18 also lists each NOT NULL, as type n.
      const constraints = await owner`
        select conname, contype from pg_constraint
        where conrelid = 'token_files'::regclass and contype <> 'n'
        order by conname`;
      expect(constraints.map((c) => [c.conname, c.contype])).toEqual([
        ["token_files_number", "c"],
        ["token_files_pkey", "p"],
        ["token_files_sha256", "c"],
        ["token_files_storage_kind", "c"],
        ["token_files_uri", "c"],
      ]);
    });

    test("one file per number", async () => {
      await fileOf(7);
      expect(await failure(() => fileOf(7))).toBe(UNIQUE_VIOLATION);
      await fileOf(8);
      const [{ total }] = await owner`select count(*)::int as total from token_files`;
      expect(total).toBe(2);
    });

    test("a token number the program accepts: 1 to 99,999,999", async () => {
      await fileOf(1);
      await fileOf(99_999_999);
      for (const number of [0, -1, 100_000_000])
        expect(await failure(() => fileOf(number))).toBe(CHECK_VIOLATION);
    });

    test("only the link create_token accepts: https://arweave.net/ and a 43-character id", async () => {
      await fileOf(1, { uri: `https://arweave.net/${"A0_-".repeat(10)}abc` });
      const refused = [
        `http://arweave.net/${ID}`,
        `https://arweave.net/${ID}a`,
        `https://arweave.net/${ID.slice(1)}`,
        `https://arweave.net/${ID.slice(1)}=`,
        `https://arweave.net/${ID}/`,
        `https://arweaveXnet/${ID}`,
        `https://ardrive.net/${ID}`,
        `https://bench.markets/${ID}`,
        ` https://arweave.net/${ID}`,
        "",
      ];
      for (const [i, uri] of refused.entries())
        expect(await failure(() => fileOf(10 + i, { uri }))).toBe(CHECK_VIOLATION);
    });

    test("a SHA-256 as 64 lower-case hex digits", async () => {
      await fileOf(1, { sha: "0123456789abcdef".repeat(4) });
      for (const [i, sha] of ["A".repeat(64), "0".repeat(63), "0".repeat(65), "g".repeat(64), ""].entries())
        expect(await failure(() => fileOf(10 + i, { sha }))).toBe(CHECK_VIOLATION);
    });

    test("uploaded to Arweave or the fake storage, nowhere else", async () => {
      await fileOf(1, { kind: "arweave" });
      await fileOf(2, { kind: "fake" });
      for (const [i, kind] of ["ARWEAVE", "turbo", "", "ipfs"].entries())
        expect(await failure(() => fileOf(10 + i, { kind }))).toBe(CHECK_VIOLATION);
    });
  });

  describe("the app's role", () => {
    test("reads, stores and replaces a number's file", async () => {
      const at = new Date("2026-11-25T19:00:00Z");
      await appDb.insert(tokenFiles).values({
        tokenNumber: 55,
        uri: URI,
        contentSha256: SHA,
        storageKind: "arweave",
        uploadedAt: at,
      });
      const other = `https://arweave.net/${"b".repeat(43)}`;
      await appDb
        .insert(tokenFiles)
        .values({ tokenNumber: 55, uri: other, contentSha256: "1".repeat(64), storageKind: "fake", uploadedAt: at })
        .onConflictDoUpdate({
          target: tokenFiles.tokenNumber,
          set: {
            uri: sql`excluded.uri`,
            contentSha256: sql`excluded.content_sha256`,
            storageKind: sql`excluded.storage_kind`,
            uploadedAt: sql`excluded.uploaded_at`,
          },
        });
      const rows = await appDb.select().from(tokenFiles).where(eq(tokenFiles.tokenNumber, 55));
      expect(rows).toEqual([
        { tokenNumber: 55, uri: other, contentSha256: "1".repeat(64), storageKind: "fake", uploadedAt: at },
      ]);
    });

    test("can't delete a file or empty the table", async () => {
      await fileOf(9);
      expect(await failure(() => appDb.delete(tokenFiles).where(eq(tokenFiles.tokenNumber, 9)))).toBe(NO_PRIVILEGE);
      expect(await failure(() => app`truncate table token_files`)).toBe(NO_PRIVILEGE);
      const [{ total }] = await owner`select count(*)::int as total from token_files`;
      expect(total).toBe(1);
    });
  });
});
