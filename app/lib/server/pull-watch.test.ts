import "./test-env";
import { describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address, type Signature } from "@solana/kit";
import { benchEventsOf } from "./program-actions";
import {
  BLOCKHASH_LIFETIME_BLOCKS,
  checkPull,
  MAX_SIGNATURES_LISTED,
  MAX_TRANSACTIONS_READ,
  PULL_CONTEXT_SECONDS,
  PULL_THRESHOLDS,
  pullVerdict,
  SIGNATURE_PAGE_SIZE,
  SIGNATURES_LISTED_PER_TRANSACTION_READ,
  WINDOW_SEARCH_SLOTS,
  type PullThresholds,
  type PullWatchOptions,
} from "./pull-watch";
import {
  landed,
  ranClaim,
  ranCollect,
  ranPull,
  ranReseed,
} from "./test-bench-actions";
import {
  asCall,
  dlmmNames,
  landedCalls,
  ranDlmmClaim,
  ranDlmmCollect,
  ranDlmmPull,
} from "./test-dlmm-actions";
import type {
  ParsedBenchEvent,
  ParsedLogs,
  PullCheck,
  PullOutflow,
  PullToCheck,
  PullWatchRpc,
  WatchInstruction,
  WatchSignature,
  WatchTokenBalance,
  WatchTransaction,
} from "./token-events-types";

/** Bench's accounts and the recorded pool's, for DLMM Pro's instructions as they ran (test-dlmm-actions.ts). */
const DLMM_NAMES = await dlmmNames();

/** A distinct, valid address from a seed byte. */
const address = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const MINT = address(1);
const OTHER_MINT = address(2);
const POOL = address(3);
const TOKEN_VAULT = address(4);
const SOL_VAULT = address(5);
const BENCH_PAYER = address(6);
const OWNER = address(7);
const TRADER = address(8);
const TRADER_TOKENS = address(9);
const DAMM_V2 = address(10);
const SYSTEM_PROGRAM = address(11);
/** A validator's identity. */
const validator = (n: number) => address(100 + n);

const SOL = 1_000_000_000n;
/** What the fake pool trades at: a sell of one lamport brings the token vault this much. */
const TOKENS_PER_LAMPORT = 4n;

/** Where the pull lands in most tests. */
const PULL_SLOT = 10_000n;
/** Two and a half slots a second, as on the cluster: the context's 600 seconds are 1,500 slots. */
const timeOf = (slot: bigint) => 1_800_000_000n + (slot * 2n) / 5n;
/** The first slot inside the context of a pull in PULL_SLOT; the window starts at slot 9,849. */
const CONTEXT_START = PULL_SLOT - 1_500n;
/** Each validator leads four slots in a row, as on the cluster. */
const fourEach = (slot: bigint) => validator(Number((slot / 4n) % 150n));
/** Ten validators only: the one that leads a slot leads again every 40 slots. */
const tenValidators = (slot: bigint) => validator(Number((slot / 4n) % 10n));

const claimed = (feesClaimed: bigint, mint = MINT): ParsedBenchEvent => ({
  kind: "fees_claimed",
  mint,
  feesClaimed,
  benchFees: feesClaimed / 2n,
  paid: feesClaimed - feesClaimed / 2n,
});
const collected = (feesClaimed: bigint, mint = MINT): ParsedBenchEvent => ({
  kind: "fees_collected",
  mint,
  feesClaimed,
  benchFees: feesClaimed / 2n,
  kept: feesClaimed - feesClaimed / 2n,
});
const reseeded = (lamports: bigint, mint = MINT): ParsedBenchEvent => ({
  kind: "reseeded",
  mint,
  tokensSold: lamports * TOKENS_PER_LAMPORT,
  lamports,
});
const pulled = (paid: bigint, mint = MINT): ParsedBenchEvent => ({
  kind: "pulled",
  mint,
  pulls: 1,
  paid,
  kept: 0n,
  feesClaimed: 0n,
  benchFees: 0n,
  tokensSold: 0n,
  restartPending: false,
});

/** What a transaction does to the pool. */
type Move = {
  /** How the pool's SOL vault and its token vault change. */
  sol?: bigint;
  tokens?: bigint;
  /** Bench's events in it as Bench's reader reads them, and whether they are all of what ran. */
  events?: ParsedBenchEvent[];
  readable?: boolean;
  /** It landed and failed: nothing changes. */
  failed?: boolean;
  feePayer?: Address;
};

/**
 * One pool on a chain, as the watch's RPC shows it. A test adds transactions
 * in the ledger's order; the vaults' amounts before and after each follow
 * from the ones before, so the chain of amounts is whole unless a test
 * breaks it (`node`, or by changing a transaction it got back).
 *
 * Every slot from `firstSlot` on has a block unless it was skipped.
 */
function world(
  options: {
    firstSlot?: bigint;
    leaderOf?: (slot: bigint) => Address | null;
    timeOf?: (slot: bigint) => bigint;
  } = {}
) {
  const firstSlot = options.firstSlot ?? 0n;
  const leaderOf = options.leaderOf ?? fourEach;
  const time = options.timeOf ?? timeOf;

  /** Every landed transaction in the ledger's order, with its logs. */
  const ledger: WatchTransaction[] = [];
  /** What Bench's reader says of each, by its signature. */
  const readings = new Map<Signature, ParsedLogs>();
  /** Stretches of slots without a block. */
  const skipped: [bigint, bigint][] = [];
  /** What the pool's vaults hold; null until the launch creates them. */
  let vaults: { sol: bigint; tokens: bigint } | null = null;

  const calls = {
    block: [] as bigint[],
    blockSlots: [] as [bigint, bigint][],
    signaturesBefore: [] as { before: Signature; limit: number }[],
    transaction: [] as Signature[],
    leader: [] as bigint[],
    benchEvents: [] as { transaction: WatchTransaction; mint: Address }[],
  };
  /** What the node gets wrong or doesn't have. */
  const node = {
    /** Transactions its list of the SOL vault leaves out. */
    unlisted: new Set<Signature>(),
    /** Transactions and blocks it doesn't serve. */
    unserved: new Set<Signature>(),
    unservedBlocks: new Set<bigint>(),
    /** Transactions it serves its blocks without. */
    hiddenInBlocks: new Set<Signature>(),
    /** Blocks whose time it doesn't say. */
    timelessBlocks: new Set<bigint>(),
    /** Transactions whose time its list doesn't say. */
    timeless: new Set<Signature>(),
    /** Lists a slot's transactions oldest first: the wrong way round. */
    oldestFirstInSlot: false,
    /** The most entries it gives per page, however many are asked for; null: as many as asked for. */
    pageLimit: null as number | null,
  };

  const hasBlock = (slot: bigint) =>
    slot >= firstSlot &&
    !skipped.some(([from, to]) => slot >= from && slot <= to);

  function add(
    slot: bigint,
    move: Move = {},
    shape: {
      keys?: readonly Address[];
      /** How many of `keys`, from the first, signed it; absent: unknown, as from `getTransaction`. */
      signers?: number;
      creates?: boolean;
      /** No token program among its accounts: the node records no token amounts for it. */
      plain?: boolean;
    } = {}
  ): WatchTransaction {
    const last = ledger[ledger.length - 1];
    if (!hasBlock(slot) || (last && slot < last.slot))
      throw new Error("add transactions in the ledger's order, to a block");
    const signature = `signature${ledger.length + 1}` as Signature;
    const feePayer = move.feePayer ?? TRADER;
    // The vaults sit at other indexes in a pull (see `pull`).
    const accountKeys = shape.keys ?? [
      feePayer,
      DAMM_V2,
      POOL,
      TOKEN_VAULT,
      SOL_VAULT,
      TRADER_TOKENS,
    ];
    /** The balances of a transaction's token accounts: the trader's own first, which the watch must pass over. */
    const balances = (held: typeof vaults): WatchTokenBalance[] =>
      shape.plain
        ? []
        : [
            { account: TRADER_TOKENS, amount: 999n * SOL },
            ...(held
              ? [
                  { account: TOKEN_VAULT, amount: held.tokens },
                  { account: SOL_VAULT, amount: held.sol },
                ]
              : []),
          ]
            .map(({ account, amount }) => ({
              accountIndex: accountKeys.indexOf(account),
              amount,
            }))
            .filter(({ accountIndex }) => accountIndex >= 0);

    if (shape.plain && (move.sol || move.tokens))
      throw new Error("without a token program no token amount changes");
    const before = vaults;
    if (shape.creates) vaults = { sol: 0n, tokens: 0n };
    if (vaults && !move.failed)
      vaults = {
        sol: vaults.sol + (move.sol ?? 0n),
        tokens: vaults.tokens + (move.tokens ?? 0n),
      };
    if (vaults && (vaults.sol < 0n || vaults.tokens < 0n))
      throw new Error("a vault can't hold less than nothing");
    const line = `Program log: ${signature}`;
    readings.set(signature, {
      events: move.events ?? [],
      readable: move.readable ?? true,
    });
    const transaction: WatchTransaction = {
      signature,
      slot,
      blockTime: time(slot),
      failed: move.failed ?? false,
      accountKeys,
      ...(shape.signers === undefined ? {} : { signerCount: shape.signers }),
      preTokenBalances: balances(before),
      postTokenBalances: balances(vaults),
      logMessages: [line],
      // The watch reads none of them: whoever reads Bench's events may.
      instructions: [],
    };
    ledger.push(transaction);
    return transaction;
  }

  /** The SOL vault's transactions as the node lists them: the newest slot first. */
  function listed(): WatchSignature[] {
    const slots: WatchTransaction[][] = [];
    for (const transaction of [...ledger].reverse()) {
      if (
        !transaction.accountKeys.includes(SOL_VAULT) ||
        node.unlisted.has(transaction.signature)
      )
        continue;
      const slot = slots[slots.length - 1];
      if (slot && slot[0].slot === transaction.slot) slot.push(transaction);
      else slots.push([transaction]);
    }
    return slots
      .flatMap((slot) => (node.oldestFirstInSlot ? slot.reverse() : slot))
      .map(({ signature, slot, blockTime, failed }) => ({
        signature,
        slot,
        blockTime: node.timeless.has(signature) ? null : blockTime,
        failed,
      }));
  }

  const rpc: PullWatchRpc = {
    async block(slot) {
      calls.block.push(slot);
      if (!hasBlock(slot) || node.unservedBlocks.has(slot)) return null;
      return {
        slot,
        blockTime: node.timelessBlocks.has(slot) ? null : time(slot),
        leader: leaderOf(slot),
        // With accounts and balances only: a block read gives no logs and
        // no instructions.
        transactions: ledger
          .filter(
            (transaction) =>
              transaction.slot === slot &&
              !node.hiddenInBlocks.has(transaction.signature)
          )
          .map((transaction) => ({
            ...transaction,
            logMessages: null,
            instructions: null,
          })),
      };
    },
    async blockSlots(start, end) {
      calls.blockSlots.push([start, end]);
      const slots: bigint[] = [];
      for (
        let slot = start > firstSlot ? start : firstSlot;
        slot <= end;
        slot++
      )
        if (hasBlock(slot)) slots.push(slot);
      return slots;
    },
    async signaturesBefore(account, before, limit) {
      calls.signaturesBefore.push({ before, limit });
      if (account !== SOL_VAULT) return [];
      const list = listed();
      const at = list.findIndex((entry) => entry.signature === before);
      if (at < 0) throw new Error("the list doesn't hold that signature");
      return list.slice(
        at + 1,
        at + 1 + Math.min(limit, node.pageLimit ?? limit)
      );
    },
    async transaction(signature) {
      calls.transaction.push(signature);
      if (node.unserved.has(signature)) return null;
      return ledger.find((one) => one.signature === signature) ?? null;
    },
    async leader(slot) {
      calls.leader.push(slot);
      return leaderOf(slot);
    },
  };

  return {
    rpc,
    calls,
    node,
    leaderOf,
    deps: {
      rpc,
      // What Bench's reader says of the transaction (`Move.events` and
      // `Move.readable`): every event of it, whatever its token, so the
      // watch must pick its own. Asked only of a transaction that was
      // fetched, with its logs or without them: never of a copy out of a
      // block, which has neither logs nor instructions.
      async benchEvents(
        transaction: WatchTransaction,
        mint: Address
      ): Promise<ParsedLogs> {
        calls.benchEvents.push({ transaction, mint });
        if (!ledger.includes(transaction))
          throw new Error("asked of a transaction that wasn't fetched");
        return readings.get(transaction.signature)!;
      },
      benchPayer: BENCH_PAYER,
    },
    add,
    /** No block in the slots from `from` to `to`. */
    skip(from: bigint, to: bigint) {
      skipped.push([from, to]);
    },
    /** The launch: the pool and its two vaults are created, with the presale's SOL. */
    launch: (slot: bigint, lamports = 20n * SOL) =>
      add(
        slot,
        { sol: lamports, tokens: 21_000_000_000_000n, feePayer: BENCH_PAYER },
        { creates: true }
      ),
    buy: (slot: bigint, lamports: bigint) =>
      add(slot, { sol: lamports, tokens: -lamports * TOKENS_PER_LAMPORT }),
    sell: (slot: bigint, lamports: bigint) =>
      add(slot, { sol: -lamports, tokens: lamports * TOKENS_PER_LAMPORT }),
    /** A transaction that has nothing to do with the pool. */
    unrelated: (slot: bigint) =>
      add(slot, {}, { keys: [TRADER, DAMM_V2, TRADER_TOKENS] }),
    /**
     * A plain transfer that lists the pool's SOL vault as one more account.
     * It names no token program, so the node records no token amounts for
     * it: it can't have moved the vault. Anyone can send one for a fee.
     */
    dust: (slot: bigint) =>
      add(slot, {}, { keys: [TRADER, SYSTEM_PROGRAM, SOL_VAULT], plain: true }),
    /**
     * The owner's pull: it takes everything the SOL vault holds. As Bench
     * relays it since step 10: the owner pays the fee and Bench's payer signs
     * second, lending the rent. `sentBy: "bench-before"` is a pull from before,
     * which Bench's payer paid; `"owner"`, one Bench's payer didn't sign (and
     * `benchNamed`, which still names it among the accounts). `paid` and
     * `kept` are what its event says, by default all it took and nothing.
     */
    pull(
      slot: bigint,
      how: {
        paid?: bigint;
        kept?: bigint;
        sentBy?: "bench" | "bench-before" | "owner";
        benchNamed?: boolean;
      } = {}
    ): PullToCheck {
      if (!vaults) throw new Error("launch first");
      const paid = how.paid ?? vaults.sol;
      const rest = [POOL, SOL_VAULT, TOKEN_VAULT, DAMM_V2];
      const shapes = {
        bench: { keys: [OWNER, BENCH_PAYER, ...rest], signers: 2 },
        "bench-before": { keys: [BENCH_PAYER, OWNER, ...rest], signers: 2 },
        owner: {
          keys: [OWNER, ...rest, ...(how.benchNamed ? [BENCH_PAYER] : [])],
          signers: 1,
        },
      };
      const shape = shapes[how.sentBy ?? "bench"];
      const transaction = add(
        slot,
        {
          sol: -vaults.sol,
          tokens: -1_000n,
          events: [pulled(paid)],
          feePayer: shape.keys[0],
        },
        shape
      );
      return {
        signature: transaction.signature,
        slot,
        blockTime: time(slot),
        mint: MINT,
        tokenVault: TOKEN_VAULT,
        solVault: SOL_VAULT,
        paidLamports: paid,
        keptLamports: how.kept ?? 0n,
      };
    },
    /** The landed transaction with this signature, to change it. */
    landed(signature: Signature): WatchTransaction {
      const transaction = ledger.find((one) => one.signature === signature);
      if (!transaction) throw new Error("no such transaction");
      return transaction;
    },
  };
}

type World = ReturnType<typeof world>;

/** A pool launched long before the pull's context. */
function launched(options: Parameters<typeof world>[0] = {}) {
  const w = world(options);
  const launch = w.launch(1_000n);
  return { w, launch };
}

/** The check of `pull`, which must have gone through. */
async function checked(
  w: World,
  pull: PullToCheck,
  options?: PullWatchOptions
): Promise<PullCheck> {
  const result = await checkPull(w.deps, pull, options);
  if (!("checked" in result)) throw new Error(`unchecked: ${result.unchecked}`);
  return result.checked;
}

/** The verdict on `pull`, checked first. */
async function verdictOn(
  w: World,
  pull: PullToCheck,
  thresholds?: PullThresholds
) {
  return pullVerdict(await checked(w, pull), pull, thresholds);
}

/** The outflow the watch should report for a transaction of an earlier slot. */
const outflowOf = (
  w: World,
  transaction: WatchTransaction,
  solOutLamports: bigint,
  tokenDelta: bigint
): PullOutflow => ({
  signature: transaction.signature,
  slot: transaction.slot,
  blockTime: transaction.blockTime,
  txIndex: null,
  leader: w.leaderOf(transaction.slot),
  solOutLamports,
  tokenDelta,
});

/** What a check of `pull` holds where every slot has a block and Bench paid for the pull. */
const checkOf = (
  pull: PullToCheck,
  outflows: PullOutflow[],
  rest: Partial<PullCheck> = {}
): PullCheck => ({
  pullSignature: pull.signature,
  mint: MINT,
  slot: pull.slot,
  txIndex: 0,
  leader: fourEach(pull.slot),
  windowStartSlot: pull.slot - 151n,
  contextStartTime: pull.blockTime - 600n,
  outflows,
  ...rest,
});

/** The outflow the watch should report for a transaction it read out of its block, as the block's `txIndex`th. */
const blockOutflowOf = (
  w: World,
  transaction: WatchTransaction,
  txIndex: number,
  solOutLamports: bigint,
  tokenDelta: bigint
): PullOutflow => ({
  ...outflowOf(w, transaction, solOutLamports, tokenDelta),
  txIndex,
});

/**
 * What a check of `pull` holds where its window was read block by block,
 * every slot has a block and Bench paid for the pull: nothing before the
 * window was read, so the context starts one second after the window's
 * first block. The block before it may be of that same second.
 */
const blocksCheckOf = (
  pull: PullToCheck,
  outflows: PullOutflow[],
  rest: Partial<PullCheck> = {}
): PullCheck =>
  checkOf(pull, outflows, {
    contextStartTime: timeOf(pull.slot - 151n) + 1n,
    ...rest,
  });

/** The blocks such a check reads: the pull's own, then the window's 151, oldest first. */
const blocksReadFor = (pull: PullToCheck): bigint[] => [
  pull.slot,
  ...Array.from({ length: 151 }, (_, i) => pull.slot - 151n + BigInt(i)),
];

type Side = "preTokenBalances" | "postTokenBalances";

/** Takes the entry of `account` out of the transaction's balances before it or after it. */
function dropBalance(
  transaction: WatchTransaction,
  side: Side,
  account: Address
): void {
  transaction[side] = (transaction[side] ?? []).filter(
    (balance) =>
      balance.accountIndex !== transaction.accountKeys.indexOf(account)
  );
}

/** A transaction's entry in an address's transaction list. */
const listEntry = ({
  signature,
  slot,
  blockTime,
  failed,
}: WatchTransaction): WatchSignature => ({
  signature,
  slot,
  blockTime,
  failed,
});

describe("the constants", () => {
  test("151 blocks, 600 seconds, and the lines of a verdict", () => {
    expect(BLOCKHASH_LIFETIME_BLOCKS).toBe(151);
    expect(PULL_CONTEXT_SECONDS).toBe(600n);
    expect(PULL_THRESHOLDS).toEqual({
      // 0.01 SOL, 1%, 5% and 10%.
      frontRunLamports: SOL / 100n,
      frontRunShareBps: 100n,
      leakShareBps: 500n,
      leakTotalShareBps: 1_000n,
    });
  });

  test("1,000 transactions fetched, 50,000 entries of the list looked at, 1,000 asked for at a time", () => {
    expect(MAX_TRANSACTIONS_READ).toBe(1_000);
    expect(MAX_SIGNATURES_LISTED).toBe(50_000);
    // The most a node gives for one request.
    expect(SIGNATURE_PAGE_SIZE).toBe(1_000);
  });

  test("50 entries looked at for each transaction fetched: the default's 1,000 come to those 50,000", () => {
    expect(SIGNATURES_LISTED_PER_TRANSACTION_READ).toBe(50);
    expect(MAX_TRANSACTIONS_READ * SIGNATURES_LISTED_PER_TRANSACTION_READ).toBe(
      MAX_SIGNATURES_LISTED
    );
  });
});

describe("checkPull: what left the pool", () => {
  test("no other transactions: the chain starts at the launch, and nothing left", async () => {
    const { w, launch } = launched();
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    // The pull's block, the 151 blocks before it, the vault's list to its
    // end, and the one older transaction the chain starts from.
    expect(w.calls.block).toEqual([PULL_SLOT]);
    expect(w.calls.blockSlots).toEqual([[PULL_SLOT - 302n, PULL_SLOT - 1n]]);
    expect(w.calls.signaturesBefore).toEqual([
      { before: pull.signature, limit: SIGNATURE_PAGE_SIZE },
      { before: launch.signature, limit: SIGNATURE_PAGE_SIZE },
    ]);
    expect(w.calls.transaction).toEqual([launch.signature]);
    expect(w.calls.leader).toEqual([]);
    expect(w.calls.benchEvents).toEqual([]);
  });

  test("a buy before the pull brings SOL in: no outflow", async () => {
    const { w, launch } = launched();
    const buy = w.buy(9_990n, 2n * SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    expect(w.calls.transaction).toEqual([buy.signature, launch.signature]);
    // Its logs decide nothing, so nobody reads them.
    expect(w.calls.benchEvents).toEqual([]);
  });

  test("a sell takes SOL out: an outflow, with what the token vault gained", async () => {
    const { w } = launched();
    const sell = w.sell(9_990n, SOL / 2n);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL / 2n, 2n * SOL)]),
    });
    expect(w.calls.leader).toEqual([9_990n]);
    // Bench's events are asked of the whole transaction, for the pull's token.
    expect(w.calls.benchEvents).toEqual([{ transaction: sell, mint: MINT }]);
  });

  test("an outsider's deposit raises both vaults: no outflow. Their withdrawal lowers both: an outflow with tokens leaving", async () => {
    const { w } = launched();
    w.add(9_980n, { sol: SOL, tokens: 5n * SOL });
    const withdrawal = w.add(9_985n, { sol: -SOL / 4n, tokens: -2n * SOL });
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, withdrawal, SOL / 4n, -2n * SOL)]),
    });
  });

  test("the pull's own slot: a sell before the pull is an outflow, one after it isn't looked at", async () => {
    const { w, launch } = launched();
    w.unrelated(PULL_SLOT);
    const before = w.sell(PULL_SLOT, SOL / 4n);
    const failed = w.add(PULL_SLOT, { sol: -SOL, failed: true });
    const buy = w.buy(PULL_SLOT, SOL);
    const pull = w.pull(PULL_SLOT);
    w.buy(PULL_SLOT, SOL);
    const after = w.sell(PULL_SLOT, SOL / 2n);
    // A failed transaction is passed over, whatever the block shows of it:
    // not even its balances are asked for.
    failed.preTokenBalances = null;
    failed.postTokenBalances = null;

    const check = await checked(w, pull);
    expect(check).toEqual(
      checkOf(
        pull,
        [
          {
            signature: before.signature,
            slot: PULL_SLOT,
            blockTime: timeOf(PULL_SLOT),
            // Its place in the block, and the block's own leader.
            txIndex: 1,
            leader: fourEach(PULL_SLOT),
            solOutLamports: SOL / 4n,
            tokenDelta: SOL,
          },
        ],
        { txIndex: 4 }
      )
    );
    // The block gave the amounts. Only the one that took SOL out was fetched,
    // for its logs; the list's entries of the pull's slot were passed over.
    expect(w.calls.transaction).toEqual([launch.signature, before.signature]);
    expect(w.calls.transaction).not.toContain(failed.signature);
    expect(w.calls.transaction).not.toContain(buy.signature);
    expect(w.calls.transaction).not.toContain(after.signature);
    expect(w.calls.leader).toEqual([]);
    // Bench's events were asked of the transaction as it was fetched, with
    // its logs and instructions: the block's copy has neither.
    expect(w.calls.benchEvents).toEqual([{ transaction: before, mint: MINT }]);
    expect(w.calls.benchEvents[0].transaction.logMessages).not.toBeNull();
    expect(w.calls.benchEvents[0].transaction.instructions).not.toBeNull();
    expect(pullVerdict(check, pull)).toEqual({
      verdict: "front-run",
      outflows: check.outflows,
      leak: [],
    });
  });

  test("a failed transaction changed nothing and isn't read", async () => {
    const { w } = launched();
    const failed = w.add(9_990n, { sol: -SOL, failed: true });
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    expect(w.calls.transaction).not.toContain(failed.signature);
  });

  test("each outflow carries the validator of its slot, asked once per slot", async () => {
    const { w } = launched();
    const first = w.sell(9_900n, SOL);
    const second = w.sell(9_900n, SOL);
    const third = w.sell(9_950n, SOL);
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    expect(check.outflows.map((outflow) => outflow.signature)).toEqual([
      first.signature,
      second.signature,
      third.signature,
    ]);
    expect(check.outflows.map((outflow) => outflow.leader)).toEqual([
      fourEach(9_900n),
      fourEach(9_900n),
      fourEach(9_950n),
    ]);
    expect(w.calls.leader).toEqual([9_900n, 9_950n]);
  });

  test("a validator that can't be told anymore is null", async () => {
    const { w } = launched({ leaderOf: () => null });
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    expect(check.leader).toBeNull();
    expect(check.outflows).toEqual([
      { ...outflowOf(w, sell, SOL, 4n * SOL), leader: null },
    ]);
  });

  test("an outflow that doesn't name the token vault moved no tokens", async () => {
    const { w } = launched();
    const lone = w.add(
      9_990n,
      { sol: -5_000n },
      { keys: [TRADER, POOL, SOL_VAULT] }
    );
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, lone, 5_000n, 0n),
    ]);
  });
});

describe("checkPull: what Bench's own events account for", () => {
  test("a claim, a collection and a restart take exactly what their events say: no outflow", async () => {
    const { w } = launched();
    const claim = w.add(9_900n, {
      sol: -60_011n,
      events: [claimed(60_011n)],
      feePayer: BENCH_PAYER,
    });
    const collection = w.add(9_910n, {
      sol: -120_010n,
      events: [collected(120_010n)],
    });
    const restart = w.add(9_920n, {
      sol: -16_472n,
      tokens: 4_200_000n,
      events: [reseeded(16_472n)],
    });
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    // The events were asked for with each transaction and the pull's token.
    expect(w.calls.benchEvents).toEqual(
      [claim, collection, restart].map((transaction) => ({
        transaction,
        mint: MINT,
      }))
    );
  });

  test("a sell in the same transaction as a collection: only the excess counts", async () => {
    const { w } = launched();
    const both = w.add(9_900n, {
      sol: -(120_010n + SOL / 2n),
      tokens: 2n * SOL,
      events: [collected(120_010n)],
    });
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, both, SOL / 2n, 2n * SOL),
    ]);
  });

  test("several events in one transaction add up", async () => {
    const { w } = launched();
    const all = w.add(9_900n, {
      sol: -(60_011n + 120_010n + 16_472n + 1n),
      events: [claimed(60_011n), collected(120_010n), reseeded(16_472n)],
    });
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, all, 1n, 0n),
    ]);
  });

  test("a claim and a collection take exactly what their events say: no outflow", async () => {
    const { w } = launched();
    const claim = w.add(9_900n, {
      sol: -60_011n,
      events: [claimed(60_011n)],
      feePayer: BENCH_PAYER,
    });
    const collection = w.add(9_910n, {
      sol: -120_010n,
      events: [collected(120_010n)],
    });
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    // The events were asked for with each transaction and the pull's token.
    expect(w.calls.benchEvents).toEqual(
      [claim, collection].map((transaction) => ({ transaction, mint: MINT }))
    );
  });

  test("a claim and a collection in one transaction add up", async () => {
    const { w } = launched();
    const both = w.add(9_900n, {
      sol: -(60_011n + 120_010n + 1n),
      events: [claimed(60_011n), collected(120_010n)],
    });
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, both, 1n, 0n),
    ]);
  });

  test("events that account for more than left the vault leave no outflow", async () => {
    const { w } = launched();
    // A collection and a buy: the vault lost less than the fees.
    w.add(9_900n, { sol: 50_000n - 120_010n, events: [collected(120_010n)] });
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([]);
  });

  test("an earlier pull of the same token is the owner's own: left out", async () => {
    const { w } = launched();
    w.pull(9_900n);
    w.buy(9_950n, 3n * SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
  });

  test("logs that can't be read to their end account for nothing", async () => {
    const { w } = launched();
    const collection = w.add(9_900n, {
      sol: -120_010n,
      events: [collected(120_010n)],
      readable: false,
    });
    // Not even for a pull: nothing is taken from logs that don't add up.
    const earlier = w.add(9_950n, {
      sol: -SOL,
      events: [pulled(SOL)],
      readable: false,
    });
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, collection, 120_010n, 0n),
      outflowOf(w, earlier, SOL, 0n),
    ]);
  });

  test("a transaction the node gives without logs is asked of Bench's reader all the same: what it reads is excused, what it can't read accounts for nothing", async () => {
    const { w } = launched();
    // As a DAMM v2 collection reads without its logs.
    const unread = w.add(9_900n, {
      sol: -120_010n,
      events: [collected(120_010n)],
      readable: false,
    });
    unread.logMessages = null;
    // As a DLMM Pro collection reads without its logs: from its call to itself.
    const read = w.add(9_950n, {
      sol: -30_000n,
      events: [collected(30_000n)],
    });
    read.logMessages = null;
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, unread, 120_010n, 0n),
    ]);
    expect(w.calls.benchEvents).toEqual([
      { transaction: unread, mint: MINT },
      { transaction: read, mint: MINT },
    ]);
  });

  test("another token's events account for nothing here", async () => {
    const { w } = launched();
    const other = w.add(9_900n, {
      sol: -120_010n,
      events: [collected(120_010n, OTHER_MINT), pulled(SOL, OTHER_MINT)],
    });
    const pull = w.pull(PULL_SLOT);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, other, 120_010n, 0n),
    ]);
  });

  test("in the pull's own slot too: the logs are fetched, and only the excess counts", async () => {
    const { w } = launched();
    const both = w.add(PULL_SLOT, {
      sol: -(120_010n + SOL),
      tokens: 4n * SOL,
      events: [collected(120_010n)],
    });
    const collection = w.add(PULL_SLOT, {
      sol: -30_000n,
      events: [collected(30_000n)],
    });
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    expect(check.outflows).toEqual([
      {
        ...outflowOf(w, both, SOL, 4n * SOL),
        txIndex: 0,
      },
    ]);
    expect(w.calls.transaction).toContain(collection.signature);
  });
});

describe("checkPull: the window and the context", () => {
  test("skipped slots stretch the window: 151 blocks span more than 151 slots", async () => {
    // The same sell, 180 slots before the pull, with and without 50 skipped
    // slots in between.
    const stretched = launched();
    stretched.w.skip(9_900n, 9_949n);
    const plain = launched();
    for (const { w } of [stretched, plain]) w.sell(9_820n, SOL);
    const pulls = [stretched, plain].map(({ w }) => w.pull(PULL_SLOT));

    const inside = await checked(stretched.w, pulls[0]);
    expect(inside.windowStartSlot).toBe(9_799n);
    expect(stretched.w.calls.blockSlots).toEqual([[9_698n, 9_999n]]);
    // 1 SOL of 20: 5%, inside the window.
    expect(pullVerdict(inside, pulls[0]).verdict).toBe("leak suspected");

    const outside = await checked(plain.w, pulls[1]);
    expect(outside.windowStartSlot).toBe(9_849n);
    expect(outside.outflows).toEqual(inside.outflows);
    expect(pullVerdict(outside, pulls[1]).verdict).toBe("noted");
  });

  test("more slots are asked for until 151 blocks are covered", async () => {
    const { w } = launched();
    // Of the 302 slots before the pull, 62 have a block.
    w.skip(9_750n, 9_989n);
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    expect(w.calls.blockSlots).toEqual([
      [9_698n, 9_999n],
      [9_094n, 9_697n],
    ]);
    // The other 89 blocks are the slots from 9,697 down.
    expect(check.windowStartSlot).toBe(9_609n);
  });

  test("a short chain: the window starts at the earliest block there is", async () => {
    const w = world({ firstSlot: 9_950n });
    w.launch(9_960n);
    const sell = w.sell(9_970n, SOL);
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    expect(check.windowStartSlot).toBe(9_950n);
    expect(check.outflows).toEqual([outflowOf(w, sell, SOL, 4n * SOL)]);
    // Asked back to slot 0, each stretch twice as long as the one before.
    expect(w.calls.blockSlots).toEqual([
      [9_698n, 9_999n],
      [9_094n, 9_697n],
      [7_886n, 9_093n],
      [5_470n, 7_885n],
      [638n, 5_469n],
      [0n, 637n],
    ]);
  });

  test("a chain that starts at slot 0, and a pull with no block before it", async () => {
    const w = world();
    w.launch(10n);
    const pull = w.pull(100n);
    expect((await checked(w, pull)).windowStartSlot).toBe(0n);
    expect(w.calls.blockSlots).toEqual([[0n, 99n]]);

    const first = world({ firstSlot: 500n });
    first.launch(500n);
    const alone = first.pull(500n);
    expect((await checked(first, alone)).windowStartSlot).toBe(500n);
  });

  test("a local chain that forks a cluster starts far from slot 0: the search stops", async () => {
    const fork = 400_000_000n;
    const w = world({ firstSlot: fork });
    w.launch(fork + 10n);
    const pull = w.pull(fork + 40n);
    expect((await checked(w, pull)).windowStartSlot).toBe(fork);
    // Nine stretches, each ending where the one before began, reaching
    // exactly as far back as the search goes.
    expect(w.calls.blockSlots).toHaveLength(9);
    expect(w.calls.blockSlots[0]).toEqual([pull.slot - 302n, pull.slot - 1n]);
    for (let i = 1; i < w.calls.blockSlots.length; i++)
      expect(w.calls.blockSlots[i][1]).toBe(w.calls.blockSlots[i - 1][0] - 1n);
    expect(w.calls.blockSlots[8][0]).toBe(pull.slot - WINDOW_SEARCH_SLOTS);
  });

  test("a pull Bench's payer didn't sign didn't come through Bench: no window", async () => {
    for (const benchNamed of [false, true]) {
      const { w } = launched();
      const sell = w.sell(9_000n, SOL);
      // Named among its accounts but not a signer counts as not signed.
      const pull = w.pull(PULL_SLOT, { sentBy: "owner", benchNamed });
      const check = await checked(w, pull);
      expect(check).toEqual(
        checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)], {
          windowStartSlot: null,
        })
      );
      expect(w.calls.blockSlots).toEqual([]);
    }
  });

  test("a pull Bench's payer paid for, as before step 10, came through Bench too: the window", async () => {
    const { w } = launched();
    const pull = w.pull(PULL_SLOT, { sentBy: "bench-before" });
    expect((await checked(w, pull)).windowStartSlot).toBe(pull.slot - 151n);
  });

  test("the context starts 600 seconds before the pull: that second counts, the one before it doesn't", async () => {
    const { w, launch } = launched();
    const before = w.sell(CONTEXT_START - 1n, SOL);
    const first = w.sell(CONTEXT_START, SOL);
    const pull = w.pull(PULL_SLOT);
    expect(timeOf(CONTEXT_START)).toBe(pull.blockTime - 600n);
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, first, SOL, 4n * SOL),
    ]);
    // The one before it is read, as the chain's start: nothing older is.
    expect(w.calls.transaction).toEqual([first.signature, before.signature]);
    expect(w.calls.transaction).not.toContain(launch.signature);
  });

  test("where blocks are slow, the window reaches back further than the context: it is read to its start", async () => {
    // Ten seconds a slot: the context is 60 slots, the window 151.
    const { w } = launched({ timeOf: (slot) => 1_800_000_000n + slot * 10n });
    const sell = w.sell(PULL_SLOT - 100n, SOL);
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    expect(sell.blockTime!).toBeLessThan(check.contextStartTime);
    expect(check.outflows).toEqual([outflowOf(w, sell, SOL, 4n * SOL)]);
    expect(pullVerdict(check, pull).verdict).toBe("leak suspected");
  });

  test("a transaction whose time the node's list doesn't say is read as inside the context", async () => {
    const { w } = launched();
    const old = w.sell(5_000n, SOL);
    w.node.timeless.add(old.signature);
    const pull = w.pull(PULL_SLOT);
    // The transaction itself still says its time.
    expect((await checked(w, pull)).outflows).toEqual([
      outflowOf(w, old, SOL, 4n * SOL),
    ]);

    old.blockTime = null;
    expect((await checked(w, pull)).outflows).toEqual([
      { ...outflowOf(w, old, SOL, 4n * SOL), blockTime: null },
    ]);
  });

  test("a long list is read page by page, and a page shorter than asked for isn't its end", async () => {
    const { w, launch } = launched();
    const buys = Array.from({ length: 150 }, (_, i) =>
      w.buy(9_000n + BigInt(i), 1_000n)
    );
    const pull = w.pull(PULL_SLOT);
    // This node gives 100 entries at a time, however many are asked for.
    w.node.pageLimit = 100;
    expect((await checked(w, pull)).outflows).toEqual([]);
    expect(w.calls.signaturesBefore).toEqual([
      { before: pull.signature, limit: SIGNATURE_PAGE_SIZE },
      { before: buys[50].signature, limit: SIGNATURE_PAGE_SIZE },
      { before: launch.signature, limit: SIGNATURE_PAGE_SIZE },
    ]);
    expect(w.calls.transaction).toHaveLength(151);
  });

  test("an entry the node lists twice is read once", async () => {
    const { w, launch } = launched();
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    // Every page begins with its first entry twice.
    const rpc: PullWatchRpc = {
      ...w.rpc,
      signaturesBefore: async (...asked) => {
        const page = await w.rpc.signaturesBefore(...asked);
        return page.length > 0 ? [page[0], ...page] : page;
      },
    };
    expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)]),
    });
    expect(w.calls.transaction).toEqual([sell.signature, launch.signature]);
  });
});

describe("checkPull: the order inside a slot", () => {
  test("two transactions of one earlier slot, listed the wrong way round, are ordered by their amounts", async () => {
    for (const oldestFirstInSlot of [true, false]) {
      const { w } = launched();
      const first = w.sell(9_900n, SOL);
      const second = w.sell(9_900n, 2n * SOL);
      const pull = w.pull(PULL_SLOT);
      w.node.oldestFirstInSlot = oldestFirstInSlot;
      expect(await checkPull(w.deps, pull)).toEqual({
        checked: checkOf(pull, [
          outflowOf(w, first, SOL, 4n * SOL),
          outflowOf(w, second, 2n * SOL, 8n * SOL),
        ]),
      });
    }
  });

  test("amounts that repeat inside a slot don't lead the ordering into a dead end", async () => {
    for (const oldestFirstInSlot of [true, false]) {
      const { w } = launched();
      // 20 → 19 → 18 → 19 → 17 SOL: two transactions start at 19, and only
      // one of them can come last.
      const first = w.sell(9_900n, SOL);
      const second = w.sell(9_900n, SOL);
      w.buy(9_900n, SOL);
      const fourth = w.sell(9_900n, 2n * SOL);
      const pull = w.pull(PULL_SLOT);
      w.node.oldestFirstInSlot = oldestFirstInSlot;
      expect((await checked(w, pull)).outflows).toEqual([
        outflowOf(w, first, SOL, 4n * SOL),
        outflowOf(w, second, SOL, 4n * SOL),
        outflowOf(w, fourth, 2n * SOL, 8n * SOL),
      ]);
    }
  });

  test("the slot the chain starts from is read whole, and nothing in it is judged", async () => {
    for (const oldestFirstInSlot of [true, false]) {
      const { w, launch } = launched();
      const first = w.sell(5_000n, SOL);
      const second = w.sell(5_000n, 2n * SOL);
      const pull = w.pull(PULL_SLOT);
      w.node.oldestFirstInSlot = oldestFirstInSlot;
      expect(await checkPull(w.deps, pull)).toEqual({
        checked: checkOf(pull, []),
      });
      expect([...w.calls.transaction].sort()).toEqual(
        [first.signature, second.signature].sort()
      );
      expect(w.calls.transaction).not.toContain(launch.signature);
    }
  });

  test("nothing in the slot the chain starts from is judged, whichever of its entries the list says no time for", async () => {
    const { w } = launched();
    const first = w.sell(5_000n, SOL);
    const second = w.sell(5_000n, 2n * SOL);
    const pull = w.pull(PULL_SLOT);
    // An entry without a time reads as inside the context. The other one of
    // its slot shows that the slot lies before it.
    for (const timeless of [first, second]) {
      w.node.timeless.clear();
      w.node.timeless.add(timeless.signature);
      expect(await checkPull(w.deps, pull)).toEqual({
        checked: checkOf(pull, []),
      });
    }
  });

  test("the list's own order across pages doesn't matter either", async () => {
    const { w } = launched();
    // A slot's transactions spread over two pages, the wrong way round.
    const sells = Array.from({ length: 120 }, () => w.sell(9_900n, 1_000n));
    const pull = w.pull(PULL_SLOT);
    w.node.pageLimit = 100;
    w.node.oldestFirstInSlot = true;
    expect(
      (await checked(w, pull)).outflows.map((outflow) => outflow.signature)
    ).toEqual(sells.map((sell) => sell.signature));
  });

  test("a slot whose transactions fit no order is a break in the chain, even if each of them fits somewhere", async () => {
    for (const oldestFirstInSlot of [true, false]) {
      const { w } = launched();
      // 20 → 19 → 18 → 19 SOL, and the list leaves the one in the middle
      // out. Both that are left end at 19, where the pull found the vault,
      // and one of them starts at 20, where the launch left it.
      w.sell(9_900n, SOL);
      const middle = w.sell(9_900n, SOL);
      w.buy(9_900n, SOL);
      const pull = w.pull(PULL_SLOT);
      w.node.unlisted.add(middle.signature);
      w.node.oldestFirstInSlot = oldestFirstInSlot;
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "vault-chain-broken",
      });
    }
  });
});

describe("checkPull: unchecked, never clean", () => {
  test("the node doesn't serve the pull's block", async () => {
    const { w } = launched();
    const pull = w.pull(PULL_SLOT);
    w.node.unservedBlocks.add(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "block-unavailable",
    });
    expect(w.calls.signaturesBefore).toEqual([]);
  });

  test("the pull is missing from its block", async () => {
    const { w } = launched();
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, { ...pull, slot: PULL_SLOT - 1n })).toEqual({
      unchecked: "pull-not-in-block",
    });
    expect(
      await checkPull(w.deps, {
        ...pull,
        signature: "another" as Signature,
      })
    ).toEqual({ unchecked: "pull-not-in-block" });
  });

  test("the block holds the pull as a failed transaction", async () => {
    const { w } = launched();
    const pull = w.pull(PULL_SLOT);
    w.landed(pull.signature).failed = true;
    expect(await checkPull(w.deps, pull)).toEqual({ unchecked: "pull-failed" });
  });

  test("the node doesn't serve a transaction: one in the context, the one the chain starts from, one of the pull's own slot", async () => {
    const context = launched();
    const sell = context.w.sell(9_990n, SOL);
    const start = launched();
    const own = launched();
    const before = own.w.sell(PULL_SLOT, SOL);
    const missing = [
      { ...context, signature: sell.signature },
      { ...start, signature: start.launch.signature },
      { ...own, signature: before.signature },
    ];
    for (const { w, signature } of missing) {
      const pull = w.pull(PULL_SLOT);
      w.node.unserved.add(signature);
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "transaction-unavailable",
      });
    }
  });

  test("a break in the vault's chain: the list leaves a transaction out", async () => {
    // Whichever one it is: between two others, the newest, or the oldest of
    // the context, where only the chain's start shows the gap.
    for (const left of [0, 1, 2]) {
      const { w } = launched();
      const sells = [
        w.sell(9_000n, SOL),
        w.sell(9_500n, SOL),
        w.sell(9_990n, SOL),
      ];
      const pull = w.pull(PULL_SLOT);
      w.node.unlisted.add(sells[left].signature);
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "vault-chain-broken",
      });
    }
  });

  test("a break in the vault's chain: the only transaction of the context is left out", async () => {
    const { w } = launched();
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    w.node.unlisted.add(sell.signature);
    // The launch left 20 SOL, the pull found 19.
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "vault-chain-broken",
    });
  });

  test("a break in the vault's chain: a transaction listed as failed that did move the vault", async () => {
    const { w } = launched();
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    const rpc: PullWatchRpc = {
      ...w.rpc,
      signaturesBefore: async (...asked) =>
        (await w.rpc.signaturesBefore(...asked)).map((entry) =>
          entry.signature === sell.signature
            ? { ...entry, failed: true }
            : entry
        ),
    };
    expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual({
      unchecked: "vault-chain-broken",
    });
  });

  test("a break in the vault's chain: in the pull's own slot", async () => {
    const { w } = launched();
    const before = w.sell(PULL_SLOT, SOL);
    const pull = w.pull(PULL_SLOT);
    // The block shows the sell leaving less than the pull then found.
    before.postTokenBalances = (before.postTokenBalances ?? []).map(
      (balance) =>
        balance.accountIndex === before.accountKeys.indexOf(SOL_VAULT)
          ? { ...balance, amount: balance.amount - 1n }
          : balance
    );
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "vault-chain-broken",
    });
  });

  test("a missing balance entry: the SOL vault's amount before a transaction, and none after it", async () => {
    // Inside the window, in the pull's own slot, and in the slot the chain
    // starts from.
    for (const slot of [9_990n, PULL_SLOT, 5_000n]) {
      const { w } = launched();
      const sell = w.sell(slot, SOL);
      const pull = w.pull(PULL_SLOT);
      dropBalance(sell, "postTokenBalances", SOL_VAULT);
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "balance-missing",
      });
    }
  });

  test("a missing balance entry: the SOL vault's amount before a transaction that didn't create it", async () => {
    // With an older transaction before it, in an earlier slot or its own.
    for (const [older, slot] of [
      [9_980n, 9_990n],
      [9_980n, PULL_SLOT],
      [PULL_SLOT, PULL_SLOT],
    ]) {
      const { w } = launched();
      w.sell(older, SOL);
      const sell = w.sell(slot, SOL);
      const pull = w.pull(PULL_SLOT);
      dropBalance(sell, "preTokenBalances", SOL_VAULT);
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "balance-missing",
      });
    }
  });

  test("balances the node didn't give say nothing: a transaction that names the vault without them can't be passed over", async () => {
    const sides: Side[][] = [
      ["preTokenBalances"],
      ["postTokenBalances"],
      ["preTokenBalances", "postTokenBalances"],
    ];
    // Inside the window, in the pull's own slot, and in the slot the chain
    // starts from.
    for (const slot of [9_990n, PULL_SLOT, 5_000n])
      for (const missing of sides) {
        const { w } = launched();
        const buy = w.buy(slot, SOL);
        const pull = w.pull(PULL_SLOT);
        for (const side of missing) buy[side] = null;
        expect(await checkPull(w.deps, pull)).toEqual({
          unchecked: "balance-missing",
        });
      }
    // A plain transfer too: without its lists nobody can tell that it is one.
    for (const slot of [9_990n, PULL_SLOT, 5_000n]) {
      const { w } = launched();
      const dust = w.dust(slot);
      const pull = w.pull(PULL_SLOT);
      dust.preTokenBalances = null;
      dust.postTokenBalances = null;
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "balance-missing",
      });
    }
  });

  test("a transaction the node lists for the vault and serves without the vault among its accounts: nothing can be said", async () => {
    const { w } = launched();
    const buy = w.buy(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    // As if the vault came from a lookup table the node didn't resolve: the
    // list still names the transaction, its accounts no longer hold the vault.
    const entry = listEntry(buy);
    buy.accountKeys = buy.accountKeys.filter((key) => key !== SOL_VAULT);
    const rpc: PullWatchRpc = {
      ...w.rpc,
      signaturesBefore: async (account, before, limit) => {
        const page = await w.rpc.signaturesBefore(account, before, limit);
        return before === pull.signature ? [entry, ...page] : page;
      },
    };
    expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual({
      unchecked: "balance-missing",
    });
  });

  test("a missing balance entry: the pull's own, which must show what it found in the vault", async () => {
    const breaks: ((landed: WatchTransaction) => void)[] = [
      (landed) => dropBalance(landed, "preTokenBalances", SOL_VAULT),
      // No amounts at all: any other transaction would be passed over.
      (landed) => {
        landed.preTokenBalances = [];
        landed.postTokenBalances = [];
      },
      (landed) => {
        landed.preTokenBalances = null;
      },
      (landed) => {
        landed.postTokenBalances = null;
      },
    ];
    for (const breakIt of breaks) {
      const { w } = launched();
      const pull = w.pull(PULL_SLOT);
      breakIt(w.landed(pull.signature));
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "balance-missing",
      });
    }
  });

  test("a missing balance entry: an outflow's token vault, on one side or on both", async () => {
    const sides: Side[][] = [
      ["preTokenBalances"],
      ["postTokenBalances"],
      ["preTokenBalances", "postTokenBalances"],
    ];
    for (const slot of [9_990n, PULL_SLOT]) {
      for (const missing of sides) {
        const { w } = launched();
        const sell = w.sell(slot, SOL);
        const pull = w.pull(PULL_SLOT);
        for (const side of missing) dropBalance(sell, side, TOKEN_VAULT);
        expect(await checkPull(w.deps, pull)).toEqual({
          unchecked: "balance-missing",
        });
      }
    }
  });

  test("the list ends inside the context, and not at the vault's creation: the node doesn't have it all", async () => {
    const { w, launch } = launched();
    w.buy(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    w.node.unlisted.add(launch.signature);
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "history-incomplete",
    });
  });

  test("a node that lists nothing at all before the pull proves nothing", async () => {
    const { w } = launched();
    const pull = w.pull(PULL_SLOT);
    const rpc: PullWatchRpc = { ...w.rpc, signaturesBefore: async () => [] };
    expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual({
      unchecked: "history-incomplete",
    });
  });

  test("a pull minutes after the launch is checked: the list ends at the vault's creation", async () => {
    const w = world();
    w.launch(9_800n);
    const sell = w.sell(9_900n, SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)]),
    });
  });

  test("a pull in the launch's own slot is checked too", async () => {
    const w = world();
    w.launch(PULL_SLOT);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [], { txIndex: 1 }),
    });
    expect(w.calls.transaction).toEqual([]);
  });

  test("an RPC error is passed on as it is, whichever call it comes from", async () => {
    const methods = [
      "block",
      "blockSlots",
      "signaturesBefore",
      "transaction",
      "leader",
    ] as const;
    for (const method of methods) {
      const { w } = launched();
      w.sell(9_990n, SOL);
      const pull = w.pull(PULL_SLOT);
      const error = new Error("fetch failed");
      const rpc: PullWatchRpc = {
        ...w.rpc,
        [method]: async () => {
          throw error;
        },
      };
      const thrown = await checkPull({ ...w.deps, rpc }, pull).catch(
        (caught: unknown) => caught
      );
      expect(thrown).toBe(error);
    }
  });
});

describe("checkPull: a transaction that names the vault and can't have moved it", () => {
  test("a plain transfer that names the vault blocks nothing, wherever it is, and a sell beside it is still found", async () => {
    // In the pull's own block before it; inside the window; and long before
    // the context, as the newest transaction of the vault before it.
    for (const slot of [PULL_SLOT, PULL_SLOT - 20n, 3_000n]) {
      const { w, launch } = launched();
      const buy = w.buy(2_000n, 30n * SOL);
      const dust = w.dust(slot);
      const sell = w.sell(PULL_SLOT, 5n * SOL);
      const pull = w.pull(PULL_SLOT);
      const inBlock = slot === PULL_SLOT;

      const check = await checked(w, pull);
      expect(check).toEqual(
        checkOf(
          pull,
          [
            {
              ...outflowOf(w, sell, 5n * SOL, 20n * SOL),
              txIndex: inBlock ? 1 : 0,
            },
          ],
          { txIndex: inBlock ? 2 : 1 }
        )
      );
      expect(pullVerdict(check, pull)).toEqual({
        verdict: "front-run",
        outflows: check.outflows,
        leak: [],
      });
      // An earlier one is fetched, found to hold no amount of the vault and
      // read past: the chain starts from the buy behind it.
      expect(w.calls.transaction).toEqual([
        ...(inBlock ? [] : [dust.signature]),
        buy.signature,
        sell.signature,
      ]);
      expect(w.calls.transaction).not.toContain(launch.signature);
    }
  });

  test("a quiet pool and one plain transfer that names its vault: clean", async () => {
    const { w } = launched();
    w.buy(2_000n, 30n * SOL);
    w.dust(9_000n);
    const pull = w.pull(PULL_SLOT);
    expect(await verdictOn(w, pull)).toEqual({
      verdict: "clean",
      outflows: [],
      leak: [],
    });
  });

  test("a transaction that named the vault's address before the vault existed is passed over", async () => {
    const w = world();
    // Someone sent lamports to the address the vault would get. The node
    // recorded token amounts for it, and none for the vault.
    const early = w.add(900n, {});
    const launch = w.launch(9_800n);
    const pull = w.pull(PULL_SLOT);
    expect(early.preTokenBalances).not.toEqual([]);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    // It was read, and the list then ended where it must: at the vault's
    // creation.
    expect(w.calls.transaction).toEqual([launch.signature, early.signature]);

    // It doesn't stand in for the creation: a list that ends at it, without
    // the launch, isn't all of the vault's history.
    w.node.unlisted.add(launch.signature);
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "history-incomplete",
    });
  });

  test("what is passed over can't start the chain: it starts from the first transaction behind that moved the vault", async () => {
    const { w, launch } = launched();
    const start = w.buy(2_000n, SOL);
    const parked = [w.dust(3_000n), w.dust(8_000n), w.dust(8_000n)];
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)]),
    });
    expect(w.calls.transaction).toEqual([
      sell.signature,
      parked[2].signature,
      parked[1].signature,
      parked[0].signature,
      start.signature,
    ]);
    expect(w.calls.transaction).not.toContain(launch.signature);
  });

  test("a transaction the list leaves out just inside the context is still caught, with plain transfers parked around it", async () => {
    const { w } = launched();
    w.buy(2_000n, SOL);
    // Parked where the chain would start if any listed transaction could
    // start it: the gap behind it would never show.
    w.dust(CONTEXT_START - 1n);
    const sell = w.sell(CONTEXT_START, SOL);
    w.dust(CONTEXT_START + 1n);
    const pull = w.pull(PULL_SLOT);
    // Listed, the sell is the context's one outflow.
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)]),
    });
    // Left out: the buy left 21 SOL, and the pull found 20.
    w.node.unlisted.add(sell.signature);
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "vault-chain-broken",
    });
  });

  test("the slot the chain starts from can hold plain transfers too: it is still read to its end", async () => {
    const { w, launch } = launched();
    const first = w.dust(5_000n);
    const sell = w.sell(5_000n, SOL);
    const last = w.dust(5_000n);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    expect(w.calls.transaction).toEqual([
      last.signature,
      sell.signature,
      first.signature,
    ]);
    expect(w.calls.transaction).not.toContain(launch.signature);
  });

  test("a transaction that shows the vault's amount unchanged is no outflow, and the chain can start from it", async () => {
    const { w, launch } = launched();
    // Both name the vault and show its amount, the same before and after.
    const start = w.add(5_000n, {});
    const idle = w.add(9_990n, {});
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, []),
    });
    expect(w.calls.transaction).toEqual([idle.signature, start.signature]);
    expect(w.calls.transaction).not.toContain(launch.signature);
  });

  test("a transaction that did move the vault can't hide behind missing amounts: the chain breaks", async () => {
    // Inside the window, in the pull's own slot, and where the chain would
    // start.
    for (const slot of [9_990n, PULL_SLOT, 5_000n]) {
      const { w } = launched();
      const sell = w.sell(slot, SOL);
      const pull = w.pull(PULL_SLOT);
      // The node shows no amounts for it at all, as for a plain transfer.
      sell.preTokenBalances = [];
      sell.postTokenBalances = [];
      expect(await checkPull(w.deps, pull)).toEqual({
        unchecked: "vault-chain-broken",
      });
    }
  });
});

describe("checkPull: the limits", () => {
  test("only what is fetched counts: failed transactions and those of the pull's own slot cost nothing", async () => {
    const { w, launch } = launched();
    for (let i = 0; i < 4; i++)
      w.add(9_900n + BigInt(i), { sol: -SOL, failed: true });
    for (let i = 0; i < 3; i++) w.buy(PULL_SLOT, 1_000n);
    const pull = w.pull(PULL_SLOT);
    // Seven entries of the list in front of the launch, and only the launch
    // to fetch.
    expect(await checkPull(w.deps, pull, { maxTransactions: 1 })).toEqual({
      checked: checkOf(pull, [], { txIndex: 3 }),
    });
    expect(w.calls.transaction).toEqual([launch.signature]);
    // The list was enough: no block but the pull's own was read.
    expect(w.calls.block).toEqual([PULL_SLOT]);
  });

  test("reached inside the window, or before it with nothing read there: the list can't check the pull, and the window's blocks are read", async () => {
    // Four buys inside the window, and the launch for the chain to start
    // from.
    const { w } = launched();
    for (let i = 0; i < 4; i++) w.buy(9_900n + BigInt(i), 1_000n);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: checkOf(pull, []),
    });
    expect(w.calls.block).toEqual([PULL_SLOT]);
    // Without room for the launch nothing before the window was read; with
    // less, not even the window; with none, nothing at all.
    for (const maxTransactions of [4, 3, 0]) {
      w.calls.transaction.length = 0;
      w.calls.block.length = 0;
      expect(await checkPull(w.deps, pull, { maxTransactions })).toEqual({
        checked: blocksCheckOf(pull, []),
      });
      // Never one more of the list than allowed is fetched.
      expect(w.calls.transaction).toHaveLength(maxTransactions);
      expect(w.calls.block).toEqual(blocksReadFor(pull));
    }
  });

  test("without a limit of its own, a check fetches 1,000 transactions of the list", async () => {
    // 1,001 plain transfers inside the window.
    const { w } = launched();
    for (let i = 0; i <= MAX_TRANSACTIONS_READ; i++)
      w.dust(9_850n + BigInt(Math.floor(i / 10)));
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: blocksCheckOf(pull, []),
    });
    expect(w.calls.transaction).toHaveLength(MAX_TRANSACTIONS_READ);
    expect(w.calls.block).toEqual(blocksReadFor(pull));
    // A caller can raise it: room for all of them and the launch, and the
    // list is enough.
    w.calls.block.length = 0;
    expect(
      await checkPull(w.deps, pull, {
        maxTransactions: MAX_TRANSACTIONS_READ + 2,
      })
    ).toEqual({ checked: checkOf(pull, []) });
    expect(w.calls.block).toEqual([PULL_SLOT]);
  });

  test("a flood in the context before the window: the check stands with a shorter context, and the window's outflow is still reported", async () => {
    const { w } = launched();
    const behind = w.sell(8_600n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_000n + BigInt(i));
    const start = w.buy(9_700n, SOL);
    const early = w.sell(9_750n, SOL);
    const sell = w.sell(9_990n, 5n * SOL);
    const pull = w.pull(PULL_SLOT);

    // Room for the three in front of the flood and for seven of the flood.
    const check = await checked(w, pull, { maxTransactions: 10 });
    expect(check).toEqual(
      checkOf(
        pull,
        [
          outflowOf(w, early, SOL, 4n * SOL),
          outflowOf(w, sell, 5n * SOL, 20n * SOL),
        ],
        // One second after the block of the buy, which the chain now starts
        // from: everything from then on was read.
        { contextStartTime: timeOf(start.slot) + 1n }
      )
    );
    expect(check.contextStartTime).toBeGreaterThan(
      pull.blockTime - PULL_CONTEXT_SECONDS
    );
    expect(w.calls.transaction).toHaveLength(10);
    // 5 SOL of the 19 there were, inside the window, in another validator's
    // slot.
    expect(pullVerdict(check, pull).verdict).toBe("leak suspected");

    // With room for everything the context is whole, and holds the sell
    // behind the flood too.
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [
        outflowOf(w, behind, SOL, 4n * SOL),
        outflowOf(w, early, SOL, 4n * SOL),
        outflowOf(w, sell, 5n * SOL, 20n * SOL),
      ]),
    });
  });

  test("a context that is cut short never starts earlier than it was asked for, and stays as asked for where the block's time isn't known", async () => {
    // A list that says no times: everything in it reads as inside the
    // context, back to the limit.
    const timeless = launched();
    const old = [5_000n, 6_000n, 7_000n].map((slot) =>
      timeless.w.buy(slot, SOL)
    );
    const sold = timeless.w.sell(9_990n, SOL);
    const first = timeless.w.pull(PULL_SLOT);
    for (const { signature } of [...old, sold])
      timeless.w.node.timeless.add(signature);
    // Room for the sell and the buys of slots 7,000 and 6,000. The chain
    // starts from slot 6,000, long before the 10 minutes: they were read
    // whole.
    expect(
      await checkPull(timeless.w.deps, first, { maxTransactions: 3 })
    ).toEqual({
      checked: checkOf(first, [outflowOf(timeless.w, sold, SOL, 4n * SOL)]),
    });

    // The slot the chain starts from has no time, in the list or in its
    // transaction.
    const { w } = launched();
    for (let i = 0; i < 20; i++) w.dust(9_000n + BigInt(i));
    const start = w.buy(9_700n, SOL);
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    w.node.timeless.add(start.signature);
    start.blockTime = null;
    expect(await checkPull(w.deps, pull, { maxTransactions: 10 })).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)]),
    });
  });

  test("the slot at which the limit is reached isn't whole: what was read of it is dropped", async () => {
    const { w } = launched();
    for (let i = 0; i < 4; i++) w.sell(9_000n, 1_000n);
    const start = w.buy(9_500n, SOL);
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    // Room for the sell, the buy and two of the four in slot 9,000. Those
    // two would chain, and the chain would seem to start from their slot.
    expect(await checkPull(w.deps, pull, { maxTransactions: 4 })).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)], {
        contextStartTime: timeOf(start.slot) + 1n,
      }),
    });
    expect(w.calls.transaction).toHaveLength(4);
  });

  test("reached in the slot the chain would start from: the oldest slot of the context starts it instead", async () => {
    const { w } = launched();
    for (let i = 0; i < 5; i++) w.buy(5_000n, 1_000n);
    const inContext = w.sell(9_000n, SOL);
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    // Room for all seven: the chain starts from slot 5,000, and the context
    // is whole.
    expect(await checkPull(w.deps, pull, { maxTransactions: 7 })).toEqual({
      checked: checkOf(pull, [
        outflowOf(w, inContext, SOL, 4n * SOL),
        outflowOf(w, sell, SOL, 4n * SOL),
      ]),
    });
    // One fewer, and slot 5,000 can't be read whole. The context's sell
    // starts the chain, and is no longer judged.
    expect(await checkPull(w.deps, pull, { maxTransactions: 6 })).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)], {
        contextStartTime: timeOf(inContext.slot) + 1n,
      }),
    });
  });

  test("a pull that didn't come through Bench has its whole context judged: none of it can be cut, and it has no window to read block by block", async () => {
    for (const [sentBy, cut] of [
      ["bench", true],
      ["owner", false],
    ] as const) {
      const { w } = launched();
      for (let i = 0; i < 20; i++) w.dust(9_000n + BigInt(i));
      const start = w.buy(9_700n, SOL);
      const pull = w.pull(PULL_SLOT, { sentBy });
      expect(await checkPull(w.deps, pull, { maxTransactions: 10 })).toEqual(
        cut
          ? {
              checked: checkOf(pull, [], {
                contextStartTime: timeOf(start.slot) + 1n,
              }),
            }
          : { unchecked: "too-many-transactions" }
      );
      // Neither of them reads a block besides the pull's own.
      expect(w.calls.block).toEqual([PULL_SLOT]);
    }
  });

  test("a pull without a window stays unchecked wherever the limit is reached: its 10 minutes are too many blocks to read", async () => {
    // The same flood that a pull with a window is checked through, block by
    // block.
    const { w } = launched();
    w.sell(9_860n, 5n * SOL);
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT, { sentBy: "owner" });
    for (const maxTransactions of [20, 5, 0]) {
      expect(await checkPull(w.deps, pull, { maxTransactions })).toEqual({
        unchecked: "too-many-transactions",
      });
    }
    expect(w.calls.block).toEqual([PULL_SLOT, PULL_SLOT, PULL_SLOT]);
    expect(w.calls.blockSlots).toEqual([]);
  });

  test("the entries looked at are bounded too: a flood of failed transactions before the window cuts the context short", async () => {
    const { w } = launched();
    for (let i = 0; i < MAX_SIGNATURES_LISTED; i++)
      w.add(9_000n, { failed: true });
    const start = w.buy(9_700n, SOL);
    const sell = w.sell(9_990n, 5n * SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, 5n * SOL, 20n * SOL)], {
        contextStartTime: timeOf(start.slot) + 1n,
      }),
    });
    // None of the failed ones was fetched: the list itself ran out, at its
    // 50,001st entry.
    expect(w.calls.transaction).toEqual([sell.signature, start.signature]);
    expect(w.calls.signaturesBefore).toHaveLength(
      MAX_SIGNATURES_LISTED / SIGNATURE_PAGE_SIZE + 1
    );
  });

  test("a node that answers every page with the same entries: its list is given up on at the first page that brings nothing new", async () => {
    for (const [sentBy, hasWindow] of [
      ["bench", true],
      ["owner", false],
    ] as const) {
      const { w } = launched();
      const buy = w.buy(9_990n, SOL);
      const pull = w.pull(PULL_SLOT, { sentBy });
      let pages = 0;
      const rpc: PullWatchRpc = {
        ...w.rpc,
        signaturesBefore: async () => {
          pages += 1;
          return [listEntry(buy)];
        },
      };
      // The entry is inside the window, where nothing can be cut: the
      // window's blocks are read instead. Without a window that is the end.
      expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual(
        hasWindow
          ? { checked: blocksCheckOf(pull, []) }
          : { unchecked: "too-many-transactions" }
      );
      expect(w.calls.transaction).toEqual([buy.signature]);
      expect(pages).toBe(2);
      expect(w.calls.block).toEqual(
        hasWindow ? blocksReadFor(pull) : [PULL_SLOT]
      );
    }
  });

  test("a list that stops moving on before the window: the check stands on what was read whole", async () => {
    const { w } = launched();
    const last = w.buy(9_000n, SOL);
    const start = w.buy(9_700n, SOL);
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    // After its first page the node gives that page's last entry again,
    // whatever it is asked for.
    const rpc: PullWatchRpc = {
      ...w.rpc,
      signaturesBefore: async (_account, before) =>
        before === pull.signature
          ? [sell, start, last].map(listEntry)
          : [listEntry(last)],
    };
    expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, SOL, 4n * SOL)], {
        contextStartTime: timeOf(start.slot) + 1n,
      }),
    });
  });

  test("entries the node gave before count too: one new entry a page among old ones doesn't keep the list being read", async () => {
    for (const [sentBy, hasWindow] of [
      ["bench", true],
      ["owner", false],
    ] as const) {
      const { w } = launched();
      const buy = w.buy(9_990n, SOL);
      const pull = w.pull(PULL_SLOT, { sentBy });
      let pages = 0;
      const rpc: PullWatchRpc = {
        ...w.rpc,
        signaturesBefore: async (_account, _before, limit) => {
          pages += 1;
          // A failed transaction nobody has seen yet, inside the window,
          // and the buy again for the rest of the page.
          return [
            {
              signature: `failed${pages}` as Signature,
              slot: 9_980n,
              blockTime: timeOf(9_980n),
              failed: true,
            },
            ...Array.from({ length: limit - 1 }, () => listEntry(buy)),
          ];
        },
      };
      // The limit on entries is reached inside the window too: its blocks
      // are read instead, if it has one.
      expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual(
        hasWindow
          ? { checked: blocksCheckOf(pull, []) }
          : { unchecked: "too-many-transactions" }
      );
      // The buy was fetched once, and nothing else. Every entry of every
      // page was counted: the 50,001st is the first of the 51st page.
      expect(w.calls.transaction).toEqual([buy.signature]);
      expect(pages).toBe(MAX_SIGNATURES_LISTED / SIGNATURE_PAGE_SIZE + 1);
      expect(w.calls.block).toEqual(
        hasWindow ? blocksReadFor(pull) : [PULL_SLOT]
      );
    }
  });

  test("the entries looked at follow the transactions fetched, 50 for each, and are never fewer than 50,000", async () => {
    /**
     * How many entries a check looks at before it gives the list up. Each
     * page of this node's list is one failed transaction nobody has seen
     * yet, inside the window, and the list is longer than any limit here: a
     * check without one would come to its end.
     */
    const lookedAt = async (
      options?: PullWatchOptions,
      sentBy: "bench" | "owner" = "owner"
    ) => {
      const { w } = launched();
      const pull = w.pull(PULL_SLOT, { sentBy });
      let pages = 0;
      const rpc: PullWatchRpc = {
        ...w.rpc,
        signaturesBefore: async () => {
          pages += 1;
          if (pages > 3 * MAX_SIGNATURES_LISTED) return [];
          return [
            {
              signature: `failed${pages}` as Signature,
              slot: 9_980n,
              blockTime: timeOf(9_980n),
              failed: true,
            },
          ];
        },
      };
      // Given up inside the window: its blocks are read instead, if the
      // pull has one.
      expect(await checkPull({ ...w.deps, rpc }, pull, options)).toEqual(
        sentBy === "bench"
          ? { checked: blocksCheckOf(pull, []) }
          : { unchecked: "too-many-transactions" }
      );
      // Failed transactions, all of them: not one was fetched.
      expect(w.calls.transaction).toEqual([]);
      // The last page asked for held the one entry too many.
      return pages - 1;
    };

    // Without a limit of its own.
    expect(await lookedAt()).toBe(MAX_SIGNATURES_LISTED);
    // Fewer transactions to fetch are no fewer entries to look at.
    for (const maxTransactions of [MAX_TRANSACTIONS_READ - 1, 1])
      expect(await lookedAt({ maxTransactions })).toBe(MAX_SIGNATURES_LISTED);
    // More are 50 more for each, from the first one above the default.
    expect(await lookedAt({ maxTransactions: MAX_TRANSACTIONS_READ + 1 })).toBe(
      MAX_SIGNATURES_LISTED + SIGNATURES_LISTED_PER_TRANSACTION_READ
    );
    expect(await lookedAt({ maxTransactions: 2 * MAX_TRANSACTIONS_READ })).toBe(
      2 * MAX_SIGNATURES_LISTED
    );
    // For a pull with a window as for one without.
    expect(
      await lookedAt({ maxTransactions: 2 * MAX_TRANSACTIONS_READ }, "bench")
    ).toBe(2 * MAX_SIGNATURES_LISTED);
    // A limit that is no number raises nothing, and takes no limit away.
    expect(await lookedAt({ maxTransactions: Number.NaN })).toBe(
      MAX_SIGNATURES_LISTED
    );
  });

  test("a pull that didn't come through Bench, behind 50,000 failed transactions that name the vault: unchecked at the default limit, checked once the limit is raised", async () => {
    const { w, launch } = launched();
    // A holder's sell two minutes before the pull: 3 of the 20 SOL.
    const sell = w.sell(PULL_SLOT - 300n, 3n * SOL);
    // Then the failed ones, spread over 280 slots after it: 5,000 lamports
    // each to send, 0.25 SOL for all of them.
    for (let i = 0; i < MAX_SIGNATURES_LISTED; i++) {
      const later = BigInt(Math.floor((i * 280) / MAX_SIGNATURES_LISTED));
      w.add(PULL_SLOT - 290n + later, { failed: true });
    }
    // The owner sent the pull themselves: no window, and so no blocks to
    // read in the list's place.
    const pull = w.pull(PULL_SLOT, { sentBy: "owner" });

    // The default: the list's 50,001st entry is the sell, and the check
    // ends there without having fetched anything.
    expect(await checkPull(w.deps, pull)).toEqual({
      unchecked: "too-many-transactions",
    });
    expect(w.calls.transaction).toEqual([]);

    // Room for one more transaction is room for 50 more entries: the list
    // is read to the launch, and the sell behind the failed ones is found.
    const check = await checked(w, pull, {
      maxTransactions: MAX_TRANSACTIONS_READ + 1,
    });
    expect(check).toEqual(
      checkOf(pull, [outflowOf(w, sell, 3n * SOL, 12n * SOL)], {
        windowStartSlot: null,
      })
    );
    expect(w.calls.transaction).toEqual([sell.signature, launch.signature]);
    // 3 SOL of the 20 there were, with the whole context for a window.
    expect(pullVerdict(check, pull).verdict).toBe("leak suspected");
    // Neither check read a block besides the pull's own.
    expect(w.calls.block).toEqual([PULL_SLOT, PULL_SLOT]);
  });
});

describe("checkPull: the logs of transactions that came out of a block", () => {
  test("in the pull's own slot they have an allowance of their own, as large as the list's: past it an outflow counts in full", async () => {
    const { w, launch } = launched();
    const first = w.add(PULL_SLOT, {
      sol: -30_000n,
      events: [collected(30_000n)],
    });
    const second = w.add(PULL_SLOT, {
      sol: -40_000n,
      events: [collected(40_000n)],
    });
    const pull = w.pull(PULL_SLOT);

    // Two for the list, of which the launch takes one, and two for the
    // logs of the pull's own slot: both collections are Bench's own.
    expect(await checkPull(w.deps, pull, { maxTransactions: 2 })).toEqual({
      checked: checkOf(pull, [], { txIndex: 2 }),
    });
    expect(w.calls.transaction).toEqual([
      launch.signature,
      first.signature,
      second.signature,
    ]);

    // One for the list, which the launch uses up, and still one for the
    // logs. It goes to the collection closest to the pull: the second is
    // excused, the first nothing.
    w.calls.transaction.length = 0;
    w.calls.benchEvents.length = 0;
    expect(await checkPull(w.deps, pull, { maxTransactions: 1 })).toEqual({
      checked: checkOf(pull, [blockOutflowOf(w, first, 0, 30_000n, 0n)], {
        txIndex: 2,
      }),
    });
    expect(w.calls.transaction).toEqual([launch.signature, second.signature]);
    expect(w.calls.benchEvents).toEqual([{ transaction: second, mint: MINT }]);

    // None for either: the window is read block by block, and both
    // collections count in full.
    w.calls.transaction.length = 0;
    w.calls.benchEvents.length = 0;
    expect(await checkPull(w.deps, pull, { maxTransactions: 0 })).toEqual({
      checked: blocksCheckOf(
        pull,
        [
          blockOutflowOf(w, first, 0, 30_000n, 0n),
          blockOutflowOf(w, second, 1, 40_000n, 0n),
        ],
        { txIndex: 2 }
      ),
    });
    expect(w.calls.transaction).toEqual([]);
    expect(w.calls.benchEvents).toEqual([]);
  });

  test("only what took SOL out is fetched for its logs: a buy next to the pull uses none of the allowance", async () => {
    const { w, launch } = launched();
    const collection = w.add(PULL_SLOT, {
      sol: -30_000n,
      events: [collected(30_000n)],
    });
    const buy = w.buy(PULL_SLOT, SOL);
    const pull = w.pull(PULL_SLOT);
    // One for the logs, and the buy is closer to the pull than the
    // collection: the collection gets it all the same.
    expect(await checkPull(w.deps, pull, { maxTransactions: 1 })).toEqual({
      checked: checkOf(pull, [], { txIndex: 2 }),
    });
    expect(w.calls.transaction).toEqual([
      launch.signature,
      collection.signature,
    ]);
    expect(w.calls.transaction).not.toContain(buy.signature);
  });

  test("after a context cut that used up the list's whole limit, Bench's own collection in the pull's slot is still excused", async () => {
    const { w } = launched();
    for (let i = 0; i < 20; i++) w.dust(9_000n + BigInt(i));
    const start = w.buy(9_700n, SOL);
    const collection = w.add(PULL_SLOT, {
      sol: -30_000n,
      events: [collected(30_000n)],
    });
    const pull = w.pull(PULL_SLOT);
    // Room for the buy and nine of the flood: the context is cut short.
    expect(await checkPull(w.deps, pull, { maxTransactions: 10 })).toEqual({
      checked: checkOf(pull, [], {
        txIndex: 1,
        contextStartTime: timeOf(start.slot) + 1n,
      }),
    });
    // Ten of the list, and one more for the collection's logs.
    expect(w.calls.transaction).toHaveLength(11);
    expect(w.calls.transaction[10]).toBe(collection.signature);
    expect(w.calls.benchEvents).toEqual([
      { transaction: collection, mint: MINT },
    ]);
  });

  test("the window's blocks and the pull's own slot share that allowance, and the pull's own slot is served first", async () => {
    const { w } = launched();
    const older = w.add(9_860n, {
      sol: -20_000n,
      events: [collected(20_000n)],
    });
    const inWindow = w.add(9_870n, {
      sol: -30_000n,
      events: [collected(30_000n)],
    });
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const ownSlot = w.add(PULL_SLOT, {
      sol: -40_000n,
      events: [collected(40_000n)],
    });
    const pull = w.pull(PULL_SLOT);

    // Three of the flood are read from the list, which then gives up; all
    // three collections' logs are fetched, oldest first.
    expect(await checkPull(w.deps, pull, { maxTransactions: 3 })).toEqual({
      checked: blocksCheckOf(pull, [], { txIndex: 1 }),
    });
    expect(w.calls.transaction.slice(3)).toEqual([
      older.signature,
      inWindow.signature,
      ownSlot.signature,
    ]);

    // Room for two: the one in the pull's own slot and the window's newer
    // one are excused, the window's older one counts in full.
    w.calls.transaction.length = 0;
    expect(await checkPull(w.deps, pull, { maxTransactions: 2 })).toEqual({
      checked: blocksCheckOf(pull, [blockOutflowOf(w, older, 0, 20_000n, 0n)], {
        txIndex: 1,
      }),
    });
    expect(w.calls.transaction.slice(2)).toEqual([
      inWindow.signature,
      ownSlot.signature,
    ]);

    // Room for one: only the one in the pull's own slot is excused.
    w.calls.transaction.length = 0;
    expect(await checkPull(w.deps, pull, { maxTransactions: 1 })).toEqual({
      checked: blocksCheckOf(
        pull,
        [
          blockOutflowOf(w, older, 0, 20_000n, 0n),
          blockOutflowOf(w, inWindow, 0, 30_000n, 0n),
        ],
        { txIndex: 1 }
      ),
    });
    expect(w.calls.transaction.slice(1)).toEqual([ownSlot.signature]);
  });
});

describe("checkPull: the window, read block by block", () => {
  test("a flood of plain transfers inside the window can't blind the check: the sell behind it is found, with its slot's validator from the block", async () => {
    const { w, launch } = launched();
    w.unrelated(9_860n);
    const sell = w.sell(9_860n, 5n * SOL);
    const flood = Array.from({ length: 20 }, (_, i) =>
      w.dust(9_900n + BigInt(i))
    );
    const pull = w.pull(PULL_SLOT);

    // The limit is reached in front of the sell behind the flood.
    const check = await checked(w, pull, { maxTransactions: 20 });
    expect(check).toEqual(
      // The sell is its block's second transaction, in a slot of another
      // validator than the pull's.
      blocksCheckOf(pull, [blockOutflowOf(w, sell, 1, 5n * SOL, 20n * SOL)])
    );
    expect(check.outflows[0].leader).toBe(fourEach(sell.slot));
    expect(check.outflows[0].leader).not.toBe(check.leader);
    // 5 SOL of the 20 there were.
    expect(pullVerdict(check, pull)).toEqual({
      verdict: "leak suspected",
      outflows: check.outflows,
      leak: [],
    });

    // The pull's own block, then the window's 151, oldest first, asked for
    // once the list had given up.
    expect(w.calls.block).toEqual(blocksReadFor(pull));
    expect(w.calls.blockSlots).toEqual([
      [PULL_SLOT - 302n, PULL_SLOT - 1n],
      [PULL_SLOT - 151n, PULL_SLOT - 1n],
    ]);
    // Twenty of the flood from the list, and the sell for its logs. Nothing
    // before the window, and no validator: each block names its own.
    expect(w.calls.transaction).toEqual([
      ...flood.map(({ signature }) => signature).reverse(),
      sell.signature,
    ]);
    expect(w.calls.transaction).not.toContain(launch.signature);
    expect(w.calls.leader).toEqual([]);
    expect(w.calls.benchEvents).toEqual([{ transaction: sell, mint: MINT }]);

    // The same wherever the list gives up: at the launch, with nothing
    // before the window to start the chain from, or at once.
    for (const maxTransactions of [21, 0])
      expect(await checkPull(w.deps, pull, { maxTransactions })).toEqual({
        checked: check,
      });

    // With room for all of it the list is enough, and no block of the
    // window is read.
    w.calls.block.length = 0;
    expect(await checkPull(w.deps, pull, { maxTransactions: 22 })).toEqual({
      checked: checkOf(pull, [outflowOf(w, sell, 5n * SOL, 20n * SOL)]),
    });
    expect(w.calls.block).toEqual([PULL_SLOT]);
  });

  test("a sell behind the flood in a slot of the pull's own validator: a front-run", async () => {
    const { w } = launched({ leaderOf: tenValidators });
    // 40 slots before the pull its validator led.
    const sell = w.sell(PULL_SLOT - 40n, SOL / 100n);
    for (let i = 0; i < 20; i++) w.dust(PULL_SLOT - 30n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull, { maxTransactions: 5 });
    expect(check).toEqual(
      blocksCheckOf(
        pull,
        [blockOutflowOf(w, sell, 0, SOL / 100n, 4n * (SOL / 100n))],
        { leader: tenValidators(PULL_SLOT) }
      )
    );
    expect(check.outflows[0].leader).toBe(check.leader);
    expect(pullVerdict(check, pull)).toEqual({
      verdict: "front-run",
      outflows: check.outflows,
      leak: [],
    });
    expect(w.calls.leader).toEqual([]);
  });

  test("a flood right before the window, in front of everything else the context holds: the window is read, and nothing before it", async () => {
    const { w } = launched();
    w.sell(9_700n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_800n + BigInt(i));
    const sell = w.sell(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    // The window's sell is read from the list, and nine of the flood: no
    // slot before the window is there to start the chain from.
    expect(await checkPull(w.deps, pull, { maxTransactions: 10 })).toEqual({
      checked: blocksCheckOf(pull, [blockOutflowOf(w, sell, 0, SOL, 4n * SOL)]),
    });
    expect(w.calls.block).toEqual(blocksReadFor(pull));
  });

  test("every transaction of a window block that names the vault is looked at as in the pull's own: failed ones and plain transfers are passed over, the rest chain in the block's order", async () => {
    const { w } = launched();
    // One block: a sell, a failed sell, a plain transfer, a buy, and
    // another sell.
    const first = w.sell(9_870n, SOL);
    const failed = w.add(9_870n, { sol: -SOL, failed: true });
    w.dust(9_870n);
    w.buy(9_870n, SOL);
    const last = w.sell(9_870n, 2n * SOL);
    const later = w.sell(9_880n, SOL / 2n);
    for (let i = 0; i < 5; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    // Not even the failed one's balances are asked for.
    failed.preTokenBalances = null;
    failed.postTokenBalances = null;
    expect(await checkPull(w.deps, pull, { maxTransactions: 3 })).toEqual({
      checked: blocksCheckOf(pull, [
        blockOutflowOf(w, first, 0, SOL, 4n * SOL),
        blockOutflowOf(w, last, 4, 2n * SOL, 8n * SOL),
        blockOutflowOf(w, later, 0, SOL / 2n, 2n * SOL),
      ]),
    });
    // After the three of the flood that the list had room for, only the
    // three that took SOL out were fetched, for their logs.
    expect(w.calls.transaction.slice(3)).toEqual([
      first.signature,
      last.signature,
      later.signature,
    ]);
  });

  test("Bench's own collection inside the window is excused through its fetched logs, and only what its events say", async () => {
    const { w } = launched();
    const collection = w.add(9_870n, {
      sol: -120_010n,
      events: [collected(120_010n)],
    });
    const both = w.add(9_880n, {
      sol: -(30_000n + SOL),
      tokens: 4n * SOL,
      events: [collected(30_000n)],
    });
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: blocksCheckOf(pull, [blockOutflowOf(w, both, 0, SOL, 4n * SOL)]),
    });
    // Asked of the transactions as they were fetched, with their logs.
    expect(w.calls.benchEvents).toEqual([
      { transaction: collection, mint: MINT },
      { transaction: both, mint: MINT },
    ]);
  });

  test("the chain runs through the blocks: one that is served without one of its vault transactions breaks it", async () => {
    const { w } = launched();
    w.buy(9_855n, SOL);
    const hidden = w.sell(9_860n, 5n * SOL);
    w.buy(9_870n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    // Served whole, the sell is found.
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: blocksCheckOf(pull, [
        blockOutflowOf(w, hidden, 0, 5n * SOL, 20n * SOL),
      ]),
    });
    // Without it, the buy before it left 21 SOL and the one after it found
    // 16.
    w.node.hiddenInBlocks.add(hidden.signature);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      unchecked: "vault-chain-broken",
    });
  });

  test("the chain runs from the window into the pull's own slot", async () => {
    const { w } = launched();
    const inWindow = w.sell(9_870n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const ownSlot = w.sell(PULL_SLOT, SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: blocksCheckOf(
        pull,
        [
          blockOutflowOf(w, inWindow, 0, SOL, 4n * SOL),
          blockOutflowOf(w, ownSlot, 0, SOL, 4n * SOL),
        ],
        { txIndex: 1 }
      ),
    });
    // The pull's own block served without its sell: the window's sell left
    // 19 SOL, and the pull found 18.
    w.node.hiddenInBlocks.add(ownSlot.signature);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      unchecked: "vault-chain-broken",
    });
    // Served with it, and the block shows the sell leaving a lamport less
    // than the pull then found.
    w.node.hiddenInBlocks.clear();
    ownSlot.postTokenBalances = (ownSlot.postTokenBalances ?? []).map(
      (balance) =>
        balance.accountIndex === ownSlot.accountKeys.indexOf(SOL_VAULT)
          ? { ...balance, amount: balance.amount - 1n }
          : balance
    );
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      unchecked: "vault-chain-broken",
    });
  });

  test("a window block the node doesn't serve: block-unavailable", async () => {
    // The window's first block, one in its middle, its last.
    for (const slot of [PULL_SLOT - 151n, 9_900n, PULL_SLOT - 1n]) {
      const { w } = launched();
      for (let i = 0; i < 20; i++) w.dust(9_910n + BigInt(i));
      const pull = w.pull(PULL_SLOT);
      w.node.unservedBlocks.add(slot);
      expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
        unchecked: "block-unavailable",
      });
      // Read up to that block, and no further.
      expect(w.calls.block[w.calls.block.length - 1]).toBe(slot);
    }
  });

  test("a node that no longer lists the window's blocks as it counted them: block-unavailable", async () => {
    const answers: ((slots: readonly bigint[]) => readonly bigint[])[] = [
      // Without the window's first block.
      (slots) => slots.slice(1),
      // Without one in the middle, where no transaction would be missed by
      // the chain.
      (slots) => slots.filter((slot) => slot !== 9_860n),
      // With one more.
      (slots) => [...slots, PULL_SLOT],
      // As many, and not from the window's first block on.
      (slots) => [...slots.slice(1), PULL_SLOT],
      // None at all.
      () => [],
    ];
    for (const answer of answers) {
      const { w } = launched();
      w.sell(9_860n, 5n * SOL);
      for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
      const pull = w.pull(PULL_SLOT);
      let asked = 0;
      const rpc: PullWatchRpc = {
        ...w.rpc,
        // Asked a second time, for the window's blocks, it answers
        // otherwise.
        blockSlots: async (start, end) => {
          const slots = await w.rpc.blockSlots(start, end);
          return ++asked === 1 ? slots : answer(slots);
        },
      };
      expect(
        await checkPull({ ...w.deps, rpc }, pull, { maxTransactions: 5 })
      ).toEqual({ unchecked: "block-unavailable" });
      // No block of the window was read.
      expect(w.calls.block).toEqual([PULL_SLOT]);
    }
  });

  test("the context starts one second after the window's first block: nothing before the window was read", async () => {
    const { w } = launched();
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull, { maxTransactions: 5 });
    expect(check.contextStartTime).toBe(timeOf(PULL_SLOT - 151n) + 1n);
    expect(check.contextStartTime).toBeGreaterThan(
      pull.blockTime - PULL_CONTEXT_SECONDS
    );

    // The node doesn't say that block's time: no context at all.
    w.node.timelessBlocks.add(PULL_SLOT - 151n);
    expect(
      (await checked(w, pull, { maxTransactions: 5 })).contextStartTime
    ).toBe(pull.blockTime);
  });

  test("the block before the window shares the second of the window's first block: a sell in it wasn't read, and lies before the context's start", async () => {
    const { w } = launched();
    const windowStart = PULL_SLOT - 151n;
    // Slots 9,848 and 9,849 are of one second.
    expect(timeOf(windowStart - 1n)).toBe(timeOf(windowStart));
    // A sell in each of them: one slot before the window, and in the
    // window's first block.
    const before = w.sell(windowStart - 1n, 3n * SOL);
    const first = w.sell(windowStart, SOL);
    // Two plain transfers inside the window, and room to fetch one: the
    // window's blocks are read in the list's place.
    w.dust(PULL_SLOT - 20n);
    w.dust(PULL_SLOT - 10n);
    const pull = w.pull(PULL_SLOT);

    const check = await checked(w, pull, { maxTransactions: 1 });
    expect(w.calls.block).toEqual(blocksReadFor(pull));
    // The window's own sell is found, whatever its time: its block was
    // read whole.
    expect(check.outflows).toEqual([
      blockOutflowOf(w, first, 0, SOL, 4n * SOL),
    ]);
    // The one before the window wasn't read, and the check doesn't say it
    // was: everything was read from the next second on, not from the one
    // these two share.
    expect(check.contextStartTime).toBe(timeOf(windowStart) + 1n);
    expect(before.blockTime!).toBeLessThan(check.contextStartTime);
    expect(first.blockTime!).toBeLessThan(check.contextStartTime);
  });

  test("where blocks are slow, the window reaches back further than the 10 minutes: the context starts where it was asked to", async () => {
    // Ten seconds a slot: the window's 151 slots are 25 minutes.
    const { w } = launched({ timeOf: (slot) => 1_800_000_000n + slot * 10n });
    const sell = w.sell(PULL_SLOT - 100n, SOL);
    for (let i = 0; i < 20; i++) w.dust(PULL_SLOT - 50n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: checkOf(pull, [blockOutflowOf(w, sell, 0, SOL, 4n * SOL)]),
    });
  });

  test("the context starts at the later of the two: the second after the window's first block, or where the 10 minutes reach", async () => {
    // One second a slot, and slots without a block inside the window: its
    // first block is 599, 600, 601 or 602 seconds before the pull's.
    for (const [skipped, secondsOfContext] of [
      [448n, 598n],
      // In the very second the 10 minutes reach back to: the block before
      // it may be of that second too.
      [449n, 599n],
      // One second before it: the next second is where they reach.
      [450n, 600n],
      // Earlier still: the context is as long as it was asked for.
      [451n, 600n],
    ]) {
      const { w } = launched({ timeOf: (slot) => 1_800_000_000n + slot });
      w.skip(PULL_SLOT - 51n - skipped, PULL_SLOT - 52n);
      for (let i = 0; i < 20; i++) w.dust(PULL_SLOT - 50n + BigInt(i));
      const pull = w.pull(PULL_SLOT);
      const check = await checked(w, pull, { maxTransactions: 5 });
      expect(check.windowStartSlot).toBe(PULL_SLOT - 151n - skipped);
      expect(check.contextStartTime).toBe(pull.blockTime - secondsOfContext);
    }
  });

  test("a window whose first block is of the pull's own second: no context at all, and never one that starts after the pull", async () => {
    // A chain two blocks old when the pull lands: its two blocks and the
    // pull's are of one second.
    const w = world({ firstSlot: PULL_SLOT });
    w.launch(PULL_SLOT);
    const sell = w.sell(PULL_SLOT + 1n, SOL);
    for (let i = 0; i < 20; i++) w.dust(PULL_SLOT + 1n);
    const pull = w.pull(PULL_SLOT + 2n);
    expect(timeOf(PULL_SLOT)).toBe(pull.blockTime);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: checkOf(pull, [blockOutflowOf(w, sell, 0, SOL, 4n * SOL)], {
        windowStartSlot: PULL_SLOT,
        contextStartTime: pull.blockTime,
      }),
    });
    // The window's two blocks were read, after the pull's own.
    expect(w.calls.block).toEqual([pull.slot, PULL_SLOT, PULL_SLOT + 1n]);
  });

  test("an outflow carries its block's time, and none where the node doesn't say it", async () => {
    const { w } = launched();
    const sell = w.sell(9_870n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    w.node.timelessBlocks.add(9_870n);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: blocksCheckOf(pull, [
        { ...blockOutflowOf(w, sell, 0, SOL, 4n * SOL), blockTime: null },
      ]),
    });
  });

  test("skipped slots: the window's blocks are the ones there are", async () => {
    const { w } = launched();
    // 50 slots without a block: the window's 151 blocks span 201 slots.
    w.skip(9_900n, 9_949n);
    const sell = w.sell(9_810n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_850n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull, { maxTransactions: 5 });
    expect(check).toEqual(
      checkOf(pull, [blockOutflowOf(w, sell, 0, SOL, 4n * SOL)], {
        windowStartSlot: 9_799n,
        contextStartTime: timeOf(9_799n) + 1n,
      })
    );
    const blocks = w.calls.block.slice(1);
    expect(blocks).toHaveLength(151);
    expect(blocks[0]).toBe(9_799n);
    expect(blocks).not.toContain(9_900n);
    expect(blocks).not.toContain(9_949n);
  });

  test("a young pool: the chain ends at the vault's creation inside the window, or at the window's oldest transaction", async () => {
    // Launched inside the window.
    const young = world();
    young.launch(9_860n);
    const sold = young.sell(9_870n, SOL);
    for (let i = 0; i < 20; i++) young.dust(9_900n + BigInt(i));
    const first = young.pull(PULL_SLOT);
    expect(await checkPull(young.deps, first, { maxTransactions: 5 })).toEqual({
      checked: blocksCheckOf(first, [
        blockOutflowOf(young, sold, 0, SOL, 4n * SOL),
      ]),
    });

    // Launched long before it: nothing older than the window's sell is
    // read, or needed.
    const { w, launch } = launched();
    const sell = w.sell(9_870n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: blocksCheckOf(pull, [blockOutflowOf(w, sell, 0, SOL, 4n * SOL)]),
    });
    expect(w.calls.transaction).not.toContain(launch.signature);
  });

  test("a short chain: the window has fewer than 151 blocks, and all of them are read", async () => {
    const w = world({ firstSlot: 9_950n });
    w.launch(9_960n);
    const sell = w.sell(9_970n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_980n);
    const pull = w.pull(PULL_SLOT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      checked: checkOf(pull, [blockOutflowOf(w, sell, 0, SOL, 4n * SOL)], {
        windowStartSlot: 9_950n,
        contextStartTime: timeOf(9_950n) + 1n,
      }),
    });
    expect(w.calls.block).toEqual([
      PULL_SLOT,
      ...Array.from({ length: 50 }, (_, i) => 9_950n + BigInt(i)),
    ]);
  });

  test("a pull with no block before it has no window block to read: its own slot is all there is", async () => {
    const w = world({ firstSlot: 500n });
    w.launch(500n);
    const sell = w.sell(500n, SOL);
    const pull = w.pull(500n);
    // The node's list never moves on from the pull's own slot.
    const rpc: PullWatchRpc = {
      ...w.rpc,
      signaturesBefore: async () => [listEntry(sell)],
    };
    expect(await checkPull({ ...w.deps, rpc }, pull)).toEqual({
      checked: {
        pullSignature: pull.signature,
        mint: MINT,
        slot: 500n,
        txIndex: 2,
        leader: fourEach(500n),
        windowStartSlot: 500n,
        // No context at all.
        contextStartTime: pull.blockTime,
        outflows: [blockOutflowOf(w, sell, 1, SOL, 4n * SOL)],
      },
    });
    expect(w.calls.block).toEqual([500n]);
    // Asked for the window's start, back to slot 0, and not again for its
    // blocks.
    expect(w.calls.blockSlots).toEqual([
      [198n, 499n],
      [0n, 197n],
    ]);
  });

  test("a vault's amount that can't be told in a window block: balance-missing, as in the pull's own", async () => {
    const breaks: ((sell: WatchTransaction) => void)[] = [
      (sell) => dropBalance(sell, "postTokenBalances", SOL_VAULT),
      (sell) => {
        sell.preTokenBalances = null;
      },
      (sell) => {
        sell.postTokenBalances = null;
      },
      // The token vault of an outflow, on one side.
      (sell) => dropBalance(sell, "preTokenBalances", TOKEN_VAULT),
    ];
    for (const breakIt of breaks) {
      const { w } = launched();
      const sell = w.sell(9_870n, SOL);
      for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
      const pull = w.pull(PULL_SLOT);
      breakIt(sell);
      expect(await checkPull(w.deps, pull, { maxTransactions: 0 })).toEqual({
        unchecked: "balance-missing",
      });
    }

    // No amount before a transaction that isn't the window's oldest: it
    // didn't create the vault.
    const { w } = launched();
    w.sell(9_860n, SOL);
    const sell = w.sell(9_870n, SOL);
    const pull = w.pull(PULL_SLOT);
    dropBalance(sell, "preTokenBalances", SOL_VAULT);
    expect(await checkPull(w.deps, pull, { maxTransactions: 0 })).toEqual({
      unchecked: "balance-missing",
    });
  });

  test("the node doesn't serve a window transaction that took SOL out, for its logs: transaction-unavailable", async () => {
    const { w } = launched();
    const sell = w.sell(9_870n, SOL);
    for (let i = 0; i < 20; i++) w.dust(9_900n + BigInt(i));
    const pull = w.pull(PULL_SLOT);
    w.node.unserved.add(sell.signature);
    // The list never gets to it: the block shows it, and its logs are
    // asked for.
    expect(await checkPull(w.deps, pull, { maxTransactions: 5 })).toEqual({
      unchecked: "transaction-unavailable",
    });
  });

  test("only a limit is answered by reading blocks: whatever else the list can't give keeps its reason", async () => {
    // The list ends before the vault's creation.
    const incomplete = launched();
    incomplete.w.buy(9_990n, SOL);
    const first = incomplete.w.pull(PULL_SLOT);
    incomplete.w.node.unlisted.add(incomplete.launch.signature);
    expect(await checkPull(incomplete.w.deps, first)).toEqual({
      unchecked: "history-incomplete",
    });
    expect(incomplete.w.calls.block).toEqual([PULL_SLOT]);

    // A listed transaction the node doesn't serve.
    const unserved = launched();
    const second = unserved.w.pull(PULL_SLOT);
    unserved.w.node.unserved.add(unserved.launch.signature);
    expect(await checkPull(unserved.w.deps, second)).toEqual({
      unchecked: "transaction-unavailable",
    });
    expect(unserved.w.calls.block).toEqual([PULL_SLOT]);

    // A gap in the list's chain.
    const broken = launched();
    const sell = broken.w.sell(9_990n, SOL);
    const third = broken.w.pull(PULL_SLOT);
    broken.w.node.unlisted.add(sell.signature);
    expect(await checkPull(broken.w.deps, third)).toEqual({
      unchecked: "vault-chain-broken",
    });
    expect(broken.w.calls.block).toEqual([PULL_SLOT]);
  });
});

describe("pullVerdict", () => {
  /** A check with these outflows; `PULL_SLOT`'s own validator is validator 0. */
  const check = (
    outflows: PullOutflow[],
    rest: Partial<PullCheck> = {}
  ): PullCheck => ({
    pullSignature: "pull" as Signature,
    mint: MINT,
    slot: PULL_SLOT,
    txIndex: 5,
    leader: validator(0),
    windowStartSlot: PULL_SLOT - 151n,
    contextStartTime: timeOf(PULL_SLOT) - 600n,
    outflows,
    ...rest,
  });
  let made = 0;
  /** An outflow of `lamports` in `slot`, led by validator 1 unless said otherwise. */
  const out = (
    slot: bigint,
    lamports: bigint,
    leader: Address | null = validator(1)
  ): PullOutflow => ({
    signature: `outflow${++made}` as Signature,
    slot,
    blockTime: timeOf(slot),
    txIndex: slot === PULL_SLOT ? 0 : null,
    leader,
    solOutLamports: lamports,
    tokenDelta: lamports * TOKENS_PER_LAMPORT,
  });
  const paid = (lamports: bigint) => ({
    paidLamports: lamports,
    keptLamports: 0n,
  });

  test("no outflow at all: clean", () => {
    expect(pullVerdict(check([]), paid(10n * SOL))).toEqual({
      verdict: "clean",
      outflows: [],
      leak: [],
    });
  });

  test("an outflow in the pull's own slot of 0.01 SOL is a front-run, one lamport less isn't", () => {
    const at = out(PULL_SLOT, SOL / 100n);
    expect(pullVerdict(check([at]), paid(100n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [at],
      leak: [],
    });
    const below = out(PULL_SLOT, SOL / 100n - 1n);
    expect(pullVerdict(check([below]), paid(100n * SOL))).toEqual({
      verdict: "noted",
      outflows: [below],
      leak: [],
    });
  });

  test("an outflow in the pull's own slot of 1% is a front-run, however small the pull", () => {
    // 0.005 SOL before a pull that paid 0.495 SOL: 1% of the 0.5 SOL there was.
    const at = out(PULL_SLOT, 5_000_000n);
    expect(pullVerdict(check([at]), paid(495_000_000n)).verdict).toBe(
      "front-run"
    );
    const below = out(PULL_SLOT, 4_999_999n);
    expect(pullVerdict(check([below]), paid(495_000_000n)).verdict).toBe(
      "noted"
    );
  });

  test("the pull's own slot is a front-run whoever led it, known or not", () => {
    for (const leader of [validator(0), validator(1), null])
      for (const pullLeader of [validator(0), null])
        expect(
          pullVerdict(
            check([out(PULL_SLOT, SOL, leader)], { leader: pullLeader }),
            paid(100n * SOL)
          ).verdict
        ).toBe("front-run");
  });

  test("an earlier slot inside the window led by the pull's own validator: a front-run", () => {
    const own = out(PULL_SLOT - 40n, SOL / 100n, validator(0));
    const other = out(PULL_SLOT - 36n, SOL / 100n, validator(1));
    expect(pullVerdict(check([own, other]), paid(100n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [own],
      leak: [],
    });
    // The same from another validator's slot is far below a leak's lines.
    expect(pullVerdict(check([other]), paid(100n * SOL)).verdict).toBe("noted");
  });

  test("before the window, the pull's own validator proves nothing", () => {
    const early = out(PULL_SLOT - 152n, 5n * SOL, validator(0));
    expect(pullVerdict(check([early]), paid(10n * SOL))).toEqual({
      verdict: "noted",
      outflows: [early],
      leak: [],
    });
    // The window's first slot is inside it.
    const first = out(PULL_SLOT - 151n, 5n * SOL, validator(0));
    expect(pullVerdict(check([first]), paid(10n * SOL)).verdict).toBe(
      "front-run"
    );
  });

  test("a validator that can't be told may have been the pull's own: its outflows count with that validator's", () => {
    // 3 SOL one slot before a pull that paid 97 SOL: 3% of what there was,
    // under a leak's lines and far over a front-run's.
    const earlier = (leader: Address | null) =>
      out(PULL_SLOT - 1n, 3n * SOL, leader);
    const pull = paid(97n * SOL);

    // Both validators known: another one's slot is noted, the pull's own is
    // a front-run.
    expect(pullVerdict(check([earlier(validator(1))]), pull).verdict).toBe(
      "noted"
    );
    expect(pullVerdict(check([earlier(validator(0))]), pull).verdict).toBe(
      "front-run"
    );

    // The validator of the outflow's slot can't be told.
    const unknown = earlier(null);
    expect(pullVerdict(check([unknown]), pull)).toEqual({
      verdict: "front-run",
      outflows: [unknown],
      leak: [],
    });
    // The validator of the pull's block can't be told: every outflow inside
    // the window counts, whoever led its slot.
    const led = earlier(validator(1));
    expect(pullVerdict(check([led], { leader: null }), pull)).toEqual({
      verdict: "front-run",
      outflows: [led],
      leak: [],
    });
    // Neither can be told.
    expect(pullVerdict(check([unknown], { leader: null }), pull).verdict).toBe(
      "front-run"
    );
  });

  test("not knowing a validator moves no line: under a front-run's lines and before the window it is still noted", () => {
    // One lamport under 0.01 SOL, far under 1%.
    const dust = out(PULL_SLOT - 40n, SOL / 100n - 1n, null);
    expect(
      pullVerdict(check([dust], { leader: null }), paid(100n * SOL))
    ).toEqual({ verdict: "noted", outflows: [dust], leak: [] });
    // Half of what there was, one slot before the window.
    const early = out(PULL_SLOT - 152n, 5n * SOL, null);
    expect(
      pullVerdict(check([early], { leader: null }), paid(5n * SOL))
    ).toEqual({ verdict: "noted", outflows: [early], leak: [] });
  });

  test("another validator's slot inside the window: one outflow of 5% is a suspected leak, less isn't", () => {
    // 0.5 SOL before a pull that paid 9.5 SOL: 5% of the 10 SOL there were.
    const at = out(PULL_SLOT - 100n, SOL / 2n);
    expect(pullVerdict(check([at]), paid(95n * (SOL / 10n)))).toEqual({
      verdict: "leak suspected",
      outflows: [at],
      leak: [],
    });
    const below = out(PULL_SLOT - 100n, SOL / 2n - 1n);
    expect(pullVerdict(check([below]), paid(95n * (SOL / 10n)))).toEqual({
      verdict: "noted",
      outflows: [below],
      leak: [],
    });
    // A slot whose validator can't be told isn't taken for another one's:
    // the same outflow there is a front-run.
    const unknown = out(PULL_SLOT - 100n, SOL / 2n, null);
    expect(pullVerdict(check([unknown]), paid(95n * (SOL / 10n))).verdict).toBe(
      "front-run"
    );
  });

  test("several small outflows inside the window that together reach 10%: a suspected leak", () => {
    // Four times 0.25 SOL before a pull that paid 9 SOL: 10% of 10 SOL.
    const small = [100n, 90n, 80n, 70n].map((back) =>
      out(PULL_SLOT - back, SOL / 4n)
    );
    expect(pullVerdict(check(small), paid(9n * SOL))).toEqual({
      verdict: "leak suspected",
      outflows: small,
      leak: [],
    });
    // One lamport less, and none of them is 5% by itself.
    const less = [...small.slice(0, 3), out(PULL_SLOT - 70n, SOL / 4n - 1n)];
    expect(pullVerdict(check(less), paid(9n * SOL))).toEqual({
      verdict: "noted",
      outflows: less,
      leak: [],
    });
  });

  test("a suspected leak names the large outflows, or all of the window's if only together they are large", () => {
    const large = out(PULL_SLOT - 100n, 6n * (SOL / 10n));
    const dust = out(PULL_SLOT - 90n, 1_000n);
    const before = out(PULL_SLOT - 400n, 3n * SOL);
    // 0.6 SOL of 10: 6%, and with the dust still under 10%.
    expect(
      pullVerdict(check([before, large, dust]), paid(94n * (SOL / 10n)))
    ).toEqual({ verdict: "leak suspected", outflows: [large], leak: [] });
    // The context before the window never adds to it.
    const more = out(PULL_SLOT - 80n, 5n * (SOL / 10n));
    expect(
      pullVerdict(check([before, large, dust, more]), paid(89n * (SOL / 10n)))
    ).toEqual({
      verdict: "leak suspected",
      outflows: [large, dust, more],
      leak: [],
    });
  });

  test("a front-run doesn't hide a leak: what left the pool in other validators' slots is judged beside it", () => {
    // 0.02 SOL in the pull's own block, and 30 SOL a hundred slots earlier
    // in another validator's: 30% of what there was.
    const small = out(PULL_SLOT, SOL / 50n, validator(0));
    const large = out(PULL_SLOT - 100n, 30n * SOL, validator(2));
    expect(pullVerdict(check([large, small]), paid(70n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [small],
      leak: [large],
    });
    // Whichever of the pull's own validator's slots the front-run is in.
    const earlier = out(PULL_SLOT - 40n, SOL / 50n, validator(0));
    expect(pullVerdict(check([large, earlier]), paid(70n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [earlier],
      leak: [large],
    });
  });

  test("beside a front-run, the other outflows are judged by a leak's own lines", () => {
    const own = out(PULL_SLOT, SOL, validator(0));

    // One of 5% by itself is named, the dust next to it isn't: 0.5 SOL
    // before a pull that paid 9.5 SOL.
    const large = out(PULL_SLOT - 100n, SOL / 2n);
    const dust = out(PULL_SLOT - 90n, 1_000n);
    expect(
      pullVerdict(check([large, dust, own]), paid(95n * (SOL / 10n)))
    ).toEqual({ verdict: "front-run", outflows: [own], leak: [large] });
    // One lamport less: under both lines, and nothing is named.
    const below = out(PULL_SLOT - 100n, SOL / 2n - 1n);
    expect(
      pullVerdict(check([below, dust, own]), paid(95n * (SOL / 10n)))
    ).toEqual({ verdict: "front-run", outflows: [own], leak: [] });

    // Four times 0.25 SOL before a pull that paid 9 SOL: 10% together, and
    // all four are named.
    const small = [100n, 90n, 80n, 70n].map((back) =>
      out(PULL_SLOT - back, SOL / 4n)
    );
    expect(pullVerdict(check([...small, own]), paid(9n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [own],
      leak: small,
    });
    // One lamport less, and none of them is 5% by itself.
    const less = [...small.slice(0, 3), out(PULL_SLOT - 70n, SOL / 4n - 1n)];
    expect(pullVerdict(check([...less, own]), paid(9n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [own],
      leak: [],
    });
  });

  test("the others are judged by themselves: neither the front-run's outflows nor the context before the window add to them", () => {
    const own = out(PULL_SLOT, SOL, validator(0));
    const others = [
      out(PULL_SLOT - 100n, 4n * (SOL / 10n)),
      out(PULL_SLOT - 90n, 4n * (SOL / 10n)),
    ];
    const before = out(PULL_SLOT - 400n, 3n * SOL);
    // 0.8 SOL beside the 9 SOL the pull paid: 8.2% together and 4.3% each.
    // With the front-run's 1 SOL, or with the 3 SOL from before the window,
    // they would be over 10%.
    expect(
      pullVerdict(check([before, ...others, own]), paid(9n * SOL))
    ).toEqual({ verdict: "front-run", outflows: [own], leak: [] });
  });

  test("an outflow in a slot whose validator can't be told counts towards the front-run, and is judged for a leak as well", () => {
    // 30 SOL a hundred slots before a pull that paid 70 SOL: 30% of what
    // there was. It may have been the pull's validator's, or another's.
    const large = out(PULL_SLOT - 100n, 30n * SOL, null);
    expect(pullVerdict(check([large]), paid(70n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [large],
      leak: [large],
    });
    // 3 SOL before a pull that paid 97 SOL: over a front-run's line, under
    // a leak's two.
    const small = out(PULL_SLOT - 100n, 3n * SOL, null);
    expect(pullVerdict(check([small]), paid(97n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [small],
      leak: [],
    });
  });

  test("what is known to be the pull's own validator's is never judged for a leak, however large", () => {
    // In the pull's own slot, and in an earlier slot the same validator
    // led: 15 SOL each before a pull that paid 70 SOL.
    const own = out(PULL_SLOT, 15n * SOL, validator(0));
    const same = out(PULL_SLOT - 40n, 15n * SOL, validator(0));
    expect(pullVerdict(check([same, own]), paid(70n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [same, own],
      leak: [],
    });
    // Beside them, the one in a slot whose validator can't be told is in
    // both.
    const unknown = out(PULL_SLOT - 100n, 15n * SOL, null);
    expect(pullVerdict(check([unknown, same, own]), paid(55n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [unknown, same, own],
      leak: [unknown],
    });
  });

  test("the outflows that may have been another validator's are judged for a leak together with the ones that were", () => {
    const own = out(PULL_SLOT, SOL, validator(0));
    const unknown = [100n, 90n].map((back) =>
      out(PULL_SLOT - back, SOL / 4n, null)
    );
    const others = [80n, 70n].map((back) => out(PULL_SLOT - back, SOL / 4n));
    // Four times 0.25 SOL before a pull that paid 9 SOL: 10% together, and
    // none of them 5% by itself. Only the two unknown ones count towards
    // the front-run.
    expect(
      pullVerdict(check([...unknown, ...others, own]), paid(9n * SOL))
    ).toEqual({
      verdict: "front-run",
      outflows: [...unknown, own],
      leak: [...unknown, ...others],
    });
    // Either pair alone is 0.5 SOL beside the 9 SOL: 5.3% together.
    expect(pullVerdict(check([...others, own]), paid(9n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [own],
      leak: [],
    });
    expect(pullVerdict(check([...unknown, own]), paid(9n * SOL))).toEqual({
      verdict: "front-run",
      outflows: [...unknown, own],
      leak: [],
    });
  });

  test("where the validator of the pull's block can't be told, every outflow of the window counts towards the front-run, and those of earlier slots are judged for a leak too", () => {
    const small = out(PULL_SLOT, SOL / 50n, validator(0));
    const large = out(PULL_SLOT - 100n, 30n * SOL, validator(2));
    expect(
      pullVerdict(check([large, small], { leader: null }), paid(70n * SOL))
    ).toEqual({
      verdict: "front-run",
      outflows: [large, small],
      leak: [large],
    });
    // The pull's own slot is its validator's, whoever that is: 30 SOL there
    // are no leak.
    const inSlot = out(PULL_SLOT, 30n * SOL, null);
    expect(
      pullVerdict(check([inSlot], { leader: null }), paid(70n * SOL))
    ).toEqual({ verdict: "front-run", outflows: [inSlot], leak: [] });
    // An earlier slot's outflow under a leak's lines counts towards the
    // front-run only.
    const minor = out(PULL_SLOT - 100n, 3n * SOL, validator(2));
    expect(
      pullVerdict(check([minor], { leader: null }), paid(97n * SOL))
    ).toEqual({ verdict: "front-run", outflows: [minor], leak: [] });
    // Two validators that can't be told aren't known to be the same one:
    // neither the pull's block's nor the outflow's slot's is named here.
    const nobody = out(PULL_SLOT - 100n, 30n * SOL, null);
    expect(
      pullVerdict(check([nobody], { leader: null }), paid(70n * SOL))
    ).toEqual({ verdict: "front-run", outflows: [nobody], leak: [nobody] });
  });

  test("a sell made in pieces in the pull's own validator's slots is no smaller than one made at once", () => {
    // Twelve times 0.0009 SOL before a pull that paid 9 SOL: each far under
    // 0.01 SOL and under 1%, together 0.0108 SOL.
    const pieces = Array.from({ length: 12 }, () =>
      out(PULL_SLOT, 900_000n, validator(0))
    );
    expect(pullVerdict(check(pieces), paid(9n * SOL))).toEqual({
      verdict: "front-run",
      outflows: pieces,
      leak: [],
    });
    // One piece fewer, and together they stay under both lines.
    expect(pullVerdict(check(pieces.slice(0, 11)), paid(9n * SOL))).toEqual({
      verdict: "noted",
      outflows: pieces.slice(0, 11),
      leak: [],
    });
    // Half of them in an earlier slot of the same validator count just the same…
    const spread = [
      ...Array.from({ length: 6 }, () =>
        out(PULL_SLOT - 3n, 900_000n, validator(0))
      ),
      ...pieces.slice(0, 6),
    ];
    expect(pullVerdict(check(spread), paid(9n * SOL))).toEqual({
      verdict: "front-run",
      outflows: spread,
      leak: [],
    });
    // …and in another validator's slot they don't: six pieces are too few.
    const elsewhere = [
      ...Array.from({ length: 6 }, () => out(PULL_SLOT - 3n, 900_000n)),
      ...pieces.slice(0, 6),
    ];
    expect(pullVerdict(check(elsewhere), paid(9n * SOL)).verdict).toBe("noted");
  });

  test("the pull's own validator's outflows count towards the window's 10% as well", () => {
    // Far under the front-run lines with their thresholds raised: what is
    // left is the window's sum.
    const lenient = {
      ...PULL_THRESHOLDS,
      frontRunLamports: 100n * SOL,
      frontRunShareBps: 10_000n,
    };
    const own = out(PULL_SLOT, SOL / 2n, validator(0));
    const other = out(PULL_SLOT - 100n, SOL / 2n);
    expect(pullVerdict(check([other, own]), paid(9n * SOL), lenient)).toEqual({
      verdict: "leak suspected",
      outflows: [other, own],
      leak: [],
    });
  });

  test("outflows only in the context before the window: noted, however large", () => {
    const early = [
      out(PULL_SLOT - 1_400n, 4n * SOL),
      out(PULL_SLOT - 152n, 4n * SOL),
    ];
    expect(pullVerdict(check(early), paid(2n * SOL))).toEqual({
      verdict: "noted",
      outflows: early,
      leak: [],
    });
  });

  test("a pull that didn't come through Bench: the whole context is judged as the window", () => {
    const early = out(PULL_SLOT - 1_400n, SOL / 2n);
    const through = check([early]);
    const around = check([early], { windowStartSlot: null });
    expect(pullVerdict(through, paid(95n * (SOL / 10n))).verdict).toBe("noted");
    expect(pullVerdict(around, paid(95n * (SOL / 10n)))).toEqual({
      verdict: "leak suspected",
      outflows: [early],
      leak: [],
    });
    // And the pull's own validator, anywhere in it, is a front-run.
    const own = out(PULL_SLOT - 1_400n, SOL / 100n, validator(0));
    expect(
      pullVerdict(check([own], { windowStartSlot: null }), paid(95n * SOL))
        .verdict
    ).toBe("front-run");
  });

  test("the share is of what the pull paid and what it left for the owner", () => {
    const sell = out(PULL_SLOT - 100n, SOL / 2n);
    // 0.5 SOL of 10 SOL: 5%.
    expect(
      pullVerdict(check([sell]), {
        paidLamports: 5n * SOL,
        keptLamports: 45n * (SOL / 10n),
      }).verdict
    ).toBe("leak suspected");
    // One lamport more was left for the owner: just under 5%.
    expect(
      pullVerdict(check([sell]), {
        paidLamports: 5n * SOL,
        keptLamports: 45n * (SOL / 10n) + 1n,
      }).verdict
    ).toBe("noted");
  });

  test("amounts the store doesn't hold count as 0: every share is the whole", () => {
    const dust = out(PULL_SLOT - 100n, 1n);
    expect(
      pullVerdict(check([dust]), { paidLamports: null, keptLamports: null })
        .verdict
    ).toBe("leak suspected");
  });

  test("the same check gives the same verdict twice, and another one when the lines move", () => {
    const sell = out(PULL_SLOT - 100n, 4n * (SOL / 10n));
    const stored = check([out(PULL_SLOT - 400n, SOL), sell]);
    const kept = structuredClone(stored);
    const pull = paid(96n * (SOL / 10n));

    // 0.4 SOL of 10: 4%.
    const first = pullVerdict(stored, pull);
    expect(first).toEqual({
      verdict: "noted",
      outflows: stored.outflows,
      leak: [],
    });
    expect(pullVerdict(stored, pull)).toEqual(first);

    const stricter = { ...PULL_THRESHOLDS, leakShareBps: 400n };
    expect(pullVerdict(stored, pull, stricter)).toEqual({
      verdict: "leak suspected",
      outflows: [sell],
      leak: [],
    });
    expect(
      pullVerdict(stored, pull, { ...PULL_THRESHOLDS, leakTotalShareBps: 400n })
    ).toEqual({ verdict: "leak suspected", outflows: [sell], leak: [] });
    // Looser lines the other way: a front-run that no longer is one.
    const front = check([out(PULL_SLOT, SOL / 100n)]);
    expect(pullVerdict(front, paid(100n * SOL)).verdict).toBe("front-run");
    expect(
      pullVerdict(front, paid(100n * SOL), {
        ...PULL_THRESHOLDS,
        frontRunLamports: SOL / 10n,
      }).verdict
    ).toBe("noted");

    // Judging changes nothing in the stored check.
    expect(stored).toEqual(kept);
    expect(pullVerdict(stored, pull)).toEqual(first);
  });
});

describe("checkPull and pullVerdict together", () => {
  test("a sell in an earlier slot inside the window: below a leak's line it is noted, at it a leak is suspected", async () => {
    for (const [lamports, verdict] of [
      [SOL - 1n, "noted"],
      [SOL, "leak suspected"],
    ] as const) {
      const { w } = launched();
      const sell = w.sell(9_900n, lamports);
      // What the pull paid makes 1 SOL exactly 5%.
      const pull = w.pull(PULL_SLOT, { paid: 19n * SOL });
      expect(await verdictOn(w, pull)).toEqual({
        verdict,
        outflows: [outflowOf(w, sell, lamports, lamports * TOKENS_PER_LAMPORT)],
        leak: [],
      });
    }
  });

  test("several small sells inside the window that together cross 10%", async () => {
    for (const [count, verdict] of [
      [3, "noted"],
      [4, "leak suspected"],
    ] as const) {
      const { w } = launched();
      for (let i = 0; i < count; i++) w.sell(9_860n + BigInt(i * 10), SOL / 4n);
      const pull = w.pull(PULL_SLOT, { paid: 9n * SOL });
      const judged = await verdictOn(w, pull);
      expect(judged.verdict).toBe(verdict);
      expect(judged.outflows).toHaveLength(count);
    }
  });

  test("the same validator led an earlier slot inside the window: a front-run from 0.01 SOL", async () => {
    for (const [lamports, verdict] of [
      [SOL / 100n - 1n, "noted"],
      [SOL / 100n, "front-run"],
    ] as const) {
      const { w } = launched({ leaderOf: tenValidators });
      // 40 slots before the pull, its validator led; 36 before, the next one.
      const own = w.sell(PULL_SLOT - 40n, lamports);
      const other = w.sell(PULL_SLOT - 36n, lamports);
      const pull = w.pull(PULL_SLOT);
      expect(tenValidators(own.slot)).toBe(tenValidators(PULL_SLOT));
      expect(tenValidators(other.slot)).not.toBe(tenValidators(PULL_SLOT));
      const judged = await verdictOn(w, pull);
      expect(judged.verdict).toBe(verdict);
      if (verdict === "front-run")
        expect(judged.outflows.map((outflow) => outflow.signature)).toEqual([
          own.signature,
        ]);
    }
  });

  test("the same validator led a slot of the context before the window: noted", async () => {
    const { w } = launched({ leaderOf: tenValidators });
    const early = w.sell(PULL_SLOT - 400n, SOL);
    const pull = w.pull(PULL_SLOT);
    expect(tenValidators(early.slot)).toBe(tenValidators(PULL_SLOT));
    expect((await verdictOn(w, pull)).verdict).toBe("noted");
  });

  test("outflows only in the context: noted through Bench, judged as the window with another fee payer", async () => {
    for (const [sentBy, verdict] of [
      ["bench", "noted"],
      ["owner", "leak suspected"],
    ] as const) {
      const { w } = launched();
      const sell = w.sell(9_000n, 6n * (SOL / 10n));
      const pull = w.pull(PULL_SLOT, { sentBy, paid: 94n * (SOL / 10n) });
      expect(await verdictOn(w, pull)).toEqual({
        verdict,
        outflows: [outflowOf(w, sell, 6n * (SOL / 10n), 24n * (SOL / 10n))],
        leak: [],
      });
    }
  });

  test("a pull that nothing left the pool before: clean", async () => {
    const { w } = launched();
    w.buy(9_990n, SOL);
    const pull = w.pull(PULL_SLOT);
    expect(await verdictOn(w, pull)).toEqual({
      verdict: "clean",
      outflows: [],
      leak: [],
    });
  });

  test("a front-run in the pull's own block and a leak a hundred slots earlier are both found", async () => {
    const { w } = launched();
    w.buy(2_000n, 80n * SOL);
    // 30 SOL of the 100 in the pool, in another validator's slot…
    const leak = w.sell(9_900n, 30n * SOL);
    // …and 0.02 SOL in the pull's own block, before it.
    const front = w.sell(PULL_SLOT, SOL / 50n);
    const pull = w.pull(PULL_SLOT);
    expect(fourEach(leak.slot)).not.toBe(fourEach(PULL_SLOT));
    expect(await verdictOn(w, pull)).toEqual({
      verdict: "front-run",
      outflows: [
        { ...outflowOf(w, front, SOL / 50n, 4n * (SOL / 50n)), txIndex: 0 },
      ],
      leak: [outflowOf(w, leak, 30n * SOL, 120n * SOL)],
    });
  });

  test("a validator that can't be told: a sell before the pull that crosses a front-run's line is a front-run", async () => {
    // 0.6 SOL of the 20 in the pool, five slots before the pull, in another
    // validator's slot: 3%, which is noted where both validators are known.
    const known = launched();
    const noted = known.w.sell(PULL_SLOT - 5n, 6n * (SOL / 10n));
    const through = known.w.pull(PULL_SLOT);
    expect(fourEach(noted.slot)).not.toBe(fourEach(PULL_SLOT));
    expect((await verdictOn(known.w, through)).verdict).toBe("noted");

    // The validator of the pull's block, of the sell's slot, or of both.
    const unknown: ((slot: bigint) => Address | null)[] = [
      (slot) => (slot === PULL_SLOT ? null : fourEach(slot)),
      (slot) => (slot === PULL_SLOT ? fourEach(slot) : null),
      () => null,
    ];
    for (const leaderOf of unknown) {
      const { w } = launched({ leaderOf });
      const sell = w.sell(PULL_SLOT - 5n, 6n * (SOL / 10n));
      const pull = w.pull(PULL_SLOT);
      expect(await verdictOn(w, pull)).toEqual({
        verdict: "front-run",
        outflows: [outflowOf(w, sell, 6n * (SOL / 10n), 24n * (SOL / 10n))],
        leak: [],
      });
    }
  });

  test("a large sell in a slot whose validator can't be told, before a front-run in the pull's own block: it stands as a leak too", async () => {
    // Only the validator of the pull's block is known.
    const { w } = launched({
      leaderOf: (slot) => (slot === PULL_SLOT ? fourEach(slot) : null),
    });
    w.buy(2_000n, 80n * SOL);
    // 30 SOL of the 100 in the pool, a hundred slots before the pull…
    const large = w.sell(9_900n, 30n * SOL);
    // …and 0.02 SOL in the pull's own block, before it.
    const front = w.sell(PULL_SLOT, SOL / 50n);
    const pull = w.pull(PULL_SLOT);
    // Listing the pull's validator settles the front-run: the 30 SOL may
    // not have been its doing, and stay to be looked into.
    expect(await verdictOn(w, pull)).toEqual({
      verdict: "front-run",
      outflows: [
        outflowOf(w, large, 30n * SOL, 120n * SOL),
        blockOutflowOf(w, front, 0, SOL / 50n, 4n * (SOL / 50n)),
      ],
      leak: [outflowOf(w, large, 30n * SOL, 120n * SOL)],
    });
  });

  test("the lines can move without the chain being read again", async () => {
    const { w } = launched();
    w.sell(9_900n, SOL / 2n);
    const pull = w.pull(PULL_SLOT);
    const check = await checked(w, pull);
    const read = structuredClone(w.calls);
    expect(pullVerdict(check, pull).verdict).toBe("noted");
    expect(
      pullVerdict(check, pull, { ...PULL_THRESHOLDS, leakShareBps: 200n })
        .verdict
    ).toBe("leak suspected");
    expect(w.calls).toEqual(read);
  });
});

describe("checkPull with Bench's own reader (program-actions.ts): transactions the node gives without logs", () => {
  /** The watch's dependencies with Bench's reader of what its program did, as the server wires them (index-tokens-runtime.ts). */
  const withReader = (w: World) => ({
    ...w.deps,
    async benchEvents(transaction: WatchTransaction, mint: Address) {
      w.calls.benchEvents.push({ transaction, mint });
      return benchEventsOf(transaction, { mint });
    },
  });
  /** What ran in `transaction`, and its logs as the node gave them: none unless given. */
  const ranIn = (
    transaction: WatchTransaction,
    ran: { logMessages: string[]; instructions: WatchInstruction[] },
    logs: "whole" | "cut" | "none" = "none"
  ) => {
    transaction.instructions = ran.instructions;
    transaction.logMessages =
      logs === "whole"
        ? ran.logMessages
        : logs === "cut"
          ? [...ran.logMessages.slice(0, 2), "Log truncated"]
          : null;
  };

  test("DLMM Pro: Bench's collection and the owner's claim are excused by the amounts of their calls to themselves, and an earlier pull is the owner's own, logs or none", async () => {
    for (const logs of ["none", "cut", "whole"] as const) {
      const { w } = launched();
      const collection = w.add(9_900n, { sol: -120_010n });
      ranIn(
        collection,
        landedCalls([
          ranDlmmCollect(DLMM_NAMES, {
            mint: MINT,
            feesClaimed: 120_010n,
            benchFees: 60_005n,
          }).call,
        ]),
        logs
      );
      const claim = w.add(9_920n, { sol: -40_000n });
      ranIn(
        claim,
        landedCalls([
          ranDlmmClaim(DLMM_NAMES, {
            mint: MINT,
            feesClaimed: 40_000n,
            benchFees: 20_000n,
            paid: 20_000n,
          }).call,
        ]),
        logs
      );
      const earlier = w.add(9_940n, { sol: -SOL });
      ranIn(
        earlier,
        landedCalls([ranDlmmPull(DLMM_NAMES, { mint: MINT }).call]),
        logs
      );
      const pull = w.pull(PULL_SLOT);
      expect(await checkPull(withReader(w), pull)).toEqual({
        checked: checkOf(pull, []),
      });
      expect(w.calls.benchEvents.map(({ transaction }) => transaction)).toEqual(
        [collection, claim, earlier]
      );
    }
  });

  test("DLMM Pro without logs: an instruction whose call to itself is missing, or another token's, excuses nothing", async () => {
    const { w } = launched();
    const spoiled = w.add(9_900n, { sol: -120_010n });
    ranIn(
      spoiled,
      landedCalls([
        ranDlmmCollect(DLMM_NAMES, {
          mint: MINT,
          feesClaimed: 120_010n,
          benchFees: 60_005n,
          selfCall: null,
        }).call,
      ])
    );
    const other = w.add(9_950n, { sol: -40_000n });
    ranIn(
      other,
      landedCalls([
        ranDlmmCollect(DLMM_NAMES, {
          mint: OTHER_MINT,
          feesClaimed: 40_000n,
          benchFees: 20_000n,
        }).call,
      ])
    );
    const pull = w.pull(PULL_SLOT);
    expect(
      (await checked({ ...w, deps: withReader(w) }, pull)).outflows
    ).toEqual([
      outflowOf(w, spoiled, 120_010n, 0n),
      outflowOf(w, other, 40_000n, 0n),
    ]);
  });

  test("DAMM v2 without logs: a collection whose transfers add up, a claim, a restart and an earlier pull excuse nothing, each an outflow in full; with their logs, all are Bench's own", async () => {
    for (const logs of ["none", "whole"] as const) {
      const { w } = launched();
      const collection = w.add(9_900n, { sol: -120_010n });
      ranIn(collection, landed([ranCollect({ mint: MINT })]), logs);
      const claim = w.add(9_910n, { sol: -120_010n });
      ranIn(claim, landed([ranClaim({ mint: MINT })]), logs);
      const restart = w.add(9_920n, { sol: -16_472n, tokens: 65_888n });
      ranIn(
        restart,
        landed([ranReseed({ mint: MINT, lamports: 16_472n })]),
        logs
      );
      const earlier = w.add(9_940n, { sol: -SOL });
      ranIn(earlier, landed([ranPull({ mint: MINT, pulls: 1 })]), logs);
      const pull = w.pull(PULL_SLOT);
      expect(
        (await checked({ ...w, deps: withReader(w) }, pull)).outflows
      ).toEqual(
        logs === "whole"
          ? []
          : [
              outflowOf(w, collection, 120_010n, 0n),
              outflowOf(w, claim, 120_010n, 0n),
              outflowOf(w, restart, 16_472n, 65_888n),
              outflowOf(w, earlier, SOL, 0n),
            ]
      );
    }
  });

  test("neither logs nor instructions: nothing is excused, the outflow counts in full", async () => {
    const { w } = launched();
    const bare = w.add(9_950n, { sol: -30_000n });
    bare.logMessages = null;
    bare.instructions = null;
    const pull = w.pull(PULL_SLOT);
    expect(
      (await checked({ ...w, deps: withReader(w) }, pull)).outflows
    ).toEqual([outflowOf(w, bare, 30_000n, 0n)]);
  });

  test("without logs, a DLMM Pro collection beside a DAMM v2 one of the same token excuses nothing; neither logs nor instructions, nothing either", async () => {
    const { w } = launched();
    const both = w.add(9_900n, { sol: -240_020n });
    ranIn(
      both,
      landedCalls([
        ranDlmmCollect(DLMM_NAMES, {
          mint: MINT,
          feesClaimed: 120_010n,
          benchFees: 60_005n,
        }).call,
        asCall(ranCollect({ mint: MINT })),
      ])
    );
    const bare = w.add(9_950n, { sol: -30_000n });
    bare.logMessages = null;
    bare.instructions = null;
    const pull = w.pull(PULL_SLOT);
    expect(
      (await checked({ ...w, deps: withReader(w) }, pull)).outflows
    ).toEqual([
      outflowOf(w, both, 240_020n, 0n),
      outflowOf(w, bare, 30_000n, 0n),
    ]);
  });
});
