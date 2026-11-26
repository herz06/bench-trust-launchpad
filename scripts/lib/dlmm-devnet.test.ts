/**
 * The events the devnet scripts read for DLMM Pro tokens (dlmm-devnet.ts:
 * dlmmRunsOf), against transactions that really ran: Bench's collection,
 * the owner's claim and a pull of one token on the DLMM Pro surfnet of
 * tests/dlmm-e2e (mainnet's DLMM Pro build), kept by part 9 as the event
 * reader's fixture. The node cut the pull's log; its event is read whole
 * from the program's call to itself. Also a launch built here from the
 * program's own event encoders, and what a refused trade's slippage is.
 * No network:
 *   bun test --conditions=react-server scripts/lib/dlmm-devnet.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressEncoder,
  type Address,
  type Signature,
} from "@solana/kit";
import recorded from "../../app/lib/server/test-fixtures/program-actions/dlmm-e2e.json";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  getDlmmPoolCreatedEventEncoder,
  getFeesClaimedEventEncoder,
  getLaunchedEventEncoder,
} from "../../app/generated/bench";
import { tradeErrorMessageOn } from "../../app/lib/amm/trade-errors";
import {
  EVENT_CALL_TAG,
  eventAuthorityOf,
} from "../../app/lib/chain/self-calls";
import {
  toWatchTransaction,
  type RpcTransaction,
  type WatchInstruction,
} from "../../app/lib/chain/transactions";
import { TradeSendError } from "../../app/lib/trade/send";
import {
  dlmmEventInTransaction,
  dlmmEventOf,
  dlmmInstructionKindOf,
  dlmmRunsOf,
  failedNames,
  formatSol,
  slippageErrorOn,
  tokenAmountOf,
  check,
} from "./dlmm-devnet";

type Recorded = {
  mint: string;
  events: {
    kind: string;
    signature: string;
    pullNumber: number | null;
    paidLamports: number | null;
    keptLamports: number | null;
    feesLamports: number | null;
    benchFeesLamports: number | null;
    tokensSold: number | null;
  }[];
  transactions: Record<
    string,
    {
      slot: number;
      blockTime: number | null;
      meta: unknown;
      transaction: unknown;
    }
  >;
};
const RECORDED = recorded as unknown as Recorded;
const MINT = address(RECORDED.mint);

/** A recorded transaction as the scripts read it (getTransaction, "json"). */
function watched(kind: string) {
  const stored = RECORDED.events.find((event) => event.kind === kind)!;
  const found = RECORDED.transactions[stored.signature];
  return {
    stored,
    transaction: toWatchTransaction(stored.signature as Signature, {
      slot: BigInt(found.slot),
      blockTime: found.blockTime === null ? null : BigInt(found.blockTime),
      meta: found.meta as RpcTransaction["meta"],
      transaction: found.transaction as RpcTransaction["transaction"],
    }),
  };
}
const big = (value: number | null) => BigInt(value ?? -1);

describe("events from the program's calls to itself, in transactions that ran", () => {
  test("Bench's collection: one run, its FeesCollected event with the amounts the reader stored", () => {
    const { stored, transaction } = watched("fees_collected");
    const runs = dlmmRunsOf(transaction.instructions, MINT);
    expect(runs?.map(({ kind }) => kind)).toEqual(["collect"]);
    const event = dlmmEventOf(runs, "collect")!;
    expect([
      event.mint,
      event.feesClaimed,
      event.benchFees,
      event.kept,
    ]).toEqual([
      MINT,
      big(stored.feesLamports),
      big(stored.benchFeesLamports),
      big(stored.keptLamports),
    ]);
  });

  test("the owner's claim: its FeesClaimed event names the owner, who signed it", () => {
    const { stored, transaction } = watched("fees_claimed");
    const runs = dlmmRunsOf(transaction.instructions, MINT);
    expect(runs?.map(({ kind }) => kind)).toEqual(["claim"]);
    const event = dlmmEventOf(runs, "claim")!;
    expect([event.paid, event.feesClaimed, event.benchFees]).toEqual([
      big(stored.paidLamports),
      big(stored.feesLamports),
      big(stored.benchFeesLamports),
    ]);
    // Bench's payer first, the owner's wallet second.
    expect(event.owner).toBe(transaction.accountKeys[1]);
  });

  test("the pull whose log the node cut: its Pulled event is read whole all the same", () => {
    const { stored, transaction } = watched("pulled");
    expect(transaction.logMessages?.at(-1)).toBe("Log truncated");
    const runs = dlmmRunsOf(transaction.instructions, MINT);
    expect(runs?.map(({ kind }) => kind)).toEqual(["pull"]);
    const event = dlmmEventOf(runs, "pull")!;
    expect(event).not.toBeNull();
    expect([
      event.pulls,
      event.paid,
      event.kept,
      event.feesClaimed,
      event.benchFees,
      event.tokensSold,
      event.restartPending,
    ]).toEqual([
      stored.pullNumber!,
      big(stored.paidLamports),
      big(stored.keptLamports),
      big(stored.feesLamports),
      big(stored.benchFeesLamports),
      big(stored.tokensSold),
      false,
    ]);
    // The owner signed it as the fee payer.
    expect(event.owner).toBe(transaction.accountKeys[0]);
    expect(event.restartLiquidity).toBeGreaterThan(0n);
  });

  test("the whole transaction, its log with it: each event comes from the program's call to itself, the cut pull's too", () => {
    for (const [stored, kind] of [
      ["fees_collected", "collect"],
      ["fees_claimed", "claim"],
      ["pulled", "pull"],
    ] as const) {
      const { transaction } = watched(stored);
      expect(dlmmEventInTransaction(transaction, MINT, kind)).toEqual(
        dlmmEventOf(dlmmRunsOf(transaction.instructions, MINT), kind)
      );
      expect(dlmmEventInTransaction(transaction, MINT, kind)).not.toBeNull();
      // The log alone says nothing of a DLMM Pro instruction's event.
      expect(
        dlmmEventInTransaction(
          { ...transaction, instructions: null },
          MINT,
          kind
        )
      ).toBeNull();
    }
    const { stored, transaction } = watched("pulled");
    expect(dlmmEventInTransaction(transaction, MINT, "pull")?.paid).toBe(
      big(stored.paidLamports)
    );
    expect(dlmmEventInTransaction(null, MINT, "pull")).toBeNull();
  });

  test("without the node's instructions nothing can be said; another token's mint finds nothing", () => {
    for (const kind of ["fees_collected", "fees_claimed", "pulled"]) {
      const { transaction } = watched(kind);
      expect(dlmmRunsOf(null, MINT)).toBeNull();
      expect(dlmmEventOf(null, "pull")).toBeNull();
      expect(
        dlmmRunsOf(
          transaction.instructions,
          address("11111111111111111111111111111112")
        )
      ).toEqual([]);
    }
  });

  test("a run without its call to itself, or with one that isn't the program's event authority's, has no event", () => {
    const { transaction } = watched("pulled");
    const instructions = transaction.instructions!;
    const authority = eventAuthorityOf(BENCH_PROGRAM_ADDRESS);
    const at = instructions.findIndex(
      ({ programAddress, accounts }) =>
        programAddress === BENCH_PROGRAM_ADDRESS &&
        accounts.length === 1 &&
        accounts[0] === authority
    );
    expect(at).toBeGreaterThan(0);
    const without = instructions.filter((_, index) => index !== at);
    expect(dlmmRunsOf(without, MINT)).toEqual([
      expect.objectContaining({ kind: "pull", event: null }),
    ]);
    const forged = instructions.map((instruction, index) =>
      index === at
        ? {
            ...instruction,
            accounts: [address("11111111111111111111111111111112")],
          }
        : instruction
    );
    expect(dlmmEventOf(dlmmRunsOf(forged, MINT), "pull")).toBeNull();
  });

  test("a call to itself that carries another kind's event is not the run's", () => {
    const { transaction } = watched("pulled");
    const instructions = transaction.instructions!;
    const authority = eventAuthorityOf(BENCH_PROGRAM_ADDRESS);
    const claimed = getFeesClaimedEventEncoder().encode({
      mint: MINT,
      owner: MINT,
      feesClaimed: 1n,
      benchFees: 0n,
      paid: 1n,
    });
    const swapped = instructions.map((instruction) =>
      instruction.programAddress === BENCH_PROGRAM_ADDRESS &&
      instruction.accounts[0] === authority
        ? {
            ...instruction,
            data: Uint8Array.from([...EVENT_CALL_TAG, ...claimed]),
          }
        : instruction
    );
    expect(dlmmEventOf(dlmmRunsOf(swapped, MINT), "pull")).toBeNull();
  });
});

describe("a launch's two events", () => {
  const authority = eventAuthorityOf(BENCH_PROGRAM_ADDRESS);
  const pool = address("11111111111111111111111111111113");
  const position = address("11111111111111111111111111111114");
  /** One of Bench's instructions with the mint where `dlmm_create_pool` and `dlmm_launch` have it (account 5). */
  /**
   * A launch step of Bench's, as today's build sends it: 28 accounts, the
   * mint the fifth; `previous` for the previous build's, 29 with the global
   * settings at 1, the mint the sixth.
   */
  /**
   * A launch step: today's (the pool's creation 28 accounts, the launch 29,
   * the close's fill book at 26), or the oldest build's (29 each, the
   * global settings at 1 and the System Program at 26: app/lib/dlmm/
   * launch-steps.ts).
   */
  const benchInstruction = (
    discriminator: Uint8Array,
    previous = false
  ): WatchInstruction => {
    const launch = discriminator.every(
      (byte, at) => byte === DLMM_LAUNCH_DISCRIMINATOR[at]
    );
    const accounts = Array.from(
      { length: previous || launch ? 29 : 28 },
      (): Address => pool
    );
    accounts[previous ? 5 : 4] = MINT;
    if (previous) accounts[26] = address("11111111111111111111111111111111");
    return {
      programAddress: BENCH_PROGRAM_ADDRESS,
      accounts,
      data: Uint8Array.from([...discriminator, 1, 2]),
    };
  };
  const selfCall = (event: Uint8Array): WatchInstruction => ({
    programAddress: BENCH_PROGRAM_ADDRESS,
    accounts: [authority],
    data: Uint8Array.from([...EVENT_CALL_TAG, ...event]),
  });
  const someCall: WatchInstruction = {
    programAddress: address("11111111111111111111111111111115"),
    accounts: [pool],
    data: new Uint8Array(3),
  };
  const created = getDlmmPoolCreatedEventEncoder().encode({
    mint: MINT,
    pool,
    position,
    tickSpacing: 32,
    floorTick: -53_472,
    topTick: 443_616,
    floorSqrtPrice: 1_273_057_583_493_198_633n,
  });
  const launched = getLaunchedEventEncoder().encode({
    mint: MINT,
    pool,
    position,
    presaleTotal: 750_000_000n,
    tokensBought: 154_000_000_000n,
    liquidity: 1_449_264_387_631n,
    anchorLiquidity: 0n,
    refunds: 0n,
  });

  test("both steps in one transaction: each step's event follows what it called", () => {
    const runs = dlmmRunsOf(
      [
        benchInstruction(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR)),
        someCall,
        selfCall(Uint8Array.from(created)),
        benchInstruction(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR)),
        someCall,
        someCall,
        selfCall(Uint8Array.from(launched)),
      ],
      MINT
    );
    expect(runs?.map(({ kind, at }) => [kind, at])).toEqual([
      ["create-pool", 0],
      ["launch", 3],
    ]);
    expect(dlmmEventOf(runs, "create-pool")).toMatchObject({
      floorTick: -53_472,
      topTick: 443_616,
      tickSpacing: 32,
    });
    expect(dlmmEventOf(runs, "launch")).toMatchObject({
      presaleTotal: 750_000_000n,
      anchorLiquidity: 0n,
    });
    // Swapped round, neither is its instruction's event.
    const swapped = dlmmRunsOf(
      [
        benchInstruction(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR)),
        selfCall(Uint8Array.from(launched)),
        benchInstruction(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR)),
        selfCall(Uint8Array.from(created)),
      ],
      MINT
    );
    expect(swapped?.map(({ event }) => event)).toEqual([null, null]);
  });

  test("the previous build's steps, the global settings at 1 and the mint one place further: read the same; today's place of the mint in them is another token's", () => {
    const steps = (previous: boolean) => [
      benchInstruction(
        Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR),
        previous
      ),
      selfCall(Uint8Array.from(created)),
      benchInstruction(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR), previous),
      selfCall(Uint8Array.from(launched)),
    ];
    const runs = dlmmRunsOf(steps(true), MINT);
    expect(runs?.map(({ kind, at }) => [kind, at])).toEqual([
      ["create-pool", 0],
      ["launch", 2],
    ]);
    expect(dlmmEventOf(runs, "launch")).toMatchObject({
      presaleTotal: 750_000_000n,
    });
    expect(dlmmRunsOf(steps(false), MINT)).toEqual(runs);
    // The previous build's 29 accounts with the mint where today's build
    // names it: the global settings moved it on, so it isn't the mint.
    const misplaced = steps(true).map((instruction) =>
      instruction.accounts.length === 29
        ? {
            ...instruction,
            accounts: instruction.accounts.with(5, pool).with(4, MINT),
          }
        : instruction
    );
    expect(dlmmRunsOf(misplaced, MINT)).toEqual([]);
  });

  test("two runs of one kind for the token: neither is the one", () => {
    const runs = dlmmRunsOf(
      [
        benchInstruction(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR)),
        selfCall(Uint8Array.from(created)),
        benchInstruction(Uint8Array.from(DLMM_CREATE_POOL_DISCRIMINATOR)),
        selfCall(Uint8Array.from(created)),
      ],
      MINT
    );
    expect(runs).toHaveLength(2);
    expect(runs?.every(({ event }) => event !== null)).toBe(true);
    expect(dlmmEventOf(runs, "create-pool")).toBeNull();
  });

  test("the five instructions by their discriminators, and nothing else", () => {
    expect(
      dlmmInstructionKindOf(Uint8Array.from(DLMM_LAUNCH_DISCRIMINATOR))
    ).toBe("launch");
    expect(dlmmInstructionKindOf(new Uint8Array(8))).toBeNull();
    expect(dlmmInstructionKindOf(new Uint8Array(2))).toBeNull();
  });
});

describe("the scripts' small helpers", () => {
  test("a trade's slippage on DLMM Pro: its program's own error, and the page's words for it", () => {
    expect(slippageErrorOn()).toEqual({
      code: 6019,
      name: "DLMM Pro's ExceededSlippage",
    });
    // DLMM Pro's 6019 is the price that moved.
    const refused = new TradeSendError("refused", 6019, null);
    expect(tradeErrorMessageOn(refused)).toBe(
      "The price moved more than your slippage allows before the trade could be made, so it wasn't made. Trying again, or allowing more slippage, may get it through. Nothing was signed, and nothing was paid."
    );
    // DLMM Pro's own 6002 is "Invalid admin": no refusal a member can put right.
    expect(tradeErrorMessageOn(new TradeSendError("refused", 6002, null))).toBe(
      "This trade would fail, so it wasn't sent. Nothing was signed, and nothing was paid."
    );
  });

  test("named checks, SOL to the lamport, a token account's amount", () => {
    expect(
      failedNames([check("a", true), check("b", false), check("c", false)])
    ).toEqual(["b", "c"]);
    expect(formatSol(100_017_488_818n)).toBe("100.017488818");
    expect(formatSol(-5_000n)).toBe("-0.000005");
    expect(formatSol(2n * 1_000_000_000n)).toBe("2");
    const data = new Uint8Array(165);
    data.set(getAddressEncoder().encode(MINT), 0);
    new DataView(data.buffer).setBigUint64(64, 21_000_000_000_000n, true);
    expect(tokenAmountOf(data)).toBe(21_000_000_000_000n);
    expect(tokenAmountOf(new Uint8Array(71))).toBeNull();
    expect(tokenAmountOf(null)).toBeNull();
  });
});
