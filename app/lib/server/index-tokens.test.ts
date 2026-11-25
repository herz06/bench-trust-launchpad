import "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import {
  INDEX_TOKENS_USAGE,
  indexTokens,
  IndexUsageError,
  MAX_FAILURES_IN_A_ROW,
  parseIndexTokensArguments,
  UNCHECKED_GRACE_SECONDS,
  type IndexDependencies,
  type LiveLaunch,
  type PullVerdictName,
} from "./index-tokens";
import { address, landed, type Ran } from "./test-bench-actions";
import {
  asRan,
  dlmmNames,
  ranDlmmClaim,
  ranDlmmCollect,
  ranDlmmPull,
  type DlmmRunOptions,
} from "./test-dlmm-actions";
import type { TokenEventsRpc } from "./token-events";
import { createMemoryTokenEventStore } from "./token-events-store";
import type {
  PullCheck,
  PullOutflow,
  PullToCheck,
  TokenEventStore,
  WatchTransaction,
} from "./token-events-types";
import type { Settled } from "./validator-blocklist";

const VALIDATOR = address(101);
const OTHER_VALIDATOR = address(102);
const SECRET_RPC_URL = "https://rpc.example/?api-key=secret-key";

type Landed = {
  name: string;
  slot: bigint;
  /** What ran in it, in order. */
  ran?: Ran[];
  /** Its logs, where they aren't simply what ran. */
  logs?: readonly string[] | null;
  /** The node lists it but doesn't serve it. */
  unserved?: boolean;
};

/** A token on the fake chain: its launch record and that record's transactions, oldest first. */
type Token = {
  mint: Address;
  launch: LiveLaunch | "not-final" | null;
  history: Landed[];
  /** The node fails every request about this token. */
  broken?: boolean;
  /** The node's list of its transactions leaves out everything up to here. */
  listedFrom?: number;
};

const START = 1_800_000_000n;
const timeOf = (slot: bigint) => START + slot;
/** Unix seconds of a moment, and the fake chain's slot whose block has that time. */
const unix = (moment: string) => BigInt(Date.parse(moment) / 1000);
const slotAt = (moment: string) => unix(moment) - START;

function token(
  seed: number,
  pulls: number,
  history: Landed[],
  launch: Partial<LiveLaunch> = {}
): Token & { launch: LiveLaunch } {
  return {
    mint: address(seed),
    launch: {
      address: address(seed + 50),
      pool: address(seed + 100),
      pulls,
      lastPullAt: pulls > 0 ? START : null,
      // The record's first transaction created it.
      launchedAt: timeOf(history[0]?.slot ?? 0n),
      ...launch,
    },
    history,
  };
}

/** Every kind of thing a reviewed entry can settle. */
const EVERYTHING: readonly Settled[] = [
  "front-run",
  "leak suspected",
  "unchecked",
  "not read whole",
];
/** The day the fake chain's transactions land on (`START`), as a list entry names it. */
const THAT_DAY = "2027-01-15";

let store: TokenEventStore;
let printed: string[];
beforeEach(() => {
  store = createMemoryTokenEventStore();
  printed = [];
});

type Scenario = {
  tokens: Token[];
  /** What the watch says of a pull, by its signature; checked and clean if absent. */
  unchecked?: Record<string, string>;
  /** A pull's verdict, by its signature; clean if absent. */
  verdicts?: Record<string, PullVerdictName>;
  /** The pulls whose front-run comes with enough for a leak elsewhere in the window. */
  leaks?: readonly string[];
  /** Validators on the list: since the day the pulls land on, unless a day is given. */
  blocklist?: readonly (string | { identity: string; since: string })[];
  /** Transactions settled: for everything, unless the kinds are given. */
  reviewed?: readonly (
    string | { signature: string; settles: readonly Settled[] }
  )[];
  now?: bigint;
  maxTransactions?: number;
  /** The retired tokens' mints, as the chain's one scan of the launch records gives them; none if absent. "unreadable": the scan fails. */
  retired?: readonly Address[] | "unreadable";
};

function dependencies(scenario: Scenario) {
  const calls = {
    checkPull: [] as PullToCheck[],
    transaction: 0,
    blocks: 0,
    settings: 0,
  };
  const byRecord = (record: Address) =>
    scenario.tokens.find(
      (entry) =>
        entry.launch !== null &&
        entry.launch !== "not-final" &&
        entry.launch.address === record
    )!;
  const failing = () => new Error(`fetch failed for ${SECRET_RPC_URL}`);
  const served = (entry: Token, one: Landed): WatchTransaction => {
    const whole = landed(one.ran ?? []);
    return {
      signature: one.name as Signature,
      slot: one.slot,
      blockTime: timeOf(one.slot),
      failed: false,
      accountKeys:
        entry.launch && entry.launch !== "not-final"
          ? [entry.launch.address]
          : [],
      preTokenBalances: [],
      postTokenBalances: [],
      logMessages: one.logs === undefined ? whole.logMessages : one.logs,
      instructions: whole.instructions,
    };
  };
  const rpc: TokenEventsRpc = {
    async signatures(record, before, limit) {
      const entry = byRecord(record);
      if (entry.broken) throw failing();
      const newestFirst = entry.history.slice(entry.listedFrom ?? 0).reverse();
      const from = before
        ? newestFirst.findIndex((one) => one.name === before) + 1
        : 0;
      return newestFirst.slice(from, from + limit).map((one) => ({
        signature: one.name as Signature,
        slot: one.slot,
        blockTime: timeOf(one.slot),
        failed: false,
      }));
    },
    async transaction(signature): Promise<WatchTransaction | null> {
      calls.transaction += 1;
      for (const entry of scenario.tokens) {
        const one = entry.history.find(({ name }) => name === signature);
        if (!one) continue;
        return one.unserved ? null : served(entry, one);
      }
      return null;
    },
    async blockTransactions(slot) {
      calls.blocks += 1;
      const inBlock = scenario.tokens.flatMap((entry) =>
        entry.history
          .filter((one) => one.slot === slot)
          .map((one) => ({ entry, one }))
      );
      if (inBlock.length === 0 || inBlock.some(({ one }) => one.unserved))
        return null;
      return inBlock.map(({ entry, one }) => served(entry, one));
    },
  };
  const outflow: PullOutflow = {
    signature: "a-sell" as Signature,
    slot: 0n,
    blockTime: null,
    txIndex: 3,
    leader: VALIDATOR,
    solOutLamports: 500_000_000n,
    tokenDelta: 7_000n,
  };
  const elsewhere: PullOutflow = {
    signature: "a-leak" as Signature,
    slot: 0n,
    blockTime: null,
    txIndex: null,
    leader: OTHER_VALIDATOR,
    solOutLamports: 30_000_000_000n,
    tokenDelta: 9_000n,
  };
  const deps: IndexDependencies = {
    listLiveTokens: async () => scenario.tokens.map(({ mint }) => ({ mint })),
    async retiredMints() {
      if (scenario.retired === "unreadable") throw failing();
      return new Set(scenario.retired ?? []);
    },
    async launchRecord(mint) {
      const entry = scenario.tokens.find((one) => one.mint === mint)!;
      if (entry.broken) throw failing();
      return entry.launch;
    },
    async poolVaults(pool) {
      return { tokenVault: address(250), solVault: pool };
    },
    rpc,
    store,
    async checkPull(pull) {
      calls.checkPull.push(pull);
      const reason = scenario.unchecked?.[pull.signature];
      if (reason) return { unchecked: reason };
      const check: PullCheck = {
        pullSignature: pull.signature,
        mint: pull.mint,
        slot: pull.slot,
        txIndex: 18,
        leader: VALIDATOR,
        windowStartSlot: pull.slot - 160n,
        contextStartTime: pull.blockTime - 600n,
        outflows: scenario.verdicts?.[pull.signature]
          ? [
              ...(scenario.leaks?.includes(pull.signature)
                ? [{ ...elsewhere, slot: pull.slot - 100n }]
                : []),
              { ...outflow, slot: pull.slot },
            ]
          : [],
      };
      return { checked: check };
    },
    verdictOf: (check) => {
      const leak = check.outflows.filter(
        ({ signature }) => signature === elsewhere.signature
      );
      return {
        verdict: scenario.verdicts?.[check.pullSignature] ?? "clean",
        outflows: check.outflows.filter((one) => !leak.includes(one)),
        leak,
      };
    },
    blocklist: (scenario.blocklist ?? []).map((entry) => ({
      identity: typeof entry === "string" ? entry : entry.identity,
      reason: "test",
      since: typeof entry === "string" ? THAT_DAY : entry.since,
    })),
    reviewed: (scenario.reviewed ?? []).map((entry) => ({
      signature: typeof entry === "string" ? entry : entry.signature,
      settles: typeof entry === "string" ? EVERYTHING : entry.settles,
      reason: "test",
      since: THAT_DAY,
    })),
    now: () => scenario.now ?? START + 1_000n,
    print: (line) => printed.push(line),
    maxTransactions: scenario.maxTransactions,
  };
  return { deps, calls };
}

/**
 * Bench's DLMM Pro instructions for `mint` as they ran
 * (test-dlmm-actions.ts), each with everything it called and its event in
 * the program's call to itself.
 */
const NAMES = await dlmmNames();
const dlmmPulled = (
  mint: Address,
  pulls: number,
  paid = 2_000_000_000n,
  options: DlmmRunOptions = {}
) => asRan(ranDlmmPull(NAMES, { mint, pulls, paid, ...options }).call);
const dlmmClaimed = ({ mint }: { mint: Address }) =>
  asRan(ranDlmmClaim(NAMES, { mint }).call);
const dlmmCollected = ({ mint }: { mint: Address }) =>
  asRan(ranDlmmCollect(NAMES, { mint }).call);

const TT_A = () =>
  token(1, 2, [
    { name: "launch-a", slot: 10n },
    { name: "pull-a1", slot: 20n, ran: [dlmmPulled(address(1), 1)] },
    { name: "claim-a", slot: 30n, ran: [dlmmClaimed({ mint: address(1) })] },
    { name: "pull-a2", slot: 40n, ran: [dlmmPulled(address(1), 2)] },
  ]);
const TT_B = () =>
  token(2, 1, [
    { name: "pull-b1", slot: 25n, ran: [dlmmPulled(address(2), 1, 77n)] },
  ]);

/** Nothing printed names a transaction or a validator, or holds anything of an error. */
function expectNoEvidence(tokens: Token[]) {
  const text = printed.join("\n");
  for (const entry of tokens)
    for (const one of entry.history) expect(text).not.toContain(one.name);
  expect(text).not.toContain(VALIDATOR);
  expect(text).not.toContain("secret-key");
}
/** And no token either: counts only. */
function expectCountsOnly(tokens: Token[]) {
  expectNoEvidence(tokens);
  for (const entry of tokens)
    expect(printed.join("\n")).not.toContain(entry.mint);
}

const NOTHING_WAITS = [
  "findings waiting for a decision: 0 (front-run 0, leak suspected 0)",
  "pulls that couldn't be checked for more than an hour: 0",
  "transactions that weren't read whole: 0",
];
const AFTER_AN_HOUR = (slot: bigint) =>
  timeOf(slot) + UNCHECKED_GRACE_SECONDS + 1n;

describe("a run", () => {
  test("reads every live token's transactions and checks every pull it stored", async () => {
    const tokens = [TT_A(), TT_B()];
    const { deps, calls } = dependencies({ tokens });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });

    expect((await store.events(address(1))).map((event) => event.kind)).toEqual(
      ["pulled", "fees_claimed", "pulled"]
    );
    expect((await store.events(address(2))).map((event) => event.kind)).toEqual(
      ["pulled"]
    );
    // Each pull was handed to the watch with its pool's vaults and what it paid.
    expect(calls.checkPull.map((pull) => pull.signature as string)).toEqual([
      "pull-a1",
      "pull-b1",
      "pull-a2",
    ]);
    expect(calls.checkPull[1]).toEqual({
      signature: "pull-b1" as Signature,
      slot: 25n,
      blockTime: timeOf(25n),
      mint: address(2),
      tokenVault: address(250),
      solVault: address(102),
      paidLamports: 77n,
      keptLamports: 0n,
    });
    expect(await store.uncheckedPulls()).toEqual([]);
    expect(await store.checks()).toHaveLength(3);
    expect(printed).toEqual([
      "[index-tokens] run",
      "live tokens: 2, read: 2",
      "transactions read: 5, events stored: 4",
      "pulls checked: 3",
      ...NOTHING_WAITS,
    ]);
    expectCountsOnly(tokens);
  });

  test("a second run reads and checks nothing", async () => {
    const { deps, calls } = dependencies({ tokens: [TT_A(), TT_B()] });
    await indexTokens(deps, { mode: "run" });
    calls.checkPull.length = 0;
    calls.transaction = 0;
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(calls.transaction).toBe(0);
    expect(calls.checkPull).toEqual([]);
    expect(printed.slice(1, 4)).toEqual([
      "live tokens: 2, read: 2",
      "transactions read: 0, events stored: 0",
      "pulls checked: 0",
    ]);
  });

  test("a token that can't be read is counted, named by its mint and passed over, and nothing of the error is printed", async () => {
    const broken = { ...TT_A(), broken: true };
    const noRecord = { ...token(3, 0, []), launch: null };
    // Its launch record is read, and then the node fails to list its
    // transactions.
    const unlisted = token(4, 1, [
      { name: "pull-d1", slot: 35n, ran: [dlmmPulled(address(4), 1)] },
    ]);
    const tokens = [broken, TT_B(), noRecord, unlisted];
    const { deps } = dependencies({ tokens });
    const { signatures } = deps.rpc;
    deps.rpc = {
      ...deps.rpc,
      signatures: async (record, before, limit) => {
        if (record === unlisted.launch.address)
          throw new Error(`fetch failed for ${SECRET_RPC_URL}`);
        return await signatures(record, before, limit);
      },
    };
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect((await store.events(address(2))).map((event) => event.kind)).toEqual(
      ["pulled"]
    );
    expect(printed).toContain("live tokens: 4, read: 1");
    // Each by its mint, under the count: which token to look at.
    const at = printed.indexOf("tokens that couldn't be read: 3");
    expect(printed.slice(at + 1, at + 4)).toEqual([
      `  ${broken.mint}`,
      `  ${noRecord.mint}`,
      `  ${unlisted.mint}`,
    ]);
    expect(printed[at + 4]).toBe("pulls checked: 1");
    // And nothing else of them: no transaction, no validator, and nothing
    // of the error, whose text holds the RPC URL. The token that was read
    // isn't named.
    expectNoEvidence(tokens);
    const text = printed.join("\n");
    expect(text).not.toContain("fetch failed");
    expect(text).not.toContain("rpc.example");
    expect(text).not.toContain(TT_B().mint);
  });

  test("after three tokens in a row that can't be read, the run reads no more", async () => {
    const broken = (seed: number) => ({ ...token(seed, 0, []), broken: true });
    const tokens = [broken(11), broken(12), broken(13), TT_B()];
    expect(tokens).toHaveLength(MAX_FAILURES_IN_A_ROW + 1);
    const { deps, calls } = dependencies({ tokens });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(calls.transaction).toBe(0);
    // The three it tried are named; the one it didn't get to isn't.
    const at = printed.indexOf(
      "tokens that couldn't be read: 3 (stopped after three in a row)"
    );
    expect(printed.slice(at + 1, at + 4)).toEqual(
      tokens.slice(0, 3).map(({ mint }) => `  ${mint}`)
    );
    expect(printed.join("\n")).not.toContain(TT_B().mint);
  });

  test("a token launched seconds ago, not final yet, is left for the next run", async () => {
    const young: Token = { ...token(3, 0, []), launch: "not-final" };
    const tokens = [young, TT_B()];
    const { deps } = dependencies({ tokens });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(printed).toContain("live tokens: 2, read: 1");
    expect(printed).toContain(
      "tokens whose launch isn't final yet: 1 (the next run reads them)"
    );
    // Three of them in a row are no cluster's problem either.
    const many = [3, 4, 5].map((seed): Token => ({
      ...token(seed, 0, []),
      launch: "not-final",
    }));
    printed.length = 0;
    expect(
      await indexTokens(dependencies({ tokens: [...many, TT_B()] }).deps, {
        mode: "run",
      })
    ).toEqual({ ok: true });
    expect(printed).toContain("live tokens: 4, read: 1");
  });

  test("more transactions than one run reads: said, and no failure", async () => {
    const { deps } = dependencies({ tokens: [TT_A()] });
    expect(
      await indexTokens({ ...deps, maxTransactions: 2 }, { mode: "run" })
    ).toEqual({ ok: true });
    expect(printed).toContain(
      "tokens with more transactions than one run reads: 1 (run again)"
    );
    expect(printed).toContain("transactions read: 2, events stored: 1");
  });

  test("somebody's transactions that only name the launch record store nothing and fail nothing", async () => {
    const entry = TT_B();
    entry.history.push({
      name: "overflown",
      slot: 26n,
      logs: [`Program ${address(9)} invoke [1]`, "Log truncated"],
    });
    const { deps } = dependencies({ tokens: [entry] });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(printed).toContain("transactions read: 2, events stored: 1");
    expect(printed).toContain("transactions that weren't read whole: 0");
  });
});

describe("what the launch record counts and the database doesn't hold", () => {
  test("a pull that isn't stored yet is counted while it is young, and waits for a person after an hour", async () => {
    const entry = TT_B();
    // The record counts a second pull, half a minute old, that the node
    // doesn't list yet.
    entry.launch.pulls = 2;
    entry.launch.lastPullAt = timeOf(70n);
    const scenario: Scenario = { tokens: [entry], now: timeOf(100n) };
    expect(
      await indexTokens(dependencies(scenario).deps, { mode: "run" })
    ).toEqual({ ok: true });
    expect(printed).toContain(
      "tokens with a pull the launch record counts that isn't stored yet: 1 (the next run goes on)"
    );
    expectCountsOnly([entry]);

    printed.length = 0;
    scenario.now = AFTER_AN_HOUR(70n);
    expect(
      await indexTokens(dependencies(scenario).deps, { mode: "run" })
    ).toEqual({ ok: false });
    // Named by its mint: the run is the one that can see it.
    const at = printed.indexOf(
      "tokens with a pull the launch record counts that isn't stored after an hour: 1"
    );
    expect(printed[at + 1]).toBe(`  ${entry.mint}`);
    expectNoEvidence([entry]);
  });

  test("a backlog in front of a pull doesn't keep it quiet: after an hour the run is not ok, read to its end or not", async () => {
    const entry = token(
      5,
      1,
      [
        ...Array.from({ length: 6 }, (_, at) => ({
          name: `naming-${at}`,
          slot: BigInt(10 + at),
        })),
        { name: "pull-behind", slot: 30n, ran: [dlmmPulled(address(5), 1)] },
      ],
      { lastPullAt: timeOf(30n) }
    );
    const scenario: Scenario = { tokens: [entry], now: AFTER_AN_HOUR(30n) };
    const { deps } = dependencies(scenario);
    const slow = { ...deps, maxTransactions: 3 };
    // Two runs don't reach the pull.
    for (const read of [3, 3]) {
      printed.length = 0;
      expect(await indexTokens(slow, { mode: "run" })).toEqual({ ok: false });
      expect(printed).toContain(`transactions read: ${read}, events stored: 0`);
      // What it left for the next run has waited for more than an hour too.
      const at = printed.indexOf(
        "tokens with transactions that have waited for more than an hour to be read (run again; --read-limit raises what one run reads): 1"
      );
      expect(printed[at + 1]).toBe(`  ${entry.mint}`);
      expect(printed).toContain(
        "tokens with a pull the launch record counts that isn't stored after an hour: 1"
      );
    }
    // The third stores it, and checks it.
    printed.length = 0;
    await indexTokens(slow, { mode: "run" });
    expect(printed).toContain("transactions read: 1, events stored: 1");
    expect(printed).toContain("pulls checked: 1");
    expect(printed.join("\n")).not.toContain("isn't stored");
  });

  test("more transactions naming the record in one slot than a run reads: the job gets through, and what came after is stored and checked", async () => {
    const LIMIT = 5;
    const entry = token(
      8,
      1,
      [
        { name: "launch-h", slot: 10n },
        // Anyone can send these: each only names the launch record.
        ...Array.from({ length: LIMIT + 1 }, (_, at) => ({
          name: `naming-${at}`,
          slot: 20n,
        })),
        { name: "the-pull", slot: 30n, ran: [dlmmPulled(address(8), 1)] },
        {
          name: "claim-h",
          slot: 40n,
          ran: [dlmmClaimed({ mint: address(8) })],
        },
        {
          name: "collect-h",
          slot: 50n,
          ran: [dlmmCollected({ mint: address(8) })],
        },
      ],
      { lastPullAt: timeOf(30n) }
    );
    const { deps, calls } = dependencies({
      tokens: [entry],
      now: timeOf(60n),
      maxTransactions: LIMIT,
    });
    // The first run reads the crowded slot as its block, and says that
    // more is waiting; the second reads what Bench's program did after it.
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(calls.blocks).toBe(1);
    expect(printed).toContain(
      "tokens with more transactions than one run reads: 1 (run again)"
    );
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect((await store.events(address(8))).map((event) => event.kind)).toEqual(
      ["pulled", "fees_claimed", "fees_collected"]
    );
    expect(calls.checkPull.map((pull) => pull.signature as string)).toEqual([
      "the-pull",
    ]);
    expect(printed).toContain("pulls checked: 1");
    expect(printed.join("\n")).not.toContain("more transactions");
    // Nothing is left: later runs read nothing.
    calls.transaction = 0;
    calls.blocks = 0;
    for (let run = 0; run < 3; run++)
      expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(calls.transaction + calls.blocks).toBe(0);
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: true });
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: true });
  });

  test("how long a pull has been missing isn't counted again from every newer pull", async () => {
    // The node's list leaves out the token's first pull; its second, hours
    // later, is listed and stored.
    const entry = token(
      9,
      2,
      [
        { name: "launch-i", slot: 10n },
        { name: "pull-i2", slot: 9_000n, ran: [dlmmPulled(address(9), 2)] },
      ],
      { lastPullAt: timeOf(9_000n) }
    );
    // A minute after the second pull: the first has been missing since
    // before the second landed, which is the latest it can have landed.
    const young: Scenario = { tokens: [entry], now: timeOf(9_060n) };
    expect(
      await indexTokens(dependencies(young).deps, { mode: "run" })
    ).toEqual({ ok: true });
    expect(printed).toContain(
      "tokens with a pull the launch record counts that isn't stored yet: 1 (the next run goes on)"
    );
    // The owner pulls a third time, more than an hour after the second.
    // The first pull is no younger for it.
    entry.history.push({
      name: "pull-i3",
      slot: 14_000n,
      ran: [dlmmPulled(address(9), 3)],
    });
    entry.launch.pulls = 3;
    entry.launch.lastPullAt = timeOf(14_000n);
    printed.length = 0;
    const later: Scenario = { tokens: [entry], now: timeOf(14_060n) };
    expect(
      await indexTokens(dependencies(later).deps, { mode: "run" })
    ).toEqual({ ok: false });
    const at = printed.indexOf(
      "tokens with a pull the launch record counts that isn't stored after an hour: 1"
    );
    expect(printed[at + 1]).toBe(`  ${entry.mint}`);
  });

  test("a transaction the node lists and doesn't serve: a lagging node at first, a stalled token after an hour", async () => {
    const entry = TT_A();
    entry.history[2].unserved = true;
    const scenario: Scenario = { tokens: [entry] };
    expect(
      await indexTokens(dependencies(scenario).deps, { mode: "run" })
    ).toEqual({ ok: true });
    expect(printed).toContain(
      "tokens where the node didn't serve a transaction yet: 1 (the next run goes on)"
    );
    // The pull behind it isn't stored, and its time counts too.
    expect(printed).toContain(
      "tokens with a pull the launch record counts that isn't stored yet: 1 (the next run goes on)"
    );

    printed.length = 0;
    scenario.now = AFTER_AN_HOUR(30n);
    expect(
      await indexTokens(dependencies(scenario).deps, { mode: "run" })
    ).toEqual({ ok: false });
    const at = printed.indexOf(
      "tokens where the node hasn't served a listed transaction for an hour: 1"
    );
    expect(printed[at + 1]).toBe(`  ${entry.mint}`);
  });

  test("a list of transactions that isn't whole: nothing is read from it, and the run is not ok", async () => {
    const entry = TT_A();
    const { deps, calls } = dependencies({ tokens: [entry] });
    await indexTokens({ ...deps, maxTransactions: 1 }, { mode: "run" });
    // The node has dropped the token's older transactions, the one the
    // cursor names among them.
    entry.listedFrom = 2;
    calls.transaction = 0;
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    // Only the list's oldest transaction was looked at, to see whether it
    // is the launch: it isn't, and nothing was read or stored.
    expect(calls.transaction).toBe(1);
    expect(printed).toContain("transactions read: 0, events stored: 0");
    const at = printed.indexOf(
      "tokens whose list of transactions the node didn't give whole, or whose block didn't hold what the list named (reading stopped there): 1"
    );
    expect(printed[at + 1]).toBe(`  ${entry.mint}`);
  });
});

describe("pulls that can't be checked yet", () => {
  test("are counted with the reason, left without a check, and tried again", async () => {
    const tokens = [TT_B()];
    const scenario: Scenario = {
      tokens,
      unchecked: { "pull-b1": "block-unavailable" },
    };
    const { deps, calls } = dependencies(scenario);
    // A young pull: the node may lag.
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(printed).toContain("pulls checked: 0");
    expect(printed).toContain(
      "pulls that couldn't be checked yet: 1 (block-unavailable 1); the next run tries again"
    );
    expect(await store.checks()).toEqual([]);

    scenario.unchecked = {};
    await indexTokens(deps, { mode: "run" });
    expect(calls.checkPull).toHaveLength(2);
    expect(await store.checks()).toHaveLength(1);
  });

  test("an hour after it landed, an unchecked pull waits for a decision, until it is listed as reviewed", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      unchecked: { "pull-b1": "vault-chain-broken" },
      now: AFTER_AN_HOUR(25n),
    };
    const { deps } = dependencies(scenario);
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(printed).toContain(
      "pulls that couldn't be checked for more than an hour: 1"
    );
    expect(printed.at(-1)).toBe(
      "  npm run index-tokens -- --report shows them"
    );

    const settled = dependencies({ ...scenario, reviewed: ["pull-b1"] });
    printed.length = 0;
    expect(await indexTokens(settled.deps, { mode: "run" })).toEqual({
      ok: true,
    });
  });

  test("a check that can't name the block's validator isn't stored while the pull is young: the node may still tell", async () => {
    const scenario: Scenario = { tokens: [TT_B()] };
    const { deps } = dependencies(scenario);
    const check = deps.checkPull;
    let leader: Address | null = null;
    deps.checkPull = async (pull) => {
      const result = await check(pull);
      return "checked" in result
        ? { checked: { ...result.checked, leader } }
        : result;
    };
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(printed).toContain(
      "pulls that couldn't be checked yet: 1 (validator-unknown 1); the next run tries again"
    );
    expect(await store.checks()).toEqual([]);

    // The next run's node knows it.
    leader = VALIDATOR;
    await indexTokens(deps, { mode: "run" });
    expect((await store.checks()).map(({ check }) => check.leader)).toEqual([
      VALIDATOR,
    ]);
  });

  test("an outflow inside the window whose slot's validator can't be told holds the check back too; an old pull is stored as far as it is known", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      // The fake watch gives a flagged pull one outflow, in the pull's slot.
      verdicts: { "pull-b1": "noted" },
    };
    const { deps } = dependencies(scenario);
    const check = deps.checkPull;
    deps.checkPull = async (pull) => {
      const result = await check(pull);
      return "checked" in result
        ? {
            checked: {
              ...result.checked,
              outflows: result.checked.outflows.map((outflow) => ({
                ...outflow,
                leader: null,
              })),
            },
          }
        : result;
    };
    await indexTokens(deps, { mode: "run" });
    expect(await store.checks()).toEqual([]);
    expect(printed).toContain(
      "pulls that couldn't be checked yet: 1 (validator-unknown 1); the next run tries again"
    );

    // An hour on, the node won't tell anymore: the facts are stored without it.
    deps.now = () => AFTER_AN_HOUR(25n);
    await indexTokens(deps, { mode: "run" });
    const [stored] = await store.checks();
    expect(stored.check.outflows.map((outflow) => outflow.leader)).toEqual([
      null,
    ]);
  });

  test("a pool that can't be read leaves its pulls unchecked", async () => {
    const { deps, calls } = dependencies({ tokens: [TT_B()] });
    deps.poolVaults = async () => null;
    await indexTokens(deps, { mode: "run" });
    expect(calls.checkPull).toEqual([]);
    expect(printed).toContain(
      "pulls that couldn't be checked yet: 1 (pool-unreadable 1); the next run tries again"
    );
  });

  test("a watch that fails on one pull still checks the others, and prints nothing of the error", async () => {
    const tokens = [TT_A()];
    const { deps } = dependencies({ tokens });
    const check = deps.checkPull;
    deps.checkPull = async (pull) => {
      if (pull.signature === "pull-a1")
        throw new Error(`fetch failed for ${SECRET_RPC_URL}`);
      return await check(pull);
    };
    await indexTokens(deps, { mode: "run" });
    expect(printed).toContain("pulls checked: 1");
    expect(printed).toContain(
      "pulls that couldn't be checked yet: 1 (failed 1); the next run tries again"
    );
    expectCountsOnly(tokens);
  });
});

describe("findings", () => {
  test("a front-run waits for a decision until its validator is listed", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      verdicts: { "pull-b1": "front-run" },
    };
    const { deps } = dependencies(scenario);
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 1, leak suspected 0)"
    );
    expectCountsOnly(scenario.tokens);

    // Another validator on the list settles nothing; the pull's own does.
    for (const [blocklist, ok] of [
      [[OTHER_VALIDATOR], false],
      [[VALIDATOR], true],
    ] as const)
      expect(
        await indexTokens(dependencies({ ...scenario, blocklist }).deps, {
          mode: "run",
        })
      ).toEqual({ ok });
    // Listing the pull as reviewed settles it too.
    expect(
      await indexTokens(
        dependencies({ ...scenario, reviewed: ["pull-b1"] }).deps,
        { mode: "run" }
      )
    ).toEqual({ ok: true });
  });

  test("a front-run with enough for a leak in other validators' slots: listing the validator leaves the leak waiting", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      verdicts: { "pull-b1": "front-run" },
      leaks: ["pull-b1"],
    };
    expect(
      await indexTokens(dependencies(scenario).deps, { mode: "run" })
    ).toEqual({ ok: false });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 1, leak suspected 0)"
    );

    // The validator is listed, also from an earlier pull: the rest still waits.
    printed.length = 0;
    const listed = dependencies({ ...scenario, blocklist: [VALIDATOR] });
    expect(await indexTokens(listed.deps, { mode: "run" })).toEqual({
      ok: false,
    });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 0, leak suspected 1)"
    );
    printed.length = 0;
    await indexTokens(listed.deps, { mode: "report" });
    expect(printed.slice(2)).toEqual([
      "leak suspected: pull pull-b1",
      `  token ${address(2)}, slot 25, place 18 in its block, paid 0.000000077 SOL`,
      `  produced by validator ${VALIDATOR}; window from slot -135`,
      `  a-leak: took 30 SOL, a sell, 100 slots earlier, inside the window, validator ${OTHER_VALIDATOR}`,
      "  once looked into, add to REVIEWED_TRANSACTIONS in app/lib/server/validator-blocklist.ts to settle it:",
      '    { signature: "pull-b1", settles: ["leak suspected"], reason: "<what was found>", since: "<today>" },',
    ]);

    // So does settling the front-run as reviewed: the leak is another matter.
    printed.length = 0;
    const frontRunOnly = dependencies({
      ...scenario,
      reviewed: [{ signature: "pull-b1", settles: ["front-run"] }],
    });
    expect(await indexTokens(frontRunOnly.deps, { mode: "run" })).toEqual({
      ok: false,
    });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 0, leak suspected 1)"
    );
    // And the leak settled alone leaves the front-run.
    printed.length = 0;
    const leakOnly = dependencies({
      ...scenario,
      reviewed: [{ signature: "pull-b1", settles: ["leak suspected"] }],
    });
    expect(await indexTokens(leakOnly.deps, { mode: "run" })).toEqual({
      ok: false,
    });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 1, leak suspected 0)"
    );

    // Listing the pull as reviewed for both settles all of it.
    expect(
      await indexTokens(
        dependencies({
          ...scenario,
          blocklist: [VALIDATOR],
          reviewed: ["pull-b1"],
        }).deps,
        { mode: "run" }
      )
    ).toEqual({ ok: true });
  });

  test("SOL taken out below every threshold is noted: counted, listed on request, and it waits for nobody", async () => {
    const tokens = [TT_B()];
    const { deps } = dependencies({
      tokens,
      verdicts: { "pull-b1": "noted" },
    });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect((await store.checks())[0].check.outflows).toHaveLength(1);
    expect(printed).toContain(
      "findings waiting for a decision: 0 (front-run 0, leak suspected 0)"
    );
    // A run says that there is one, and nothing of which.
    expect(printed.at(-1)).toBe(
      "pulls before which SOL left their pool without it amounting to a finding: 1 (--report --noted lists them)"
    );
    expectCountsOnly(tokens);
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: true });
    expect(printed.at(-1)).toBe(
      "pulls before which SOL left their pool without it amounting to a finding: 1 (--report --noted lists them)"
    );

    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: true });
    expect(printed).toEqual([
      "[index-tokens] report: 0 findings waiting for a decision, 0 pulls unchecked for more than an hour, 0 transactions not read whole",
      "",
      "pulls before which SOL left their pool without it amounting to a finding: 1 (--report --noted lists them)",
    ]);
    // Asked for, each is shown with what left its pool.
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report", noted: true })).toEqual({
      ok: true,
    });
    expect(printed.slice(1)).toEqual([
      "",
      "noted: pull pull-b1",
      `  token ${address(2)}, slot 25, place 18 in its block, paid 0.000000077 SOL`,
      `  produced by validator ${VALIDATOR}; window from slot -135`,
      `  a-sell: took 0.5 SOL, a sell, the pull's own slot, before it, validator ${VALIDATOR}`,
    ]);
  });

  test("listing a validator settles the pulls it front-ran up to that day; one it front-runs afterwards is a finding of its own", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      verdicts: { "pull-b1": "front-run" },
    };
    // The pull lands on 2027-01-15. Listed that day, or later: settled. A
    // later day settles once it has come.
    for (const [since, now] of [
      [THAT_DAY, undefined],
      ["2027-03-01", unix("2027-03-01T00:00:00Z")],
    ] as const)
      expect(
        await indexTokens(
          dependencies({
            ...scenario,
            ...(now === undefined ? {} : { now }),
            blocklist: [{ identity: VALIDATOR, since }],
          }).deps,
          { mode: "run" }
        )
      ).toEqual({ ok: true });

    // Listed the day before, or for a year: the pull reached a validator
    // Bench sends no pull to, and it sold first again.
    for (const since of ["2027-01-14", "2026-01-15"]) {
      printed.length = 0;
      const { deps } = dependencies({
        ...scenario,
        blocklist: [{ identity: VALIDATOR, since }],
      });
      expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
      expect(printed).toContain(
        "findings waiting for a decision: 1 (front-run 1, leak suspected 0)"
      );
      printed.length = 0;
      expect(await indexTokens(deps, { mode: "report" })).toEqual({
        ok: false,
      });
      expect(printed.slice(2)).toEqual([
        "front-run: pull pull-b1",
        `  token ${address(2)}, slot 25, place 18 in its block, paid 0.000000077 SOL`,
        `  produced by validator ${VALIDATOR}; window from slot -135`,
        `  a-sell: took 0.5 SOL, a sell, the pull's own slot, before it, validator ${VALIDATOR}`,
        `  that validator has been on VALIDATOR_BLOCKLIST since ${since}, and this pull landed after that day: it reached a validator Bench sends no pull to`,
        "  once looked into, add to REVIEWED_TRANSACTIONS in app/lib/server/validator-blocklist.ts to settle it:",
        '    { signature: "pull-b1", settles: ["front-run"], reason: "<what was found>", since: "<today>" },',
      ]);
    }

    // An entry without a day settles nothing: it has to say since when.
    for (const since of [
      "",
      "<today>",
      "15.01.2027",
      "2027-1-15",
      "2027-13-45",
      // November has 30 days: no day, though it reads as December 1.
      "2026-11-31",
      // Tomorrow, and a day weeks away: nothing was listed then yet.
      "2027-01-16",
      "2027-03-01",
    ]) {
      const { deps } = dependencies({
        ...scenario,
        blocklist: [{ identity: VALIDATOR, since }],
      });
      expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
      // And the report says what is wrong with the entry, not that the
      // pull came after it.
      printed.length = 0;
      await indexTokens(deps, { mode: "report" });
      expect(printed.slice(6)).toEqual([
        '  that validator is on VALIDATOR_BLOCKLIST in app/lib/server/validator-blocklist.ts, but its "since" names no day (YYYY-MM-DD, and not after today by UTC): with a day, the entry settles the pulls it front-ran up to that day',
        "  or, if this pull was looked into by itself, add to REVIEWED_TRANSACTIONS in the same file:",
        '    { signature: "pull-b1", settles: ["front-run"], reason: "<what was found>", since: "<today>" },',
      ]);
    }

    // Listing the pull as reviewed for it settles it.
    expect(
      await indexTokens(
        dependencies({
          ...scenario,
          blocklist: [{ identity: VALIDATOR, since: "2027-01-14" }],
          reviewed: [{ signature: "pull-b1", settles: ["front-run"] }],
        }).deps,
        { mode: "run" }
      )
    ).toEqual({ ok: true });
  });

  test("a day the calendar doesn't have settles nothing, whatever day it could be read as", async () => {
    // A pull that lands on 2 March 2027 at noon (UTC), read ten seconds
    // later. February has 28 days that year.
    const noon = slotAt("2027-03-02T12:00:00Z");
    const scenario: Scenario = {
      tokens: [
        token(2, 1, [
          { name: "pull-m", slot: noon, ran: [dlmmPulled(address(2), 1, 77n)] },
        ]),
      ],
      verdicts: { "pull-m": "front-run" },
      now: timeOf(noon) + 10n,
    };
    const listed = (since: string) =>
      dependencies({ ...scenario, blocklist: [{ identity: VALIDATOR, since }] })
        .deps;
    // The day it landed on settles it, and the days before don't.
    expect(await indexTokens(listed("2027-03-02"), { mode: "run" })).toEqual({
      ok: true,
    });
    for (const since of ["2027-03-01", "2027-02-28"])
      expect(await indexTokens(listed(since), { mode: "run" })).toEqual({
        ok: false,
      });
    // Read as dates, February 30 and 31 are March 2 and 3, which would
    // settle it; February 29 is March 1.
    for (const since of ["2027-02-29", "2027-02-30", "2027-02-31"]) {
      const deps = listed(since);
      expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
      printed.length = 0;
      expect(await indexTokens(deps, { mode: "report" })).toEqual({
        ok: false,
      });
      expect(printed[6]).toBe(
        '  that validator is on VALIDATOR_BLOCKLIST in app/lib/server/validator-blocklist.ts, but its "since" names no day (YYYY-MM-DD, and not after today by UTC): with a day, the entry settles the pulls it front-ran up to that day'
      );
    }
    // In a leap year February 29 is a day.
    expect(
      await indexTokens(
        dependencies({
          ...scenario,
          blocklist: [{ identity: VALIDATOR, since: "2028-02-29" }],
          now: unix("2028-02-29T00:00:00Z"),
        }).deps,
        { mode: "run" }
      )
    ).toEqual({ ok: true });
  });

  test("a day that hasn't begun by UTC settles nothing; from its first second it does", async () => {
    const noon = slotAt("2027-03-02T12:00:00Z");
    const scenario: Scenario = {
      tokens: [
        token(2, 1, [
          { name: "pull-m", slot: noon, ran: [dlmmPulled(address(2), 1, 77n)] },
        ]),
      ],
      verdicts: { "pull-m": "front-run" },
    };
    // The pull's validator is listed for the day after the pull.
    const at = (moment: string) =>
      dependencies({
        ...scenario,
        blocklist: [{ identity: VALIDATOR, since: "2027-03-03" }],
        now: unix(moment),
      }).deps;
    // Read on the day of the pull, the entry would settle every pull that
    // validator front-runs until the end of the next day.
    for (const moment of ["2027-03-02T12:00:10Z", "2027-03-02T23:59:59Z"]) {
      const deps = at(moment);
      expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
      printed.length = 0;
      await indexTokens(deps, { mode: "report" });
      expect(printed[6]).toBe(
        '  that validator is on VALIDATOR_BLOCKLIST in app/lib/server/validator-blocklist.ts, but its "since" names no day (YYYY-MM-DD, and not after today by UTC): with a day, the entry settles the pulls it front-ran up to that day'
      );
    }
    // Once that day has begun it is the day the validator was listed.
    for (const moment of ["2027-03-03T00:00:00Z", "2027-03-04T09:00:00Z"])
      expect(await indexTokens(at(moment), { mode: "run" })).toEqual({
        ok: true,
      });
  });

  test("a listed day ends at midnight UTC: a pull in its last second is settled, one in the next isn't", async () => {
    const tokens = [
      token(2, 1, [
        {
          name: "before-midnight",
          slot: slotAt("2027-03-02T23:59:59Z"),
          ran: [dlmmPulled(address(2), 1)],
        },
      ]),
      token(3, 1, [
        {
          name: "at-midnight",
          slot: slotAt("2027-03-03T00:00:00Z"),
          ran: [dlmmPulled(address(3), 1)],
        },
      ]),
    ];
    const { deps } = dependencies({
      tokens,
      verdicts: { "before-midnight": "front-run", "at-midnight": "front-run" },
      blocklist: [{ identity: VALIDATOR, since: "2027-03-02" }],
      now: unix("2027-03-03T00:00:10Z"),
    });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 1, leak suspected 0)"
    );
    printed.length = 0;
    await indexTokens(deps, { mode: "report" });
    const text = printed.join("\n");
    expect(text).toContain("front-run: pull at-midnight");
    expect(text).toContain(
      "  that validator has been on VALIDATOR_BLOCKLIST since 2027-03-02, and this pull landed after that day: it reached a validator Bench sends no pull to"
    );
    expect(text).not.toContain("before-midnight");
  });

  test("a suspected leak is settled only by listing the pull as reviewed", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      verdicts: { "pull-b1": "leak suspected" },
    };
    expect(
      await indexTokens(dependencies(scenario).deps, { mode: "run" })
    ).toEqual({ ok: false });
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 0, leak suspected 1)"
    );
    expect(
      await indexTokens(
        dependencies({ ...scenario, blocklist: [VALIDATOR] }).deps,
        { mode: "run" }
      )
    ).toEqual({ ok: false });
    expect(
      await indexTokens(
        dependencies({ ...scenario, reviewed: ["pull-b1"] }).deps,
        { mode: "run" }
      )
    ).toEqual({ ok: true });
  });
});

describe("transactions that weren't read whole", () => {
  /**
   * A pull whose call to itself is missing, after a collection for another
   * token: that it ran is known, what it paid isn't.
   */
  const pullWithoutItsEvent = (): Token =>
    token(7, 1, [
      {
        name: "odd-pull",
        slot: 20n,
        ran: [
          dlmmCollected({ mint: address(2) }),
          dlmmPulled(address(7), 1, 5_000_000_000n, { selfCall: null }),
        ],
      },
    ]);

  test("a pull without its own call's event is stored, checked and counted, and waits for a person", async () => {
    const tokens = [pullWithoutItsEvent()];
    const { deps, calls } = dependencies({ tokens });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(printed).toContain("transactions read: 1, events stored: 1");
    // The launch record's pull is in the database: no pull is missing.
    expect(printed.join("\n")).not.toContain("isn't stored");
    // It is checked as a pull that paid nothing: every share is larger.
    expect(calls.checkPull).toHaveLength(1);
    expect(calls.checkPull[0]).toMatchObject({
      signature: "odd-pull",
      paidLamports: 0n,
      keptLamports: 0n,
    });
    expect(printed).toContain("pulls checked: 1");
    expect(printed).toContain("transactions that weren't read whole: 1");
    expectCountsOnly(tokens);
  });

  test("it keeps waiting in every run and in the report, until it is listed as reviewed", async () => {
    const scenario: Scenario = { tokens: [pullWithoutItsEvent()] };
    const { deps, calls } = dependencies(scenario);
    await indexTokens(deps, { mode: "run" });
    // The next run reads nothing new: what waits is in the database.
    calls.transaction = 0;
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(calls.transaction).toBe(0);
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: false });

    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: false });
    expect(printed).toEqual([
      "[index-tokens] report: 0 findings waiting for a decision, 0 pulls unchecked for more than an hour, 1 transaction not read whole",
      "",
      "not read whole: transaction odd-pull",
      "  slot 20",
      `  token ${address(7)}: a pull stored without its amounts`,
      // A DLMM Pro instruction without its call to itself makes the
      // transaction unreadable too: a row of its own says so.
      `  token ${address(7)}: what Bench's program did in it can't be told`,
      "  its logs were cut off, or don't say what its instructions did; once looked at, add to REVIEWED_TRANSACTIONS in app/lib/server/validator-blocklist.ts:",
      '    { signature: "odd-pull", settles: ["not read whole"], reason: "<what was found>", since: "<today>" },',
    ]);

    const settled = dependencies({ ...scenario, reviewed: ["odd-pull"] });
    for (const mode of ["run", "dry-run", "report"] as const)
      expect(await indexTokens(settled.deps, { mode })).toEqual({ ok: true });
  });

  test("whoever stored them: rows another reader put in the database wait here too", async () => {
    // As a token's route stores them when it reads behind the job.
    const at = { signature: "odd" as Signature, slot: 30n, blockTime: 30n };
    const none = {
      pullNumber: null,
      paidLamports: null,
      keptLamports: null,
      feesLamports: null,
      benchFeesLamports: null,
      tokensSold: null,
      reseedLamports: null,
      restartPending: null,
    };
    await store.record(
      { mint: address(2), signature: at.signature, slot: 30n },
      [
        {
          ...at,
          ...none,
          mint: address(2),
          ordinal: 0,
          kind: "fees_collected",
        },
        { ...at, ...none, mint: address(2), ordinal: 1, kind: "unreadable" },
      ]
    );
    const { deps } = dependencies({ tokens: [] });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: false });
    expect(printed).toContain("transactions that weren't read whole: 1");
    printed.length = 0;
    await indexTokens(deps, { mode: "report" });
    expect(printed.slice(2, 6)).toEqual([
      "not read whole: transaction odd",
      "  slot 30",
      `  token ${address(2)}: a collection stored without its amounts`,
      `  token ${address(2)}: what Bench's program did in it can't be told`,
    ]);
  });

  test("a finding on a pull without its amounts says so", async () => {
    const scenario: Scenario = {
      tokens: [pullWithoutItsEvent()],
      verdicts: { "odd-pull": "leak suspected" },
    };
    const { deps } = dependencies(scenario);
    await indexTokens(deps, { mode: "run" });
    printed.length = 0;
    await indexTokens(deps, { mode: "report" });
    expect(printed[0]).toBe(
      "[index-tokens] report: 1 finding waiting for a decision, 0 pulls unchecked for more than an hour, 1 transaction not read whole"
    );
    expect(printed).toContain(
      `  token ${address(7)}, slot 20, place 18 in its block, paid an amount that wasn't read (it counts as nothing)`
    );
    // An entry settles what it names. Listed because its amounts weren't
    // read, before or after its check: the finding on it still waits.
    printed.length = 0;
    const amountsOnly = dependencies({
      ...scenario,
      reviewed: [{ signature: "odd-pull", settles: ["not read whole"] }],
    });
    expect(await indexTokens(amountsOnly.deps, { mode: "report" })).toEqual({
      ok: false,
    });
    expect(printed[0]).toBe(
      "[index-tokens] report: 1 finding waiting for a decision, 0 pulls unchecked for more than an hour, 0 transactions not read whole"
    );
    // And the finding settled leaves the amounts.
    printed.length = 0;
    const findingOnly = dependencies({
      ...scenario,
      reviewed: [{ signature: "odd-pull", settles: ["leak suspected"] }],
    });
    expect(await indexTokens(findingOnly.deps, { mode: "report" })).toEqual({
      ok: false,
    });
    expect(printed[0]).toBe(
      "[index-tokens] report: 0 findings waiting for a decision, 0 pulls unchecked for more than an hour, 1 transaction not read whole"
    );
    // One entry that names both settles the pull's finding and its transaction.
    expect(
      await indexTokens(
        dependencies({
          ...scenario,
          reviewed: [
            {
              signature: "odd-pull",
              settles: ["leak suspected", "not read whole"],
            },
          ],
        }).deps,
        { mode: "report" }
      )
    ).toEqual({ ok: true });
  });
});

describe("a dry run", () => {
  test("says what a run would read and check, and stores nothing", async () => {
    const tokens = [TT_A(), TT_B()];
    const { deps, calls } = dependencies({ tokens });
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: true });
    expect(printed).toEqual([
      "[index-tokens] dry run: nothing is stored",
      "live tokens: 2",
      "transactions a run would read: 5 (in 2 tokens)",
      "stored pulls a run would check: 0 (and every pull it stores)",
      ...NOTHING_WAITS,
    ]);
    expect(calls.transaction).toBe(0);
    expect(calls.checkPull).toEqual([]);
    expect(await store.cursor(address(1))).toBeNull();
    expect(await store.events(address(1))).toEqual([]);
    expectCountsOnly(tokens);
  });

  test("after a run, nothing is left to read, and what waits for a decision is still said", async () => {
    const scenario: Scenario = {
      tokens: [TT_B()],
      verdicts: { "pull-b1": "front-run" },
    };
    const { deps } = dependencies(scenario);
    await indexTokens(deps, { mode: "run" });
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: false });
    expect(printed).toContain("transactions a run would read: 0 (in 0 tokens)");
    expect(printed).toContain(
      "findings waiting for a decision: 1 (front-run 1, leak suspected 0)"
    );
  });

  test("a token that can't be read makes it not ok; one whose launch isn't final doesn't", async () => {
    const young: Token = { ...token(3, 0, []), launch: "not-final" };
    const { deps } = dependencies({
      tokens: [{ ...TT_A(), broken: true }, TT_B(), young],
    });
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: false });
    // Named by its mint, as a run names it, and nothing of the error.
    const at = printed.indexOf("tokens that couldn't be read: 1");
    expect(printed[at + 1]).toBe(`  ${address(1)}`);
    expect(printed[at + 2]).toBe(
      "stored pulls a run would check: 0 (and every pull it stores)"
    );
    expect(printed.join("\n")).not.toContain("secret-key");
    expect(printed).toContain("tokens whose launch isn't final yet: 1");
    expect(printed).toContain("transactions a run would read: 1 (in 1 token)");
  });

  test("after three tokens in a row that can't be read, it reads no more, and names the three", async () => {
    const broken = (seed: number) => ({ ...token(seed, 0, []), broken: true });
    const tokens = [broken(11), broken(12), broken(13), TT_B()];
    const { deps } = dependencies({ tokens });
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: false });
    const at = printed.indexOf(
      "tokens that couldn't be read: 3 (stopped after three in a row)"
    );
    expect(printed.slice(at + 1, at + 4)).toEqual(
      tokens.slice(0, 3).map(({ mint }) => `  ${mint}`)
    );
    expect(printed).toContain("transactions a run would read: 0 (in 0 tokens)");
    expect(printed.join("\n")).not.toContain(TT_B().mint);
  });
});

describe("the report", () => {
  test("with nothing waiting it says so, and is ok", async () => {
    const { deps } = dependencies({ tokens: [TT_B()] });
    await indexTokens(deps, { mode: "run" });
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: true });
    expect(printed).toEqual([
      "[index-tokens] report: 0 findings waiting for a decision, 0 pulls unchecked for more than an hour, 0 transactions not read whole",
    ]);
  });

  test("shows a front-run with its evidence and the entry that lists its validator", async () => {
    const { deps } = dependencies({
      tokens: [TT_B()],
      verdicts: { "pull-b1": "front-run" },
    });
    await indexTokens(deps, { mode: "run" });
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: false });
    expect(printed).toEqual([
      "[index-tokens] report: 1 finding waiting for a decision, 0 pulls unchecked for more than an hour, 0 transactions not read whole",
      "",
      "front-run: pull pull-b1",
      `  token ${address(2)}, slot 25, place 18 in its block, paid 0.000000077 SOL`,
      `  produced by validator ${VALIDATOR}; window from slot -135`,
      `  a-sell: took 0.5 SOL, a sell, the pull's own slot, before it, validator ${VALIDATOR}`,
      "  to list the validator, add to VALIDATOR_BLOCKLIST in app/lib/server/validator-blocklist.ts:",
      `    { identity: "${VALIDATOR}", reason: "front-ran the pull pull-b1 (slot 25)", since: "<today>" },`,
      "  or, if it was looked into and no validator is to be listed, add to REVIEWED_TRANSACTIONS in the same file:",
      '    { signature: "pull-b1", settles: ["front-run"], reason: "<what was found>", since: "<today>" },',
    ]);
  });

  test("shows what else left the pool with a front-run, and that listing the validator doesn't settle it", async () => {
    const { deps } = dependencies({
      tokens: [TT_B()],
      verdicts: { "pull-b1": "front-run" },
      leaks: ["pull-b1"],
    });
    await indexTokens(deps, { mode: "run" });
    printed.length = 0;
    await indexTokens(deps, { mode: "report" });
    expect(printed.slice(5)).toEqual([
      `  a-sell: took 0.5 SOL, a sell, the pull's own slot, before it, validator ${VALIDATOR}`,
      "  and in slots inside the window that aren't known to be that validator's, enough to suspect a leak by itself:",
      `  a-leak: took 30 SOL, a sell, 100 slots earlier, inside the window, validator ${OTHER_VALIDATOR}`,
      "  to list the validator, add to VALIDATOR_BLOCKLIST in app/lib/server/validator-blocklist.ts:",
      `    { identity: "${VALIDATOR}", reason: "front-ran the pull pull-b1 (slot 25)", since: "<today>" },`,
      "  or, if it was looked into and no validator is to be listed, add to REVIEWED_TRANSACTIONS in the same file:",
      '    { signature: "pull-b1", settles: ["front-run"], reason: "<what was found>", since: "<today>" },',
      '  either settles the front-run only: the rest then waits as leak suspected, until an entry in REVIEWED_TRANSACTIONS for this pull names "leak suspected"',
    ]);
  });

  test("shows a suspected leak without a validator to list, and a pull unchecked for too long", async () => {
    const scenario: Scenario = {
      tokens: [TT_A()],
      verdicts: { "pull-a1": "leak suspected" },
      unchecked: { "pull-a2": "vault-chain-broken" },
      now: AFTER_AN_HOUR(40n),
    };
    const { deps } = dependencies(scenario);
    await indexTokens(deps, { mode: "run" });
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: false });
    const text = printed.join("\n");
    expect(text).toContain("leak suspected: pull pull-a1");
    expect(text).not.toContain("VALIDATOR_BLOCKLIST");
    // Each comes with the entry that settles it, ready to paste.
    expect(text).toContain(
      "  once looked into, add to REVIEWED_TRANSACTIONS in app/lib/server/validator-blocklist.ts to settle it:\n" +
        '    { signature: "pull-a1", settles: ["leak suspected"], reason: "<what was found>", since: "<today>" },'
    );
    expect(text).toContain("unchecked: pull pull-a2");
    expect(text).toContain(
      '    { signature: "pull-a2", settles: ["unchecked"], reason: "<what was found>", since: "<today>" },'
    );
    // Each kind is settled by an entry that names it, and by no other.
    for (const [settles, ok] of [
      [["leak suspected"], false],
      [["unchecked"], false],
      [["not read whole", "front-run"], false],
      [["leak suspected", "unchecked"], true],
    ] as const)
      expect(
        await indexTokens(
          dependencies({
            ...scenario,
            reviewed: ["pull-a1", "pull-a2"].map((signature) => ({
              signature,
              settles,
            })),
          }).deps,
          { mode: "report" }
        )
      ).toEqual({ ok });
    expect(printed[0]).toBe(
      "[index-tokens] report: 1 finding waiting for a decision, 1 pull unchecked for more than an hour, 0 transactions not read whole"
    );
  });

  test("reads nothing from the chain", async () => {
    const { deps, calls } = dependencies({
      tokens: [{ ...TT_A(), broken: true }],
    });
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: true });
    expect(calls.transaction).toBe(0);
  });
});

describe("the command line", () => {
  test("one of the three modes", () => {
    for (const mode of ["dry-run", "run", "report"] as const)
      expect(parseIndexTokensArguments([`--${mode}`])).toEqual({
        help: false,
        options: { mode },
      });
    // The same one twice is still that one.
    expect(parseIndexTokensArguments(["--run", "--run"])).toEqual({
      help: false,
      options: { mode: "run" },
    });
  });

  test("help, wherever it stands", () => {
    expect(parseIndexTokensArguments(["--help"])).toEqual({ help: true });
    expect(parseIndexTokensArguments(["--run", "-h"])).toEqual({ help: true });
    expect(INDEX_TOKENS_USAGE).toContain("--report");
  });

  test("a run can be given how many transactions one pull's check reads", () => {
    expect(
      parseIndexTokensArguments(["--run", "--check-limit", "5000"])
    ).toEqual({ help: false, options: { mode: "run" }, checkLimit: 5000 });
    expect(parseIndexTokensArguments(["--check-limit", "1", "--run"])).toEqual({
      help: false,
      options: { mode: "run" },
      checkLimit: 1,
    });
    expect(INDEX_TOKENS_USAGE).toContain("--check-limit <n>");
  });

  test("a run can be given how many requests it makes for one token", () => {
    expect(
      parseIndexTokensArguments(["--run", "--read-limit", "20000"])
    ).toEqual({ help: false, options: { mode: "run" }, readLimit: 20000 });
    expect(
      parseIndexTokensArguments([
        "--read-limit",
        "7",
        "--run",
        "--check-limit",
        "9",
      ])
    ).toEqual({
      help: false,
      options: { mode: "run" },
      readLimit: 7,
      checkLimit: 9,
    });
    expect(INDEX_TOKENS_USAGE).toContain("--read-limit <n>");
  });

  test("a report can be asked for the noted pulls too", () => {
    expect(parseIndexTokensArguments(["--report", "--noted"])).toEqual({
      help: false,
      options: { mode: "report", noted: true },
    });
    expect(parseIndexTokensArguments(["--noted", "--report"])).toEqual({
      help: false,
      options: { mode: "report", noted: true },
    });
    expect(INDEX_TOKENS_USAGE).toContain("--noted");
  });

  test("anything else is a usage error", () => {
    for (const args of [
      [],
      ["--run", "--read-limit"],
      ["--run", "--read-limit", "0"],
      ["--run", "--read-limit", "12345678"],
      // Only a run reads, and only a report lists.
      ["--report", "--read-limit", "5000"],
      ["--dry-run", "--read-limit", "5000"],
      ["--run", "--noted"],
      ["--dry-run", "--noted"],
      ["--run", "--dry-run"],
      ["--max-sol", "1"],
      ["run"],
      // Not a whole number above 0, or no number at all.
      ["--run", "--check-limit"],
      ["--run", "--check-limit", "0"],
      ["--run", "--check-limit", "1.5"],
      ["--run", "--check-limit", "-3"],
      ["--run", "--check-limit", "12345678"],
      ["--run", "--check-limit", "--report"],
      // Only a run checks pulls.
      ["--report", "--check-limit", "5000"],
      ["--dry-run", "--check-limit", "5000"],
    ])
      expect(() => parseIndexTokensArguments(args)).toThrow(IndexUsageError);
  });
});

describe("a retired token: what the database holds of it waits for nothing", () => {
  const RETIRED = address(3);
  /** A retired token's rows, stored before DLMM Pro: a transaction that wasn't read whole, and a pull without a check, landed two hours ago. */
  async function storeRetiredRows() {
    const none = {
      pullNumber: null,
      paidLamports: null,
      keptLamports: null,
      feesLamports: null,
      benchFeesLamports: null,
      tokensSold: null,
      reseedLamports: null,
      restartPending: null,
    };
    const landed = START + 1_000n - 7_200n;
    await store.record(
      { mint: RETIRED, signature: "old-odd" as Signature, slot: 30n },
      [
        {
          ...none,
          signature: "old-odd" as Signature,
          slot: 30n,
          blockTime: landed,
          mint: RETIRED,
          ordinal: 0,
          kind: "unreadable",
        },
      ]
    );
    await store.record(
      { mint: RETIRED, signature: "old-pull" as Signature, slot: 31n },
      [
        {
          ...none,
          signature: "old-pull" as Signature,
          slot: 31n,
          blockTime: landed,
          mint: RETIRED,
          ordinal: 0,
          kind: "pulled",
          pullNumber: 1,
          paidLamports: 5_000_000_000n,
          keptLamports: 0n,
          feesLamports: 0n,
          benchFeesLamports: 0n,
          tokensSold: 0n,
          restartPending: false,
        },
      ]
    );
  }

  test("its rows are left out of a run, a dry run and the report: its pull isn't checked, and nothing waits", async () => {
    await storeRetiredRows();
    const { deps, calls } = dependencies({ tokens: [], retired: [RETIRED] });
    expect(await indexTokens(deps, { mode: "run" })).toEqual({ ok: true });
    expect(calls.checkPull).toHaveLength(0);
    expect(printed).toContain("pulls checked: 0");
    expect(printed).toContain("transactions that weren't read whole: 0");
    expect(await indexTokens(deps, { mode: "dry-run" })).toEqual({ ok: true });
    expect(printed).toContain(
      "stored pulls a run would check: 0 (and every pull it stores)"
    );
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: true });
    expect(printed).toEqual([
      "[index-tokens] report: 0 findings waiting for a decision, 0 pulls unchecked for more than an hour, 0 transactions not read whole",
    ]);
    // A live token's rows, the same ones, would wait.
    printed.length = 0;
    const live = dependencies({ tokens: [], retired: [] });
    expect(await indexTokens(live.deps, { mode: "report" })).toEqual({
      ok: false,
    });
    expect(printed[0]).toBe(
      "[index-tokens] report: 0 findings waiting for a decision, 1 pull unchecked for more than an hour, 1 transaction not read whole"
    );
  });

  test("which tokens are retired can't be read: a run and a dry run fail, the report says so and shows every row", async () => {
    await storeRetiredRows();
    const { deps, calls } = dependencies({ tokens: [], retired: "unreadable" });
    await expect(indexTokens(deps, { mode: "run" })).rejects.toThrow();
    await expect(indexTokens(deps, { mode: "dry-run" })).rejects.toThrow();
    expect(calls.checkPull).toHaveLength(0);
    printed.length = 0;
    expect(await indexTokens(deps, { mode: "report" })).toEqual({ ok: false });
    expect(printed.slice(0, 2)).toEqual([
      "[index-tokens] which tokens are retired can't be read now: their rows are shown too",
      "[index-tokens] report: 0 findings waiting for a decision, 1 pull unchecked for more than an hour, 1 transaction not read whole",
    ]);
    expect(printed.join("\n")).not.toContain("api-key");
  });
});
