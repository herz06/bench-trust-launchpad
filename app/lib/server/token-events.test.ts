import "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import { createNoopSigner, type Address, type Signature } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getLaunchInstruction,
} from "../../generated/bench";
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
  createdLaunchRecord,
  eventGaps,
  LAUNCH_CLOCK_SLACK_SECONDS,
  LAUNCH_RECORD_AT,
  pullsNotStored,
  SLOT_READ_AS_BLOCK_ABOVE,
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

/** Bench's `launch` as the generated client builds it, creating `record`. */
function launchInstruction(
  record: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): WatchInstruction {
  const built = getLaunchInstruction(
    {
      payer: createNoopSigner(address(220)),
      global: address(221),
      tokenState: address(222),
      launchRecord: record,
      mint: MINT,
      tokenVault: address(223),
      saleVault: address(224),
      payoutVault: address(225),
      launchPayer: address(226),
      launchWsol: address(227),
      poolCreator: address(228),
      positionNftMint: address(229),
      positionNftAccount: address(230),
      dammConfig: address(231),
      pool: address(232),
      position: address(233),
      dammTokenAVault: address(234),
      dammTokenBVault: address(235),
      dammEventAuthority: address(236),
      rentBudget: 0n,
    },
    { programAddress }
  );
  return {
    programAddress,
    accounts: built.accounts.map((account) => account.address),
    data: new Uint8Array(built.data),
  };
}
/** The launch as it ran: the instruction, in Bench's own frame. */
const launchOf = (record: Address = RECORD): Ran => ({
  instruction: launchInstruction(record),
  logs: frame(BENCH_PROGRAM_ADDRESS, ["Program log: Instruction: Launch"]),
});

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
  /** The node lists it but doesn't serve it yet, nor its block. */
  unserved?: boolean;
  blockTime?: bigint | null;
  /** It is in its block and names the record, and the node's list leaves it out. */
  unlisted?: boolean;
  /** It is in its block and doesn't name the record: no list has it. */
  elsewhere?: boolean;
  /** The node's list has it, and its block doesn't. */
  notInBlock?: boolean;
};

const timeOf = (entry: Pick<Landed, "slot" | "blockTime">) =>
  entry.blockTime === undefined ? 1_700_000_000n + entry.slot : entry.blockTime;

/**
 * A chain's history of one address, oldest first and in each block's own
 * order, behind the reader's RPC.
 */
function chain(history: Landed[], record: Address = RECORD) {
  const calls = {
    signatures: 0,
    transaction: [] as string[],
    blocks: [] as bigint[],
  };
  const served = (entry: Landed): WatchTransaction => {
    const whole = landed(entry.ran ?? []);
    return {
      signature: entry.name as Signature,
      slot: entry.slot,
      blockTime: timeOf(entry),
      failed: entry.failed ?? false,
      accountKeys: entry.elsewhere ? [OTHER_RECORD] : [record],
      preTokenBalances: [],
      postTokenBalances: [],
      logMessages: entry.logs === undefined ? whole.logMessages : entry.logs,
      instructions:
        entry.instructions === undefined
          ? whole.instructions
          : entry.instructions,
    };
  };
  const rpc: TokenEventsRpc = {
    async signatures(_address, before, limit) {
      calls.signatures += 1;
      const newestFirst = history
        .filter((entry) => !entry.unlisted && !entry.elsewhere)
        .reverse();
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
      return !entry || entry.unserved ? null : served(entry);
    },
    async blockTransactions(slot) {
      calls.blocks.push(slot);
      const inBlock = history.filter((entry) => entry.slot === slot);
      if (inBlock.length === 0 || inBlock.some((entry) => entry.unserved))
        return null;
      return inBlock.filter((entry) => !entry.notInBlock).map(served);
    },
  };
  return { rpc, calls, history };
}

let store: TokenEventStore;
beforeEach(() => {
  store = createMemoryTokenEventStore();
});

/**
 * A launch time later than every test's transactions: a list that ends is
 * taken to have reached the launch. The tests of that rule give their own.
 */
const LAUNCHED_LATE = 1_800_000_000n;

const counted = (
  pulls: number,
  restartPending = false,
  lastPullAt: bigint | null = pulls > 0 ? 1_700_000_000n : null,
  launchedAt: bigint = LAUNCHED_LATE
): LaunchCounts => ({ pulls, lastPullAt, restartPending, launchedAt });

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
  test("stores each event with its amounts, oldest first, and the cursor names the newest slot", async () => {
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
      behindSince: null,
      unlisted: false,
      waiting: false,
      waitingSince: null,
      incomplete: false,
      pullsUnstored: 0,
      pullsUnstoredSince: null,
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
      dependencies(rpc, counted(0), { pageSize: 2 }),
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

  test("nothing at or below the cursor's slot is read again, whatever the node lists there", async () => {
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
    // A cursor's slot was read whole: only what lies after it is new.
    expect(calls.transaction).toEqual(["new"]);
    expect(report).toMatchObject({
      found: 1,
      read: 1,
      stored: 1,
      incomplete: false,
    });
    expect(await store.cursor(MINT)).toMatchObject({
      signature: "new",
      slot: 30n,
    });
  });

  test("a slot is never left half read: the cursor moves a whole slot at a time", async () => {
    const history: Landed[] = [
      { name: "x", slot: 10n, ran: [other()] },
      { name: "b", slot: 20n, ran: [collect()] },
      { name: "a", slot: 20n, ran: [claim()] },
    ];
    const { rpc, calls } = chain(history);
    // Two requests: one for "x", and slot 20 holds two transactions. So
    // the slot is read as its block, which is one.
    const report = await syncTokenEvents(
      dependencies(rpc, counted(0), { maxTransactions: 2 }),
      TOKEN
    );
    expect(calls.transaction).toEqual(["x"]);
    expect(calls.blocks).toEqual([20n]);
    expect(report).toMatchObject({ found: 3, read: 3, stored: 2, more: false });
    expect(await store.cursor(MINT)).toMatchObject({ slot: 20n });
    expect(await kinds()).toEqual([
      ["b", "fees_collected"],
      ["a", "fees_claimed"],
    ]);
    // Now the node lists that slot the other way round. Nothing of it is
    // read again, and nothing is stored twice.
    history.splice(1, 2, history[2], history[1]);
    calls.transaction.length = 0;
    calls.blocks.length = 0;
    const again = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(again).toMatchObject({ found: 0, read: 0, stored: 0 });
    expect(calls.transaction).toEqual([]);
    expect(calls.blocks).toEqual([]);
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
    // The token launched with its first transaction, in slot 20.
    const launched = counted(1, false, 1_700_000_020n, 1_700_000_020n);
    await syncTokenEvents(
      dependencies(rpc, launched, { maxTransactions: 1 }),
      TOKEN
    );
    calls.transaction.length = 0;
    // The node has dropped everything up to the collection: what it lists
    // now reaches back neither to the cursor nor to the launch.
    history.splice(0, 2);
    const report = await syncTokenEvents(dependencies(rpc, launched), TOKEN);
    expect(report).toMatchObject({
      found: 1,
      read: 0,
      stored: 0,
      incomplete: true,
      gaps: [],
    });
    // Its oldest transaction was looked at, and isn't the launch.
    expect(calls.transaction).toEqual(["claim"]);
    expect(await store.cursor(MINT)).toMatchObject({ signature: "pull-1" });
  });

  test("a first reading whose list doesn't go back to the launch reads nothing", async () => {
    const history: Landed[] = [
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "collect", slot: 20n, ran: [collect()] },
      { name: "claim", slot: 30n, ran: [claim()] },
    ];
    const { rpc, calls } = chain(history);
    const launched = counted(0, false, null, 1_700_000_010n);
    // A node that keeps less history: its list ends after the claim.
    const whole = rpc.signatures;
    rpc.signatures = async (...args) =>
      (await whole(...args)).filter((entry) => entry.slot > 20n);
    const short = await syncTokenEvents(dependencies(rpc, launched), TOKEN);
    expect(short).toMatchObject({ found: 1, read: 0, incomplete: true });
    // Its oldest transaction is 20 seconds younger than the launch, and
    // looked at, it isn't the launch.
    expect(calls.transaction).toEqual(["claim"]);
    // No cursor was set above what the list left out.
    expect(await store.cursor(MINT)).toBeNull();
    expect(await store.events(MINT)).toEqual([]);

    // The node's whole list ends with the launch: everything is read.
    rpc.signatures = whole;
    const full = await syncTokenEvents(dependencies(rpc, launched), TOKEN);
    expect(full).toMatchObject({ found: 3, read: 3, stored: 2 });
    expect(full.incomplete).toBe(false);
  });

  test("a first reading without a launch record to hold the list against reads nothing", async () => {
    const { rpc, calls } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "claim", slot: 20n, ran: [claim()] },
    ]);
    const report = await syncTokenEvents(dependencies(rpc, null), TOKEN);
    expect(report).toMatchObject({ read: 0, incomplete: true });
    // Only its oldest transaction was looked at: a payout, not the launch.
    expect(calls.transaction).toEqual(["launch"]);
    expect(await store.cursor(MINT)).toBeNull();
  });

  test("the node's time for the launch's block may be a second or two ahead of the program's clock", async () => {
    for (const [ahead, whole] of [
      [0n, true],
      [1n, true],
      [LAUNCH_CLOCK_SLACK_SECONDS, true],
      [LAUNCH_CLOCK_SLACK_SECONDS + 1n, false],
    ] as const) {
      store = createMemoryTokenEventStore();
      const { rpc } = chain([
        // Not the launch, to look at: the time alone decides here.
        {
          name: "first",
          slot: 10n,
          ran: [other()],
          blockTime: 1_700_000_010n + ahead,
        },
        { name: "claim", slot: 20n, ran: [claim()] },
      ]);
      const report = await syncTokenEvents(
        dependencies(rpc, counted(0, false, null, 1_700_000_010n)),
        TOKEN
      );
      expect(report.incomplete).toBe(!whole);
      expect(report.read).toBe(whole ? 2 : 0);
    }
  });

  test("whatever the clocks say, a list whose oldest landed transaction is the launch is whole", async () => {
    const history: Landed[] = [
      // Somebody named the record's address before it existed, and failed.
      { name: "early", slot: 9n, failed: true, blockTime: 1_700_000_500n },
      // The launch, in a block the node dates a minute after the program's clock.
      {
        name: "launch",
        slot: 10n,
        ran: [launchOf()],
        blockTime: 1_700_000_070n,
      },
      { name: "claim", slot: 20n, ran: [claim()], blockTime: 1_700_000_080n },
    ];
    const { rpc, calls } = chain(history);
    const launched = counted(0, false, null, 1_700_000_010n);
    const report = await syncTokenEvents(dependencies(rpc, launched), TOKEN);
    expect(report).toMatchObject({
      found: 2,
      read: 2,
      stored: 1,
      incomplete: false,
      waiting: false,
    });
    // The launch was looked at, then read with the rest.
    expect(calls.transaction).toEqual(["launch", "launch", "claim"]);

    // Another token's launch, or this launch by another program, isn't it.
    for (const instruction of [
      launchInstruction(OTHER_RECORD),
      launchInstruction(RECORD, OTHER_PROGRAM),
    ]) {
      store = createMemoryTokenEventStore();
      history[1] = {
        ...history[1],
        ran: [{ ...launchOf(), instruction }],
      };
      expect(
        await syncTokenEvents(dependencies(rpc, launched), TOKEN)
      ).toMatchObject({ read: 0, incomplete: true });
    }
  });

  test("a launch the node gives no instructions of can't vouch for the list; one it doesn't serve yet makes the reading wait", async () => {
    const history: Landed[] = [
      {
        name: "launch",
        slot: 10n,
        ran: [launchOf()],
        blockTime: 1_700_000_070n,
        instructions: null,
      },
      { name: "claim", slot: 20n, ran: [claim()], blockTime: 1_700_000_080n },
    ];
    const { rpc } = chain(history);
    const launched = counted(0, false, null, 1_700_000_010n);
    expect(
      await syncTokenEvents(dependencies(rpc, launched), TOKEN)
    ).toMatchObject({ read: 0, incomplete: true, waiting: false });

    history[0] = { ...history[0], instructions: undefined, unserved: true };
    expect(
      await syncTokenEvents(dependencies(rpc, launched), TOKEN)
    ).toMatchObject({
      read: 0,
      incomplete: false,
      waiting: true,
      waitingSince: 1_700_000_070n,
    });
    expect(await store.cursor(MINT)).toBeNull();

    history[0] = { ...history[0], unserved: false };
    expect(
      await syncTokenEvents(dependencies(rpc, launched), TOKEN)
    ).toMatchObject({ read: 2, stored: 1, incomplete: false, waiting: false });
  });

  test("the launch record's place in `launch` is the generated client's", () => {
    const built = launchInstruction(RECORD);
    expect(built.accounts[LAUNCH_RECORD_AT]).toBe(RECORD);
    expect(built.accounts.filter((account) => account === RECORD)).toHaveLength(
      1
    );
    const ran = { failed: false, instructions: [built] };
    expect(createdLaunchRecord(ran, RECORD)).toBe(true);
    expect(createdLaunchRecord(ran, OTHER_RECORD)).toBe(false);
    // A failed transaction created nothing, and neither did one that only
    // names the record somewhere else, or another instruction of Bench's.
    expect(createdLaunchRecord({ ...ran, failed: true }, RECORD)).toBe(false);
    expect(createdLaunchRecord({ ...ran, instructions: null }, RECORD)).toBe(
      false
    );
    expect(
      createdLaunchRecord(
        { failed: false, instructions: [launchInstruction(OTHER_RECORD)] },
        RECORD
      )
    ).toBe(false);
    expect(
      createdLaunchRecord(
        { failed: false, instructions: [other().instruction] },
        other().instruction.accounts[LAUNCH_RECORD_AT]
      )
    ).toBe(false);
  });

  test("an empty list is no list: the record's own launch is always on it", async () => {
    const { rpc } = chain([]);
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      found: 0,
      read: 0,
      incomplete: true,
    });
  });

  test("a list without block times can't be held against the launch", async () => {
    const { rpc } = chain([
      { name: "launch", slot: 10n, ran: [other()], blockTime: null },
    ]);
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: 0,
      incomplete: true,
    });
  });

  test("a cursor below the token's very first transaction is passed by a list that ends with the launch", async () => {
    const history: Landed[] = [{ name: "launch", slot: 10n, ran: [other()] }];
    const { rpc } = chain(history);
    const launched = counted(0, false, null, 1_700_000_010n);
    // As the migration to whole slots leaves a cursor: one slot back.
    await store.record(
      { mint: MINT, signature: "launch" as Signature, slot: 9n },
      []
    );
    expect(
      await syncTokenEvents(dependencies(rpc, launched), TOKEN)
    ).toMatchObject({
      found: 1,
      read: 1,
      incomplete: false,
    });
    expect(await store.cursor(MINT)).toMatchObject({ slot: 10n });
    history.push({ name: "claim", slot: 20n, ran: [claim()] });
    expect(
      await syncTokenEvents(dependencies(rpc, launched), TOKEN)
    ).toMatchObject({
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
      pullsUnstoredSince: 1_700_000_040n,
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
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "pull-1", slot: 20n, ran: [pull(1)], blockTime: null },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(report).toMatchObject({
      read: 1,
      stored: 0,
      waiting: true,
      waitingSince: null,
    });
    expect(await store.cursor(MINT)).toMatchObject({ slot: 10n });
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
      // The oldest one left for the next run: "c", and its block's time.
      behindSince: 1_700_000_003n,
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
      behindSince: 1_700_000_005n,
      pullsUnstored: 0,
    });
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 1,
      read: 1,
      more: false,
      behindSince: null,
      gaps: [],
    });
    expect(calls.transaction).toEqual(["a", "b", "c", "d", "e"]);
    // One at a time while each slot holds one: no block is asked for.
    expect(calls.blocks).toEqual([]);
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

describe("a slot with many of the token's transactions", () => {
  /** `count` transactions in one slot that name the record and do nothing. */
  const naming = (count: number, slot: bigint): Landed[] =>
    Array.from({ length: count }, (_, at) => ({
      name: `naming-${slot}-${at}`,
      slot,
    }));

  test("up to 16 are fetched one by one; more are read as the slot's block, in one request", async () => {
    for (const [count, asBlock] of [
      [SLOT_READ_AS_BLOCK_ABOVE, false],
      [SLOT_READ_AS_BLOCK_ABOVE + 1, true],
    ] as const) {
      store = createMemoryTokenEventStore();
      const { rpc, calls } = chain([
        { name: "launch", slot: 10n, ran: [other()] },
        ...naming(count, 20n),
        { name: "pull-1", slot: 30n, ran: [pull(1)] },
      ]);
      const report = await syncTokenEvents(
        dependencies(rpc, counted(1)),
        TOKEN
      );
      expect(report).toMatchObject({
        found: count + 2,
        read: count + 2,
        stored: 1,
        more: false,
      });
      expect(calls.blocks).toEqual(asBlock ? [20n] : []);
      expect(calls.transaction).toHaveLength(asBlock ? 2 : count + 2);
      expect(await store.cursor(MINT)).toMatchObject({ slot: 30n });
    }
  });

  test("either way stores the same rows: every slot read as its block gives what one by one gives", async () => {
    const history: Landed[] = [
      { name: "launch", slot: 10n, ran: [launchOf()] },
      { name: "pull-1", slot: 20n, ran: [pull(1, { restartPending: true })] },
      { name: "reseed", slot: 20n, ran: [reseed()] },
      { name: "failed", slot: 21n, ran: [claim()], failed: true },
      { name: "both", slot: 30n, ran: [collect(), claim()] },
      { name: "pull-2", slot: 40n, ran: [pull(2)] },
    ];
    const oneByOne = chain(history);
    await syncTokenEvents(dependencies(oneByOne.rpc, counted(2)), TOKEN);
    const rows = await store.events(MINT);
    expect(rows).toHaveLength(5);
    expect(oneByOne.calls.blocks).toEqual([]);

    store = createMemoryTokenEventStore();
    const asBlocks = chain(history);
    const report = await syncTokenEvents(
      dependencies(asBlocks.rpc, counted(2), { slotReadAsBlockAbove: -1 }),
      TOKEN
    );
    expect(report).toMatchObject({ read: 5, stored: 5, gaps: [] });
    expect(asBlocks.calls.transaction).toEqual([]);
    expect(asBlocks.calls.blocks).toEqual([10n, 20n, 30n, 40n]);
    expect(await store.events(MINT)).toEqual(rows);
    expect(await store.cursor(MINT)).toMatchObject({ slot: 40n });
  });

  test("more in one slot than a run reads: the reader gets through, and what Bench's program did afterwards is stored", async () => {
    const LIMIT = 5;
    const { rpc, calls } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      ...naming(LIMIT + 1, 20n),
      { name: "pull-1", slot: 30n, ran: [pull(1)] },
      { name: "claim", slot: 40n, ran: [claim()] },
    ]);
    const deps = dependencies(rpc, counted(1, false, 1_700_000_030n), {
      maxTransactions: LIMIT,
    });
    // The run keeps the six oldest entries: the launch and five of slot
    // 20's six. That slot may hold more than it kept, so its block is read.
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: LIMIT + 4,
      read: LIMIT + 2,
      stored: 0,
      more: true,
      // What lies after slot 20 has waited since then at the latest.
      behindSince: 1_700_000_020n,
      pullsUnstored: 1,
    });
    expect(calls.transaction).toEqual(["launch"]);
    expect(calls.blocks).toEqual([20n]);
    expect(await store.cursor(MINT)).toMatchObject({ slot: 20n });

    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      found: 2,
      read: 2,
      stored: 2,
      more: false,
      behindSince: null,
      pullsUnstored: 0,
    });
    expect(await kinds()).toEqual([
      ["pull-1", "pulled"],
      ["claim", "fees_claimed"],
    ]);
    // Runs after that have nothing to do.
    calls.transaction.length = 0;
    calls.blocks.length = 0;
    for (let run = 0; run < 3; run++)
      expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
        found: 0,
        read: 0,
        more: false,
      });
    expect(calls.transaction).toEqual([]);
    expect(calls.blocks).toEqual([]);
  });

  test("a claim among them, in the same slot, is read too", async () => {
    const LIMIT = 5;
    const crowd = naming(LIMIT + 4, 20n);
    crowd[LIMIT + 3] = { name: "claim", slot: 20n, ran: [claim()] };
    const { rpc } = chain([
      ...crowd,
      { name: "pull-1", slot: 30n, ran: [pull(1)] },
    ]);
    const deps = dependencies(rpc, counted(1), { maxTransactions: LIMIT });
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      read: LIMIT + 4,
      stored: 1,
      more: true,
    });
    expect(await syncTokenEvents(deps, TOKEN)).toMatchObject({
      read: 1,
      stored: 1,
      more: false,
    });
    expect(await kinds()).toEqual([
      ["claim", "fees_claimed"],
      ["pull-1", "pulled"],
    ]);
  });

  test("a block is the slot itself: its own order, and every landed transaction that names the record", async () => {
    const crowd = naming(SLOT_READ_AS_BLOCK_ABOVE + 1, 20n);
    const { rpc, calls } = chain([
      { name: "collect", slot: 20n, ran: [collect()] },
      ...crowd.slice(0, 9),
      // In the block, and the node's list left it out.
      { name: "claim", slot: 20n, ran: [claim()], unlisted: true },
      // In the block, failed: nothing ran.
      { name: "failed-pull", slot: 20n, ran: [pull(1)], failed: true },
      // In the block, and nothing of this token's: it doesn't name the record.
      {
        name: "stranger",
        slot: 20n,
        logs: null,
        instructions: null,
        elsewhere: true,
      },
      ...crowd.slice(9),
      { name: "collect-2", slot: 20n, ran: [collect()] },
    ]);
    const report = await syncTokenEvents(dependencies(rpc), TOKEN);
    expect(calls.blocks).toEqual([20n]);
    expect(calls.transaction).toEqual([]);
    expect(report).toMatchObject({
      // What the list named, and what the block held of the token's.
      found: SLOT_READ_AS_BLOCK_ABOVE + 3,
      read: SLOT_READ_AS_BLOCK_ABOVE + 4,
      stored: 3,
      unreadable: 0,
      more: false,
      incomplete: false,
    });
    expect(await kinds()).toEqual([
      ["collect", "fees_collected"],
      ["claim", "fees_claimed"],
      ["collect-2", "fees_collected"],
    ]);
  });

  test("a block that doesn't hold a transaction the list named for its slot: the reading stops there", async () => {
    const crowd = naming(SLOT_READ_AS_BLOCK_ABOVE + 1, 20n);
    crowd[3].notInBlock = true;
    const { rpc } = chain([
      { name: "pull-1", slot: 10n, ran: [pull(1)] },
      ...crowd,
      { name: "claim", slot: 30n, ran: [claim()] },
    ]);
    const report = await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN);
    expect(report).toMatchObject({
      read: 1,
      stored: 1,
      incomplete: true,
      // Not read to its end: no check is made.
      gaps: [],
    });
    // What was whole is stored, and the cursor stays in front of the slot.
    expect(await kinds()).toEqual([["pull-1", "pulled"]]);
    expect(await store.cursor(MINT)).toMatchObject({ slot: 10n });
  });

  test("a block the node doesn't serve yet waits, like a transaction", async () => {
    const crowd = naming(SLOT_READ_AS_BLOCK_ABOVE + 1, 20n);
    crowd[0].unserved = true;
    const { rpc, history } = chain([
      { name: "pull-1", slot: 10n, ran: [pull(1)] },
      ...crowd,
    ]);
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: 1,
      waiting: true,
      waitingSince: 1_700_000_020n,
    });
    expect(await store.cursor(MINT)).toMatchObject({ slot: 10n });
    history[1].unserved = false;
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: SLOT_READ_AS_BLOCK_ABOVE + 1,
      waiting: false,
    });
    expect(await store.cursor(MINT)).toMatchObject({ slot: 20n });
  });

  test("a slot of which one transaction isn't served yet stores nothing of that slot", async () => {
    const history: Landed[] = [
      { name: "collect", slot: 20n, ran: [collect()] },
      { name: "claim", slot: 20n, ran: [claim()], unserved: true },
    ];
    const { rpc } = chain(history);
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: 0,
      stored: 0,
      waiting: true,
    });
    expect(await store.events(MINT)).toEqual([]);
    expect(await store.cursor(MINT)).toBeNull();
    history[1].unserved = false;
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: 2,
      stored: 2,
      waiting: false,
    });
    expect(await kinds()).toEqual([
      ["collect", "fees_collected"],
      ["claim", "fees_claimed"],
    ]);
  });
});

describe("what a reading leaves alone", () => {
  test("a list longer than the reading looks at is left to a reading without that limit", async () => {
    const { rpc, calls } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "a", slot: 20n },
      { name: "failed", slot: 21n, failed: true },
      { name: "b", slot: 22n },
      { name: "pull-1", slot: 30n, ran: [pull(1)] },
    ]);
    await store.record(
      { mint: MINT, signature: "launch" as Signature, slot: 10n },
      []
    );
    // Four entries above the cursor, failed ones counted: as many as the
    // reading looks at, so it leaves them, and asks for no third page.
    const short = await syncTokenEvents(
      dependencies(rpc, counted(1), { maxListed: 4, pageSize: 2 }),
      TOKEN
    );
    expect(short).toMatchObject({
      read: 0,
      stored: 0,
      unlisted: true,
      more: true,
      incomplete: false,
      pullsUnstored: 1,
      gaps: [],
    });
    expect(calls.transaction).toEqual([]);
    // No more of the list was asked for than the limit needs.
    expect(calls.signatures).toBe(2);
    expect(await store.cursor(MINT)).toMatchObject({ slot: 10n });

    // One fewer than it looks at is still too many where a page ends...
    expect(
      await syncTokenEvents(
        dependencies(rpc, counted(1), { maxListed: 3, pageSize: 2 }),
        TOKEN
      )
    ).toMatchObject({ read: 0, unlisted: true });
    // ...and a limit above what waits lets the reading through.
    const enough = await syncTokenEvents(
      dependencies(rpc, counted(1), { maxListed: 5, pageSize: 2 }),
      TOKEN
    );
    expect(enough).toMatchObject({
      found: 3,
      read: 3,
      stored: 1,
      unlisted: false,
      more: false,
    });
  });

  test("failed transactions above everything that landed aren't listed again", async () => {
    const history: Landed[] = [
      { name: "pull-1", slot: 20n, ran: [pull(1)] },
      { name: "failed-a", slot: 25n, failed: true },
      { name: "failed-b", slot: 26n, failed: true },
    ];
    const { rpc, calls } = chain(history);
    expect(
      await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN)
    ).toMatchObject({
      found: 1,
      read: 1,
      stored: 1,
    });
    // Nothing ran in them: the cursor passes them.
    expect(await store.cursor(MINT)).toMatchObject({
      signature: "failed-b",
      slot: 26n,
    });
    calls.signatures = 0;
    expect(
      await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN)
    ).toMatchObject({
      found: 0,
      read: 0,
    });
    expect(calls.signatures).toBe(1);
    expect(calls.transaction).toEqual(["pull-1"]);
    // What lands after them is read.
    history.push({ name: "claim", slot: 30n, ran: [claim()] });
    expect(
      await syncTokenEvents(dependencies(rpc, counted(1)), TOKEN)
    ).toMatchObject({
      found: 1,
      read: 1,
      stored: 1,
    });
  });

  test("a slot read again stores nothing twice, and says it stored nothing", async () => {
    const { rpc } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "collect", slot: 20n, ran: [collect()] },
    ]);
    expect(await syncTokenEvents(dependencies(rpc), TOKEN)).toMatchObject({
      read: 2,
      stored: 1,
    });
    // A cursor put one slot back, as the move to whole slots left them.
    store = createMemoryTokenEventStore();
    const { rpc: again } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "collect", slot: 20n, ran: [collect()] },
    ]);
    await syncTokenEvents(dependencies(again), TOKEN);
    const before = await store.events(MINT);
    // The memory store's cursor can't be moved back: a second store shows
    // the same rows met by a reading that starts one slot earlier.
    const reread = createMemoryTokenEventStore();
    await reread.record(
      { mint: MINT, signature: "launch" as Signature, slot: 19n },
      before
    );
    store = reread;
    expect(await syncTokenEvents(dependencies(again), TOKEN)).toMatchObject({
      found: 1,
      read: 1,
      stored: 0,
    });
    expect(await store.events(MINT)).toEqual(before);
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
      dependencies(rpc, counted(0), { programAddress: OTHER_PROGRAM }),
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
    const { rpc } = chain([
      { name: "launch", slot: 10n, ran: [other()] },
      { name: "claim", slot: 20n, ran: [claim()] },
    ]);
    // Read up to the launch before; now the record can't be read.
    await store.record(
      { mint: MINT, signature: "launch" as Signature, slot: 10n },
      []
    );
    expect(await syncTokenEvents(dependencies(rpc, null), TOKEN)).toMatchObject(
      { stored: 1, pullsUnstored: 0, pullsUnstoredSince: null, gaps: [] }
    );
  });

  test("how long a pull has been missing doesn't start again with every newer pull", () => {
    const at = (number: number, blockTime: bigint) =>
      event("pulled", { pullNumber: number, blockTime });
    // Nothing missing.
    expect(pullsNotStored([], { pulls: 0, lastPullAt: null })).toEqual({
      count: 0,
      since: null,
    });
    // The newest pull is the missing one: it landed at the record's time.
    expect(
      pullsNotStored([at(1, 100n)], { pulls: 2, lastPullAt: 250n })
    ).toEqual({ count: 1, since: 250n });
    // Pull 2 is missing and pull 3 is stored: it landed before pull 3 did.
    expect(
      pullsNotStored([at(1, 100n), at(3, 300n)], { pulls: 3, lastPullAt: 300n })
    ).toEqual({ count: 1, since: 300n });
    // The owner pulls again: pull 2 has still been missing since then.
    expect(
      pullsNotStored([at(1, 100n), at(3, 300n), at(4, 9_000n)], {
        pulls: 4,
        lastPullAt: 9_000n,
      })
    ).toEqual({ count: 1, since: 300n });
    // Two missing: the older one decides.
    expect(
      pullsNotStored([at(2, 200n), at(4, 400n)], { pulls: 5, lastPullAt: 500n })
    ).toEqual({ count: 3, since: 200n });
  });
});
