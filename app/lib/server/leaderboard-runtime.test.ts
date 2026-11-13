import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { HoldersRead } from "./holders-book";
import {
  createLeaderboard,
  LEADERBOARD_HOLDERS_AT_ONCE,
  LEADERBOARD_REFRESH_MS,
  LEADERBOARD_RETRY_MS,
  type LeaderboardDeps,
  type LeaderboardRead,
} from "./leaderboard-runtime";
import type { TokenMarket } from "./market-chain";
import type { ReadSnapshot } from "./market-handlers";
import type { StoredHolders } from "./token-holders-store";

const ONE = 1n << 64n;
const TOKEN = 1_000_000n;
const ALICE = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BOB = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const MINTS = [
  "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy",
  "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck",
  "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv",
  "LzAzWJ7w3SDisopHxTmW9kPPWC8YhfDy4248eMs5zsK",
  "McVWnmamC2GbXyFM2m6nayyjWy6a9K14NXTx9MEcYMr",
  "9XH54oF1ZvC9hBsi8DmiHPUTCJQmwS9TJ5423wj2USt",
] as Address[];
const POOL = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;

/** A live token as the snapshot has it, as far as the leaderboard reads it. */
const live = (index: number): TokenMarket =>
  ({
    number: 10 + index,
    mint: MINTS[index],
    pool: POOL,
    sqrtPrice: ONE,
    trustedWithLamports: 1_000n * BigInt(index + 1),
  }) as TokenMarket;

const snapshotOf = (count: number, leftOut = 0): ReadSnapshot =>
  ({
    tokens: Array.from({ length: count }, (_, index) => live(index)),
    leftOut,
    readAt: 1_800_000_000,
  }) as unknown as ReadSnapshot;

/** A wallet's row of a ranking. */
const rowOf = (ranking: LeaderboardRead | null, wallet: Address) =>
  ranking?.rows.find((row) => row.wallet === wallet);

const holdersRead = (holders: [Address, bigint][], cut = false) =>
  ({
    holders: holders.map(([wallet, amount]) => ({ wallet, amount })),
    count: holders.length,
    cut,
    readAt: 0,
    stale: false,
  }) as unknown as HoldersRead;

/** A leaderboard over fakes that keep what they were asked. */
function board(options: {
  tokens: number;
  atMost: number;
  failing?: Address[];
  stored?: Map<Address, StoredHolders>;
  /** Every token's owner on the chain's list. Default: Alice owns TT 10. */
  owners?: Map<Address, number>;
  /** What Bench confirms, of the wallets it is asked about. Default: Alice's TT 10. */
  confirmed?: Map<Address, number>;
}) {
  let clock = 1_800_000_000_000;
  const asked = {
    live: [] as Address[],
    stored: 0,
    snapshots: 0,
    confirmed: [] as Address[][],
  };
  const deps: LeaderboardDeps = {
    async snapshot() {
      asked.snapshots += 1;
      return snapshotOf(options.tokens);
    },
    async owners() {
      return options.owners ?? new Map([[ALICE, 10]]);
    },
    async confirmedNumbers(wallets) {
      asked.confirmed.push([...wallets]);
      const confirmed = options.confirmed ?? new Map([[ALICE, 10]]);
      return new Map(
        [...confirmed].filter(([wallet]) => wallets.includes(wallet))
      );
    },
    async liveHolders(token) {
      asked.live.push(token.mint);
      if (options.failing?.includes(token.mint)) throw new Error("no answer");
      return holdersRead([
        [ALICE, TOKEN],
        [BOB, 2n * TOKEN],
      ]);
    },
    async storedHolders(mints) {
      asked.stored += 1;
      const stored = options.stored ?? new Map();
      return new Map([...stored].filter(([mint]) => mints.includes(mint)));
    },
    async deposits() {
      return [{ depositor: ALICE, amount: 5_000_000n }];
    },
    liveTokensAtMost: options.atMost,
    now: () => clock,
  };
  return {
    leaderboard: createLeaderboard(deps),
    asked,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("createLeaderboard", () => {
  test("up to the setting, every live token's holders from the chain, a few at a time; never what was stored", async () => {
    const { leaderboard, asked } = board({ tokens: 6, atMost: 6 });
    const ranking = await leaderboard.ranking();
    expect(asked.live.sort()).toEqual([...MINTS].sort());
    expect(asked.stored).toBe(0);
    expect(LEADERBOARD_HOLDERS_AT_ONCE).toBe(4);
    expect(ranking?.storedSince).toBeNull();
    expect(ranking?.complete).toBe(true);
    // Each holds 1 and 2 tokens of six tokens at 0.001 SOL; Alice also deposited 0.005 SOL.
    expect(
      ranking?.rows.map(({ wallet, lamports, tt }) => [wallet, lamports, tt])
    ).toEqual([
      [BOB, 12_000_000n, null],
      [ALICE, 11_000_000n, 10],
    ]);
    expect(rowOf(ranking, ALICE)?.rank).toBe(2);
    expect(ranking?.rows[1].trustedWithLamports).toBe(1_000n);
  });

  test("above the setting, what the holders job stored, with the oldest read's time; the chain isn't asked", async () => {
    const stored = new Map<Address, StoredHolders>([
      [
        MINTS[0],
        {
          readAt: new Date(1_799_999_000_000),
          holders: [{ wallet: BOB, amount: 3n * TOKEN }],
          cut: false,
        },
      ],
      [
        MINTS[1],
        {
          readAt: new Date(1_799_998_000_000),
          holders: [{ wallet: ALICE, amount: TOKEN }],
          cut: false,
        },
      ],
    ]);
    const { leaderboard, asked } = board({ tokens: 2, atMost: 1, stored });
    const ranking = await leaderboard.ranking();
    expect(asked.live).toEqual([]);
    expect(asked.stored).toBe(1);
    expect(ranking?.storedSince).toBe(1_799_998_000);
    expect(
      ranking?.rows.map(({ wallet, lamports }) => [wallet, lamports])
    ).toEqual([
      [ALICE, 6_000_000n],
      [BOB, 3_000_000n],
    ]);
  });

  test("0 always takes what was stored; a token never stored leaves the ranking not complete", async () => {
    const { leaderboard, asked } = board({
      tokens: 2,
      atMost: 0,
      stored: new Map([
        [MINTS[0], { readAt: new Date(0), holders: [], cut: false }],
      ]),
    });
    const ranking = await leaderboard.ranking();
    expect(asked.live).toEqual([]);
    expect(ranking?.complete).toBe(false);
  });

  test("a token whose holders can't be read is left out and the ranking says it isn't complete; the others are ranked", async () => {
    const { leaderboard } = board({
      tokens: 2,
      atMost: 50,
      failing: [MINTS[1]],
    });
    const ranking = await leaderboard.ranking();
    expect(ranking?.complete).toBe(false);
    expect(
      ranking?.rows.map(({ wallet, lamports }) => [wallet, lamports])
    ).toEqual([
      [ALICE, 6_000_000n],
      [BOB, 2_000_000n],
    ]);
  });

  test("worked out at most once a minute while it is asked", async () => {
    const { leaderboard, asked, advance } = board({ tokens: 1, atMost: 50 });
    await leaderboard.ranking();
    await leaderboard.ranking();
    advance(LEADERBOARD_REFRESH_MS - 1);
    await leaderboard.ranking();
    expect(asked.snapshots).toBe(1);
    advance(1);
    await leaderboard.ranking();
    expect(asked.snapshots).toBe(2);
    expect(LEADERBOARD_REFRESH_MS).toBe(60_000);
  });

  test("a TT number only where the chain's list names the wallet as an owner and Bench confirms that number; only owners that hold something are asked", async () => {
    const CAROL = "4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin" as Address;
    // Alice owns TT 10 and Bob TT 11 on the chain; Carol owns TT 12 and
    // holds nothing. Bench confirms Alice's, and for Bob another number.
    const owners = new Map([
      [ALICE, 10],
      [BOB, 11],
      [CAROL, 12],
    ]);
    const { leaderboard, asked } = board({
      tokens: 1,
      atMost: 50,
      owners,
      confirmed: new Map([
        [ALICE, 10],
        [BOB, 13],
      ]),
    });
    const ranking = await leaderboard.ranking();
    expect(asked.confirmed.map((wallets) => [...wallets].sort())).toEqual([
      [ALICE, BOB].sort(),
    ]);
    expect(rowOf(ranking, ALICE)?.tt).toBe(10);
    expect(rowOf(ranking, BOB)?.tt).toBeNull();
    expect(rowOf(ranking, BOB)?.trustedWithLamports).toBeNull();

    // Nothing confirmed: every row a bare wallet; and a confirmation that
    // fails takes the numbers away, not the ranking.
    const none = board({ tokens: 1, atMost: 50, confirmed: new Map() });
    expect(
      (await none.leaderboard.ranking())?.rows.map(({ tt }) => tt)
    ).toEqual([null, null]);
    const failing = createLeaderboard({
      snapshot: async () => snapshotOf(1),
      owners: async () => owners,
      confirmedNumbers: async () => Promise.reject(new Error("no database")),
      liveHolders: async () =>
        holdersRead([
          [ALICE, TOKEN],
          [BOB, 2n * TOKEN],
        ]),
      storedHolders: async () => new Map(),
      deposits: async () => [],
      liveTokensAtMost: 50,
    });
    expect((await failing.ranking())?.rows.map(({ tt }) => tt)).toEqual([
      null,
      null,
    ]);
  });

  test("no owner holds anything: Bench isn't asked to confirm", async () => {
    const { leaderboard, asked } = board({
      tokens: 1,
      atMost: 50,
      owners: new Map([
        ["4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin" as Address, 12],
      ]),
    });
    await leaderboard.ranking();
    expect(asked.confirmed).toEqual([]);
  });

  test("a live token the snapshot couldn't read leaves the ranking not complete", async () => {
    const leaderboard = createLeaderboard({
      snapshot: async () => snapshotOf(1, 1),
      owners: async () => new Map(),
      confirmedNumbers: async () => new Map(),
      liveHolders: async () => holdersRead([[ALICE, TOKEN]]),
      storedHolders: async () => new Map(),
      deposits: async () => [],
      liveTokensAtMost: 50,
    });
    expect((await leaderboard.ranking())?.complete).toBe(false);
  });

  test("a source that doesn't answer: the ranking gives up after its time, logs a code, and the last one is served", async () => {
    let clock = 1_800_000_000_000;
    let hang = false;
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      const leaderboard = createLeaderboard({
        snapshot: async () => snapshotOf(1),
        owners: async () => new Map(),
        confirmedNumbers: async () => new Map(),
        liveHolders: async () => holdersRead([[ALICE, TOKEN]]),
        storedHolders: async () => new Map(),
        deposits: () =>
          hang ? new Promise<never>(() => {}) : Promise.resolve([]),
        liveTokensAtMost: 50,
        now: () => clock,
        sourceTimeoutMs: 20,
        readTimeoutMs: 50,
      });
      const first = await leaderboard.ranking();
      expect(first?.rows).toHaveLength(1);
      hang = true;
      clock += LEADERBOARD_REFRESH_MS;
      const started = Date.now();
      const second = await leaderboard.ranking();
      expect(Date.now() - started).toBeLessThan(1_000);
      // The last ranking, a minute old, stands in.
      expect(second?.readAt).toBe(first?.readAt);
      expect(errors).toEqual([["[leaderboard] unreadable"]]);
    } finally {
      console.error = original;
    }
  });

  test("the whole ranking has a time limit: a holders book that hangs doesn't hold a request for good", async () => {
    const original = console.error;
    console.error = () => {};
    try {
      const leaderboard = createLeaderboard({
        snapshot: async () => snapshotOf(1),
        owners: async () => new Map(),
        confirmedNumbers: async () => new Map(),
        liveHolders: () => new Promise<never>(() => {}),
        storedHolders: async () => new Map(),
        deposits: async () => [],
        liveTokensAtMost: 50,
        readTimeoutMs: 50,
      });
      expect(await leaderboard.ranking()).toBeNull();
    } finally {
      console.error = original;
    }
  });

  test("a first ranking that failed is tried again 5 seconds later, not a minute", async () => {
    let clock = 1_800_000_000_000;
    let failing = true;
    const original = console.error;
    console.error = () => {};
    try {
      const leaderboard = createLeaderboard({
        snapshot: async () => (failing ? null : snapshotOf(1)),
        owners: async () => new Map(),
        confirmedNumbers: async () => new Map(),
        liveHolders: async () => holdersRead([[ALICE, TOKEN]]),
        storedHolders: async () => new Map(),
        deposits: async () => [],
        liveTokensAtMost: 50,
        now: () => clock,
      });
      expect(await leaderboard.ranking()).toBeNull();
      failing = false;
      clock += LEADERBOARD_RETRY_MS - 1;
      expect(await leaderboard.ranking()).toBeNull();
      clock += 1;
      expect((await leaderboard.ranking())?.rows).toHaveLength(1);
      expect(LEADERBOARD_RETRY_MS).toBe(5_000);
    } finally {
      console.error = original;
    }
  });

  test("no snapshot, no ranking: null, and never a rejection", async () => {
    const leaderboard = createLeaderboard({
      snapshot: async () => null,
      owners: async () => new Map(),
      confirmedNumbers: async () => new Map(),
      liveHolders: async () => null,
      storedHolders: async () => new Map(),
      deposits: async () => [],
      liveTokensAtMost: 50,
    });
    const errors: unknown[][] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      expect(await leaderboard.ranking()).toBeNull();
      // A code, never the error's text.
      expect(errors).toEqual([["[leaderboard] unreadable"]]);
    } finally {
      console.error = original;
    }
  });
});
