import "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  address,
  frame,
  landed,
  ranClaim,
  ranCollect,
  ranOther,
  ranPull,
  ranReseed,
  type Ran,
} from "./test-bench-actions";
import {
  countUnreadTransactions,
  eventGaps,
  syncTokenEvents,
  unstoredPulls,
  type LaunchCounts,
  type TokenEventsDependencies,
  type TokenEventsRpc,
} from "./token-events";
import { createMemoryTokenEventStore, isFlagged } from "./token-events-store";
import type {
  StoredTokenEvent,
  TokenEventStore,
  WatchInstruction,
  WatchSignature,
  WatchTransaction,
} from "./token-events-types";

const MINT = address(1);
const OTHER_MINT = address(2);
const RECORD = address(4);
const OTHER_RECORD = address(6);
const OTHER_PROGRAM = address(5);
const TOKEN = { mint: MINT, launchRecord: RECORD };
const OTHER_TOKEN = { mint: OTHER_MINT, launchRecord: OTHER_RECORD };

const pull = (
  pulls: number,
  options: { paid?: bigint; restartPending?: boolean; mint?: Address } = {}
) => ranPull({ mint: options.mint ?? MINT, pulls, ...options });
const reseed = () => ranReseed({ mint: MINT });
const claim = () => ranClaim({ mint: MINT });
const collect = (mint: Address = MINT) => ranCollect({ mint });
/** A launch or a payout: Bench's instruction, and none of the four. */
const other = () => ranOther({ mint: MINT });

type Landed = {
  name: string;
  slot: bigint;
  /** What ran in it, in order. */
  ran?: Ran[];
  /** Its logs, where they aren't simply what ran. */
  logs?: readonly string[] | null;
  /** Its instructions, where the node gives others, or none. */
  instructions?: readonly WatchInstruction[] | null;
  failed?: boolean;
  /** The node lists it but doesn't serve it yet. */
  unserved?: boolean;
  blockTime?: bigint | null;
};

/** A chain's history of one address, oldest first, behind the reader's RPC. */
function chain(history: Landed[]) {
  const calls = { signatures: 0, transaction: [] as string[] };
  const timeOf = (entry: Landed) =>
    entry.blockTime === undefined
      ? 1_700_000_000n + entry.slot
      : entry.blockTime;
  const rpc: TokenEventsRpc = {
    async signatures(_address, before, limit) {
      calls.signatures += 1;
      const newestFirst = [...history].reverse();
      const from = before
        ? newestFirst.findIndex((entry) => entry.name === before) + 1
        : 0;
      return newestFirst.slice(from, from + limit).map((entry) => ({
        signature: entry.name as Signature,
        slot: entry.slot,
        blockTime: timeOf(entry),
        failed: entry.failed ?? false,
      }));
    },
    async transaction(signature): Promise<WatchTransaction | null> {
      calls.transaction.push(signature);
      const entry = history.find((landed) => landed.name === signature);
      if (!entry || entry.unserved) return null;
      const whole = landed(entry.ran ?? []);
      return {
        signature,
        slot: entry.slot,
        blockTime: timeOf(entry),
        failed: entry.failed ?? false,
        accountKeys: [],
        preTokenBalances: [],
        postTokenBalances: [],
        logMessages: entry.logs === undefined ? whole.logMessages : entry.logs,
        instructions:
          entry.instructions === undefined
            ? whole.instructions
            : entry.instructions,
      };
    },
  };
  return { rpc, calls, history };
}

let store: TokenEventStore;
beforeEach(() => {
  store = createMemoryTokenEventStore();
});

const counted = (
  pulls: number,
  restartPending = false,
  lastPullAt: bigint | null = pulls > 0 ? 1_700_000_000n : null
): LaunchCounts => ({ pulls, lastPullAt, restartPending });

function dependencies(
  rpc: TokenEventsRpc,
  counts: LaunchCounts | null = counted(0),
  more: Partial<TokenEventsDependencies> = {}
): TokenEventsDependencies {
  return { rpc, store, launchCounts: async () => counts, ...more };
}

const kinds = async (mint: Address = MINT): Promise<string[][]> =>
  (await store.events(mint)).map((event) => [event.signature, event.kind]);

describe("reading a token's transactions", () => {
  test("stores each event with its amounts, oldest first, and the cursor names the newest", async () => {
    const { rpc } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "payout", slot: 11n, ran: [other()] },
      { name: "pull-1", slot: 20n, ran: [pull(1, { paid: 4_245_343_629n })] },
      { name: "collect", slot: 30n, ran: [collect()] },
      { name: "claim", slot: 31n, ran: [claim()] },
    ]);
    const report = await syncTokenEvents(
      dependencies(rpc, counted(1, false, 1_700_000_020n)),
      TOKEN
    );
    expect(report).toEqual({
      found: 5,
      read: 5,
      stored: 3,
      unreadable: 0,
      more: false,
      waiting: false,
      waitingSince: null,
      incomplete: false,
      pullsUnstored: 0,
      lastPullAt: 1_700_000_020n,
      gaps: [],
    });
    const events = await store.events(MINT);
    expect(events).toEqual([
      {
        mint: MINT,
        signature: "pull-1" as Signature,
        ordinal: 0,
        kind: "pulled",
        slot: 20n,
        blockTime: 1_700_000_020n,
        pullNumber: 1,
        paidLamports: 4_245_343_629n,
        keptLamports: 7n,
        feesLamports: 40n,
        benchFeesLamports: 20n,
        tokensSold: 2_100n,
        reseedLamports: null,
        restartPending: false,
      },
      {
        mint: MINT,
        signature: "collect" as Signature,
        ordinal: 0,
        kind: "fees_collected",
        slot: 30n,
        blockTime: 1_700_000_030n,
        pullNumber: null,
        paidLamports: null,
        keptLamports: 60_005n,
        feesLamports: 120_010n,
        benchFeesLamports: 60_005n,
        tokensSold: null,
        reseedLamports: null,
        restartPending: null,
      },
      {
        mint: MINT,
        signature: "claim" as Signature,
        ordinal: 0,
        kind: "fees_claimed",
        slot: 31n,
        blockTime: 1_700_000_031n,
        pullNumber: null,
        paidLamports: 60_005n,
        keptLamports: null,
        feesLamports: 120_010n,
        benchFeesLamports: 60_005n,
        tokensSold: null,
        reseedLamports: null,
        restartPending: null,
      },
    ] satisfies StoredTokenEvent[]);
    expect(events.some(isFlagged)).toBe(false);
    expect(await store.cursor(MINT)).toEqual({
      mint: MINT,
      signature: "claim" as Signature,
      slot: 31n,
    });
  });

  test("a restart: what its finishing sell sold and brought", async () => {
    const { rpc } = chain([
      { name: "pull-1", slot: 20n, ran: [pull(1, { restartPending: true })] },
      { name: "reseed", slot: 25n, ran: [reseed()] },
    ]);
    await syncTokenEvents(dependencies(rpc), TOKEN);
    expect((await store.events(MINT))[1]).toMatchObject({
      kind: "reseeded",
      tokensSold: 4_321n,
      reseedLamports: 16_472n,
      paidLamports: null,
    });
  });

  test("a second run reads nothing; a later one only what is new", async () => {
    const history: Landed[] = [
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "pull-1", slot: 20n, ran: [pull(1)] },
    ];
    const { rpc, calls } = chain(history);
    await syncTokenEvents(dependencies(rpc), TOKEN);
    calls.transaction.length = 0;

    // A launch stored no event, and still isn't read again.
    const again = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(again).toMatchObject({ found: 0, read: 0, stored: 0 });
    expect(calls.transaction).toEqual([]);

    history.push({ name: "claim", slot: 30n, ran: [claim()] });
    const later = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(later).toMatchObject({ found: 1, read: 1, stored: 1 });
    expect(calls.transaction).toEqual(["claim"]);
    expect(await kinds()).toEqual([
      ["pull-1", "pulled"],
      ["claim", "fees_claimed"],
    ]);
  });

  test("failed transactions are listed and never read", async () => {
    const { rpc, calls } = chain([
      { name: "failed-pull", slot: 15n, ran: [pull(1)], failed: true },
      { name: "pull-1", slot: 20n, ran: [pull(1)] },
      { name: "failed-claim", slot: 25n, ran: [claim()], failed: true },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({ found: 1, read: 1, stored: 1 });
    expect(calls.transaction).toEqual(["pull-1"]);
    expect(await kinds()).toEqual([["pull-1", "pulled"]]);
  });

  test("a transaction the node says failed after listing it as landed stores nothing", async () => {
    const { rpc, history } = chain([
      { name: "pull-1", slot: 20n, ran: [pull(1)] },
    ]);
    // Listed without an error, served with one.
    const listed = rpc.signatures;
    rpc.signatures = async (...args) =>
      (await listed(...args)).map((entry) => ({ ...entry, failed: false }));
    history[0].failed = true;
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({ read: 1, stored: 0, unreadable: 0 });
    expect(await store.events(MINT)).toEqual([]);
  });

  test("the list is read page by page, to an empty page", async () => {
    const { rpc, calls } = chain([
      { name: "a", slot: 1n, ran: [other()] },
      { name: "b", slot: 2n, ran: [pull(1)] },
      { name: "c", slot: 3n, ran: [claim()] },
      { name: "d", slot: 4n, ran: [collect()] },
      { name: "e", slot: 5n, ran: [pull(2)] },
    ]);
    const report = await syncTokenEvents(
      dependencies(rpc, null, { pageSize: 2 }),
      TOKEN
    );
    expect(report).toMatchObject({ found: 5, read: 5, stored: 4 });
    // Two full pages, a short one, and the empty one that ends the list.
    expect(calls.signatures).toBe(4);
    expect(calls.transaction).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("a page shorter than asked for is not the list's end", async () => {
    const { rpc, calls } = chain([
      { name: "collect", slot: 1n, ran: [collect()] },
      { name: "b", slot: 2n, ran: [other()] },
      { name: "c", slot: 3n, ran: [other()] },
      { name: "d", slot: 4n, ran: [other()] },
    ]);
    // A node that gives three entries at a time, whatever is asked for.
    const whole = rpc.signatures;
    rpc.signatures = (record, before) => whole(record, before, 3);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    // The collection behind the first page is read, not passed.
    expect(report).toMatchObject({ found: 4, read: 4, stored: 1 });
    expect(calls.transaction).toEqual(["collect", "b", "c", "d"]);
    expect(await kinds()).toEqual([["collect", "fees_collected"]]);
  });

  test("stops at the cursor's slot even if the node no longer lists the cursor's transaction", async () => {
    const { rpc, calls } = chain([
      { name: "old", slot: 5n, ran: [pull(1)] },
      { name: "same-slot", slot: 20n, ran: [claim()] },
      { name: "new", slot: 30n, ran: [collect()] },
    ]);
    // What was read before, on a node that listed another transaction there.
    await store.record(
      { mint: MINT, signature: "gone" as Signature, slot: 20n },
      []
    );
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    // The cursor's slot is read again (nothing is stored twice); below it, nothing.
    expect(calls.transaction).toEqual(["same-slot", "new"]);
    expect(report).toMatchObject({
      found: 2,
      read: 2,
      stored: 2,
      incomplete: false,
    });
    expect(await store.cursor(MINT)).toMatchObject({
      signature: "new",
      slot: 30n,
    });
  });

  test("what shares the cursor's slot is read whichever way the node orders the slot", async () => {
    const history: Landed[] = [
      { name: "x", slot: 10n, ran: [other()] },
      { name: "b", slot: 20n, ran: [collect()] },
      { name: "a", slot: 20n, ran: [claim()] },
    ];
    const { rpc, calls } = chain(history);
    // A run that is cut inside slot 20: the cursor names "b".
    await syncTokenEvents(
      dependencies(rpc, null, { maxTransactions: 2 }),
      TOKEN
    );
    expect(await store.cursor(MINT)).toMatchObject({ signature: "b" });
    // Now the node lists that slot the other way round: "b" before "a".
    history.splice(1, 2, history[2], history[1]);
    calls.transaction.length = 0;
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(calls.transaction).toEqual(["a"]);
    expect(report).toMatchObject({ found: 1, read: 1, stored: 1 });
    expect(await kinds()).toEqual([
      ["b", "fees_collected"],
      ["a", "fees_claimed"],
    ]);
    // "a" shares the cursor's slot, so it is read again until something
    // newer moves the cursor on. Nothing is stored twice.
    await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(await kinds()).toHaveLength(2);
  });
});

describe("a list that isn't the whole of it", () => {
  test("a list that ends above the cursor: nothing is read, and the cursor stays", async () => {
    const history: Landed[] = [
      { name: "pull-1", slot: 20n, ran: [pull(1)] },
      { name: "collect", slot: 30n, ran: [collect()] },
      { name: "claim", slot: 40n, ran: [claim()] },
    ];
    const { rpc, calls } = chain(history);
    await syncTokenEvents(
      dependencies(rpc, null, { maxTransactions: 1 }),
      TOKEN
    );
    calls.transaction.length = 0;
    // The node has dropped everything up to the collection: what it lists
    // now doesn't reach back to the cursor.
    history.splice(0, 2);
    const report = await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN);
    expect(report).toMatchObject({
      found: 1,
      read: 0,
      stored: 0,
      incomplete: true,
      gaps: [],
    });
    expect(calls.transaction).toEqual([]);
    expect(await store.cursor(MINT)).toMatchObject({ signature: "pull-1" });
  });

  test("a cursor on the token's very first transaction is reached by the list's end", async () => {
    const history: Landed[] = [{ name: "launch", slot: 10n, ran: [other()] }];
    const { rpc } = chain(history);
    await syncTokenEvents(dependencies(rpc), TOKEN);
    history.push({ name: "claim", slot: 20n, ran: [claim()] });
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: 1,
      stored: 1,
      incomplete: false,
    });
  });

  test("a node that repeats a page is stopped, and nothing is read", async () => {
    const { rpc, calls } = chain([
      { name: "a", slot: 1n, ran: [claim()] },
      { name: "b", slot: 2n, ran: [claim()] },
    ]);
    const page: WatchSignature[] = [
      {
        signature: "b" as Signature,
        slot: 2n,
        blockTime: 1n,
        failed: false,
      },
    ];
    rpc.signatures = async () => {
      calls.signatures += 1;
      return page;
    };
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({ read: 0, incomplete: true });
    expect(calls.signatures).toBe(2);
    expect(calls.transaction).toEqual([]);
  });
});

describe("what one run doesn't finish", () => {
  test("a transaction the node doesn't serve yet: the run stops there and the next one goes on", async () => {
    const history: Landed[] = [
      { name: "pull-1", slot: 20n, ran: [pull(1)] },
      { name: "claim", slot: 30n, ran: [claim()], unserved: true },
      { name: "pull-2", slot: 40n, ran: [pull(2)] },
    ];
    const { rpc } = chain(history);
    const first = await syncTokenEvents(
      dependencies(rpc, counted(2, false, 1_700_000_040n)),
      TOKEN
    );
    // Nothing after it is read, so the cursor can't pass it; and no check
    // is made of a token that wasn't read to its end. What the record
    // counts and isn't stored is said all the same, with its time.
    expect(first).toMatchObject({
      found: 3,
      read: 1,
      stored: 1,
      waiting: true,
      waitingSince: 1_700_000_030n,
      pullsUnstored: 1,
      lastPullAt: 1_700_000_040n,
      gaps: [],
    });
    expect(await store.cursor(MINT)).toMatchObject({ signature: "pull-1" });

    history[1].unserved = false;
    const second = await syncTokenEvents(dependencies(rpc, counted(2)), TOKEN);
    expect(second).toMatchObject({
      found: 2,
      read: 2,
      stored: 2,
      waiting: false,
      waitingSince: null,
      pullsUnstored: 0,
      gaps: [],
    });
    expect(await kinds()).toEqual([
      ["pull-1", "pulled"],
      ["claim", "fees_claimed"],
      ["pull-2", "pulled"],
    ]);
  });

  test("a transaction without a block time waits too", async () => {
    const { rpc } = chain([
      { name: "pull-1", slot: 20n, ran: [pull(1)], blockTime: null },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({
      read: 0,
      stored: 0,
      waiting: true,
      waitingSince: null,
    });
    expect(await store.cursor(MINT)).toBeNull();
  });

  test("more than one run reads: the oldest first, and the rest next time", async () => {
    const { rpc, calls } = chain([
      { name: "a", slot: 1n, ran: [pull(1)] },
      { name: "b", slot: 2n, ran: [claim()] },
      { name: "c", slot: 3n, ran: [collect()] },
      { name: "d", slot: 4n, ran: [pull(2)] },
      { name: "e", slot: 5n, ran: [claim()] },
    ]);
    const deps = dependencies(rpc, counted(2), { maxTransactions: 2 });
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 5,
      read: 2,
      more: true,
      // Not read to its end: no check is made. The pull that isn't stored
      // yet is counted.
      pullsUnstored: 1,
      gaps: [],
    });
    expect(calls.transaction).toEqual(["a", "b"]);
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 3,
      read: 2,
      more: true,
      pullsUnstored: 0,
    });
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 1,
      read: 1,
      more: false,
      gaps: [],
    });
    expect(calls.transaction).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("a long list is read from its oldest end, however it is paged", async () => {
    const history: Landed[] = Array.from({ length: 23 }, (_, at) => ({
      name: `t${at}`,
      slot: BigInt(at + 1),
      ran: at === 4 ? [pull(1)] : [],
    }));
    const { rpc, calls } = chain(history);
    const deps = dependencies(rpc, counted(1), {
      maxTransactions: 3,
      pageSize: 2,
    });
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 23,
      read: 3,
      more: true,
    });
    expect(calls.transaction).toEqual(["t0", "t1", "t2"]);
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 20,
      read: 3,
      stored: 1,
    });
    expect(calls.transaction.slice(3)).toEqual(["t3", "t4", "t5"]);
  });

  test("counting what waits reads and stores nothing", async () => {
    const { rpc, calls } = chain([
      { name: "a", slot: 1n, ran: [pull(1)] },
      { name: "failed", slot: 2n, failed: true },
      { name: "b", slot: 3n, ran: [claim()] },
    ]);
    expect(await countUnreadTransactions(dependencies(rpc), TOKEN)).toBe(2);
    expect(calls.transaction).toEqual([]);
    expect(await store.cursor(MINT)).toBeNull();
    await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(await countUnreadTransactions(dependencies(rpc), TOKEN)).toBe(0);
  });
});

describe("what isn't Bench's instruction for this token", () => {
  test("somebody's transaction that only names the launch record stores nothing, whatever its logs, and isn't read twice", async () => {
    const lookAlike = pull(1).logs[2];
    const { rpc, calls } = chain([
      {
        name: "look-alike",
        slot: 20n,
        // A look-alike of a pull's event, printed by the stranger's own program.
        logs: frame(OTHER_PROGRAM, [lookAlike]),
        instructions: [
          {
            programAddress: OTHER_PROGRAM,
            accounts: [RECORD],
            data: new Uint8Array(8),
          },
        ],
      },
      {
        name: "overflown",
        slot: 21n,
        // Logs filled until they were cut off.
        logs: [`Program ${OTHER_PROGRAM} invoke [1]`, "Log truncated"],
        instructions: [
          {
            programAddress: OTHER_PROGRAM,
            accounts: [RECORD],
            data: new Uint8Array(8),
          },
        ],
      },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({
      found: 2,
      read: 2,
      stored: 0,
      unreadable: 0,
    });
    expect(await store.events(MINT)).toEqual([]);
    expect(await store.flagged()).toEqual([]);
    await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(calls.transaction).toEqual(["look-alike", "overflown"]);
  });

  test("one transaction with instructions for two tokens: each token gets its own, whichever is read first", async () => {
    for (const order of [
      [TOKEN, OTHER_TOKEN],
      [OTHER_TOKEN, TOKEN],
    ]) {
      store = createMemoryTokenEventStore();
      const { rpc } = chain([
        {
          name: "two-tokens",
          slot: 20n,
          ran: [collect(OTHER_MINT), collect(MINT)],
        },
      ]);
      for (const token of order)
        expect(await syncTokenEvents(dependencies(rpc), token)).toMatchObject({
          read: 1,
          stored: 1,
          unreadable: 0,
        });
      for (const mint of [MINT, OTHER_MINT])
        expect(
          (await store.events(mint)).map((event) => [
            event.mint,
            event.signature,
            event.ordinal,
            event.kind,
            event.feesLamports,
          ])
        ).toEqual([
          [mint, "two-tokens" as Signature, 0, "fees_collected", 120_010n],
        ]);
    }
  });

  test("a collection for another token before a pull doesn't hide the pull", async () => {
    const { rpc } = chain([
      {
        name: "collect-then-pull",
        slot: 20n,
        ran: [collect(OTHER_MINT), pull(1)],
      },
    ]);
    // The other token is read first.
    await syncTokenEvents(dependencies(rpc), OTHER_TOKEN);
    const report = await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN);
    expect(report).toMatchObject({ stored: 1, pullsUnstored: 0, gaps: [] });
    expect(await kinds()).toEqual([["collect-then-pull", "pulled"]]);
    expect(await kinds(OTHER_MINT)).toEqual([
      ["collect-then-pull", "fees_collected"],
    ]);
    expect((await store.uncheckedPulls()).map((event) => event.mint)).toEqual([
      MINT,
    ]);
  });

  test("two instructions of this token in one transaction keep their order", async () => {
    const { rpc } = chain([
      { name: "both", slot: 20n, ran: [collect(), claim()] },
    ]);
    await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(
      (await store.events(MINT)).map((event) => [event.kind, event.ordinal])
    ).toEqual([
      ["fees_collected", 0],
      ["fees_claimed", 1],
    ]);
  });

  test("logs that were cut off: what ran is stored, a collection with what its transfers moved and a pull without amounts, which waits for a person", async () => {
    const ran = [collect(), pull(1)];
    const { rpc } = chain([
      {
        name: "cut",
        slot: 20n,
        ran,
        // Cut off inside the pull, before its event.
        logs: [
          ...landed(ran).logMessages.slice(0, ran[0].logs.length + 2),
          "Log truncated",
        ],
      },
    ]);
    const report = await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN);
    expect(report).toMatchObject({
      read: 1,
      stored: 2,
      unreadable: 0,
      // The pull the launch record counts is in the database.
      pullsUnstored: 0,
      gaps: [],
    });
    const events = await store.events(MINT);
    expect(
      events.map((event) => [
        event.kind,
        event.ordinal,
        event.pullNumber,
        event.paidLamports,
        event.feesLamports,
      ])
    ).toEqual([
      // A collection's amounts are in the transfers it made, which no log
      // can cut off (program-actions.ts).
      ["fees_collected", 0, null, null, 120_010n],
      ["pulled", 1, null, null, null],
    ]);
    expect(events[0]).toMatchObject({
      benchFeesLamports: 60_005n,
      keptLamports: 60_005n,
    });
    expect(await store.flagged()).toEqual([events[1]]);
    // It is a pull all the same: the watch checks it.
    expect(
      (await store.uncheckedPulls()).map((event) => event.signature)
    ).toEqual(["cut" as Signature]);
  });

  test("logs that say something else than the instructions: a row says so, and no amount is taken from them", async () => {
    const { rpc } = chain([
      {
        name: "odd",
        slot: 20n,
        ran: [collect()],
        // The collection's event twice.
        logs: [...collect().logs, ...collect().logs],
      },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({ read: 1, stored: 1, unreadable: 1 });
    expect(
      (await store.events(MINT)).map((event) => [
        event.kind,
        event.ordinal,
        event.feesLamports,
      ])
    ).toEqual([
      // What the collection's own transfers moved, not what the logs say.
      ["fees_collected", 0, 120_010n],
      ["unreadable", 1, null],
    ]);
    // The transaction still waits for a person.
    expect((await store.flagged()).map((event) => event.kind)).toEqual([
      "unreadable",
    ]);
  });

  test("a node that gives no instructions: only whole logs without the token's events say that nothing ran", async () => {
    const { rpc } = chain([
      { name: "payout", slot: 10n, ran: [other()], instructions: null },
      { name: "claim", slot: 20n, ran: [claim()], instructions: null },
      { name: "no-logs", slot: 30n, logs: null, instructions: null },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({ read: 3, stored: 0, unreadable: 2 });
    expect(await kinds()).toEqual([
      ["claim", "unreadable"],
      ["no-logs", "unreadable"],
    ]);
  });

  test("a build of the program at another address is read as that", async () => {
    const { rpc } = chain([
      {
        name: "pull-1",
        slot: 20n,
        ran: [ranPull({ mint: MINT, pulls: 1, programAddress: OTHER_PROGRAM })],
      },
    ]);
    await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(await store.events(MINT)).toEqual([]);

    store = createMemoryTokenEventStore();
    await syncTokenEvents(
      dependencies(rpc, null, { programAddress: OTHER_PROGRAM }),
      TOKEN
    );
    expect(await kinds()).toEqual([["pull-1", "pulled"]]);
    expect(BENCH_PROGRAM_ADDRESS).not.toBe(OTHER_PROGRAM);
  });
});

describe("the checks against the launch record", () => {
  const event = (
    kind: StoredTokenEvent["kind"],
    more: Partial<StoredTokenEvent> = {}
  ) =>
    ({
      kind,
      pullNumber: null,
      restartPending: null,
      ...more,
    }) as StoredTokenEvent;
  const stored = (number: number, restartPending = false) =>
    event("pulled", { pullNumber: number, restartPending });
  /** A pull stored without its event. */
  const bare = () => event("pulled");

  test("pulls numbered 1 to the record's count, and nothing owed: no gap", () => {
    expect(eventGaps([], counted(0))).toEqual([]);
    expect(
      eventGaps(
        [stored(1), event("fees_claimed"), stored(2), stored(3)],
        counted(3)
      )
    ).toEqual([]);
  });

  test("a pull the record counts that isn't stored", () => {
    expect(eventGaps([], counted(1))).toEqual(["pull_missing"]);
    expect(eventGaps([stored(1), stored(3)], counted(3))).toEqual([
      "pull_missing",
    ]);
    // An unreadable row is not the pull.
    expect(eventGaps([event("unreadable")], counted(1))).toEqual([
      "pull_missing",
    ]);
    expect(unstoredPulls([stored(2)], counted(4))).toBe(3);
  });

  test("a pull stored without its event stands for one the record counts", () => {
    expect(unstoredPulls([stored(1), bare()], counted(2))).toBe(0);
    expect(eventGaps([stored(1), bare()], counted(2))).toEqual([]);
    // One such pull doesn't stand for two.
    expect(unstoredPulls([bare()], counted(2))).toBe(1);
    expect(eventGaps([bare()], counted(2))).toEqual(["pull_missing"]);
    // More of them than the record counts: the record is the older.
    expect(unstoredPulls([bare(), bare()], counted(1))).toBe(0);
  });

  test("a pull finalized after the record was read is no gap", () => {
    expect(eventGaps([stored(1), stored(2, true)], counted(1))).toEqual([]);
  });

  test("a restart owed, finished, and owed again", () => {
    expect(eventGaps([stored(1, true)], counted(1, true))).toEqual([]);
    expect(
      eventGaps([stored(1, true), event("reseeded")], counted(1, false))
    ).toEqual([]);
    expect(
      eventGaps(
        [stored(1, true), event("reseeded"), stored(2, true)],
        counted(2, true)
      )
    ).toEqual([]);
  });

  test("the record and the stored events disagree about a restart", () => {
    // The record says one is owed; no stored pull left one.
    expect(eventGaps([stored(1)], counted(1, true))).toEqual([
      "restart_mismatch",
    ]);
    // A restart was finished that isn't stored.
    expect(eventGaps([stored(1, true)], counted(1, false))).toEqual([
      "restart_mismatch",
    ]);
  });

  test("restarts aren't compared where a pull was stored without its event", () => {
    // Whether that pull left its restart to `reseed` isn't known.
    expect(eventGaps([stored(1), bare()], counted(2, true))).toEqual([]);
    expect(eventGaps([bare()], counted(1, false))).toEqual([]);
  });

  test("a run reports them once the token is read to its end", async () => {
    const { rpc } = chain([
      { name: "pull-1", slot: 20n, ran: [pull(1, { restartPending: true })] },
    ]);
    expect(
      await syncTokenEvents(dependencies(rpc, counted(2, true)), TOKEN)
    ).toMatchObject({ pullsUnstored: 1, gaps: ["pull_missing"] });
    expect(
      await syncTokenEvents(dependencies(rpc, counted(1, false)), TOKEN)
    ).toMatchObject({ pullsUnstored: 0, gaps: ["restart_mismatch"] });
    expect(
      await syncTokenEvents(dependencies(rpc, counted(1, true)), TOKEN)
    ).toMatchObject({ gaps: [] });
  });

  test("a gap counts only if the record read again afterwards shows it too", async () => {
    const { rpc } = chain([
      { name: "pull-1", slot: 20n, ran: [pull(1, { restartPending: true })] },
      { name: "reseed", slot: 25n, ran: [reseed()] },
    ]);
    // The record was read while the restart was still owed; the restart
    // was final by the time the transactions were listed.
    const records = [counted(1, true), counted(1, false)];
    let asked = 0;
    const moving = dependencies(rpc, null, {
      launchCounts: async () => records[Math.min(asked++, 1)],
    });
    expect(await syncTokenEvents(moving, TOKEN)).toMatchObject({
      stored: 2,
      gaps: [],
    });
    expect(asked).toBe(2);

    // A record that says the same both times: the gap stands.
    asked = 0;
    const standing = dependencies(rpc, null, {
      launchCounts: async () => {
        asked += 1;
        return counted(1, true);
      },
    });
    expect(await syncTokenEvents(standing, TOKEN)).toMatchObject({
      gaps: ["restart_mismatch"],
    });
    expect(asked).toBe(2);

    // And a record that can't be read again leaves it standing too.
    asked = 0;
    const lost = dependencies(rpc, null, {
      launchCounts: async () => (asked++ === 0 ? counted(1, true) : null),
    });
    expect(await syncTokenEvents(lost, TOKEN)).toMatchObject({
      gaps: ["restart_mismatch"],
    });
  });

  test("the record is read once where nothing is amiss", async () => {
    const { rpc } = chain([{ name: "pull-1", slot: 20n, ran: [pull(1)] }]);
    let asked = 0;
    await syncTokenEvents(
      dependencies(rpc, null, {
        launchCounts: async () => {
          asked += 1;
          return counted(1);
        },
      }),
      TOKEN
    );
    expect(asked).toBe(1);
  });

  test("without a launch record to compare with, nothing is reported", async () => {
    const { rpc } = chain([{ name: "claim", slot: 20n, ran: [claim()] }]);
    expect(await syncTokenEvents(dependencies(rpc, null), TOKEN)).toMatchObject(
      { stored: 1, pullsUnstored: 0, lastPullAt: null, gaps: [] }
    );
  });
});
