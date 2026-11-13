import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { CLOSE_LAPSE, REOPEN_WAIT, SalePhase } from "../../generated/bench";
import { decodeDammPool } from "../damm-pool";
import {
  FEE_FLOOR_MARKET_CAP,
  launchTemplate,
  openingSqrtPrice,
  presaleFee,
  presaleTokens,
  TOTAL_SUPPLY,
} from "../launch-template";
import { effectivePhase } from "../server/launch-chain";
import { tokenMarketCapLamports } from "./numbers";
import { closableFrom, projectedOpening, salePhaseOf } from "./sale";
import { supplyShareLabel } from "./token-page";

const SOL = 1_000_000_000n;
/** The starting market cap every token launches with (docs/creator-withdrawal-model.md, Template). */
const M0 = 50n * SOL;

describe("where a trusted sale stands", () => {
  const CLOSED_AT = 1_800_000_000n;
  const DAY = 24n * 60n * 60n;

  test("an open sale is open, a launched one live, whenever anyone looks", () => {
    for (const now of [0n, CLOSED_AT, CLOSED_AT + 100n * DAY]) {
      expect(salePhaseOf({ phase: SalePhase.Open, closedAt: 0n }, now)).toBe(
        "open"
      );
      expect(
        salePhaseOf({ phase: SalePhase.Live, closedAt: CLOSED_AT }, now)
      ).toBe("live");
    }
    // A sale that reopened after a lapse and wasn't closed again is open,
    // whatever its close was.
    expect(
      salePhaseOf(
        { phase: SalePhase.Open, closedAt: CLOSED_AT },
        CLOSED_AT + DAY
      )
    ).toBe("open");
  });

  test("after a lapse, the owner may close again a day later", () => {
    expect(REOPEN_WAIT).toBe(DAY);
    // Never reopened: nothing holds a close back.
    expect(
      closableFrom({ phase: SalePhase.Open, closedAt: 0n, reopenedAt: 0n })
    ).toBe(0n);
    // Stored as closed and lapsed: a day from the lapse itself.
    const lapse = CLOSED_AT + CLOSE_LAPSE;
    expect(
      closableFrom({
        phase: SalePhase.Closed,
        closedAt: CLOSED_AT,
        reopenedAt: 0n,
      })
    ).toBe(lapse + DAY);
    // Reopened by a deposit or withdrawal, which stored the lapse's time.
    expect(
      closableFrom({
        phase: SalePhase.Open,
        closedAt: 0n,
        reopenedAt: lapse,
      })
    ).toBe(lapse + DAY);
  });

  test("a closed sale is closed for 7 days, and lapsed from the second they are over", () => {
    const closed = { phase: SalePhase.Closed, closedAt: CLOSED_AT };
    expect(CLOSE_LAPSE).toBe(7n * DAY);
    expect(salePhaseOf(closed, CLOSED_AT)).toBe("closed");
    expect(salePhaseOf(closed, CLOSED_AT + 1n)).toBe("closed");
    expect(salePhaseOf(closed, CLOSED_AT + 6n * DAY)).toBe("closed");
    // The last second of the 7 days still belongs to the launch.
    expect(salePhaseOf(closed, CLOSED_AT + 7n * DAY - 1n)).toBe("closed");
    // Exactly 7 days old: open again.
    expect(salePhaseOf(closed, CLOSED_AT + 7n * DAY)).toBe("lapsed");
    expect(salePhaseOf(closed, CLOSED_AT + 7n * DAY + 1n)).toBe("lapsed");
    expect(salePhaseOf(closed, CLOSED_AT + 400n * DAY)).toBe("lapsed");
    // A clock that is behind the close: closed.
    expect(salePhaseOf(closed, CLOSED_AT - DAY)).toBe("closed");
  });

  test("it is the program's rule: lapsed and open are what the backend treats as open", () => {
    const shownAs = {
      [SalePhase.Open]: ["open", "lapsed"],
      [SalePhase.Closed]: ["closed"],
      [SalePhase.Live]: ["live"],
    };
    for (const phase of [SalePhase.Open, SalePhase.Closed, SalePhase.Live])
      for (const closedAt of [0n, 1n, CLOSED_AT])
        for (const after of [
          -DAY,
          0n,
          1n,
          CLOSE_LAPSE - 1n,
          CLOSE_LAPSE,
          CLOSE_LAPSE + 1n,
          10n * CLOSE_LAPSE,
        ]) {
          const state = { phase, closedAt };
          const now = closedAt + after;
          const shown = salePhaseOf(state, now);
          expect(shownAs[effectivePhase(state, now)]).toContain(shown);
          // "lapsed" is only ever said of a sale stored as closed.
          if (shown === "lapsed") expect(phase).toBe(SalePhase.Closed);
          if (phase === SalePhase.Open) expect(shown).toBe("open");
        }
  });

  test("a phase this client doesn't know is never shown as open: closed, whatever the clock says", () => {
    for (const unknown of [3, 4, 255, -1, 1.5, NaN, "Open", null, undefined])
      for (const closedAt of [0n, CLOSED_AT])
        for (const now of [0n, CLOSED_AT, CLOSED_AT + 100n * DAY])
          expect(
            salePhaseOf(
              { phase: unknown as unknown as SalePhase, closedAt },
              now
            )
          ).toBe("closed");
  });
});

describe("what a launch would open at", () => {
  test("the template's own numbers: the tokens the sale buys, and the market cap at the price after that buy", () => {
    for (const m0 of [SOL / 2n, SOL, M0, 1_000n * SOL, 97_000n * SOL])
      for (const committed of [
        1_000_000n,
        20_000_000n,
        SOL,
        2n * SOL,
        123_456_789_012n,
        10_000n * SOL,
      ]) {
        const template = launchTemplate(m0);
        expect(projectedOpening(m0, committed)).toEqual({
          tokens: presaleTokens(template, committed),
          marketCapLamports: tokenMarketCapLamports(
            openingSqrtPrice(template, committed)
          ),
        });
      }
  });

  test("with nothing committed: the starting market cap itself, and no tokens", () => {
    for (const m0 of [SOL / 2n, M0, 1_000n * SOL])
      expect(projectedOpening(m0, 0n)).toEqual({
        marketCapLamports: m0,
        tokens: 0n,
      });
    // Not the lamport less that the starting price's rounded root gives.
    expect(tokenMarketCapLamports(launchTemplate(M0).sqrtMinPrice)).toBe(
      M0 - 1n
    );
  });

  test("a sale the fee leaves nothing of opens at the start too; from the first lamport that reaches the pool it opens above", () => {
    // 1.5% of one lamport, rounded up, is the lamport.
    expect(presaleFee(1n)).toBe(1n);
    expect(projectedOpening(M0, 1n)).toEqual({
      marketCapLamports: M0,
      tokens: 0n,
    });
    expect(presaleFee(2n)).toBe(1n);
    const first = projectedOpening(M0, 2n);
    expect(first.marketCapLamports > M0).toBe(true);
    expect(first.tokens > 0n).toBe(true);
    // The least a sale can hold: one deposit of the 0.001 SOL minimum.
    expect(projectedOpening(M0, 1_000_000n)).toEqual({
      marketCapLamports: 50_001_970_019n,
      tokens: 413_691_850n,
    });
  });

  test("the launches the program's tests recorded: the tokens DAMM v2 handed out, and the pool's price after a 1 SOL sale", () => {
    // What the real DAMM v2 gave in the LiteSVM launches
    // (anchor/programs/bench/tests: launch.rs and close_sale.rs), per
    // starting market cap and sale: the figures app/lib/launch-template.test.ts
    // holds the template's own functions against.
    const bought: Array<[m0: bigint, committed: bigint, tokens: bigint]> = [
      [M0, 1_000_000n, 413_691_850n],
      [M0, 1_750_000_000n, 699_847_748_858n],
      [M0, 2n * SOL, 796_036_174_716n],
      [M0, 10_000n * SOL, 20_893_939_394_175n],
      [1_000_000n, 2n * SOL, 20_989_345_509_894n],
      [SOL, 2n * SOL, 13_929_292_929_307n],
      [1_000n * SOL, 2n * SOL, 41_288_661_337n],
      [97_000n * SOL, 2n * SOL, 426_486_183n],
    ];
    for (const [m0, committed, tokens] of bought)
      expect(projectedOpening(m0, committed).tokens).toBe(tokens);
    // The pool's sqrt price right after a 1 SOL sale, in the same tests.
    expect(projectedOpening(M0, SOL).marketCapLamports).toBe(
      tokenMarketCapLamports(917_841_090_563_490_350n)
    );
    expect(projectedOpening(M0, SOL).marketCapLamports).toBe(51_989_404_499n);
  });

  test("the pools the real DAMM v2 opened in the recorded trades: each opened at what its sale projected", () => {
    /**
     * The pool as it stood before the first trade of a scenario that
     * anchor/programs/bench/tests/quote_vectors.rs made on a token right
     * after its launch: at its opening price.
     */
    const openedAt = (scenario: string) => {
      const vector = golden.vectors.find((one) => one.scenario === scenario);
      if (!vector) throw new Error(`No recorded trade of "${scenario}"`);
      return decodeDammPool(
        new Uint8Array(getBase64Encoder().encode(vector.pool))
      );
    };
    // The template each token was launched under and what its trusted sale
    // held, as quote_vectors.rs set them up (`live(seed, number, template,
    // deposits)`).
    const launches: Array<[scenario: string, m0: bigint, committed: bigint]> = [
      [
        "buys of every size from the opening price, each sold back in two parts",
        M0,
        1_000_000n,
      ],
      [
        "a launch with 200 SOL, an outsider's liquidity in the pool, and a pull into it",
        M0,
        200n * SOL,
      ],
      [
        "a token launched under a 0.5 SOL template, as TT 15 on devnet was",
        SOL / 2n,
        SOL / 50n,
      ],
      ["a token launched under a 1,000 SOL template", 1_000n * SOL, 5n * SOL],
    ];
    const caps: bigint[] = [];
    for (const [scenario, m0, committed] of launches) {
      const pool = openedAt(scenario);
      // The pool is that template's, and nobody had traded on it yet.
      expect(pool.sqrtMinPrice).toBe(launchTemplate(m0).sqrtMinPrice);
      expect(pool.liquidity).toBe(launchTemplate(m0).launchLiquidity);
      const projected = projectedOpening(m0, committed);
      expect(projected.marketCapLamports).toBe(
        tokenMarketCapLamports(pool.sqrtPrice)
      );
      caps.push(projected.marketCapLamports);
    }
    expect(caps).toEqual([
      50_001_970_019n,
      1_220_179_999_977n,
      540_176_179n,
      1_009_874_255_624n,
    ]);
  });

  test("it follows the docs' curve: (M0 + S)^2 / M0 and S / (M0 + S), with S what reaches the pool after the 1.5% fee", () => {
    for (const committed of [
      2n,
      SOL / 100n,
      SOL,
      2n * SOL,
      50n * SOL,
      500n * SOL,
      10_000n * SOL,
    ]) {
      const net = committed - presaleFee(committed);
      const { marketCapLamports, tokens } = projectedOpening(M0, committed);
      const curveCap = ((M0 + net) * (M0 + net)) / M0;
      const curveTokens = (TOTAL_SUPPLY * net) / (M0 + net);
      // Within one part in 10^10 of the formulas. The pool's price is a
      // rounded square root, which gives a hair less market cap, and its
      // range has a top, which gives a hair more tokens (the docs: at most
      // 1.1 parts in 10^11 for 50 SOL).
      expect(marketCapLamports <= curveCap).toBe(true);
      expect((curveCap - marketCapLamports) * 10n ** 10n <= curveCap).toBe(
        true
      );
      expect(tokens >= curveTokens).toBe(true);
      expect((tokens - curveTokens) * 10n ** 10n <= curveTokens).toBe(true);
    }
    // 236 base units more than the curve on a 10,000 SOL sale, as the docs say.
    const large = 10_000n * SOL - presaleFee(10_000n * SOL);
    expect(
      projectedOpening(M0, 10_000n * SOL).tokens -
        (TOTAL_SUPPLY * large) / (M0 + large)
    ).toBe(236n);
    // A sale as large as the starting market cap, before the fee: just
    // under four times the starting market cap, and just under half the
    // supply.
    const doubled = projectedOpening(M0, 50n * SOL);
    expect(doubled.marketCapLamports).toBe(197_011_249_997n);
    expect(doubled.tokens).toBe(10_420_654_911_897n);
    expect(supplyShareLabel(doubled.tokens.toString())).toBe("49.62%");
    // The 2 SOL sale of the tests' fixtures: 3.79% of the supply.
    expect(
      supplyShareLabel(projectedOpening(M0, 2n * SOL).tokens.toString())
    ).toBe("3.79%");
  });

  test("more committed: a higher opening and more tokens, never the whole supply", () => {
    let last = projectedOpening(M0, 0n);
    for (const committed of [
      2n,
      1_000_000n,
      1_000_002n,
      SOL,
      10n * SOL,
      1_000n * SOL,
      1_000_000n * SOL,
    ]) {
      const next = projectedOpening(M0, committed);
      expect(next.marketCapLamports > last.marketCapLamports).toBe(true);
      expect(next.tokens > last.tokens).toBe(true);
      expect(next.tokens < TOTAL_SUPPLY).toBe(true);
      last = next;
    }
    // Lamport by lamport it never falls: a lamport the fee's rounding
    // takes changes nothing, every other one raises both.
    let before = projectedOpening(M0, 999_900n);
    for (let committed = 999_901n; committed <= 1_000_100n; committed++) {
      const next = projectedOpening(M0, committed);
      expect(next.marketCapLamports >= before.marketCapLamports).toBe(true);
      expect(next.tokens >= before.tokens).toBe(true);
      before = next;
    }
    // 0.001 SOL and a lamport: the lamport is the fee's.
    expect(projectedOpening(M0, 1_000_001n)).toEqual(
      projectedOpening(M0, 1_000_000n)
    );
  });

  test("no projection without a template, or for an amount that is none", () => {
    // Settings without a template read as a starting market cap of 0.
    for (const m0 of [0n, -1n, 1n << 64n, FEE_FLOOR_MARKET_CAP])
      for (const committed of [0n, SOL])
        expect(() => projectedOpening(m0, committed)).toThrow();
    expect(() => projectedOpening(M0, -1n)).toThrow(
      "An amount can't be negative"
    );
  });
});
