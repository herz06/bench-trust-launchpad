/**
 * app/lib/dlmm against what the real DLMM Pro did. The program's test
 * anchor/programs/bench/tests/dlmm_vectors.rs runs Bench's program against
 * mainnet's DLMM Pro build in LiteSVM and writes down launches, trades, fee
 * claims and pulls (tests/fixtures/dlmm.vectors.json): the pool's accounts
 * as they stood just before each one (a launch's: right after it), and what
 * the program then did. Nothing in that record is worked out: amounts are
 * what token accounts gained or lost, the rest is DLMM Pro's own events.
 *
 * Here those accounts are read the way a page reads them, and the app's own
 * code must say what the real program did, to the base unit and the
 * lamport: the pool as Bench's, a trade's fill and the pool afterwards, its
 * fee and who got which part, the swap's event, the tick arrays a swap
 * names, a claim's fees, a launch's tokens and opening price, and what a
 * pull took.
 *
 * The folder's other tests hold the same code against Meteora's SDK on
 * made-up pools (sdk-parity.vectors.json), and
 * spike/scripts/23-dlmm-recorded.ts holds this record against the SDK.
 * No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import { address, createNoopSigner, getBase64Encoder } from "@solana/kit";
import fc from "fast-check";
import record from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import { presaleFee, TOTAL_SUPPLY } from "../launch-template";
import { propertyOptions } from "../property-testing";
import type { TradeQuote } from "../trade/quote";
import {
  DLMM_SWAP_EVENT_SIZE,
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmSwapEvent,
} from "./accounts";
import {
  findDlmmLimitOrderAddress,
  findDlmmNftAccountAddress,
  findDlmmPoolAddresses,
  findDlmmPositionAddress,
  findDlmmTickArrayAddress,
} from "./addresses";
import { claimableFees } from "./claimable";
import {
  BENCH_FEE_CLIFF_NUMERATOR,
  BENCH_FEE_EXPIRATION,
  BENCH_FEE_NUMBER_OF_PERIOD,
  BENCH_FEE_REDUCTION_FACTOR,
  schedulerFeeNumerator,
  splitFee,
} from "./fee";
import {
  dlmmLaunchTemplate,
  dlmmOpeningSqrtPrice,
  dlmmPresaleTokens,
} from "./launch-template";
import {
  nobodyCanSell,
  onTheFloor,
  positionLamports,
  pullLamports,
} from "./numbers";
import {
  benchPoolOf,
  inspectBenchPool,
  swapTickArraysOf,
  type BenchPoolInput,
  type DlmmBenchPool,
} from "./pool";
import {
  DLMM_LIQUIDITY_IS_ZERO,
  DLMM_NOT_CONSUMING_FULL_AMOUNT_IN,
  DLMM_PRO_PROGRAM_ADDRESS,
  EVENT_TAG,
  FEE_DENOMINATOR,
  MAX_BASIS_POINT,
  SWAP_DISCRIMINATOR,
  hasDiscriminator,
} from "./program";
import {
  feeNumerator,
  feeSharesOf,
  maxSellTokens,
  quoteBuy,
  quoteSell,
} from "./quote";
import { getDlmmSwapInstruction } from "./swap";
import { constantOf } from "./test-interface";
import {
  VECTORS,
  afterTrade,
  fromHex,
  moved,
  movedPoolArb,
  owned,
  poolNamed,
  toHex,
} from "./test-pools";
import {
  swapTickArrayIndexes,
  tickArrayIndexOf,
  tickAtSqrtPrice,
} from "./ticks";

// ------------------------------------------------------------ the record

/** Where a pool stands: its price, its current tick, its active liquidity. */
type Standing = { sqrtPrice: string; tickCurrent: number; liquidity: string };

/** The accounts a page reads of a token's pool, base64. */
type Accounts = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
  position: string;
};

/** DLMM Pro's swap event as the record writes it: its fields, and its bytes from the discriminator on. */
type RecordedSwap = {
  preTick: number;
  postTick: number;
  preSqrtPrice: string;
  postSqrtPrice: string;
  swapForY: boolean;
  amountIn: string;
  amountLeft: string;
  amountOut: string;
  mmFee: string;
  protocolFee: string;
  limitOrderFee: string;
  hostFee: string;
  partnerFee: string;
  feesOnInput: boolean;
  feesOnTokenX: boolean;
  bytes: string;
};

type Launch = Accounts & {
  presaleLamports: string;
  tokensBought: string;
  after: Standing;
};

type Trade = Accounts & {
  note: string;
  side: string;
  amountIn: string;
  /** "floor", "top" or "floor,top". */
  tickArrays: string;
  before: Standing;
  landed: boolean;
  amountOut?: string;
  event?: RecordedSwap;
  after?: Standing;
  /** DLMM Pro's error code, where it refused. */
  error?: number;
};

type Claim = Accounts & {
  note: string;
  before: Standing;
  landed: boolean;
  feesLamports: string;
};

type Pull = Accounts & {
  note: string;
  before: Standing;
  after: Standing;
  vaultTokens: string;
  vaultTokensAfter: string;
  orderLamports: string;
  orderSaleTokens: string;
  liquidityLamports: string;
  feesLamports: string;
  tokensSold: string;
  saleEvent?: RecordedSwap;
};

type Calls = Partial<Accounts> & {
  token: string;
  instruction: string;
  payer: string;
  calls: { accounts: { address: string }[]; data: string }[];
};

const TEMPLATE = record.template;
const launches = record.launches as Launch[];
const trades = record.trades as Trade[];
const claims = record.claims as Claim[];
const pulls = record.pulls as Pull[];
const calls = record.calls as Calls[];

const SOL = 1_000_000_000n;
const roundedUp = (a: bigint, b: bigint) => (a + b - 1n) / b;
const bytes = (base64: string): Uint8Array =>
  new Uint8Array(getBase64Encoder().encode(base64));

function tokenNamed(name: string) {
  const found = record.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`the record has no token "${name}"`);
  return found;
}

/** What a page reads of a recorded pool: the pool, its two tick arrays and the program's position. */
function inputOf(vector: Accounts, position = true): BenchPoolInput {
  const token = tokenNamed(vector.token);
  return {
    address: address(token.pool),
    mint: address(token.mint),
    pool: owned(bytes(vector.pool)),
    floorTickArray: owned(bytes(vector.floorTickArray)),
    topTickArray: owned(bytes(vector.topTickArray)),
    ...(position ? { position: owned(bytes(vector.position)) } : {}),
  };
}

/** A recorded pool that must be one Bench quotes. */
function poolOf(vector: Accounts): DlmmBenchPool {
  const read = inspectBenchPool(inputOf(vector));
  if (!read.pool) throw new Error(`not a Bench pool: ${read.refusal}`);
  return read.pool;
}

/** Every recorded set of accounts, with where the pool stood when they were read. */
const STATES: { at: string; vector: Accounts; standing: Standing | null }[] = [
  ...launches.map((vector, i) => ({
    at: `launches[${i}] ${vector.token}: right after the launch`,
    vector,
    standing: vector.after,
  })),
  ...trades.map((vector, i) => ({
    at: `trades[${i}] ${vector.token}: ${vector.note}`,
    vector,
    standing: vector.before,
  })),
  ...claims.map((vector, i) => ({
    at: `claims[${i}] ${vector.token}: ${vector.note}`,
    vector,
    standing: vector.before,
  })),
  ...pulls.map((vector, i) => ({
    at: `pulls[${i}] ${vector.token}: ${vector.note}`,
    vector,
    standing: vector.before,
  })),
  ...calls.flatMap((vector, i) =>
    vector.pool === undefined
      ? []
      : [
          {
            at: `calls[${i}] ${vector.token}: before ${vector.instruction}`,
            vector: vector as Accounts,
            standing: null,
          },
        ]
  ),
];

/** The fee's parts as DLMM Pro's event names them, and their sum. */
function feeOf(event: RecordedSwap) {
  const parts = {
    positions: BigInt(event.mmFee),
    meteora: BigInt(event.protocolFee),
    referral: BigInt(event.hostFee),
    partner: BigInt(event.partnerFee),
  };
  return {
    parts,
    orders: BigInt(event.limitOrderFee),
    total:
      parts.positions +
      parts.meteora +
      parts.referral +
      parts.partner +
      BigInt(event.limitOrderFee),
  };
}

/** A recorded event's bytes as the instruction data DLMM Pro reports it with: Anchor's tag in front. */
const eventData = (event: RecordedSwap): Uint8Array =>
  new Uint8Array([...EVENT_TAG, ...fromHex(event.bytes)]);

/** What the app's decoder must read from a recorded event's bytes. */
function expectedEvent(event: RecordedSwap, pool: string) {
  return {
    pool,
    preTickId: event.preTick,
    postTickId: event.postTick,
    preSqrtPrice: BigInt(event.preSqrtPrice),
    postSqrtPrice: BigInt(event.postSqrtPrice),
    swapForY: event.swapForY,
    amountIn: BigInt(event.amountIn),
    amountLeft: BigInt(event.amountLeft),
    amountOut: BigInt(event.amountOut),
    // No Bench token has a transfer fee.
    transferFeeIn: 0n,
    transferFeeOut: 0n,
    mmFee: BigInt(event.mmFee),
    protocolFee: BigInt(event.protocolFee),
    limitOrderFee: BigInt(event.limitOrderFee),
    hostFee: BigInt(event.hostFee),
    partnerFee: BigInt(event.partnerFee),
    feesOnInput: event.feesOnInput,
    feesOnTokenX: event.feesOnTokenX,
  };
}

/** Tick array indexes as the record names them: "floor", "top" or "floor,top". */
const named = (pool: DlmmBenchPool, indexes: readonly number[]) =>
  indexes
    .map((index) =>
      index === pool.floor.tickArrayIndex
        ? "floor"
        : index === pool.top.tickArrayIndex
          ? "top"
          : String(index)
    )
    .join(",");

// ---------------------------------------------------------------- tests

describe("the record", () => {
  test("it is of mainnet's DLMM Pro, under the planned template", () => {
    expect(record.dlmmProgram.address).toBe(DLMM_PRO_PROGRAM_ADDRESS as string);
    // 100 SOL at tick spacing 32 (docs/dlmm-pro.md, section 2, item 1).
    const template = dlmmLaunchTemplate(100n * SOL, TEMPLATE.tickSpacing);
    expect({
      tickSpacing: template.tickSpacing,
      floorTick: template.floorTick,
      topTick: template.topTick,
      floorSqrtPrice: template.floorSqrtPrice.toString(),
      topSqrtPrice: template.topSqrtPrice.toString(),
      feeSqrtPriceStepBps: template.feeSqrtPriceStepBps,
    }).toEqual({
      tickSpacing: 32,
      floorTick: TEMPLATE.floorTick,
      topTick: TEMPLATE.topTick,
      floorSqrtPrice: TEMPLATE.floorSqrtPrice,
      topSqrtPrice: TEMPLATE.topSqrtPrice,
      feeSqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
    });
  });

  test("it holds launches of every size, trades of every kind, claims and pulls", () => {
    expect(launches.length).toBeGreaterThanOrEqual(9);
    expect(claims.length).toBeGreaterThanOrEqual(5);
    expect(pulls.length).toBeGreaterThanOrEqual(11);
    const count = (is: (trade: Trade) => boolean) => trades.filter(is).length;
    expect(count((t) => t.landed && t.side === "buy")).toBeGreaterThan(10);
    expect(count((t) => t.landed && t.side === "sell")).toBeGreaterThan(5);
    // Refused for more than the pool takes, and for a pool that holds nothing.
    expect(
      count((t) => t.error === DLMM_NOT_CONSUMING_FULL_AMOUNT_IN)
    ).toBeGreaterThanOrEqual(3);
    expect(
      count((t) => t.error === DLMM_LIQUIDITY_IS_ZERO)
    ).toBeGreaterThanOrEqual(1);
    expect(count((t) => !t.landed)).toBe(
      count(
        (t) =>
          t.error === DLMM_NOT_CONSUMING_FULL_AMOUNT_IN ||
          t.error === DLMM_LIQUIDITY_IS_ZERO
      )
    );
    // With one tick array named and with two, and from below the floor's tick.
    expect(new Set(trades.map((t) => t.tickArrays))).toEqual(
      new Set(["floor", "top", "floor,top"])
    );
    expect(
      count((t) => t.before.tickCurrent < TEMPLATE.floorTick)
    ).toBeGreaterThanOrEqual(2);
    // At the fee's first step, steps in between and its last.
    const fees = new Set(
      trades.flatMap((trade) => {
        const pool = benchPoolOf(inputOf(trade));
        return pool ? [feeNumerator(pool)] : [];
      })
    );
    expect(fees.has(15_000_000n)).toBe(true);
    expect(fees.has(3_600_000n)).toBe(true);
    expect(fees.size).toBeGreaterThanOrEqual(4);
    // Pulls that sold the template's amount, less, and nothing.
    const sold = new Set(pulls.map((pull) => pull.tokensSold));
    expect(sold.has(TEMPLATE.orderSaleTokens)).toBe(true);
    expect(sold.has("0")).toBe(true);
    expect(sold.size).toBeGreaterThanOrEqual(4);
  });
});

describe("the addresses of every recorded token", () => {
  for (const token of record.tokens)
    test(`${token.name}: the pool, its accounts, the position and the pull's order`, async () => {
      const mint = address(token.mint);
      const tokenState = address(token.tokenState);
      // The pool of the token and wrapped SOL through Bench's config: from
      // the mint and the config the run created its pools through.
      const found = await findDlmmPoolAddresses({
        mint,
        config: address(record.dlmmConfig),
      });
      const pool = found.pool;
      const tickArray = (tick: number) =>
        findDlmmTickArrayAddress(
          pool,
          tickArrayIndexOf(tick, TEMPLATE.tickSpacing)
        );
      const positionNftMint = address(token.positionNftMint);
      const orderNftMint = address(token.orderNftMint);
      expect({
        pool: found.pool,
        reserveX: found.reserveX,
        reserveY: found.reserveY,
        oracle: found.oracle,
        bitmapExtension: found.bitmapExtension,
        floorTickArray: await tickArray(TEMPLATE.floorTick),
        topTickArray: await tickArray(TEMPLATE.topTick),
        position: await findDlmmPositionAddress(positionNftMint),
        positionNftAccount: await findDlmmNftAccountAddress({
          nftMint: positionNftMint,
          owner: tokenState,
        }),
        limitOrder: await findDlmmLimitOrderAddress(orderNftMint),
        orderNftAccount: await findDlmmNftAccountAddress({
          nftMint: orderNftMint,
          owner: tokenState,
        }),
      } as Record<string, string>).toEqual({
        pool: token.pool,
        reserveX: token.reserveX,
        reserveY: token.reserveY,
        oracle: token.oracle,
        bitmapExtension: token.bitmapExtension,
        floorTickArray: token.floorTickArray,
        topTickArray: token.topTickArray,
        position: token.position,
        positionNftAccount: token.positionNftAccount,
        limitOrder: token.limitOrder,
        orderNftAccount: token.orderNftAccount,
      });
    });
});

describe("every recorded state of a pool, read as a Bench pool", () => {
  /** The states `benchPoolOf` refuses, each with `inspectBenchPool`'s reason. */
  const refused = STATES.flatMap(({ at, vector }) => {
    const read = inspectBenchPool(inputOf(vector));
    return read.pool ? [] : [{ at, vector, refusal: read.refusal }];
  });

  test("a pool that holds something is read: mint, range, fee schedule and where it stands", () => {
    let read = 0;
    for (const { at, vector, standing } of STATES) {
      if (decodeDlmmPool(bytes(vector.pool)).tickArrayBitmap === 0n) continue;
      const token = tokenNamed(vector.token);
      const pool = benchPoolOf(inputOf(vector));
      // The same with the position left out, as a page that only trades reads it.
      expect({ at, pool: benchPoolOf(inputOf(vector, false)) }).toEqual({
        at,
        pool,
      });
      if (!pool) throw new Error(`${at}: not read as a Bench pool`);
      read++;
      expect({
        at,
        address: pool.address as string,
        mint: pool.mint as string,
        reserveX: pool.reserveX as string,
        reserveY: pool.reserveY as string,
        tickSpacing: pool.tickSpacing,
        floorTick: pool.floor.tick,
        floorSqrtPrice: pool.floor.sqrtPrice.toString(),
        topTick: pool.top.tick,
        topSqrtPrice: pool.top.sqrtPrice.toString(),
        fee: pool.fee,
        // A stranger paid for one token's bitmap extension.
        bitmapExtensionInitialized: pool.bitmapExtensionInitialized,
        // Every pool was created through Bench's config: its partner is the
        // config's pool creator authority, the program's PDA, with no share.
        hasPartner: pool.hasPartner,
        partnerFeeBps: pool.partnerFeeBps,
        launchPool: pool.launchPool,
      }).toEqual({
        at,
        address: token.pool,
        mint: token.mint,
        reserveX: token.reserveX,
        reserveY: token.reserveY,
        tickSpacing: TEMPLATE.tickSpacing,
        floorTick: TEMPLATE.floorTick,
        floorSqrtPrice: TEMPLATE.floorSqrtPrice,
        topTick: TEMPLATE.topTick,
        topSqrtPrice: TEMPLATE.topSqrtPrice,
        fee: {
          cliffFeeNumerator: BENCH_FEE_CLIFF_NUMERATOR,
          reductionFactor: BENCH_FEE_REDUCTION_FACTOR,
          sqrtPriceStepBps: TEMPLATE.feeSqrtPriceStepBps,
          schedulerExpirationDuration: BENCH_FEE_EXPIRATION,
          numberOfPeriod: BENCH_FEE_NUMBER_OF_PERIOD,
        },
        bitmapExtensionInitialized: token.name === "calls-with-extension",
        hasPartner: true,
        partnerFeeBps: 0,
        launchPool: false,
      });
      // The range's liquidity is the program's position, whole.
      const [slot] = decodeDlmmPositionArray(bytes(vector.position)).slots;
      expect(`${at}: ${pool.liquidity}`).toBe(
        `${at}: ${slot.unlockedLiquidity}`
      );
      if (!standing) continue;
      expect({
        at,
        sqrtPrice: pool.sqrtPrice.toString(),
        tickCurrent: pool.tickCurrent,
        liquidity: pool.activeLiquidity.toString(),
      }).toEqual({ at, ...standing });
    }
    expect(read).toBe(STATES.length - refused.length);
    expect(read).toBeGreaterThanOrEqual(57);
  });

  test("a pool whose floor tick was crossed is read: nothing active, the range's liquidity from the floor's tick", () => {
    const crossed = STATES.filter(
      ({ standing }) =>
        standing !== null && standing.tickCurrent < TEMPLATE.floorTick
    );
    expect(crossed.length).toBeGreaterThanOrEqual(4);
    for (const { at, vector } of crossed) {
      const pool = poolOf(vector);
      expect({
        at,
        tickCurrent: pool.tickCurrent,
        sqrtPrice: pool.sqrtPrice,
        activeLiquidity: pool.activeLiquidity,
        holds: pool.liquidity > 0n,
        onTheFloor: onTheFloor(pool),
        nobodyCanSell: nobodyCanSell(pool),
      }).toEqual({
        at,
        tickCurrent: TEMPLATE.floorTick - 1,
        sqrtPrice: BigInt(TEMPLATE.floorSqrtPrice),
        activeLiquidity: 0n,
        holds: true,
        onTheFloor: true,
        nobodyCanSell: true,
      });
    }
  });

  test("a position that isn't the range's own is refused: another moment's, another token's, none", () => {
    // The same pool before a pull and after it: the pull put back less
    // liquidity than it took out.
    const [before, after] = pulls.filter((pull) => pull.token === "life");
    expect(
      decodeDlmmPositionArray(bytes(after.position)).slots[0]
        .unlockedLiquidity <
        decodeDlmmPositionArray(bytes(before.position)).slots[0]
          .unlockedLiquidity
    ).toBe(true);
    const other = pulls.find((pull) => pull.token === "thin");
    if (!other) throw new Error("the record has no second token's pull");
    for (const position of [
      owned(bytes(after.position)),
      owned(bytes(other.position)),
      null,
    ])
      expect(inspectBenchPool({ ...inputOf(before), position })).toEqual({
        pool: null,
        refusal: "other-position",
      });
    // And its own is taken.
    expect(inspectBenchPool(inputOf(before)).pool).not.toBeNull();
  });

  test("between a launch's two steps the pool holds the launch's guard, and reads as a Bench pool: who asks knows from the launch record whether the token is live", () => {
    // The first step leaves the guard in the position (the program's
    // LAUNCH_GUARD_TOKENS: 1,000 tokens), so the pool is a Bench pool in
    // every field this folder reads, with the guard's liquidity alone. It
    // isn't a live token's: the trade page and the market take a token's
    // pool from its launch record, which the second step writes
    // (trade/chain.ts: loadTradeState, server/market-chain.ts).
    const between = STATES.filter(({ at }) =>
      at.endsWith("before dlmm_launch")
    );
    expect(between.map(({ at }) => at)).toEqual([
      "calls[1] calls: before dlmm_launch",
      "calls[6] calls-with-extension: before dlmm_launch",
    ]);
    const template = VECTORS.templates.find(
      (candidate) =>
        candidate.floorTick === TEMPLATE.floorTick &&
        candidate.tickSpacing === TEMPLATE.tickSpacing
    );
    if (!template) throw new Error("the vectors have no such template");
    for (const { at, vector } of between) {
      const pool = poolOf(vector);
      expect({
        at,
        liquidity: pool.liquidity,
        activeLiquidity: pool.activeLiquidity,
        sqrtPrice: pool.sqrtPrice,
        tickCurrent: pool.tickCurrent,
        position: decodeDlmmPositionArray(bytes(vector.position)).slots[0]
          .unlockedLiquidity,
      }).toEqual({
        at,
        liquidity: BigInt(template.guardLiquidity),
        activeLiquidity: BigInt(template.guardLiquidity),
        sqrtPrice: BigInt(TEMPLATE.floorSqrtPrice),
        tickCurrent: TEMPLATE.floorTick,
        position: BigInt(template.guardLiquidity),
      });
    }
    // And a pool a stranger bought from since the first step: the guard's
    // liquidity still, the price above the floor.
    const bought = STATES.find(({ at }) =>
      at.endsWith("before dlmm_launch, after a buy from the guard")
    );
    if (!bought) throw new Error("the record has no launch after a buy");
    const pool = poolOf(bought.vector);
    expect(pool.liquidity).toBe(BigInt(template.guardLiquidity));
    expect(pool.sqrtPrice > BigInt(TEMPLATE.floorSqrtPrice)).toBe(true);
  });

  test("what it refuses: a pool that holds nothing, after a pull that put nothing back", () => {
    // A pool without liquidity has no range to read: its bitmap names no
    // tick array, its two ticks hold nothing and its position is empty.
    // That is so once a pull found too few tokens in the vault to make any
    // liquidity (holders own all but a few base units). `benchPoolOf` hands
    // out no pool for it, so there is no quote, no claimable figure and no
    // "trusted with" from this folder for such a token. (Until the launch's
    // guard, 2026-12-11, a pool between a launch's two steps was empty too.)
    expect(refused.map(({ at, refusal }) => `${at}: ${refusal}`)).toEqual([
      "trades[28] thin: into a pool that holds nothing: other-liquidity",
      "pulls[10] thin: an empty pool: other-liquidity",
    ]);
    for (const { at, vector } of refused) {
      const pool = decodeDlmmPool(bytes(vector.pool));
      const [slot] = decodeDlmmPositionArray(bytes(vector.position)).slots;
      expect({
        at,
        tickArrayBitmap: pool.tickArrayBitmap,
        liquidity: pool.liquidity,
        sqrtPrice: pool.sqrtPrice.toString(),
        position: slot.unlockedLiquidity,
        // And the same without the position.
        withoutThePosition: inspectBenchPool(inputOf(vector, false)),
      }).toEqual({
        at,
        tickArrayBitmap: 0n,
        liquidity: 0n,
        sqrtPrice: TEMPLATE.floorSqrtPrice,
        position: 0n,
        withoutThePosition: { pool: null, refusal: "other-liquidity" },
      });
    }
  });
});

describe("trades as the real program filled them", () => {
  const TRADER = address("GUC7b3Lo2dzXpDx2wA9hccJ5xZZMgsadDkPdMih8TsNC");
  const quoteOf = (pool: DlmmBenchPool, trade: Trade) =>
    trade.side === "buy"
      ? quoteBuy(pool, BigInt(trade.amountIn))
      : quoteSell(pool, BigInt(trade.amountIn));

  /**
   * The trades DLMM Pro took and paid nothing for: a buy whose one lamport
   * was all fee, and a sale of one base unit, worth less than a lamport.
   */
  const forNothing = trades.flatMap((trade, i) =>
    trade.landed && trade.amountOut === "0" ? [{ i, trade }] : []
  );

  for (const [i, trade] of trades.entries())
    test(`trades[${i}] ${trade.token}, a ${trade.side} of ${trade.amountIn}: ${trade.note}`, async () => {
      const token = tokenNamed(trade.token);
      const side = trade.side as "buy" | "sell";
      const amountIn = BigInt(trade.amountIn);
      const pool = benchPoolOf(inputOf(trade));
      if (!pool) {
        // The pool that holds nothing: no pool to quote on, and DLMM Pro
        // refused the buy for the same reason.
        expect(trade.landed).toBe(false);
        expect(trade.error).toBe(DLMM_LIQUIDITY_IS_ZERO);
        return;
      }
      const quote = quoteOf(pool, trade);

      // The tick arrays the swap names, and the swap instruction's own.
      expect(named(pool, swapTickArraysOf(pool, side))).toBe(trade.tickArrays);
      const instruction = await getDlmmSwapInstruction(pool, {
        trader: createNoopSigner(TRADER),
        side,
        amountIn,
        minimumOut: 0n,
        referralAccount: null,
      });
      expect(
        (instruction.accounts ?? [])
          .slice(17)
          .map(({ address: account }) =>
            account === token.floorTickArray
              ? "floor"
              : account === token.topTickArray
                ? "top"
                : account
          )
          .join(",")
      ).toBe(trade.tickArrays);

      if (!trade.landed) {
        // More than the pool takes whole: refused, and no quote.
        expect(trade.error).toBe(DLMM_NOT_CONSUMING_FULL_AMOUNT_IN);
        expect(quote).toBeNull();
        return;
      }
      const { event, after } = trade;
      if (!event || !after || trade.amountOut === undefined)
        throw new Error("a landed trade without its event");
      const amountOut = BigInt(trade.amountOut);

      // The event's bytes, read by the app's decoder.
      const data = eventData(event);
      expect(data.length).toBe(DLMM_SWAP_EVENT_SIZE);
      expect(decodeDlmmSwapEvent(data) as object).toEqual(
        expectedEvent(event, token.pool)
      );
      // It is of this trade, on the pool as it was read.
      expect({
        swapForY: event.swapForY,
        amountIn: event.amountIn,
        amountLeft: event.amountLeft,
        amountOut: event.amountOut,
        preSqrtPrice: event.preSqrtPrice,
        preTick: event.preTick,
        postSqrtPrice: event.postSqrtPrice,
        postTick: event.postTick,
      }).toEqual({
        swapForY: side === "sell",
        amountIn: trade.amountIn,
        amountLeft: "0",
        amountOut: trade.amountOut,
        preSqrtPrice: pool.sqrtPrice.toString(),
        preTick: pool.tickCurrent,
        postSqrtPrice: after.sqrtPrice,
        postTick: after.tickCurrent,
      });

      // The fee by fee.ts: the schedule's at the price before the trade,
      // rounded up; from the SOL going in for a buy, from the SOL coming
      // out for a sale; never in the token.
      const fee = feeOf(event);
      const numerator = schedulerFeeNumerator(
        pool.fee,
        pool.floor.sqrtPrice,
        pool.sqrtPrice
      );
      expect(feeNumerator(pool)).toBe(numerator);
      expect([event.feesOnInput, event.feesOnTokenX]).toEqual([
        side === "buy",
        false,
      ]);
      const charged = side === "buy" ? amountIn : amountOut + fee.total;
      expect(roundedUp(charged * numerator, FEE_DENOMINATOR)).toBe(fee.total);
      // And who gets which part. A pool without orders pays none to one.
      expect(fee.orders).toBe(0n);
      expect(
        splitFee({
          fee: fee.total,
          moved: charged - fee.total > 0n,
          referral: false,
          partnerFeeBps: pool.partnerFeeBps,
          hasPartner: pool.hasPartner,
          launchPool: pool.launchPool,
        })
      ).toEqual(fee.parts);

      if (amountOut === 0n) {
        // Landed for nothing: see the test below.
        expect(forNothing.map((entry) => entry.i)).toContain(i);
        return;
      }
      // The quote: what the trader received, the fee, the price afterwards.
      const expected: TradeQuote = {
        side,
        amountIn,
        amountOut,
        feeLamports: fee.total,
        feeNumerator: numerator,
        nextSqrtPrice: BigInt(after.sqrtPrice),
      };
      expect(quote).toEqual(expected);
      if (!quote) return;
      expect(feeSharesOf(pool, quote, false)).toEqual(fee.parts);
      // The pool afterwards. The quote carries the price; the current tick
      // and what is active follow from it the way the program moves them
      // (test-pools.ts: afterTrade, on ticks.ts's tickAtSqrtPrice).
      const next = afterTrade(pool, quote);
      expect({
        sqrtPrice: next.sqrtPrice.toString(),
        tickCurrent: next.tickCurrent,
        liquidity: next.activeLiquidity.toString(),
      }).toEqual(after);
    });

  test("by hand: of every recorded fee Meteora got a tenth, rounded down, and the position the rest", () => {
    // The split of a pool through a config (the interface file's
    // MM_PROTOCOL_FEE_BPS), said from the record's events alone: no trade
    // named a referral account, and the partner's share is 0.
    expect(BigInt(constantOf("MM_PROTOCOL_FEE_BPS")) * 10n).toBe(
      MAX_BASIS_POINT
    );
    let moved = 0;
    for (const [i, trade] of trades.entries()) {
      if (!trade.event) continue;
      const fee = feeOf(trade.event);
      // What the fee was charged on: the SOL going in, or the SOL coming out.
      const charged =
        trade.side === "buy"
          ? BigInt(trade.amountIn)
          : BigInt(trade.amountOut ?? 0) + fee.total;
      // A trade whose fee was all it paid moved nothing, and Meteora gets
      // that fee whole.
      const meteora = charged > fee.total ? fee.total / 10n : fee.total;
      expect({ i, ...fee.parts }).toEqual({
        i,
        positions: fee.total - meteora,
        meteora,
        referral: 0n,
        partner: 0n,
      });
      if (charged > fee.total && fee.total >= 10n) moved++;
    }
    expect(moved).toBeGreaterThan(15);
  });

  test("two trades landed for nothing: DLMM Pro takes such a trade, the app offers no quote for it", () => {
    // What the record says: both landed, and the trader received nothing.
    // What the app says: no quote (quote.ts: "a trade that brings nothing
    // isn't one a page offers"). So for these two the quote isn't what the
    // program did. Their fees are held to fee.ts above like every other
    // trade's.
    expect(
      forNothing.map(
        ({ i, trade }) =>
          `trades[${i}]: a ${trade.side} of ${trade.amountIn}, ${trade.note}`
      )
    ).toEqual([
      "trades[0]: a buy of 1, one lamport, right after the launch",
      "trades[4]: a sell of 1, one base unit",
    ]);
    for (const { trade } of forNothing) {
      const pool = poolOf(trade);
      expect(trade.event?.amountOut).toBe("0");
      expect(quoteOf(pool, trade)).toBeNull();
    }
    // The lamport of the buy was all fee, and all of it Meteora's: the
    // price didn't move.
    const [buy, sale] = forNothing.map(({ trade }) => trade);
    expect(buy.event && feeOf(buy.event)).toEqual({
      parts: { positions: 0n, meteora: 1n, referral: 0n, partner: 0n },
      orders: 0n,
      total: 1n,
    });
    expect(buy.after).toEqual(buy.before);
    // The base unit of the sale went into the pool for no lamport and no
    // fee, and moved the price down a little.
    expect(sale.event && feeOf(sale.event).total).toBe(0n);
    expect(sale.after?.tickCurrent).toBe(sale.before.tickCurrent);
    expect(
      BigInt(sale.before.sqrtPrice) - BigInt(sale.after?.sqrtPrice ?? 0)
    ).toBe(61_827n);
  });

  test("the largest sale: found on the real program by trying, and what the app says it is", () => {
    // The record's holder sold exactly back onto the floor: one base unit
    // more was refused whole (dlmm_vectors.rs: largest_sale).
    const onto = trades.findIndex((trade) =>
      trade.note.startsWith("exactly back onto the floor")
    );
    const [over, exact, crossed] = trades.slice(onto - 1, onto + 2);
    const pool = poolOf(exact);
    expect(maxSellTokens(pool)).toBe(BigInt(exact.amountIn));
    expect(BigInt(over.amountIn)).toBe(maxSellTokens(pool) + 1n);
    expect([over.landed, exact.landed, crossed.landed]).toEqual([
      false,
      true,
      false,
    ]);
    // It takes everything the position holds, and crosses the floor's tick.
    const sale = quoteSell(pool, BigInt(exact.amountIn));
    expect(sale && sale.amountOut + sale.feeLamports).toBe(
      positionLamports(pool)
    );
    expect(exact.after).toEqual({
      sqrtPrice: TEMPLATE.floorSqrtPrice,
      tickCurrent: TEMPLATE.floorTick - 1,
      liquidity: "0",
    });
    // From there, and on the floor right after a pull, nobody can sell.
    for (const trade of trades.filter(
      (entry) => !entry.landed && entry.side === "sell" && entry !== over
    )) {
      const stuck = poolOf(trade);
      expect(maxSellTokens(stuck)).toBe(0n);
      expect(nobodyCanSell(stuck)).toBe(true);
      expect(onTheFloor(stuck)).toBe(true);
    }
  });

  test("a swap into the pool that holds nothing: the app names no tick array, the record's test sent two", () => {
    // The record's `tickArrays` come from the Rust tests' own rule, which
    // names the floor's and the top's whatever the pool holds. The SDK's
    // rule, which ticks.ts ports, walks the pool's bitmap, and that is
    // empty here.
    const [empty] = trades.filter(
      (trade) => trade.error === DLMM_LIQUIDITY_IS_ZERO
    );
    expect(empty.tickArrays).toBe("floor,top");
    const pool = decodeDlmmPool(bytes(empty.pool));
    expect(swapTickArrayIndexes(pool, "buy")).toEqual([]);
    expect(swapTickArrayIndexes(pool, "sell")).toEqual([]);
  });
});

describe("fee claims as the real program paid them", () => {
  for (const [i, claim] of claims.entries())
    test(`claims[${i}] ${claim.token}: ${claim.note}`, () => {
      const pool = poolOf(claim);
      const position = decodeDlmmPositionArray(bytes(claim.position));
      // In SOL only, and exactly what the pool's SOL account paid out: 0
      // where the claim was refused for having nothing to pay.
      expect(claimableFees(pool, position)).toEqual({
        tokens: 0n,
        lamports: BigInt(claim.feesLamports),
      });
      if (!claim.landed) expect(claim.feesLamports).toBe("0");
    });

  test("the record holds claims after trades, with nothing to claim and with the floor's tick crossed", () => {
    expect(claims.some((claim) => !claim.landed)).toBe(true);
    expect(
      claims.some(
        (claim) => claim.landed && claim.before.tickCurrent < TEMPLATE.floorTick
      )
    ).toBe(true);
    expect(
      claims.filter((claim) => BigInt(claim.feesLamports) > 0n).length
    ).toBeGreaterThanOrEqual(4);
  });
});

describe("launches as the real program made them", () => {
  // The record's launches were made at a starting market cap of 100 SOL
  // (dlmm_vectors.rs: open_launches_at_100_sol).
  const template = dlmmLaunchTemplate(100n * SOL, TEMPLATE.tickSpacing);

  for (const [i, launch] of launches.entries())
    test(`launches[${i}]: a trusted sale of ${launch.presaleLamports} lamports`, () => {
      const presale = BigInt(launch.presaleLamports);
      const opening = dlmmOpeningSqrtPrice(template, presale);
      // The tokens the sale's buy bought, and where the pool stood after.
      expect(dlmmPresaleTokens(template, presale)).toBe(
        BigInt(launch.tokensBought)
      );
      expect({
        sqrtPrice: opening.toString(),
        tickCurrent: tickAtSqrtPrice(opening),
        liquidity: template.launchLiquidity.toString(),
      }).toEqual(launch.after);
      // And the pool a page reads right after is that pool.
      const pool = poolOf(launch);
      expect({
        sqrtPrice: pool.sqrtPrice,
        liquidity: pool.liquidity,
        activeLiquidity: pool.activeLiquidity,
      }).toEqual({
        sqrtPrice: opening,
        liquidity: template.launchLiquidity,
        activeLiquidity: template.launchLiquidity,
      });
      // The trusted sale's SOL is in the position, less the fee and what
      // rounding keeps.
      const net = presale - roundedUp(presale * 15_000_000n, FEE_DENOMINATOR);
      const held = positionLamports(pool);
      expect(held <= net && net - held <= 1n).toBe(true);
    });

  test("a launch's own buy: the pool opened at the price quoted for the trusted sale", () => {
    // The launch bought with the whole trusted sale from the floor, where
    // its first step left the price: the app's quote of that buy is where
    // the pool opened, the fee it paid and the tokens it bought.
    for (const launch of launches) {
      const presale = BigInt(launch.presaleLamports);
      const opened = poolOf(launch);
      const before = moved(opened, { sqrtPrice: opened.floor.sqrtPrice });
      const quote = quoteBuy(before, presale)!;
      expect(quote.nextSqrtPrice).toBe(opened.sqrtPrice);
      expect(quote.nextSqrtPrice).toBe(BigInt(launch.after.sqrtPrice));
      expect(quote.feeLamports).toBe(presaleFee(presale));
      expect(quote.amountOut).toBe(BigInt(launch.tokensBought));
    }
  });

  test("the record's sales run from the smallest deposit to 10,000 SOL", () => {
    const sizes = launches.map((launch) => BigInt(launch.presaleLamports));
    expect(sizes[0]).toBe(1_000_000n);
    expect(sizes[sizes.length - 1]).toBe(10_000n * SOL);
    // Each bought more than the one before, and none the whole supply.
    const bought = launches.map((launch) => BigInt(launch.tokensBought));
    expect(bought.every((tokens, i) => i === 0 || tokens > bought[i - 1])).toBe(
      true
    );
    expect(bought[bought.length - 1] < TOTAL_SUPPLY).toBe(true);
  });
});

describe("pulls as the real program made them", () => {
  const settingsOf = (pull: Pull) => ({
    vaultTokens: BigInt(pull.vaultTokens),
    orderLamports: BigInt(pull.orderLamports),
    orderSaleTokens: BigInt(pull.orderSaleTokens),
  });

  for (const [i, pull] of pulls.entries())
    test(`pulls[${i}] ${pull.token}: ${pull.note}`, () => {
      const token = tokenNamed(pull.token);
      const took = BigInt(pull.liquidityLamports);
      const pool = benchPoolOf(inputOf(pull));
      if (!pool) {
        // The pool that holds nothing: no Bench pool to work from. The
        // pull took nothing.
        expect(decodeDlmmPool(bytes(pull.pool)).tickArrayBitmap).toBe(0n);
        expect([took, pull.tokensSold]).toEqual([0n, "0"]);
        return;
      }
      // What the pull took out of the pool apart from the fees.
      expect(pullLamports(pool, settingsOf(pull))).toBe(took);
      // And the fees it claimed on the way.
      expect(
        claimableFees(pool, decodeDlmmPositionArray(bytes(pull.position)))
      ).toEqual({ tokens: 0n, lamports: BigInt(pull.feesLamports) });

      const held = positionLamports(pool);
      const sale = pull.saleEvent;
      if (took === 0n) {
        // On the floor, or less than twice the order: nothing sold, and
        // the pool left as it was.
        expect(onTheFloor(pool) || held < 2n * BigInt(pull.orderLamports)).toBe(
          true
        );
        expect([pull.tokensSold, sale]).toEqual(["0", undefined]);
        expect(pull.after).toEqual(pull.before);
        return;
      }
      if (!sale) throw new Error("a pull that took the position sold");
      // Everything in the position, less Meteora's part of the fee on what
      // the pull's own order filled for: half of it, rounded down
      // (the interface file's LIMIT_ORDER_PROTOCOL_FEE_BPS).
      const fee = feeOf(sale);
      expect(held - took).toBe(fee.parts.meteora);
      expect(fee.total).toBe(fee.parts.meteora + fee.orders);
      expect(fee.parts.meteora).toBe(
        (fee.total * BigInt(constantOf("LIMIT_ORDER_PROTOCOL_FEE_BPS"))) /
          MAX_BASIS_POINT
      );
      // The fee is the pool's at the price before the pull, on the SOL the
      // order paid, rounded up.
      expect(
        roundedUp(
          (BigInt(sale.amountOut) + fee.total) * feeNumerator(pool),
          FEE_DENOMINATOR
        )
      ).toBe(fee.total);
      // The sale's event, read by the app's decoder: from the price before
      // the pull to exactly the floor, in SOL, into the order alone.
      expect(decodeDlmmSwapEvent(eventData(sale)) as object).toEqual(
        expectedEvent(sale, token.pool)
      );
      expect({
        swapForY: sale.swapForY,
        amountIn: sale.amountIn,
        amountLeft: sale.amountLeft,
        preSqrtPrice: sale.preSqrtPrice,
        postSqrtPrice: sale.postSqrtPrice,
        postTick: sale.postTick,
        feesOnInput: sale.feesOnInput,
        feesOnTokenX: sale.feesOnTokenX,
        positions: fee.parts.positions,
      }).toEqual({
        swapForY: true,
        amountIn: pull.tokensSold,
        amountLeft: "0",
        preSqrtPrice: pull.before.sqrtPrice,
        postSqrtPrice: TEMPLATE.floorSqrtPrice,
        postTick: TEMPLATE.floorTick,
        feesOnInput: false,
        feesOnTokenX: false,
        positions: 0n,
      });
      // It left the pool exactly on the floor.
      expect([pull.after.sqrtPrice, pull.after.tickCurrent]).toEqual([
        TEMPLATE.floorSqrtPrice,
        TEMPLATE.floorTick,
      ]);
    });

  test("the record holds every way a pull goes but one: the pool that holds nothing has no Bench pool", () => {
    const outcome = (pull: Pull) => {
      const pool = benchPoolOf(inputOf(pull));
      if (!pool) return "no pool";
      if (onTheFloor(pool)) return "on the floor";
      if (pull.liquidityLamports === "0") return "the dust stays";
      return pull.tokensSold === pull.orderSaleTokens
        ? "sold the template's amount"
        : "sold half the vault";
    };
    const outcomes = pulls.map(outcome);
    expect(new Set(outcomes)).toEqual(
      new Set([
        "no pool",
        "on the floor",
        "the dust stays",
        "sold the template's amount",
        "sold half the vault",
      ])
    );
    expect(outcomes.filter((entry) => entry === "no pool")).toHaveLength(1);
    // At the fee's first step and at its last, where the sale costs less.
    const costs = new Set(
      pulls.flatMap((pull) =>
        pull.saleEvent ? [pull.saleEvent.protocolFee] : []
      )
    );
    expect(costs).toEqual(new Set(["3750", "900", "0"]));
  });

  test("by hand: the pull of a pool that holds thousands of SOL", () => {
    const [pull] = pulls;
    const pool = poolOf(pull);
    // The position holds 53,131.056292 SOL at the price before the pull.
    expect(positionLamports(pool)).toBe(53_131_056_292n);
    // The removal's tokens make the vault far more than twice the
    // template's sale, so the pull sells that: 104,981,639 base units into
    // its order of 0.001 SOL at the floor, for 499,999 lamports.
    const floor = pool.floor.sqrtPrice;
    expect((floor * floor * 104_981_639n) >> 128n).toBe(499_999n);
    // At 1.5% that is a fee of 7,500 lamports, rounded up from 7,499.985,
    // and half of it is Meteora's.
    expect(feeNumerator(pool)).toBe(15_000_000n);
    expect(roundedUp(499_999n * 15_000_000n, FEE_DENOMINATOR)).toBe(7_500n);
    expect(pullLamports(pool, settingsOf(pull))).toBe(53_131_056_292n - 3_750n);
    expect(pull.liquidityLamports).toBe("53131052542");
  });
});

describe("pullLamports where no recorded pull went", () => {
  /** The sale the program takes from an order's size: half of what the order takes at the floor. */
  const saleOf = (pool: DlmmBenchPool, orderLamports: bigint) =>
    (orderLamports << 128n) /
    (pool.floor.sqrtPrice * pool.floor.sqrtPrice) /
    2n;
  const TEMPLATE_PULL = {
    orderLamports: BigInt(TEMPLATE.orderLamports),
    orderSaleTokens: BigInt(TEMPLATE.orderSaleTokens),
  };

  test("the template's sale is half of what its order takes at the floor", () => {
    expect(saleOf(poolOf(pulls[0]), TEMPLATE_PULL.orderLamports)).toBe(
      TEMPLATE_PULL.orderSaleTokens
    );
  });

  test("twice the order is taken, a lamport less stays", () => {
    // The recorded pool whose dust stayed: 984,999 lamports in the position.
    const dust = pulls.find(
      (pull) => pull.liquidityLamports === "0" && pull.feesLamports !== "0"
    );
    if (!dust) throw new Error("the record has no pull that left dust");
    const pool = poolOf(dust);
    expect(positionLamports(pool)).toBe(984_999n);
    const pull = (orderLamports: bigint) =>
      pullLamports(pool, {
        vaultTokens: BigInt(dust.vaultTokens),
        orderLamports,
        orderSaleTokens: saleOf(pool, orderLamports),
      });
    // An order of 492,500 lamports wants 985,000 in the position.
    expect(pull(492_500n)).toBe(0n);
    // One of 492,499 wants 984,998: taken, less half the fee on the
    // 246,249 lamports the order pays for its sale (1.5%, 3,694 lamports).
    expect(pull(492_499n)).toBe(984_999n - 1_847n);

    // Exactly twice, as the program counts it (`held >= 2 * order`): the
    // pool that held 53,131.056292 SOL, with an order of half of that.
    // Taken, less half the fee on the 13,282,764,072 lamports such an order
    // pays for its sale (1.5%, 199,241,462 lamports). One lamport more in
    // the order, and the position stays.
    const large = poolOf(pulls[0]);
    expect(positionLamports(large)).toBe(2n * 26_565_528_146n);
    const exactly = (orderLamports: bigint) =>
      pullLamports(large, {
        vaultTokens: BigInt(pulls[0].vaultTokens),
        orderLamports,
        orderSaleTokens: saleOf(large, orderLamports),
      });
    expect(exactly(26_565_528_146n)).toBe(53_131_056_292n - 99_620_731n);
    expect(exactly(26_565_528_147n)).toBe(0n);
  });

  test("a pool DLMM Pro opened gives nothing: the program refuses its pull", () => {
    // The made-up pool bought empty, as if a buy had reached the access
    // rule's target there.
    const pool = poolNamed("one-token-bought-empty");
    expect(pool.opened).toBe(false);
    expect(
      pullLamports(
        { ...pool, opened: true },
        { vaultTokens: 0n, ...TEMPLATE_PULL }
      )
    ).toBe(0n);
    expect(
      pullLamports(
        { ...poolOf(pulls[0]), opened: true },
        { vaultTokens: BigInt(pulls[0].vaultTokens), ...TEMPLATE_PULL }
      )
    ).toBe(0n);
  });

  test("with no token to sell there is no sale: everything in the position", () => {
    // Bought empty: the position is all SOL, and the vault holds nothing.
    const pool = poolNamed("one-token-bought-empty");
    expect(pool.tickCurrent >= pool.top.tick).toBe(true);
    const held = positionLamports(pool);
    expect(held).toBe(296_102_476_703_285n);
    expect(pullLamports(pool, { vaultTokens: 0n, ...TEMPLATE_PULL })).toBe(
      held
    );
    // One base unit in the vault: half of it is nothing.
    expect(pullLamports(pool, { vaultTokens: 1n, ...TEMPLATE_PULL })).toBe(
      held
    );
  });

  test("the vault's tokens count: a pool bought empty sells half of them", () => {
    const pool = poolNamed("one-token-bought-empty");
    const held = positionLamports(pool);
    expect(feeNumerator(pool)).toBe(3_600_000n);
    // 1,000,000 base units in the vault: 500,000 sold at the floor for
    // 2,381 lamports, a fee of 9 at 0.36%, 4 of it Meteora's.
    const floor = pool.floor.sqrtPrice;
    expect((floor * floor * 500_000n) >> 128n).toBe(2_381n);
    expect(
      pullLamports(pool, { vaultTokens: 1_000_000n, ...TEMPLATE_PULL })
    ).toBe(held - 4n);
    // A full vault: the template's sale, and no more.
    expect(
      pullLamports(pool, { vaultTokens: 10n ** 12n, ...TEMPLATE_PULL })
    ).toBe(held - 900n);
  });

  test("a sale that fills the whole order is paid the order, not more", () => {
    // Not the program's template, whose sale is half of what its order
    // takes: an order of 1,000 lamports fills at 209,964 base units.
    const pool = poolOf(pulls[0]);
    const held = positionLamports(pool);
    const floor = pool.floor.sqrtPrice;
    expect(roundedUp(1_000n << 128n, floor * floor)).toBe(209_964n);
    const pull = (orderSaleTokens: bigint) =>
      pullLamports(pool, {
        vaultTokens: 0n,
        orderLamports: 1_000n,
        orderSaleTokens,
      });
    // One base unit short of filling it: 999 lamports, a fee of 15, 7 of
    // it Meteora's. Filled, and far beyond: 1,000 lamports, the same fee.
    expect(pull(209_963n)).toBe(held - 7n);
    expect(pull(209_964n)).toBe(held - 7n);
    expect(pull(10n ** 12n)).toBe(held - 7n);
    // An order of 100,000 lamports: filled it pays a fee of 1,500.
    expect(
      pullLamports(pool, {
        vaultTokens: 0n,
        orderLamports: 100_000n,
        orderSaleTokens: 10n ** 12n,
      })
    ).toBe(held - 750n);
  });

  test("never more than the position holds, and never less than that by more than half the fee on the order", () => {
    fc.assert(
      fc.property(
        movedPoolArb,
        fc.bigInt({ min: 0n, max: TOTAL_SUPPLY }),
        fc.bigInt({ min: 1n, max: 10_000_000n }),
        (pool, vaultTokens, orderLamports) => {
          const held = positionLamports(pool);
          const takes = pullLamports(pool, {
            vaultTokens,
            orderLamports,
            orderSaleTokens: saleOf(pool, orderLamports),
          });
          if (onTheFloor(pool) || held < 2n * orderLamports) {
            expect(takes).toBe(0n);
            return;
          }
          expect(takes <= held).toBe(true);
          const most = roundedUp(
            orderLamports * feeNumerator(pool),
            FEE_DENOMINATOR
          );
          expect(held - takes <= most / 2n).toBe(true);
        }
      ),
      propertyOptions()
    );
  });

  test("on the floor nothing, whatever the vault holds and however small the order", () => {
    for (const name of ["fresh", "crossed", "after-a-pull", "below-the-floor"])
      for (const orderLamports of [0n, 1n, TEMPLATE_PULL.orderLamports])
        expect(
          pullLamports(poolNamed(name), {
            vaultTokens: TOTAL_SUPPLY,
            orderLamports,
            orderSaleTokens: TEMPLATE_PULL.orderSaleTokens,
          })
        ).toBe(0n);
  });
});

describe("the pull's own sale, as the app's swap", () => {
  // The program sells from its vault into its wrapped-SOL account; the
  // app's swap is between the trader's own two token accounts. Everything
  // else of the instruction the program sent is what swap.ts builds for
  // the same sale: the program, the data, and every account but those two.
  const sales = calls.flatMap((vector, i) =>
    vector.calls.flatMap((call) =>
      vector.pool !== undefined &&
      hasDiscriminator(fromHex(call.data), SWAP_DISCRIMINATOR) &&
      vector.instruction.startsWith("dlmm_withdraw_all")
        ? [{ at: `calls[${i}] ${vector.token}`, vector, call }]
        : []
    )
  );

  test("the record holds one in a pool without a bitmap extension and one in a pool with", () => {
    expect(sales.map(({ at }) => at)).toEqual([
      "calls[4] calls",
      "calls[7] calls-with-extension",
    ]);
  });

  for (const { at, vector, call } of sales)
    test(`${at}: the program, the data and the accounts`, async () => {
      const token = tokenNamed(vector.token);
      const pool = poolOf(vector as Accounts);
      const instruction = await getDlmmSwapInstruction(pool, {
        trader: createNoopSigner(address(token.tokenState)),
        side: "sell",
        // The template's sale: these pools' vaults hold far more than twice that.
        amountIn: BigInt(TEMPLATE.orderSaleTokens),
        minimumOut: 0n,
        referralAccount: null,
      });
      expect(instruction.programAddress).toBe(DLMM_PRO_PROGRAM_ADDRESS);
      expect(toHex(new Uint8Array(instruction.data ?? []))).toBe(call.data);
      const own = (instruction.accounts ?? []).map(
        (account) => account.address as string
      );
      const sent = call.accounts.map((account) => account.address);
      // user_token_in and user_token_out, the sixth and seventh accounts.
      const others = (list: string[]) =>
        list.filter((_, index) => index !== 5 && index !== 6);
      expect(others(own)).toEqual(others(sent));
      expect(own).toHaveLength(sent.length);
      // The bitmap extension, named exactly where the pool has one.
      expect(own[2]).toBe(
        pool.bitmapExtensionInitialized
          ? token.bitmapExtension
          : (DLMM_PRO_PROGRAM_ADDRESS as string)
      );
      expect(pool.bitmapExtensionInitialized).toBe(
        vector.token === "calls-with-extension"
      );
      // Token X is the token, token Y wrapped SOL, the floor's tick array last.
      expect([own[8], own[9], own[17]]).toEqual([
        token.mint,
        WSOL_MINT_ADDRESS as string,
        token.floorTickArray,
      ]);
    });
});
