/**
 * The table of migration 0016 against a real Postgres: `trust_levels`, each trusted-sale order's
 * hidden trust level, kept so Bench can reveal every order at the close (app/lib/server/trust-
 * levels.ts). What it holds, that it names no member, wallet or lookup hash, the seals and mints it
 * accepts, and what the app's role may do with it (docs/creator-withdrawal-model.md, Presale and
 * launch; docs/connections-and-approvals.md, Storage rules 6 and 7).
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
import { trustLevels } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_trust_levels";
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

const SEAL = "1a38fe8cbe2febac3375eb1c0ed00eda0e2f795f3e0b005287f3eea301a9a177";
const MINT = "Lb52xcLWN8Aqjuu5MvaUh5n9D1m1KdDcFPbYSHxFCv6";
const OTHER_MINT = "9mweehCQWTWNwK11VKkk8zkp4V46rFw4ys1oNYCVP8Zw";
const SEALED = "v1.iv.tag.body";

describe("migration 0016", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[16];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 16, tag: "0016_trust_levels" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 16)) expect(entry.when).toBeLessThan(own.when);
  });

  test("creates the one table, its index and the app's grant, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0016_trust_levels.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual([
      [
        'CREATE TABLE "trust_levels" (',
        '\t"seal" text PRIMARY KEY NOT NULL,',
        '\t"mint" text NOT NULL,',
        '\t"level_ciphertext" text NOT NULL,',
        '\t"created_at" timestamp with time zone DEFAULT now() NOT NULL,',
        "\tCONSTRAINT \"trust_levels_seal\" CHECK (\"trust_levels\".\"seal\" ~ '^[0-9a-f]{64}$'),",
        "\tCONSTRAINT \"trust_levels_mint\" CHECK (\"trust_levels\".\"mint\" ~ '^[1-9A-HJ-NP-Za-km-z]{32,44}$')",
        ");",
      ].join("\n"),
      'CREATE INDEX "trust_levels_mint_index" ON "trust_levels" USING btree ("mint");',
      'GRANT SELECT, INSERT, DELETE ON TABLE "trust_levels" TO "bench_app";',
    ]);
  });

  test("its snapshot is 0015's plus the table", () => {
    const before = snapshot("0015");
    const after = snapshot("0016");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(Object.keys(after.tables["public.trust_levels"].columns)).toEqual([
      "seal",
      "mint",
      "level_ciphertext",
      "created_at",
    ]);
    // Without it, nothing but the ids differs.
    delete after.tables["public.trust_levels"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("trust levels", () => {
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
    await owner`truncate table trust_levels`;
  });

  /** A row, by the owner. */
  const levelOf = (values: { seal?: string; mint?: string; sealed?: string } = {}) =>
    owner`insert into trust_levels (seal, mint, level_ciphertext)
          values (${values.seal ?? SEAL}, ${values.mint ?? MINT}, ${values.sealed ?? SEALED})`;

  /** The nth seal: 64 hex digits. */
  const sealNumber = (n: number) => n.toString(16).padStart(64, "0");

  describe("the table", () => {
    test("holds a seal, its mint, the sealed level and when it was stored: nothing else", async () => {
      const columns = await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = 'trust_levels'
        order by ordinal_position`;
      expect(columns.map((c) => [c.column_name, c.data_type, c.is_nullable, c.column_default])).toEqual([
        ["seal", "text", "NO", null],
        ["mint", "text", "NO", null],
        ["level_ciphertext", "text", "NO", null],
        ["created_at", "timestamp with time zone", "NO", "now()"],
      ]);
      // Storage rule 6: nothing here says whose an order is.
      for (const column of columns)
        expect(String(column.column_name)).not.toMatch(/owner|member|user|handle|wallet|depositor|lookup|email|x_/);
    });

    test("its only constraints are the key and the two checks: it points at no other table", async () => {
      // Postgres 18 also lists each NOT NULL, as type n.
      const constraints = await owner`
        select conname, contype from pg_constraint
        where conrelid = 'trust_levels'::regclass and contype <> 'n'
        order by conname`;
      expect(constraints.map((c) => [c.conname, c.contype])).toEqual([
        ["trust_levels_mint", "c"],
        ["trust_levels_pkey", "p"],
        ["trust_levels_seal", "c"],
      ]);
    });

    test("is indexed by mint, for a token's levels at its reveal and their deletion", async () => {
      const indexes = await owner`
        select indexname, indexdef from pg_indexes
        where schemaname = 'public' and tablename = 'trust_levels'
        order by indexname`;
      expect(indexes.map((i) => i.indexname)).toEqual(["trust_levels_mint_index", "trust_levels_pkey"]);
      expect(String(indexes[0].indexdef)).toContain("(mint)");
    });

    test("one level per seal", async () => {
      await levelOf();
      expect(await failure(() => levelOf())).toBe(UNIQUE_VIOLATION);
      // Not even for another token: a seal names its mint.
      expect(await failure(() => levelOf({ mint: OTHER_MINT }))).toBe(UNIQUE_VIOLATION);
      await levelOf({ seal: sealNumber(1) });
      const [{ total }] = await owner`select count(*)::int as total from trust_levels`;
      expect(total).toBe(2);
    });

    test("a seal as the app writes one: 64 lower-case hex digits", async () => {
      await levelOf({ seal: "0123456789abcdef".repeat(4) });
      const refused = [SEAL.toUpperCase(), SEAL.slice(1), `${SEAL}0`, `${SEAL.slice(1)}g`, ` ${SEAL.slice(1)}`, ""];
      for (const seal of refused) expect(await failure(() => levelOf({ seal }))).toBe(CHECK_VIOLATION);
    });

    test("a mint as an address is written: 32 to 44 base58 characters", async () => {
      for (const [i, mint] of [MINT, OTHER_MINT, "1".repeat(32), "z".repeat(44)].entries())
        await levelOf({ seal: sealNumber(10 + i), mint });
      const refused = ["1".repeat(31), "1".repeat(45), `${MINT.slice(1)}0`, `${MINT.slice(1)}O`, `${MINT.slice(1)}I`, `${MINT.slice(1)}l`, ` ${MINT}`, ""];
      for (const [i, mint] of refused.entries())
        expect(await failure(() => levelOf({ seal: sealNumber(20 + i), mint }))).toBe(CHECK_VIOLATION);
    });

    test("stamps when it was stored", async () => {
      await levelOf();
      const [{ fresh }] = await owner`
        select created_at > now() - interval '1 minute' and created_at <= now() as fresh from trust_levels`;
      expect(fresh).toBe(true);
    });
  });

  describe("the app's role", () => {
    test("stores a level, reads a token's levels by seal, and deletes a token's levels", async () => {
      await appDb.insert(trustLevels).values({ seal: SEAL, mint: MINT, levelCiphertext: SEALED });
      await appDb.insert(trustLevels).values({ seal: sealNumber(1), mint: MINT, levelCiphertext: "v1.a.b.c" });
      await appDb.insert(trustLevels).values({ seal: sealNumber(2), mint: OTHER_MINT, levelCiphertext: "v1.d.e.f" });
      // Storing the same seal again changes nothing.
      await appDb
        .insert(trustLevels)
        .values({ seal: SEAL, mint: MINT, levelCiphertext: "v1.other" })
        .onConflictDoNothing({ target: trustLevels.seal });
      const rows = await appDb
        .select({ seal: trustLevels.seal, mint: trustLevels.mint, levelCiphertext: trustLevels.levelCiphertext })
        .from(trustLevels)
        .where(eq(trustLevels.mint, MINT))
        .orderBy(trustLevels.seal);
      expect(rows).toEqual([
        { seal: sealNumber(1), mint: MINT, levelCiphertext: "v1.a.b.c" },
        { seal: SEAL, mint: MINT, levelCiphertext: SEALED },
      ]);
      const deleted = await appDb.delete(trustLevels).where(eq(trustLevels.mint, MINT)).returning({ seal: trustLevels.seal });
      expect(deleted).toHaveLength(2);
      const [{ total }] = await owner`select count(*)::int as total from trust_levels`;
      expect(total).toBe(1);
    });

    test("can't change a level or empty the table", async () => {
      await levelOf();
      expect(
        await failure(() => appDb.update(trustLevels).set({ levelCiphertext: "v1.x.y.z" }).where(eq(trustLevels.seal, SEAL))),
      ).toBe(NO_PRIVILEGE);
      expect(await failure(() => appDb.update(trustLevels).set({ mint: OTHER_MINT }))).toBe(NO_PRIVILEGE);
      expect(await failure(() => app`truncate table trust_levels`)).toBe(NO_PRIVILEGE);
      const [row] = await owner`select mint, level_ciphertext from trust_levels`;
      expect({ ...row }).toEqual({ mint: MINT, level_ciphertext: SEALED });
    });

    test("an upsert that would change a stored level is refused too", async () => {
      await levelOf();
      expect(
        await failure(() =>
          appDb
            .insert(trustLevels)
            .values({ seal: SEAL, mint: MINT, levelCiphertext: "v1.x.y.z" })
            .onConflictDoUpdate({ target: trustLevels.seal, set: { levelCiphertext: sql`excluded.level_ciphertext` } }),
        ),
      ).toBe(NO_PRIVILEGE);
    });
  });
});
