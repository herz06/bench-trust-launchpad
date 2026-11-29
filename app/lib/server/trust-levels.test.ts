/**
 * trust-levels.ts: the same rules in memory (every OS) and against a real
 * Postgres as the app's role, in its own database
 * (bench_test_trust_levels_app), created and dropped here. The database
 * part needs a superuser URL, and skips without one:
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
import { getAddressDecoder, type Address } from "@solana/kit";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import { NO_LIMIT, sealOf, toHex } from "../trusted-sale/seal";
import type { Database } from "./db";
import {
  checkRowOf,
  createMemoryTrustLevels,
  databaseTrustLevels,
  deleteLevelsOfMint,
  levelsForSeals,
  ownTrustLevel,
  SEALS_PER_READ,
  sealHexOf,
  storeTrustLevel,
  TrustLevelUnreadableError,
  UNUSED_LEVEL_KEPT_MS,
  type TrustLevelOrder,
  type TrustLevelStore,
} from "./trust-levels";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_trust_levels_app";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const MINT = addressOf(44);
const OTHER_MINT = addressOf(45);
const BUYER = addressOf(22);
const OTHER = addressOf(23);
const secretOf = (seed: number) =>
  Uint8Array.from({ length: 32 }, (_, i) => (seed * 31 + i) % 256);

/** An order as prepare stores it: its seal made from the level and secret for `wallet`. */
async function orderOf(
  overrides: {
    mint?: Address;
    wallet?: Address;
    level?: bigint;
    secret?: Uint8Array;
    typed?: TrustLevelOrder["typed"];
  } = {}
): Promise<TrustLevelOrder> {
  const mint = overrides.mint ?? MINT;
  const level = overrides.level ?? 40_000_000_000n;
  const secret = overrides.secret ?? secretOf(1);
  return {
    mint,
    seal: await sealOf(mint, overrides.wallet ?? BUYER, level, secret),
    level,
    secret,
    typed:
      overrides.typed === undefined
        ? { text: "6000", unit: "usd" }
        : overrides.typed,
  };
}

/**
 * The tables' rules, whichever store keeps them; `tamper` changes the stored
 * row of a seal, `age` makes a row older by that many milliseconds.
 */
function rules(
  store: () => TrustLevelStore,
  stored: () => Promise<
    Array<{ seal: string; mint: string; levelCiphertext: string }>
  >,
  tamper: (seal: string, levelCiphertext: string) => Promise<void>,
  age: (seal: string, ms: number) => Promise<void>
) {
  test("the pruning (the second review's H-20): a level no ticket holds and nobody prepared for an hour is deleted; a held one, a newer one, another token's and the check value stay", async () => {
    const unused = await orderOf();
    const held = await orderOf({ wallet: OTHER });
    const newer = await orderOf({ level: 1_000_000n });
    const elsewhere = await orderOf({ mint: OTHER_MINT });
    for (const order of [unused, held, newer, elsewhere])
      await store().store(order);
    const payer = addressOf(60);
    await store().writeCheck(payer);
    const hour = UNUSED_LEVEL_KEPT_MS;
    for (const order of [unused, held, elsewhere])
      await age(toHex(order.seal), hour + 60_000);
    await age(checkRowOf(payer).seal, hour + 60_000);
    await age(toHex(newer.seal), hour - 60_000);
    const holding = new Set([toHex(held.seal)]);
    expect(await store().pruneUnused(MINT, holding)).toBe(1);
    expect(await store().pruneUnused(MINT, holding)).toBe(0);
    expect((await stored()).map((row) => row.seal).sort()).toEqual(
      [
        toHex(held.seal),
        toHex(newer.seal),
        toHex(elsewhere.seal),
        checkRowOf(payer).seal,
      ].sort()
    );
    expect(await store().readCheck(payer)).toBe("ok");
    await expect(
      store().pruneUnused("not-a-mint" as Address, holding)
    ).rejects.toThrow("Not a token address");
  });

  test("an order prepared again is kept from the pruning as long as a new one: its row's time is renewed, its first typed text kept", async () => {
    const order = await orderOf();
    await store().store(order);
    await age(toHex(order.seal), UNUSED_LEVEL_KEPT_MS + 60_000);
    // Prepared again (the same level: the same seal), with other text.
    await store().store({ ...order, typed: { text: "6000.0", unit: "usd" } });
    expect(await store().pruneUnused(MINT, new Set())).toBe(0);
    expect(
      await store().own({ mint: MINT, seal: order.seal, wallet: BUYER })
    ).toEqual({ level: order.level, typed: { text: "6000", unit: "usd" } });
    expect(await stored()).toHaveLength(1);
  });

  test("an order stored is the member's own, and Bench can reveal it", async () => {
    const order = await orderOf();
    await store().store(order);
    expect(
      await store().own({ mint: MINT, seal: order.seal, wallet: BUYER })
    ).toEqual({ level: 40_000_000_000n, typed: { text: "6000", unit: "usd" } });
    expect(await store().forSeals(MINT, [order.seal])).toEqual(
      new Map([
        [toHex(order.seal), { level: 40_000_000_000n, secret: secretOf(1) }],
      ])
    );
    // The row: the seal, the mint and the sealed level, nothing readable.
    const rows = await stored();
    expect(rows.map(({ seal, mint }) => ({ seal, mint }))).toEqual([
      { seal: toHex(order.seal), mint: MINT },
    ]);
    for (const plain of ["40000000000", toHex(secretOf(1)), "6000", BUYER])
      expect(rows[0].levelCiphertext).not.toContain(plain);
  });

  test("No limit, and what was typed in SOL or not at all", async () => {
    const none = await orderOf({ level: NO_LIMIT, typed: null });
    const sol = await orderOf({
      wallet: OTHER,
      level: 2_000_000_000n,
      typed: { text: "2", unit: "sol" },
    });
    await store().store(none);
    await store().store(sol);
    expect(
      await store().own({ mint: MINT, seal: none.seal, wallet: BUYER })
    ).toEqual({ level: NO_LIMIT, typed: null });
    expect(
      await store().own({ mint: MINT, seal: sol.seal, wallet: OTHER })
    ).toEqual({ level: 2_000_000_000n, typed: { text: "2", unit: "sol" } });
    // A caller that leaves `typed` out stores nothing typed.
    const untyped = await orderOf({ level: 3_000_000_000n });
    await store().store({
      ...untyped,
      typed: undefined as unknown as TrustLevelOrder["typed"],
    });
    expect(
      await store().own({ mint: MINT, seal: untyped.seal, wallet: BUYER })
    ).toEqual({ level: 3_000_000_000n, typed: null });
  });

  test("a level is answered only for the member's own order: not another wallet's, not another token's, not a seal never stored", async () => {
    const order = await orderOf();
    await store().store(order);
    expect(
      await store().own({ mint: MINT, seal: order.seal, wallet: OTHER })
    ).toBeNull();
    expect(
      await store().own({ mint: OTHER_MINT, seal: order.seal, wallet: BUYER })
    ).toBeNull();
    const never = await orderOf({ level: 41_000_000_000n });
    expect(
      await store().own({ mint: MINT, seal: never.seal, wallet: BUYER })
    ).toBeNull();
    for (const seal of [
      "",
      "zz",
      toHex(order.seal).slice(2),
      new Uint8Array(31),
    ])
      expect(await store().own({ mint: MINT, seal, wallet: BUYER })).toBeNull();
    // The seal as hex, either case, is the same seal.
    for (const seal of [toHex(order.seal), toHex(order.seal).toUpperCase()])
      expect(
        await store().own({ mint: MINT, seal, wallet: BUYER })
      ).not.toBeNull();
  });

  test("storing an order again changes nothing: one row, the first typed text kept", async () => {
    const order = await orderOf();
    await store().store(order);
    // The same level typed another way gives the same seal.
    await store().store({ ...order, typed: { text: "6000.00", unit: "usd" } });
    expect(await stored()).toHaveLength(1);
    expect(
      await store().own({ mint: MINT, seal: order.seal, wallet: BUYER })
    ).toEqual({ level: 40_000_000_000n, typed: { text: "6000", unit: "usd" } });
  });

  test("another level or secret under a stored seal is refused, and the stored one stays", async () => {
    const order = await orderOf();
    await store().store(order);
    for (const forged of [
      { ...order, level: order.level + 1n },
      { ...order, secret: secretOf(2) },
    ])
      await expect(store().store(forged)).rejects.toThrow(
        "Another trust level is stored under this seal"
      );
    expect(await store().forSeals(MINT, [order.seal])).toEqual(
      new Map([
        [toHex(order.seal), { level: order.level, secret: secretOf(1) }],
      ])
    );
  });

  test("a stored row that doesn't open: the order can't be stored again, isn't anyone's, and the reveal is an error, never \"not held\" (the second review's H-18)", async () => {
    const order = await orderOf();
    const kept = await orderOf({ wallet: OTHER });
    await store().store(order);
    await store().store(kept);
    const [row] = (await stored()).filter(
      (one) => one.seal === toHex(order.seal)
    );
    const [version, iv, tag, body] = row.levelCiphertext.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    await tamper(
      row.seal,
      [version, iv, tag, flipped.toString("base64url")].join(".")
    );
    await expect(store().store(order)).rejects.toThrow(
      "Another trust level is stored under this seal"
    );
    expect(
      await store().own({ mint: MINT, seal: order.seal, wallet: BUYER })
    ).toBeNull();
    // Revealing without it would refund the order in full: the reveal of
    // any seals that include it fails, saying nothing of the seal.
    const error = await store()
      .forSeals(MINT, [order.seal, kept.seal])
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TrustLevelUnreadableError);
    expect((error as Error).message).not.toContain(toHex(order.seal));
    expect((error as Error).message).not.toContain(MINT);
    // The other order alone still reads.
    expect([...(await store().forSeals(MINT, [kept.seal])).keys()]).toEqual([
      toHex(kept.seal),
    ]);
  });

  test("the check value (H-18): not kept until prepare writes it; then it opens, once per chain; a changed one doesn't; a token's levels go without it", async () => {
    const payer = addressOf(60);
    const otherPayer = addressOf(61);
    expect(await store().readCheck(payer)).toBe("missing");
    await store().writeCheck(payer);
    await store().writeCheck(payer);
    expect(await store().readCheck(payer)).toBe("ok");
    // Another chain's payer has its own check value.
    expect(await store().readCheck(otherPayer)).toBe("missing");
    // One row: bench_payer's address as its mint, a seal no order has.
    const row = checkRowOf(payer);
    expect(row.mint).toBe(payer);
    expect(row.seal).toMatch(/^[0-9a-f]{64}$/);
    expect(await stored()).toEqual([
      { seal: row.seal, mint: payer, levelCiphertext: expect.any(String) },
    ]);
    // A token's levels are deleted without it.
    await store().store(await orderOf());
    expect(await store().deleteOfMint(MINT)).toBe(1);
    expect(await store().readCheck(payer)).toBe("ok");
    // Changed (as under another key), it doesn't open; another chain's
    // check value written meanwhile changes nothing of it.
    const [kept] = await stored();
    const [version, iv, tag, body] = kept.levelCiphertext.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    await tamper(
      kept.seal,
      [version, iv, tag, flipped.toString("base64url")].join(".")
    );
    expect(await store().readCheck(payer)).toBe("unreadable");
    await store().writeCheck(otherPayer);
    expect(await store().readCheck(payer)).toBe("unreadable");
  });

  test("the reveal reads a token's levels by seal: only its own, only those asked, each once", async () => {
    const orders = [
      await orderOf(),
      await orderOf({ wallet: OTHER, level: 1_000_000n, typed: null }),
      await orderOf({ secret: secretOf(3), level: NO_LIMIT }),
    ];
    const elsewhere = await orderOf({ mint: OTHER_MINT });
    for (const order of [...orders, elsewhere]) await store().store(order);
    const missing = await orderOf({ level: 7_000_000n });
    const found = await store().forSeals(MINT, [
      orders[0].seal,
      toHex(orders[1].seal).toUpperCase(),
      toHex(orders[2].seal),
      orders[0].seal,
      elsewhere.seal,
      missing.seal,
    ]);
    expect(found).toEqual(
      new Map([
        [
          toHex(orders[0].seal),
          { level: orders[0].level, secret: secretOf(1) },
        ],
        [toHex(orders[1].seal), { level: 1_000_000n, secret: secretOf(1) }],
        [toHex(orders[2].seal), { level: NO_LIMIT, secret: secretOf(3) }],
      ])
    );
    expect(await store().forSeals(MINT, [])).toEqual(new Map());
    await expect(store().forSeals(MINT, ["not a seal"])).rejects.toThrow(
      /32 bytes/
    );
  });

  test(`asked for more seals than one statement carries (${SEALS_PER_READ}), the reveal reads them all`, async () => {
    const orders = await Promise.all(
      [1, 2, 3].map((seed) => orderOf({ secret: secretOf(seed) }))
    );
    for (const order of orders) await store().store(order);
    const filler = Array.from({ length: 2 * SEALS_PER_READ + 5 }, (_, n) =>
      n.toString(16).padStart(64, "0")
    );
    const seals = [
      orders[0].seal,
      ...filler.slice(0, SEALS_PER_READ),
      orders[1].seal,
      ...filler.slice(SEALS_PER_READ),
      orders[2].seal,
    ];
    const found = await store().forSeals(MINT, seals);
    expect([...found.keys()].sort()).toEqual(
      orders.map((order) => toHex(order.seal)).sort()
    );
  });

  test("a token's levels are deleted once its payouts are done; another token's stay", async () => {
    const orders = [await orderOf(), await orderOf({ wallet: OTHER })];
    const elsewhere = await orderOf({ mint: OTHER_MINT });
    for (const order of [...orders, elsewhere]) await store().store(order);
    expect(await store().deleteOfMint(MINT)).toBe(2);
    expect(await store().deleteOfMint(MINT)).toBe(0);
    expect(
      await store().own({ mint: MINT, seal: orders[0].seal, wallet: BUYER })
    ).toBeNull();
    expect(
      await store().own({
        mint: OTHER_MINT,
        seal: elsewhere.seal,
        wallet: BUYER,
      })
    ).not.toBeNull();
    expect((await stored()).map((row) => row.mint)).toEqual([OTHER_MINT]);
  });

  test("stores nothing that isn't an order: a mint that isn't an address, a seal that isn't 32 bytes, a level past a u64, typed text the level field doesn't take", async () => {
    const order = await orderOf();
    const refusals: Array<[TrustLevelOrder, RegExp]> = [
      [{ ...order, mint: "not-a-mint" as Address }, /token address/],
      [{ ...order, seal: order.seal.subarray(0, 31) }, /32 bytes/],
      [{ ...order, level: NO_LIMIT + 1n }, /u64/],
      [{ ...order, level: -1n }, /u64/],
      [{ ...order, secret: new Uint8Array(16) }, /32 bytes/],
      [{ ...order, typed: { text: "1,500", unit: "usd" } }, /level field/],
    ];
    for (const [bad, message] of refusals)
      await expect(store().store(bad)).rejects.toThrow(message);
    expect(await stored()).toEqual([]);
  });
}

describe("trust levels, in memory", () => {
  let memory: ReturnType<typeof createMemoryTrustLevels>;
  beforeEach(() => {
    memory = createMemoryTrustLevels();
  });
  rules(
    () => memory,
    async () => [...memory.rows.values()].map((row) => ({ ...row })),
    async (seal, levelCiphertext) => {
      memory.rows.set(seal, { ...memory.rows.get(seal)!, levelCiphertext });
    },
    async (seal, ms) => {
      memory.times.set(seal, memory.times.get(seal)! - ms);
    }
  );

  test("the seal as the table keeps it: 64 lower-case hex digits", async () => {
    const order = await orderOf();
    expect(sealHexOf(order.seal)).toBe(toHex(order.seal));
    expect(sealHexOf(toHex(order.seal).toUpperCase())).toBe(toHex(order.seal));
    for (const bad of ["", "0x00", "g".repeat(64), new Uint8Array(33)])
      expect(() => sealHexOf(bad)).toThrow(/32 bytes/);
  });
});

const run = ADMIN_URL ? describe : describe.skip;

run("trust levels, in the database, as the app's role", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let database: Database;
  const url = () => {
    const at = new URL(ADMIN_URL!);
    at.pathname = `/${DATABASE_NAME}`;
    return at.toString();
  };

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    owner = postgres(url(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    // Each connection the app's role from its first statement on: the
    // store must work with exactly bench_app's rights.
    app = postgres(url(), {
      max: 4,
      onnotice: () => {},
      connection: { role: "bench_app" },
    });
    database = drizzle(app);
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
    await owner`truncate table trust_levels`;
  });

  test("the store's connections run as bench_app, without superuser rights", async () => {
    const [role] =
      await app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`;
    expect({ ...role }).toEqual({ name: "bench_app", superuser: false });
  });

  rules(
    () => databaseTrustLevels(database),
    async () =>
      (
        await owner`select seal, mint, level_ciphertext from trust_levels order by created_at, seal`
      ).map((row) => ({
        seal: String(row.seal),
        mint: String(row.mint),
        levelCiphertext: String(row.level_ciphertext),
      })),
    async (seal, levelCiphertext) => {
      await owner`update trust_levels set level_ciphertext = ${levelCiphertext} where seal = ${seal}`;
    },
    async (seal, ms) => {
      await owner`update trust_levels set created_at = created_at - make_interval(secs => ${ms / 1000}) where seal = ${seal}`;
    }
  );

  test("the functions the launcher and the routes call: the same rules on the database given", async () => {
    const order = await orderOf();
    await storeTrustLevel(database, order);
    await storeTrustLevel(database, order);
    expect(
      await ownTrustLevel(database, {
        mint: MINT,
        seal: order.seal,
        wallet: BUYER,
      })
    ).toEqual({ level: order.level, typed: order.typed });
    expect(await levelsForSeals(database, MINT, [order.seal])).toEqual(
      new Map([
        [toHex(order.seal), { level: order.level, secret: secretOf(1) }],
      ])
    );
    expect(await deleteLevelsOfMint(database, MINT)).toBe(1);
    expect(await levelsForSeals(database, MINT, [order.seal])).toEqual(
      new Map()
    );
  });

  test("N-16 (b): the pruning's hour is the database's clock, the one that stamped the row: a server clock hours ahead deletes nothing stored a moment ago", async () => {
    const fresh = await orderOf();
    const old = await orderOf({ wallet: OTHER });
    for (const order of [fresh, old]) await storeTrustLevel(database, order);
    await owner`update trust_levels set created_at = created_at - make_interval(secs => ${(UNUSED_LEVEL_KEPT_MS + 60_000) / 1000}) where seal = ${toHex(old.seal)}`;
    const realNow = Date.now;
    // This server's clock three hours ahead of the database's.
    Date.now = () => realNow() + 3 * UNUSED_LEVEL_KEPT_MS;
    let pruned: number;
    try {
      pruned = await databaseTrustLevels(database).pruneUnused(MINT, new Set());
    } finally {
      Date.now = realNow;
    }
    expect(pruned).toBe(1);
    expect(
      (await owner`select seal from trust_levels`).map((row) =>
        String(row.seal)
      )
    ).toEqual([toHex(fresh.seal)]);
  });

  test("two prepares of one order at once store it once, and both succeed", async () => {
    const order = await orderOf();
    await Promise.all(
      Array.from({ length: 6 }, () => storeTrustLevel(database, order))
    );
    const [{ total }] =
      await owner`select count(*)::int as total from trust_levels`;
    expect(total).toBe(1);
  });

  test("a database that can't be reached is no answer: it throws", async () => {
    const closed = postgres(url(), {
      max: 1,
      onnotice: () => {},
      connection: { role: "bench_app" },
    });
    await closed.end();
    const gone: Database = drizzle(closed);
    const order = await orderOf();
    await expect(storeTrustLevel(gone, order)).rejects.toThrow();
    await expect(
      ownTrustLevel(gone, { mint: MINT, seal: order.seal, wallet: BUYER })
    ).rejects.toThrow();
  });
});
