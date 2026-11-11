/**
 * pool-trades.ts against what anyone can do to a pool's list, and against a
 * node that is behind (found in the review of step 9, part 3): transactions
 * that name a pool and trade nothing mustn't leave a token's first page
 * empty, and a node that lags by more than a list holds mustn't take back
 * what was read.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  getAddressDecoder,
  getAddressEncoder,
  getBase58Decoder,
  type Address,
  type Signature,
} from "@solana/kit";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  createPoolTrades,
  TRADES_GIVE_UP_MS,
  TRADES_MAX_FETCHED,
  TRADES_PAGE,
  TRADES_REFRESH_MS,
  TRADES_SETTLE_MS,
  type PoolTradesHistory,
  type TradesPage,
} from "./pool-trades";
import type {
  WatchInstruction,
  WatchSignature,
  WatchTransaction,
} from "./token-events-types";

let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
  expect(errors).toEqual([]);
});

function addressOf(kind: number, index: number): Address {
  const bytes = new Uint8Array(32).fill(kind);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
}
function signatureOf(n: number): Signature {
  const bytes = new Uint8Array(64).fill(7);
  new DataView(bytes.buffer).setUint32(0, n + 1);
  return getBase58Decoder().decode(bytes) as Signature;
}

const POOL = addressOf(10, 1);
const TOKEN = { mint: addressOf(9, 1), pool: POOL };
const TRADER = addressOf(6, 1);
const OTHER_PROGRAM = addressOf(5, 1);
/** Anchor's tag for an event sent as an instruction, and DAMM v2's `EvtSwap2`; `swap2`. */
const EVENT = [
  228, 69, 165, 46, 81, 203, 154, 29, 189, 66, 51, 168, 38, 80, 117, 153,
];
const SWAP2 = [65, 75, 63, 76, 235, 91, 91, 136];

/** A buy of `lamports` on the pool as DAMM v2 runs it: the swap, then its event. */
function buyRan(lamports: bigint): WatchInstruction[] {
  const accounts = Array.from({ length: 14 }, (_, at) => addressOf(7, at));
  accounts[1] = POOL;
  accounts[8] = TRADER;
  const event = new Uint8Array(196);
  event.set(EVENT, 0);
  event.set(getAddressEncoder().encode(POOL), 16);
  event[48] = 1;
  const view = new DataView(event.buffer);
  view.setBigUint64(68, lamports, true);
  view.setBigUint64(92, lamports * 3n, true);
  return [
    {
      programAddress: DAMM_V2_PROGRAM_ADDRESS,
      accounts,
      data: Uint8Array.from([...SWAP2, ...new Array(17).fill(0)]),
    },
    {
      programAddress: DAMM_V2_PROGRAM_ADDRESS,
      accounts: [addressOf(7, 2)],
      data: event,
    },
  ];
}

const START = 1_794_400_000;
const NOW = 1_794_500_000_000;
/** The pool's `n`th transaction: one slot and one second after the one before. */
const nth = (
  n: number,
  instructions: WatchInstruction[] | null,
  failed = false
): WatchTransaction => ({
  signature: signatureOf(n),
  slot: BigInt(1_000 + n),
  blockTime: BigInt(START + n),
  failed,
  accountKeys: [],
  preTokenBalances: [],
  postTokenBalances: [],
  logMessages: [],
  instructions,
});
/** A trade of `n` lamports, so a page's trades can be told by their amounts. */
const tradeAt = (n: number) => nth(n, buyRan(BigInt(n)));
/** A transaction that names the pool and trades nothing: 5,000 lamports to whoever sends it. */
const junkAt = (n: number) =>
  nth(n, [
    { programAddress: OTHER_PROGRAM, accounts: [POOL], data: Uint8Array.of(1) },
  ]);

/** A pool's list on a node a test can put behind, and the reader over it, on a clock the test moves. */
function world() {
  type Listed = { entry: WatchSignature; transaction: WatchTransaction };
  const list: Listed[] = [];
  const bySignature = new Map<Signature, Listed>();
  /** How many of the newest transactions the node hasn't got yet. */
  const state = { lag: 0 };
  const calls = { lists: 0, fetched: 0 };
  const history: PoolTradesHistory = {
    async signatures(_pool, before, limit) {
      calls.lists += 1;
      const newestFirst = [...list].reverse().slice(state.lag);
      let from = 0;
      if (before !== null) {
        from =
          newestFirst.findIndex(({ entry }) => entry.signature === before) + 1;
        if (from === 0) return [];
      }
      return newestFirst.slice(from, from + limit).map(({ entry }) => entry);
    },
    async transaction(signature) {
      calls.fetched += 1;
      return bySignature.get(signature)?.transaction ?? null;
    },
  };
  const clock = { time: NOW };
  const trades = createPoolTrades({ history, now: () => clock.time });
  const add = (transaction: WatchTransaction) => {
    const listed = {
      entry: {
        signature: transaction.signature,
        slot: transaction.slot,
        blockTime: transaction.blockTime,
        failed: transaction.failed,
      },
      transaction,
    };
    list.push(listed);
    bySignature.set(transaction.signature, listed);
  };
  const newest = (moved: bigint) => trades.newest({ ...TOKEN, moved });
  return { add, newest, trades, clock, state, calls };
}

const lamportsOf = (page: TradesPage | null) =>
  page?.trades.map((trade) => Number(trade.lamports)) ?? null;

describe("transactions that name a pool and trade nothing", () => {
  test("300 of them above a token's trades: the first page is read on until it is full again, and only then left alone", async () => {
    const w = world();
    for (let n = 1; n <= 30; n++) w.add(tradeAt(n));
    expect(lamportsOf(await w.newest(1n))).toHaveLength(TRADES_PAGE);

    // While the token is still being read: 300 transactions that name the
    // pool and do nothing (1,500,000 lamports to whoever sends them).
    for (let n = 31; n <= 330; n++) w.add(junkAt(n));
    const shown: number[] = [];
    const fetchedPerRead: number[] = [];
    for (let reads = 0; reads < 14; reads++) {
      w.clock.time += TRADES_REFRESH_MS;
      const before = w.calls.fetched;
      shown.push((await w.newest(1n))!.trades.length);
      fetchedPerRead.push(w.calls.fetched - before);
    }
    // No read asks for more than its 40 transactions, and with each the
    // list reaches further down, until the trades below the flood are
    // back: the page isn't left empty.
    expect(Math.max(...fetchedPerRead)).toBeLessThanOrEqual(TRADES_MAX_FETCHED);
    expect(shown.at(-1)).toBe(TRADES_PAGE);
    const full = shown.indexOf(TRADES_PAGE);
    expect(full).toBeGreaterThan(0);
    expect(full).toBeLessThanOrEqual(9);
    expect(lamportsOf(await w.newest(1n))![0]).toBe(30);

    // Then it is left alone: nothing is read until the mark moves again.
    w.clock.time += TRADES_GIVE_UP_MS + TRADES_SETTLE_MS;
    await w.newest(1n);
    const lists = w.calls.lists;
    for (let reads = 0; reads < 10; reads++) {
      w.clock.time += TRADES_REFRESH_MS;
      await w.newest(1n);
    }
    expect(w.calls.lists - lists).toBe(0);
  });

  test("a token whose list has ended with fewer trades than a page is left alone as before", async () => {
    const w = world();
    for (let n = 1; n <= 5; n++) w.add(tradeAt(n));
    expect(lamportsOf(await w.newest(1n))).toEqual([5, 4, 3, 2, 1]);
    // Long enough for the reader to count the token as read up to its mark.
    w.clock.time += TRADES_GIVE_UP_MS + TRADES_REFRESH_MS;
    await w.newest(1n);
    const lists = w.calls.lists;
    for (let reads = 0; reads < 10; reads++) {
      w.clock.time += TRADES_REFRESH_MS;
      expect(lamportsOf(await w.newest(1n))).toEqual([5, 4, 3, 2, 1]);
    }
    expect(w.calls.lists - lists).toBe(0);
  });
});

describe("a node that is behind by more than a list holds", () => {
  test("nothing that was read is taken back, and the list goes on when the node is well again", async () => {
    const w = world();
    // 200 trades: the first read keeps the newest 25, with more below.
    for (let n = 1; n <= 200; n++) w.add(tradeAt(n));
    expect(lamportsOf(await w.newest(1n))![0]).toBe(200);

    // Another node answers, 30 transactions behind: none of its entries is
    // among the 25 kept, so only their slots say that it is behind.
    w.state.lag = 30;
    w.clock.time += TRADES_SETTLE_MS + TRADES_REFRESH_MS;
    const behind = await w.newest(1n);
    expect(lamportsOf(behind)![0]).toBe(200);
    expect(lamportsOf(behind)).toHaveLength(TRADES_PAGE);

    // The node is well again, and a new trade lands: it comes in on top.
    w.state.lag = 0;
    w.add(tradeAt(201));
    w.clock.time += TRADES_REFRESH_MS;
    const well = await w.newest(2n);
    expect(lamportsOf(well)!.slice(0, 3)).toEqual([201, 200, 199]);
  });

  test("a node that is behind by a few entries is told as before", async () => {
    const w = world();
    for (let n = 1; n <= 40; n++) w.add(tradeAt(n));
    expect(lamportsOf(await w.newest(1n))![0]).toBe(40);
    w.state.lag = 3;
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))![0]).toBe(40);
  });
});
