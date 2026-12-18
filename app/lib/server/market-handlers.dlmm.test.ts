import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SalePhase } from "../../generated/bench";
import { tokenMarketCapLamports } from "../market/numbers";
import type {
  MarketSale,
  MarketSaleTokenPayload,
  SolUsdRate,
} from "../market/types";
import {
  amountOf,
  handleMarketToken,
  type MarketTokenDependencies,
  type ReadSnapshot,
} from "./market-handlers";
import type { SaleTemplate } from "./sale-book";
import { RECORDED_LAUNCHES, RECORDED_M0 } from "./test-dlmm-market";
import { saleMint, SOL } from "./test-market";

/**
 * GET /api/market/tokens/<number> (market-handlers.ts) where Meteora DLMM
 * Pro is concerned: a trusted sale shown while new launches go to DLMM Pro,
 * which starts where DLMM Pro's price grid puts it and projects on DLMM
 * Pro's curve, held against the launches the real program made there; and
 * a live token on DLMM Pro, answered as any token is. market-handlers.test.ts
 * holds everything else.
 */

const RATE: SolUsdRate = { usd: 163.42, asOf: 1_762_810_830, stale: false };
const READ_AT = 1_762_810_835;
/** When the sale's own figures were read. */
const FIGURES_AT = 1_762_810_833;
/** 100 SOL, the template of the record's DLMM Pro launches. */
const M0 = RECORDED_M0;

/** What the handlers wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

/**
 * The route's dependencies: no live token but what `snapshot` has, and TT
 * 31's open sale with `presaleTotal` in it, under `template`.
 */
function deps(
  fields: {
    snapshot?: ReadSnapshot;
    template?: SaleTemplate | null;
    presaleTotal?: bigint;
  } = {}
): MarketTokenDependencies {
  return {
    snapshot: async () =>
      fields.snapshot ?? { tokens: [], leftOut: 0, readAt: READ_AT },
    solUsd: async () => RATE,
    chart: () => "none",
    connections: async () => null,
    confirmedOwners: async () => null,
    storedPulls: async () => ({ pulls: [], stored: 0 }),
    readBehind: () => {},
    holders: async () => null,
    chartReady: () => true,
    listedSale: async (number) =>
      number === "31" ? { number: 31, mint: saleMint(31) } : null,
    saleFigures: async (number) =>
      number === "31"
        ? {
            phase: SalePhase.Open,
            closedAt: 0n,
            presaleTotal: fields.presaleTotal ?? SOL,
            depositors: 3,
            readAt: FIGURES_AT,
            stale: false,
          }
        : null,
    template: async () =>
      fields.template === undefined
        ? { startingMarketCap: M0, dlmmTickSpacing: 32 }
        : fields.template,
    saleOwnerConfirmed: async () => false,
    trends: async () => new Map(),
    now: () => READ_AT * 1000,
  };
}

/** TT 31's sale as the route answers it with `deps`. */
async function saleOf(
  fields: Parameters<typeof deps>[0] = {}
): Promise<MarketSale> {
  const response = await handleMarketToken("31", deps(fields));
  expect(response.status).toBe(200);
  return ((await response.json()) as MarketSaleTokenPayload).sale;
}

describe("a trusted sale while new launches go to DLMM Pro", () => {
  test("the start a token really has there, and what the launch would open at on DLMM Pro's curve: exactly what the real program's 1 SOL launch did", async () => {
    // launches[3]: a trusted sale of 1 SOL.
    const launch = RECORDED_LAUNCHES[3];
    expect(launch.presaleLamports).toBe("1000000000");
    const sale = await saleOf({ presaleTotal: SOL });
    expect(sale).toMatchObject({
      number: 31,
      committed: amountOf(SOL, RATE),
      // Not the 100 SOL of the settings: the floor DLMM Pro's grid puts
      // nearest it, 100.017488818 SOL.
      startingMarketCap: amountOf(100_017_488_818n, RATE),
      projected: {
        marketCap: amountOf(
          tokenMarketCapLamports(BigInt(launch.after.sqrtPrice)),
          RATE
        ),
        tokens: launch.tokensBought,
      },
    });
    expect(sale.startingMarketCap?.sol).toBe("100.017488818");
    expect(errors).toEqual([]);
  });

  test("with nothing committed it would open at that start, with no tokens bought", async () => {
    const sale = await saleOf({ presaleTotal: 0n });
    expect(sale.projected).toEqual({
      marketCap: sale.startingMarketCap!,
      tokens: "0",
    });
    expect(sale.startingMarketCap?.lamports).toBe("100017488818");
  });

  test("every launch the real program made, as its sale would have been shown", async () => {
    for (const launch of RECORDED_LAUNCHES) {
      const sale = await saleOf({
        presaleTotal: BigInt(launch.presaleLamports),
      });
      expect([launch.presaleLamports, sale.projected]).toEqual([
        launch.presaleLamports,
        {
          marketCap: amountOf(
            tokenMarketCapLamports(BigInt(launch.after.sqrtPrice)),
            RATE
          ),
          tokens: launch.tokensBought,
        },
      ]);
    }
  });

  test("settings without a template: no start and no projection, a tick spacing or not", async () => {
    const sale = await saleOf({
      // A spacing beside no template is no template the book gives.
      template: {
        startingMarketCap: null,
        dlmmTickSpacing: 32,
      } as unknown as SaleTemplate,
    });
    expect(sale).toMatchObject({ startingMarketCap: null, projected: null });
  });

  test("a tick spacing that is no number is no reading of the settings, and one no template can have makes no projection: 503 unavailable", async () => {
    for (const not of ["32", 32n, null, {}, [32]]) {
      const response = await handleMarketToken(
        "31",
        deps({
          template: {
            startingMarketCap: M0,
            dlmmTickSpacing: not,
          } as unknown as SaleTemplate,
        })
      );
      expect([not, response.status]).toEqual([not, 503]);
      expect(await response.json()).toEqual({
        error: {
          code: "unavailable",
          message: "The Trusted Sale can't be read right now",
        },
      });
    }
    // Not read: nothing to log.
    expect(errors).toEqual([]);
    for (const spacing of [0, 1.5, 4_097]) {
      errors.length = 0;
      const response = await handleMarketToken(
        "31",
        deps({ template: { startingMarketCap: M0, dlmmTickSpacing: spacing } })
      );
      expect([spacing, response.status]).toEqual([spacing, 503]);
      expect(errors).toEqual(["[market] token failed"]);
    }
  });
});
