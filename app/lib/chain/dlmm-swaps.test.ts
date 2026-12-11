/**
 * dlmm-swaps.ts: a DLMM Pro pool's trades in a transaction. On every trade
 * the program's own test made against mainnet's DLMM Pro build
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json: trades[] and the
 * pulls' own sales), each event's bytes behind the swap the page builds for
 * it (app/lib/dlmm/swap.ts), read back as exactly that trade: what the
 * trader's accounts gained and lost, as the record measured them. And on
 * made-up transactions, laid out by DLMM Pro's interface file
 * (test-dlmm-swaps.ts): Bench's own swaps, self-calls, several swaps,
 * other pools, swaps and events that don't belong together. No network:
 *   bun test --conditions=react-server app/lib/chain/dlmm-swaps.test.ts
 */
import { describe, expect, test } from "bun:test";
import {
  address,
  createNoopSigner,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  parseDlmmLaunchInstruction,
  parseDlmmWithdrawAllInstruction,
} from "../../generated/bench";
import { decodeDlmmSwapEvent } from "../dlmm/accounts";
import {
  hasDiscriminator,
  SWAP_PARTIAL_FILL_DISCRIMINATOR,
} from "../dlmm/program";
import { getDlmmSwapInstruction } from "../dlmm/swap";
import { createAccountRan } from "../portfolio/test-history";
import {
  DLMM_RECORD,
  RECORDED_TRADES,
  recordedBenchPool,
  recordedToken,
} from "../trade/test-dlmm-pools";
import { placedTradesOf } from "./dlmm-swaps";
import { placedTradesOf as poolPlacedTradesOf, tradesOf } from "./pool-swaps";
import type { PlacedTrade } from "./swaps";
import {
  BENCH_DLMM_INSTRUCTIONS,
  benchDlmmRan,
  benchEventRan,
  dlmmAddressOf,
  dlmmEventRan,
  dlmmFreeMoveRan,
  dlmmSwapEventData,
  dlmmSwapInstruction,
  dlmmSwapRan,
  EVENT_TAG,
  lastBenchLaunchRan,
  previousBenchLaunchRan,
} from "./test-dlmm-swaps";
import type { WatchInstruction, WatchTransaction } from "./transactions";

const SIGNATURE = "1".repeat(64) as Signature;

const landed = (
  instructions: readonly WatchInstruction[] | null
): WatchTransaction => ({
  signature: SIGNATURE,
  slot: 7n,
  blockTime: 1_794_400_000n,
  failed: false,
  accountKeys: [],
  preTokenBalances: [],
  postTokenBalances: [],
  logMessages: [],
  instructions,
});

/** An instruction as the node lists it: its accounts by address. */
const watch = (instruction: Instruction): WatchInstruction => ({
  programAddress: instruction.programAddress,
  accounts: (instruction.accounts ?? []).map(({ address }) => address),
  data: Uint8Array.from(instruction.data ?? []),
});

/** A recorded event's bytes as the instruction data DLMM Pro reports it with: Anchor's tag in front. */
const eventOf = (hex: string): Uint8Array =>
  Uint8Array.from([
    ...EVENT_TAG,
    ...(hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)),
  ]);

/** A made-up pool, its mint, two traders and their token accounts. */
const POOL = dlmmAddressOf(31, 1);
const OTHER_POOL = dlmmAddressOf(31, 2);
const MINT = dlmmAddressOf(32, 1);
const WALLET = dlmmAddressOf(33, 1);
const STRANGER = dlmmAddressOf(33, 2);
const ACCOUNT = dlmmAddressOf(34, 1);
const LAUNCH_PAYER = dlmmAddressOf(35, 1);
const TOKEN_STATE = dlmmAddressOf(35, 2);

const buyBy = (trader: Address, lamports = 7n, tokens = 11n, pool = POOL) =>
  dlmmSwapRan({
    side: "buy",
    lamports,
    tokens,
    trader,
    account: ACCOUNT,
    pool,
    mint: MINT,
  });
const saleBy = (trader: Address, tokens = 5n, lamports = 3n, pool = POOL) =>
  dlmmSwapRan({
    side: "sell",
    lamports,
    tokens,
    trader,
    account: ACCOUNT,
    pool,
    mint: MINT,
  });

describe("every trade the record holds", () => {
  test("each event's bytes behind the swap the page builds give exactly that trade: what the trader's accounts gained and lost, and the price after it", async () => {
    let read = 0;
    for (const [i, trade] of RECORDED_TRADES.entries()) {
      if (!trade.landed) continue;
      const pool = recordedBenchPool(trade);
      const trader = createNoopSigner(dlmmAddressOf(36, i));
      const buy = trade.side === "buy";
      const swap = await getDlmmSwapInstruction(pool, {
        trader,
        side: buy ? "buy" : "sell",
        amountIn: BigInt(trade.amountIn),
        minimumOut: 1n,
        referralAccount: null,
      });
      const transaction = landed([
        watch(swap),
        dlmmEventRan(eventOf(trade.event!.bytes)),
      ]);
      const [amountIn, amountOut] = [
        BigInt(trade.amountIn),
        BigInt(trade.amountOut!),
      ];
      const expected: PlacedTrade[] = [
        {
          trade: {
            signature: SIGNATURE,
            ordinal: 0,
            slot: 7n,
            blockTime: 1_794_400_000,
            side: buy ? "buy" : "sell",
            lamports: buy ? amountIn : amountOut,
            tokens: buy ? amountOut : amountIn,
            sqrtPriceAfter: BigInt(trade.after!.sqrtPrice),
            trader: trader.address,
          },
          at: 1,
        },
      ];
      expect(placedTradesOf(transaction, pool.address)).toEqual(expected);
      // Read through the pool's reader (pool-swaps.ts), it is the same.
      expect(poolPlacedTradesOf(transaction, pool.address)).toEqual(expected);
      read += 1;
    }
    expect(read).toBe(25);
  });

  test("a pull's own sale into its order is Bench's: the token state signs it after the pull of Bench's program", () => {
    let pulls = 0;
    for (const pull of DLMM_RECORD.pulls) {
      if (!pull.saleEvent) continue;
      const token = recordedToken(pull.token);
      const sale = dlmmSwapInstruction({
        side: "sell",
        amountIn: BigInt(pull.tokensSold),
        trader: token.tokenState,
        account: dlmmAddressOf(37, 1),
        pool: token.pool,
        mint: token.mint,
      });
      const transaction = landed([
        benchDlmmRan("dlmm_withdraw_all", token.tokenState),
        sale,
        dlmmEventRan(eventOf(pull.saleEvent.bytes)),
        benchEventRan(),
      ]);
      expect(placedTradesOf(transaction, token.pool)).toEqual([]);
      // Signed by anyone else, the same sale is a trade.
      const signed = landed([
        benchDlmmRan("dlmm_withdraw_all", token.tokenState),
        { ...sale, accounts: sale.accounts.with(11, STRANGER) },
        dlmmEventRan(eventOf(pull.saleEvent.bytes)),
      ]);
      expect(placedTradesOf(signed, token.pool)).toHaveLength(1);
      pulls += 1;
    }
    expect(pulls).toBeGreaterThan(3);
  });
});

describe("Bench's own swaps", () => {
  test("the places of the accounts they sign their swaps with are the generated client's: dlmm_launch's launch payer, dlmm_withdraw_all's token state", () => {
    const launch = benchDlmmRan("dlmm_launch", LAUNCH_PAYER);
    expect(
      parseDlmmLaunchInstruction({
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: launch.accounts.map((one) => ({ address: one, role: 0 })),
        data: launch.data,
      }).accounts.launchPayer.address
    ).toBe(LAUNCH_PAYER);
    const pull = benchDlmmRan("dlmm_withdraw_all", TOKEN_STATE);
    // The pull's data carries its passkey approval besides the tag.
    const data = Uint8Array.from([...pull.data, ...new Uint8Array(8), 0]);
    expect(
      parseDlmmWithdrawAllInstruction({
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: pull.accounts.map((one) => ({ address: one, role: 0 })),
        data,
      }).accounts.tokenState.address
    ).toBe(TOKEN_STATE);
    expect(BENCH_DLMM_INSTRUCTIONS.dlmm_launch.signerAt).toBe(9);
    expect(BENCH_DLMM_INSTRUCTIONS.dlmm_withdraw_all.signerAt).toBe(4);
  });

  test("a launch the last build sent, before the fill (no fill book): its buy is Bench's own as well", () => {
    const last = lastBenchLaunchRan(LAUNCH_PAYER);
    expect(last.accounts).toHaveLength(28);
    expect(last.accounts[9]).toBe(LAUNCH_PAYER);
    expect(
      placedTradesOf(
        landed([last, ...buyBy(LAUNCH_PAYER), benchEventRan()]),
        POOL
      )
    ).toEqual([]);
  });

  test("a launch the oldest build sent, with the global settings at 1 and its launch payer one place further: its buy is Bench's own as well", () => {
    const previous = previousBenchLaunchRan(LAUNCH_PAYER);
    expect(previous.accounts).toHaveLength(29);
    expect(previous.accounts[10]).toBe(LAUNCH_PAYER);
    expect(
      placedTradesOf(
        landed([previous, ...buyBy(LAUNCH_PAYER), benchEventRan()]),
        POOL
      )
    ).toEqual([]);
    // The account at today's place of the launch payer is another account
    // of that launch: a buy it signs is a trade.
    expect(
      placedTradesOf(
        landed([previous, ...buyBy(previous.accounts[9]), benchEventRan()]),
        POOL
      )
    ).toHaveLength(1);
  });

  test("a launch whose two steps went in one transaction: the pool's creation, its event, the launch, its buy and its event; no trade", () => {
    const transaction = landed([
      benchDlmmRan("dlmm_create_pool"),
      // What the first step called: DLMM Pro's creation, then the event
      // Bench's program writes by calling itself.
      {
        programAddress: buyBy(WALLET)[0].programAddress,
        accounts: [POOL],
        data: Uint8Array.of(9),
      },
      benchEventRan(),
      benchDlmmRan("dlmm_launch", LAUNCH_PAYER),
      ...buyBy(LAUNCH_PAYER, 50_000_000_000n, 6_928_836_333_960n),
      benchEventRan(),
    ]);
    expect(placedTradesOf(transaction, POOL)).toEqual([]);
    expect(tradesOf(transaction, POOL)).toEqual([]);
  });

  test("an event Bench's program writes by calling itself is no instruction of Bench's that swaps: one between the launch and its buy hides nothing, and hides the buy no less", () => {
    const transaction = landed([
      benchDlmmRan("dlmm_launch", LAUNCH_PAYER),
      benchEventRan(),
      ...buyBy(LAUNCH_PAYER),
    ]);
    expect(placedTradesOf(transaction, POOL)).toEqual([]);
    // A member's buy right after a fee claim and its event is a trade.
    const claimed = landed([
      benchDlmmRan("dlmm_claim_fees"),
      benchEventRan(),
      ...buyBy(WALLET),
    ]);
    expect(
      placedTradesOf(claimed, POOL)!.map(({ trade }) => trade.trader)
    ).toEqual([WALLET]);
  });

  test("only the account the instruction signs its swap with makes a swap Bench's: a member's swap after a launch is a trade, and so is one signed by a launch payer after anything else", () => {
    const afterLaunch = landed([
      benchDlmmRan("dlmm_launch", LAUNCH_PAYER),
      ...buyBy(LAUNCH_PAYER),
      ...buyBy(WALLET),
    ]);
    expect(
      placedTradesOf(afterLaunch, POOL)!.map(({ trade }) => trade.trader)
    ).toEqual([WALLET]);
    // A launch payer's swap after a fee claim, or with no instruction of
    // Bench's before it: Bench's program signed nothing there.
    for (const before of [[benchDlmmRan("dlmm_claim_fees")], []])
      expect(
        placedTradesOf(landed([...before, ...buyBy(LAUNCH_PAYER)]), POOL)
      ).toHaveLength(1);
    // Another program's instructions named like Bench's are not Bench's.
    const elsewhere = landed([
      benchDlmmRan("dlmm_launch", LAUNCH_PAYER, dlmmAddressOf(38, 1)),
      ...buyBy(LAUNCH_PAYER),
    ]);
    expect(placedTradesOf(elsewhere, POOL)).toHaveLength(1);
  });
});

describe("what a transaction holds", () => {
  test("two swaps of the pool: two trades, numbered in the order they ran, each at its event", () => {
    const transaction = landed([...saleBy(STRANGER), ...buyBy(WALLET)]);
    const placed = placedTradesOf(transaction, POOL)!;
    expect(
      placed.map(({ trade, at }) => [
        trade.ordinal,
        trade.side,
        trade.trader,
        trade.lamports,
        trade.tokens,
        at,
      ])
    ).toEqual([
      [0, "sell", STRANGER, 3n, 5n, 3],
      [1, "buy", WALLET, 7n, 11n, 7],
    ]);
    expect(poolPlacedTradesOf(transaction, POOL)).toEqual(placed);
  });

  test("another pool's swaps are that pool's: held against the pool, by the swap and by the event", () => {
    const transaction = landed([
      ...buyBy(WALLET, 7n, 11n, OTHER_POOL),
      ...saleBy(STRANGER),
    ]);
    expect(
      placedTradesOf(transaction, POOL)!.map(({ trade }) => trade.trader)
    ).toEqual([STRANGER]);
    expect(
      placedTradesOf(transaction, OTHER_POOL)!.map(({ trade }) => trade.trader)
    ).toEqual([WALLET]);
    // A swap of the pool followed by an event of another pool, or the
    // other way round: neither is the pool's trade.
    const [swap, , , event] = buyBy(WALLET);
    const otherEvent = buyBy(WALLET, 7n, 11n, OTHER_POOL)[3];
    expect(placedTradesOf(landed([swap, otherEvent]), POOL)).toEqual([]);
    expect(
      placedTradesOf(
        landed([buyBy(WALLET, 7n, 11n, OTHER_POOL)[0], event]),
        POOL
      )
    ).toEqual([]);
  });

  test("an event without its swap is no trade: nothing before it, or DLMM Pro's last instruction something else", () => {
    const [swap, ...rest] = buyBy(WALLET);
    const event = rest[2];
    expect(placedTradesOf(landed([event]), POOL)).toEqual([]);
    expect(placedTradesOf(landed(rest), POOL)).toEqual([]);
    // DLMM Pro's last instruction isn't a swap.
    const notSwap = { ...swap, data: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8) };
    expect(placedTradesOf(landed([notSwap, event]), POOL)).toEqual([]);
    // A swap of another program's.
    const elsewhere = { ...swap, programAddress: dlmmAddressOf(38, 2) };
    expect(placedTradesOf(landed([elsewhere, event]), POOL)).toEqual([]);
    // With its swap, it is one.
    expect(placedTradesOf(landed([swap, event]), POOL)).toHaveLength(1);
  });

  test("an event of another size, or of another kind, is nothing this reader knows", () => {
    const [swap, , , event] = buyBy(WALLET);
    for (const data of [
      Uint8Array.from([...event.data, 0]),
      event.data.slice(0, -1),
      // Another event's discriminator.
      Uint8Array.from(event.data, (byte, at) => (at === 8 ? byte ^ 1 : byte)),
      // A flag that isn't a bool.
      Uint8Array.from(event.data, (byte, at) => (at === 88 ? 2 : byte)),
    ])
      expect(placedTradesOf(landed([swap, { ...event, data }]), POOL)).toEqual(
        []
      );
    // The event as DLMM Pro writes it, by its interface file.
    expect(
      dlmmSwapEventData({
        pool: POOL,
        swapForY: false,
        amountIn: 7n,
        amountOut: 11n,
      })
    ).toEqual(event.data);
  });

  test("a transaction that failed holds none; one the node gave no instructions for can't be told", () => {
    const failed = { ...landed(buyBy(WALLET)), failed: true };
    expect(placedTradesOf(failed, POOL)).toEqual([]);
    expect(poolPlacedTradesOf(failed, POOL)).toEqual([]);
    expect(placedTradesOf(landed(null), POOL)).toBeNull();
    expect(poolPlacedTradesOf(landed(null), POOL)).toBeNull();
    expect(placedTradesOf(landed([]), POOL)).toEqual([]);
  });

  test("a recorded pool's address, as a page reads it: the trades reader takes the pool it is given and no other", () => {
    // `life`'s 1-lamport buy, which brought nothing: still a trade, as
    // every swap of the pool is one.
    const trade = RECORDED_TRADES[0];
    expect(trade.amountOut).toBe("0");
    const life = recordedToken("life");
    const swap = dlmmSwapInstruction({
      side: "buy",
      amountIn: 1n,
      trader: WALLET,
      account: ACCOUNT,
      pool: life.pool,
      mint: life.mint,
    });
    const transaction = landed([
      swap,
      dlmmEventRan(eventOf(trade.event!.bytes)),
    ]);
    expect(placedTradesOf(transaction, life.pool)).toHaveLength(1);
    expect(
      placedTradesOf(transaction, address(recordedToken("thin").pool))
    ).toEqual([]);
  });
});

describe("DLMM Pro 0.2.0's swap_partial_fill", () => {
  // A buy offered 50 SOL that stopped at its price limit, and a sale of all
  // it bought that stopped at its own: LiteSVM's figures against 0.2.0
  // (2026-12-11), what each took and what it left with the trader.
  const partialBuy = dlmmSwapRan({
    side: "buy",
    lamports: 343_304_158n,
    tokens: 63_097_039_127n,
    trader: WALLET,
    account: ACCOUNT,
    pool: POOL,
    mint: MINT,
    partialFill: { offered: 50_000_000_000n, tickIdLimit: -52_260 },
  });
  const partialSale = dlmmSwapRan({
    side: "sell",
    lamports: 167_332_385n,
    tokens: 31_648_133_242n,
    trader: WALLET,
    account: ACCOUNT,
    pool: POOL,
    mint: MINT,
    partialFill: { offered: 63_097_039_127n, tickIdLimit: -52_293 },
  });

  test("a partial fill is a trade of what it took, as its event says: what stayed with the trader is no part of it", () => {
    const transaction = landed([...partialBuy, ...partialSale]);
    const placed = placedTradesOf(transaction, POOL)!;
    expect(
      placed.map(({ trade, at }) => [
        trade.ordinal,
        trade.side,
        trade.trader,
        trade.lamports,
        trade.tokens,
        at,
      ])
    ).toEqual([
      [0, "buy", WALLET, 343_304_158n, 63_097_039_127n, 3],
      [1, "sell", WALLET, 167_332_385n, 31_648_133_242n, 7],
    ]);
    expect(poolPlacedTradesOf(transaction, POOL)).toEqual(placed);
    // The swap is a swap_partial_fill for all that was offered; its event
    // says what it took, and the rest as left.
    const [swap, , , event] = partialBuy;
    expect(hasDiscriminator(swap.data, SWAP_PARTIAL_FILL_DISCRIMINATOR)).toBe(
      true
    );
    expect(
      new DataView(swap.data.buffer, swap.data.byteOffset).getBigUint64(8, true)
    ).toBe(50_000_000_000n);
    expect(decodeDlmmSwapEvent(event.data)).toMatchObject({
      amountIn: 343_304_158n,
      amountLeft: 49_656_695_842n,
      amountOut: 63_097_039_127n,
    });
    expect(decodeDlmmSwapEvent(partialSale[3].data)).toMatchObject({
      amountIn: 31_648_133_242n,
      amountLeft: 31_448_905_885n,
      amountOut: 167_332_385n,
    });
  });

  test("a partial fill that took all it was offered is the trade a swap of that amount is", () => {
    const whole = (partialFill?: { offered: bigint; tickIdLimit: null }) =>
      placedTradesOf(
        landed(
          dlmmSwapRan({
            side: "buy",
            lamports: 100_000_000n,
            tokens: 18_362_524_041n,
            trader: WALLET,
            account: ACCOUNT,
            pool: POOL,
            mint: MINT,
            ...(partialFill ? { partialFill } : {}),
          })
        ),
        POOL
      );
    expect(whole({ offered: 100_000_000n, tickIdLimit: null })).toEqual(
      whole()
    );
    expect(whole()).toHaveLength(1);
  });

  test("a free move is no trade: it sends no swap event, and a swap after it in the same transaction is a trade as ever", () => {
    const move = dlmmFreeMoveRan({
      side: "sell",
      trader: STRANGER,
      account: ACCOUNT,
      pool: POOL,
      mint: MINT,
      fromTickId: -53_472,
      tickIdLimit: -54_472,
    });
    expect(
      hasDiscriminator(move[0].data, SWAP_PARTIAL_FILL_DISCRIMINATOR)
    ).toBe(true);
    expect(placedTradesOf(landed(move), POOL)).toEqual([]);
    expect(poolPlacedTradesOf(landed(move), POOL)).toEqual([]);
    // A buy right after it, from below the floor.
    expect(
      placedTradesOf(landed([...move, ...buyBy(WALLET)]), POOL)!.map(
        ({ trade, at }) => [trade.side, trade.trader, at]
      )
    ).toEqual([["buy", WALLET, 5]]);
  });

  test("a launch's own free moves back to the floor are no trades: a launch after a buy from the guard holds none", () => {
    const launch = landed([
      benchDlmmRan("dlmm_launch", LAUNCH_PAYER),
      // Down to the floor, the token state's tokens offered.
      ...dlmmFreeMoveRan({
        side: "sell",
        trader: TOKEN_STATE,
        account: ACCOUNT,
        pool: POOL,
        mint: MINT,
        fromTickId: -53_440,
        tickIdLimit: -53_472,
      }),
      // Up onto the floor's own tick, the launch payer's SOL offered.
      ...dlmmFreeMoveRan({
        side: "buy",
        trader: LAUNCH_PAYER,
        account: ACCOUNT,
        pool: POOL,
        mint: MINT,
        fromTickId: -53_473,
        tickIdLimit: -53_472,
      }),
      // The trusted sale's buy.
      ...buyBy(LAUNCH_PAYER, 1_000_000_000n, 5n),
    ]);
    expect(placedTradesOf(launch, POOL)).toEqual([]);
    expect(poolPlacedTradesOf(launch, POOL)).toEqual([]);
  });
});

describe("a trade with its place", () => {
  test("a recorded buy after its account's creation: the event is the swap's fourth instruction after it", async () => {
    // The record's buy of 0.01 SOL as the page builds it, the two
    // transfers DLMM Pro makes between the swap and its event, and the
    // event's recorded bytes.
    const trade = RECORDED_TRADES.find(
      (recorded) =>
        recorded.token === "life" &&
        recorded.note === "0.01 SOL" &&
        recorded.landed
    )!;
    const pool = recordedBenchPool(trade);
    const life = recordedToken("life");
    const swap = watch(
      await getDlmmSwapInstruction(pool, {
        trader: createNoopSigner(WALLET),
        side: "buy",
        amountIn: BigInt(trade.amountIn),
        minimumOut: 1n,
        referralAccount: null,
      })
    );
    const [, paid, got] = dlmmSwapRan({
      side: "buy",
      lamports: BigInt(trade.amountIn),
      tokens: BigInt(trade.amountOut!),
      trader: WALLET,
      account: ACCOUNT,
      pool: address(life.pool),
      mint: address(life.mint),
    });
    const buy = landed([
      createAccountRan(WALLET, ACCOUNT),
      swap,
      paid,
      got,
      dlmmEventRan(eventOf(trade.event!.bytes)),
    ]);
    const placed = placedTradesOf(buy, pool.address)!;
    expect(placed).toHaveLength(1);
    expect(placed[0].at).toBe(4);
    const event = buy.instructions![placed[0].at];
    // Anchor's tag for an event sent as an instruction.
    expect([...event.data.slice(0, 8)]).toEqual(EVENT_TAG);
    expect(placed.map(({ trade }) => trade)).toEqual(
      tradesOf(buy, pool.address)!
    );
  });

  test("a pull's own sale holds no trade, and its place counts all the same", () => {
    const own = [
      benchDlmmRan("dlmm_withdraw_all", TOKEN_STATE),
      ...saleBy(TOKEN_STATE, 1n, 1n),
    ];
    // Someone else's buy right after it: a trade (the same signer's would
    // be Bench's own too, as nothing of Bench's ran between).
    const after = buyBy(STRANGER, 2n, 2n);
    expect(
      placedTradesOf(
        landed([...own, ...after]),
        POOL,
        BENCH_PROGRAM_ADDRESS
      )!.map(({ at }) => at)
    ).toEqual([own.length + 3]);
    expect(
      placedTradesOf(landed([...own, ...saleBy(TOKEN_STATE)]), POOL)
    ).toEqual([]);
  });
});
