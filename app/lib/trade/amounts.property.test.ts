/**
 * Property tests of what the trade box works out from what a member types
 * (amounts.ts): a typed amount in lamports, the text the Max button fills
 * in, a sale's tokens as they are typed and written, and the fewest tokens
 * that bring an amount. The
 * oracle for the parsing is the digits themselves, as bigints; the one for
 * the sale is DLMM Pro's own quote, on the pools of the SDK's vectors and
 * those pools moved to every size and price (app/lib/dlmm/test-pools.ts).
 * No network:
 *   bun test --conditions=react-server app/lib/trade/amounts.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { maxSellTokens, quoteSell } from "../dlmm/quote";
import { poolArb } from "../dlmm/test-pools";
import { propertyOptions } from "../property-testing";
import {
  formatFee,
  formatTokens,
  lamportsAsTyped,
  tokensAsTyped,
  tokensForProceeds,
  typedLamports,
  typedTokens,
} from "./amounts";

const U64_MAX = (1n << 64n) - 1n;
const SOL = 1_000_000_000n;

const digitsArb = (max: number) =>
  fc.string({ unit: fc.constantFrom(..."0123456789"), maxLength: max });

/** What a member may type: digits, at most one point, spaces around. */
const typedArb = fc
  .record({
    whole: digitsArb(14),
    point: fc.boolean(),
    fraction: digitsArb(14),
    before: fc.constantFrom("", " ", "  ", "\t"),
    after: fc.constantFrom("", " ", "\n"),
  })
  .filter(
    ({ whole, point, fraction }) => whole !== "" || (point && fraction !== "")
  )
  .map(({ whole, point, fraction, before, after }) => ({
    text: `${before}${whole}${point ? `.${fraction}` : ""}${after}`,
    whole,
    fraction: point ? fraction : "",
  }));

/** The typed decimal in `scale`ths, cut off: worked out on the digits. */
function scaled(whole: string, fraction: string, decimals: number): bigint {
  const kept = fraction.slice(0, decimals).padEnd(decimals, "0");
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(kept || "0");
}

const rateArb = fc.oneof(
  fc.integer({ min: 1, max: 10_000_000 }).map((cents) => cents / 100),
  fc.double({ min: 5e-7, max: 1e6, noNaN: true, noDefaultInfinity: true })
);
const rateMicros = (solUsd: number) => BigInt(Math.round(solUsd * 1_000_000));

describe("a typed amount, in lamports (typedLamports)", () => {
  test("in SOL: the digits to the lamport, cut off, whatever the rate", () => {
    fc.assert(
      fc.property(
        typedArb,
        fc.option(rateArb, { nil: null }),
        ({ text, whole, fraction }, solUsd) => {
          expect(typedLamports(text, "sol", solUsd)).toBe(
            scaled(whole, fraction, 9)
          );
        }
      ),
      propertyOptions(400)
    );
  });

  test("in dollars: the digits to the millionth of a dollar, divided by the rate, cut off", () => {
    fc.assert(
      fc.property(typedArb, rateArb, ({ text, whole, fraction }, solUsd) => {
        const micros = scaled(whole, fraction, 6);
        expect(typedLamports(text, "usd", solUsd)).toBe(
          (micros * SOL) / rateMicros(solUsd)
        );
      }),
      propertyOptions(400)
    );
  });

  test("anything but digits with at most one point is no amount, in either unit", () => {
    const shape = /^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;
    fc.assert(
      fc.property(
        fc.string({
          unit: fc.constantFrom(
            ..."0123456789..,,-+eE $ab",
            "\u0663", // an Arabic-Indic three
            "\uff13", // a full-width three
            "\u00a0",
            "\u2009"
          ),
          maxLength: 12,
        }),
        fc.constantFrom("usd" as const, "sol" as const),
        (text, unit) => {
          const typed = typedLamports(text, unit, 100);
          // Spaces around it don't count: JavaScript's own trim decides
          // which they are.
          expect(typed !== null).toBe(shape.test(text.trim()));
        }
      ),
      propertyOptions(500)
    );
  });

  test("dollars without a usable rate are no amount", () => {
    fc.assert(
      fc.property(
        typedArb,
        fc.constantFrom(null, 0, -1, -83.96, NaN, Infinity, -Infinity, 4e-7),
        ({ text }, solUsd) => {
          expect(typedLamports(text, "usd", solUsd)).toBeNull();
        }
      ),
      propertyOptions(200)
    );
  });
});

describe("a sale's tokens, typed and written (typedTokens, tokensAsTyped)", () => {
  test("typed tokens are the digits in base units, cut after the sixth decimal", () => {
    fc.assert(
      fc.property(typedArb, ({ text, whole, fraction }) => {
        expect(typedTokens(text)).toBe(scaled(whole, fraction, 6));
      }),
      propertyOptions(400)
    );
  });

  test("written as a member would type them, tokens are the same amount again: Max and the shares sell exactly what they show", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.bigInt({ min: 0n, max: 10n ** 7n }),
          fc.bigInt({ min: 0n, max: U64_MAX })
        ),
        (baseUnits) => {
          const text = tokensAsTyped(baseUnits);
          // Figures and at most one point: what the field takes, and no
          // zeros that say nothing.
          expect(text).toMatch(/^(0|[1-9][0-9]*)(\.[0-9]{0,5}[1-9])?$/);
          expect(typedTokens(text)).toBe(baseUnits);
        }
      ),
      propertyOptions(400)
    );
  });

  test("a share of a holding is never more than the holding, and the shares rise with their percent", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: U64_MAX }), (holding) => {
        const shares = [10n, 25n, 50n, 75n].map((percent) =>
          typedTokens(tokensAsTyped((holding * percent) / 100n))!
        );
        for (const [index, share] of shares.entries()) {
          expect(share <= holding).toBe(true);
          if (index > 0) expect(share >= shares[index - 1]).toBe(true);
        }
      }),
      propertyOptions(200)
    );
  });
});

describe("lamports as a member would type them (lamportsAsTyped)", () => {
  const lamportsArb = fc.oneof(
    fc.bigInt({ min: 0n, max: 10n ** 9n }),
    fc.bigInt({ min: 0n, max: U64_MAX })
  );

  test("in SOL: four decimals at most, and typed back it is the amount cut to the ten-thousandth", () => {
    fc.assert(
      fc.property(lamportsArb, (lamports) => {
        const text = lamportsAsTyped(lamports, "sol", null);
        expect(text).toMatch(/^(0|[1-9][0-9]*)(\.[0-9]{0,3}[1-9])?$/);
        const typed = typedLamports(text, "sol", null)!;
        expect(typed <= lamports).toBe(true);
        expect(lamports - typed < SOL / 10_000n).toBe(true);
        expect(typed % (SOL / 10_000n)).toBe(0n);
      }),
      propertyOptions(400)
    );
  });

  test("in dollars: two decimals, and typed back never more than the amount, and less by less than a cent's worth", () => {
    fc.assert(
      fc.property(lamportsArb, rateArb, (lamports, solUsd) => {
        const text = lamportsAsTyped(lamports, "usd", solUsd);
        expect(text).toMatch(/^(0|[1-9][0-9]*)\.[0-9]{2}$/);
        const typed = typedLamports(text, "usd", solUsd)!;
        expect(typed <= lamports).toBe(true);
        // A cent is 10^13 / rate lamports (rate in millionths per SOL).
        const rate = rateMicros(solUsd);
        expect((lamports - typed) * rate < 10n ** 13n + rate).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("nothing without a rate", () => {
    fc.assert(
      fc.property(
        lamportsArb,
        fc.constantFrom(null, 0, -5, NaN, Infinity),
        (lamports, solUsd) => {
          expect(lamportsAsTyped(lamports, "usd", solUsd)).toBe("");
        }
      ),
      propertyOptions(100)
    );
  });
});

describe("the fewest tokens to sell for what a member wants (tokensForProceeds)", () => {
  /** What a sale of `tokens` brings: nothing where it isn't quoted. */
  const brings = (pool: Parameters<typeof quoteSell>[0], tokens: bigint) =>
    tokens > 0n ? (quoteSell(pool, tokens)?.amountOut ?? 0n) : 0n;

  const wantArb = fc.oneof(
    fc.bigInt({ min: -5n, max: 1_000n }),
    fc.bigInt({ min: 1n, max: 10n * SOL }),
    fc.bigInt({ min: 1n, max: U64_MAX })
  );
  const holdingArb = fc.oneof(
    fc.bigInt({ min: 0n, max: 10n ** 9n }),
    fc.bigInt({ min: 0n, max: 21n * 10n ** 12n })
  );

  test("brings at least what was wanted, one token unit fewer doesn't, within what is held and what the pool pays for", () => {
    fc.assert(
      fc.property(poolArb, wantArb, holdingArb, (pool, wanted, holding) => {
        const tokens = tokensForProceeds(pool, wanted, holding);
        const most = maxSellTokens(pool);
        const cap = holding < most ? holding : most;
        if (tokens === null) {
          // No such sale: nothing wanted, nothing to sell, or even all of
          // it brings less.
          expect(wanted <= 0n || cap <= 0n || brings(pool, cap) < wanted).toBe(
            true
          );
          return;
        }
        expect(tokens >= 1n && tokens <= cap).toBe(true);
        expect(brings(pool, tokens) >= wanted).toBe(true);
        expect(brings(pool, tokens - 1n) < wanted).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("what a sale of some of the tokens brings is found again: no more tokens than that sale", () => {
    fc.assert(
      fc.property(
        poolArb,
        holdingArb,
        fc.bigInt({ min: 1n, max: U64_MAX }),
        (pool, holding, pick) => {
          const most = maxSellTokens(pool);
          const cap = holding < most ? holding : most;
          if (cap <= 0n) return;
          const sold = 1n + (pick % cap);
          const wanted = brings(pool, sold);
          if (wanted === 0n) return;
          const tokens = tokensForProceeds(pool, wanted, holding);
          expect(tokens).not.toBeNull();
          expect(tokens! <= sold).toBe(true);
        }
      ),
      propertyOptions(400)
    );
  });
});

describe("how the box writes tokens and fees", () => {
  test("tokens: whole with separators from a thousand, cut to the hundredth below, and never 0 for something", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.bigInt({ min: 0n, max: 10n ** 9n }),
          fc.bigInt({ min: 0n, max: U64_MAX })
        ),
        (units) => {
          const text = formatTokens(units);
          if (units > 0n && units < 10_000n) {
            expect(text).toBe("<0.01");
            return;
          }
          const [whole, fraction = ""] = text.replaceAll(",", "").split(".");
          const shown = scaled(whole, fraction, 2);
          if (units >= 1_000n * 1_000_000n) {
            expect(text).toMatch(/^[1-9][0-9]{0,2}(,[0-9]{3})+$/);
            expect(shown).toBe((units / 1_000_000n) * 100n);
          } else {
            expect(text).toMatch(/^(0|[1-9][0-9]{0,2})(\.[0-9]?[1-9])?$/);
            expect(shown).toBe((units * 100n) / 1_000_000n);
          }
        }
      ),
      propertyOptions(400)
    );
  });

  test("a fee over 10^9 as a percentage, cut to four decimals of a percent", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 9n }), (numerator) => {
        const text = formatFee(numerator);
        expect(text).toMatch(/^(0|[1-9][0-9]*)(\.[0-9]{0,3}[1-9])?%$/);
        const [whole, fraction = ""] = text.slice(0, -1).split(".");
        expect(scaled(whole, fraction, 4)).toBe(numerator / 1_000n);
      }),
      propertyOptions(300)
    );
  });
});
