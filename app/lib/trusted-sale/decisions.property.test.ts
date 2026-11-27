/**
 * Property tests of the deposit box's refusals (decisions.ts: depositPlan)
 * with the page's own words (decisions.ts: depositWords, which
 * sale-view.tsx gives the box), at rates within the
 * bounds Bench takes (server/sol-usd.ts: $0.01 to $1,000,000 a SOL) and
 * without one. What the sentences promise (docs/docs-index.md, step 9,
 * part 5: "typing what a sentence names is accepted"):
 * - every figure a refusal names, typed back into the same box, is never
 *   refused by that same sentence: the least deposit is a deposit, what the
 *   wallet holds is no more than it holds, "up to" is taken;
 * - "No amount in whole cents fits" is true: the least whole-cent amount
 *   that is a deposit leaves too little;
 * - "Only all of it can go" is true: what may go beside the wallet's
 *   minimum is less than a deposit;
 * - something left is never written as nothing;
 * - where the deposit opens the member's token account (the second review's
 *   H-11), its rent counts: what the sentences say of the wallet and of the
 *   rent is true, and "up to" and "only all" count the rent too;
 * - the least trust level a refusal names (step 15), typed back, is a level.
 * No network:
 *   bun test --conditions=react-server app/lib/trusted-sale/decisions.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "../property-testing";
import { typedLamports } from "../trade/amounts";
import {
  depositPlan,
  depositWords,
  levelPlan,
  MIN_DEPOSIT_LAMPORTS,
} from "./decisions";
import { MIN_LEVEL_LAMPORTS } from "./seal";

const SOL = 1_000_000_000n;
/** Lamports' worth of one cent at a rate: 10^13 over the rate in millionths of a dollar. */
const PER_CENT = 1_000_000_000n * 10_000n;

/** Rates Bench takes, the cents-only ones a price feed gives among them; or none. */
const rateArb = fc.option(
  fc.oneof(
    fc.integer({ min: 1, max: 100_000_000 }).map((cents) => cents / 100),
    fc.double({ min: 0.01, max: 1_000_000, noNaN: true }),
    fc.constantFrom(0.01, 0.07, 83.96, 163.42, 1_000_000)
  ),
  { nil: null, freq: 5 }
);

/** What clusters ask a wallet to hold: devnet's and mainnet's, and others below a deposit. */
const minimumArb = fc.oneof(
  fc.constantFrom(890_880n, 650_240n),
  fc.bigInt({ min: 0n, max: MIN_DEPOSIT_LAMPORTS - 1n })
);

/** A figure as a member types it: "$1,679.20" as 1679.20, "0.001 SOL" as 0.001. */
const asTyped = (figure: string) =>
  figure.startsWith("$")
    ? figure.slice(1).replaceAll(",", "")
    : figure.replace(/ SOL$/, "");

/** The figures of a refusal, by the part they play in its sentence. */
type Figures = {
  /** "A deposit is at least X." */
  least?: string;
  /** "You have X in your wallet." */
  held?: string;
  /** "…, and opening your token account takes Y as well." */
  rent?: string;
  /** "That would leave X …, less than the Y the network asks …" */
  leftover?: string;
  networkMinimum?: string;
  /** "Deposit up to X, or everything." (or, with a token account to open, "or press Max.") */
  upTo?: string;
  /** Which of the three endings a leftover's sentence has. */
  ending?: "up to" | "no whole cents" | "only all";
};

function figuresOf(message: string): Figures {
  let found = /^A deposit is at least (.+)\.$/.exec(message);
  if (found) return { least: found[1] };
  found = /^Not enough SOL\. You have (.+) in your wallet\.$/.exec(message);
  if (found) return { held: found[1] };
  found =
    /^Not enough SOL\. You have (.+) in your wallet, and opening your token account takes (.+) as well\.$/.exec(
      message
    );
  if (found) return { held: found[1], rent: found[2] };
  found =
    /^That would leave (.+) in your wallet, less than the (.+) the network asks a wallet to hold\. (?:Deposit up to (.+), or (?:everything|press Max)\.|(No amount in whole cents fits: press Max to deposit all of it\.)|(Only all of it can go: press Max\.|Only all that is left once your token account is open can go: press Max\.))$/.exec(
      message
    );
  if (!found) return {};
  return {
    leftover: found[1],
    networkMinimum: found[2],
    upTo: found[3],
    ending: found[3] ? "up to" : found[4] ? "no whole cents" : "only all",
  };
}

/** A deposit box at one moment: the rate, the wallet, and what was typed. */
const boxArb = fc
  .record({
    solUsd: rateArb,
    walletMinimum: minimumArb,
    // Whole cents above a deposit beside the minimum, most often none, and
    // a fraction of a cent more.
    cents: fc.oneof(
      { weight: 3, arbitrary: fc.constant(0n) },
      { weight: 2, arbitrary: fc.bigInt({ min: -3n, max: 30n }) }
    ),
    fraction: fc.bigInt({ min: 0n, max: 1n << 50n }),
    wallet: fc.oneof(
      fc.bigInt({ min: 0n, max: 10n * SOL }),
      fc.bigInt({ min: 0n, max: 3_000_000n })
    ),
    near: fc.boolean(),
    // What the deposit pays to open the member's token account: nothing
    // where it is open, today's rent where it isn't, or less where lamports
    // wait at its address.
    rent: fc.oneof(
      { weight: 3, arbitrary: fc.constant(0n) },
      { weight: 2, arbitrary: fc.constant(1_488_440n) },
      { weight: 1, arbitrary: fc.bigInt({ min: 1n, max: 3_000_000n }) }
    ),
  })
  .chain(({ solUsd, walletMinimum, cents, fraction, wallet, near, rent }) => {
    // A cent's worth of lamports at the rate (none without one).
    const cent =
      solUsd === null
        ? 1n
        : PER_CENT / BigInt(Math.max(1, Math.round(solUsd * 1_000_000)));
    // Often a wallet a few cents around a deposit beside its minimum (and
    // the rent): where whole cents and the minimum meet.
    const around =
      MIN_DEPOSIT_LAMPORTS +
      walletMinimum +
      rent +
      cents * cent +
      (fraction % cent);
    const walletLamports = near ? (around < 0n ? 0n : around) : wallet;
    const amount = (lamports: bigint) => {
      if (lamports < 0n) lamports = 0n;
      if (solUsd === null)
        return fc.constant(
          `${lamports / SOL}.${(lamports % SOL).toString().padStart(9, "0")}`
        );
      // Its cents, down or up, and its millionths of a dollar.
      const micros = (lamports * BigInt(Math.round(solUsd * 1_000_000))) / SOL;
      return fc.constantFrom(
        `${micros / 1_000_000n}.${((micros % 1_000_000n) / 10_000n).toString().padStart(2, "0")}`,
        `${(micros + 9_999n) / 1_000_000n}.${(((micros + 9_999n) % 1_000_000n) / 10_000n).toString().padStart(2, "0")}`,
        `${micros / 1_000_000n}.${(micros % 1_000_000n).toString().padStart(6, "0")}`
      );
    };
    // What was typed: around everything, around everything but the rent,
    // around what may go beside the minimum, around a deposit's minimum, or
    // anything.
    const typed = fc.oneof(
      fc
        .bigInt({ min: -2n, max: 2n })
        .chain((off) => amount(walletLamports + off * cent)),
      fc
        .bigInt({ min: -2n, max: 2n })
        .chain((off) => amount(walletLamports - rent + off * cent)),
      fc
        .bigInt({ min: -2n, max: 2n })
        .chain((off) =>
          amount(walletLamports - rent - walletMinimum + off * cent)
        ),
      fc
        .bigInt({ min: -2n, max: 2n })
        .chain((off) => amount(MIN_DEPOSIT_LAMPORTS + off * cent)),
      fc.bigInt({ min: 0n, max: 2n * walletLamports + SOL }).chain(amount)
    );
    return typed.map((text) => ({
      solUsd,
      walletMinimum,
      walletLamports,
      rent,
      text,
    }));
  });

const planOf = (
  box: {
    solUsd: number | null;
    walletLamports: bigint;
    walletMinimum: bigint;
    rent: bigint;
  },
  text: string
) =>
  depositPlan({
    phase: "open",
    form: { text, unit: box.solUsd === null ? "sol" : "usd", all: false },
    solUsd: box.solUsd,
    walletLamports: box.walletLamports,
    walletMinimum: box.walletMinimum,
    tokenAccountRent: box.rent,
    words: depositWords(box.solUsd),
  });

describe("what a deposit's refusal names, with the page's words", () => {
  test("every deposit it names, typed back into the same box, is never refused by that same sentence", () => {
    fc.assert(
      fc.property(boxArb, (box) => {
        const { refusal } = planOf(box, box.text);
        if (!refusal) return;
        const figures = figuresOf(refusal.message);
        const again = (figure: string) => planOf(box, asTyped(figure));
        // The least deposit is one; what the wallet holds is no more than it
        // holds (where no token account is opened: with one, what it holds
        // and the rent are both named, and both are checked as true below);
        // "up to" is taken.
        if (figures.least)
          expect(again(figures.least).refusal?.code).not.toBe("below_minimum");
        if (figures.held && !figures.rent)
          expect(again(figures.held).refusal?.code).not.toBe(
            "more_than_wallet"
          );
        if (figures.upTo) expect(again(figures.upTo).refusal).toBeNull();
      }),
      propertyOptions(600)
    );
  });

  test("where a token account is opened, what it says of the wallet and the rent is true: what it holds, rounded down, and the rent, rounded up", () => {
    fc.assert(
      fc.property(boxArb, (box) => {
        const { refusal } = planOf(box, box.text);
        const { held, rent } = refusal ? figuresOf(refusal.message) : {};
        if (!rent) return;
        expect(box.rent > 0n).toBe(true);
        const typed = (figure: string) =>
          box.solUsd === null
            ? typedLamports(asTyped(figure), "sol", null)!
            : typedLamports(asTyped(figure), "usd", box.solUsd)!;
        if (held !== "less than $0.01")
          expect(typed(held!) <= box.walletLamports).toBe(true);
        expect(typed(rent) >= box.rent).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("what it says of the wallet is true: what would be left, rounded down, and what the network asks, rounded up", () => {
    // These two describe the wallet; no sentence offers them as a deposit.
    // (Typed back as one, at a rate where a cent is coarse, they can come
    // to the same sentence: at $12.99 a SOL "the $0.02 the network asks"
    // is a deposit of 1,539,231 lamports, which can again leave less than
    // a cent.)
    fc.assert(
      fc.property(boxArb, (box) => {
        const { lamports, refusal } = planOf(box, box.text);
        if (refusal?.code !== "leaves_too_little") return;
        const { leftover, networkMinimum } = figuresOf(refusal.message);
        const left = box.walletLamports - box.rent - lamports!;
        const typed = (figure: string) =>
          box.solUsd === null
            ? typedLamports(asTyped(figure), "sol", null)!
            : typedLamports(asTyped(figure), "usd", box.solUsd)!;
        if (leftover !== "less than $0.01")
          expect(typed(leftover!) <= left).toBe(true);
        expect(typed(networkMinimum!) >= box.walletMinimum).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("its three endings are true: up to the most that can be typed, no whole cents fitting, or only all of it", () => {
    fc.assert(
      fc.property(boxArb, (box) => {
        const { refusal } = planOf(box, box.text);
        if (refusal?.code !== "leaves_too_little") return;
        const { ending, upTo } = figuresOf(refusal.message);
        const most = box.walletLamports - box.rent - box.walletMinimum;
        if (ending === "only all") {
          expect(most < MIN_DEPOSIT_LAMPORTS).toBe(true);
          return;
        }
        expect(most >= MIN_DEPOSIT_LAMPORTS).toBe(true);
        // Only in dollars can no amount fit: SOL is typed to the lamport.
        if (ending === "no whole cents") expect(box.solUsd).not.toBeNull();
        if (box.solUsd === null) return;
        const rate = BigInt(Math.round(box.solUsd * 1_000_000));
        const typedCents = (cents: bigint) =>
          typedLamports(
            `${cents / 100n}.${(cents % 100n).toString().padStart(2, "0")}`,
            "usd",
            box.solUsd
          )!;
        // The least whole cents that are a deposit: a deposit's minimum in
        // cents, rounded up.
        const least = (MIN_DEPOSIT_LAMPORTS * rate + PER_CENT - 1n) / PER_CENT;
        if (ending === "no whole cents") {
          expect(typedCents(least) > most).toBe(true);
          return;
        }
        // "Up to X": a deposit, within the most, and the most that is.
        const cents = BigInt(asTyped(upTo!).replace(".", ""));
        expect(typedCents(cents) >= MIN_DEPOSIT_LAMPORTS).toBe(true);
        expect(typedCents(cents) <= most).toBe(true);
        expect(typedCents(cents + 1n) > most).toBe(true);
      }),
      propertyOptions(600)
    );
  });

  test("something left is never written as nothing", () => {
    fc.assert(
      fc.property(boxArb, (box) => {
        const { lamports, refusal } = planOf(box, box.text);
        if (refusal?.code !== "leaves_too_little") return;
        const { leftover } = figuresOf(refusal.message);
        const left = box.walletLamports - box.rent - lamports!;
        expect(left > 0n).toBe(true);
        expect(leftover).not.toMatch(/^\$0\.00$|^0 SOL$/);
        if (leftover === "less than $0.01") {
          // Worth less than a cent at the rate.
          const rate = BigInt(Math.round(box.solUsd! * 1_000_000));
          expect(left * rate < PER_CENT).toBe(true);
        }
      }),
      propertyOptions(400)
    );
  });
});

describe("what a trust level's refusal names, with the page's words (step 15)", () => {
  test("the least level it names, typed back into the same box, is a level", () => {
    fc.assert(
      fc.property(
        rateArb,
        // Below the least level at any rate Bench takes: a millionth of a
        // dollar is at most 100,000 lamports, a ten-millionth of a SOL 100.
        fc.constantFrom(0, 1),
        (solUsd, pick) => {
          const unit = solUsd === null ? "sol" : "usd";
          const words = depositWords(solUsd);
          const plan = (text: string) =>
            levelPlan({ form: { kind: "typed", text, unit }, solUsd, words });
          const tiny =
            pick === 0 ? "0" : unit === "usd" ? "0.000001" : "0.0000001";
          const refusal = plan(tiny).refusal;
          expect(refusal?.code).toBe("level_below_minimum");
          const least = /^A trust level is at least (.+)\.$/.exec(
            refusal!.message
          )?.[1];
          expect(least).toBeDefined();
          const again = plan(asTyped(least!));
          expect(again.refusal).toBeNull();
          expect(again.level! >= MIN_LEVEL_LAMPORTS).toBe(true);
        }
      ),
      propertyOptions(600)
    );
  });
});
