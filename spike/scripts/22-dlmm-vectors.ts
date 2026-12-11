/**
 * 22-dlmm-vectors
 *
 * The numbers Bench's own DLMM Pro code is held against, taken from Meteora's
 * SDK (`@meteora-ag/dlmm-pro-sdk`, pinned in spike/). The program and the app
 * don't use the SDK (it needs web3.js v1): each has its own code, and that
 * code must reproduce what is written here to the last digit.
 *
 * Nothing here reaches a chain and no key is read. Where the SDK wants a
 * connection it gets one that only hands back the accounts this script made
 * up. Every made-up account is read back with the SDK's own decoders before
 * anything is worked out from it.
 *
 * Two committed files:
 *
 * - anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json, for the
 *   program's port: tick prices, tick array indexes, the closed pool's
 *   target, the pull's order, the fee bytes, the template, and the call
 *   that creates a token's pool, a launch pool, with where that pool is.
 * - app/lib/dlmm/sdk-parity.vectors.json, for app/lib/dlmm: the same grid,
 *   addresses, account layouts, fees, quotes, claimable fees, the swap
 *   instruction, and the same launch pools with an account of each.
 *
 * Both are the same on every run: every random choice comes from a fixed
 * seed, and keys are written in a fixed order. They hold objects and lists
 * of objects only (numbers that don't fit a double as decimal strings, bytes
 * as hex or base64), which is how prettier leaves a JSON file alone.
 *
 * Run (from spike/):
 *   npx ts-node scripts/22-dlmm-vectors.ts           writes both files
 *   npx ts-node scripts/22-dlmm-vectors.ts --check   writes nothing, and
 *                                                    fails if a committed
 *                                                    file isn't what it
 *                                                    would write
 */
import crypto from "crypto";
import fs from "fs";
import path from "path";
import BN from "bn.js";
import {
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  PublicKey,
  SYSVAR_CLOCK_PUBKEY,
  SystemProgram,
  type AccountInfo,
  type Connection,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  BITMAP_SIZE,
  DLMM_PRO_PROGRAM_ID,
  DlmmProClient,
  FEE_DENOMINATOR,
  HOST_FEE_BPS,
  MAX_BASIS_POINT,
  MAX_FEE_NUMERATOR,
  MAX_SQRT_PRICE,
  MAX_TICKS_PER_ARRAY,
  MAX_TICK_ID,
  MAX_TICK_SPACING,
  MIN_FEE_NUMERATOR,
  MIN_SQRT_PRICE,
  MIN_TICK_ID,
  MM_LAUNCH_POOL_PROTOCOL_FEE_BPS,
  MM_PROTOCOL_FEE_BPS,
  DlmmProIDL,
  PoolError,
  PoolErrorCode,
  PoolType,
  bondingCurveActivationParameters,
  decodePoolExtensionsFromData,
  decodePositionsFromData,
  decodeTicksFromData,
  deriveDynamicConfig,
  deriveLaunchPool,
  deriveLimitOrder,
  deriveOracle,
  derivePool,
  derivePoolAuthority,
  derivePosition,
  deriveReserve,
  deriveTickArray,
  deriveTickArrayBitmapExtension,
  encodeMarketCapSchedulerBaseFeeData,
  findNftAccount,
  getAmountsFromLiquidity,
  getBaseFeeNumerator,
  getLiquidityFromAmounts,
  getSqrtPriceFromTickId,
  openActivationParameters,
  quoteExactIn,
  tickArraysForSwap,
  tickIdFromSqrtPrice,
  tickIndexFromId,
  type QuoteExactInResult,
} from "@meteora-ag/dlmm-pro-sdk";

const SDK_VERSION = "0.2.0-rc.0";
/** Every random choice below comes from this. */
const SEED = "bench dlmm vectors 2026-11-20";

const REPO = path.resolve(__dirname, "..", "..");
const INTERFACE_FILE = path.join(REPO, "anchor", "idls", "dlmm_pro.json");
const RUST_FILE = path.join(
  REPO,
  "anchor",
  "programs",
  "bench",
  "tests",
  "fixtures",
  "dlmm_math.vectors.json"
);
const APP_FILE = path.join(
  REPO,
  "app",
  "lib",
  "dlmm",
  "sdk-parity.vectors.json"
);

// ------------------------------------------------------------ small things

const U64_MAX = (1n << 64n) - 1n;
const U128_MASK = (1n << 128n) - 1n;
const SOL = 1_000_000_000n;

const bn = (value: bigint | number): BN => new BN(value.toString());
const big = (value: BN | bigint | number): bigint => BigInt(value.toString());
const hex = (bytes: Uint8Array | number[]): string =>
  Buffer.from(bytes).toString("hex");
const base64 = (bytes: Uint8Array): string =>
  Buffer.from(bytes).toString("base64");

function check(holds: boolean, what: string): asserts holds {
  if (!holds) throw new Error(`22-dlmm-vectors: ${what}`);
}

/** Integer square root (floor), Newton's method from above. */
function isqrt(n: bigint): bigint {
  if (n < 0n) throw new Error("isqrt of a negative number");
  if (n < 2n) return n;
  let x0 = 1n << (BigInt(n.toString(2).length) / 2n + 1n);
  let x1 = (x0 + n / x0) >> 1n;
  while (x1 < x0) {
    x0 = x1;
    x1 = (x0 + n / x0) >> 1n;
  }
  return x0;
}

/** `value` as `size` little-endian bytes, two's complement if negative. */
function le(value: bigint, size: number): Buffer {
  const bits = BigInt(size * 8);
  check(
    value >= -(1n << (bits - 1n)) && value < 1n << bits,
    `${value} doesn't fit ${size} bytes`
  );
  let rest = BigInt.asUintN(size * 8, value);
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i++) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return out;
}

/**
 * A generator of its own for every part of the files (splitmix64), so that a
 * part added later changes nothing that was written before.
 */
function generator(label: string) {
  let state = BigInt(
    "0x" +
      crypto
        .createHash("sha256")
        .update(`${SEED}: ${label}`)
        .digest("hex")
        .slice(0, 16)
  );
  const next = (): bigint => {
    state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n);
    let z = state;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  };
  /** A number of exactly up to `count` bits. */
  const bits = (count: number): bigint => {
    let value = 0n;
    for (let done = 0; done < count; done += 64)
      value = (value << 64n) | next();
    return value & ((1n << BigInt(count)) - 1n);
  };
  /** 0 or more, below `limit`. */
  const below = (limit: bigint): bigint => {
    check(limit > 0n, "an empty range");
    return bits(192) % limit;
  };
  const int = (min: number, max: number): number =>
    min + Number(below(BigInt(max - min + 1)));
  const bytes = (count: number): Buffer => {
    const out = Buffer.alloc(count);
    for (let i = 0; i < count; i++) out[i] = Number(next() & 0xffn);
    return out;
  };
  const key = (): PublicKey => new PublicKey(bytes(32));
  /** From 1 up to `most`, of every size: a number of bits first. */
  const upTo = (most: bigint): bigint => {
    if (most <= 1n) return 1n;
    const size = int(1, most.toString(2).length);
    const value = 1n + below(1n << BigInt(size));
    return value > most ? most : value;
  };
  return { next, bits, below, int, bytes, key, upTo };
}
type Generator = ReturnType<typeof generator>;

/** A key that sorts before wrapped SOL as bytes, as every Bench mint does. */
function keyBefore(rng: Generator, other: PublicKey): PublicKey {
  for (;;) {
    const key = rng.key();
    if (key.toBuffer().compare(other.toBuffer()) < 0) return key;
  }
}
function keyAfter(rng: Generator, other: PublicKey): PublicKey {
  for (;;) {
    const key = rng.key();
    if (key.toBuffer().compare(other.toBuffer()) > 0) return key;
  }
}

/** The SDK's name for what it threw; anything else is a fault of this script. */
function refusal(error: unknown): string {
  if (error instanceof PoolError) return PoolErrorCode[error.code];
  throw error;
}

// ------------------------------------------- the chain the SDK is shown

/**
 * The accounts this script made up, and a stand-in for web3.js's Connection
 * that hands back those and nothing else: the SDK's client reads through
 * it, so its own fetching and decoding run on these bytes.
 */
class World {
  private readonly accounts = new Map<string, AccountInfo<Buffer>>();
  readonly connection: Connection;
  readonly client: DlmmProClient;

  constructor() {
    const read = (address: PublicKey) =>
      this.accounts.get(address.toBase58()) ?? null;
    this.connection = {
      getAccountInfo: async (address: PublicKey) => read(address),
      getMultipleAccountsInfo: async (addresses: PublicKey[]) =>
        addresses.map(read),
    } as unknown as Connection;
    this.client = new DlmmProClient(this.connection, "confirmed");
    this.setClock(CLOCK.slot, CLOCK.timestamp, CLOCK.epoch);
    // The two mints of every pool here: classic SPL Token mints.
    this.set(NATIVE_MINT, TOKEN_PROGRAM_ID, Buffer.alloc(82));
  }

  set(address: PublicKey, owner: PublicKey, data: Buffer): void {
    this.accounts.set(address.toBase58(), {
      data,
      owner,
      executable: false,
      lamports: 1_000_000_000,
      rentEpoch: 0,
    });
  }

  setClock(slot: bigint, timestamp: bigint, epoch: bigint): void {
    const data = Buffer.alloc(40);
    data.writeBigUInt64LE(slot, 0);
    data.writeBigUInt64LE(epoch, 16);
    data.writeBigInt64LE(timestamp, 32);
    this.set(
      SYSVAR_CLOCK_PUBKEY,
      new PublicKey("Sysvar1111111111111111111111111111111111111"),
      data
    );
  }
}

/** The clock of every made-up chain: an hour after the pools were created. */
const ACTIVATION_POINT = 1_795_132_800n;
const CLOCK = {
  slot: 400_000_000n,
  timestamp: ACTIVATION_POINT + 3_600n,
  epoch: 900n,
};

// ------------------------------------------------------------- template

/** Every Bench token: 21,000,000 tokens of 6 decimals. */
const SUPPLY = 21_000_000_000_000n;
/**
 * What the launch's first step leaves in the position until the second takes
 * it out again: 1,000 tokens (the program's LAUNCH_GUARD_TOKENS).
 */
const LAUNCH_GUARD_TOKENS = 1_000_000_000n;
/** docs/fee-schedule.md: the fee reaches its floor at 98,240 SOL of market cap. */
const FEE_FLOOR_MARKET_CAP = 98_240n * SOL;
/** Bench's fee schedule: 1.5% falling by 0.06% in each of 19 steps, for good. */
const FEE = {
  baseFeeMode: 3,
  cliffFeeNumerator: 15_000_000n,
  reductionFactor: 600_000n,
  numberOfPeriod: 19,
  schedulerExpirationDuration: 0xffff_ffff,
};

interface Template {
  startingMarketCap: bigint;
  tickSpacing: number;
  exactSqrtPrice: bigint;
  exactTick: number;
  floorTick: number;
  topTick: number;
  floorSqrtPrice: bigint;
  topSqrtPrice: bigint;
  snappedStartingMarketCap: bigint;
  targetIncreaseBps: bigint;
  feeSqrtPriceStepBps: number;
  launchLiquidity: bigint;
  /**
   * The launch's guard, by the SDK: the liquidity LAUNCH_GUARD_TOKENS make
   * from the floor to the top; the tokens an add of that liquidity takes
   * (rounded up) and a removal of it gives back (rounded down); and the
   * liquidity the supply makes once the guard has been in and out, which is
   * the supply less what that rounding left in the pool.
   */
  guardLiquidity: bigint;
  guardTokensIn: bigint;
  guardTokensOut: bigint;
  launchLiquidityAfterGuard: bigint;
  /** The tokens an add of launchLiquidityAfterGuard takes (rounded up). */
  launchTokensIn: bigint;
  floorTickArrayIndex: number;
  topTickArrayIndex: number;
}

/**
 * Bench's template on DLMM Pro's grid, as spike/lib/dlmmPro.ts works it out
 * (`dlmmTemplate`, `closedPoolTarget`) and with the fee step of
 * app/lib/launch-template.ts taken from the snapped start.
 */
function template(startingMarketCap: bigint, tickSpacing: number): Template {
  const exactSqrtPrice = isqrt((startingMarketCap << 128n) / SUPPLY);
  const exactTick = tickIdFromSqrtPrice(bn(exactSqrtPrice));
  const s = tickSpacing;
  const down = Math.floor(exactTick / s) * s;
  const floorTick = exactTick - down <= down + s - exactTick ? down : down + s;
  const topTick = Math.floor(MAX_TICK_ID / s) * s;
  const floorSqrtPrice = big(getSqrtPriceFromTickId(floorTick));
  const topSqrtPrice = big(getSqrtPriceFromTickId(topTick));
  const snapped = (floorSqrtPrice * floorSqrtPrice * SUPPLY) >> 128n;
  // (10,000 + 19 * step)^2 * snapped <= 98,240 SOL * 10^8
  const feeTop = isqrt((FEE_FLOOR_MARKET_CAP * 100_000_000n) / snapped);
  const step = (feeTop - 10_000n) / BigInt(FEE.numberOfPeriod);
  check(step >= 1n && step <= 0xffff_ffffn, "the fee step isn't a u32");
  const guardLiquidity = liquidityOf(
    LAUNCH_GUARD_TOKENS,
    floorTick,
    topTick,
    floorTick,
    floorSqrtPrice
  );
  const tokensFor = (liquidity: BN) =>
    big(
      getAmountsFromLiquidity({
        tickCurrentId: floorTick,
        tickLowerId: floorTick,
        tickUpperId: topTick,
        currentSqrtPrice: bn(floorSqrtPrice),
        liquidity,
      }).amountX
    );
  // Positive liquidity is a deposit, which the SDK rounds up; negative is a
  // withdrawal, which it rounds down.
  const guardTokensIn = tokensFor(bn(guardLiquidity));
  const guardTokensOut = tokensFor(bn(guardLiquidity).neg());
  check(
    guardLiquidity > 0n &&
      guardTokensIn <= LAUNCH_GUARD_TOKENS &&
      guardTokensOut <= guardTokensIn &&
      guardTokensIn - guardTokensOut <= 1n,
    "the guard's tokens aren't what an add takes and a removal returns"
  );
  const supplyAfterGuard = SUPPLY - (guardTokensIn - guardTokensOut);
  const launchLiquidityAfterGuard = liquidityOf(
    supplyAfterGuard,
    floorTick,
    topTick,
    floorTick,
    floorSqrtPrice
  );
  const launchTokensIn = tokensFor(bn(launchLiquidityAfterGuard));
  check(
    launchTokensIn <= supplyAfterGuard &&
      supplyAfterGuard - launchTokensIn <= 1_000n,
    "the launch's add doesn't take the supply, a few base units aside"
  );
  return {
    startingMarketCap,
    tickSpacing,
    exactSqrtPrice,
    exactTick,
    floorTick,
    topTick,
    floorSqrtPrice,
    topSqrtPrice,
    snappedStartingMarketCap: snapped,
    targetIncreaseBps: (topSqrtPrice * 10_000n) / floorSqrtPrice,
    feeSqrtPriceStepBps: Number(step),
    launchLiquidity: liquidityOf(
      SUPPLY,
      floorTick,
      topTick,
      floorTick,
      floorSqrtPrice
    ),
    guardLiquidity,
    guardTokensIn,
    guardTokensOut,
    launchLiquidityAfterGuard,
    launchTokensIn,
    floorTickArrayIndex: tickIndexFromId(floorTick, s),
    topTickArrayIndex: tickIndexFromId(topTick, s),
  };
}

/** The liquidity `tokens` make in a range, tokens only, by the SDK. */
function liquidityOf(
  tokens: bigint,
  tickLowerId: number,
  tickUpperId: number,
  tickCurrentId: number,
  currentSqrtPrice: bigint
): bigint {
  return big(
    getLiquidityFromAmounts({
      maxTokenX: bn(tokens),
      maxTokenY: new BN(0),
      tickLowerId,
      tickUpperId,
      tickCurrentId,
      currentSqrtPrice: bn(currentSqrtPrice),
    })
  );
}

function feeData(sqrtPriceStepBps: number): number[] {
  return encodeMarketCapSchedulerBaseFeeData({
    cliffFeeNumerator: bn(FEE.cliffFeeNumerator),
    reductionFactor: bn(FEE.reductionFactor),
    sqrtPriceStepBps,
    schedulerExpirationDuration: FEE.schedulerExpirationDuration,
    numberOfPeriod: FEE.numberOfPeriod,
  });
}

/** The lowest starting market cap whose exact price is in tick `tick`. */
function marketCapInTick(tick: number): bigint {
  const sqrt = big(getSqrtPriceFromTickId(tick));
  const m0 = ((sqrt * sqrt * SUPPLY) >> 128n) + 1_000n;
  check(
    tickIdFromSqrtPrice(bn(isqrt((m0 << 128n) / SUPPLY))) === tick,
    `no market cap in tick ${tick}`
  );
  return m0;
}

const PLANNED_M0 = 100n * SOL;
const PLANNED = [template(PLANNED_M0, 32), template(PLANNED_M0, 64)];
// The plan's own numbers: if the SDK ever says otherwise, stop.
check(
  PLANNED[0].floorTick === -53_472 &&
    PLANNED[0].floorSqrtPrice === 1_273_057_583_493_198_633n &&
    PLANNED[0].snappedStartingMarketCap === 100_017_488_818n,
  "spacing 32 isn't the plan's"
);
check(
  PLANNED[1].floorTick === -53_504 &&
    PLANNED[1].floorSqrtPrice === 1_271_022_421_679_601_317n &&
    PLANNED[1].snappedStartingMarketCap === 99_697_960_348n,
  "spacing 64 isn't the plan's"
);

/** Every template the files carry: the planned two first. */
function allTemplates(): { note: string; template: Template }[] {
  const out: { note: string; template: Template }[] = [
    {
      note: "planned: 100 SOL at tick spacing 32",
      template: PLANNED[0],
    },
    {
      note: "100 SOL at tick spacing 64, which must work too",
      template: PLANNED[1],
    },
  ];
  const others: [string, bigint][] = [
    ["0.1 SOL", SOL / 10n],
    ["0.5 SOL", SOL / 2n],
    ["1 SOL", SOL],
    ["50 SOL", 50n * SOL],
    ["1,000 SOL", 1_000n * SOL],
    ["10,000 SOL", 10_000n * SOL],
  ];
  for (const [name, m0] of others)
    for (const spacing of [32, 64])
      out.push({
        note: `${name} at tick spacing ${spacing}`,
        template: template(m0, spacing),
      });
  for (const spacing of [1, 16, 128, 256])
    out.push({
      note: `100 SOL at tick spacing ${spacing}`,
      template: template(PLANNED_M0, spacing),
    });
  // The nearest usable tick, where the exact price sits half way between two.
  const ties: [string, number, number][] = [
    ["half way between two usable ticks: the lower one", -53_488, 32],
    ["one tick above half way: the upper one", -53_487, 32],
    ["one tick below half way: the lower one", -53_489, 32],
    ["half way between two usable ticks: the lower one", -53_472, 64],
    ["one tick above half way: the upper one", -53_471, 64],
    ["exactly on a usable tick", -53_472, 32],
    ["one tick below a usable tick: that tick", -53_473, 32],
  ];
  for (const [note, tick, spacing] of ties)
    out.push({
      note: `exact price in tick ${tick} at tick spacing ${spacing}, ${note}`,
      template: template(marketCapInTick(tick), spacing),
    });
  return out;
}

function templateJson(note: string, t: Template) {
  const s = t.tickSpacing;
  const half = Math.floor(s / 2);
  // The exact ticks that have this floor as their nearest usable tick.
  const lowestExactTick = t.floorTick - (s - half - 1);
  const firstTickAbove = t.floorTick + half + 1;
  const inside = (index: number) =>
    index >= -BITMAP_SIZE && index < BITMAP_SIZE;
  return {
    note,
    startingMarketCap: t.startingMarketCap.toString(),
    tickSpacing: s,
    exactSqrtPrice: t.exactSqrtPrice.toString(),
    exactTick: t.exactTick,
    floorTick: t.floorTick,
    floorSqrtPrice: t.floorSqrtPrice.toString(),
    topTick: t.topTick,
    topSqrtPrice: t.topSqrtPrice.toString(),
    snappedStartingMarketCap: t.snappedStartingMarketCap.toString(),
    targetIncreaseBps: t.targetIncreaseBps.toString(),
    feeSqrtPriceStepBps: t.feeSqrtPriceStepBps,
    launchLiquidity: t.launchLiquidity.toString(),
    guardLiquidity: t.guardLiquidity.toString(),
    guardTokensIn: t.guardTokensIn.toString(),
    guardTokensOut: t.guardTokensOut.toString(),
    launchLiquidityAfterGuard: t.launchLiquidityAfterGuard.toString(),
    launchTokensIn: t.launchTokensIn.toString(),
    floorTickArrayIndex: t.floorTickArrayIndex,
    topTickArrayIndex: t.topTickArrayIndex,
    tickArraysInsidePoolBitmap:
      inside(t.floorTickArrayIndex) && inside(t.topTickArrayIndex),
    floorRule: {
      lowestExactTick,
      lowestExactSqrtPrice: big(
        getSqrtPriceFromTickId(lowestExactTick)
      ).toString(),
      firstTickAbove,
      firstSqrtPriceAbove: big(
        getSqrtPriceFromTickId(firstTickAbove)
      ).toString(),
    },
  };
}

// ----------------------------------------------------------------- grid

/** The ticks both files carry a price for. */
function tickSample(templates: Template[]): number[] {
  const ticks = new Set<number>();
  const add = (tick: number) => {
    if (Number.isInteger(tick) && tick >= MIN_TICK_ID && tick <= MAX_TICK_ID)
      ticks.add(tick);
  };
  for (const tick of [
    MIN_TICK_ID,
    MIN_TICK_ID + 1,
    MAX_TICK_ID - 1,
    MAX_TICK_ID,
  ])
    add(tick);
  for (let tick = -3; tick <= 3; tick++) add(tick);
  // Every bit of the formula, alone and with its neighbours.
  for (let bit = 1; bit <= 18; bit++)
    for (const d of [-1, 0, 1]) {
      add((1 << bit) + d);
      add(-((1 << bit) + d));
    }
  // The highest and lowest usable tick of a few spacings.
  for (const s of [1, 2, 4, 8, 10, 16, 32, 50, 64, 100, 128, 200, 256]) {
    add(Math.floor(MAX_TICK_ID / s) * s);
    add(-Math.floor(MAX_TICK_ID / s) * s);
  }
  for (const t of templates) {
    const s = t.tickSpacing;
    const half = Math.floor(s / 2);
    const perArray = MAX_TICKS_PER_ARRAY * s;
    for (const tick of [
      t.exactTick,
      t.exactTick + 1,
      t.floorTick - s,
      t.floorTick - 1,
      t.floorTick,
      t.floorTick + 1,
      t.floorTick + s,
      t.floorTick - (s - half - 1),
      t.floorTick + half + 1,
      t.topTick - s,
      t.topTick - 1,
      t.topTick,
      // The floor's tick array: its first tick, its last, the next one's first.
      t.floorTickArrayIndex * perArray,
      (t.floorTickArrayIndex + 1) * perArray - 1,
      (t.floorTickArrayIndex + 1) * perArray,
    ])
      add(tick);
  }
  const rng = generator("tick sample");
  for (let i = 0; i < 400; i++) add(rng.int(MIN_TICK_ID, MAX_TICK_ID));
  return [...ticks].sort((a, b) => a - b);
}

function tickPrices(ticks: number[]) {
  return ticks.map((tick) => ({
    tick,
    sqrtPrice: big(getSqrtPriceFromTickId(tick)).toString(),
  }));
}

/** The tick array a tick is in, by the SDK, for ticks at every edge. */
function tickArrayIndexes(
  templates: Template[],
  /** Only these tick spacings; all of them if none is named. */
  only?: number[]
) {
  const spacings = only ?? [1, 2, 10, 32, 64, 100, 128, 256];
  const seen = new Set<string>();
  const out: { tick: number; tickSpacing: number; index: number }[] = [];
  const add = (tick: number, tickSpacing: number) => {
    const id = `${tick}/${tickSpacing}`;
    if (tick < MIN_TICK_ID || tick > MAX_TICK_ID || seen.has(id)) return;
    seen.add(id);
    out.push({ tick, tickSpacing, index: tickIndexFromId(tick, tickSpacing) });
  };
  const rng = generator("tick array indexes");
  for (const s of spacings) {
    const perArray = MAX_TICKS_PER_ARRAY * s;
    for (const array of [-3, -2, -1, 0, 1, 2])
      for (const d of [-s - 1, -s, -1, 0, 1, s - 1, s, s + 1])
        add(array * perArray + d, s);
    for (const tick of [
      MIN_TICK_ID,
      MIN_TICK_ID + 1,
      MAX_TICK_ID - 1,
      MAX_TICK_ID,
    ])
      add(tick, s);
    add(Math.floor(MAX_TICK_ID / s) * s, s);
    add(-Math.floor(MAX_TICK_ID / s) * s, s);
    for (let i = 0; i < 20; i++) add(rng.int(MIN_TICK_ID, MAX_TICK_ID), s);
  }
  for (const t of templates)
    for (const tick of [
      t.exactTick,
      t.floorTick - t.tickSpacing,
      t.floorTick - 1,
      t.floorTick,
      t.floorTick + 1,
      t.topTick - 1,
      t.topTick,
    ])
      if (!only || only.includes(t.tickSpacing)) add(tick, t.tickSpacing);
  return out.sort((a, b) => a.tickSpacing - b.tickSpacing || a.tick - b.tick);
}

// --------------------------------------------------------- the pull's order

/**
 * How many tokens a buy order of `lamports` at a price takes:
 * `lamports * 2^128 / sqrt^2`, rounded down, and half of that, which is
 * what the pull sells into its own order (spike/lib/dlmmPro.ts:
 * orderCapacity). Beside it what the SDK's quote says of such an order in a
 * pool that holds nothing else: the tokens that fill it, and that a sale of
 * the half ends inside it, on the floor.
 */
function orderCapacities() {
  const out = [];
  const sizes = [
    1n,
    1_000n,
    100_000n,
    1_000_000n,
    2_000_000n,
    10_000_000n,
    100_000_000n,
    SOL,
    10n * SOL,
    1_000n * SOL,
  ];
  for (const t of PLANNED) {
    for (const lamports of sizes) {
      const price = t.floorSqrtPrice * t.floorSqrtPrice;
      const capacity = (lamports << 128n) / price;
      const halfCapacity = capacity / 2n;
      const sdk = quoteIntoOrder(t, lamports, halfCapacity);
      out.push({
        tickSpacing: t.tickSpacing,
        floorTick: t.floorTick,
        floorSqrtPrice: t.floorSqrtPrice.toString(),
        orderLamports: lamports.toString(),
        capacity: capacity.toString(),
        halfCapacity: halfCapacity.toString(),
        sdk,
      });
    }
  }
  return out;
}

/**
 * The SOL a removal of the program's whole position pays at a price (the
 * program's position_lamports): the SDK's getAmountsFromLiquidity with the
 * liquidity negative, which rounds down. Prices on a tick, one step above it
 * and somewhere before the next; at the top's tick and beyond, the SDK pays
 * the whole range, whatever the price says.
 */
function positionLamports() {
  const rng = generator("position lamports");
  const out = [];
  for (const t of PLANNED) {
    const supply = liquidityOf(
      SUPPLY,
      t.floorTick,
      t.topTick,
      t.floorTick,
      t.floorSqrtPrice
    );
    const liquidities = [
      1n,
      15n,
      1_000n,
      supply / 1_000_000n,
      supply / 7n,
      supply,
      rng.upTo(supply),
      rng.upTo(U64_MAX),
    ];
    const ticks = [
      t.floorTick,
      t.floorTick + 1,
      t.floorTick + t.tickSpacing,
      t.floorTick + 1_000,
      0,
      100_000,
      t.topTick - 1,
      t.topTick,
      MAX_TICK_ID,
    ];
    for (const tick of ticks) {
      const onTick = big(getSqrtPriceFromTickId(tick));
      const next =
        tick < MAX_TICK_ID
          ? big(getSqrtPriceFromTickId(tick + 1))
          : onTick + 2n;
      const prices = new Set([
        onTick,
        onTick + 1n,
        onTick + rng.below(next - onTick),
        next - 1n,
      ]);
      for (const sqrtPrice of prices) {
        for (const liquidity of liquidities) {
          // An amount that doesn't fit 64 bits the SDK refuses, as the
          // program's function does.
          let paid: { lamports: string } | { refused: string };
          try {
            const amounts = getAmountsFromLiquidity({
              tickCurrentId: tick,
              tickLowerId: t.floorTick,
              tickUpperId: t.topTick,
              currentSqrtPrice: bn(sqrtPrice),
              liquidity: bn(liquidity).neg(),
            });
            paid = { lamports: amounts.amountY.toString() };
          } catch (error) {
            paid = { refused: refusal(error) };
          }
          out.push({
            tickSpacing: t.tickSpacing,
            floorSqrtPrice: t.floorSqrtPrice.toString(),
            topSqrtPrice: t.topSqrtPrice.toString(),
            tick,
            sqrtPrice: sqrtPrice.toString(),
            liquidity: liquidity.toString(),
            ...paid,
          });
        }
      }
    }
  }
  return out;
}

/**
 * The liquidity a number of tokens makes from the floor to the top, tokens
 * only, on the floor (the program's token_only_liquidity): the SDK's
 * getLiquidityFromAmounts. A few base units make none.
 */
function tokenOnlyLiquidity() {
  const rng = generator("token-only liquidity");
  const out = [];
  for (const t of PLANNED) {
    const amounts = [
      1n,
      2n,
      14n,
      15n,
      16n,
      29n,
      30n,
      100n,
      419n,
      420n,
      1_000_000n,
      104_981_639n,
      SUPPLY / 2n,
      SUPPLY,
      rng.upTo(1_000n),
      rng.upTo(SUPPLY),
      rng.upTo(SUPPLY),
      // The launch's guard, and the supply less the base unit the guard's
      // way in and out can leave in the pool.
      LAUNCH_GUARD_TOKENS,
      SUPPLY - 1n,
    ];
    for (const tokens of amounts) {
      // Too few tokens to make any liquidity the SDK refuses; the program's
      // function says 0.
      let makes: { liquidity: string } | { refused: string };
      try {
        makes = {
          liquidity: liquidityOf(
            tokens,
            t.floorTick,
            t.topTick,
            t.floorTick,
            t.floorSqrtPrice
          ).toString(),
        };
      } catch (error) {
        makes = { refused: refusal(error) };
      }
      out.push({
        tickSpacing: t.tickSpacing,
        floorSqrtPrice: t.floorSqrtPrice.toString(),
        topSqrtPrice: t.topSqrtPrice.toString(),
        tokens: tokens.toString(),
        ...makes,
      });
    }
  }
  return out;
}

// ------------------------------------------------- made-up accounts

/** One tick of a tick array, as the SDK's TICK_LAYOUT lays it out (160 bytes). */
interface Tick {
  sqrtPrice: bigint;
  liquidityNet: bigint;
  liquidityGross: bigint;
  feeGrowthOutsideX: bigint;
  feeGrowthOutsideY: bigint;
  refCount: bigint;
  tickId: number;
  limitOrderAskSide: number;
  openOrderAmount: bigint;
  totalProcessingOrderAmount: bigint;
  processedOrderRemainingAmount: bigint;
  orderAge: bigint;
  fulfilledOrderAmountX: bigint;
  fulfilledOrderAmountY: bigint;
  limitOrderFeeAskSide: bigint;
  limitOrderFeeBidSide: bigint;
}

function emptyTick(tickId: number): Tick {
  return {
    sqrtPrice: big(getSqrtPriceFromTickId(tickId)),
    liquidityNet: 0n,
    liquidityGross: 0n,
    feeGrowthOutsideX: 0n,
    feeGrowthOutsideY: 0n,
    refCount: 0n,
    tickId,
    limitOrderAskSide: 0,
    openOrderAmount: 0n,
    totalProcessingOrderAmount: 0n,
    processedOrderRemainingAmount: 0n,
    orderAge: 0n,
    fulfilledOrderAmountX: 0n,
    fulfilledOrderAmountY: 0n,
    limitOrderFeeAskSide: 0n,
    limitOrderFeeBidSide: 0n,
  };
}

function tickBytes(tick: Tick): Buffer {
  const out = Buffer.concat([
    le(tick.sqrtPrice, 16),
    le(tick.liquidityNet, 16),
    le(tick.liquidityGross, 16),
    le(tick.feeGrowthOutsideX, 16),
    le(tick.feeGrowthOutsideY, 16),
    le(tick.refCount, 8),
    le(BigInt(tick.tickId), 4),
    Buffer.alloc(3),
    Buffer.from([tick.limitOrderAskSide]),
    le(tick.openOrderAmount, 8),
    le(tick.totalProcessingOrderAmount, 8),
    le(tick.processedOrderRemainingAmount, 8),
    le(tick.orderAge, 8),
    le(tick.fulfilledOrderAmountX, 8),
    le(tick.fulfilledOrderAmountY, 8),
    le(tick.limitOrderFeeAskSide, 8),
    le(tick.limitOrderFeeBidSide, 8),
  ]);
  check(out.length === 160, "a tick is 160 bytes");
  return out;
}

/** One slot of a position, as the SDK's POSITION_LAYOUT lays it out (128 bytes). */
interface Slot {
  unlockedLiquidity: bigint;
  permanentLockedLiquidity: bigint;
  vestingLiquidity: bigint;
  releasedVestingLiquidity: bigint;
  feeGrowthCheckpointX: bigint;
  feeGrowthCheckpointY: bigint;
  feePendingX: bigint;
  feePendingY: bigint;
  tickLowerId: number;
  tickUpperId: number;
}

function slotBytes(slot: Slot): Buffer {
  const out = Buffer.concat([
    le(slot.unlockedLiquidity, 16),
    le(slot.permanentLockedLiquidity, 16),
    le(slot.vestingLiquidity, 16),
    le(slot.releasedVestingLiquidity, 16),
    le(slot.feeGrowthCheckpointX, 16),
    le(slot.feeGrowthCheckpointY, 16),
    le(slot.feePendingX, 8),
    le(slot.feePendingY, 8),
    le(BigInt(slot.tickLowerId), 4),
    le(BigInt(slot.tickUpperId), 4),
    Buffer.alloc(8),
  ]);
  check(out.length === 128, "a position slot is 128 bytes");
  return out;
}

/** The pool's access rule, as the SDK's POOL_ACTIVATION_LAYOUT lays it out (128 bytes). */
interface Access {
  whitelistedSwap: PublicKey;
  whitelistedAddLiquidity: PublicKey;
  whitelistedRemoveLiquidity: PublicKey;
  /** Two slots: a mode and its 15 bytes. */
  activations: { activationMode: number; data: number[] }[];
}

function accessBytes(access: Access): Buffer {
  check(access.activations.length === 2, "two activation slots");
  const out = Buffer.concat([
    access.whitelistedSwap.toBuffer(),
    access.whitelistedAddLiquidity.toBuffer(),
    access.whitelistedRemoveLiquidity.toBuffer(),
    ...access.activations.map((slot) => {
      check(slot.data.length === 15, "an activation slot holds 15 bytes");
      return Buffer.from([slot.activationMode, ...slot.data]);
    }),
  ]);
  check(out.length === 128, "the access rule is 128 bytes");
  return out;
}

/** Bench's rule: only `closedTo` adds and withdraws, until the price is at the top. */
function benchAccess(
  closedTo: PublicKey,
  targetIncreaseBps: bigint,
  reached = false
): Access {
  const curve = bondingCurveActivationParameters({
    targetIncreaseBps: bn(targetIncreaseBps),
  });
  const data = [...curve.data];
  // The slot's first byte says whether a swap has reached the target.
  if (reached) data[0] = 1;
  return {
    whitelistedSwap: PublicKey.default,
    whitelistedAddLiquidity: closedTo,
    whitelistedRemoveLiquidity: closedTo,
    activations: [
      openActivationParameters(),
      { activationMode: curve.activationMode, data },
    ],
  };
}

/** The bit of tick array `index` in the pool's own bitmap of 16 u64. */
function bitmapWith(indexes: number[]): BN[] {
  const limbs = Array.from({ length: 16 }, () => 0n);
  for (const index of indexes) {
    const offset = index + BITMAP_SIZE;
    check(offset >= 0 && offset < 2 * BITMAP_SIZE, "outside the pool's bitmap");
    limbs[offset >> 6] |= 1n << BigInt(offset & 63);
  }
  return limbs.map(bn);
}

/** The SDK's own coder, for everything the interface file describes. */
const OFFLINE = new World();
const CODER = OFFLINE.client.program.coder;

// The SDK's decoded accounts are Anchor's: typed by the interface file, and
// written into here field by field.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Decoded = any;

/** The 8 bytes an account of the interface file begins with ("tickArray" is its `TickArray`). */
function discriminatorOf(name: string): Buffer {
  const account = DlmmProIDL.accounts.find(
    (entry) => entry.name === name[0].toUpperCase() + name.slice(1)
  );
  check(account !== undefined, `the interface file has no account ${name}`);
  return Buffer.from(account.discriminator);
}

/** An account of the interface file with nothing in it, as the SDK's coder reads it. */
function blank(name: string, size: number): Decoded {
  return CODER.accounts.decode(
    name,
    Buffer.concat([discriminatorOf(name), Buffer.alloc(size - 8)])
  );
}

async function encode(name: string, account: Decoded): Promise<Buffer> {
  return CODER.accounts.encode(name, account);
}

/**
 * The first seed of a launch pool's address. The SDK keeps the text to
 * itself (`LAUNCH_POOL_PREFIX` in its constants, which its index doesn't
 * export), so it is written here, and `launchPoolOf` holds it to the SDK's
 * own derivation for every launch pool the files carry.
 */
const LAUNCH_POOL_SEED = "l_pool";

/**
 * Bench's program; the PDA its DLMM Pro config names as the only pool
 * creator (`["dlmm_pool_creator"]`); and that config, which Meteora issued
 * for it on 2026-12-10: number 3031, at the same address on mainnet and
 * devnet (`BENCH_CONFIG_ADDRESS`, which `main` holds the SDK's derivation
 * to).
 */
const BENCH_PROGRAM_ID = new PublicKey(
  "5QMR8gD2jqeSRKoNG8rCYPJaiDz9ZgaQEuUSuN55eJ1t"
);
const [BENCH_POOL_CREATOR] = PublicKey.findProgramAddressSync(
  [Buffer.from("dlmm_pool_creator")],
  BENCH_PROGRAM_ID
);
const BENCH_CONFIG_INDEX = 3031;
const BENCH_CONFIG = deriveDynamicConfig(
  BENCH_POOL_CREATOR,
  BENCH_CONFIG_INDEX
);
const BENCH_CONFIG_ADDRESS = "DezmP9W5pnzwjCCRmeH4XkBbnYbEfBBx6tZRbUhXbnv2";

/**
 * The launch pool of two mints, by the SDK (`deriveLaunchPool`): a pair has
 * one, whoever creates it and whichever of the two is its token X. Held to
 * the seeds the files name: the program address of `LAUNCH_POOL_SEED`, the
 * larger mint and the smaller, the mints compared as bytes, under DLMM Pro.
 */
function launchPoolOf(mintX: PublicKey, mintY: PublicKey): PublicKey {
  const pool = deriveLaunchPool(mintX, mintY);
  check(
    pool.equals(deriveLaunchPool(mintY, mintX)),
    "the launch pool's address depends on the order of the mints"
  );
  const [larger, smaller] =
    mintX.toBuffer().compare(mintY.toBuffer()) > 0
      ? [mintX, mintY]
      : [mintY, mintX];
  const [bySeeds] = PublicKey.findProgramAddressSync(
    [Buffer.from(LAUNCH_POOL_SEED), larger.toBuffer(), smaller.toBuffer()],
    DLMM_PRO_PROGRAM_ID
  );
  check(
    pool.equals(bySeeds),
    "a launch pool's address isn't the one of the seeds written here"
  );
  return pool;
}

/** What a made-up Bench pool is made from. */
interface Shape {
  template: Template;
  /** The launched token: sorts before wrapped SOL, as every Bench mint does. */
  mint: PublicKey;
  /**
   * The dynamic config the pool was created through; null for a launch
   * pool, whose address its two mints alone give.
   */
  config: PublicKey | null;
  /** Bench's program address that owns the position: the only one let in. */
  tokenState: PublicKey;
  /**
   * The config's pool creator authority: the pool's partner. A launch pool
   * has none, which the key of all zeroes says.
   */
  poolCreator: PublicKey;
  nftMint: PublicKey;
  /** The position's liquidity, from the floor to the top. */
  liquidity: bigint;
  sqrtPrice: bigint;
  tick: number;
  /** What the pool counts as active: the liquidity inside the range, nothing outside. */
  activeLiquidity: bigint;
  poolStatus: number;
  partnerFeeBps: number;
  /** The kind of pool: 1, made through a dynamic config, unless said. */
  poolType?: number;
  bitmapExtension: boolean;
  /** Ticks that exist and hold nothing, beside the two that do. */
  emptyTicks: number[];
  /** The fee counters, in SOL (Y) and in tokens (X: always 0 in a Bench pool). */
  fees: {
    globalX: bigint;
    globalY: bigint;
    floorOutsideX: bigint;
    floorOutsideY: bigint;
    topOutsideX: bigint;
    topOutsideY: bigint;
    checkpointX: bigint;
    checkpointY: bigint;
    pendingX: bigint;
    pendingY: bigint;
  };
}

interface Accounts {
  address: PublicKey;
  pool: Buffer;
  floorTickArrayAddress: PublicKey;
  floorTickArray: Buffer;
  topTickArrayAddress: PublicKey;
  topTickArray: Buffer;
  positionAddress: PublicKey;
  position: Buffer;
  bitmapExtensionAddress: PublicKey;
  bitmapExtension: Buffer | null;
}

async function tickArrayAccount(
  pool: PublicKey,
  index: number,
  ticks: Tick[]
): Promise<Buffer> {
  const header = blank("tickArray", 64);
  header.pool = pool;
  header.tickIndex = index;
  const data = Buffer.concat([
    await encode("tickArray", header),
    ...ticks.map(tickBytes),
  ]);
  // The SDK reads back what was written.
  const read = decodeTicksFromData(data, false);
  check(read.length === ticks.length, "the SDK counts other ticks");
  ticks.forEach((tick, i) => {
    for (const [field, value] of Object.entries(tick))
      check(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (read[i] as any)[field].toString() === value.toString(),
        `the SDK reads another ${field} from a tick`
      );
  });
  return data;
}

async function positionAccount(
  pool: PublicKey,
  nftMint: PublicKey,
  slots: Slot[]
): Promise<Buffer> {
  const header = blank("positionArray", 144);
  header.pool = pool;
  header.nftMint = nftMint;
  const data = Buffer.concat([
    await encode("positionArray", header),
    ...slots.map(slotBytes),
  ]);
  const read = decodePositionsFromData(data, false);
  check(read.length === slots.length, "the SDK counts other slots");
  slots.forEach((slot, i) => {
    for (const [field, value] of Object.entries(slot))
      check(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (read[i] as any)[field].toString() === value.toString(),
        `the SDK reads another ${field} from a slot`
      );
  });
  return data;
}

async function poolAccount(
  header: Decoded,
  access: Access | null
): Promise<Buffer> {
  const data = Buffer.concat([
    await encode("pool", header),
    ...(access ? [accessBytes(access)] : []),
  ]);
  if (access) {
    const read = decodePoolExtensionsFromData(data).activation;
    check(read !== undefined, "the SDK finds no access rule");
    check(
      read.whitelistedSwap.equals(access.whitelistedSwap) &&
        read.whitelistedAddLiquidity.equals(access.whitelistedAddLiquidity) &&
        read.whitelistedRemoveLiquidity.equals(
          access.whitelistedRemoveLiquidity
        ) &&
        read.activations.every(
          (slot, i) =>
            slot.activationMode === access.activations[i].activationMode &&
            hex(slot.data) === hex(access.activations[i].data)
        ),
      "the SDK reads another access rule"
    );
  }
  return data;
}

/** The pool header of a made-up Bench pool, field by field. */
function poolHeader(shape: Shape, address: PublicKey): Decoded {
  const t = shape.template;
  const pool = blank("pool", 648);
  pool.tokenXMint = shape.mint;
  pool.tokenYMint = NATIVE_MINT;
  pool.reserveX = deriveReserve(shape.mint, address);
  pool.reserveY = deriveReserve(NATIVE_MINT, address);
  pool.creator = shape.tokenState;
  pool.feeConfig.baseFee.baseFeeMode = FEE.baseFeeMode;
  pool.feeConfig.baseFee.data = feeData(t.feeSqrtPriceStepBps);
  pool.poolPartner.partner = shape.poolCreator;
  pool.liquidity = bn(shape.activeLiquidity);
  pool.initSqrtPrice = bn(t.floorSqrtPrice);
  pool.sqrtPrice = bn(shape.sqrtPrice);
  pool.feeGrowthGlobalX = bn(shape.fees.globalX);
  pool.feeGrowthGlobalY = bn(shape.fees.globalY);
  pool.tickArrayBitmap = bitmapWith([
    t.floorTickArrayIndex,
    t.topTickArrayIndex,
  ]);
  pool.activationPoint = bn(ACTIVATION_POINT);
  pool.tickCurrentId = shape.tick;
  pool.tickSpacing = t.tickSpacing;
  pool.poolStatus = shape.poolStatus;
  pool.partnerFeeBps = shape.partnerFeeBps;
  pool.poolType = shape.poolType ?? 1; // through a dynamic config
  pool.tokenXFlag = 0;
  pool.tokenYFlag = 0;
  pool.activationType = 1; // timestamp
  pool.collectFeeMode = 1; // fees in SOL only
  pool.extensions = 2; // the access rule
  pool.isBitmapExtensionInitialized = shape.bitmapExtension ? 1 : 0;
  return pool;
}

async function accountsOf(shape: Shape): Promise<Accounts> {
  const t = shape.template;
  const address = shape.config
    ? derivePool(shape.config, shape.mint, NATIVE_MINT)
    : launchPoolOf(shape.mint, NATIVE_MINT);
  const pool = await poolAccount(
    poolHeader(shape, address),
    benchAccess(shape.tokenState, t.targetIncreaseBps)
  );

  const floor: Tick = {
    ...emptyTick(t.floorTick),
    liquidityNet: shape.liquidity,
    liquidityGross: shape.liquidity,
    feeGrowthOutsideX: shape.fees.floorOutsideX,
    feeGrowthOutsideY: shape.fees.floorOutsideY,
    refCount: 1n,
  };
  const top: Tick = {
    ...emptyTick(t.topTick),
    liquidityNet: -shape.liquidity,
    liquidityGross: shape.liquidity,
    feeGrowthOutsideX: shape.fees.topOutsideX,
    feeGrowthOutsideY: shape.fees.topOutsideY,
    refCount: 1n,
  };
  check(
    floor.sqrtPrice === t.floorSqrtPrice && top.sqrtPrice === t.topSqrtPrice,
    "the template's prices"
  );
  const inArray = (index: number, ticks: Tick[]) =>
    [
      ...ticks,
      ...shape.emptyTicks
        .filter((tick) => tickIndexFromId(tick, t.tickSpacing) === index)
        .map(emptyTick),
    ].sort((a, b) => a.tickId - b.tickId);
  const floorTickArrayAddress = deriveTickArray(address, t.floorTickArrayIndex);
  const topTickArrayAddress = deriveTickArray(address, t.topTickArrayIndex);
  const positionAddress = derivePosition(shape.nftMint);
  const bitmapExtensionAddress = deriveTickArrayBitmapExtension(address);
  let bitmapExtension: Buffer | null = null;
  if (shape.bitmapExtension) {
    // As a stranger leaves it: the pool's, and empty.
    const extension = blank("tickArrayBitmapExtension", 808);
    extension.pool = address;
    bitmapExtension = await encode("tickArrayBitmapExtension", extension);
  }
  return {
    address,
    pool,
    floorTickArrayAddress,
    floorTickArray: await tickArrayAccount(
      address,
      t.floorTickArrayIndex,
      inArray(t.floorTickArrayIndex, [floor])
    ),
    topTickArrayAddress,
    topTickArray: await tickArrayAccount(
      address,
      t.topTickArrayIndex,
      inArray(t.topTickArrayIndex, [top])
    ),
    positionAddress,
    position: await positionAccount(address, shape.nftMint, [
      {
        unlockedLiquidity: shape.liquidity,
        permanentLockedLiquidity: 0n,
        vestingLiquidity: 0n,
        releasedVestingLiquidity: 0n,
        feeGrowthCheckpointX: shape.fees.checkpointX,
        feeGrowthCheckpointY: shape.fees.checkpointY,
        feePendingX: shape.fees.pendingX,
        feePendingY: shape.fees.pendingY,
        tickLowerId: t.floorTick,
        tickUpperId: t.topTick,
      },
    ]),
    bitmapExtensionAddress,
    bitmapExtension,
  };
}

/** A chain that holds one made-up pool and what a read of it needs. */
function worldOf(shape: Shape, accounts: Accounts): World {
  const world = new World();
  world.set(shape.mint, TOKEN_PROGRAM_ID, Buffer.alloc(82));
  world.set(accounts.address, DLMM_PRO_PROGRAM_ID, accounts.pool);
  world.set(
    accounts.floorTickArrayAddress,
    DLMM_PRO_PROGRAM_ID,
    accounts.floorTickArray
  );
  world.set(
    accounts.topTickArrayAddress,
    DLMM_PRO_PROGRAM_ID,
    accounts.topTickArray
  );
  world.set(accounts.positionAddress, DLMM_PRO_PROGRAM_ID, accounts.position);
  if (accounts.bitmapExtension)
    world.set(
      accounts.bitmapExtensionAddress,
      DLMM_PRO_PROGRAM_ID,
      accounts.bitmapExtension
    );
  return world;
}

// ---------------------------------------------------------------- quotes

type Side = "buy" | "sell";

/** The SDK's own quote, the way its client makes one: it picks the tick arrays itself. */
async function sdkQuote(
  world: World,
  pool: PublicKey,
  side: Side,
  amount: bigint,
  hasReferral: boolean
): Promise<QuoteExactInResult> {
  const { quote } = await world.client.pool.quoteExactIn({
    pool,
    inputAmount: bn(amount),
    swapForY: side === "sell",
    hasReferral,
    swapper: null,
  });
  return quote;
}

/**
 * A quote as the files carry it. What the pool took is the amount less
 * `amountLeft`, and what the trader receives is `outAmount`: a Bench pool has
 * no transfer fee and no order, and takes its fee in SOL.
 */
function quoteJson(quote: QuoteExactInResult, amount: bigint) {
  check(
    quote.transferFeeIn.isZero() &&
      quote.transferFeeOut.isZero() &&
      quote.transferFeeExcludedOutAmount.eq(quote.outAmount) &&
      quote.limitOrderFee.isZero() &&
      !quote.feesOnTokenX &&
      big(quote.consumedInAmount) + big(quote.amountLeft) === amount,
    "a Bench pool has no transfer fee, no order and takes its fee in SOL"
  );
  return {
    amountLeft: quote.amountLeft.toString(),
    outAmount: quote.outAmount.toString(),
    mmFee: quote.mmFee.toString(),
    protocolFee: quote.protocolFee.toString(),
    hostFee: quote.hostFee.toString(),
    partnerFee: quote.partnerFee.toString(),
    nextSqrtPrice: quote.nextSqrtPrice.toString(),
    nextTickId: quote.nextTickId,
    nextLiquidity: quote.nextLiquidity.toString(),
  };
}

/** A trade as the files carry it: what the SDK quotes, or what it refuses with. */
async function trade(
  world: World,
  pool: PublicKey,
  side: Side,
  amount: bigint,
  hasReferral: boolean
) {
  const head = { amountIn: amount.toString(), referral: hasReferral };
  try {
    const quote = await sdkQuote(world, pool, side, amount, hasReferral);
    return { ...head, ...quoteJson(quote, amount) };
  } catch (error) {
    return { ...head, error: refusal(error) };
  }
}

/**
 * The most the pool takes in one trade, found by asking the SDK's quote and
 * nothing else: the largest amount it takes whole, up to the largest u64.
 * A sale is taken down to the floor. A buy is taken up to the top, which
 * only a pool with next to nothing in it can be bought up to.
 */
async function largestTrade(
  world: World,
  pool: PublicKey,
  side: Side
): Promise<bigint> {
  const takes = async (amount: bigint): Promise<boolean> => {
    try {
      return (
        await sdkQuote(world, pool, side, amount, false)
      ).amountLeft.isZero();
    } catch (error) {
      refusal(error);
      return false;
    }
  };
  let lo = 0n;
  let hi = U64_MAX;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (await takes(mid)) lo = mid;
    else hi = mid - 1n;
  }
  return lo;
}

/**
 * The SDK's quote of a sale into a buy order at the floor of a pool that
 * holds nothing else, as the pull leaves it for a moment: the pure function,
 * on a pool and a tick decoded by the SDK from made-up bytes.
 */
function quoteIntoOrder(t: Template, lamports: bigint, half: bigint) {
  const address = new PublicKey(
    crypto.createHash("sha256").update(`${SEED}: order pool`).digest()
  );
  const header = blank("pool", 648);
  header.tokenYMint = NATIVE_MINT;
  header.feeConfig.baseFee.baseFeeMode = FEE.baseFeeMode;
  header.feeConfig.baseFee.data = feeData(t.feeSqrtPriceStepBps);
  header.initSqrtPrice = bn(t.floorSqrtPrice);
  // Somewhere above the floor: 100 usable ticks up.
  const tick = t.floorTick + 100 * t.tickSpacing;
  header.sqrtPrice = getSqrtPriceFromTickId(tick);
  header.tickCurrentId = tick;
  header.tickSpacing = t.tickSpacing;
  header.tickArrayBitmap = bitmapWith([t.floorTickArrayIndex]);
  header.activationPoint = bn(ACTIVATION_POINT);
  header.activationType = 1;
  header.collectFeeMode = 1;
  header.poolType = 1;
  const order: Tick = {
    ...emptyTick(t.floorTick),
    refCount: 1n,
    limitOrderAskSide: 0,
    openOrderAmount: lamports,
  };
  const ticks = decodeTicksFromData(
    Buffer.concat([
      discriminatorOf("tickArray"),
      Buffer.alloc(56),
      tickBytes(order),
    ]),
    false
  );
  const quote = (amount: bigint) =>
    quoteExactIn({
      poolAddress: address,
      pool: header,
      poolActivation: null,
      tickArrays: [{ pool: address, tickIndex: t.floorTickArrayIndex, ticks }],
      bitmapExtension: null,
      inputAmount: bn(amount),
      swapForY: true,
      hasReferral: false,
      swapper: null,
      currentSlot: bn(CLOCK.slot),
      currentTimestamp: bn(CLOCK.timestamp),
      epoch: CLOCK.epoch,
      inputMint: null,
      outputMint: null,
    });
  // What fills the order: the most a sale of everything gets rid of.
  const all = quote(U64_MAX);
  const tokensThatFillTheOrder = all.consumedInAmount.toString();
  if (half === 0n) return { tokensThatFillTheOrder };
  const sold = quote(half);
  return {
    tokensThatFillTheOrder,
    saleOfHalf: {
      amountLeft: sold.amountLeft.toString(),
      nextSqrtPrice: sold.nextSqrtPrice.toString(),
      nextTickId: sold.nextTickId,
      nextLiquidity: sold.nextLiquidity.toString(),
    },
  };
}

// ------------------------------------------- the pool Bench creates

/**
 * An instruction as the interface file describes it: its 8-byte
 * discriminator and its accounts in order.
 */
function interfaceInstruction(name: string) {
  const found = (
    DlmmProIDL.instructions as unknown as {
      name: string;
      discriminator: number[];
      accounts: {
        name: string;
        writable?: boolean;
        signer?: boolean;
        optional?: boolean;
      }[];
    }[]
  ).find((entry) => entry.name === name);
  check(found !== undefined, `the interface file has no ${name}`);
  return found;
}

/** `initialize_launch_pool`, as the interface file describes it. */
function launchPoolInstruction() {
  return interfaceInstruction("initialize_launch_pool");
}

/**
 * The pool Bench's program creates for a token, a launch pool, as the SDK's
 * client creates one (`pool.initializeLaunchPool`) against a chain that
 * holds only a clock: the parameters as the SDK encodes them, the whole of
 * `initialize_launch_pool` (its data and its accounts in order), where the
 * pool is, and whether the SDK's own check takes the target.
 */
async function createdPool(t: Template, sample: Generator) {
  const world = new World();
  const mint = keyBefore(sample, NATIVE_MINT);
  // The two token accounts that prove the payer holds some of both tokens
  // (`user_token_x`, `user_token_y`). They are drawn where a dynamic config
  // and its pool creator authority were drawn before launch pools, so that
  // the keys the files carried then are still the same.
  const userTokenX = sample.key();
  const closedTo = sample.key();
  const userTokenY = sample.key();
  const payer = sample.key();
  world.set(mint, TOKEN_PROGRAM_ID, Buffer.alloc(82));
  const parameters = (targetIncreaseBps: bigint) => ({
    poolFees: {
      baseFeeParameter: {
        baseFeeMode: FEE.baseFeeMode,
        data: feeData(t.feeSqrtPriceStepBps),
      },
      dynamicFeeParameter: null,
    },
    tickSpacing: t.tickSpacing,
    collectFeeMode: 1,
    initialSqrtPrice: bn(t.floorSqrtPrice),
    activationType: 1,
    activationPoint: null,
    extensions: 2,
    poolActivation: benchAccess(closedTo, targetIncreaseBps),
  });
  const build = (targetIncreaseBps: bigint, access?: Access) =>
    world.client.pool.initializeLaunchPool({
      tokenXMint: mint,
      tokenYMint: NATIVE_MINT,
      creator: closedTo,
      payer,
      // Both named, and neither the payer's associated token account: the
      // SDK then has nothing to look up and puts nothing around the call.
      // Around an associated account it would create the account, wrap a
      // lamport into it and close it again.
      userTokenX,
      userTokenY,
      tokenXProgram: TOKEN_PROGRAM_ID,
      tokenYProgram: TOKEN_PROGRAM_ID,
      parameters: {
        ...parameters(targetIncreaseBps),
        ...(access ? { poolActivation: access } : {}),
      },
    });
  const built = await build(t.targetIncreaseBps);
  check(
    built.tx.instructions.length === 1 &&
      built.tx.instructions[0].programId.equals(DLMM_PRO_PROGRAM_ID),
    "the SDK built something other than DLMM Pro's one instruction"
  );
  const [instruction] = built.tx.instructions;
  const launchPool = launchPoolOf(mint, NATIVE_MINT);
  check(built.pool.equals(launchPool), "the SDK's client names another pool");

  // The instruction against the interface file: its discriminator, and each
  // account in the place the file gives it. An account the call leaves out
  // is DLMM Pro's own address, read-only: Anchor's way of saying "none".
  const described = launchPoolInstruction();
  check(
    hex(instruction.data.subarray(0, 8)) === hex(described.discriminator),
    "the SDK's instruction begins with another discriminator"
  );
  check(
    instruction.keys.length === described.accounts.length,
    "the SDK names other accounts than the interface file"
  );
  const expected: Record<string, PublicKey> = {
    pool: launchPool,
    token_x_mint: mint,
    token_y_mint: NATIVE_MINT,
    tick_array_bitmap_extension: DLMM_PRO_PROGRAM_ID,
    oracle: deriveOracle(launchPool),
    pool_authority: derivePoolAuthority(),
    reserve_x: deriveReserve(mint, launchPool),
    reserve_y: deriveReserve(NATIVE_MINT, launchPool),
    token_badge_x: DLMM_PRO_PROGRAM_ID,
    token_badge_y: DLMM_PRO_PROGRAM_ID,
    creator: closedTo,
    payer,
    token_x_program: TOKEN_PROGRAM_ID,
    token_y_program: TOKEN_PROGRAM_ID,
    system_program: SystemProgram.programId,
    user_token_x: userTokenX,
    user_token_y: userTokenY,
    program: DLMM_PRO_PROGRAM_ID,
  };
  // The one address the SDK leaves to Anchor: the app's file holds it to the
  // one in the SDK's own swap.
  const eventAuthorityAt = described.accounts.findIndex(
    (account) => account.name === "event_authority"
  );
  check(eventAuthorityAt !== -1, "the instruction names no event authority");
  const eventAuthority = instruction.keys[eventAuthorityAt].pubkey;
  const instructionAccounts = instruction.keys.map((key, i) => {
    const { name, optional, signer, writable } = described.accounts[i];
    check(
      i === eventAuthorityAt ||
        (expected[name] !== undefined && key.pubkey.equals(expected[name])),
      `the SDK names another account as ${name}`
    );
    const leftOut = optional === true && key.pubkey.equals(DLMM_PRO_PROGRAM_ID);
    check(
      key.isSigner === (signer ?? false) &&
        key.isWritable === (leftOut ? false : (writable ?? false)),
      `the SDK gives ${name} another role than the interface file`
    );
    return {
      name,
      address: key.pubkey.toBase58(),
      writable: key.isWritable,
      signer: key.isSigner,
    };
  });
  // Nobody signs but the payer, and the two proofs are only read.
  check(
    instructionAccounts
      .filter((account) => account.signer)
      .map((account) => account.name)
      .join(" ") === "payer" &&
      instructionAccounts
        .filter((account) => account.writable)
        .map((account) => account.name)
        .join(" ") === "pool oracle reserve_x reserve_y payer",
    "the instruction's signers or the accounts it writes aren't the expected"
  );
  // Where the second slot keeps "the target is reached": the SDK's check of
  // a new pool reads the slot's first byte as that flag and the six after
  // it as padding, and refuses each if it isn't 0.
  for (let byte = 0; byte < 7; byte++) {
    const access = benchAccess(closedTo, t.targetIncreaseBps);
    access.activations[1].data[byte] = 1;
    let said = "";
    try {
      await build(t.targetIncreaseBps, access);
    } catch (error) {
      check(refusal(error) === "InvalidParameters", "another refusal");
      said = (error as Error).message;
    }
    check(
      byte === 0 ? /isReachTarget/.test(said) : /padding/.test(said),
      `the SDK reads byte ${byte} of a bonding-curve slot as something else: "${said}"`
    );
  }
  // The highest target the SDK's check takes: found by asking it.
  const takes = async (target: bigint): Promise<boolean> => {
    try {
      await build(target);
      return true;
    } catch (error) {
      check(refusal(error) === "InvalidParameters", "another refusal");
      return false;
    }
  };
  let lo = t.targetIncreaseBps;
  let hi = t.targetIncreaseBps + 1_000_000n;
  check(!(await takes(hi)), "the SDK takes any target");
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    if (await takes(mid)) lo = mid;
    else hi = mid - 1n;
  }
  const curve = bondingCurveActivationParameters({
    targetIncreaseBps: bn(t.targetIncreaseBps),
  });
  // `initialize_launch_pool`: its 8-byte discriminator, then the parameters.
  const instructionData = hex(instruction.data);

  // The same pool through Bench's config, as the SDK's client creates it
  // (`pool.initializePoolWithDynamicConfig`): the way Bench's program
  // creates every pool since 2026-12-10. The program's PDA is the config's
  // pool creator authority and signs; the parameters are the launch pool's,
  // byte for byte.
  const viaConfig = await world.client.pool.initializePoolWithDynamicConfig({
    config: BENCH_CONFIG,
    poolCreatorAuthority: BENCH_POOL_CREATOR,
    tokenXMint: mint,
    tokenYMint: NATIVE_MINT,
    creator: closedTo,
    payer,
    tokenXProgram: TOKEN_PROGRAM_ID,
    tokenYProgram: TOKEN_PROGRAM_ID,
    parameters: parameters(t.targetIncreaseBps),
  });
  check(
    viaConfig.tx.instructions.length === 1 &&
      viaConfig.tx.instructions[0].programId.equals(DLMM_PRO_PROGRAM_ID),
    "the SDK built something other than DLMM Pro's one instruction for the pool through the config"
  );
  const [configInstruction] = viaConfig.tx.instructions;
  const configPool = derivePool(BENCH_CONFIG, mint, NATIVE_MINT);
  check(
    configPool.equals(derivePool(BENCH_CONFIG, NATIVE_MINT, mint)),
    "the config pool's address depends on the order of the mints"
  );
  check(
    viaConfig.pool.equals(configPool),
    "the SDK's client names another pool through the config"
  );
  const configDescribed = interfaceInstruction(
    "initialize_pool_with_dynamic_config"
  );
  check(
    hex(configInstruction.data.subarray(0, 8)) ===
      hex(configDescribed.discriminator),
    "the SDK's config instruction begins with another discriminator"
  );
  check(
    hex(configInstruction.data.subarray(8)) ===
      hex(instruction.data.subarray(8)),
    "the parameters through the config aren't the launch pool's"
  );
  check(
    configInstruction.keys.length === configDescribed.accounts.length,
    "the SDK names other accounts than the interface file for the config pool"
  );
  const configExpected: Record<string, PublicKey> = {
    pool: configPool,
    token_x_mint: mint,
    token_y_mint: NATIVE_MINT,
    config: BENCH_CONFIG,
    tick_array_bitmap_extension: DLMM_PRO_PROGRAM_ID,
    oracle: deriveOracle(configPool),
    pool_authority: derivePoolAuthority(),
    reserve_x: deriveReserve(mint, configPool),
    reserve_y: deriveReserve(NATIVE_MINT, configPool),
    token_badge_x: DLMM_PRO_PROGRAM_ID,
    token_badge_y: DLMM_PRO_PROGRAM_ID,
    creator: closedTo,
    payer,
    pool_creator_authority: BENCH_POOL_CREATOR,
    token_x_program: TOKEN_PROGRAM_ID,
    token_y_program: TOKEN_PROGRAM_ID,
    system_program: SystemProgram.programId,
    event_authority: eventAuthority,
    program: DLMM_PRO_PROGRAM_ID,
  };
  const configInstructionAccounts = configInstruction.keys.map((key, i) => {
    const { name, optional, signer, writable } = configDescribed.accounts[i];
    check(
      configExpected[name] !== undefined &&
        key.pubkey.equals(configExpected[name]),
      `the SDK names another account as ${name} in the config pool's instruction`
    );
    const leftOut = optional === true && key.pubkey.equals(DLMM_PRO_PROGRAM_ID);
    check(
      key.isSigner === (signer ?? false) &&
        key.isWritable === (leftOut ? false : (writable ?? false)),
      `the SDK gives ${name} another role than the interface file in the config pool's instruction`
    );
    return {
      name,
      address: key.pubkey.toBase58(),
      writable: key.isWritable,
      signer: key.isSigner,
    };
  });
  // The payer and the config's pool creator authority sign, and nothing is
  // written but what the launch pool's instruction writes.
  check(
    configInstructionAccounts
      .filter((account) => account.signer)
      .map((account) => account.name)
      .join(" ") === "payer pool_creator_authority" &&
      configInstructionAccounts
        .filter((account) => account.writable)
        .map((account) => account.name)
        .join(" ") === "pool oracle reserve_x reserve_y payer",
    "the config instruction's signers or the accounts it writes aren't the expected"
  );
  return {
    template: t,
    mint,
    closedTo,
    payer,
    userTokenX,
    userTokenY,
    launchPool,
    eventAuthority,
    instructionData,
    instructionAccounts,
    /** The pool as the program's file carries it. */
    json: {
      tickSpacing: t.tickSpacing,
      floorTick: t.floorTick,
      floorSqrtPrice: t.floorSqrtPrice.toString(),
      topTick: t.topTick,
      topSqrtPrice: t.topSqrtPrice.toString(),
      targetIncreaseBps: t.targetIncreaseBps.toString(),
      highestTargetTheSdkTakes: lo.toString(),
      feeSqrtPriceStepBps: t.feeSqrtPriceStepBps,
      closedTo: closedTo.toBase58(),
      baseFeeMode: FEE.baseFeeMode,
      baseFeeData: hex(feeData(t.feeSqrtPriceStepBps)),
      openActivationMode: openActivationParameters().activationMode,
      openActivationData: hex(openActivationParameters().data),
      bondingCurveActivationMode: curve.activationMode,
      bondingCurveActivationData: hex(curve.data),
      instructionData,
      mint: mint.toBase58(),
      payer: payer.toBase58(),
      userTokenX: userTokenX.toBase58(),
      userTokenY: userTokenY.toBase58(),
      launchPool: launchPool.toBase58(),
      instructionAccounts,
      config: BENCH_CONFIG.toBase58(),
      poolCreatorAuthority: BENCH_POOL_CREATOR.toBase58(),
      configPool: configPool.toBase58(),
      configInstructionData: hex(configInstruction.data),
      configInstructionAccounts,
    },
  };
}
type CreatedPool = Awaited<ReturnType<typeof createdPool>>;

/** The two planned pools, as the SDK's client creates them. */
async function createdPools(): Promise<CreatedPool[]> {
  const sample = generator("pool parameters");
  return [
    await createdPool(PLANNED[0], sample),
    await createdPool(PLANNED[1], sample),
  ];
}

/**
 * Launch pools by the SDK (`deriveLaunchPool`), for a token's mint on
 * either side of the other mint: of wrapped SOL in the first four, of any
 * mint in the rest.
 */
function launchPoolPairs() {
  const rng = generator("launch pool addresses");
  const pairs = [];
  for (let i = 0; i < 6; i++) {
    const mintX =
      i % 2 === 0 ? keyBefore(rng, NATIVE_MINT) : keyAfter(rng, NATIVE_MINT);
    const mintY = i < 4 ? NATIVE_MINT : rng.key();
    pairs.push({
      mintX,
      mintY,
      /** Whether the token's mint sorts before the other mint, as bytes. */
      before: mintX.toBuffer().compare(mintY.toBuffer()) < 0,
      pool: launchPoolOf(mintX, mintY),
    });
  }
  return pairs;
}

// ----------------------------------------------------- the program's file

function rustFile(
  interfaceFileSha256: string,
  templates: { note: string; template: Template }[],
  ticks: number[],
  created: CreatedPool[]
) {
  const steps = [
    PLANNED[0].feeSqrtPriceStepBps,
    PLANNED[1].feeSqrtPriceStepBps,
    15_970,
    22_803,
    1,
    0xffff_ffff,
  ];
  return {
    about:
      "Vectors for the program's port of Meteora DLMM Pro's price grid and of what Bench's template takes from it (anchor/programs/bench/src/instructions/dlmm/math.rs). Every value is worked out by Meteora's SDK, or from its values with the formula named here. Numbers that don't fit a double are decimal strings; bytes are hex. tickPrices: the SDK's getSqrtPriceFromTickId, a Q64.64 sqrt price (lamports per base unit). tickArrayIndexes: the SDK's tickIndexFromId, the tick array a tick is in (128 usable ticks to an array). templates: Bench's template for a starting market cap and a tick spacing. exactSqrtPrice is floor(sqrt(startingMarketCap * 2^128 / supply)), the price DAMM v2's template starts at; exactTick the SDK's tickIdFromSqrtPrice of it; floorTick the usable tick nearest to exactTick, the lower one where two are as near; floorRule says the same without a logarithm (lowestExactSqrtPrice <= exactSqrtPrice < firstSqrtPriceAbove); topTick is floor(443636 / tickSpacing) * tickSpacing; snappedStartingMarketCap is floorSqrtPrice^2 * supply >> 128; targetIncreaseBps is topSqrtPrice * 10000 / floorSqrtPrice, rounded down; feeSqrtPriceStepBps is the largest step with (10000 + 19 * step)^2 * snappedStartingMarketCap <= 98240 SOL * 10^8, in lamports; launchLiquidity is the SDK's getLiquidityFromAmounts for the whole supply, tokens only, from the floor to the top at the floor's price; guardLiquidity is the same for constants.launchGuardTokens, the base units the launch's first step offers for the position and its second step takes out again (the program's LAUNCH_GUARD_TOKENS); guardTokensIn is what an add of that liquidity takes and guardTokensOut what its removal gives back (the SDK's getAmountsFromLiquidity, which rounds a deposit up and, with the liquidity negative, a withdrawal down); launchLiquidityAfterGuard is launchLiquidity for the supply less the difference of those two, which stays in the pool: what the second step's add makes, and launchTokensIn the tokens that add takes (rounded up; the rest stays in the token's vault). pools: for the two planned templates, the pool Bench creates, as the SDK's client creates one, first as Bench created it before it had a config, a launch pool (pool.initializeLaunchPool): the 31 fee bytes (encodeMarketCapSchedulerBaseFeeData), the two activation slots' 15 bytes, and the whole of initialize_launch_pool for the pool of mint and wrapped SOL whose creator is closedTo, the one address its access rule lets add and remove liquidity: instructionData (8 bytes of discriminator, then the parameters) and instructionAccounts, its accounts in order under the interface file's names. An account the call leaves out is DLMM Pro's own address, read-only. Only payer signs; userTokenX and userTokenY are the payer's two token accounts that prove it holds some of both tokens, named to the SDK so that it builds this one instruction and nothing around it. launchPool is where the pool is (deriveLaunchPool); highestTargetTheSdkTakes is the highest target the SDK's own check lets through. Then the same pool through Bench's config, as Bench creates every pool since 2026-12-10 (pool.initializePoolWithDynamicConfig): config is Bench's (deriveDynamicConfig of poolCreatorAuthority, the program's PDA of the seed dlmm_pool_creator, and constants.benchConfigIndex; the script holds it to the address Meteora gave it); configPool is where that pool is (derivePool); configInstructionData and configInstructionAccounts are the whole of initialize_pool_with_dynamic_config, whose parameters are the launch pool's byte for byte; payer and poolCreatorAuthority sign. constants.poolTypeDynamic is the SDK's PoolType.Dynamic, the pool_type of a pool through a dynamic config. launchPoolAddresses: deriveLaunchPool for a mint and wrapped SOL, for mints that sort before wrapped SOL as bytes, as every Bench mint does, and after it; each is the program address of constants.launchPoolSeed, the larger of the two mints and the smaller, under DLMM Pro, which the script checks. constants.poolTypeLaunchPool is the SDK's PoolType.LaunchPool, its name for the pool_type of a launch pool's account. feeData: the SDK's 31 fee bytes for other steps. orderCapacities: for a buy order of orderLamports at the floor, capacity is orderLamports * 2^128 / floorSqrtPrice^2, rounded down, and halfCapacity half of that, rounded down, which is what a pull sells into its own order; sdk says what the SDK's quote makes of such an order alone in a pool: the tokens that fill it, and where a sale of halfCapacity ends. positionLamports: the SOL (lamports) a removal of a whole position from the floor to the top pays when the pool stands at tick and sqrtPrice, by the SDK's getAmountsFromLiquidity with the liquidity negative, which rounds down; at the top's tick and beyond it pays the whole range, and refused names the SDK's error where the amount doesn't fit 64 bits. tokenOnlyLiquidity: the liquidity that tokens base units make from the floor to the top with the pool on its floor, tokens only, by the SDK's getLiquidityFromAmounts; refused names the SDK's error where they are too few to make any. Written by spike/scripts/22-dlmm-vectors.ts; regenerate by running it in spike/.",
    sdk: `@meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`,
    interfaceFileSha256,
    program: DLMM_PRO_PROGRAM_ID.toBase58(),
    constants: {
      supply: SUPPLY.toString(),
      launchGuardTokens: LAUNCH_GUARD_TOKENS.toString(),
      minTickId: MIN_TICK_ID,
      maxTickId: MAX_TICK_ID,
      minSqrtPrice: MIN_SQRT_PRICE.toString(),
      maxSqrtPrice: MAX_SQRT_PRICE.toString(),
      maxTicksPerArray: MAX_TICKS_PER_ARRAY,
      bitmapSize: BITMAP_SIZE,
      maxTickSpacing: MAX_TICK_SPACING,
      maxBasisPoint: MAX_BASIS_POINT,
      feeDenominator: FEE_DENOMINATOR.toString(),
      minFeeNumerator: MIN_FEE_NUMERATOR.toString(),
      maxFeeNumerator: MAX_FEE_NUMERATOR.toString(),
      feeFloorMarketCap: FEE_FLOOR_MARKET_CAP.toString(),
      launchPoolSeed: LAUNCH_POOL_SEED,
      poolTypeLaunchPool: PoolType.LaunchPool,
      poolTypeDynamic: PoolType.Dynamic,
      benchConfigIndex: BENCH_CONFIG_INDEX,
    },
    tickPrices: tickPrices(ticks),
    tickArrayIndexes: tickArrayIndexes(templates.map((t) => t.template)),
    templates: templates.map((t) => templateJson(t.note, t.template)),
    pools: created.map((pool) => pool.json),
    // The program pairs a token with wrapped SOL only.
    launchPoolAddresses: launchPoolPairs()
      .filter((pair) => pair.mintY.equals(NATIVE_MINT))
      .map((pair) => ({
        note: pair.before
          ? "the mint sorts before wrapped SOL, as every Bench mint does: the seeds are constants.launchPoolSeed, wrapped SOL, the mint"
          : "the mint sorts after wrapped SOL: the seeds are constants.launchPoolSeed, the mint, wrapped SOL",
        mint: pair.mintX.toBase58(),
        mintSortsBeforeWrappedSol: pair.before,
        pool: pair.pool.toBase58(),
      })),
    feeData: steps.map((sqrtPriceStepBps) => ({
      baseFeeMode: FEE.baseFeeMode,
      cliffFeeNumerator: FEE.cliffFeeNumerator.toString(),
      reductionFactor: FEE.reductionFactor.toString(),
      sqrtPriceStepBps,
      schedulerExpirationDuration: FEE.schedulerExpirationDuration,
      numberOfPeriod: FEE.numberOfPeriod,
      data: hex(feeData(sqrtPriceStepBps)),
    })),
    orderCapacities: orderCapacities(),
    positionLamports: positionLamports(),
    tokenOnlyLiquidity: tokenOnlyLiquidity(),
  };
}

// ------------------------------------------------------- the app's file

/** The SDK's decoded accounts as the files carry them: numbers as text, keys in base58, bytes as hex. */
function plain(value: unknown): unknown {
  if (BN.isBN(value)) return value.toString(10);
  // A key, whichever copy of web3.js made it (Anchor brings its own).
  const key = value as { toBase58?: () => string } | null;
  if (key !== null && typeof key === "object" && key.toBase58)
    return key.toBase58();
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return hex(value);
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "number")) return hex(value);
    if (value.every((item) => BN.isBN(item)))
      return value.map((item) => item.toString(10)).join(" ");
    return value.map(plain);
  }
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, plain(item)])
    );
  return value;
}

/**
 * The tick a price is in, by the SDK, for prices on, just below and just
 * above ticks and for prices anywhere. The app finds it by searching its own
 * tick prices, which is the same only if the SDK's answer is always the
 * highest tick whose price is no higher: checked here for every one.
 */
function priceTicks(ticks: number[], templates: Template[]) {
  const min = big(MIN_SQRT_PRICE);
  const max = big(MAX_SQRT_PRICE);
  const prices = new Set<bigint>([min, min + 1n, max - 1n, max]);
  const add = (price: bigint) => {
    if (price >= min && price <= max) prices.add(price);
  };
  ticks.forEach((tick, i) => {
    const planned = PLANNED.some(
      (t) => Math.abs(tick - t.floorTick) <= t.tickSpacing || tick === t.topTick
    );
    if (i % 8 !== 0 && !planned) return;
    const price = big(getSqrtPriceFromTickId(tick));
    add(price - 1n);
    add(price);
    add(price + 1n);
  });
  for (const t of templates) add(t.exactSqrtPrice);
  const rng = generator("price ticks");
  for (let i = 0; i < 150; i++) {
    // Of every size from the lowest price to the highest.
    const size = rng.int(33, 96);
    add((1n << BigInt(size - 1)) | rng.bits(size - 1));
  }
  return [...prices]
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((price) => {
      const tick = tickIdFromSqrtPrice(bn(price));
      check(
        big(getSqrtPriceFromTickId(tick)) <= price &&
          (tick === MAX_TICK_ID ||
            big(getSqrtPriceFromTickId(tick + 1)) > price),
        `the SDK's tick of ${price} isn't the highest one at or below it`
      );
      return { sqrtPrice: price.toString(), tick };
    });
}

function addressVectors(eventAuthority: PublicKey) {
  const rng = generator("addresses");
  const sets = [];
  for (let i = 0; i < 6; i++) {
    const config = rng.key();
    const mintX =
      i % 2 === 0 ? keyBefore(rng, NATIVE_MINT) : keyAfter(rng, NATIVE_MINT);
    const mintY = i < 4 ? NATIVE_MINT : rng.key();
    const nftMint = rng.key();
    const owner = rng.key();
    const pool = derivePool(config, mintX, mintY);
    check(
      pool.equals(derivePool(config, mintY, mintX)),
      "the pool's address depends on the order of the mints"
    );
    sets.push({
      note:
        mintX.toBuffer().compare(mintY.toBuffer()) < 0
          ? "the token's mint sorts before the other mint, as every Bench mint does before wrapped SOL"
          : "the token's mint sorts after the other mint",
      config: config.toBase58(),
      mintX: mintX.toBase58(),
      mintY: mintY.toBase58(),
      pool: pool.toBase58(),
      reserveX: deriveReserve(mintX, pool).toBase58(),
      reserveY: deriveReserve(mintY, pool).toBase58(),
      oracle: deriveOracle(pool).toBase58(),
      bitmapExtension: deriveTickArrayBitmapExtension(pool).toBase58(),
      tickArrays: [-512, -109, -14, -7, -1, 0, 1, 54, 108, 511].map(
        (index) => ({
          index,
          address: deriveTickArray(pool, index).toBase58(),
        })
      ),
      nftMint: nftMint.toBase58(),
      owner: owner.toBase58(),
      position: derivePosition(nftMint).toBase58(),
      limitOrder: deriveLimitOrder(nftMint).toBase58(),
      nftAccount: findNftAccount(nftMint, owner).toBase58(),
    });
  }
  return {
    poolAuthority: derivePoolAuthority().toBase58(),
    eventAuthority: eventAuthority.toBase58(),
    sets,
    // Launch pools, which no config is part of, and what belongs to each.
    launchPoolSets: launchPoolPairs().map(({ mintX, mintY, before, pool }) => ({
      note: before
        ? "the token's mint sorts before the other mint, as every Bench mint does before wrapped SOL: the other mint is the first of the two in the seeds"
        : "the token's mint sorts after the other mint: it is the first of the two in the seeds",
      mintX: mintX.toBase58(),
      mintY: mintY.toBase58(),
      pool: pool.toBase58(),
      reserveX: deriveReserve(mintX, pool).toBase58(),
      reserveY: deriveReserve(mintY, pool).toBase58(),
      oracle: deriveOracle(pool).toBase58(),
      bitmapExtension: deriveTickArrayBitmapExtension(pool).toBase58(),
    })),
  };
}

const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

/** The lowest sqrt price at which fee step `k` of a schedule has begun. */
function stepEdge(init: bigint, stepBps: number, k: number): bigint {
  return init + ceilDiv(BigInt(k) * BigInt(stepBps) * init, 10_000n);
}

/**
 * The SDK's fee at a price, for Bench's schedules and for others: each
 * schedule (its 31 bytes), the price it starts from and when its pool was
 * created, then the fee at prices and at times.
 */
function feeNumeratorVectors() {
  const rng = generator("fee numerators");
  const schedule = (note: string, data: number[], init: bigint) => {
    const points: Record<string, string>[] = [];
    const at = (
      what: string,
      price: bigint,
      currentPoint: bigint = CLOCK.timestamp
    ) =>
      points.push({
        note: what,
        sqrtPrice: price.toString(),
        currentPoint: currentPoint.toString(),
        feeNumerator: getBaseFeeNumerator(
          { baseFeeMode: FEE.baseFeeMode, data },
          bn(currentPoint),
          bn(ACTIVATION_POINT),
          bn(init),
          bn(price)
        ).toString(),
      });
    return {
      at,
      json: () => ({
        note,
        data: hex(data),
        initSqrtPrice: init.toString(),
        activationPoint: ACTIVATION_POINT.toString(),
        points,
      }),
    };
  };
  const out = [];
  for (const t of [...PLANNED, template(SOL / 10n, 32)]) {
    const init = t.floorSqrtPrice;
    const step = t.feeSqrtPriceStepBps;
    const s = schedule(
      `Bench's schedule for a start of ${t.startingMarketCap} lamports at tick spacing ${t.tickSpacing}`,
      feeData(step),
      init
    );
    s.at("the lowest price there is", big(MIN_SQRT_PRICE));
    s.at("one below the start", init - 1n);
    s.at("the start", init);
    s.at("one above the start", init + 1n);
    for (let k = 1; k <= 21; k++) {
      const edge = stepEdge(init, step, k);
      if (edge > big(MAX_SQRT_PRICE)) break;
      s.at(`one below where step ${k} begins`, edge - 1n);
      s.at(`where step ${k} begins`, edge);
    }
    s.at("the highest price there is", big(MAX_SQRT_PRICE));
    for (let i = 0; i < 12; i++)
      s.at("a price above the start", init + rng.upTo(init << 12n));
    // The clock. A Bench pool's schedule runs 2^32 - 1 seconds from the
    // second the pool was created, so the last two can't be met.
    const second = stepEdge(init, step, 2);
    s.at(
      "in step 2, the second the pool was created",
      second,
      ACTIVATION_POINT
    );
    s.at(
      "in step 2, the schedule's last second",
      second,
      ACTIVATION_POINT + 0xffff_ffffn
    );
    s.at(
      "in step 2, a second after the schedule ended",
      second,
      ACTIVATION_POINT + 0x1_0000_0000n
    );
    s.at(
      "in step 2, a second before the pool was created",
      second,
      ACTIVATION_POINT - 1n
    );
    out.push(s.json());
  }
  // Other linear schedules, anywhere.
  for (let i = 0; i < 12; i++) {
    const numberOfPeriod = rng.int(1, 200);
    const reductionFactor = rng.upTo(4_000_000n);
    const cliffFeeNumerator =
      BigInt(numberOfPeriod) * reductionFactor + rng.upTo(50_000_000n);
    const sqrtPriceStepBps = Number(rng.upTo(60_000n));
    const expires = i % 3 === 0 ? rng.int(3_601, 100_000) : 0xffff_ffff;
    const init = big(MIN_SQRT_PRICE) + rng.upTo(1n << BigInt(rng.int(34, 90)));
    const s = schedule(
      `another schedule: ${numberOfPeriod} steps of ${sqrtPriceStepBps} basis points, ending after ${expires} seconds`,
      encodeMarketCapSchedulerBaseFeeData({
        cliffFeeNumerator: bn(cliffFeeNumerator),
        reductionFactor: bn(reductionFactor),
        sqrtPriceStepBps,
        schedulerExpirationDuration: expires,
        numberOfPeriod,
      }),
      init
    );
    s.at("below the start", init - rng.upTo(init / 2n));
    for (let j = 0; j < 4; j++)
      s.at(
        "above the start",
        init + rng.upTo(init * BigInt(rng.int(1, 40 * numberOfPeriod)))
      );
    s.at(
      "above the start, the schedule's last second",
      init + rng.upTo(init * 40n),
      ACTIVATION_POINT + BigInt(expires)
    );
    s.at(
      "above the start, a second after the schedule ended",
      init + rng.upTo(init * 40n),
      ACTIVATION_POINT + BigInt(expires) + 1n
    );
    out.push(s.json());
  }
  return out;
}

/** The 31 fee bytes the SDK writes, for Bench's schedules and for others. */
function feeDataVectors() {
  const rng = generator("fee data");
  const out: Record<string, unknown>[] = [];
  const add = (params: {
    cliffFeeNumerator: bigint;
    reductionFactor: bigint;
    sqrtPriceStepBps: number;
    schedulerExpirationDuration: number;
    numberOfPeriod: number;
  }) =>
    out.push({
      cliffFeeNumerator: params.cliffFeeNumerator.toString(),
      reductionFactor: params.reductionFactor.toString(),
      sqrtPriceStepBps: params.sqrtPriceStepBps,
      schedulerExpirationDuration: params.schedulerExpirationDuration,
      numberOfPeriod: params.numberOfPeriod,
      data: hex(
        encodeMarketCapSchedulerBaseFeeData({
          cliffFeeNumerator: bn(params.cliffFeeNumerator),
          reductionFactor: bn(params.reductionFactor),
          sqrtPriceStepBps: params.sqrtPriceStepBps,
          schedulerExpirationDuration: params.schedulerExpirationDuration,
          numberOfPeriod: params.numberOfPeriod,
        })
      ),
    });
  for (const step of [
    PLANNED[0].feeSqrtPriceStepBps,
    PLANNED[1].feeSqrtPriceStepBps,
    15_970,
    22_803,
    1,
    0xffff_ffff,
  ])
    add({ ...FEE, sqrtPriceStepBps: step });
  add({
    cliffFeeNumerator: 0n,
    reductionFactor: 0n,
    sqrtPriceStepBps: 0,
    schedulerExpirationDuration: 0,
    numberOfPeriod: 0,
  });
  add({
    cliffFeeNumerator: U64_MAX,
    reductionFactor: U64_MAX,
    sqrtPriceStepBps: 0xffff_ffff,
    schedulerExpirationDuration: 0xffff_ffff,
    numberOfPeriod: 0xffff,
  });
  for (let i = 0; i < 20; i++)
    add({
      cliffFeeNumerator: rng.bits(64),
      reductionFactor: rng.bits(64),
      sqrtPriceStepBps: Number(rng.bits(32)),
      schedulerExpirationDuration: Number(rng.bits(32)),
      numberOfPeriod: Number(rng.bits(16)),
    });
  return out;
}

/**
 * Anchor's tag in front of an event a program hands to itself
 * (anchor-lang's `EVENT_IX_TAG_LE`): the u64 0x1d9acb512ea545e4, low byte
 * first. That number is the first 8 bytes of sha256("anchor:event").
 */
const EVENT_TAG = le(0x1d9acb512ea545e4n, 8);
check(
  Buffer.from(EVENT_TAG)
    .reverse()
    .equals(
      crypto.createHash("sha256").update("anchor:event").digest().subarray(0, 8)
    ),
  "Anchor's event tag"
);

/** Accounts with something else in every field, and what the SDK reads from them. */
async function layoutVectors() {
  const rng = generator("layouts");
  const randomTick = (tickId: number): Tick => ({
    sqrtPrice: rng.bits(128),
    liquidityNet: rng.bits(127) - (1n << 126n),
    liquidityGross: rng.bits(128),
    feeGrowthOutsideX: rng.bits(128),
    feeGrowthOutsideY: rng.bits(128),
    refCount: rng.bits(64),
    tickId,
    limitOrderAskSide: rng.int(0, 1),
    openOrderAmount: rng.bits(64),
    totalProcessingOrderAmount: rng.bits(64),
    processedOrderRemainingAmount: rng.bits(64),
    orderAge: rng.bits(64),
    fulfilledOrderAmountX: rng.bits(64),
    fulfilledOrderAmountY: rng.bits(64),
    limitOrderFeeAskSide: rng.bits(64),
    limitOrderFeeBidSide: rng.bits(64),
  });
  const randomSlot = (): Slot => ({
    unlockedLiquidity: rng.bits(128),
    permanentLockedLiquidity: rng.bits(128),
    vestingLiquidity: rng.bits(128),
    releasedVestingLiquidity: rng.bits(128),
    feeGrowthCheckpointX: rng.bits(128),
    feeGrowthCheckpointY: rng.bits(128),
    feePendingX: rng.bits(64),
    feePendingY: rng.bits(64),
    tickLowerId: rng.int(MIN_TICK_ID, 0),
    tickUpperId: rng.int(1, MAX_TICK_ID),
  });
  const randomAccess = (reached: boolean): Access => ({
    whitelistedSwap: rng.key(),
    whitelistedAddLiquidity: rng.key(),
    whitelistedRemoveLiquidity: rng.key(),
    activations: benchAccess(PublicKey.default, rng.bits(64), reached)
      .activations,
  });
  const randomPoolHeader = (extensions: number): Decoded => {
    const pool = blank("pool", 648);
    pool.tokenXMint = rng.key();
    pool.tokenYMint = rng.key();
    pool.reserveX = rng.key();
    pool.reserveY = rng.key();
    pool.creator = rng.key();
    pool.feeConfig.baseFee.baseFeeMode = rng.int(0, 4);
    pool.feeConfig.baseFee.data = [...rng.bytes(31)];
    const dynamic = pool.feeConfig.dynamicFee;
    dynamic.maxVolatilityAccumulator = Number(rng.bits(32));
    dynamic.variableFeeControl = Number(rng.bits(32));
    dynamic.filterPeriod = Number(rng.bits(16));
    dynamic.decayPeriod = Number(rng.bits(16));
    dynamic.reductionFactor = Number(rng.bits(16));
    dynamic.minDeltaTickForSignificantSwap = Number(rng.bits(16));
    dynamic.initialized = rng.int(0, 1);
    pool.variableFee.sqrtPriceReference = bn(rng.bits(128));
    pool.variableFee.lastSignificantSwapTimestamp = bn(rng.bits(64));
    pool.variableFee.lastReferenceTimestamp = bn(rng.bits(64));
    pool.variableFee.volatilityAccumulator = Number(rng.bits(32));
    pool.variableFee.volatilityReference = Number(rng.bits(32));
    pool.poolPartner.partner = rng.key();
    pool.poolPartner.pendingFeeX = bn(rng.bits(64));
    pool.poolPartner.pendingFeeY = bn(rng.bits(64));
    pool.liquidity = bn(rng.bits(128));
    pool.initSqrtPrice = bn(rng.bits(128));
    pool.sqrtPrice = bn(rng.bits(128));
    pool.feeGrowthGlobalX = bn(rng.bits(128));
    pool.feeGrowthGlobalY = bn(rng.bits(128));
    pool.tickArrayBitmap = Array.from({ length: 16 }, () => bn(rng.bits(64)));
    pool.activationPoint = bn(rng.bits(64));
    pool.protocolFeeX = bn(rng.bits(64));
    pool.protocolFeeY = bn(rng.bits(64));
    pool.tickCurrentId = rng.int(MIN_TICK_ID, MAX_TICK_ID);
    pool.tickSpacing = rng.int(1, MAX_TICK_SPACING);
    pool.poolStatus = Number(rng.bits(16));
    pool.partnerFeeBps = Number(rng.bits(16));
    pool.poolType = rng.int(0, 2);
    pool.tokenXFlag = rng.int(0, 1);
    pool.tokenYFlag = rng.int(0, 1);
    pool.activationType = rng.int(0, 1);
    pool.collectFeeMode = rng.int(0, 1);
    pool.extensions = extensions;
    pool.isBitmapExtensionInitialized = rng.int(0, 1);
    return pool;
  };

  const pools = [];
  const kinds: [string, number, boolean][] = [
    ["only the access rule, as a Bench pool has", 2, false],
    ["only the access rule, its target reached", 2, true],
    ["nothing after the header", 0, false],
    ["rewards (352 bytes), then the access rule", 3, false],
    ["rewards only", 1, false],
  ];
  for (const [note, extensions, reached] of kinds) {
    const header = randomPoolHeader(extensions);
    const access = extensions & 2 ? randomAccess(reached) : null;
    const parts = [await encode("pool", header)];
    // The rewards come first where a pool has both: 2 of 176 bytes each.
    if (extensions & 1) parts.push(rng.bytes(352));
    if (access) parts.push(accessBytes(access));
    const data = Buffer.concat(parts);
    const read = decodePoolExtensionsFromData(data);
    check(
      (read.activation === undefined) === (access === null),
      "the SDK finds another access rule"
    );
    if (access && read.activation)
      check(
        hex(accessBytes(read.activation as Access)) ===
          hex(accessBytes(access)),
        "the SDK reads another access rule"
      );
    pools.push({
      note,
      data: base64(data),
      header: plain(CODER.accounts.decode("pool", data)),
      ...(access
        ? {
            activation: {
              ...(plain(read.activation) as object),
              // The second slot's own bytes: one byte for "reached", six
              // of padding, the target as a u64. The SDK keeps that
              // decoder to itself; its encoder wrote the target, and its
              // check of a new pool reads the first byte (poolParameters).
              targetReached: reached,
              targetIncreaseBps: Buffer.from(access.activations[1].data)
                .readBigUInt64LE(7)
                .toString(),
            },
          }
        : {}),
    });
  }

  const tickArrays = [];
  for (const count of [0, 1, 3]) {
    const pool = rng.key();
    const index = rng.int(-BITMAP_SIZE, BITMAP_SIZE - 1);
    const ticks = Array.from({ length: count }, () =>
      randomTick(rng.int(MIN_TICK_ID, MAX_TICK_ID))
    );
    const data = await tickArrayAccount(pool, index, ticks);
    tickArrays.push({
      data: base64(data),
      header: plain(CODER.accounts.decode("tickArray", data)),
      ...(count > 0 ? { ticks: plain(decodeTicksFromData(data, false)) } : {}),
    });
  }

  const positionArrays = [];
  for (const count of [0, 1, 3]) {
    const header = blank("positionArray", 144);
    header.pool = rng.key();
    header.nftMint = rng.key();
    header.delegatePermission = Number(rng.bits(32));
    header.layoutVersion = Number(rng.bits(16));
    header.vesting.cliffPoint = bn(rng.bits(64));
    header.vesting.periodFrequency = bn(rng.bits(64));
    header.vesting.cliffUnlockBps = Number(rng.bits(16));
    header.vesting.bpsPerPeriod = Number(rng.bits(16));
    header.vesting.numberOfPeriod = Number(rng.bits(16));
    header.vesting.initialize = rng.int(0, 1);
    const slots = Array.from({ length: count }, randomSlot);
    const data = Buffer.concat([
      await encode("positionArray", header),
      ...slots.map(slotBytes),
    ]);
    const read = decodePositionsFromData(data, false);
    slots.forEach((slot, i) => {
      for (const [field, value] of Object.entries(slot))
        check(
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (read[i] as any)[field].toString() === value.toString(),
          `the SDK reads another ${field} from a slot`
        );
    });
    positionArrays.push({
      data: base64(data),
      header: plain(CODER.accounts.decode("positionArray", data)),
      ...(count > 0 ? { slots: plain(read) } : {}),
    });
  }

  const dynamicConfigs = [];
  for (let i = 0; i < 3; i++) {
    const config = blank("dynamicConfig", 88);
    config.index = bn(rng.bits(64));
    config.poolCreatorAuthority = rng.key();
    config.permission = bn(i === 0 ? 0n : rng.bits(128));
    config.partnerFeeBps = Number(rng.bits(16));
    const data = await encode("dynamicConfig", config);
    dynamicConfigs.push({
      data: base64(data),
      decoded: plain(CODER.accounts.decode("dynamicConfig", data)),
    });
  }

  // A swap's event, as DLMM Pro hands it to itself: Anchor's tag for an
  // event, the event's discriminator, then its fields.
  const swapEvents = [];
  const interfaceFile = JSON.parse(fs.readFileSync(INTERFACE_FILE, "utf8"));
  const discriminator = Buffer.from(
    interfaceFile.events.find(
      (event: { name: string }) => event.name === "EvtSwap"
    ).discriminator
  );
  for (let i = 0; i < 4; i++) {
    const event = {
      pool: rng.key(),
      preTickId: rng.int(MIN_TICK_ID, MAX_TICK_ID),
      postTickId: rng.int(MIN_TICK_ID, MAX_TICK_ID),
      preSqrtPrice: bn(rng.bits(128)),
      postSqrtPrice: bn(rng.bits(128)),
      swapForY: i % 2 === 0,
      amountIn: bn(rng.bits(64)),
      amountLeft: bn(rng.bits(64)),
      amountOut: bn(rng.bits(64)),
      transferFeeIn: bn(rng.bits(64)),
      transferFeeOut: bn(rng.bits(64)),
      mmFee: bn(rng.bits(64)),
      protocolFee: bn(rng.bits(64)),
      limitOrderFee: bn(rng.bits(64)),
      hostFee: bn(rng.bits(64)),
      partnerFee: bn(rng.bits(64)),
      feesOnInput: i % 2 === 1,
      feesOnTokenX: i >= 2,
    };
    const body = CODER.types.encode("evtSwap", event);
    const withDiscriminator = Buffer.concat([discriminator, body]);
    const read = CODER.events.decode(withDiscriminator.toString("base64"));
    check(
      read !== null && read.name === "evtSwap",
      "the SDK reads no swap event"
    );
    swapEvents.push({
      data: hex(Buffer.concat([EVENT_TAG, withDiscriminator])),
      decoded: plain(read.data),
    });
  }
  return { pools, tickArrays, positionArrays, dynamicConfigs, swapEvents };
}

/** The tick arrays the SDK names for a swap, as their indexes, for any bitmap. */
function bitmapWalkVectors() {
  const rng = generator("bitmap walks");
  const pool = rng.key();
  const indexOf = new Map<string, number>();
  for (let index = -BITMAP_SIZE; index < BITMAP_SIZE; index++)
    indexOf.set(deriveTickArray(pool, index).toBase58(), index);
  const emptyExtension = blank("tickArrayBitmapExtension", 808);
  emptyExtension.pool = pool;
  const out: Record<string, unknown>[] = [];
  const add = (
    tickSpacing: number,
    tickCurrentId: number,
    arrays: number[],
    flag: boolean
  ) => {
    const poolState = {
      tickCurrentId,
      tickSpacing,
      tickArrayBitmap: bitmapWith(arrays),
      isBitmapExtensionInitialized: flag ? 1 : 0,
    };
    const walk = (swapForY: boolean, maxTickArrays: number) => {
      const picked = tickArraysForSwap({
        pool,
        poolState,
        extensionState: flag ? emptyExtension : null,
        swapForY,
        maxTickArrays,
      });
      check(picked.requiresBitmapExtension === flag, "the flag alone decides");
      return picked.tickArrays
        .map((address) => {
          const index = indexOf.get(address.toBase58());
          check(index !== undefined, "an array outside the pool's bitmap");
          return index;
        })
        .join(" ");
    };
    out.push({
      tickSpacing,
      tickCurrentId,
      currentTickArrayIndex: tickIndexFromId(tickCurrentId, tickSpacing),
      bitmapExtensionInitialized: flag,
      arraysWithLiquidity: [...arrays].sort((a, b) => a - b).join(" "),
      buy: walk(false, 3),
      sell: walk(true, 3),
      buyUpTo10: walk(false, 10),
      sellUpTo10: walk(true, 10),
    });
  };
  // Bench's two arrays, from every place the price can be.
  for (const t of PLANNED) {
    const perArray = MAX_TICKS_PER_ARRAY * t.tickSpacing;
    const arrays = [t.floorTickArrayIndex, t.topTickArrayIndex];
    for (const tick of [
      MIN_TICK_ID,
      t.floorTickArrayIndex * perArray - 1,
      t.floorTickArrayIndex * perArray,
      t.floorTick - 1,
      t.floorTick,
      (t.floorTickArrayIndex + 1) * perArray - 1,
      (t.floorTickArrayIndex + 1) * perArray,
      0,
      t.topTickArrayIndex * perArray - 1,
      t.topTickArrayIndex * perArray,
      t.topTick - 1,
      t.topTick,
      MAX_TICK_ID,
    ])
      for (const flag of [false, true]) add(t.tickSpacing, tick, arrays, flag);
  }
  // Any arrays, from anywhere. At a tick spacing of 1 most of the grid lies
  // in tick arrays outside the pool's own bitmap, where the price can be
  // and no array is named.
  for (let i = 0; i < 100; i++) {
    const tickSpacing = [1, 7, 32, 64, 256][i % 5];
    const lowest = Math.max(
      tickIndexFromId(MIN_TICK_ID, tickSpacing),
      -BITMAP_SIZE
    );
    const highest = Math.min(
      tickIndexFromId(MAX_TICK_ID, tickSpacing),
      BITMAP_SIZE - 1
    );
    const count = rng.int(0, 6);
    const arrays = [
      ...new Set(
        Array.from({ length: count }, () =>
          i % 3 === 0
            ? rng.int(-BITMAP_SIZE, BITMAP_SIZE - 1)
            : rng.int(lowest, highest)
        )
      ),
    ];
    // Every other pool of each tick spacing has a bitmap extension, empty.
    add(tickSpacing, rng.int(MIN_TICK_ID, MAX_TICK_ID), arrays, i % 10 >= 5);
  }
  return out;
}

const NO_FEES: Shape["fees"] = {
  globalX: 0n,
  globalY: 0n,
  floorOutsideX: 0n,
  floorOutsideY: 0n,
  topOutsideX: 0n,
  topOutsideY: 0n,
  checkpointX: 0n,
  checkpointY: 0n,
  pendingX: 0n,
  pendingY: 0n,
};

/**
 * Fee counters for a made-up pool: any numbers, such that the position has
 * earned some SOL since its checkpoint and the counters wrap around where
 * they may. A Bench pool takes its fee in SOL only, so the token's side
 * stays 0.
 */
function withFees(shape: Shape, rng: Generator): Shape {
  const t = shape.template;
  const earned = rng.upTo(10n ** BigInt(rng.int(1, 12)));
  const growth =
    shape.liquidity === 0n
      ? 0n
      : (earned << 64n) / shape.liquidity + rng.below(1_000n);
  const inside = rng.bits(128);
  const a = rng.bits(128);
  const b = rng.bits(128);
  // What the SDK takes as "inside" depends on where the price is.
  const [globalY, floorOutsideY, topOutsideY] =
    shape.tick < t.floorTick
      ? [rng.bits(128), (inside + b) & U128_MASK, b]
      : shape.tick < t.topTick
        ? [(inside + a + b) & U128_MASK, a, b]
        : [rng.bits(128), a, (inside + a) & U128_MASK];
  return {
    ...shape,
    fees: {
      ...NO_FEES,
      globalY,
      floorOutsideY,
      topOutsideY,
      checkpointY: (inside - growth) & U128_MASK,
      pendingY: rng.below(10n ** 9n),
    },
  };
}

/** Lamports a buy pays: from one that is all fee to the largest there is. */
const FIXED_BUYS = [
  1n,
  2n,
  67n,
  68n,
  1_000n,
  1_000_000n,
  100_000_000n,
  SOL,
  10n * SOL,
  100n * SOL,
  1_000n * SOL,
  10_000n * SOL,
  U64_MAX,
];
const FEW_BUYS = [1n, 67n, 1_000_000n, SOL, U64_MAX];

async function stateJson(
  name: string,
  note: string,
  bare: Shape,
  options: { few?: boolean } = {}
) {
  const rng = generator(`state ${bare.template.tickSpacing} ${name}`);
  const shape = withFees(bare, rng);
  const t = shape.template;
  const accounts = await accountsOf(shape);
  const world = worldOf(shape, accounts);
  const { client } = world;
  const pool = await client.state.fetchPool(accounts.address);
  const largest = await largestTrade(world, accounts.address, "sell");
  const largestBuy = await largestTrade(world, accounts.address, "buy");

  const buyAmounts = [
    ...new Set(
      [
        ...(options.few ? FEW_BUYS : FIXED_BUYS),
        // Where the range can be bought empty: around the buy that does it.
        ...(largestBuy < U64_MAX
          ? [largestBuy - 1n, largestBuy, largestBuy + 1n]
          : []),
        ...Array.from({ length: options.few ? 1 : 4 }, () =>
          rng.upTo(1n << 60n)
        ),
      ].filter((amount) => amount >= 1n && amount <= U64_MAX)
    ),
  ];
  const sellAmounts = [
    ...new Set(
      [
        1n,
        ...(options.few ? [] : [2n, 1_000_000n, 10n ** 9n]),
        10n ** 12n,
        largest - 1n,
        largest,
        largest + 1n,
        ...(options.few ? [] : [2n * largest + 5n, SUPPLY]),
        U64_MAX,
        ...(largest > 0n
          ? Array.from({ length: options.few ? 1 : 4 }, () => rng.upTo(largest))
          : []),
      ].filter((amount) => amount >= 1n && amount <= U64_MAX)
    ),
  ];
  const buys = [];
  for (const [i, amount] of buyAmounts.entries())
    buys.push(await trade(world, accounts.address, "buy", amount, i % 3 === 1));
  const sells = [];
  for (const [i, amount] of sellAmounts.entries())
    sells.push(
      await trade(world, accounts.address, "sell", amount, i % 3 === 1)
    );

  const extensionState = shape.bitmapExtension
    ? await client.state.fetchTickArrayBitmapExtension(
        accounts.bitmapExtensionAddress
      )
    : null;
  const named = (swapForY: boolean) => {
    const picked = tickArraysForSwap({
      pool: accounts.address,
      poolState: pool,
      extensionState,
      swapForY,
    });
    check(
      picked.requiresBitmapExtension === shape.bitmapExtension,
      "the flag alone decides"
    );
    return picked.tickArrays
      .map((address) => {
        if (address.equals(accounts.floorTickArrayAddress))
          return t.floorTickArrayIndex;
        check(address.equals(accounts.topTickArrayAddress), "a third array");
        return t.topTickArrayIndex;
      })
      .join(" ");
  };

  let claimable: Record<string, string>;
  try {
    const fees = await client.position.getClaimableFees({
      pool: accounts.address,
      nftMint: shape.nftMint,
    });
    claimable = { feeX: fees.feeX.toString(), feeY: fees.feeY.toString() };
  } catch (error) {
    claimable = { error: refusal(error) };
  }

  // What the position holds, as a removal pays it out (rounded down).
  let holds: Record<string, string>;
  try {
    const amounts = getAmountsFromLiquidity({
      tickCurrentId: shape.tick,
      tickLowerId: t.floorTick,
      tickUpperId: t.topTick,
      currentSqrtPrice: bn(shape.sqrtPrice),
      liquidity: bn(shape.liquidity).neg(),
    });
    holds = {
      amountX: amounts.amountX.toString(),
      amountY: amounts.amountY.toString(),
    };
  } catch (error) {
    holds = { error: refusal(error) };
  }

  let largestSaleBrings = "0";
  if (largest > 0n)
    largestSaleBrings = (
      await sdkQuote(world, accounts.address, "sell", largest, false)
    ).outAmount.toString();

  return {
    name,
    note,
    tickSpacing: t.tickSpacing,
    mint: shape.mint.toBase58(),
    tokenState: shape.tokenState.toBase58(),
    address: accounts.address.toBase58(),
    floorTickArrayAddress: accounts.floorTickArrayAddress.toBase58(),
    topTickArrayAddress: accounts.topTickArrayAddress.toBase58(),
    positionAddress: accounts.positionAddress.toBase58(),
    bitmapExtensionAddress: accounts.bitmapExtensionAddress.toBase58(),
    pool: base64(accounts.pool),
    floorTickArray: base64(accounts.floorTickArray),
    topTickArray: base64(accounts.topTickArray),
    position: base64(accounts.position),
    sdk: {
      sqrtPrice: pool.sqrtPrice.toString(),
      tickCurrentId: pool.tickCurrentId,
      liquidity: pool.liquidity.toString(),
      positionLiquidity: shape.liquidity.toString(),
      feeNumerator: getBaseFeeNumerator(
        pool.feeConfig.baseFee,
        bn(CLOCK.timestamp),
        pool.activationPoint,
        pool.initSqrtPrice,
        pool.sqrtPrice
      ).toString(),
      buyTickArrays: named(false),
      sellTickArrays: named(true),
      bitmapExtensionNamed: shape.bitmapExtension,
      largestSale: largest.toString(),
      largestSaleBrings,
      largestBuy: largestBuy.toString(),
      claimable,
      holds,
    },
    buys,
    sells,
  };
}

/** The shape of a pool after a trade the SDK quoted on it. */
function after(shape: Shape, quote: QuoteExactInResult): Shape {
  check(quote.amountLeft.isZero(), "the pool didn't take the whole trade");
  return {
    ...shape,
    sqrtPrice: big(quote.nextSqrtPrice),
    tick: quote.nextTickId,
    activeLiquidity: big(quote.nextLiquidity),
  };
}

/** The shape after a trade, by the SDK's own quote on the shape's accounts. */
async function traded(
  shape: Shape,
  side: Side,
  amount: bigint
): Promise<Shape> {
  const accounts = await accountsOf(shape);
  const world = worldOf(shape, accounts);
  return after(
    shape,
    await sdkQuote(world, accounts.address, side, amount, false)
  );
}

/** A shape inside the range at a price: the tick is the SDK's for that price. */
function at(shape: Shape, sqrtPrice: bigint): Shape {
  const t = shape.template;
  check(
    sqrtPrice >= t.floorSqrtPrice && sqrtPrice < t.topSqrtPrice,
    "a price outside the range"
  );
  const tick = tickIdFromSqrtPrice(bn(sqrtPrice));
  return {
    ...shape,
    sqrtPrice,
    tick: Math.min(Math.max(tick, t.floorTick), t.topTick - 1),
    activeLiquidity: shape.liquidity,
  };
}

/** Made-up Bench pools in every state one can be in, and what the SDK quotes on each. */
async function stateVectors() {
  const out: Awaited<ReturnType<typeof stateJson>>[] = [];
  const shapes = new Map<string, Shape>();
  for (const t of PLANNED) {
    const s = t.tickSpacing;
    const full = s === 32;
    const keys = generator(`state keys ${s}`);
    const fresh: Shape = {
      template: t,
      mint: keyBefore(keys, NATIVE_MINT),
      config: keys.key(),
      tokenState: keys.key(),
      poolCreator: keys.key(),
      nftMint: keys.key(),
      liquidity: t.launchLiquidity,
      sqrtPrice: t.floorSqrtPrice,
      tick: t.floorTick,
      activeLiquidity: t.launchLiquidity,
      poolStatus: 0,
      partnerFeeBps: 0,
      bitmapExtension: false,
      emptyTicks: [],
      fees: NO_FEES,
    };
    const add = async (
      name: string,
      note: string,
      shape: Shape,
      options: { few?: boolean } = {}
    ) => {
      shapes.set(`${s}/${name}`, shape);
      out.push(
        await stateJson(name, note, shape, { few: !full || options.few })
      );
    };

    await add(
      "fresh",
      "as launched, before the trusted sale's buy: the whole supply from the floor up, the price on the floor",
      fresh
    );
    const bought = new Map<string, Shape>();
    const buys: [string, string, bigint][] = full
      ? [
          ["after-0.001-sol", "0.001 SOL", SOL / 1_000n],
          ["after-1-sol", "1 SOL", SOL],
          ["after-10-sol", "10 SOL", 10n * SOL],
          ["after-100-sol", "100 SOL", 100n * SOL],
          ["after-1000-sol", "1,000 SOL", 1_000n * SOL],
          ["after-10000-sol", "10,000 SOL", 10_000n * SOL],
        ]
      : [
          ["after-1-sol", "1 SOL", SOL],
          ["after-1000-sol", "1,000 SOL", 1_000n * SOL],
        ];
    for (const [name, words, lamports] of buys) {
      const shape = await traded(fresh, "buy", lamports);
      bought.set(name, shape);
      await add(name, `after one buy of ${words} from the floor`, shape);
    }

    for (const k of full ? [1, 2, 10, 19] : [1]) {
      const edge = stepEdge(t.floorSqrtPrice, t.feeSqrtPriceStepBps, k);
      await add(
        `below-fee-step-${k}`,
        `the last price before the fee's step ${k}`,
        at(fresh, edge - 1n),
        { few: true }
      );
      await add(
        `fee-step-${k}`,
        `the first price of the fee's step ${k}`,
        at(fresh, edge),
        { few: true }
      );
    }

    // The floor's tick array ends here; a buy names it only below.
    const next = (t.floorTickArrayIndex + 1) * MAX_TICKS_PER_ARRAY * s;
    const nextPrice = big(getSqrtPriceFromTickId(next));
    await add(
      "last-tick-of-the-floor-array",
      "one below the price where the floor's tick array ends: the current tick is its last",
      at(fresh, nextPrice - 1n),
      { few: true }
    );
    await add(
      "past-the-floor-array",
      "the price where the floor's tick array ends: the current tick is in the next array, which doesn't exist",
      at(fresh, nextPrice),
      { few: true }
    );

    // The largest sale lands exactly on the floor and leaves the pool with
    // nothing active, its tick below the floor.
    const before = bought.get(full ? "after-100-sol" : "after-1000-sol")!;
    const beforeAccounts = await accountsOf(before);
    const beforeWorld = worldOf(before, beforeAccounts);
    const largest = await largestTrade(
      beforeWorld,
      beforeAccounts.address,
      "sell"
    );
    const crossed = await traded(before, "sell", largest);
    check(
      crossed.sqrtPrice === t.floorSqrtPrice &&
        crossed.tick === t.floorTick - 1 &&
        crossed.activeLiquidity === 0n,
      "the largest sale doesn't leave the pool crossed on the floor"
    );
    await add(
      "crossed",
      "after the largest sale: the price on the floor, the current tick one below the floor's, no liquidity active",
      crossed
    );
    if (full) {
      await add(
        "crossed-then-1000-lamports",
        "after the largest sale and a buy of 1,000 lamports: a hair above the floor",
        await traded(crossed, "buy", 1_000n)
      );
      await add(
        "crossed-then-1-sol",
        "after the largest sale and a buy of 1 SOL",
        await traded(crossed, "buy", SOL),
        { few: true }
      );
      // No Bench pool gets here, because nothing is ever below its floor.
      // But accounts could say it, and the SDK's quote has an answer.
      const below = t.floorSqrtPrice - 12_345n;
      check(
        tickIdFromSqrtPrice(bn(below)) === t.floorTick - 1,
        "a hair below the floor is another tick"
      );
      await add(
        "below-the-floor",
        "the price a hair below the floor with nothing active: a state the accounts allow and no Bench pool gets into",
        { ...crossed, sqrtPrice: below },
        { few: true }
      );
    }

    // After a pull: what was unsold is back, tokens only, the price on the
    // floor and the floor's tick current.
    const pulled: Shape = {
      ...fresh,
      liquidity: liquidityOf(
        1_928_042_270_000n,
        t.floorTick,
        t.topTick,
        t.floorTick,
        t.floorSqrtPrice
      ),
    };
    pulled.activeLiquidity = pulled.liquidity;
    await add(
      "after-a-pull",
      "after a pull that left 1,928,042.27 tokens unsold: they are back from the floor up, the price on the floor",
      pulled
    );
    if (!full) continue;
    await add(
      "after-a-pull-and-5-sol",
      "after that pull and a buy of 5 SOL",
      await traded(pulled, "buy", 5n * SOL)
    );

    // A pool that holds next to nothing: one token.
    const small: Shape = {
      ...fresh,
      liquidity: liquidityOf(
        1_000_000n,
        t.floorTick,
        t.topTick,
        t.floorTick,
        t.floorSqrtPrice
      ),
    };
    small.activeLiquidity = small.liquidity;
    await add(
      "one-token",
      "a pool whose position holds one token, on the floor: next to no liquidity, and a range that can be bought empty",
      small
    );
    // The largest buy takes the price to the very top.
    const smallAccounts = await accountsOf(small);
    const lo = await largestTrade(
      worldOf(small, smallAccounts),
      smallAccounts.address,
      "buy"
    );
    const emptied = await traded(small, "buy", lo);
    check(
      emptied.sqrtPrice === t.topSqrtPrice &&
        emptied.tick === t.topTick &&
        emptied.activeLiquidity === 0n,
      "the largest buy doesn't take the price to the top"
    );
    await add(
      "one-token-below-the-top",
      "that pool one lamport short of bought empty",
      await traded(small, "buy", lo - 1n),
      { few: true }
    );
    await add(
      "one-token-bought-empty",
      "that pool bought empty: the price at the top, the top's tick current, no liquidity active",
      emptied,
      { few: true }
    );
    // No Bench pool gets here either: the buy that empties the range stops
    // at the top's price. But accounts could say it, and the SDK's quote
    // has an answer.
    const above = big(getSqrtPriceFromTickId(t.topTick + 3)) + 12_345n;
    check(
      tickIdFromSqrtPrice(bn(above)) === t.topTick + 3,
      "a price three ticks above the top is in another tick"
    );
    await add(
      "above-the-top",
      "that pool with a price three ticks above the top and nothing active: a state the accounts allow and no Bench pool gets into",
      { ...emptied, sqrtPrice: above, tick: t.topTick + 3 },
      { few: true }
    );

    const ten = bought.get("after-10-sol")!;
    await add(
      "with-the-bitmap-extension",
      "after a buy of 10 SOL, in a pool a stranger gave the bitmap extension",
      { ...ten, bitmapExtension: true },
      { few: true }
    );
    await add(
      "with-a-partner-share",
      "after a buy of 10 SOL, in a pool whose partner gets 20% of Meteora's cut",
      { ...ten, partnerFeeBps: 2_000 },
      { few: true }
    );
    await add(
      "as-a-launch-pool",
      "after a buy of 10 SOL, in a pool of the launch-pool kind (pool type 2): Meteora's cut of each fee is 20% there, not 10%",
      { ...ten, poolType: 2 }
    );
    await add(
      "with-empty-ticks",
      "after a buy of 10 SOL, with ticks that exist and hold nothing beside the floor's and the top's",
      { ...ten, emptyTicks: [t.floorTick - s, t.floorTick + s, t.topTick - s] },
      { few: true }
    );
    await add(
      "adding-switched-off",
      "after a buy of 10 SOL, in a pool where adding liquidity is switched off: trades go on",
      { ...ten, poolStatus: 2 },
      { few: true }
    );
    await add(
      "swaps-switched-off",
      "after a buy of 10 SOL, in a pool whose swaps are switched off",
      { ...ten, poolStatus: 1 },
      { few: true }
    );
  }
  return { states: out, shapes };
}

/**
 * What the SDK's quote makes of tick arrays other than the ones it would
 * pick itself: it takes no notice of one that isn't the next it expects.
 */
async function namedTickArrayVectors(shapes: Map<string, Shape>) {
  const out = [];
  const cases: [string, Side, string][] = [
    ["32/past-the-floor-array", "buy", "floor top"],
    ["32/past-the-floor-array", "buy", "top"],
    ["32/last-tick-of-the-floor-array", "buy", "floor top"],
    ["32/last-tick-of-the-floor-array", "buy", "top"],
    ["32/last-tick-of-the-floor-array", "buy", "top floor"],
    ["32/after-10-sol", "sell", "floor"],
    ["32/after-10-sol", "sell", "top floor"],
    ["32/after-10-sol", "sell", "floor top"],
    ["32/after-10-sol", "sell", "top"],
    ["32/crossed", "buy", "floor top"],
    ["32/crossed", "buy", "floor"],
    ["32/crossed", "buy", "top"],
  ];
  for (const [id, side, order] of cases) {
    const shape = shapes.get(id);
    check(shape !== undefined, `no state ${id}`);
    const t = shape.template;
    const accounts = await accountsOf(shape);
    const pool = CODER.accounts.decode("pool", accounts.pool);
    const arrays = {
      floor: {
        pool: accounts.address,
        tickIndex: t.floorTickArrayIndex,
        ticks: decodeTicksFromData(accounts.floorTickArray, false),
      },
      top: {
        pool: accounts.address,
        tickIndex: t.topTickArrayIndex,
        ticks: decodeTicksFromData(accounts.topTickArray, false),
      },
    };
    const amount = side === "buy" ? SOL : 1_000_000_000n;
    let result: object;
    try {
      const quote = quoteExactIn({
        poolAddress: accounts.address,
        pool,
        poolActivation: decodePoolExtensionsFromData(accounts.pool).activation,
        tickArrays: order
          .split(" ")
          .map((which) => arrays[which as "floor" | "top"]),
        bitmapExtension: null,
        inputAmount: bn(amount),
        swapForY: side === "sell",
        hasReferral: false,
        swapper: null,
        currentSlot: bn(CLOCK.slot),
        currentTimestamp: bn(CLOCK.timestamp),
        epoch: CLOCK.epoch,
        inputMint: null,
        outputMint: null,
      });
      result = {
        ...quoteJson(quote, amount),
        consumedTickArrayIndexes: quote.consumedTickArrayIndexes.join(" "),
      };
    } catch (error) {
      result = { error: refusal(error) };
    }
    out.push({
      state: id.split("/")[1],
      tickSpacing: t.tickSpacing,
      side,
      amountIn: amount.toString(),
      named: order,
      ...result,
    });
  }
  return out;
}

/**
 * Positions of every kind and what the SDK's client says each can claim:
 * the price below, inside and above a range, ticks that hold nothing,
 * liquidity of each kind, counters that wrap, and amounts too large.
 */
async function positionFeeVectors() {
  const rng = generator("position fees");
  const out: Record<string, unknown>[] = [];
  const spacing = 32;
  type Range = {
    lower: number;
    upper: number;
    /** Liquidity: unlocked, locked for good, vesting. */
    liquidity: [bigint, bigint, bigint];
    lowerGross: bigint | null;
    upperGross: bigint | null;
    /** The growth since the checkpoint, in tokens and in SOL. */
    growth: [bigint, bigint];
    pending: [bigint, bigint];
  };
  const build = async (note: string, tickCurrent: number, ranges: Range[]) => {
    const world = new World();
    const pool = rng.key();
    const nftMint = rng.key();
    const globalX = rng.bits(128);
    const globalY = rng.bits(128);
    const header = blank("pool", 648);
    header.tickCurrentId = tickCurrent;
    header.tickSpacing = spacing;
    header.feeGrowthGlobalX = bn(globalX);
    header.feeGrowthGlobalY = bn(globalY);
    world.set(pool, DLMM_PRO_PROGRAM_ID, await encode("pool", header));

    const ticks = new Map<number, Tick>();
    const slots: Slot[] = [];
    for (const range of ranges) {
      const total =
        range.liquidity[0] + range.liquidity[1] + range.liquidity[2];
      const side = (id: number, gross: bigint | null, net: bigint): Tick => {
        const tick: Tick = {
          ...emptyTick(id),
          liquidityGross: gross ?? total,
          liquidityNet: gross === 0n ? 0n : net,
          feeGrowthOutsideX: rng.bits(128),
          feeGrowthOutsideY: rng.bits(128),
          refCount: 1n,
        };
        ticks.set(id, tick);
        return tick;
      };
      const lower =
        ticks.get(range.lower) ?? side(range.lower, range.lowerGross, total);
      const upper =
        ticks.get(range.upper) ?? side(range.upper, range.upperGross, -total);
      // What the SDK takes as the growth inside the range, from where the
      // price is: the checkpoint is set that much below it.
      const inside = (
        global: bigint,
        lowerOutside: bigint,
        upperOutside: bigint
      ) => {
        const below =
          lower.liquidityGross === 0n
            ? global
            : tickCurrent < range.lower
              ? global - lowerOutside
              : lowerOutside;
        const above =
          upper.liquidityGross === 0n
            ? 0n
            : tickCurrent < range.upper
              ? upperOutside
              : global - upperOutside;
        return (global - below - above) & U128_MASK;
      };
      slots.push({
        unlockedLiquidity: range.liquidity[0],
        permanentLockedLiquidity: range.liquidity[1],
        vestingLiquidity: range.liquidity[2],
        releasedVestingLiquidity: rng.bits(64),
        feeGrowthCheckpointX:
          (inside(globalX, lower.feeGrowthOutsideX, upper.feeGrowthOutsideX) -
            range.growth[0]) &
          U128_MASK,
        feeGrowthCheckpointY:
          (inside(globalY, lower.feeGrowthOutsideY, upper.feeGrowthOutsideY) -
            range.growth[1]) &
          U128_MASK,
        feePendingX: range.pending[0],
        feePendingY: range.pending[1],
        tickLowerId: range.lower,
        tickUpperId: range.upper,
      });
    }
    const position = await positionAccount(pool, nftMint, slots);
    world.set(derivePosition(nftMint), DLMM_PRO_PROGRAM_ID, position);
    const byArray = new Map<number, Tick[]>();
    for (const tick of [...ticks.values()].sort(
      (a, b) => a.tickId - b.tickId
    )) {
      const index = tickIndexFromId(tick.tickId, spacing);
      byArray.set(index, [...(byArray.get(index) ?? []), tick]);
    }
    const tickArrays = [];
    for (const [index, inArray] of [...byArray.entries()].sort(
      (a, b) => a[0] - b[0]
    )) {
      const data = await tickArrayAccount(pool, index, inArray);
      world.set(deriveTickArray(pool, index), DLMM_PRO_PROGRAM_ID, data);
      tickArrays.push({ index, data: base64(data) });
    }
    let sdk: object;
    try {
      const fees = await world.client.position.getClaimableFees({
        pool,
        nftMint,
      });
      sdk = {
        feeX: fees.feeX.toString(),
        feeY: fees.feeY.toString(),
        slots: fees.slots.map((slot) => ({
          index: slot.index,
          feeX: slot.feeX.toString(),
          feeY: slot.feeY.toString(),
        })),
      };
    } catch (error) {
      sdk = { error: refusal(error) };
    }
    out.push({
      note,
      tickCurrentId: tickCurrent,
      feeGrowthGlobalX: globalX.toString(),
      feeGrowthGlobalY: globalY.toString(),
      position: base64(position),
      tickArrays,
      sdk,
    });
  };

  const lower = -53_472;
  const upper = 443_616;
  const liquidity = 1_449_264_387_631n;
  /** The growth that earns that liquidity `lamports`. */
  const earning = (lamports: bigint) => (lamports << 64n) / liquidity;
  const one = (set: Partial<Range> = {}): Range => ({
    lower,
    upper,
    liquidity: [liquidity, 0n, 0n],
    lowerGross: null,
    upperGross: null,
    // About 3 SOL of fees for that liquidity, nothing in tokens.
    growth: [0n, earning(3n * SOL)],
    pending: [0n, 0n],
    ...set,
  });
  await build("the price inside the range", lower + 5_000, [one()]);
  await build("the price on the range's lower tick", lower, [one()]);
  await build("the price one tick below the range", lower - 1, [one()]);
  await build("the price far below the range", lower - 40_000, [one()]);
  await build("the price one tick below the range's upper tick", upper - 1, [
    one(),
  ]);
  await build("the price on the range's upper tick", upper, [one()]);
  await build("fees pending from before, and fees in tokens too", lower + 77, [
    one({
      growth: [earning(5_000_000n), earning(9n * SOL)],
      pending: [123_456n, 987_654_321n],
    }),
  ]);
  await build("liquidity of all three kinds counts", lower + 9, [
    one({ liquidity: [400_000_000_000n, 500_000_000_000n, 549_264_387_631n] }),
  ]);
  await build("nothing earned since the checkpoint", lower + 9, [
    one({ growth: [0n, 0n], pending: [7n, 11n] }),
  ]);
  await build("a slot that holds nothing keeps what is pending", lower + 9, [
    one({ liquidity: [0n, 0n, 0n], growth: [0n, 0n], pending: [5n, 6n] }),
  ]);
  await build("the lower tick holds nothing", lower + 9, [
    one({ lowerGross: 0n }),
  ]);
  await build("the upper tick holds nothing", lower + 9, [
    one({ upperGross: 0n }),
  ]);
  await build("the lower tick holds nothing, the price below it", lower - 9, [
    one({ lowerGross: 0n }),
  ]);
  await build("the upper tick holds nothing, the price on it", upper, [
    one({ upperGross: 0n }),
  ]);
  await build("two ranges in one position, the second empty", lower + 9, [
    one(),
    one({
      lower: lower - spacing,
      upper: lower,
      liquidity: [0n, 0n, 0n],
      growth: [0n, 0n],
    }),
  ]);
  await build("two ranges that both earn", lower - 5, [
    one(),
    one({
      lower: lower - spacing,
      upper: lower,
      liquidity: [1_000_000_000n, 0n, 0n],
      growth: [1n << 70n, 1n << 71n],
      pending: [1n, 2n],
    }),
  ]);
  await build("more earned than a u64 holds", lower + 9, [
    one({ growth: [0n, 1n << 120n] }),
  ]);
  await build("pending and earned together more than a u64 holds", lower + 9, [
    one({ pending: [0n, U64_MAX - 5n] }),
  ]);
  for (let i = 0; i < 6; i++) {
    await build("any numbers", rng.int(lower - 2_000, lower + 2_000), [
      one({
        liquidity: [rng.upTo(1n << 60n), rng.upTo(1n << 30n), 0n],
        growth: [rng.upTo(1n << 60n), rng.upTo(1n << 62n)],
        pending: [rng.upTo(1n << 40n), rng.upTo(1n << 40n)],
      }),
    ]);
  }
  return out;
}

/** The swap as the SDK's client builds it, for pools in several states. */
async function swapInstructionVectors(shapes: Map<string, Shape>) {
  const rng = generator("swap instructions");
  const out = [];
  let eventAuthority: PublicKey | null = null;
  const cases: [string, Side, boolean][] = [
    ["32/fresh", "buy", false],
    ["32/fresh", "buy", true],
    ["32/after-10-sol", "sell", false],
    ["32/after-10-sol", "sell", true],
    ["32/after-1000-sol", "buy", true],
    ["32/after-1000-sol", "sell", false],
    ["32/crossed", "buy", false],
    ["32/with-the-bitmap-extension", "buy", true],
    ["32/with-the-bitmap-extension", "sell", false],
    ["64/fresh", "buy", true],
    ["64/after-1000-sol", "sell", true],
  ];
  for (const [id, side, withReferral] of cases) {
    const shape = shapes.get(id);
    check(shape !== undefined, `no state ${id}`);
    const accounts = await accountsOf(shape);
    const world = worldOf(shape, accounts);
    const user = rng.key();
    const referral = withReferral ? rng.key() : null;
    if (referral) {
      // A wrapped-SOL token account: its mint comes first.
      const data = Buffer.alloc(165);
      NATIVE_MINT.toBuffer().copy(data, 0);
      world.set(referral, TOKEN_PROGRAM_ID, data);
    }
    const swapForY = side === "sell";
    const amountIn = rng.upTo(1n << 40n);
    const minimumOut = rng.upTo(1n << 40n);
    const pool = await world.client.state.fetchPool(accounts.address);
    const extensionState = shape.bitmapExtension
      ? await world.client.state.fetchTickArrayBitmapExtension(
          accounts.bitmapExtensionAddress
        )
      : null;
    const picked = tickArraysForSwap({
      pool: accounts.address,
      poolState: pool,
      extensionState,
      swapForY,
    });
    const { tx } = await world.client.pool.swap({
      pool: accounts.address,
      tokenXMint: shape.mint,
      tokenYMint: NATIVE_MINT,
      user,
      swapForY,
      tickArrays: picked.tickArrays,
      referral,
      parameters: {
        inputAmount: bn(amountIn),
        minimumOutputAmount: bn(minimumOut),
      },
    });
    const swaps = tx.instructions.filter((ix: TransactionInstruction) =>
      ix.programId.equals(DLMM_PRO_PROGRAM_ID)
    );
    check(swaps.length === 1, "the SDK built more than one swap");
    const [swap] = swaps;
    // The SDK trades between the user's associated token accounts.
    const tokens = getAssociatedTokenAddressSync(shape.mint, user, true);
    const wsol = getAssociatedTokenAddressSync(NATIVE_MINT, user, true);
    check(
      swap.keys[5].pubkey.equals(swapForY ? tokens : wsol) &&
        swap.keys[6].pubkey.equals(swapForY ? wsol : tokens),
      "the SDK trades between other accounts"
    );
    eventAuthority = swap.keys[15].pubkey;
    out.push({
      state: id.split("/")[1],
      tickSpacing: shape.template.tickSpacing,
      side,
      amountIn: amountIn.toString(),
      minimumOut: minimumOut.toString(),
      user: user.toBase58(),
      referral: referral ? referral.toBase58() : "",
      programAddress: swap.programId.toBase58(),
      data: hex(swap.data),
      accounts: swap.keys.map((key) => ({
        address: key.pubkey.toBase58(),
        signer: key.isSigner,
        writable: key.isWritable,
      })),
    });
  }
  check(eventAuthority !== null, "no swap was built");
  return { swapInstructions: out, eventAuthority };
}

/**
 * The two planned pools as Bench's program creates them, launch pools: the
 * call that creates each (the one in the program's file), where the pool is
 * and what belongs to it, and a made-up account of the pool as launched with
 * what the SDK reads from it: a pool of the launch-pool kind, without a
 * partner.
 */
async function launchPoolVectors(
  created: CreatedPool[],
  eventAuthority: PublicKey
) {
  const out = [];
  for (const made of created) {
    const t = made.template;
    check(
      made.eventAuthority.equals(eventAuthority),
      "the pool's instruction names another event authority than the swap's"
    );
    // As launched, like the state "fresh": the whole supply from the floor
    // up and the price on the floor. No config and no partner.
    const shape: Shape = {
      template: t,
      mint: made.mint,
      config: null,
      tokenState: made.closedTo,
      poolCreator: PublicKey.default,
      nftMint: generator(`launch pool ${t.tickSpacing}`).key(),
      liquidity: t.launchLiquidity,
      sqrtPrice: t.floorSqrtPrice,
      tick: t.floorTick,
      activeLiquidity: t.launchLiquidity,
      poolStatus: 0,
      partnerFeeBps: 0,
      poolType: PoolType.LaunchPool,
      bitmapExtension: false,
      emptyTicks: [],
      fees: NO_FEES,
    };
    const accounts = await accountsOf(shape);
    const { address } = accounts;
    check(
      address.equals(made.launchPool),
      "the made-up launch pool isn't where the SDK's client creates it"
    );
    // The SDK's client reads the account as a launch pool without a
    // partner: its own name for the type, and the key of all zeroes, which
    // is how its quote tells that a pool has no partner.
    const pool = await worldOf(shape, accounts).client.state.fetchPool(address);
    check(
      PoolType[pool.poolType] === "LaunchPool" &&
        pool.poolPartner.partner.equals(PublicKey.default) &&
        pool.partnerFeeBps === 0 &&
        pool.creator.equals(made.closedTo) &&
        pool.tokenXMint.equals(made.mint) &&
        pool.tokenYMint.equals(NATIVE_MINT),
      "the SDK reads another pool than the launch pool that was made up"
    );
    const activation = decodePoolExtensionsFromData(accounts.pool).activation;
    check(activation !== undefined, "the SDK finds no access rule");
    // The second slot: a byte for "reached", six of padding, the target.
    const slot = Buffer.from(activation.activations[1].data);
    const target = slot.readBigUInt64LE(7);
    check(
      slot[0] === 0 && target === t.targetIncreaseBps,
      "the SDK reads another target"
    );
    out.push({
      note: `the planned pool at tick spacing ${t.tickSpacing} as Bench's program creates it: the launch pool of the token and wrapped SOL, created by the token's state, with no partner; the account as launched, the whole supply from the floor up and the price on the floor`,
      tickSpacing: t.tickSpacing,
      mint: made.mint.toBase58(),
      tokenState: made.closedTo.toBase58(),
      payer: made.payer.toBase58(),
      userTokenX: made.userTokenX.toBase58(),
      userTokenY: made.userTokenY.toBase58(),
      address: address.toBase58(),
      reserveX: deriveReserve(made.mint, address).toBase58(),
      reserveY: deriveReserve(NATIVE_MINT, address).toBase58(),
      oracle: deriveOracle(address).toBase58(),
      bitmapExtension: accounts.bitmapExtensionAddress.toBase58(),
      instructionData: made.instructionData,
      instructionAccounts: made.instructionAccounts,
      pool: base64(accounts.pool),
      header: plain(CODER.accounts.decode("pool", accounts.pool)),
      activation: {
        ...(plain(activation) as object),
        targetReached: false,
        targetIncreaseBps: target.toString(),
      },
    });
  }
  return out;
}

async function appFile(
  interfaceFileSha256: string,
  templates: { note: string; template: Template }[],
  ticks: number[],
  created: CreatedPool[]
) {
  const all = templates.map((t) => t.template);
  const { states, shapes } = await stateVectors();
  const { swapInstructions, eventAuthority } =
    await swapInstructionVectors(shapes);
  return {
    about:
      "What Meteora's SDK works out, for app/lib/dlmm to reproduce exactly: the app has its own code for Meteora DLMM Pro (the SDK needs web3.js v1) and its tests hold that code against this file. Numbers that don't fit a double are decimal strings; account data is base64, other bytes hex; a list of tick array indexes is one string with spaces between. Every account here is made up by the script and read back with the SDK's own decoders; no chain was read. tickPrices: getSqrtPriceFromTickId. priceTicks: tickIdFromSqrtPrice. tickArrayIndexes: tickIndexFromId. addresses: helpers/pda and findNftAccount; the event authority is the one Anchor puts into the SDK's own swap; sets are pools through a config (derivePool), launchPoolSets launch pools (deriveLaunchPool), for a token's mint on either side of the other mint, each with its reserves, oracle and bitmap extension; a launch pool is the program address of constants.launchPoolSeed, the larger of the two mints and the smaller, under DLMM Pro, which the script checks for every one. feeData: encodeMarketCapSchedulerBaseFeeData. feeNumerators: getBaseFeeNumerator, with the pool's creation and the clock it was asked at. templates: Bench's template on DLMM Pro's grid, as in the program's file (anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json). layouts: accounts with something else in every field and what the SDK reads from them (the program's coder for the header; decodePoolExtensionsFromData, decodeTicksFromData, decodePositionsFromData for the rest). bitmapWalks: tickArraysForSwap for any bitmap. states: Bench pools in every state one can be in, each with the accounts a page reads (made up as pools through a dynamic config, pool type 1 with the config's pool creator as partner; as-a-launch-pool alone is of the launch-pool kind, which to the SDK changes Meteora's part of a fee and nothing else) and, from the SDK's client on exactly those accounts: the fee, the tick arrays a buy and a sale name, the largest sale and the largest buy the pool takes whole (found by asking the quote, up to the largest u64) and what that sale brings, what the position can claim (position.getClaimableFees) and holds (getAmountsFromLiquidity for a removal), and quotes of buys and sales (pool.quoteExactIn; amountLeft above 0 means the program refuses the trade whole; error is the SDK's own refusal). namedTickArrays: the pure quoteExactIn given other tick arrays than it would pick. positions: position.getClaimableFees for positions of every kind. swapInstructions: pool.swap. launchPools: the two planned pools as Bench's program creates them, launch pools (the pools of the program's file): where each is and what belongs to it; the whole of initialize_launch_pool as pool.initializeLaunchPool builds it for the token's state as creator when both of the payer's proof accounts are named, which makes it the SDK's only instruction (instructionData: 8 bytes of discriminator, then the parameters; instructionAccounts: its accounts in order under the interface file's names, an account the call leaves out being DLMM Pro's own address, read-only); and a made-up account of the pool as launched with what the SDK's coder reads from it (header, activation): its poolType is constants.poolTypeLaunchPool (the three poolType constants are the SDK's PoolType) and it has no partner, which an address of all zeroes says. Written by spike/scripts/22-dlmm-vectors.ts; regenerate by running it in spike/.",
    sdk: `@meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`,
    interfaceFileSha256,
    program: DLMM_PRO_PROGRAM_ID.toBase58(),
    constants: {
      supply: SUPPLY.toString(),
      launchGuardTokens: LAUNCH_GUARD_TOKENS.toString(),
      minTickId: MIN_TICK_ID,
      maxTickId: MAX_TICK_ID,
      minSqrtPrice: MIN_SQRT_PRICE.toString(),
      maxSqrtPrice: MAX_SQRT_PRICE.toString(),
      maxTicksPerArray: MAX_TICKS_PER_ARRAY,
      bitmapSize: BITMAP_SIZE,
      maxTickSpacing: MAX_TICK_SPACING,
      maxBasisPoint: MAX_BASIS_POINT,
      feeDenominator: FEE_DENOMINATOR.toString(),
      minFeeNumerator: MIN_FEE_NUMERATOR.toString(),
      maxFeeNumerator: MAX_FEE_NUMERATOR.toString(),
      hostFeeBps: HOST_FEE_BPS,
      mmProtocolFeeBps: MM_PROTOCOL_FEE_BPS,
      mmLaunchPoolProtocolFeeBps: MM_LAUNCH_POOL_PROTOCOL_FEE_BPS,
      poolHeaderSize: CODER.accounts.size("pool"),
      positionArrayHeaderSize: CODER.accounts.size("positionArray"),
      tickArrayHeaderSize: CODER.accounts.size("tickArray"),
      dynamicConfigSize: CODER.accounts.size("dynamicConfig"),
      activationPoint: ACTIVATION_POINT.toString(),
      clockTimestamp: CLOCK.timestamp.toString(),
      launchPoolSeed: LAUNCH_POOL_SEED,
      poolTypeStatic: PoolType.Static,
      poolTypeDynamic: PoolType.Dynamic,
      poolTypeLaunchPool: PoolType.LaunchPool,
    },
    tickPrices: tickPrices(ticks),
    priceTicks: priceTicks(ticks, all),
    tickArrayIndexes: tickArrayIndexes(all, [1, 32, 64, 256]),
    addresses: addressVectors(eventAuthority),
    feeData: feeDataVectors(),
    feeNumerators: feeNumeratorVectors(),
    templates: templates.map((t) => templateJson(t.note, t.template)),
    layouts: await layoutVectors(),
    bitmapWalks: bitmapWalkVectors(),
    states,
    namedTickArrays: await namedTickArrayVectors(shapes),
    positions: await positionFeeVectors(),
    swapInstructions,
    launchPools: await launchPoolVectors(created, eventAuthority),
  };
}

// ------------------------------------------------------------- writing

/** The files hold objects and lists of objects only: prettier leaves those as they are. */
function checkShape(value: unknown, at: string): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      check(
        item !== null && typeof item === "object" && !Array.isArray(item),
        `${at}[${i}] isn't an object`
      );
      check(Object.keys(item).length > 0, `${at}[${i}] is empty`);
      checkShape(item, `${at}[${i}]`);
    });
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      check(item !== undefined, `${at}.${key} is undefined`);
      checkShape(item, `${at}.${key}`);
    }
  } else if (typeof value === "number") {
    check(Number.isSafeInteger(value), `${at} isn't a whole number`);
  } else {
    check(
      typeof value === "string" || typeof value === "boolean",
      `${at} is a ${typeof value}`
    );
  }
}

function write(file: string, content: unknown, checkOnly: boolean): void {
  checkShape(content, path.basename(file));
  const text = JSON.stringify(content, null, 2) + "\n";
  const name = path.relative(REPO, file);
  if (checkOnly) {
    const committed = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    check(committed === text, `${name} isn't what this script writes`);
    console.log(`${name}: as committed (${text.length} bytes)`);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  console.log(`${name}: written (${text.length} bytes)`);
}

async function main(): Promise<void> {
  const checkOnly = process.argv.includes("--check");
  // The SDK this was written against, and its interface file, unchanged.
  const installed = JSON.parse(
    fs.readFileSync(
      require.resolve("@meteora-ag/dlmm-pro-sdk/package.json"),
      "utf8"
    )
  ).version;
  check(installed === SDK_VERSION, `the SDK is ${installed}`);
  const interfaceFile = fs.readFileSync(INTERFACE_FILE);
  check(
    interfaceFile.equals(
      fs.readFileSync(require.resolve("@meteora-ag/dlmm-pro-sdk/idl/dlmm-pro"))
    ),
    "the interface file isn't the SDK's"
  );
  const interfaceFileSha256 = crypto
    .createHash("sha256")
    .update(interfaceFile)
    .digest("hex");
  check(
    big(getSqrtPriceFromTickId(MAX_TICK_ID)) === big(MAX_SQRT_PRICE) &&
      big(getSqrtPriceFromTickId(MIN_TICK_ID)) === big(MIN_SQRT_PRICE),
    "the grid's ends aren't the interface file's"
  );

  check(
    BENCH_CONFIG.toBase58() === BENCH_CONFIG_ADDRESS,
    "Bench's config isn't where Meteora created it"
  );
  const templates = allTemplates();
  const ticks = tickSample(templates.map((t) => t.template));
  const created = await createdPools();

  // Both worked out before either is written: the pools' instruction is in
  // both, and its event authority is checked while the app's is worked out.
  const program = rustFile(interfaceFileSha256, templates, ticks, created);
  const app = await appFile(interfaceFileSha256, templates, ticks, created);
  write(RUST_FILE, program, checkOnly);
  write(APP_FILE, app, checkOnly);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
