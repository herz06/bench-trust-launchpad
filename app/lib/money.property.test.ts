/**
 * Property tests of how the pages write money (money.ts), held against the
 * parsers a member's typing goes through: `parseSolAmount` (withdraw) and
 * `typedLamports` (the trade and deposit boxes). The oracle is exact
 * rational arithmetic on bigints, never a float. No network:
 *   bun test --conditions=react-server app/lib/money.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  formatSol,
  formatSolExact,
  formatSolPrecise,
  lamportsLabel,
  lamportsMostTypeable,
  lamportsRounded,
} from "./money";
import { propertyOptions } from "./property-testing";
import { typedLamports } from "./trade/amounts";
import { parseSolAmount } from "./withdraw/amounts";

const U64_MAX = (1n << 64n) - 1n;
/** Lamports per SOL, and millionths of a dollar in a cent. */
const SOL = 1_000_000_000n;
const MICROS_PER_CENT = 10_000n;

/**
 * Amounts of every size a u64 holds, every order of magnitude alike: a
 * number of bits first, then an amount below it. (Drawn from one range,
 * an amount is almost always as large as the range.)
 */
const lamportsArb = fc
  .integer({ min: 0, max: 64 })
  .chain((bits) => fc.bigInt({ min: 0n, max: (1n << BigInt(bits)) - 1n }));

/**
 * Dollars per SOL that a page can be given: from the smallest rate that is
 * still a millionth of a dollar once rounded (5e-7) up to a million
 * dollars, with the cents-only rates a price feed usually gives among them.
 * Below 5e-7 the rate rounds to no millionth at all: typedLamports then
 * takes no dollar amount, while lamportsRounded writes "$0.00", so a
 * sentence would name an amount that can't be typed. No real rate is that
 * low; it is left out here, not passed.
 */
const rateArb = fc.oneof(
  fc.integer({ min: 1, max: 10_000_000 }).map((cents) => cents / 100),
  fc.double({ min: 5e-7, max: 1e6, noNaN: true, noDefaultInfinity: true }),
  fc.constantFrom(5e-7, 1e-6, 0.01, 83.96, 163.42, 200, 1e6)
);

/** The rate the pages work with: millionths of a dollar per SOL, rounded to the nearest. */
const rateMicros = (solUsd: number) => BigInt(Math.round(solUsd * 1_000_000));

/** "$1,234.56" as cents; null if it isn't written that way. */
function centsOf(text: string): bigint | null {
  const match = /^\$((?:[1-9][0-9]{0,2}(?:,[0-9]{3})*)|0)\.([0-9]{2})$/.exec(
    text
  );
  return match ? BigInt(match[1].replaceAll(",", "") + match[2]) : null;
}

/** What a member types for "$1,234.56": the digits and the point. */
const typedFor = (text: string) => text.slice(1).replaceAll(",", "");

/** "1.5 SOL" without its unit, as the amount field takes it. */
const solDigits = (text: string) => {
  expect(text.endsWith(" SOL")).toBe(true);
  return text.slice(0, -" SOL".length);
};

describe("SOL to the lamport (formatSolExact)", () => {
  test("parses back to exactly the lamports it was written from", () => {
    fc.assert(
      fc.property(lamportsArb, (lamports) => {
        const text = solDigits(formatSolExact(lamports));
        expect(parseSolAmount(text)).toBe(lamports);
        // Nine decimals at most, and none of them a trailing zero.
        expect(text).toMatch(/^(0|[1-9][0-9]*)(\.[0-9]{0,8}[1-9])?$/);
      }),
      propertyOptions(500)
    );
  });

  test("a negative amount is the same amount with a minus", () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 1n, max: U64_MAX }), (lamports) => {
        expect(formatSolExact(-lamports)).toBe(`-${formatSolExact(lamports)}`);
      }),
      propertyOptions(200)
    );
  });
});

describe("SOL cut off (formatSol, formatSolPrecise)", () => {
  /** What the text says, in lamports: exactly, to its last digit. */
  const writtenAs = (text: string) => parseSolAmount(solDigits(text));

  for (const [name, format, unit, below] of [
    ["formatSol: three decimals", formatSol, 1_000_000n, "<0.001 SOL"],
    [
      "formatSolPrecise: six decimals",
      formatSolPrecise,
      1_000n,
      "<0.000001 SOL",
    ],
  ] as const)
    test(`${name}, never more than the amount, and less by less than one unit`, () => {
      fc.assert(
        fc.property(lamportsArb, (lamports) => {
          const text = format(lamports);
          if (lamports > 0n && lamports < unit) {
            // Something, never "0": it is less than the last digit shows.
            expect(text).toBe(below);
            return;
          }
          const shown = writtenAs(text);
          expect(shown).not.toBeNull();
          expect(shown! <= lamports).toBe(true);
          expect(lamports - shown! < unit).toBe(true);
          // Mirrored for an amount below zero.
          if (lamports > 0n) expect(format(-lamports)).toBe(`-${text}`);
        }),
        propertyOptions(400)
      );
    });
});

describe("a least or a most amount (lamportsRounded)", () => {
  test("the cents are the exact amount at the rate, rounded up or down, for any amount", () => {
    fc.assert(
      fc.property(lamportsArb, rateArb, (lamports, solUsd) => {
        const exact = lamports * rateMicros(solUsd); // in 10^-13 cents
        const per = SOL * MICROS_PER_CENT;
        const up = centsOf(lamportsRounded(lamports, solUsd, "up"));
        const down = centsOf(lamportsRounded(lamports, solUsd, "down"));
        expect(up).toBe((exact + per - 1n) / per);
        expect(down).toBe(exact / per);
      }),
      propertyOptions(500)
    );
  });

  test("typing the amount a sentence names keeps the sentence true", () => {
    fc.assert(
      fc.property(lamportsArb, rateArb, (lamports, solUsd) => {
        const least = lamportsRounded(lamports, solUsd, "up");
        const most = lamportsRounded(lamports, solUsd, "down");
        // "At least $X": typing X is at least the amount.
        const typedLeast = typedLamports(typedFor(least), "usd", solUsd);
        expect(typedLeast).not.toBeNull();
        expect(typedLeast! >= lamports).toBe(true);
        // "At most $X": typing X is at most the amount.
        const typedMost = typedLamports(typedFor(most), "usd", solUsd);
        expect(typedMost).not.toBeNull();
        expect(typedMost! <= lamports).toBe(true);
        // The least is the closest cent that does: one cent less is below
        // the amount. (One cent more than the most can still come to the
        // amount itself, where the exact dollars lie within a lamport's worth
        // below the next cent: "down" rounds the dollars, not the typing.)
        const least_ = centsOf(least)!;
        if (least_ > 0n) {
          const fewer = least_ - 1n;
          const typed = typedLamports(
            `${fewer / 100n}.${(fewer % 100n).toString().padStart(2, "0")}`,
            "usd",
            solUsd
          );
          expect(typed! < lamports).toBe(true);
        }
      }),
      propertyOptions(500)
    );
  });

  test("without a usable rate: SOL to the lamport, either way", () => {
    fc.assert(
      fc.property(
        lamportsArb,
        fc.constantFrom(null, 0, -1, -83.96, NaN, Infinity, -Infinity),
        fc.constantFrom("up" as const, "down" as const),
        (lamports, solUsd, direction) => {
          expect(lamportsRounded(lamports, solUsd, direction)).toBe(
            formatSolExact(lamports)
          );
        }
      ),
      propertyOptions(200)
    );
  });
});

describe("the most a member can type (lamportsMostTypeable)", () => {
  /** What whole cents stand for, typed back into a box. */
  const typedCents = (cents: bigint, solUsd: number) =>
    typedLamports(
      `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`,
      "usd",
      solUsd
    )!;

  test("types back to no more than the amount, a cent more would be more, and is the most's cents or one above", () => {
    fc.assert(
      fc.property(lamportsArb, rateArb, (lamports, solUsd) => {
        const { text, lamports: standsFor } = lamportsMostTypeable(
          lamports,
          solUsd
        );
        const cents = centsOf(text);
        expect(cents).not.toBeNull();
        // What it says it stands for is what the box makes of it.
        expect(standsFor).toBe(typedCents(cents!, solUsd));
        expect(standsFor <= lamports).toBe(true);
        // And it is the most that does: one cent more types back to more.
        expect(typedCents(cents! + 1n, solUsd) > lamports).toBe(true);
        const down = centsOf(lamportsRounded(lamports, solUsd, "down"))!;
        expect(cents === down || cents === down + 1n).toBe(true);
      }),
      propertyOptions(500)
    );
  });

  test("without a usable rate: SOL to the lamport, which types back exactly", () => {
    fc.assert(
      fc.property(
        lamportsArb,
        fc.constantFrom(null, 0, -1, NaN, Infinity),
        (lamports, solUsd) => {
          const most = lamportsMostTypeable(lamports, solUsd);
          expect(most).toEqual({
            text: formatSolExact(lamports),
            lamports,
          });
          expect(parseSolAmount(solDigits(most.text))).toBe(lamports);
        }
      ),
      propertyOptions(200)
    );
  });
});

describe("an amount a member's browser worked out (lamportsLabel)", () => {
  test("something is never written as $0.00, and nothing always is", () => {
    fc.assert(
      fc.property(
        fc.bigInt({ min: 0n, max: 10n ** 18n }),
        fc.double({ min: 1e-3, max: 1e6, noNaN: true }),
        (lamports, solUsd) => {
          const text = lamportsLabel(lamports, solUsd);
          if (lamports === 0n) expect(text).toBe("$0.00");
          else expect(text).not.toBe("$0.00");
          expect(text).toMatch(
            /^(<\$0\.01|\$[0-9]{1,3}(,[0-9]{3})*\.[0-9]{2})$/
          );
        }
      ),
      propertyOptions(300)
    );
  });
});
