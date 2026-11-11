/**
 * token-events-store.ts: the same rules in memory (every OS) and against a
 * real Postgres as the app's role, in its own database
 * (bench_test_token_events_app), created and dropped here. The database part
 * needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Address, Signature } from "@solana/kit";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import {
  createMemoryTokenEventStore,
  createTokenEventStore,
  ROWS_PER_INSERT,
} from "./token-events-store";
import type {
  PullCheck,
  StoredTokenEvent,
  TokenEventStore,
} from "./token-events-types";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_token_events_app";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);

const MINT_A = "MintA11111111111111111111111111111111111111" as Address;
const MINT_B = "MintB11111111111111111111111111111111111111" as Address;
const VALIDATOR_A = "ValidatorA111111111111111111111111111111111" as Address;
const VALIDATOR_B = "ValidatorB111111111111111111111111111111111" as Address;
const signature = (name: string) => name as Signature;

const NO_AMOUNTS = {
  pullNumber: null,
  paidLamports: null,
  keptLamports: null,
  feesLamports: null,
  benchFeesLamports: null,
  tokensSold: null,
  reseedLamports: null,
  restartPending: null,
};

function pulled(
  name: string,
  slot: bigint,
  number: number,
  mint: Address = MINT_A
): StoredTokenEvent {
  return {
    ...NO_AMOUNTS,
    signature: signature(name),
    ordinal: 0,
    mint,
    kind: "pulled",
    slot,
    blockTime: 1_762_810_000n + slot,
    pullNumber: number,
    paidLamports: 4_245_343_629n,
    keptLamports: 0n,
    feesLamports: 120_010n,
    benchFeesLamports: 60_005n,
    tokensSold: 1_935_115_356_917n,
    restartPending: false,
  };
}

function claimed(
  name: string,
  slot: bigint,
  mint: Address = MINT_A,
  ordinal = 0
): StoredTokenEvent {
  return {
    ...NO_AMOUNTS,
    signature: signature(name),
    ordinal,
    mint,
    kind: "fees_claimed",
    slot,
    blockTime: 1_762_810_000n + slot,
    paidLamports: 60_005n,
    feesLamports: 0n,
    benchFeesLamports: 0n,
  };
}

/** A row for an instruction whose event the logs didn't give, or an `unreadable` one. */
function bare(
  kind: StoredTokenEvent["kind"],
  name: string,
  slot: bigint,
  mint: Address = MINT_A,
  ordinal = 0
): StoredTokenEvent {
  return {
    ...NO_AMOUNTS,
    signature: signature(name),
    ordinal,
    mint,
    kind,
    slot,
    blockTime: 1_762_810_000n + slot,
  };
}

const cursorAt = (name: string, slot: bigint, mint: Address = MINT_A) => ({
  mint,
  signature: signature(name),
  slot,
});

function checkOf(pull: StoredTokenEvent): PullCheck {
  return {
    pullSignature: pull.signature,
    mint: pull.mint,
    slot: pull.slot,
    txIndex: 18,
    leader: VALIDATOR_A,
    windowStartSlot: pull.slot - 160n,
    contextStartTime: pull.blockTime - 600n,
    outflows: [
      {
        // A sell in an earlier slot.
        signature: signature(`${pull.signature}-sell`),
        slot: pull.slot - 12n,
        blockTime: pull.blockTime - 5n,
        txIndex: null,
        leader: VALIDATOR_B,
        solOutLamports: 5_000_000n,
        tokenDelta: 2_000_000n,
      },
      {
        // A withdrawal in the pull's own slot, before it.
        signature: signature(`${pull.signature}-exit`),
        slot: pull.slot,
        blockTime: null,
        txIndex: 4,
        leader: null,
        solOutLamports: 7_000_000n,
        tokenDelta: -3_000_000n,
      },
    ],
  };
}

/** The tables' rules, whichever store keeps them. */
function rules(store: () => TokenEventStore) {
  test("nothing was read of a token until something is recorded", async () => {
    expect(await store().cursor(MINT_A)).toBeNull();
    expect(await store().events(MINT_A)).toEqual([]);
    expect(await store().pulls(MINT_A, 10)).toEqual({ pulls: [], stored: 0 });
    expect(await store().flagged()).toEqual([]);
    expect(await store().uncheckedPulls()).toEqual([]);
    expect(await store().checks()).toEqual([]);
  });

  test("one transaction, two tokens: each token's rows are its own", async () => {
    // A collection for each of two tokens in one transaction: the same
    // signature and the same place, and neither takes the other's.
    const a = claimed("both", 100n, MINT_A, 0);
    const b = { ...claimed("both", 100n, MINT_B, 0), paidLamports: 77n };
    await store().record(cursorAt("both", 100n, MINT_A), [a]);
    await store().record(cursorAt("both", 100n, MINT_B), [b]);
    expect(await store().events(MINT_A)).toEqual([a]);
    expect(await store().events(MINT_B)).toEqual([b]);
    // In either order, and again: nothing is lost or doubled.
    await store().record(cursorAt("both", 100n, MINT_B), [b]);
    await store().record(cursorAt("both", 100n, MINT_A), [a]);
    expect(await store().events(MINT_A)).toEqual([a]);
    expect(await store().events(MINT_B)).toEqual([b]);
  });

  test("a slot's events are stored with the cursor that names it", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store().record(cursorAt("pull-1", 100n), [pull]);
    expect(await store().cursor(MINT_A)).toEqual(cursorAt("pull-1", 100n));
    // Every amount comes back as it went in, to the lamport.
    expect(await store().events(MINT_A)).toEqual([pull]);
    // Another token's cursor and events are its own.
    expect(await store().cursor(MINT_B)).toBeNull();
    expect(await store().events(MINT_B)).toEqual([]);
  });

  test("a slot without events still moves the cursor", async () => {
    await store().record(cursorAt("launch", 50n), []);
    expect(await store().cursor(MINT_A)).toEqual(cursorAt("launch", 50n));
    expect(await store().events(MINT_A)).toEqual([]);
  });

  test("recording the same slot again changes nothing, and says that nothing was new", async () => {
    const pull = pulled("pull-1", 100n, 1);
    expect(await store().record(cursorAt("pull-1", 100n), [pull])).toEqual([
      pull,
    ]);
    expect(
      await store().record(cursorAt("pull-1", 100n), [
        // Even with other amounts: what is stored stays.
        { ...pull, paidLamports: 1n },
      ])
    ).toEqual([]);
    expect(await store().events(MINT_A)).toEqual([pull]);
    expect(await store().cursor(MINT_A)).toEqual(cursorAt("pull-1", 100n));
  });

  test("recording returns the rows that were new, in the order given", async () => {
    const claim = claimed("claim", 100n);
    await store().record(cursorAt("claim", 100n), [claim]);
    const pull = { ...pulled("pull-1", 100n, 1) };
    const late = claimed("late", 100n);
    expect(
      await store().record(cursorAt("late", 100n), [pull, claim, late])
    ).toEqual([pull, late]);
    expect(await store().record(cursorAt("empty", 101n), [])).toEqual([]);
  });

  test("the cursor never moves back", async () => {
    await store().record(cursorAt("pull-1", 100n), [pulled("pull-1", 100n, 1)]);
    // An older transaction read late: its event is stored, the cursor stays.
    await store().record(cursorAt("claim-0", 90n), [claimed("claim-0", 90n)]);
    expect(await store().cursor(MINT_A)).toEqual(cursorAt("pull-1", 100n));
    expect(
      (await store().events(MINT_A)).map((event) => event.signature)
    ).toEqual([signature("claim-0"), signature("pull-1")]);
    // The same slot may name another of its transactions.
    await store().record(cursorAt("claim-1", 100n), [claimed("claim-1", 100n)]);
    expect(await store().cursor(MINT_A)).toEqual(cursorAt("claim-1", 100n));
  });

  test("a slot's rows keep the order they are given in, though they are stored at once", async () => {
    // Neither the signatures' order nor the ordinals': the order read in.
    const slot = [
      claimed("m", 100n, MINT_A, 0),
      claimed("z", 100n, MINT_A, 0),
      claimed("z", 100n, MINT_A, 1),
      claimed("a", 100n, MINT_A, 0),
      claimed("k", 100n, MINT_A, 0),
    ];
    await store().record(cursorAt("k", 100n), slot);
    // A later slot, stored afterwards, and an earlier one stored late.
    await store().record(cursorAt("b", 120n), [claimed("b", 120n)]);
    await store().record(cursorAt("y", 90n), [claimed("y", 90n)]);
    expect(
      (await store().events(MINT_A)).map((event) => [
        event.signature,
        event.ordinal,
      ])
    ).toEqual([
      [signature("y"), 0],
      [signature("m"), 0],
      [signature("z"), 0],
      [signature("z"), 1],
      [signature("a"), 0],
      [signature("k"), 0],
      [signature("b"), 0],
    ]);
  });

  test("a slot with more rows than one statement carries is stored whole, in order", async () => {
    const many = ROWS_PER_INSERT * 2 + 7;
    const rows = Array.from({ length: many }, (_, at) =>
      // Names that sort the other way round than they are given.
      claimed(`c${String(many - at).padStart(6, "0")}`, 100n)
    );
    expect(await store().record(cursorAt("crowd", 100n), rows)).toHaveLength(
      many
    );
    const stored = await store().events(MINT_A);
    expect(stored).toHaveLength(many);
    expect(stored.map((event) => event.signature)).toEqual(
      rows.map((event) => event.signature)
    );
    // Read again, nothing is new.
    expect(await store().record(cursorAt("crowd", 100n), rows)).toEqual([]);
  }, 60_000);

  test("a check with more outflows than one statement carries is stored whole", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store().record(cursorAt("pull-1", 100n), [pull]);
    // One statement takes 65,535 parameters: 7,282 outflows are more.
    const outflows = Array.from({ length: 7_300 }, (_, at) => ({
      signature: signature(`sell-${String(at).padStart(5, "0")}`),
      slot: pull.slot - 100n,
      blockTime: pull.blockTime - 40n,
      txIndex: at,
      leader: VALIDATOR_B,
      solOutLamports: BigInt(at + 1),
      tokenDelta: 1n,
    }));
    const check: PullCheck = { ...checkOf(pull), outflows };
    await store().recordCheck(check);
    const [stored] = await store().checks();
    expect(stored.check.outflows).toHaveLength(outflows.length);
    expect(stored.check.outflows).toEqual(outflows);
    expect(await store().uncheckedPulls()).toEqual([]);
  }, 60_000);

  test("a token's events come oldest first, in the order they were stored within a slot", async () => {
    await store().record(cursorAt("b", 100n), [claimed("b", 100n)]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store().record(cursorAt("a", 100n), [
      claimed("a", 100n, MINT_A, 0),
      claimed("a", 100n, MINT_A, 1),
    ]);
    await store().record(cursorAt("c", 120n), [pulled("c", 120n, 1)]);
    await store().record(cursorAt("other", 110n, MINT_B), [
      pulled("other", 110n, 1, MINT_B),
    ]);
    expect(
      (await store().events(MINT_A)).map((event) => [
        event.signature,
        event.ordinal,
      ])
    ).toEqual([
      [signature("b"), 0],
      [signature("a"), 0],
      [signature("a"), 1],
      [signature("c"), 0],
    ]);
    expect(
      (await store().events(MINT_B)).map((event) => event.signature)
    ).toEqual([signature("other")]);
  });

  test("a token's pull number is stored once: a second transaction claiming it is refused, and its slot with it", async () => {
    await store().record(cursorAt("pull-1", 100n), [pulled("pull-1", 100n, 1)]);
    await expect(
      store().record(cursorAt("pull-x", 110n), [
        claimed("pull-x", 110n, MINT_A, 0),
        { ...pulled("pull-x", 110n, 1), ordinal: 1 },
      ])
    ).rejects.toThrow();
    // Nothing of that slot was stored, and the cursor didn't move.
    expect(
      (await store().events(MINT_A)).map((event) => event.signature)
    ).toEqual([signature("pull-1")]);
    expect(await store().cursor(MINT_A)).toEqual(cursorAt("pull-1", 100n));
    // Another token may have its own pull 1.
    await store().record(cursorAt("pull-b", 110n, MINT_B), [
      pulled("pull-b", 110n, 1, MINT_B),
    ]);
    expect(await store().events(MINT_B)).toHaveLength(1);
  });

  test("a token's newest pulls, oldest first, and how many are stored", async () => {
    const pulls = [1, 2, 3, 4].map((number) =>
      pulled(`pull-${number}`, BigInt(100 * number), number)
    );
    for (const pull of [pulls[2], pulls[0], pulls[3], pulls[1]])
      await store().record(cursorAt(pull.signature, pull.slot), [pull]);
    // Not pulls, and not this token's.
    await store().record(cursorAt("claim", 450n), [claimed("claim", 450n)]);
    await store().record(cursorAt("pull-b", 460n, MINT_B), [
      pulled("pull-b", 460n, 1, MINT_B),
    ]);
    expect(await store().pulls(MINT_A, 10)).toEqual({ pulls, stored: 4 });
    expect(await store().pulls(MINT_A, 2)).toEqual({
      pulls: [pulls[2], pulls[3]],
      stored: 4,
    });
    expect(await store().pulls(MINT_A, 0)).toEqual({ pulls: [], stored: 4 });
    expect((await store().pulls(MINT_B, 10)).stored).toBe(1);
  });

  test("the rows a person has to look at: the unreadable ones, and events without their amounts", async () => {
    const whole = pulled("pull-1", 100n, 1);
    const pullWithout = bare("pulled", "pull-2", 200n);
    const restartWithout = bare("reseeded", "reseed", 210n);
    const claimWithout = bare("fees_claimed", "claim-2", 220n);
    const collectionWithout = bare("fees_collected", "collect", 230n, MINT_B);
    const unreadable = bare("unreadable", "odd", 240n);
    const restart: StoredTokenEvent = {
      ...bare("reseeded", "reseed-2", 250n),
      reseedLamports: 16_472n,
      tokensSold: 4_321n,
    };
    for (const row of [
      whole,
      pullWithout,
      restartWithout,
      claimWithout,
      unreadable,
      restart,
    ])
      await store().record(cursorAt(row.signature, row.slot), [row]);
    await store().record(cursorAt("claim-1", 205n), [claimed("claim-1", 205n)]);
    await store().record(cursorAt("collect", 230n, MINT_B), [
      collectionWithout,
    ]);
    // Oldest first, across tokens.
    expect(await store().flagged()).toEqual([
      pullWithout,
      restartWithout,
      claimWithout,
      collectionWithout,
      unreadable,
    ]);
    // A pull without its event is a pull all the same: counted, listed and checked.
    expect(await store().pulls(MINT_A, 10)).toEqual({
      pulls: [whole, pullWithout],
      stored: 2,
    });
    expect(
      (await store().uncheckedPulls()).map((event) => event.signature)
    ).toEqual([whole.signature, pullWithout.signature]);
  });

  test("the pulls without a check, oldest first, until each has one", async () => {
    const first = pulled("pull-1", 100n, 1);
    const second = pulled("pull-2", 200n, 2);
    const other = pulled("pull-b", 150n, 1, MINT_B);
    await store().record(cursorAt("pull-2", 200n), [second]);
    await store().record(cursorAt("pull-1", 100n), [first]);
    await store().record(cursorAt("pull-b", 150n, MINT_B), [other]);
    // A claim is not a pull.
    await store().record(cursorAt("claim", 210n), [claimed("claim", 210n)]);
    expect(
      (await store().uncheckedPulls()).map((event) => event.signature)
    ).toEqual([first.signature, other.signature, second.signature]);

    await store().recordCheck(checkOf(other));
    expect(
      (await store().uncheckedPulls()).map((event) => event.signature)
    ).toEqual([first.signature, second.signature]);
  });

  test("a check is stored with its outflows and read back with its pull", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store().record(cursorAt("pull-1", 100n), [pull]);
    const check = checkOf(pull);
    await store().recordCheck(check);
    // Oldest first: the earlier slot, then the pull's own.
    expect(await store().checks()).toEqual([{ pull, check }]);
  });

  test("a check without outflows, a leader or a window is stored as that", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store().record(cursorAt("pull-1", 100n), [pull]);
    const check: PullCheck = {
      ...checkOf(pull),
      leader: null,
      windowStartSlot: null,
      outflows: [],
    };
    await store().recordCheck(check);
    expect(await store().checks()).toEqual([{ pull, check }]);
  });

  test("a pull keeps its first check", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store().record(cursorAt("pull-1", 100n), [pull]);
    const first = checkOf(pull);
    await store().recordCheck(first);
    await store().recordCheck({ ...first, txIndex: 3, outflows: [] });
    expect(await store().checks()).toEqual([{ pull, check: first }]);
  });

  test("two tokens pulled in one transaction: each pull has its own check", async () => {
    const a = pulled("both", 100n, 1, MINT_A);
    const b = pulled("both", 100n, 1, MINT_B);
    await store().record(cursorAt("both", 100n, MINT_A), [a]);
    await store().record(cursorAt("both", 100n, MINT_B), [b]);
    expect(await store().uncheckedPulls()).toHaveLength(2);

    const checkA = checkOf(a);
    await store().recordCheck(checkA);
    // The other token's pull still waits for its own.
    expect(await store().uncheckedPulls()).toEqual([b]);
    const checkB: PullCheck = { ...checkOf(b), outflows: [] };
    await store().recordCheck(checkB);
    expect(await store().uncheckedPulls()).toEqual([]);
    const checks = await store().checks();
    expect(checks).toHaveLength(2);
    expect(checks).toContainEqual({ pull: a, check: checkA });
    expect(checks).toContainEqual({ pull: b, check: checkB });
  });

  test("two pulls of one token in one transaction share one check", async () => {
    const first = pulled("twice", 100n, 1);
    const second = { ...pulled("twice", 100n, 2), ordinal: 1 };
    await store().record(cursorAt("twice", 100n), [first, second]);
    expect(await store().uncheckedPulls()).toEqual([first]);
    const check = checkOf(first);
    await store().recordCheck(check);
    expect(await store().uncheckedPulls()).toEqual([]);
    expect(await store().checks()).toEqual([{ pull: first, check }]);
    expect((await store().pulls(MINT_A, 10)).stored).toBe(2);
  });

  test("checks come oldest first", async () => {
    const early = pulled("pull-1", 100n, 1);
    const late = pulled("pull-2", 200n, 2);
    await store().record(cursorAt("pull-1", 100n), [early]);
    await store().record(cursorAt("pull-2", 200n), [late]);
    await store().recordCheck(checkOf(late));
    await store().recordCheck(checkOf(early));
    expect(
      (await store().checks()).map(({ check }) => check.pullSignature)
    ).toEqual([early.signature, late.signature]);
  });
}

describe("token events, in memory", () => {
  let store: TokenEventStore;
  beforeEach(() => {
    store = createMemoryTokenEventStore();
  });
  rules(() => store);

  test("what it hands out is a copy: changing it changes nothing stored", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store.record(cursorAt("pull-1", 100n), [pull]);
    await store.recordCheck(checkOf(pull));
    (await store.events(MINT_A))[0].paidLamports = 1n;
    (await store.checks())[0].check.outflows.length = 0;
    expect((await store.events(MINT_A))[0].paidLamports).toBe(4_245_343_629n);
    expect((await store.checks())[0].check.outflows).toHaveLength(2);
  });
});

const run = ADMIN_URL ? describe : describe.skip;

run("token events, in the database, as the app's role", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let store: TokenEventStore;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });

    // Several connections, each of them the app's role from its first
    // statement on: the store must work with exactly bench_app's rights.
    app = postgres(url.toString(), {
      max: 4,
      onnotice: () => {},
      connection: { role: "bench_app" },
    });
    const database: Database = drizzle(app);
    store = createTokenEventStore(database);
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`truncate table pull_check_outflows, pull_checks, token_event_cursors, token_events`;
  });

  test("the store's connections run as bench_app, without superuser rights", async () => {
    const roles = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`
      )
    );
    for (const [role] of roles)
      expect({ ...role }).toEqual({ name: "bench_app", superuser: false });
  });

  rules(() => store);

  /** The store on a database that counts its transactions, and can be made to fail the next ones. */
  function counting(failures: unknown[] = []) {
    const calls = { transactions: 0 };
    const database = new Proxy(drizzle(app), {
      get(target, key) {
        const value = Reflect.get(target, key, target);
        if (key !== "transaction")
          return typeof value === "function" ? value.bind(target) : value;
        return async (...args: unknown[]) => {
          calls.transactions += 1;
          if (failures.length > 0) throw failures.shift();
          return await (value as (...all: unknown[]) => unknown).apply(
            target,
            args
          );
        };
      },
    }) as Database;
    return { store: createTokenEventStore(database), calls };
  }

  test("two readers that store the same pull at the same moment: both end well, and the row is there once", async () => {
    const { store: watched, calls } = counting();
    const ROUNDS = 20;
    for (let round = 0; round < ROUNDS; round++) {
      // A token of its own each round.
      const mint = `Mint${String.fromCharCode(65 + round)}`.padEnd(
        43,
        "1"
      ) as Address;
      const pull = pulled(`pull-${round}`, 100n, 1, mint);
      const cursor = cursorAt(pull.signature, 100n, mint);
      const added = await Promise.all(
        Array.from({ length: 4 }, () => watched.record(cursor, [pull]))
      );
      // Exactly one of them stored it.
      expect(added.flat()).toEqual([pull]);
      expect(await watched.events(mint)).toEqual([pull]);
    }
    // Four readers a round, and one more try for each that Postgres
    // refused over the pull's number while another was storing the row.
    expect(calls.transactions).toBeGreaterThanOrEqual(ROUNDS * 4);
    if (process.env.SHOW_RETRIES)
      console.log(`retries: ${calls.transactions - ROUNDS * 4}`);
  }, 60_000);

  test("a reader refused over the pull's number, because another was storing the same pull, tries once more", async () => {
    // As postgres.js names it, and as drizzle wraps it.
    const refused = Object.assign(new Error("duplicate key value"), {
      code: "23505",
      constraint_name: "token_events_pull_number_unique",
    });
    for (const failure of [
      refused,
      Object.assign(new Error("Failed query"), { cause: refused }),
    ]) {
      await owner`truncate table token_event_cursors, token_events`;
      const { store: once, calls } = counting([failure]);
      const pull = pulled("pull-1", 100n, 1);
      expect(await once.record(cursorAt("pull-1", 100n), [pull])).toEqual([
        pull,
      ]);
      expect(calls.transactions).toBe(2);
    }
    // Any other refusal isn't tried again.
    const other = Object.assign(new Error("duplicate key value"), {
      code: "23505",
      constraint_name: "something_else",
    });
    const { store: never, calls } = counting([other]);
    await expect(
      never.record(cursorAt("pull-2", 110n), [pulled("pull-2", 110n, 2)])
    ).rejects.toBe(other);
    expect(calls.transactions).toBe(1);
  });

  test("a second pull with a token's number is the database's own refusal: tried once more, and refused again", async () => {
    const { store: watched, calls } = counting();
    await watched.record(cursorAt("pull-1", 100n), [pulled("pull-1", 100n, 1)]);
    calls.transactions = 0;
    await expect(
      watched.record(cursorAt("pull-x", 110n), [pulled("pull-x", 110n, 1)])
    ).rejects.toThrow();
    // The real error is the one the store knows: it tried twice.
    expect(calls.transactions).toBe(2);
    expect(await watched.cursor(MINT_A)).toEqual(cursorAt("pull-1", 100n));
  });

  test("a reader Postgres refused to end a deadlock tries once more, and only once", async () => {
    // As postgres.js names it, and as drizzle wraps it.
    const deadlock = Object.assign(new Error("deadlock detected"), {
      code: "40P01",
    });
    const wrapped = Object.assign(new Error("Failed query"), {
      cause: deadlock,
    });
    const rows = [claimed("a", 100n), claimed("b", 100n)];
    for (const failure of [deadlock, wrapped]) {
      await owner`truncate table token_event_cursors, token_events`;
      const { store: once, calls } = counting([failure]);
      expect(await once.record(cursorAt("b", 100n), rows)).toEqual(rows);
      expect(calls.transactions).toBe(2);
      expect(await once.events(MINT_A)).toEqual(rows);
    }
    // A second refusal stands, whatever either was over: there is no third
    // try.
    const pullNumber = Object.assign(new Error("duplicate key value"), {
      code: "23505",
      constraint_name: "token_events_pull_number_unique",
    });
    for (const [first, second] of [
      [deadlock, wrapped],
      [deadlock, pullNumber],
      [pullNumber, deadlock],
    ]) {
      await owner`truncate table token_event_cursors, token_events`;
      const { store: twice, calls } = counting([first, second]);
      await expect(twice.record(cursorAt("b", 100n), rows)).rejects.toBe(
        second
      );
      expect(calls.transactions).toBe(2);
      expect(await twice.events(MINT_A)).toEqual([]);
      expect(await twice.cursor(MINT_A)).toBeNull();
    }
  });

  /** A fee claim's row as a reader stores it, by hand, on a connection of the test's own. */
  const storedByHand = (sql: postgres.ISql, row: StoredTokenEvent) =>
    sql`
      insert into token_events (mint, signature, ordinal, kind, slot, block_time,
                                paid_lamports, fees_lamports, bench_fees_lamports)
      values (${row.mint}, ${row.signature}, ${row.ordinal}, ${row.kind},
              ${String(row.slot)}::bigint, to_timestamp(${String(row.blockTime)}::bigint),
              ${String(row.paidLamports)}::bigint, ${String(row.feesLamports)}::bigint,
              ${String(row.benchFeesLamports)}::bigint)`;

  /** Resolves once this many statements in this file's database wait for another's lock. */
  async function untilStatementsWait(many: number) {
    for (let tries = 0; tries < 1_000; tries++) {
      const [{ waiting }] = await admin`
        select count(*)::int as waiting from pg_stat_activity
        where datname = ${DATABASE_NAME} and wait_event_type = 'Lock'`;
      if (waiting >= many) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`${many} statements never came to wait for another's lock`);
  }

  test("two readers that store one slot's rows in different orders and stop each other: the one Postgres refuses tries once more, and every row is there once", async () => {
    const { store: watched, calls } = counting();
    const [first, middle, last] = ["a", "b", "c"].map((name) =>
      claimed(name, 100n)
    );
    // A third connection holds the middle row back for a while, so that the
    // two readers meet in an order that doesn't hang on how fast either is.
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    const third = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      await third`begin`;
      await storedByHand(third, middle);
      const { reader } = await owner.begin(async (other) => {
        // Postgres ends a deadlock by refusing the first of the two to look
        // for one, a second after it began to wait. The other reader, by
        // hand, looks only after a minute: the one refused is the store's.
        await other`set local deadlock_timeout = '60s'`;
        // The other reader has the slot's last row first.
        await storedByHand(other, last);
        // The store's reader puts in the first row and is held up at the
        // middle one. Whatever comes of it is looked at below (handed out
        // in an object: the other reader mustn't wait for it).
        const reader = watched
          .record(cursorAt("c", 100n), [first, middle, last])
          .then(
            (added) => ({ added }),
            (refusal: unknown) => ({ refusal })
          );
        await untilStatementsWait(1);
        await Promise.all([
          // The other reader goes on to the first row, and waits for the
          // store's reader to be done with it.
          storedByHand(other, first),
          // Then the middle row is let go. The store's reader goes on to
          // the last row and waits for the other: neither can go on, until
          // Postgres refuses the store's reader and the other's row goes in.
          untilStatementsWait(2).finally(() => third`rollback`),
        ]);
        return { reader };
      });
      // The store's reader tried once more: it left the two rows the other
      // had stored as they were, and added the one that was missing.
      expect(await reader).toEqual({ added: [middle] });
      expect(calls.transactions).toBe(2);
      expect(
        (await watched.events(MINT_A)).sort((a, b) =>
          a.signature < b.signature ? -1 : 1
        )
      ).toEqual([first, middle, last]);
      expect(await watched.cursor(MINT_A)).toEqual(cursorAt("c", 100n));
    } finally {
      await third.end({ timeout: 1 });
    }
  }, 30_000);

  test("the rows are the tables': what the store records is what the database holds", async () => {
    const pull = pulled("pull-1", 100n, 1);
    await store.record(cursorAt("pull-1", 100n), [pull]);
    await store.recordCheck(checkOf(pull));
    const [event] = await owner`
      select signature, mint, kind, slot::text as slot, pull_number, paid_lamports::text as paid,
             extract(epoch from block_time)::bigint::text as block_time
      from token_events`;
    expect({ ...event }).toEqual({
      signature: "pull-1",
      mint: MINT_A,
      kind: "pulled",
      slot: "100",
      pull_number: 1,
      paid: "4245343629",
      block_time: String(pull.blockTime),
    });
    const outflows = await owner`
      select pull_signature, mint, signature, sol_out_lamports::text as sol_out, token_delta::text as token_delta
      from pull_check_outflows order by slot`;
    const of = { pull_signature: "pull-1", mint: MINT_A };
    expect(outflows.map((row) => ({ ...row }))).toEqual([
      {
        ...of,
        signature: "pull-1-sell",
        sol_out: "5000000",
        token_delta: "2000000",
      },
      {
        ...of,
        signature: "pull-1-exit",
        sol_out: "7000000",
        token_delta: "-3000000",
      },
    ]);
    // And the other way round: a row the owner adds is the store's too.
    await owner`insert into token_events (signature, ordinal, mint, kind, slot, block_time, reseed_lamports, tokens_sold)
                values ('reseed-1', 0, ${MINT_A}, 'reseeded', 120, to_timestamp(1762810120), 16472, 4321)`;
    expect((await store.events(MINT_A)).at(-1)).toMatchObject({
      kind: "reseeded",
      reseedLamports: 16_472n,
      tokensSold: 4_321n,
      blockTime: 1_762_810_120n,
    });
  });
});
