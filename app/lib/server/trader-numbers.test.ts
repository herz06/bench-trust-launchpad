import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import type { ChainAccount } from "./token-chain";
import {
  createTraderNumbers,
  TRADER_NO_NUMBER_MS,
  TRADER_NUMBERS_KEPT,
  TRADER_NUMBERS_TIMEOUT_MS,
  TRADER_READ_GIVE_UP_MS,
  TRADER_UNREADABLE_MS,
  type TraderAccount,
} from "./trader-numbers";

const ANNA = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BEN = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const CARL = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const MINT = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;

const stateAddress = async (owner: Address) =>
  (await findTokenStatePda({ owner }))[0];

function tokenState(owner: Address, number: number): ChainAccount {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 1_600_000n,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        owner,
        mint: MINT,
        number,
        phase: SalePhase.Open,
        createdAt: 1_762_700_000n,
        bump: 255,
        tokenVaultBump: 254,
        saleVaultBump: 253,
        presaleTotal: 0n,
        depositors: 0,
        closedAt: 0n,
        reopenedAt: 0n,
        reserved: new Uint8Array(36),
      })
    ),
  } as ChainAccount;
}

/** A chain and a database a test fills, which write down what they were asked. */
function world() {
  const chain = new Map<Address, ChainAccount>();
  const members = new Map<string, { tokenNumber: number }>();
  const state = {
    time: 1_762_810_830_000,
    chainReads: [] as Address[][],
    memberReads: [] as string[][],
    chainFails: false,
    membersFail: false,
  };
  const traders = createTraderNumbers({
    async accounts(addresses) {
      state.chainReads.push([...addresses]);
      if (state.chainFails) throw new Error("fetch failed: rpc-secret");
      return addresses.map((address) => chain.get(address) ?? null);
    },
    async membersForWallets(wallets) {
      state.memberReads.push([...wallets]);
      if (state.membersFail) throw new Error("wallets: unreadable");
      return new Map(
        wallets.flatMap((wallet) =>
          members.has(wallet) ? [[wallet, members.get(wallet)!] as const] : []
        )
      );
    },
    now: () => state.time,
  });
  /** `owner` owns token `number` on the chain; in Bench's database they have `recorded`. */
  const give = async (owner: Address, number: number, recorded?: number) => {
    chain.set(await stateAddress(owner), tokenState(owner, number));
    if (recorded !== undefined) members.set(owner, { tokenNumber: recorded });
  };
  return { traders, chain, members, state, give };
}

let logged: ReturnType<typeof spyOn>;
beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

describe("the token number of a trader's wallet", () => {
  test("where the chain and Bench's database agree; a wallet without one is absent", async () => {
    const w = world();
    await w.give(ANNA, 9, 9);
    const numbers = await w.traders.numbers([ANNA, BEN, ANNA]);
    expect([...numbers]).toEqual([[ANNA, 9]]);
    // One request for both wallets' token states, and the database is asked
    // only about the wallet the chain names.
    expect(w.state.chainReads).toEqual([
      [await stateAddress(ANNA), await stateAddress(BEN)],
    ]);
    expect(w.state.memberReads).toEqual([[ANNA]]);
  });

  test("a number the chain and the database don't agree on is no number", async () => {
    const w = world();
    // The chain's token 12, a member whose number is 13; and one no member's.
    await w.give(ANNA, 12, 13);
    await w.give(BEN, 14);
    expect((await w.traders.numbers([ANNA, BEN])).size).toBe(0);
  });

  test("an account at the wallet's address counts only if it is the program's token state of that wallet", async () => {
    const w = world();
    w.members.set(ANNA, { tokenNumber: 9 });
    const own = tokenState(ANNA, 9);
    const not: ChainAccount[] = [
      { ...own, owner: BEN },
      { ...own, data: own.data.slice(0, 100) },
      { ...own, data: new Uint8Array(own.data.length) },
      // A token state that names another owner.
      tokenState(BEN, 9),
    ];
    for (const account of not) {
      w.chain.set(await stateAddress(ANNA), account);
      // Each asks again: "none" isn't a number that is kept for good.
      w.state.time += TRADER_NO_NUMBER_MS;
      expect((await w.traders.numbers([ANNA])).size).toBe(0);
    }
    expect(w.state.memberReads).toEqual([]);
  });

  test("a number is kept for good; that a wallet has none, for a minute", async () => {
    const w = world();
    await w.give(ANNA, 9, 9);
    await w.traders.numbers([ANNA, BEN]);
    w.state.time += 10 * 60_000;
    // Anna's number isn't asked for again; Ben's token is looked for again.
    await w.give(BEN, 14, 14);
    expect([...(await w.traders.numbers([ANNA, BEN]))]).toEqual([
      [ANNA, 9],
      [BEN, 14],
    ]);
    expect(w.state.chainReads).toHaveLength(2);
    expect(w.state.chainReads[1]).toEqual([await stateAddress(BEN)]);

    // Within the minute nothing is asked.
    const fresh = world();
    await fresh.traders.numbers([CARL]);
    fresh.state.time += TRADER_NO_NUMBER_MS - 1;
    await fresh.traders.numbers([CARL]);
    expect(fresh.state.chainReads).toHaveLength(1);
    fresh.state.time += 1;
    await fresh.traders.numbers([CARL]);
    expect(fresh.state.chainReads).toHaveLength(2);
  });

  test("a chain or a database that can't be read: no numbers, one fixed line, and asked again once the rest is over", async () => {
    const w = world();
    await w.give(ANNA, 9, 9);
    w.state.chainFails = true;
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    w.state.chainFails = false;
    w.state.membersFail = true;
    w.state.time += TRADER_UNREADABLE_MS;
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect(logged.mock.calls).toEqual([
      ["[market] traders: unreadable"],
      ["[market] traders: unreadable"],
    ]);
    w.state.membersFail = false;
    w.state.time += TRADER_UNREADABLE_MS;
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    expect(w.state.chainReads).toHaveLength(3);
    expect(w.state.memberReads).toHaveLength(2);
  });

  test("more wallets than one request names are asked for in several", async () => {
    const w = world();
    // 150 different wallets: any 32 bytes are an address.
    const wallets = Array.from({ length: 150 }, (_, index) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(index + 1))
    );
    expect((await w.traders.numbers(wallets)).size).toBe(0);
    expect(w.state.chainReads.map((read) => read.length)).toEqual([100, 50]);
    expect(TRADER_NUMBERS_KEPT).toBeGreaterThan(150);
  });
});

// ---------------------------------------------------------------- what requests can set off

/** The `index`th of any number of wallets: any 32 bytes are an address. */
function walletAt(index: number): Address {
  const bytes = new Uint8Array(32).fill(3);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
}

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits until `check` holds: for what a read does once the node is reached. */
async function reached(check: () => boolean): Promise<void> {
  for (let tries = 0; tries < 1_000 && !check(); tries++) await pause(2);
  expect(check()).toBe(true);
}

/**
 * A node whose answers a test holds back until it lets them go, one by one
 * in the order they were asked for, and a database: both write down what
 * they were asked.
 */
function heldWorld(
  options: {
    readTimeoutMs?: number;
    giveUpMs?: number;
    now?: () => number;
  } = {}
) {
  const chain = new Map<Address, TraderAccount>();
  const members = new Map<string, { tokenNumber: number }>();
  const state = {
    time: 1_762_810_830_000,
    chainReads: [] as Address[][],
    memberReads: [] as string[][],
    /** Whether the node's answers are held back. */
    hold: true,
    held: [] as (() => void)[],
    fails: false,
    /** How many requests the node has open, and the most it had at once. */
    open: 0,
    most: 0,
  };
  const traders = createTraderNumbers({
    async accounts(addresses) {
      state.chainReads.push([...addresses]);
      state.open += 1;
      state.most = Math.max(state.most, state.open);
      // What the chain holds when it is asked, whenever the answer arrives.
      const answer = addresses.map((address) => chain.get(address) ?? null);
      try {
        if (state.hold)
          await new Promise<void>((resolve) => state.held.push(resolve));
        if (state.fails) throw new Error("fetch failed: rpc-secret");
        return answer;
      } finally {
        state.open -= 1;
      }
    },
    async membersForWallets(wallets) {
      state.memberReads.push([...wallets]);
      return new Map(
        wallets.flatMap((wallet) =>
          members.has(wallet) ? [[wallet, members.get(wallet)!] as const] : []
        )
      );
    },
    now: () => state.time,
    ...options,
  });
  const give = async (owner: Address, number: number, recorded?: number) => {
    chain.set(await stateAddress(owner), tokenState(owner, number));
    if (recorded !== undefined) members.set(owner, { tokenNumber: recorded });
  };
  /** Lets the node's oldest held answer go. */
  const release = () => state.held.shift()?.();
  return { traders, state, give, release };
}

describe("what the requests for a token's trades can set off", () => {
  test("the defaults: an answer waits 3 seconds, a failed read is followed by 5 seconds' rest, a read gets a minute", () => {
    expect([
      TRADER_NUMBERS_TIMEOUT_MS,
      TRADER_UNREADABLE_MS,
      TRADER_READ_GIVE_UP_MS,
    ]).toEqual([3_000, 5_000, 60_000]);
  });

  test("200 requests for one page while its read is under way: one read of the node and one of the database", async () => {
    const w = heldWorld();
    // A page of 25 traders: one owns a Bench token, 24 don't.
    const wallets = Array.from({ length: 25 }, (_, index) => walletAt(index));
    await w.give(wallets[0], 7, 7);
    const answers = Array.from({ length: 200 }, () =>
      w.traders.numbers(wallets)
    );
    await reached(() => w.state.chainReads.length === 1);
    await pause(20);
    w.release();
    const all = await Promise.all(answers);
    expect(
      all.every(
        (numbers) => numbers.size === 1 && numbers.get(wallets[0]) === 7
      )
    ).toBe(true);
    expect(w.state.chainReads).toHaveLength(1);
    expect(w.state.memberReads).toEqual([[wallets[0]]]);

    // Kept: within the minute nothing is asked, and after it once, for the
    // 24 wallets that own no token.
    w.state.hold = false;
    await Promise.all(
      Array.from({ length: 200 }, () => w.traders.numbers(wallets))
    );
    expect(w.state.chainReads).toHaveLength(1);
    w.state.time += TRADER_NO_NUMBER_MS;
    await Promise.all(
      Array.from({ length: 200 }, () => w.traders.numbers(wallets))
    );
    expect(w.state.chainReads).toHaveLength(2);
    expect(w.state.chainReads[1]).toHaveLength(24);
    expect(w.state.memberReads).toHaveLength(1);
    expect(logged.mock.calls).toEqual([]);
  });

  test("answers for other wallets wait their turn: one read at a time, and only for what is still untold", async () => {
    const w = heldWorld();
    await w.give(ANNA, 9, 9);
    await w.give(CARL, 11, 11);
    const first = w.traders.numbers([ANNA, BEN]);
    const second = w.traders.numbers([BEN, CARL]);
    await reached(() => w.state.chainReads.length === 1);
    // The second waits for the first one's read: the node isn't asked again.
    await pause(20);
    expect(w.state.chainReads).toHaveLength(1);
    w.release();
    // Ben is told now (no token), so the second asks for Carl alone.
    await reached(() => w.state.chainReads.length === 2);
    w.release();
    expect([...(await first)]).toEqual([[ANNA, 9]]);
    expect([...(await second)]).toEqual([[CARL, 11]]);
    expect(w.state.chainReads).toEqual([
      [await stateAddress(ANNA), await stateAddress(BEN)],
      [await stateAddress(CARL)],
    ]);
    expect(w.state.most).toBe(1);
  });

  test("after a read that failed nothing is read for 5 seconds, whoever asks", async () => {
    const w = heldWorld();
    await w.give(ANNA, 9, 9);
    w.state.fails = true;
    // 200 requests wait for the one read that fails.
    const answers = Array.from({ length: 200 }, () =>
      w.traders.numbers([ANNA])
    );
    await reached(() => w.state.chainReads.length === 1);
    w.release();
    expect((await Promise.all(answers)).every((n) => n.size === 0)).toBe(true);
    // And 50 more, for that wallet and for others: none asks the node.
    w.state.hold = false;
    w.state.fails = false;
    const during = await Promise.all(
      Array.from({ length: 50 }, (_, index) =>
        w.traders.numbers([ANNA, walletAt(index)])
      )
    );
    expect(during.every((numbers) => numbers.size === 0)).toBe(true);
    w.state.time += TRADER_UNREADABLE_MS - 1;
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect(w.state.chainReads).toHaveLength(1);
    expect(logged.mock.calls).toEqual([["[market] traders: unreadable"]]);
    // The rest is over.
    w.state.time += 1;
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    expect(w.state.chainReads).toHaveLength(2);
  });

  test("a clock that was set back doesn't keep the reads from starting", async () => {
    const w = heldWorld();
    w.state.hold = false;
    await w.give(ANNA, 9, 9);
    w.state.fails = true;
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    w.state.fails = false;
    w.state.time -= 60_000;
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
  });

  test("a clock that runs backwards doesn't set off read after read: an answer starts one read of its own", async () => {
    // Every look at the clock is a second before the last one, so nothing
    // that was read counts as known a moment later. (A reader that went on
    // reading would never end: the 20th read stops this clock.)
    let time = 1_762_810_830_000;
    let stopped = false;
    const w = heldWorld({
      now: () => (stopped ? time : (time -= 1_000)),
    });
    w.state.hold = false;
    const asked = w.traders.numbers([BEN]);
    const watch = setInterval(() => {
      if (w.state.chainReads.length >= 20) stopped = true;
    }, 1);
    try {
      expect((await asked).size).toBe(0);
    } finally {
      clearInterval(watch);
    }
    expect(w.state.chainReads).toHaveLength(1);
    expect(logged.mock.calls).toEqual([]);
  });

  test("an answer waits no longer than its time, though the read goes on", async () => {
    const w = heldWorld({ readTimeoutMs: 30 });
    await w.give(ANNA, 9, 9);
    const asked = Date.now();
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect(Date.now() - asked).toBeGreaterThanOrEqual(25);
    expect(w.state.open).toBe(1);
    expect(logged.mock.calls).toEqual([]);
    // The read goes on: it ends here, and what it brought is kept. Left
    // held, its minute's give-up timer would fire into whichever test file
    // runs then (Bun runs them all in one process) and log there.
    w.release();
    await reached(() => w.state.open === 0);
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    expect(logged.mock.calls).toEqual([]);
  });

  test("a slow read holds up the answers of its first seconds only, and what it brings late is kept", async () => {
    const w = heldWorld({ readTimeoutMs: 2_000 });
    await w.give(ANNA, 9, 9);
    // The first answer waits for its read, for up to 2 seconds.
    const first = w.traders.numbers([ANNA]);
    await reached(() => w.state.chainReads.length === 1);
    // By the reader's clock the read is 2 seconds old now: the answers
    // that come now don't wait for it, and start no read beside it.
    w.state.time += 2_000;
    const asked = Date.now();
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect((await w.traders.numbers([BEN, CARL])).size).toBe(0);
    expect(Date.now() - asked).toBeLessThan(1_000);
    expect(w.state.chainReads).toHaveLength(1);
    // The node answers at last. The first answer is still waiting, and
    // gets the number; it is kept for whoever asks next.
    w.release();
    expect([...(await first)]).toEqual([[ANNA, 9]]);
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    expect(w.state.chainReads).toHaveLength(1);
    expect(logged.mock.calls).toEqual([]);
  });

  test("a read that doesn't end is given up after its time, and the next starts once the rest is over", async () => {
    // The answer waits 10 ms; the read is given up long after that, so a
    // slow machine doesn't see the two the other way round.
    const w = heldWorld({ readTimeoutMs: 10, giveUpMs: 400 });
    await w.give(ANNA, 9, 9);
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect(logged.mock.calls).toEqual([]);
    // Given up: one line, and the rest begins.
    await reached(() => logged.mock.calls.length === 1);
    expect(logged.mock.calls).toEqual([["[market] traders: unreadable"]]);
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect(w.state.chainReads).toHaveLength(1);
    // After the rest the next read starts, though the first never ended.
    w.state.time += TRADER_UNREADABLE_MS;
    w.state.hold = false;
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    expect(w.state.chainReads).toHaveLength(2);
    expect(w.state.open).toBe(1);
  });

  test("a number isn't taken back by a read that was given up and ends late", async () => {
    const w = heldWorld({ readTimeoutMs: 10, giveUpMs: 40 });
    // The first read asks while Anna owns no token; its answer is held back.
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    await reached(() => logged.mock.calls.length === 1);
    // Anna's token is opened, and the next read tells its number.
    await w.give(ANNA, 9, 9);
    w.state.time += TRADER_UNREADABLE_MS;
    w.state.hold = false;
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    // Now the first read's answer arrives: no token, as it was when asked.
    w.release();
    await reached(() => w.state.open === 0);
    await pause(10);
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
    expect(w.state.chainReads).toHaveLength(2);
  });
});
