/**
 * The fee against Meteora's SDK: the 31 bytes of every schedule the SDK
 * encoded, the fee at every price and time it was asked for, and the parts
 * of every trade's fee it quoted (sdk-parity.vectors.json, written by
 * spike/scripts/22-dlmm-vectors.ts). Then what must hold for any schedule.
 * No network:
 *   bun test --conditions=react-server app/lib/dlmm
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import program from "../../../anchor/programs/bench/tests/fixtures/dlmm_math.vectors.json";
import { propertyOptions } from "../property-testing";
import {
  BENCH_FEE_CLIFF_NUMERATOR,
  BENCH_FEE_EXPIRATION,
  BENCH_FEE_NUMBER_OF_PERIOD,
  BENCH_FEE_REDUCTION_FACTOR,
  SCHEDULER_DATA_SIZE,
  decodeMarketCapScheduler,
  encodeMarketCapScheduler,
  schedulerFeeNumerator,
  schedulerPeriod,
  splitFee,
  type MarketCapScheduler,
} from "./fee";
import { isqrt, TOTAL_SUPPLY } from "../launch-template";
import { FEE_DENOMINATOR, MAX_SQRT_PRICE, MIN_SQRT_PRICE } from "./program";
import { VECTORS, fromHex, poolNamed, toHex } from "./test-pools";

const U64_MAX = (1n << 64n) - 1n;

/** Bench's schedule with a step. */
const bench = (sqrtPriceStepBps: number): MarketCapScheduler => ({
  cliffFeeNumerator: BENCH_FEE_CLIFF_NUMERATOR,
  reductionFactor: BENCH_FEE_REDUCTION_FACTOR,
  sqrtPriceStepBps,
  schedulerExpirationDuration: BENCH_FEE_EXPIRATION,
  numberOfPeriod: BENCH_FEE_NUMBER_OF_PERIOD,
});

const schedulerArb: fc.Arbitrary<MarketCapScheduler> = fc.record({
  cliffFeeNumerator: fc.bigInt({ min: 0n, max: U64_MAX }),
  reductionFactor: fc.bigInt({ min: 0n, max: U64_MAX }),
  sqrtPriceStepBps: fc.integer({ min: 0, max: 0xffff_ffff }),
  schedulerExpirationDuration: fc.integer({ min: 0, max: 0xffff_ffff }),
  numberOfPeriod: fc.integer({ min: 0, max: 0xffff }),
});

/** A schedule that never falls below nothing, with a step. */
const linearArb: fc.Arbitrary<MarketCapScheduler> = fc
  .record({
    numberOfPeriod: fc.integer({ min: 1, max: 500 }),
    reductionFactor: fc.bigInt({ min: 1n, max: 5_000_000n }),
    floor: fc.bigInt({ min: 0n, max: 100_000_000n }),
    sqrtPriceStepBps: fc.integer({ min: 1, max: 1_000_000 }),
    schedulerExpirationDuration: fc.integer({ min: 1, max: 0xffff_ffff }),
  })
  .map(({ floor, ...rest }) => ({
    ...rest,
    cliffFeeNumerator:
      floor + BigInt(rest.numberOfPeriod) * rest.reductionFactor,
  }));

describe("the schedule's 31 bytes", () => {
  test("every schedule the SDK encoded, both ways", () => {
    for (const vector of [...VECTORS.feeData, ...program.feeData]) {
      const scheduler: MarketCapScheduler = {
        cliffFeeNumerator: BigInt(vector.cliffFeeNumerator),
        reductionFactor: BigInt(vector.reductionFactor),
        sqrtPriceStepBps: vector.sqrtPriceStepBps,
        schedulerExpirationDuration: vector.schedulerExpirationDuration,
        numberOfPeriod: vector.numberOfPeriod,
      };
      expect(toHex(encodeMarketCapScheduler(scheduler))).toBe(vector.data);
      expect(decodeMarketCapScheduler(fromHex(vector.data))).toEqual(scheduler);
    }
    expect(VECTORS.feeData.length).toBeGreaterThan(20);
  });

  test("Bench's schedule at the planned steps, byte for byte", () => {
    // 100 SOL at tick spacing 32 (step 15,968) and at 64 (15,995).
    expect(toHex(encodeMarketCapScheduler(bench(15_968)))).toBe(
      "c0e1e40000000000c027090000000000603e0000ffffffff13000000000000"
    );
    expect(toHex(encodeMarketCapScheduler(bench(15_995)))).toBe(
      "c0e1e40000000000c0270900000000007b3e0000ffffffff13000000000000"
    );
    // The program's file has the same for the pools it creates.
    expect(program.pools.map((pool) => pool.baseFeeData)).toEqual([
      toHex(encodeMarketCapScheduler(bench(15_968))),
      toHex(encodeMarketCapScheduler(bench(15_995))),
    ]);
  });

  test("decoding what was encoded gives the schedule back", () => {
    fc.assert(
      fc.property(schedulerArb, (scheduler) => {
        const data = encodeMarketCapScheduler(scheduler);
        expect(data).toHaveLength(SCHEDULER_DATA_SIZE);
        expect(decodeMarketCapScheduler(data)).toEqual(scheduler);
        // The last five bytes are padding.
        expect([...data.subarray(26)]).toEqual([0, 0, 0, 0, 0]);
      }),
      propertyOptions()
    );
  });

  test("encoding what was decoded gives the bytes back, but for the padding", () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 31, maxLength: 31 }), (data) => {
        const again = encodeMarketCapScheduler(decodeMarketCapScheduler(data));
        expect([...again.subarray(0, 26)]).toEqual([...data.subarray(0, 26)]);
      }),
      propertyOptions()
    );
  });

  test("it reads a slice of a larger buffer where the slice is", () => {
    const account = new Uint8Array(200);
    account.set(encodeMarketCapScheduler(bench(15_968)), 100);
    expect(decodeMarketCapScheduler(account.subarray(100, 131))).toEqual(
      bench(15_968)
    );
  });

  test("no value that doesn't fit its field, and no other length", () => {
    const fits = bench(1);
    for (const wrong of [
      { cliffFeeNumerator: U64_MAX + 1n },
      { cliffFeeNumerator: -1n },
      { reductionFactor: U64_MAX + 1n },
      { sqrtPriceStepBps: 0x1_0000_0000 },
      { sqrtPriceStepBps: -1 },
      { sqrtPriceStepBps: 1.5 },
      { schedulerExpirationDuration: 0x1_0000_0000 },
      { numberOfPeriod: 0x1_0000 },
    ])
      expect(() => encodeMarketCapScheduler({ ...fits, ...wrong })).toThrow(
        RangeError
      );
    expect(() => decodeMarketCapScheduler(new Uint8Array(30))).toThrow(
      RangeError
    );
    expect(() => decodeMarketCapScheduler(new Uint8Array(32))).toThrow(
      RangeError
    );
  });
});

describe("the fee at a price", () => {
  test("every fee the SDK gave, at every price and time", () => {
    let count = 0;
    for (const schedule of VECTORS.feeNumerators) {
      const scheduler = decodeMarketCapScheduler(fromHex(schedule.data));
      const init = BigInt(schedule.initSqrtPrice);
      for (const point of schedule.points) {
        const fee = schedulerFeeNumerator(
          scheduler,
          init,
          BigInt(point.sqrtPrice),
          {
            activationPoint: BigInt(schedule.activationPoint),
            currentPoint: BigInt(point.currentPoint),
          }
        );
        expect(`${schedule.note}, ${point.note}: ${fee}`).toBe(
          `${schedule.note}, ${point.note}: ${point.feeNumerator}`
        );
        count++;
      }
    }
    expect(count).toBeGreaterThan(200);
  });

  test("without a clock it is the fee of a schedule that hasn't run out", () => {
    for (const schedule of VECTORS.feeNumerators) {
      const scheduler = decodeMarketCapScheduler(fromHex(schedule.data));
      const start = BigInt(schedule.activationPoint);
      const end = start + BigInt(scheduler.schedulerExpirationDuration);
      for (const point of schedule.points) {
        const now = BigInt(point.currentPoint);
        if (now < start || now > end) continue;
        expect(
          schedulerFeeNumerator(
            scheduler,
            BigInt(schedule.initSqrtPrice),
            BigInt(point.sqrtPrice)
          )
        ).toBe(BigInt(point.feeNumerator));
      }
    }
  });

  test("the vectors hold each of Bench's steps where it begins and one below", () => {
    const planned = VECTORS.feeNumerators.filter((schedule) =>
      schedule.note.startsWith("Bench's schedule for a start of 100000000000")
    );
    expect(planned).toHaveLength(2);
    for (const schedule of planned) {
      const fee = (note: string) =>
        schedule.points.find((point) => point.note === note)!.feeNumerator;
      expect(fee("the start")).toBe("15000000");
      expect(fee("one below the start")).toBe("15000000");
      expect(fee("the lowest price there is")).toBe("15000000");
      for (let step = 1; step <= 19; step++) {
        expect(fee(`one below where step ${step} begins`)).toBe(
          String(15_000_000 - 600_000 * (step - 1))
        );
        expect(fee(`where step ${step} begins`)).toBe(
          String(15_000_000 - 600_000 * step)
        );
      }
      // No step after the last.
      expect(fee("where step 20 begins")).toBe("3600000");
      expect(fee("the highest price there is")).toBe("3600000");
      // The clock: the lowest fee before the pool's creation and after the
      // schedule's end, and the price's own fee up to its last second.
      expect(fee("in step 2, the second the pool was created")).toBe(
        "13800000"
      );
      expect(fee("in step 2, the schedule's last second")).toBe("13800000");
      expect(fee("in step 2, a second after the schedule ended")).toBe(
        "3600000"
      );
      expect(fee("in step 2, a second before the pool was created")).toBe(
        "3600000"
      );
    }
  });

  test("Bench's schedule by hand: 1.5% falling by 0.06% a step to 0.36%", () => {
    const start = 1_273_057_583_493_198_633n;
    const schedule = bench(15_968);
    const at = (sqrtPrice: bigint) =>
      schedulerFeeNumerator(schedule, start, sqrtPrice);
    expect(at(start)).toBe(15_000_000n);
    // One step is 15,968 basis points of the starting sqrt price: 159.68%.
    const step = (start * 15_968n + 9_999n) / 10_000n;
    expect(at(start + step - 1n)).toBe(15_000_000n);
    expect(at(start + step)).toBe(14_400_000n);
    expect(at(start + 19n * step)).toBe(3_600_000n);
    expect(at(start + 500n * step)).toBe(3_600_000n);
    expect((at(start) * 10_000n) / FEE_DENOMINATOR).toBe(150n);
    expect((at(start + 19n * step) * 10_000n) / FEE_DENOMINATOR).toBe(36n);
  });

  test("the tiers of docs/fee-schedule.md by market cap: from the start's 100.017 SOL, a step of 15,968, each within 0.07% of the table's", () => {
    const SOL = 1_000_000_000n;
    // A launch's pool at tick spacing 32 starts at 100.017488818 SOL of
    // market cap (section 6), and its schedule's step is 15,968.
    const start = 100_017_488_818n;
    const fresh = poolNamed("fresh");
    expect(fresh.fee.sqrtPriceStepBps).toBe(15_968);
    /** The fee at a market cap in lamports: the sqrt price of a base unit's price, in 64.64. */
    const at = (lamports: bigint) =>
      schedulerFeeNumerator(
        fresh.fee,
        fresh.floor.sqrtPrice,
        isqrt((lamports << 128n) / TOTAL_SUPPLY)
      );
    expect(at(start)).toBe(15_000_000n);
    // Section 1's table, from market cap in SOL, rounded down. DLMM Pro's
    // boundaries lie at start × (1 + k × 1.5968)².
    const table = [
      674n,
      1_759n,
      3_354n,
      5_458n,
      8_073n,
      11_198n,
      14_833n,
      18_978n,
      23_633n,
      28_798n,
      34_473n,
      40_659n,
      47_354n,
      54_560n,
      62_275n,
      70_501n,
      79_237n,
      88_482n,
      98_238n,
    ];
    for (const [i, from] of table.entries()) {
      const k = BigInt(i + 1);
      const boundary = (start * (10_000n + 15_968n * k) ** 2n) / 10_000n ** 2n;
      const off =
        boundary > from * SOL ? boundary - from * SOL : from * SOL - boundary;
      expect(off * 10_000n <= from * SOL * 7n).toBe(true);
      // A SOL below, the tier before; a SOL above, the tier.
      expect(at(boundary - SOL)).toBe(15_000_000n - (k - 1n) * 600_000n);
      expect(at(boundary + SOL)).toBe(15_000_000n - k * 600_000n);
    }
    // The floor from 98,232 SOL on.
    expect(
      (start * (10_000n + 15_968n * 19n) ** 2n) / 10_000n ** 2n / SOL
    ).toBe(98_231n);
    expect(at(1_000_000n * SOL)).toBe(3_600_000n);
  });

  test("the fee never rises with the price, and stays between the cliff and the last step", () => {
    fc.assert(
      fc.property(
        linearArb,
        fc.bigInt({ min: MIN_SQRT_PRICE, max: MAX_SQRT_PRICE }),
        fc.bigInt({ min: MIN_SQRT_PRICE, max: MAX_SQRT_PRICE }),
        fc.bigInt({ min: MIN_SQRT_PRICE, max: 1n << 90n }),
        (scheduler, a, b, init) => {
          const [low, high] = a < b ? [a, b] : [b, a];
          const [atLow, atHigh] = [low, high].map((price) =>
            schedulerFeeNumerator(scheduler, init, price)
          );
          expect(atHigh <= atLow).toBe(true);
          expect(atLow <= scheduler.cliffFeeNumerator).toBe(true);
          expect(
            atHigh >=
              scheduler.cliffFeeNumerator -
                BigInt(scheduler.numberOfPeriod) * scheduler.reductionFactor
          ).toBe(true);
          // At or below the start it is the cliff fee.
          expect(schedulerFeeNumerator(scheduler, init, init)).toBe(
            scheduler.cliffFeeNumerator
          );
        }
      ),
      propertyOptions()
    );
  });

  test("a step begins exactly where the price has risen by that many basis points", () => {
    fc.assert(
      fc.property(
        linearArb,
        fc.bigInt({ min: MIN_SQRT_PRICE, max: 1n << 80n }),
        fc.integer({ min: 1, max: 600 }),
        (scheduler, init, step) => {
          // The lowest price with `step` steps passed.
          const edge =
            init +
            (BigInt(step) * BigInt(scheduler.sqrtPriceStepBps) * init +
              9_999n) /
              10_000n;
          const most = scheduler.numberOfPeriod;
          expect(schedulerPeriod(scheduler, init, edge)).toBe(
            Math.min(step, most)
          );
          expect(schedulerPeriod(scheduler, init, edge - 1n)).toBe(
            Math.min(step - 1, most)
          );
        }
      ),
      propertyOptions()
    );
  });

  test("a schedule that isn't one is refused", () => {
    // No step.
    expect(() => schedulerFeeNumerator(bench(0), 100n, 200n)).toThrow(
      RangeError
    );
    // But at the start no step is needed, as in the SDK.
    expect(schedulerFeeNumerator(bench(0), 100n, 100n)).toBe(15_000_000n);
    // Falls below nothing.
    expect(() =>
      schedulerFeeNumerator(
        { ...bench(1), reductionFactor: 1_000_000n },
        100n,
        10_000n
      )
    ).toThrow(RangeError);
  });
});

describe("the parts of a trade's fee", () => {
  /** What a quoted trade's fee came to, and whether the trade moved anything. */
  const fees = (
    side: "buy" | "sell",
    trade: {
      amountIn: string;
      outAmount: string;
      mmFee: string;
      protocolFee: string;
      hostFee: string;
      partnerFee: string;
    }
  ) => {
    const parts = {
      positions: BigInt(trade.mmFee),
      meteora: BigInt(trade.protocolFee),
      referral: BigInt(trade.hostFee),
      partner: BigInt(trade.partnerFee),
    };
    const fee =
      parts.positions + parts.meteora + parts.referral + parts.partner;
    return {
      parts,
      fee,
      // A buy's amount after its fee, or a sale's proceeds before theirs.
      moved:
        side === "buy"
          ? BigInt(trade.amountIn) - fee > 0n
          : BigInt(trade.outAmount) + fee > 0n,
    };
  };

  test("every fee the SDK split, with and without a referral and a partner's share, and in a launch pool", () => {
    let count = 0;
    const seen = { referral: 0, partner: 0, unmoved: 0, launchReferral: 0 };
    for (const state of VECTORS.states) {
      const partnerFeeBps = state.name === "with-a-partner-share" ? 2_000 : 0;
      const launchPool = state.name === "as-a-launch-pool";
      for (const side of ["buy", "sell"] as const)
        for (const trade of side === "buy" ? state.buys : state.sells) {
          // Only a trade the pool takes whole pays a fee that is split.
          if ("error" in trade || trade.amountLeft !== "0") continue;
          const { parts, fee, moved } = fees(side, trade);
          expect({
            state: state.name,
            amountIn: trade.amountIn,
            ...splitFee({
              fee,
              moved,
              referral: trade.referral,
              partnerFeeBps,
              hasPartner: true,
              launchPool,
            }),
          }).toEqual({ state: state.name, amountIn: trade.amountIn, ...parts });
          count++;
          if (parts.referral > 0n) seen.referral++;
          if (parts.partner > 0n) seen.partner++;
          if (!moved && fee > 0n) seen.unmoved++;
          if (launchPool && parts.referral > 0n) seen.launchReferral++;
        }
    }
    expect(count).toBeGreaterThan(300);
    expect(seen.referral).toBeGreaterThan(20);
    expect(seen.partner).toBeGreaterThan(3);
    expect(seen.unmoved).toBeGreaterThan(3);
    expect(seen.launchReferral).toBeGreaterThan(3);
  });

  test("by hand: 10% to Meteora, of which 20% to the referral, the rest to the positions", () => {
    const of = (fee: bigint, referral: boolean, partnerFeeBps = 0) =>
      splitFee({ fee, moved: true, referral, partnerFeeBps, hasPartner: true });
    expect(of(1_500_000n, false)).toEqual({
      positions: 1_350_000n,
      meteora: 150_000n,
      referral: 0n,
      partner: 0n,
    });
    // A trade that names a referral account: 2% of the fee to it.
    expect(of(1_500_000n, true)).toEqual({
      positions: 1_350_000n,
      meteora: 120_000n,
      referral: 30_000n,
      partner: 0n,
    });
    // A partner's share comes off what the referral left of Meteora's cut.
    expect(of(1_500_000n, true, 2_000)).toEqual({
      positions: 1_350_000n,
      meteora: 96_000n,
      referral: 30_000n,
      partner: 24_000n,
    });
    // Each part rounds down; the positions get what is left.
    expect(of(19n, true)).toEqual({
      positions: 18n,
      meteora: 1n,
      referral: 0n,
      partner: 0n,
    });
    expect(of(9n, true)).toEqual({
      positions: 9n,
      meteora: 0n,
      referral: 0n,
      partner: 0n,
    });
  });

  test("a trade that moved nothing pays its whole fee to Meteora", () => {
    expect(
      splitFee({
        fee: 1n,
        moved: false,
        referral: false,
        partnerFeeBps: 0,
        hasPartner: true,
      })
    ).toEqual({ positions: 0n, meteora: 1n, referral: 0n, partner: 0n });
  });

  test("a launch pool's cut is 20%, and a pool without a partner pays none", () => {
    expect(
      splitFee({
        fee: 1_000n,
        moved: true,
        referral: false,
        partnerFeeBps: 5_000,
        hasPartner: false,
        launchPool: true,
      })
    ).toEqual({ positions: 800n, meteora: 200n, referral: 0n, partner: 0n });
    // The referral's 20% is of the larger cut there: 4% of the fee.
    expect(
      splitFee({
        fee: 1_000n,
        moved: true,
        referral: true,
        partnerFeeBps: 0,
        hasPartner: true,
        launchPool: true,
      })
    ).toEqual({ positions: 800n, meteora: 160n, referral: 40n, partner: 0n });
    // Bench's pools before its config (tokens launched until 2026-12-10)
    // are launch pools without a partner. On a trade made on Bench: 4% of
    // the fee to Bench's referral account, 16% to Meteora and 80% to the
    // program's position.
    expect(
      splitFee({
        fee: 1_500_000n,
        moved: true,
        referral: true,
        partnerFeeBps: 0,
        hasPartner: false,
        launchPool: true,
      })
    ).toEqual({
      positions: 1_200_000n,
      meteora: 240_000n,
      referral: 60_000n,
      partner: 0n,
    });
  });

  test("a pool through Bench's config: its partner, the program's PDA, has no share; 10% to Meteora, of which a fifth (2% of the fee) to a referral, and 90% to the position, half of it the owner's and half Bench's", () => {
    // As the app reads such a pool (pool.ts): a partner, no share, no
    // launch pool.
    const of = (referral: boolean) =>
      splitFee({
        fee: 1_500_000n,
        moved: true,
        referral,
        partnerFeeBps: 0,
        hasPartner: true,
        launchPool: false,
      });
    expect(of(false)).toEqual({
      positions: 1_350_000n,
      meteora: 150_000n,
      referral: 0n,
      partner: 0n,
    });
    // On a trade made on Bench: 2% of the fee to Bench's referral account,
    // 8% to Meteora.
    expect(of(true)).toEqual({
      positions: 1_350_000n,
      meteora: 120_000n,
      referral: 30_000n,
      partner: 0n,
    });
    // The owner's half of what the position earned, and Bench's: 45% of
    // the fee each (docs/fee-schedule.md).
    expect(of(true).positions / 2n).toBe((1_500_000n * 45n) / 100n);
  });

  test("the parts are the fee, whatever it is", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: U64_MAX }),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 5_000 }),
        fc.boolean(),
        fc.boolean(),
        (fee, moved, referral, partnerFeeBps, hasPartner, launchPool) => {
          const parts = splitFee({
            fee,
            moved,
            referral,
            partnerFeeBps,
            hasPartner,
            launchPool,
          });
          expect(
            parts.positions + parts.meteora + parts.referral + parts.partner
          ).toBe(fee);
          for (const part of Object.values(parts))
            expect(part >= 0n).toBe(true);
          // The positions get at least 80% of a trade that moved anything.
          if (moved) expect(parts.positions * 10n >= fee * 8n).toBe(true);
          if (!referral) expect(parts.referral).toBe(0n);
          if (!hasPartner) expect(parts.partner).toBe(0n);
        }
      ),
      propertyOptions()
    );
    expect(() =>
      splitFee({
        fee: -1n,
        moved: true,
        referral: false,
        partnerFeeBps: 0,
        hasPartner: false,
      })
    ).toThrow(RangeError);
  });
});
