/**
 * The tables of migration 0012 against a real Postgres: `token_holders` (who holds each live token,
 * as the job that keeps them read it from the chain) and `token_holder_reads` (when each token was
 * last read, how many holders that read kept, and whether it left some out). What they hold, that
 * they name no member and no lookup hash, and what the app's role may do with them
 * (docs/connections-and-approvals.md, Storage rules 3 and 6).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { desc, eq, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { tokenHolderReads, tokenHolders } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_token_holders";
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
const CHECK_VIOLATION = "23514";
const OUT_OF_RANGE = "22003"; // numeric_value_out_of_range
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const TABLES = ["token_holders", "token_holder_reads"] as const;

describe("migration 0012", () => {
  const snapshot = (tag: string) => JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));

  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[12];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 12, tag: "0012_token_holders" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 12)) expect(entry.when).toBeLessThan(own.when);
    expect(journal.entries).toHaveLength(13);
  });

  test("creates the two tables, a holder's reference to its token's read and the app's grants, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0012_token_holders.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual([
      [
        'CREATE TABLE "token_holder_reads" (',
        '\t"mint" text PRIMARY KEY NOT NULL,',
        '\t"read_at" timestamp with time zone NOT NULL,',
        '\t"holders" integer NOT NULL,',
        '\t"cut" boolean NOT NULL',
        ");",
      ].join("\n"),
      [
        'CREATE TABLE "token_holders" (',
        '\t"mint" text NOT NULL,',
        '\t"wallet" text NOT NULL,',
        '\t"amount" bigint NOT NULL,',
        '\tCONSTRAINT "token_holders_mint_wallet_pk" PRIMARY KEY("mint","wallet"),',
        '\tCONSTRAINT "token_holders_amount_positive" CHECK ("token_holders"."amount" > 0)',
        ");",
      ].join("\n"),
      'ALTER TABLE "token_holders" ADD CONSTRAINT "token_holders_read_fk" FOREIGN KEY ("mint") REFERENCES "public"."token_holder_reads"("mint") ON DELETE no action ON UPDATE no action;',
      'GRANT SELECT, INSERT, DELETE ON TABLE "token_holders" TO "bench_app";',
      'GRANT SELECT, INSERT, UPDATE ON TABLE "token_holder_reads" TO "bench_app";',
    ]);
  });

  test("its snapshot is 0011's plus the two tables", () => {
    const before = snapshot("0011");
    const after = snapshot("0012");
    expect(after.prevId).toBe(before.id);
    expect(after.id).not.toBe(before.id);
    expect(Object.keys(after.tables["public.token_holder_reads"].columns)).toEqual(["mint", "read_at", "holders", "cut"]);
    expect(Object.keys(after.tables["public.token_holders"].columns)).toEqual(["mint", "wallet", "amount"]);
    // Without the two, nothing but the ids differs.
    delete after.tables["public.token_holder_reads"];
    delete after.tables["public.token_holders"];
    for (const each of [before, after]) {
      delete each.id;
      delete each.prevId;
    }
    expect(after).toEqual(before);
  });
});

run("token holders and their reads", () => {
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
    await owner`truncate table token_holders, token_holder_reads`;
  });

  const columnsOf = async (table: string) =>
    (
      await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
        order by ordinal_position`
    ).map((column) => [column.column_name, column.data_type, column.is_nullable, column.column_default]);

  /** A token's read, by the owner. */
  const readOf = (mint: string, holders = 1) =>
    owner`insert into token_holder_reads (mint, read_at, holders, cut) values (${mint}, now(), ${holders}, false)`;

  // ---- what the tables hold --------------------------------------------------------------------

  describe("the tables", () => {
    test("token_holder_reads holds a token, when its holders were read, how many were kept and whether some were left out", async () => {
      expect(await columnsOf("token_holder_reads")).toEqual([
        ["mint", "text", "NO", null],
        ["read_at", "timestamp with time zone", "NO", null],
        ["holders", "integer", "NO", null],
        ["cut", "boolean", "NO", null],
      ]);
    });

    test("token_holders holds a token, a wallet and the base units it holds: nothing else", async () => {
      expect(await columnsOf("token_holders")).toEqual([
        ["mint", "text", "NO", null],
        ["wallet", "text", "NO", null],
        // A u64 amount, as the repo keeps them (token_events.tokens_sold).
        ["amount", "bigint", "NO", null],
      ]);
    });

    test("neither names a member or a lookup hash, or points at a member's table", async () => {
      // Storage rule 6: chain data only. A holder's wallet is the chain's, and nothing here says
      // whose it is.
      for (const table of TABLES) {
        const names = (await columnsOf(table)).map(([name]) => String(name));
        for (const name of names) expect(name).not.toMatch(/owner|member|user|handle|hash|lookup|name|email|x_/);
      }
      // Postgres 18 also lists each NOT NULL, as type n.
      const constraints = await owner`
        select conrelid::regclass::text as on_table, conname, contype, confrelid::regclass::text as refers_to
        from pg_constraint
        where conrelid::regclass::text = any(${TABLES as unknown as string[]}) and contype <> 'n'
        order by on_table, conname`;
      expect(constraints.map((c) => [c.on_table, c.conname, c.contype, c.refers_to])).toEqual([
        ["token_holder_reads", "token_holder_reads_pkey", "p", "-"],
        ["token_holders", "token_holders_amount_positive", "c", "-"],
        ["token_holders", "token_holders_mint_wallet_pk", "p", "-"],
        // A holder belongs to its token's read: the only reference, and it stays between the two.
        ["token_holders", "token_holders_read_fk", "f", "token_holder_reads"],
      ]);
    });

    test("a token is read once at a time: one read row each", async () => {
      await readOf("mint-a");
      expect(await failure(() => readOf("mint-a"))).toBe(UNIQUE_VIOLATION);
      await readOf("mint-b");
      const [{ total }] = await owner`select count(*)::int as total from token_holder_reads`;
      expect(total).toBe(2);
    });

    test("a wallet holds a token once; the same wallet holds another token for itself", async () => {
      await readOf("mint-a");
      await readOf("mint-b");
      const insert = (mint: string, amount = 5) =>
        owner`insert into token_holders (mint, wallet, amount) values (${mint}, 'wallet-a', ${amount})`;
      await insert("mint-a");
      expect(await failure(() => insert("mint-a", 6))).toBe(UNIQUE_VIOLATION);
      await insert("mint-b");
      const [{ total }] = await owner`select count(*)::int as total from token_holders`;
      expect(total).toBe(2);
    });

    test("a holder holds more than 0, and no more than a bigint takes", async () => {
      await readOf("mint-a");
      const insert = (wallet: string, amount: string) =>
        owner`insert into token_holders (mint, wallet, amount) values ('mint-a', ${wallet}, ${amount}::numeric)`;
      expect(await failure(() => insert("wallet-a", "0"))).toBe(CHECK_VIOLATION);
      expect(await failure(() => insert("wallet-a", "-1"))).toBe(CHECK_VIOLATION);
      expect(await failure(() => insert("wallet-a", "9223372036854775808"))).toBe(OUT_OF_RANGE);
      await insert("wallet-a", "1");
      await insert("wallet-b", "9223372036854775807");
      const rows = await owner`select wallet, amount::text as amount from token_holders order by wallet`;
      expect(rows.map((row) => [row.wallet, row.amount])).toEqual([
        ["wallet-a", "1"],
        ["wallet-b", "9223372036854775807"],
      ]);
    });

    test("a holder needs its token's read", async () => {
      const insert = () => owner`insert into token_holders (mint, wallet, amount) values ('mint-a', 'wallet-a', 5)`;
      expect(await failure(insert)).toBe(FOREIGN_KEY_VIOLATION);
      await readOf("mint-a");
      await insert();
      // And a read can't go while its token has holders.
      expect(await failure(() => owner`delete from token_holder_reads where mint = 'mint-a'`)).toBe(FOREIGN_KEY_VIOLATION);
    });
  });

  // ---- the app's role --------------------------------------------------------------------------

  describe("the app's role (bench_app)", () => {
    test("is granted exactly what the migration says", async () => {
      const grants = await owner`
        select table_name, string_agg(privilege_type, ',' order by privilege_type) as privileges
        from information_schema.role_table_grants
        where table_schema = 'public' and grantee = 'bench_app' and table_name = any(${TABLES as unknown as string[]})
        group by table_name order by table_name`;
      expect(grants.map((grant) => [grant.table_name, grant.privileges])).toEqual([
        ["token_holder_reads", "INSERT,SELECT,UPDATE"],
        ["token_holders", "DELETE,INSERT,SELECT"],
      ]);
      // Nothing more reaches them through PUBLIC either.
      const rights = async (table: string, right: string) => {
        const [{ granted }] = await owner`select has_table_privilege('bench_app', ${table}, ${right}) as granted`;
        return granted;
      };
      for (const table of TABLES)
        for (const right of ["TRUNCATE", "REFERENCES", "TRIGGER"]) expect(await rights(table, right)).toBe(false);
      expect(await rights("token_holders", "UPDATE")).toBe(false);
      expect(await rights("token_holder_reads", "DELETE")).toBe(false);
    });

    test("replaces a token's holders as the job does, in one transaction, and reads them back whole", async () => {
      const replace = (readAt: Date, holders: { wallet: string; amount: bigint }[], cut: boolean) =>
        appDb.transaction(async (tx) => {
          await tx
            .insert(tokenHolderReads)
            .values({ mint: "mint-a", readAt, holders: holders.length, cut })
            .onConflictDoUpdate({ target: tokenHolderReads.mint, set: { readAt, holders: holders.length, cut } });
          await tx.delete(tokenHolders).where(eq(tokenHolders.mint, "mint-a"));
          if (holders.length > 0) await tx.insert(tokenHolders).values(holders.map((holder) => ({ mint: "mint-a", ...holder })));
        });
      const first = new Date("2026-11-12T21:40:30.123Z");
      await replace(
        first,
        [
          { wallet: "wallet-a", amount: 2n ** 53n + 1n },
          { wallet: "wallet-b", amount: 7n },
        ],
        true,
      );
      const second = new Date("2026-11-12T21:45:31.456Z");
      await replace(second, [{ wallet: "wallet-c", amount: 9_223_372_036_854_775_807n }], false);

      const [read] = await appDb.select().from(tokenHolderReads);
      expect(read).toEqual({ mint: "mint-a", readAt: second, holders: 1, cut: false });
      const holders = await appDb.select().from(tokenHolders).orderBy(desc(tokenHolders.amount));
      // Amounts come back as bigints, whatever their size.
      expect(holders).toEqual([{ mint: "mint-a", wallet: "wallet-c", amount: 9_223_372_036_854_775_807n }]);

      // A replace that fails part-way leaves what was there.
      await expect(
        replace(
          new Date(),
          [
            { wallet: "wallet-d", amount: 1n },
            { wallet: "wallet-d", amount: 2n },
          ],
          true,
        ),
      ).rejects.toThrow();
      expect(await appDb.select().from(tokenHolderReads)).toEqual([read]);
      expect(await appDb.select().from(tokenHolders)).toEqual(holders);
      // The leaderboard's read: a token's read row with its holders, in one statement.
      const joined = await appDb
        .select({ mint: tokenHolderReads.mint, wallet: tokenHolders.wallet })
        .from(tokenHolderReads)
        .leftJoin(tokenHolders, eq(tokenHolders.mint, tokenHolderReads.mint))
        .orderBy(sql`${tokenHolders.wallet} collate "C"`);
      expect(joined).toEqual([{ mint: "mint-a", wallet: "wallet-c" }]);
    });

    test("can't change a holder in place, remove a read, empty a table or alter one", async () => {
      await readOf("mint-a");
      await owner`insert into token_holders (mint, wallet, amount) values ('mint-a', 'wallet-a', 5)`;
      const forbidden = [
        // A holder is replaced with the rest of its token's holders, never changed.
        () => app`update token_holders set amount = 6`,
        // A token once read keeps its read row.
        () => app`delete from token_holder_reads`,
        () => app`truncate table token_holders`,
        () => app`truncate table token_holder_reads cascade`,
        () => app`alter table token_holders add column member_id uuid`,
        () => app`alter table token_holder_reads add column lookup_hash text`,
        () => app`drop table token_holders`,
        // An upsert that would change a holder needs UPDATE too.
        () => app`insert into token_holders (mint, wallet, amount) values ('mint-a', 'wallet-a', 7)
                  on conflict (mint, wallet) do update set amount = excluded.amount`,
      ];
      for (const statement of forbidden) expect(await failure(statement)).toBe(NO_PRIVILEGE);
      const [holder] = await owner`select amount::text as amount from token_holders`;
      expect(holder.amount).toBe("5");
      const [{ total }] = await owner`select count(*)::int as total from token_holder_reads`;
      expect(total).toBe(1);
      // What it may do: read both, bring a read up to date, and remove a token's holders.
      await app`update token_holder_reads set holders = 0, cut = false where mint = 'mint-a'`;
      await app`delete from token_holders where mint = 'mint-a'`;
      const [{ rows }] = await app`select count(*)::int as rows from token_holders`;
      expect(rows).toBe(0);
    });
  });
});
