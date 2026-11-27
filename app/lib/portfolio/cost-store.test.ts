import { afterEach, describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import {
  browserCostStore,
  COST_STORE_MINTS,
  COST_STORE_VERSION,
  costStoreKey,
  createCostStore,
  type StorageLike,
  type StoredCost,
} from "./cost-store";
import { addressOf, signatureOf } from "./test-history";

/**
 * cost-store.ts: what a member's browser keeps between visits, over a
 * storage that tests hold in a map (or one that throws, as a blocked one
 * does).
 */

/** A storage over a map, which counts its writes. */
function memory(items: Record<string, string> = {}) {
  const map = new Map(Object.entries(items));
  let writes = 0;
  const storage: StorageLike = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      writes += 1;
      map.set(key, value);
    },
  };
  return { storage, map, writes: () => writes };
}

const KEY = "the-item";
const MINT = addressOf(1, 1);
const ACCOUNT = addressOf(4, 1);
const SECOND = addressOf(4, 2);

const KEPT: StoredCost = {
  pool: addressOf(2, 1),
  slot: 412_345_678n,
  accounts: new Map<Address, Signature | null>([
    [ACCOUNT, signatureOf(1)],
    [SECOND, null],
  ]),
  state: {
    quantity: 18_446_744_073_709_551_615n + 1n,
    cost: 123_456_789_012n,
    received: true,
    held: new Map([
      [ACCOUNT, 18_446_744_073_709_551_615n],
      [SECOND, 1n],
    ]),
  },
};

/** The item as the store writes it, for one mint. */
const written = (entry: Record<string, unknown>, mint: string = MINT) =>
  JSON.stringify({ version: COST_STORE_VERSION, mints: { [mint]: entry } });
const ENTRY = {
  pool: KEPT.pool,
  slot: "412345678",
  accounts: { [ACCOUNT]: signatureOf(1), [SECOND]: null },
  quantity: "18446744073709551616",
  cost: "123456789012",
  received: true,
  held: { [ACCOUNT]: "18446744073709551615", [SECOND]: "1" },
};

describe("what is kept", () => {
  test("a mint kept and read back: every figure as it was, amounts beyond a u64 too", () => {
    const { storage, map } = memory();
    const store = createCostStore(storage, KEY);
    expect(store.get(MINT)).toBeNull();
    store.set(MINT, KEPT);
    expect(store.get(MINT)).toEqual(KEPT);
    expect(JSON.parse(map.get(KEY)!)).toEqual(JSON.parse(written(ENTRY)));
    // Another store over the same item reads the same.
    expect(createCostStore(storage, KEY).get(MINT)).toEqual(KEPT);
    expect(store.get(addressOf(1, 2))).toBeNull();
  });

  test("a mint kept again takes the place of what was kept; one dropped is gone, and the others stay", () => {
    const { storage, writes } = memory();
    const store = createCostStore(storage, KEY);
    const other = addressOf(1, 2);
    store.set(MINT, KEPT);
    store.set(other, KEPT);
    const later = { ...KEPT, slot: KEPT.slot + 5n };
    store.set(MINT, later);
    expect(store.get(MINT)).toEqual(later);
    store.drop(MINT);
    expect(store.get(MINT)).toBeNull();
    expect(store.get(other)).toEqual(KEPT);
    // Dropping what isn't kept writes nothing.
    const before = writes();
    store.drop(MINT);
    expect(writes()).toBe(before);
  });

  test("the item's name: the form's version, the cluster, the program and the wallet", () => {
    const key = {
      cluster: "devnet",
      programId: addressOf(7, 1),
      wallet: addressOf(3, 1),
    };
    // Version 2 since the second review's H-04 (2026-11-27): the replay
    // keeps a sale's tokens that wait, and reads their claim.
    expect(costStoreKey(key)).toBe(
      `bench:portfolio-costs:v2:devnet:${key.programId}:${key.wallet}`
    );
    expect(COST_STORE_VERSION).toBe(2);
    for (const other of [
      { ...key, cluster: "mainnet-beta" },
      { ...key, programId: addressOf(7, 2) },
      { ...key, wallet: addressOf(3, 2) },
    ])
      expect(costStoreKey(other)).not.toBe(costStoreKey(key));
  });

  test("at most 200 mints: the one written longest ago goes first, and one written again is the newest", () => {
    const { storage } = memory();
    const store = createCostStore(storage, KEY);
    expect(COST_STORE_MINTS).toBe(200);
    const mint = (n: number) => addressOf(1, 10 + n);
    for (let n = 0; n < 200; n++) store.set(mint(n), KEPT);
    store.set(mint(0), KEPT);
    store.set(mint(200), KEPT);
    expect(store.get(mint(0))).toEqual(KEPT);
    expect(store.get(mint(1))).toBeNull();
    expect(store.get(mint(2))).toEqual(KEPT);
    expect(store.get(mint(200))).toEqual(KEPT);
  });
});

describe("anything unexpected is ignored, and written anew", () => {
  const broken: [string, string][] = [
    ["not JSON", "{"],
    ["not an object", "[]"],
    ["another version", JSON.stringify({ version: 1, mints: {} })],
    ["no version", JSON.stringify({ mints: {} })],
    ["a key besides", JSON.stringify({ version: 2, mints: {}, more: true })],
    ["mints that aren't an object", JSON.stringify({ version: 2, mints: [] })],
    ["a mint that isn't an address", written(ENTRY, "not-a-mint")],
    ["a pool that isn't an address", written({ ...ENTRY, pool: "x" })],
    ["no pool", written({ ...ENTRY, pool: undefined })],
    ["a field besides", written({ ...ENTRY, more: 1 })],
    ["a slot that isn't a whole number", written({ ...ENTRY, slot: "1.5" })],
    ["a slot written with a leading 0", written({ ...ENTRY, slot: "01" })],
    ["a negative cost", written({ ...ENTRY, cost: "-1" })],
    ["a number where text is due", written({ ...ENTRY, cost: 5 })],
    ["`received` that isn't true or false", written({ ...ENTRY, received: 1 })],
    [
      "an account that isn't an address",
      written({ ...ENTRY, accounts: { x: null } }),
    ],
    [
      "an entry taken in that isn't a signature",
      written({ ...ENTRY, accounts: { [ACCOUNT]: "abc" } }),
    ],
    [
      "accounts that aren't an object",
      written({ ...ENTRY, accounts: [ACCOUNT] }),
    ],
    [
      "an account holding 0",
      written({
        ...ENTRY,
        held: { ...ENTRY.held, [addressOf(4, 3)]: "0" },
      }),
    ],
    [
      "held that doesn't add up to the quantity",
      written({ ...ENTRY, quantity: "18446744073709551617" }),
    ],
    [
      "something invested where nothing is held",
      written({ ...ENTRY, quantity: "0", held: {}, received: false }),
    ],
    [
      "something received where nothing is held",
      written({ ...ENTRY, quantity: "0", cost: "0", held: {} }),
    ],
    ["waiting tokens that aren't a list", written({ ...ENTRY, waiting: {} })],
    ["an empty list of waiting tokens", written({ ...ENTRY, waiting: [] })],
    [
      "waiting tokens of 0",
      written({ ...ENTRY, waiting: [{ tokens: "0", lamports: "5" }] }),
    ],
    [
      "waiting tokens without their cost",
      written({ ...ENTRY, waiting: [{ tokens: "5" }] }),
    ],
    [
      "waiting tokens with a field besides",
      written({
        ...ENTRY,
        waiting: [{ tokens: "5", lamports: "1", more: "1" }],
      }),
    ],
    [
      "more mints than are kept",
      JSON.stringify({
        version: 2,
        mints: Object.fromEntries(
          Array.from({ length: 201 }, (_, n) => [addressOf(1, 10 + n), ENTRY])
        ),
      }),
    ],
  ];

  for (const [what, text] of broken)
    test(`${what}: nothing is kept, and the next mint kept rewrites the item`, () => {
      // Where the item holds one broken entry, a good one beside it is
      // ignored too: nothing of the item is trusted.
      const other = addressOf(1, 9);
      const { storage, map } = memory({ [KEY]: besideGood(text, other) });
      const store = createCostStore(storage, KEY);
      expect(store.get(MINT)).toBeNull();
      expect(store.get(other)).toBeNull();
      store.set(MINT, KEPT);
      expect(JSON.parse(map.get(KEY)!)).toEqual(JSON.parse(written(ENTRY)));
    });

  /** `text` with a good entry for `other` beside its mints, where it has mints to put one beside. */
  function besideGood(text: string, other: Address): string {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return text;
    }
    const mints = (parsed as { mints?: unknown }).mints;
    if (typeof mints !== "object" || mints === null || Array.isArray(mints))
      return text;
    return JSON.stringify({
      ...(parsed as object),
      mints: { ...mints, [other]: ENTRY },
    });
  }

  test("the same entries, as they are written, are read", () => {
    const { storage } = memory({ [KEY]: written(ENTRY) });
    expect(createCostStore(storage, KEY).get(MINT)).toEqual(KEPT);
    // Nothing held, nothing invested, nothing received: a replay that sold everything.
    const empty = {
      ...ENTRY,
      quantity: "0",
      cost: "0",
      received: false,
      held: {},
    };
    expect(
      createCostStore(memory({ [KEY]: written(empty) }).storage, KEY).get(MINT)
    ).toEqual({
      ...KEPT,
      state: { quantity: 0n, cost: 0n, received: false, held: new Map() },
    });
  });
});

describe("a sale's tokens that wait (the second review's H-04)", () => {
  test("kept with what they cost, and read back; none waiting, no key for them", () => {
    const waiting: StoredCost = {
      ...KEPT,
      state: {
        ...KEPT.state,
        waiting: [
          { tokens: 9_000_000_000n, lamports: 2_000_000_000n },
          { tokens: 1n, lamports: 0n },
        ],
      },
    };
    const { storage, map } = memory();
    const store = createCostStore(storage, KEY);
    store.set(MINT, waiting);
    expect(store.get(MINT)).toEqual(waiting);
    expect(JSON.parse(map.get(KEY)!)).toEqual(
      JSON.parse(
        written({
          ...ENTRY,
          waiting: [
            { tokens: "9000000000", lamports: "2000000000" },
            { tokens: "1", lamports: "0" },
          ],
        })
      )
    );
    // Where nothing is held but tokens wait, nothing is invested or
    // received: what waits is no cost of what is held.
    const nothingHeld: StoredCost = {
      ...KEPT,
      state: {
        quantity: 0n,
        cost: 0n,
        received: false,
        held: new Map(),
        waiting: [{ tokens: 5n, lamports: 7n }],
      },
    };
    store.set(MINT, nothingHeld);
    expect(store.get(MINT)).toEqual(nothingHeld);
    // A replay with none waiting is written as before.
    store.set(MINT, KEPT);
    expect(JSON.parse(map.get(KEY)!)).toEqual(JSON.parse(written(ENTRY)));
  });
});

describe("storage that can't be used", () => {
  test("storage that throws when read or written: nothing kept, nothing thrown", () => {
    const throwing: StorageLike = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const store = createCostStore(throwing, KEY);
    expect(store.get(MINT)).toBeNull();
    expect(() => store.set(MINT, KEPT)).not.toThrow();
    expect(() => store.drop(MINT)).not.toThrow();
  });

  test("storage that is full: what was kept stays as it was", () => {
    const { storage, map } = memory({ [KEY]: written(ENTRY) });
    const full: StorageLike = {
      getItem: storage.getItem,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const store = createCostStore(full, KEY);
    store.set(addressOf(1, 2), KEPT);
    expect(map.get(KEY)).toBe(written(ENTRY));
    expect(store.get(MINT)).toEqual(KEPT);
  });
});

describe("the browser's own store", () => {
  const key = {
    cluster: "devnet",
    programId: addressOf(7, 1),
    wallet: addressOf(3, 1),
  };
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  afterEach(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  test("none where the browser has no localStorage, or won't give it", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => undefined,
    });
    expect(browserCostStore(key)).toBeNull();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("SecurityError");
      },
    });
    expect(browserCostStore(key)).toBeNull();
  });

  test("the browser's localStorage, under the item's name", () => {
    const { storage, map } = memory();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => storage,
    });
    const store = browserCostStore(key)!;
    store.set(MINT, KEPT);
    expect([...map.keys()]).toEqual([costStoreKey(key)]);
    expect(store.get(MINT)).toEqual(KEPT);
  });
});
