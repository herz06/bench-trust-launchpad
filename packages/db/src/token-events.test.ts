/**
 * The tables of migration 0009 against a real Postgres: `token_events` and `token_event_cursors`
 * (what Bench's own program did on live tokens, and how far it was read), `pull_checks` and
 * `pull_check_outflows` (each pull's check for front-running). What they hold, that they name
 * no wallet and no member, and what the app's role may do with them
 * (docs/connections-and-approvals.md, Storage rules 3 and 6).
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { pullCheckOutflows, pullChecks, tokenEventCursors, tokenEvents } from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_token_events";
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
const NO_PRIVILEGE = "42501"; // insufficient_privilege

const TABLES = ["token_events", "token_event_cursors", "pull_checks", "pull_check_outflows"] as const;

describe("migration 0009", () => {
  test("comes after every earlier migration, so a migrated database applies it", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[9];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 9, tag: "0009_token_events" });
    // Drizzle applies a migration only if it is newer than the last one the database recorded.
    for (const entry of journal.entries.slice(0, 9)) expect(entry.when).toBeLessThan(own.when);
  });

  test("creates the four tables and grants the app's role, and touches nothing else", () => {
    const statements = readFileSync(`${MIGRATIONS}/0009_token_events.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements.map((statement) => statement.split("(")[0].trim())).toEqual([
      'CREATE TABLE "pull_check_outflows"',
      'CREATE TABLE "pull_checks"',
      'CREATE TABLE "token_event_cursors"',
      'CREATE TABLE "token_events"',
      'ALTER TABLE "pull_check_outflows" ADD CONSTRAINT "pull_check_outflows_pull_fk" FOREIGN KEY',
      'CREATE UNIQUE INDEX "token_events_pull_number_unique" ON "token_events" USING btree',
      'CREATE INDEX "token_events_mint_slot_index" ON "token_events" USING btree',
      'GRANT SELECT, INSERT ON TABLE "token_events" TO "bench_app";',
      'GRANT SELECT, INSERT, UPDATE ON TABLE "token_event_cursors" TO "bench_app";',
      'GRANT SELECT, INSERT ON TABLE "pull_checks" TO "bench_app";',
      'GRANT SELECT, INSERT ON TABLE "pull_check_outflows" TO "bench_app";',
    ]);
  });
});

describe("migration 0010", () => {
  test("comes after every earlier migration, and is one statement that changes no table", () => {
    const journal = JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
    const own = journal.entries[10];
    expect({ idx: own.idx, tag: own.tag }).toEqual({ idx: 10, tag: "0010_whole_slot_cursors" });
    for (const entry of journal.entries.slice(0, 10)) expect(entry.when).toBeLessThan(own.when);
    const statements = readFileSync(`${MIGRATIONS}/0010_whole_slot_cursors.sql`, "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.replace(/^--.*$/gm, "").trim());
    expect(statements).toEqual(['UPDATE "token_event_cursors" SET "slot" = "slot" - 1;']);
    // The tables are 0009's: the two snapshots differ in nothing but their ids.
    const tables = (tag: string) => {
      const snapshot = JSON.parse(readFileSync(`${MIGRATIONS}/meta/${tag}_snapshot.json`, "utf8"));
      delete snapshot.id;
      delete snapshot.prevId;
      return snapshot;
    };
    expect(tables("0010")).toEqual(tables("0009"));
  });
});

run("migration 0010, on a database that was read before it", () => {
  const NAME = "bench_test_whole_slot_cursors";
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let before: string;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    // The state before it: a copy of our migrations whose journal stops after 0009.
    before = mkdtempSync(join(tmpdir(), "bench-before-0010-"));
    cpSync(MIGRATIONS, before, { recursive: true });
    const journalPath = join(before, "meta", "_journal.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Journal;
    journal.entries = journal.entries.slice(0, 10);
    writeFileSync(journalPath, JSON.stringify(journal, null, 2));
    await migrate(drizzle(owner), { migrationsFolder: before });
  }, 60_000);

  afterAll(async () => {
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${NAME}" with (force)`).simple();
    await admin?.end();
    if (before) rmSync(before, { recursive: true, force: true });
  }, 60_000);

  test("every cursor is put one slot back, so that slot is read again whole; nothing else changes", async () => {
    // As the reader left them until now: a cursor names the newest transaction read, and its
    // slot may hold others that weren't.
    await owner`insert into token_event_cursors (mint, signature, slot) values
      ('MintA', 'pull-a', 400), ('MintB', 'claim-b', 1), ('MintC', 'launch-c', 0)`;
    await owner`insert into token_events (mint, signature, ordinal, kind, slot, block_time, fees_lamports)
      values ('MintA', 'pull-a', 0, 'fees_claimed', 400, now(), 7)`;
    const [{ updated }] = await owner`select updated_at::text as updated from token_event_cursors where mint = 'MintA'`;

    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    const cursors = await owner`select mint, signature, slot::text as slot, updated_at::text as updated
      from token_event_cursors order by mint`;
    expect(cursors.map((row) => [row.mint, row.signature, row.slot])).toEqual([
      ["MintA", "pull-a", "399"],
      ["MintB", "claim-b", "0"],
      // A slot can't be below 0 on the chain; a cursor there reads everything.
      ["MintC", "launch-c", "-1"],
    ]);
    expect(cursors[0].updated).toBe(updated);
    const events = await owner`select signature, slot::text as slot, fees_lamports::text as fees from token_events`;
    expect(events.map((row) => ({ ...row }))).toEqual([{ signature: "pull-a", slot: "400", fees: "7" }]);

    // Applied once: migrating again moves nothing.
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    const [{ slot }] = await owner`select slot::text as slot from token_event_cursors where mint = 'MintA'`;
    expect(slot).toBe("399");
  });
});

run("token events and pull checks", () => {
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
    await owner`truncate table pull_check_outflows, pull_checks, token_event_cursors, token_events`;
  });

  const columnsOf = async (table: string) =>
    (
      await owner`
        select column_name, data_type, is_nullable, column_default
        from information_schema.columns
        where table_schema = 'public' and table_name = ${table}
        order by ordinal_position`
    ).map((column) => [column.column_name, column.data_type, column.is_nullable, column.column_default]);

  const TIME = "timestamp with time zone";

  // ---- what the tables hold --------------------------------------------------------------------

  describe("the tables", () => {
    test("token_events holds a token's event in a transaction and its amounts: nothing else", async () => {
      expect(await columnsOf("token_events")).toEqual([
        ["mint", "text", "NO", null],
        ["signature", "text", "NO", null],
        ["ordinal", "integer", "NO", null],
        ["kind", "text", "NO", null],
        ["slot", "bigint", "NO", null],
        ["block_time", TIME, "NO", null],
        ["pull_number", "integer", "YES", null],
        ["paid_lamports", "bigint", "YES", null],
        ["kept_lamports", "bigint", "YES", null],
        ["fees_lamports", "bigint", "YES", null],
        ["bench_fees_lamports", "bigint", "YES", null],
        ["tokens_sold", "bigint", "YES", null],
        ["reseed_lamports", "bigint", "YES", null],
        ["restart_pending", "boolean", "YES", null],
        ["created_at", TIME, "NO", "now()"],
      ]);
    });

    test("token_event_cursors holds a mint and the newest transaction read", async () => {
      expect(await columnsOf("token_event_cursors")).toEqual([
        ["mint", "text", "NO", null],
        ["signature", "text", "NO", null],
        ["slot", "bigint", "NO", null],
        ["updated_at", TIME, "NO", "now()"],
      ]);
    });

    test("pull_checks holds a pull's place, its block's validator and its window", async () => {
      expect(await columnsOf("pull_checks")).toEqual([
        ["pull_signature", "text", "NO", null],
        ["mint", "text", "NO", null],
        ["slot", "bigint", "NO", null],
        ["tx_index", "integer", "NO", null],
        ["leader", "text", "YES", null],
        ["window_start_slot", "bigint", "YES", null],
        ["context_start_time", TIME, "NO", null],
        ["checked_at", TIME, "NO", "now()"],
      ]);
    });

    test("pull_check_outflows holds a transaction, where it sat and what it took", async () => {
      expect(await columnsOf("pull_check_outflows")).toEqual([
        ["pull_signature", "text", "NO", null],
        ["mint", "text", "NO", null],
        ["signature", "text", "NO", null],
        ["slot", "bigint", "NO", null],
        ["block_time", TIME, "YES", null],
        ["tx_index", "integer", "YES", null],
        ["leader", "text", "YES", null],
        ["sol_out_lamports", "bigint", "NO", null],
        ["token_delta", "bigint", "NO", null],
      ]);
    });

    test("none of them names a wallet or a member, or points at a member's table", async () => {
      // Storage rule 6: no member↔wallet or member↔token column, and no lookup hash next to an
      // address. A validator's identity (leader) is not a member's wallet.
      for (const table of TABLES) {
        const names = (await columnsOf(table)).map(([name]) => String(name));
        for (const name of names) expect(name).not.toMatch(/wallet|owner|seller|member|user|handle|hash|lookup/);
      }
      // Postgres 18 also lists each NOT NULL, as type n.
      const constraints = await owner`
        select conrelid::regclass::text as on_table, conname, contype, confrelid::regclass::text as refers_to
        from pg_constraint
        where conrelid::regclass::text = any(${TABLES as unknown as string[]}) and contype <> 'n'
        order by on_table, conname`;
      expect(constraints.map((c) => [c.on_table, c.conname, c.contype, c.refers_to])).toEqual([
        ["pull_check_outflows", "pull_check_outflows_pk", "p", "-"],
        // An outflow belongs to a check: the only reference, and it stays among these tables.
        ["pull_check_outflows", "pull_check_outflows_pull_fk", "f", "pull_checks"],
        ["pull_checks", "pull_checks_pull_signature_mint_pk", "p", "-"],
        ["token_event_cursors", "token_event_cursors_pkey", "p", "-"],
        ["token_events", "token_events_kind", "c", "-"],
        ["token_events", "token_events_mint_signature_ordinal_pk", "p", "-"],
      ]);
    });

    test("an event is stored once per token, transaction and place", async () => {
      const insert = (ordinal: number, mint = "mint-a") =>
        owner`insert into token_events (signature, ordinal, mint, kind, slot, block_time)
              values ('sig-a', ${ordinal}, ${mint}, 'fees_claimed', 10, now())`;
      await insert(0);
      expect(await failure(() => insert(0))).toBe(UNIQUE_VIOLATION);
      await insert(1);
      // One transaction can hold instructions for several tokens: another token's event in the
      // same transaction, at the same place among its own, is its own row.
      await insert(0, "mint-b");
      expect(await failure(() => insert(0, "mint-b"))).toBe(UNIQUE_VIOLATION);
      const [{ total }] = await owner`select count(*)::int as total from token_events`;
      expect(total).toBe(3);
    });

    test("only the five kinds are taken", async () => {
      const insert = (signature: string, kind: string) =>
        owner`insert into token_events (signature, ordinal, mint, kind, slot, block_time)
              values (${signature}, 0, 'mint-a', ${kind}, 10, now())`;
      for (const kind of ["pulled", "reseeded", "fees_claimed", "fees_collected", "unreadable"]) {
        await insert(`sig-${kind}`, kind);
      }
      expect(await failure(() => insert("sig-other", "launched"))).toBe(CHECK_VIOLATION);
    });

    test("a token's pulls are numbered once each; other tokens and other kinds don't collide", async () => {
      const pull = (signature: string, mint: string, number: number | null) =>
        owner`insert into token_events (signature, ordinal, mint, kind, slot, block_time, pull_number)
              values (${signature}, 0, ${mint}, ${number === null ? "fees_claimed" : "pulled"}, 10, now(), ${number})`;
      await pull("sig-1", "mint-a", 1);
      expect(await failure(() => pull("sig-2", "mint-a", 1))).toBe(UNIQUE_VIOLATION);
      await pull("sig-3", "mint-a", 2);
      await pull("sig-4", "mint-b", 1);
      // Rows without a pull number never collide with each other.
      await pull("sig-5", "mint-a", null);
      await pull("sig-6", "mint-a", null);
      const [{ total }] = await owner`select count(*)::int as total from token_events`;
      expect(total).toBe(5);
    });

    test("a check is of a pull's transaction and its token: two tokens pulled in one transaction have one each", async () => {
      const check = (mint: string) =>
        owner`insert into pull_checks (pull_signature, mint, slot, tx_index, context_start_time)
              values ('pull-a', ${mint}, 10, 3, now())`;
      await check("mint-a");
      expect(await failure(() => check("mint-a"))).toBe(UNIQUE_VIOLATION);
      await check("mint-b");
      const [{ total }] = await owner`select count(*)::int as total from pull_checks`;
      expect(total).toBe(2);
    });

    test("an outflow needs its pull's check, of the same token", async () => {
      const outflow = (mint = "mint-a") =>
        owner`insert into pull_check_outflows (pull_signature, mint, signature, slot, sol_out_lamports, token_delta)
              values ('pull-a', ${mint}, 'sell-a', 9, 1000, 5)`;
      expect(await failure(outflow)).toBe(FOREIGN_KEY_VIOLATION);
      await owner`insert into pull_checks (pull_signature, mint, slot, tx_index, context_start_time)
                  values ('pull-a', 'mint-a', 10, 3, now())`;
      await outflow();
      // The same transaction is listed once per check.
      expect(await failure(outflow)).toBe(UNIQUE_VIOLATION);
      // The check of that transaction's other token is another check: it has none here.
      expect(await failure(() => outflow("mint-b"))).toBe(FOREIGN_KEY_VIOLATION);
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
        ["pull_check_outflows", "INSERT,SELECT"],
        ["pull_checks", "INSERT,SELECT"],
        ["token_event_cursors", "INSERT,SELECT,UPDATE"],
        ["token_events", "INSERT,SELECT"],
      ]);
      // Nothing reaches them through PUBLIC either.
      for (const table of TABLES) {
        const [rights] = await owner`
          select has_table_privilege('bench_app', ${table}, 'DELETE') as delete,
                 has_table_privilege('bench_app', ${table}, 'TRUNCATE') as truncate,
                 has_table_privilege('bench_app', ${table}, 'REFERENCES') as reference,
                 has_table_privilege('bench_app', ${table}, 'TRIGGER') as trigger`;
        expect({ ...rights }).toEqual({ delete: false, truncate: false, reference: false, trigger: false });
      }
    });

    test("stores and reads events with their amounts, as the app does", async () => {
      const blockTime = new Date("2026-11-10T21:40:30Z");
      const pulled = {
        signature: "sig-pull",
        ordinal: 0,
        mint: "mint-a",
        kind: "pulled",
        slot: 520_880_858n,
        blockTime,
        pullNumber: 3,
        paidLamports: 4_245_343_629n,
        keptLamports: 0n,
        feesLamports: 0n,
        benchFeesLamports: 0n,
        tokensSold: 1_935_115_356n,
        reseedLamports: null,
        restartPending: false,
      };
      // Storing twice changes nothing: the second insert finds the row and leaves it.
      const store = () =>
        appDb
          .insert(tokenEvents)
          .values(pulled)
          .onConflictDoNothing({ target: [tokenEvents.mint, tokenEvents.signature, tokenEvents.ordinal] })
          .returning({ signature: tokenEvents.signature });
      expect(await store()).toEqual([{ signature: "sig-pull" }]);
      expect(await store()).toEqual([]);

      const [row] = await appDb.select().from(tokenEvents).where(eq(tokenEvents.mint, "mint-a"));
      const { createdAt, ...stored } = row;
      expect(stored).toEqual(pulled);
      expect(createdAt).toBeInstanceOf(Date);
      // Lamports and slots come back as bigints, whatever their size.
      expect(typeof row.paidLamports).toBe("bigint");
    });

    test("moves a token's cursor forward, and never back", async () => {
      const move = (signature: string, slot: bigint) =>
        appDb
          .insert(tokenEventCursors)
          .values({ mint: "mint-a", signature, slot })
          .onConflictDoUpdate({
            target: tokenEventCursors.mint,
            set: { signature, slot, updatedAt: sql`now()` },
            setWhere: sql`${tokenEventCursors.slot} <= ${slot}`,
          });
      await move("sig-1", 100n);
      await move("sig-2", 200n);
      await move("sig-0", 50n);
      const rows = await appDb.select().from(tokenEventCursors);
      expect(rows.map((row) => [row.mint, row.signature, row.slot])).toEqual([["mint-a", "sig-2", 200n]]);
    });

    test("stores a pull's check with its outflows, and reads them back", async () => {
      await appDb.insert(pullChecks).values({
        pullSignature: "pull-a",
        mint: "mint-a",
        slot: 1000n,
        txIndex: 18,
        leader: "validator-a",
        windowStartSlot: 840n,
        contextStartTime: new Date("2026-11-10T21:30:30Z"),
      });
      await appDb.insert(pullCheckOutflows).values([
        // A sell in an earlier slot, and a withdrawal in the pull's own slot.
        { pullSignature: "pull-a", mint: "mint-a", signature: "sell-a", slot: 990n, leader: "validator-b", solOutLamports: 5_000_000n, tokenDelta: 2_000_000n },
        { pullSignature: "pull-a", mint: "mint-a", signature: "exit-a", slot: 1000n, txIndex: 4, leader: "validator-a", solOutLamports: 7_000_000n, tokenDelta: -3_000_000n },
      ]);
      const outflows = await appDb
        .select()
        .from(pullCheckOutflows)
        .where(eq(pullCheckOutflows.pullSignature, "pull-a"))
        .orderBy(asc(pullCheckOutflows.slot));
      expect(outflows.map((o) => [o.mint, o.signature, o.slot, o.txIndex, o.leader, o.solOutLamports, o.tokenDelta])).toEqual([
        ["mint-a", "sell-a", 990n, null, "validator-b", 5_000_000n, 2_000_000n],
        ["mint-a", "exit-a", 1000n, 4, "validator-a", 7_000_000n, -3_000_000n],
      ]);
      const [check] = await appDb.select().from(pullChecks);
      expect([check.pullSignature, check.mint, check.slot, check.txIndex, check.leader, check.windowStartSlot]).toEqual([
        "pull-a",
        "mint-a",
        1000n,
        18,
        "validator-a",
        840n,
      ]);
      expect(check.checkedAt).toBeInstanceOf(Date);
    });

    test("can't change or remove what was stored, empty a table or alter it", async () => {
      await owner`insert into token_events (signature, ordinal, mint, kind, slot, block_time, pull_number, paid_lamports)
                  values ('sig-a', 0, 'mint-a', 'pulled', 10, now(), 1, 1000)`;
      await owner`insert into token_event_cursors (mint, signature, slot) values ('mint-a', 'sig-a', 10)`;
      await owner`insert into pull_checks (pull_signature, mint, slot, tx_index, context_start_time)
                  values ('sig-a', 'mint-a', 10, 0, now())`;
      await owner`insert into pull_check_outflows (pull_signature, mint, signature, slot, sol_out_lamports, token_delta)
                  values ('sig-a', 'mint-a', 'sell-a', 9, 1000, 5)`;
      const forbidden = [
        () => app`update token_events set paid_lamports = 0`,
        () => app`delete from token_events`,
        () => app`update pull_checks set leader = 'another'`,
        () => app`delete from pull_checks`,
        () => app`update pull_check_outflows set sol_out_lamports = 0`,
        () => app`delete from pull_check_outflows`,
        // A cursor moves; it is never removed.
        () => app`delete from token_event_cursors`,
        () => app`truncate table token_events`,
        () => app`truncate table token_event_cursors`,
        () => app`truncate table pull_checks, pull_check_outflows`,
        () => app`alter table token_events add column member_id uuid`,
        () => app`drop table pull_check_outflows`,
        // An upsert that would change a stored event needs UPDATE too.
        () => app`insert into token_events (signature, ordinal, mint, kind, slot, block_time)
                  values ('sig-a', 0, 'mint-a', 'pulled', 10, now())
                  on conflict (mint, signature, ordinal) do update set kind = 'unreadable'`,
      ];
      for (const statement of forbidden) expect(await failure(statement)).toBe(NO_PRIVILEGE);
      const [event] = await owner`select kind, paid_lamports::text as paid from token_events`;
      expect({ ...event }).toEqual({ kind: "pulled", paid: "1000" });
      const [{ total }] = await owner`select count(*)::int as total from pull_check_outflows`;
      expect(total).toBe(1);
    });
  });
});
