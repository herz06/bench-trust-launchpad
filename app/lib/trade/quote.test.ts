/**
 * The trade quote against DAMM v2 itself. The Rust test
 * anchor/programs/bench/tests/quote_vectors.rs traded on real pools in
 * LiteSVM, against Meteora's program, and recorded each pool account with
 * what the program then did (tests/fixtures/quote.vectors.json). Here every
 * fill must come out exactly as the program filled it, and every refusal as
 * no quote. Then what no vector can show, worked out by hand. No network, no
 * database:
 *   bun test app/lib/trade
 */
import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool, type DammPool } from "../damm-pool";
import { WSOL_MINT_ADDRESS } from "../launch-addresses";
import {
  DAMM_MAX_SQRT_PRICE,
  isqrt,
  launchTemplate,
  openingSqrtPrice,
  presaleFee,
  presaleTokens,
  TOTAL_SUPPLY,
} from "../launch-template";
import {
  DEFAULT_SLIPPAGE_BPS,
  FEE_DENOMINATOR,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  feeNumerator,
  maxSellTokens,
  minimumOut,
  quoteBuy,
  quoteSell,
  type TradeQuote,
} from "./quote";

type Vector = {
  scenario: string;
  note: string;
  /** The pool account just before the trade, base64. */
  pool: string;
  side: "buy" | "sell";
  amountIn: string;
  /** `swap2`'s minimum, which the trade was sent with. */
  minimumOut: string;
  referral: boolean;
  filled: boolean;
  /** Of a fill: what the trader received, the fee, the price afterwards. */
  received?: string;
  feeLamports?: string;
  sqrtPriceAfter?: string;
  /** Of a refusal: DAMM v2's error. */
  error?: string;
  /** The most the program would fill in one sale, and what that brings. */
  largestSale?: string;
  largestSaleBrings?: string;
};

const SOL = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;

const cases = (golden.vectors as Vector[]).map((vector) => ({
  vector,
  pool: decodeDammPool(new Uint8Array(getBase64Encoder().encode(vector.pool))),
}));
type Case = (typeof cases)[number];

const quoteOf = ({ vector, pool }: Case): TradeQuote | null =>
  vector.side === "buy"
    ? quoteBuy(pool, BigInt(vector.amountIn))
    : quoteSell(pool, BigInt(vector.amountIn));

/** The first trade of the scenario whose name starts with `scenario`. */
function first(scenario: string): Case {
  const found = cases.find(({ vector }) =>
    vector.scenario.startsWith(scenario)
  );
  if (!found) throw new Error(`no vector of "${scenario}"`);
  return found;
}

/** The pools as their launches left them: the first trade of each token. */
const TEMPLATE_POOL = first("buys of every size from the opening price").pool;
const LARGE_SALE_POOL = first("a launch with 200 SOL").pool;
const HALF_SOL_POOL = first("a token launched under a 0.5 SOL template").pool;
const THOUSAND_SOL_POOL = first(
  "a token launched under a 1,000 SOL template"
).pool;

const roundedUp = (a: bigint, b: bigint) => (a + b - 1n) / b;

/** The SOL a trade's fee was taken from: paid in by a buy, paid out to a sale. */
const feeBase = (vector: Vector) =>
  vector.side === "buy"
    ? BigInt(vector.amountIn)
    : BigInt(vector.received!) + BigInt(vector.feeLamports!);

/** The fee of each of the pool's steps, from its own schedule. */
const stepFees = (pool: DammPool) =>
  Array.from(
    { length: pool.fee.numberOfPeriod + 1 },
    (_, k) => pool.fee.cliffFeeNumerator - BigInt(k) * pool.fee.reductionFactor
  );

/**
 * The sqrt price at which the pool's fee step `k` begins, by the formula of
 * docs/fee-schedule.md: the lowest with
 * `(price - start) * 10,000 / start >= k * sqrtPriceStepBps`.
 */
const stepPrice = (pool: DammPool, k: number) =>
  pool.initSqrtPrice +
  roundedUp(
    BigInt(k) * BigInt(pool.fee.sqrtPriceStepBps) * pool.initSqrtPrice,
    10_000n
  );

/** The sqrt price at a market cap, as the template works out its own. */
const sqrtPriceAt = (marketCapLamports: bigint) =>
  isqrt((marketCapLamports << 128n) / TOTAL_SUPPLY);

/** A small deterministic generator (splitmix64), so every run tries the same. */
function generator(seed: bigint) {
  let state = seed;
  const next = () => {
    state = BigInt.asUintN(64, state + 0x9e3779b97f4a7c15n);
    let z = state;
    z = BigInt.asUintN(64, (z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n);
    z = BigInt.asUintN(64, (z ^ (z >> 27n)) * 0x94d049bb133111ebn);
    return z ^ (z >> 31n);
  };
  return { next, below: (limit: bigint) => next() % limit };
}

describe("trades made against DAMM v2 itself", () => {
  const scenarios = [...new Set(cases.map(({ vector }) => vector.scenario))];

  test("the vectors hold every kind of trade", () => {
    const count = (is: (vector: Vector) => boolean) =>
      cases.filter(({ vector }) => is(vector)).length;
    expect(cases.length).toBeGreaterThan(400);
    expect(scenarios.length).toBeGreaterThan(12);
    for (const side of ["buy", "sell"]) {
      // Fills, with and without a referral account, and fills for nothing.
      expect(count((v) => v.side === side && v.filled)).toBeGreaterThan(150);
      expect(count((v) => v.side === side && v.referral)).toBeGreaterThan(40);
      expect(
        count((v) => v.side === side && v.filled && v.received === "0")
      ).toBeGreaterThan(5);
      // Every way the program refuses.
      for (const error of [
        "AmountIsZero",
        "PriceRangeViolation",
        "ExceededSlippage",
        "PoolDisabled",
      ])
        expect(
          count((v) => v.side === side && !v.filled && v.error === error)
        ).toBeGreaterThan(0);
    }
    expect(count((v) => v.largestSale !== undefined)).toBeGreaterThan(30);
    // Three templates; and pools that aren't as a launch left them: after a
    // pull and with an outsider's liquidity.
    expect(new Set(cases.map(({ pool }) => pool.sqrtMinPrice)).size).toBe(3);
    expect(
      new Set(cases.map(({ pool }) => pool.liquidity)).size
    ).toBeGreaterThan(8);
    // Every fee the schedule has.
    const fees = new Set(cases.map(({ pool }) => feeNumerator(pool)));
    expect([...fees].sort((a, b) => Number(b - a))).toEqual(
      stepFees(cases[0].pool)
    );
  });

  test("every pool account is a Bench pool, as ../damm-pool.ts reads it", () => {
    for (const { vector, pool } of cases) {
      // The token against wrapped SOL, from the starting price to DAMM v2's
      // maximum, with fees in SOL only and the schedule that never ends.
      expect(pool.tokenBMint).toBe(WSOL_MINT_ADDRESS);
      expect(pool.sqrtMaxPrice).toBe(DAMM_MAX_SQRT_PRICE);
      expect(pool.initSqrtPrice).toBe(pool.sqrtMinPrice);
      expect(pool.collectFeeMode).toBe(1);
      expect(pool.activationType).toBe(1);
      expect(pool.fee).toEqual({
        ...TEMPLATE_POOL.fee,
        sqrtPriceStepBps: pool.fee.sqrtPriceStepBps,
      });
      // Meteora's 20% of every fee, and a referral's 20% of that.
      expect(pool.protocolFeePercent).toBe(20);
      expect(pool.referralFeePercent).toBe(20);
      expect(pool.poolStatus).toBe(vector.error === "PoolDisabled" ? 1 : 0);
      expect(
        pool.sqrtPrice >= pool.sqrtMinPrice &&
          pool.sqrtPrice <= pool.sqrtMaxPrice
      ).toBe(true);
    }
  });

  for (const scenario of scenarios)
    test(scenario, () => {
      for (const { vector, pool } of cases.filter(
        (entry) => entry.vector.scenario === scenario
      )) {
        const { note } = vector;
        const quote = quoteOf({ vector, pool });
        if (vector.error === "ExceededSlippage") {
          // The pool would have filled it: the minimum it was sent with was
          // one above what it brings.
          expect({ note, minimum: quote && quote.amountOut + 1n }).toEqual({
            note,
            minimum: BigInt(vector.minimumOut),
          });
        } else if (!vector.filled || vector.received === "0") {
          // Refused, or filled for nothing: the trader pays and receives
          // nothing, which is no quote either.
          expect({ note, quote }).toEqual({ note, quote: null });
        } else {
          const { feeNumerator: charged, ...rest } = quote ?? {
            feeNumerator: null,
          };
          expect({ note, ...rest }).toEqual({
            note,
            side: vector.side,
            amountIn: BigInt(vector.amountIn),
            amountOut: BigInt(vector.received!),
            feeLamports: BigInt(vector.feeLamports!),
            nextSqrtPrice: BigInt(vector.sqrtPriceAfter!),
          });
          expect({ note, charged }).toEqual({
            note,
            charged: feeNumerator(pool),
          });
          // It filled with its minimum, so it brought at least that.
          expect(BigInt(vector.received!) >= BigInt(vector.minimumOut)).toBe(
            true
          );
        }
      }
    });

  test("the fee each fill paid is the pool's fee at the price before it", () => {
    let pinned = 0;
    for (const { vector, pool } of cases.filter(
      (entry) => entry.vector.filled
    )) {
      const base = feeBase(vector);
      const paid = BigInt(vector.feeLamports!);
      // Also of the fills that brought nothing.
      expect({
        note: vector.note,
        fee: roundedUp(base * feeNumerator(pool), FEE_DENOMINATOR),
      }).toEqual({ note: vector.note, fee: paid });
      // On all but dust, no other step's fee comes to the same lamports.
      const fits = stepFees(pool).filter(
        (fee) => roundedUp(base * fee, FEE_DENOMINATOR) === paid
      );
      if (base >= 10_000n) {
        expect({ note: vector.note, fits }).toEqual({
          note: vector.note,
          fits: [feeNumerator(pool)],
        });
        pinned += 1;
      }
    }
    expect(pinned).toBeGreaterThan(300);
  });

  test("a referral account changes nothing for the trader", () => {
    // The same trade on the same pool, sent with one and without.
    const key = ({ vector }: Case) =>
      [vector.pool, vector.side, vector.amountIn, vector.minimumOut].join();
    const referred = new Map(
      cases
        .filter(({ vector }) => vector.referral && vector.filled)
        .map((entry) => [key(entry), entry.vector])
    );
    const pairs = cases.filter(
      (entry) =>
        !entry.vector.referral &&
        entry.vector.filled &&
        referred.has(key(entry))
    );
    expect(pairs.length).toBeGreaterThanOrEqual(4);
    for (const entry of pairs) {
      const { received, feeLamports, sqrtPriceAfter } = entry.vector;
      expect(referred.get(key(entry))).toMatchObject({
        received,
        feeLamports,
        sqrtPriceAfter,
      });
    }
  });

  test("in a row of trades, each starts at the price the last one ended at", () => {
    const row = cases.filter(({ vector }) =>
      vector.scenario.startsWith("eighty small trades in a row")
    );
    expect(row.length).toBe(80);
    for (let i = 1; i < row.length; i++)
      expect(row[i].pool.sqrtPrice).toBe(
        BigInt(row[i - 1].vector.sqrtPriceAfter!)
      );
  });

  test("a launch's own buy: the pool opened at the price quoted for the trusted sale", () => {
    // The first trade of each token finds the pool as the launch left it,
    // and the launch bought with the whole trusted sale from exactly the
    // starting price.
    for (const [opened, startingMarketCap, trustedSale] of [
      [TEMPLATE_POOL, 50n * SOL, SOL / 1_000n],
      [LARGE_SALE_POOL, 50n * SOL, 200n * SOL],
      [HALF_SOL_POOL, SOL / 2n, SOL / 50n],
      [THOUSAND_SOL_POOL, 1_000n * SOL, 5n * SOL],
    ] as const) {
      const template = launchTemplate(startingMarketCap);
      expect(opened.sqrtMinPrice).toBe(template.sqrtMinPrice);
      expect(opened.liquidity).toBe(template.launchLiquidity);
      const quote = quoteBuy(
        { ...opened, sqrtPrice: opened.sqrtMinPrice },
        trustedSale
      )!;
      expect(quote.nextSqrtPrice).toBe(opened.sqrtPrice);
      // And as ../launch-template.ts works the launch out.
      expect(quote.nextSqrtPrice).toBe(openingSqrtPrice(template, trustedSale));
      expect(quote.feeLamports).toBe(presaleFee(trustedSale));
      const curve = presaleTokens(template, trustedSale);
      expect(quote.amountOut >= curve - 1n && quote.amountOut <= curve).toBe(
        true
      );
    }
  });
});

describe("maxSellTokens", () => {
  test("is the most the program fills, where that brings anything", () => {
    const measured = cases.filter(
      ({ vector }) => vector.largestSale !== undefined
    );
    let nothing = 0;
    for (const { vector, pool } of measured) {
      const largest = BigInt(vector.largestSale!);
      const brings = BigInt(vector.largestSaleBrings!);
      const { note } = vector;
      // One base unit more is refused.
      expect({ note, quote: quoteSell(pool, largest + 1n) }).toEqual({
        note,
        quote: null,
      });
      if (brings > 0n) {
        expect({ note, most: maxSellTokens(pool) }).toEqual({
          note,
          most: largest,
        });
        expect(quoteSell(pool, largest)!.amountOut).toBe(brings);
      } else {
        // Nothing can be sold, or only for nothing.
        expect({ note, most: maxSellTokens(pool) }).toEqual({ note, most: 0n });
        expect(quoteSell(pool, largest)).toBeNull();
        nothing += 1;
      }
    }
    expect(nothing).toBeGreaterThan(8);
    expect(measured.length - nothing).toBeGreaterThan(15);
    // Both kinds of nothing: no sale at all, and sales for no lamport.
    const sellable = measured.filter(
      ({ vector }) => vector.largestSaleBrings === "0"
    );
    expect(sellable.some(({ vector }) => vector.largestSale === "0")).toBe(
      true
    );
    expect(sellable.some(({ vector }) => vector.largestSale !== "0")).toBe(
      true
    );
  });

  test("is the largest sale quoteSell quotes, on every pool of the vectors", () => {
    let sellable = 0;
    for (const { vector, pool } of cases) {
      const { note } = vector;
      if (pool.poolStatus !== 0) {
        expect(maxSellTokens(pool)).toBe(0n);
        continue;
      }
      const most = maxSellTokens(pool);
      expect({ note, over: quoteSell(pool, most + 1n) }).toEqual({
        note,
        over: null,
      });
      if (most === 0n) continue;
      sellable += 1;
      const quote = quoteSell(pool, most)!;
      expect(quote.amountOut > 0n).toBe(true);
      // It ends at the minimum or just above: closer than one more base
      // unit's worth of price.
      expect(quote.nextSqrtPrice >= pool.sqrtMinPrice).toBe(true);
      expect(
        quote.nextSqrtPrice - pool.sqrtMinPrice <=
          (pool.sqrtMinPrice * pool.sqrtMinPrice) / pool.liquidity + 1n
      ).toBe(true);
    }
    expect(sellable).toBeGreaterThan(400);
  });

  test("at the minimum nothing can be sold", () => {
    for (const pool of [
      TEMPLATE_POOL,
      LARGE_SALE_POOL,
      HALF_SOL_POOL,
      THOUSAND_SOL_POOL,
    ]) {
      const atMinimum = { ...pool, sqrtPrice: pool.sqrtMinPrice };
      expect(maxSellTokens(atMinimum)).toBe(0n);
      for (const tokens of [1n, 1_000n, 1_000_000n, TOTAL_SUPPLY])
        expect(quoteSell(atMinimum, tokens)).toBeNull();
    }
  });

  test("holds on pools of every size and price", () => {
    const random = generator(20261111n);
    const real = TEMPLATE_POOL;
    let sellable = 0;
    for (let i = 0; i < 3_000; i++) {
      // Liquidity from a launch's down to a millionth of it, a price from
      // the minimum up to a thousand times it, in steps of every size.
      const liquidity =
        real.liquidity / (1n + random.below(1n << random.below(21n)));
      const sqrtPrice =
        real.sqrtMinPrice + random.below(1n << (1n + random.below(70n)));
      const pool = { ...real, liquidity, sqrtPrice };
      const most = maxSellTokens(pool);
      expect(quoteSell(pool, most + 1n)).toBeNull();
      if (most > 0n) {
        sellable += 1;
        expect(quoteSell(pool, most)).not.toBeNull();
      } else {
        // Then no amount sells: none of any size.
        for (let bits = 0n; bits < 64n; bits += 3n)
          expect(quoteSell(pool, 1n << bits)).toBeNull();
      }
    }
    expect(sellable).toBeGreaterThan(1_500);
    expect(sellable).toBeLessThan(3_000);
  });

  test("stops where the pool would pay more than a u64 holds", () => {
    // No Bench pool holds 18 billion SOL. Still: in a pool that did, the
    // most to sell is what brings the largest u64 of lamports, long before
    // the range's minimum. Here a base unit is worth 6.25 lamports, and a
    // quarter of a lamport where that sale ends.
    const pool = {
      ...TEMPLATE_POOL,
      sqrtMinPrice: 2n,
      initSqrtPrice: 2n,
      sqrtPrice: 5n << 63n,
      liquidity: 1n << 127n,
    };
    // Where a sale of `tokens` ends and what it is paid, by the formulas alone.
    const sale = (tokens: bigint) => {
      const next = roundedUp(
        pool.liquidity * pool.sqrtPrice,
        pool.liquidity + tokens * pool.sqrtPrice
      );
      return { next, paid: (pool.liquidity * (pool.sqrtPrice - next)) >> 128n };
    };
    const most = maxSellTokens(pool);
    expect(most > 1n << 62n && most < U64_MAX).toBe(true);
    // It pays the largest u64, and one base unit more would pay past it,
    // far above the range's minimum.
    expect(sale(most).paid).toBe(U64_MAX);
    expect(sale(most + 1n).paid > U64_MAX).toBe(true);
    expect(sale(most + 1n).next > 1n << 62n).toBe(true);
    const quote = quoteSell(pool, most)!;
    expect(quote.amountOut + quote.feeLamports).toBe(U64_MAX);
    expect(quoteSell(pool, most + 1n)).toBeNull();
  });

  test("is at most what one trade can carry", () => {
    // A range that reaches down to nearly nothing takes more tokens than a
    // u64 holds: the most to sell is then the largest u64.
    const pool = { ...TEMPLATE_POOL, sqrtMinPrice: 2n, initSqrtPrice: 2n };
    expect(maxSellTokens(pool)).toBe(U64_MAX);
    expect(quoteSell(pool, U64_MAX)!.amountOut > 0n).toBe(true);
    expect(maxSellTokens({ ...pool, sqrtMinPrice: 1n })).toBe(U64_MAX);
    expect(maxSellTokens({ ...pool, sqrtMinPrice: 0n })).toBe(U64_MAX);
    // A price of nothing, or below the minimum, which no pool has: nothing.
    expect(maxSellTokens({ ...TEMPLATE_POOL, sqrtPrice: 0n })).toBe(0n);
    expect(
      maxSellTokens({
        ...TEMPLATE_POOL,
        sqrtPrice: TEMPLATE_POOL.sqrtMinPrice - 1n,
      })
    ).toBe(0n);
  });

  test("one base unit short of the sale that would end one below the minimum", () => {
    // By hand: liquidity = 3 * price * (minimum - 1) at twice the minimum
    // price. A sale of 3 * (minimum + 1) base units takes the price to
    // exactly minimum - 1, with nothing to round up: refused. One base unit
    // less ends above minimum - 1, which rounds up to the minimum itself.
    const minimum = TEMPLATE_POOL.sqrtMinPrice;
    const pool = {
      ...TEMPLATE_POOL,
      sqrtPrice: 2n * minimum,
      liquidity: 3n * (2n * minimum) * (minimum - 1n),
    };
    const refused = 3n * (minimum + 1n);
    expect(quoteSell(pool, refused)).toBeNull();
    expect(maxSellTokens(pool)).toBe(refused - 1n);
    expect(quoteSell(pool, refused - 1n)!.nextSqrtPrice).toBe(minimum);
  });
});

describe("feeNumerator", () => {
  // The template's pool (docs/fee-schedule.md: M0 = 50 SOL).
  const pool = TEMPLATE_POOL;
  const at = (sqrtPrice: bigint) => feeNumerator({ ...pool, sqrtPrice });

  test("the schedule is the template's", () => {
    expect(pool.fee).toEqual({
      cliffFeeNumerator: 15_000_000n,
      baseFeeMode: 3,
      numberOfPeriod: 19,
      sqrtPriceStepBps: 22_803,
      schedulerExpirationDuration: 0xffff_ffff,
      reductionFactor: 600_000n,
    });
    expect(pool.initSqrtPrice).toBe(pool.sqrtMinPrice);
  });

  test("1.5% at the start, 0.06% less from each step's first price on, 0.36% from the last", () => {
    expect(at(pool.sqrtMinPrice)).toBe(15_000_000n);
    expect(at(pool.sqrtMinPrice + 1n)).toBe(15_000_000n);
    for (let k = 1; k <= 19; k++) {
      const fee = 15_000_000n - BigInt(k) * 600_000n;
      expect(at(stepPrice(pool, k) - 1n)).toBe(fee + 600_000n);
      expect(at(stepPrice(pool, k))).toBe(fee);
    }
    // No further steps, however high the price.
    expect(at(stepPrice(pool, 20))).toBe(3_600_000n);
    expect(at(stepPrice(pool, 1_000))).toBe(3_600_000n);
    expect(at(pool.sqrtMaxPrice)).toBe(3_600_000n);
  });

  test("the tiers of docs/fee-schedule.md, by market cap", () => {
    // [from market cap in SOL, fee in parts of 10^9]: the table of section 1.
    const tiers: [bigint, bigint][] = [
      [538n, 14_400_000n],
      [1_546n, 13_800_000n],
      [3_074n, 13_200_000n],
      [5_122n, 12_600_000n],
      [7_690n, 12_000_000n],
      [10_778n, 11_400_000n],
      [14_386n, 10_800_000n],
      [18_513n, 10_200_000n],
      [23_161n, 9_600_000n],
      [28_329n, 9_000_000n],
      [34_017n, 8_400_000n],
      [40_225n, 7_800_000n],
      [46_952n, 7_200_000n],
      [54_200n, 6_600_000n],
      [61_968n, 6_000_000n],
      [70_256n, 5_400_000n],
      [79_063n, 4_800_000n],
      [88_391n, 4_200_000n],
      [98_238n, 3_600_000n],
    ];
    expect(at(sqrtPriceAt(50n * SOL))).toBe(15_000_000n);
    // The table rounds to whole SOL: a SOL below, the tier before; a SOL above, the tier.
    for (const [from, fee] of tiers) {
      expect(at(sqrtPriceAt((from - 1n) * SOL))).toBe(fee + 600_000n);
      expect(at(sqrtPriceAt((from + 1n) * SOL))).toBe(fee);
    }
    expect(at(sqrtPriceAt(1_000_000n * SOL))).toBe(3_600_000n);
  });

  test("counts from the price the schedule started at, not from the range's minimum", () => {
    // No Bench pool starts above its minimum; DAMM v2 would count from the
    // start (its SDK: getFeeMarketCapBaseFeeNumerator).
    const start = 3n * pool.sqrtMinPrice;
    const started = { ...pool, initSqrtPrice: start };
    const step = (k: number) => stepPrice(started, k);
    expect(feeNumerator({ ...started, sqrtPrice: pool.sqrtMinPrice })).toBe(
      15_000_000n
    );
    expect(feeNumerator({ ...started, sqrtPrice: start })).toBe(15_000_000n);
    expect(feeNumerator({ ...started, sqrtPrice: step(1) - 1n })).toBe(
      15_000_000n
    );
    expect(feeNumerator({ ...started, sqrtPrice: step(1) })).toBe(14_400_000n);
    expect(feeNumerator({ ...started, sqrtPrice: step(19) })).toBe(3_600_000n);
    // Far below the start it is still the cliff fee, never more: also where
    // the steps are short (the 1,000 SOL template's are 46.9% of the price).
    const far = {
      ...THOUSAND_SOL_POOL,
      initSqrtPrice: 100n * THOUSAND_SOL_POOL.sqrtMinPrice,
    };
    expect(far.fee.sqrtPriceStepBps).toBe(4_690);
    expect(feeNumerator({ ...far, sqrtPrice: far.sqrtMinPrice })).toBe(
      15_000_000n
    );
    expect(feeNumerator({ ...far, sqrtPrice: 2n * far.sqrtMinPrice })).toBe(
      15_000_000n
    );
    expect(feeNumerator({ ...far, sqrtPrice: 1n })).toBe(15_000_000n);
  });

  test("follows the pool's own schedule", () => {
    // The 0.5 SOL template's steps lie ten times further apart.
    const other = HALF_SOL_POOL;
    expect(other.fee.sqrtPriceStepBps).toBe(232_768);
    expect(
      feeNumerator({ ...other, sqrtPrice: stepPrice(other, 1) - 1n })
    ).toBe(15_000_000n);
    expect(feeNumerator({ ...other, sqrtPrice: stepPrice(other, 1) })).toBe(
      14_400_000n
    );
    // And whatever fees and steps a pool names.
    const own = {
      ...pool,
      fee: {
        ...pool.fee,
        cliffFeeNumerator: 20_000_000n,
        numberOfPeriod: 4,
        reductionFactor: 1_000_000n,
      },
    };
    expect(feeNumerator({ ...own, sqrtPrice: own.sqrtMinPrice })).toBe(
      20_000_000n
    );
    expect(feeNumerator({ ...own, sqrtPrice: stepPrice(own, 3) })).toBe(
      17_000_000n
    );
    expect(feeNumerator({ ...own, sqrtPrice: stepPrice(own, 4) })).toBe(
      16_000_000n
    );
    expect(feeNumerator({ ...own, sqrtPrice: stepPrice(own, 5) })).toBe(
      16_000_000n
    );
  });

  test("refuses a pool whose fee isn't a Bench pool's", () => {
    const refused = "Not a Bench pool";
    // Another base fee mode: the market-cap schedule, exponential.
    const exponential = { ...pool, fee: { ...pool.fee, baseFeeMode: 4 } };
    // A schedule that ends: 90 seconds after the launch.
    const ending = {
      ...pool,
      fee: { ...pool.fee, schedulerExpirationDuration: 90 },
    };
    // Fees in both tokens.
    const inBoth = { ...pool, collectFeeMode: 0 };
    // DAMM v2's dynamic fee on top of the schedule's: such a pool fills for
    // less than the schedule alone says.
    const volatile = { ...pool, dynamicFee: true };
    for (const other of [exponential, ending, inBoth, volatile]) {
      expect(() => feeNumerator(other)).toThrow(refused);
      expect(() => quoteBuy(other, SOL)).toThrow(refused);
      expect(() => quoteSell(other, 1_000_000n)).toThrow(refused);
      expect(() => maxSellTokens(other)).toThrow(refused);
    }
    expect(() => feeNumerator(pool)).not.toThrow();
  });
});

describe("quoteBuy and quoteSell", () => {
  const pool = TEMPLATE_POOL;

  test("a quote names the trade it is for", () => {
    const buy = quoteBuy(pool, SOL)!;
    expect(buy.side).toBe("buy");
    expect(buy.amountIn).toBe(SOL);
    expect(buy.feeNumerator).toBe(15_000_000n);
    expect(buy.feeLamports).toBe(15_000_000n);
    expect(buy.nextSqrtPrice > pool.sqrtPrice).toBe(true);
    const sell = quoteSell(
      { ...pool, sqrtPrice: buy.nextSqrtPrice },
      buy.amountOut
    )!;
    expect(sell.side).toBe("sell");
    expect(sell.amountIn).toBe(buy.amountOut);
    expect(sell.feeNumerator).toBe(15_000_000n);
    expect(sell.nextSqrtPrice < buy.nextSqrtPrice).toBe(true);
  });

  test("only an amount a token account can hold, and not zero", () => {
    for (const quote of [quoteBuy, quoteSell]) {
      expect(quote(pool, 0n)).toBeNull();
      expect(quote(pool, -1n)).toBeNull();
      expect(quote(pool, U64_MAX + 1n)).toBeNull();
    }
    // The largest u64 is an amount: a buy fills it (the vectors hold one of
    // half as much), a sale is far more than the pool can pay for.
    expect(quoteBuy(pool, U64_MAX)!.amountIn).toBe(U64_MAX);
    expect(quoteSell(pool, U64_MAX)).toBeNull();
    // Nor does a quote bring more than a token account can hold. No pool
    // holds that many tokens; at a price of nearly nothing the curve alone
    // would give them.
    const worthless = { ...pool, sqrtMinPrice: 2n, initSqrtPrice: 2n };
    expect(quoteBuy({ ...worthless, sqrtPrice: 2n }, SOL)).toBeNull();
    expect(
      quoteBuy({ ...worthless, sqrtPrice: 1n << 40n }, SOL)
    ).not.toBeNull();
  });

  test("nothing from a pool without liquidity, or a disabled one", () => {
    expect(quoteBuy({ ...pool, liquidity: 0n }, SOL)).toBeNull();
    expect(quoteSell({ ...pool, liquidity: 0n }, 1_000_000n)).toBeNull();
    expect(maxSellTokens({ ...pool, liquidity: 0n })).toBe(0n);
    expect(quoteBuy({ ...pool, poolStatus: 1 }, SOL)).toBeNull();
    expect(quoteSell({ ...pool, poolStatus: 1 }, 1_000_000n)).toBeNull();
    expect(maxSellTokens({ ...pool, poolStatus: 1 })).toBe(0n);
    expect(maxSellTokens(pool) > 0n).toBe(true);
  });

  test("buying and selling straight back never pays", () => {
    const random = generator(7n);
    let trips = 0;
    for (const { pool } of cases.filter((_, index) => index % 9 === 0)) {
      if (pool.poolStatus !== 0) continue;
      for (let i = 0; i < 12; i++) {
        const lamports = 1n + random.below(1n << (1n + random.below(44n)));
        const buy = quoteBuy(pool, lamports);
        if (!buy) continue;
        const after = { ...pool, sqrtPrice: buy.nextSqrtPrice };
        // More SOL never buys fewer tokens.
        const more = quoteBuy(pool, lamports + 1n + random.below(lamports));
        if (more) expect(more.amountOut >= buy.amountOut).toBe(true);
        // What was bought can be sold again, and no more than it and what
        // was there before.
        expect(
          maxSellTokens(after) >= buy.amountOut || maxSellTokens(after) === 0n
        ).toBe(true);
        const back = quoteSell(after, buy.amountOut);
        if (!back) continue;
        trips += 1;
        // Both fees and every rounding are the trader's loss, and the price
        // doesn't end below where it began.
        expect(
          back.amountOut + back.feeLamports + buy.feeLamports <= lamports
        ).toBe(true);
        expect(back.nextSqrtPrice >= pool.sqrtPrice).toBe(true);
        // More tokens never bring less SOL.
        const less = quoteSell(after, 1n + random.below(buy.amountOut));
        if (less) expect(less.amountOut <= back.amountOut).toBe(true);
      }
    }
    expect(trips).toBeGreaterThan(300);
  });
});

describe("minimumOut", () => {
  test("by default 2.5% below the quote, rounded up: a fill more than 2.5% worse is refused, to the unit", () => {
    expect(DEFAULT_SLIPPAGE_BPS).toBe(250n);
    expect(minimumOut(1_000_000n)).toBe(975_000n);
    // 403,333,660.275 of 413,675,549.
    expect(minimumOut(413_675_549n)).toBe(403_333_661n);
    // 97.5 of 100 (97 would be 3% worse), 38.025 of 39, 39 of 40.
    expect(minimumOut(100n)).toBe(98n);
    expect(minimumOut(39n)).toBe(39n);
    expect(minimumOut(40n)).toBe(39n);
    // A trade quoted to bring something is never filled for nothing.
    expect(minimumOut(1n)).toBe(1n);
    expect(minimumOut(2n)).toBe(2n);
    expect(minimumOut(0n)).toBe(0n);
    expect(minimumOut(U64_MAX)).toBe((U64_MAX * 9_750n + 9_999n) / 10_000n);
    // Never more than the quote itself.
    for (const amount of [1n, 2n, 39n, 40n, 41n, 100n, 1_000_001n, U64_MAX])
      expect(minimumOut(amount) <= amount).toBe(true);
  });

  test("the member's own slippage: every preset, and anything from 0.1% to 25%", () => {
    expect([MIN_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS]).toEqual([10n, 2_500n]);
    // 0.5%, 1%, 2.5%, 5% and 10%.
    expect(SLIPPAGE_PRESETS_BPS).toEqual([50n, 100n, 250n, 500n, 1_000n]);
    expect(
      SLIPPAGE_PRESETS_BPS.map((bps) => minimumOut(1_000_000n, bps))
    ).toEqual([995_000n, 990_000n, 975_000n, 950_000n, 900_000n]);
    // The bounds: 0.1% and 25%.
    expect(minimumOut(1_000_000n, 10n)).toBe(999_000n);
    expect(minimumOut(1_000_000n, 2_500n)).toBe(750_000n);
    // Rounded up at any slippage: 372,307,994.1 and 310,256,661.75 of
    // 413,675,549; 998.001 of 999; 2.25 of 3.
    expect(minimumOut(413_675_549n, 1_000n)).toBe(372_307_995n);
    expect(minimumOut(413_675_549n, 2_500n)).toBe(310_256_662n);
    expect(minimumOut(999n, 10n)).toBe(999n);
    expect(minimumOut(3n, 2_500n)).toBe(3n);
    // Never nothing for a quote of something, even at 25%.
    expect(minimumOut(1n, 2_500n)).toBe(1n);
  });

  test("no slippage outside 0.1% to 25%, and no negative amount", () => {
    for (const bps of [0n, 9n, 2_501n, 10_000n, -1n])
      expect(() => minimumOut(1_000_000n, bps)).toThrow(
        "The slippage is between 0.1% and 25%"
      );
    expect(() => minimumOut(-1n)).toThrow("can't be negative");
  });

  test("is held against what the trader receives, as the program holds it", () => {
    // The program filled these with exactly what they bring as their
    // minimum, and refused them with one more.
    const exact = cases.filter(
      ({ vector }) => vector.filled && vector.minimumOut !== "0"
    );
    expect(exact.length).toBeGreaterThanOrEqual(4);
    for (const entry of exact)
      expect(quoteOf(entry)!.amountOut).toBe(BigInt(entry.vector.minimumOut));
    // So a trade sent with the quote's minimum fills unless the price has
    // moved by more than the slippage.
    for (const entry of cases) {
      const quote = quoteOf(entry);
      if (!quote) continue;
      const least = minimumOut(quote.amountOut);
      expect(least <= quote.amountOut).toBe(true);
      // The smallest whole amount that isn't more than 2.5% below the quote.
      expect(least * 10_000n >= quote.amountOut * 9_750n).toBe(true);
      expect((least - 1n) * 10_000n < quote.amountOut * 9_750n).toBe(true);
      // And never nothing.
      expect(least >= 1n).toBe(true);
    }
  });

  test("the fee's scale", () => {
    expect(FEE_DENOMINATOR).toBe(1_000_000_000n);
  });
});
