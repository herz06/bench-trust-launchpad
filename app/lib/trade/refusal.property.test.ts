/**
 * Property tests of why the trade box won't send a trade (refusal.ts:
 * tradeRefusal), over random attempts, against the reasons the docs give
 * (docs/docs-index.md, step 9, part 3, "Why a trade isn't sent"):
 * - nothing refuses a trade that can go: not the owner's own token, from a
 *   plain wallet, a buy into an account nobody else may move tokens out of
 *   and that another wallet doesn't hold (the second review's H-23, H-04),
 *   an amount, a quote, within what is held and what the pool pays for,
 *   and a wallet that holds what the trade needs, and never less than the
 *   fee and its own rent minimum;
 * - something refuses every trade that can't;
 * - every refusal says something true, with the amounts it names, and the
 *   owner is told first. With the exact writer the amounts are the very
 *   ones; with the trade box's own (tradeWords, at rates Bench takes or
 *   without one), a least amount typed back stands for at least it and a
 *   most amount for at most it.
 * No network:
 *   bun test --conditions=react-server app/lib/trade/refusal.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import fc from "fast-check";
import { CLEAR_STANDING, type AccountStanding } from "../chain/token-account";
import { propertyOptions } from "../property-testing";
import { typedLamports } from "./amounts";
import { TRADE_FEE_LAMPORTS } from "./instructions";
import type { TradeQuote } from "./quote";
import {
  tradeRefusal,
  tradeWords,
  type TradeAttempt,
  type TradeWords,
} from "./refusal";

const SOL = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;

/** How the tests write money: the lamports themselves, least and most alike, so a sentence reads back exactly. */
const EXACT: TradeWords = {
  atLeast: (lamports) => `[${lamports}]`,
  atMost: (lamports) => `[${lamports}]`,
};

/** A writer of refusals: the exact one, or the trade box's own at a rate Bench takes (sol-usd.ts) or without one. */
type Writer = { exact: boolean; rate: number | null; words: TradeWords };
const writerArb: fc.Arbitrary<Writer> = fc.oneof(
  fc.constant({ exact: true, rate: null, words: EXACT }),
  fc
    .option(
      fc.oneof(
        fc.integer({ min: 1, max: 100_000_000 }).map((cents) => cents / 100),
        fc.double({ min: 0.01, max: 1_000_000, noNaN: true })
      ),
      { nil: null }
    )
    .map((rate) => ({ exact: false, rate, words: tradeWords(rate) }))
);

/** The amounts a sentence names, in order, as written. */
const figuresOf = (message: string, writer: Writer) =>
  [
    ...message.matchAll(
      writer.exact
        ? /\[-?[0-9]+\]/g
        : /(?:less than )?\$[0-9,]+\.[0-9]{2}|[0-9]+(?:\.[0-9]+)? SOL/g
    ),
  ].map((match) => match[0]);

/** What a figure stands for typed back into the box: in dollars at the writer's rate, or in SOL. */
function typedBack(figure: string, writer: Writer): bigint {
  if (writer.exact) return BigInt(figure.slice(1, -1));
  return figure.startsWith("$")
    ? typedLamports(figure.slice(1).replaceAll(",", ""), "usd", writer.rate)!
    : typedLamports(figure.replace(/ SOL$/, ""), "sol", null)!;
}

describe("why a trade isn't sent (tradeRefusal)", () => {
  const quoteArb: fc.Arbitrary<TradeQuote | null> = fc.option(
    fc.record({
      side: fc.constantFrom("buy" as const, "sell" as const),
      amountIn: fc.bigInt({ min: 1n, max: U64_MAX }),
      amountOut: fc.bigInt({ min: 1n, max: U64_MAX }),
      feeLamports: fc.bigInt({ min: 0n, max: 10n * SOL }),
      feeNumerator: fc.constant(15_000_000n),
      nextSqrtPrice: fc.bigInt({ min: 1n, max: 1n << 100n }),
    }),
    { nil: null }
  );
  /** Someone else's address, standing for a delegate or a close authority. */
  const SOMEONE = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
  /** What stands on the member's account of the token: mostly nothing. */
  const standingArb: fc.Arbitrary<AccountStanding> = fc.oneof(
    { weight: 6, arbitrary: fc.constant(CLEAR_STANDING) },
    {
      weight: 1,
      arbitrary: fc.constant({ ...CLEAR_STANDING, delegate: SOMEONE }),
    },
    {
      weight: 1,
      arbitrary: fc.constant({ ...CLEAR_STANDING, closeAuthority: SOMEONE }),
    },
    {
      weight: 1,
      arbitrary: fc.constant({ ...CLEAR_STANDING, handedAway: true }),
    }
  );
  const attemptArb: fc.Arbitrary<TradeAttempt> = fc.record({
    side: fc.constantFrom("buy" as const, "sell" as const),
    ownToken: fc.boolean(),
    walletPlain: fc.oneof(
      { weight: 6, arbitrary: fc.constant(true) },
      { weight: 1, arbitrary: fc.constant(false) }
    ),
    tokenAccount: standingArb,
    amountIn: fc.option(
      fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 100n * SOL })),
      { nil: null }
    ),
    quote: quoteArb,
    sellsForAtMost: fc.option(fc.bigInt({ min: 0n, max: 10n * SOL }), {
      nil: null,
      freq: 3,
    }),
    maxSell: fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 100n * SOL })),
    holding: fc.oneof(fc.constant(0n), fc.bigInt({ min: 0n, max: 100n * SOL })),
    walletLamports: fc.oneof(
      fc.bigInt({ min: 0n, max: 5_000_000n }),
      fc.bigInt({ min: 0n, max: 200n * SOL })
    ),
    costs: fc
      .tuple(
        fc.bigInt({ min: 0n, max: 5_000_000n }),
        fc.bigInt({ min: 0n, max: 5_000_000n })
      )
      .map(([returned, more]) => ({
        needed: TRADE_FEE_LAMPORTS + returned + more,
        returned,
      })),
    walletMinimum: fc.oneof(
      fc.constant(890_880n),
      fc.bigInt({ min: 0n, max: 2_000_000n })
    ),
    words: fc.constant(EXACT),
  });

  /** What the wallet must hold for the attempt. */
  const needs = (a: TradeAttempt) => {
    const forTheTrade =
      (a.side === "buy" ? (a.amountIn ?? 0n) : 0n) + a.costs.needed;
    const toPayAFee = TRADE_FEE_LAMPORTS + a.walletMinimum;
    return forTheTrade > toPayAFee ? forTheTrade : toPayAFee;
  };

  /** A buy's tokens would go into an account they can be taken out of, or that isn't the member's. */
  const unsafeBuy = (a: TradeAttempt) =>
    a.side === "buy" &&
    (a.tokenAccount.handedAway || a.tokenAccount.delegate !== null);

  /** Everything that must hold for a trade to go: nothing refuses it then. */
  const sendable = (a: TradeAttempt) =>
    !a.ownToken &&
    a.walletPlain &&
    !unsafeBuy(a) &&
    a.amountIn !== null &&
    a.amountIn > 0n &&
    a.quote !== null &&
    a.walletLamports >= needs(a) &&
    (a.side === "buy" ||
      (a.holding > 0n &&
        a.maxSell > 0n &&
        a.sellsForAtMost === null &&
        a.amountIn <= a.holding &&
        a.amountIn <= a.maxSell));

  /**
   * The same attempts at their edges: selling exactly what is held, or
   * exactly the most the pool pays for, or a unit more; a wallet holding
   * exactly what is needed, or a lamport less or more.
   */
  const edgeArb = attemptArb.chain((attempt) =>
    fc
      .record({
        amount: fc.constantFrom("as is", "held", "held+1", "pool", "pool+1"),
        wallet: fc.constantFrom(-1n, 0n, 1n, null),
      })
      .map(({ amount, wallet }) => {
        const amountIn =
          amount === "held"
            ? attempt.holding
            : amount === "held+1"
              ? attempt.holding + 1n
              : amount === "pool"
                ? attempt.maxSell
                : amount === "pool+1"
                  ? attempt.maxSell + 1n
                  : attempt.amountIn;
        const shaped = { ...attempt, amountIn };
        return wallet === null
          ? shaped
          : { ...shaped, walletLamports: needs(shaped) + wallet };
      })
  );

  /**
   * Attempts that can go but for one edge: not the owner's, with a quote,
   * a sale nothing else stands against, selling exactly what is held or
   * what the pool pays for (or a unit more), and a wallet at exactly what
   * the trade needs, a lamport less or more, or plenty; where the trade
   * creates nothing, the wallet's own minimum may be what it needs.
   */
  const nearlyArb: fc.Arbitrary<TradeAttempt> = fc
    .record({
      attempt: attemptArb,
      side: fc.constantFrom("buy" as const, "sell" as const),
      cheap: fc.boolean(),
      amount: fc.constantFrom("held", "held+1", "pool", "pool+1", "less"),
      wallet: fc.constantFrom(-1n, 0n, 1n, 10n ** 12n),
    })
    .map(({ attempt, side, cheap, amount, wallet }) => {
      const holding = attempt.holding > 0n ? attempt.holding : 1n;
      const maxSell = attempt.maxSell > 0n ? attempt.maxSell : 1n;
      const least = holding < maxSell ? holding : maxSell;
      const amountIn =
        side === "buy"
          ? cheap
            ? 1n
            : (attempt.amountIn ?? 1n) + 1n
          : amount === "held"
            ? holding
            : amount === "held+1"
              ? holding + 1n
              : amount === "pool"
                ? maxSell
                : amount === "pool+1"
                  ? maxSell + 1n
                  : least;
      const shaped: TradeAttempt = {
        ...attempt,
        side,
        ownToken: false,
        // A wallet that is plain, and an account the buy can be paid into,
        // unless a close authority stands on it, which refuses nothing.
        walletPlain: true,
        tokenAccount: attempt.tokenAccount.closeAuthority
          ? attempt.tokenAccount
          : CLEAR_STANDING,
        amountIn,
        holding,
        maxSell,
        sellsForAtMost: null,
        quote: attempt.quote ?? {
          side,
          amountIn,
          amountOut: 1n,
          feeLamports: 0n,
          feeNumerator: 15_000_000n,
          nextSqrtPrice: 1n,
        },
        // A trade that creates nothing needs only the fee: then the wallet's minimum counts.
        costs: cheap
          ? { needed: TRADE_FEE_LAMPORTS, returned: 0n }
          : attempt.costs,
      };
      return { ...shaped, walletLamports: needs(shaped) + wallet };
    });

  test("nothing refuses a trade that can go, and something refuses every one that can't", () => {
    fc.assert(
      fc.property(fc.oneof(attemptArb, edgeArb, nearlyArb), (attempt) => {
        expect(tradeRefusal(attempt) === null).toBe(sendable(attempt));
      }),
      propertyOptions(500)
    );
  });

  test("the reason the docs give: the owner first, then a wallet that isn't plain, then a buy into an account that isn't safe, then a sale with nothing held, then a pool nobody can sell into", () => {
    fc.assert(
      fc.property(fc.oneof(attemptArb, edgeArb), (attempt) => {
        const code = tradeRefusal(attempt)?.code;
        if (attempt.ownToken) expect(code).toBe("own_token");
        else if (!attempt.walletPlain) expect(code).toBe("wallet_not_plain");
        else if (attempt.side === "buy" && attempt.tokenAccount.handedAway)
          expect(code).toBe("account_handed_away");
        else if (
          attempt.side === "buy" &&
          attempt.tokenAccount.delegate !== null
        )
          expect(code).toBe("account_delegated");
        else if (attempt.side === "sell" && attempt.holding === 0n)
          expect(code).toBe("nothing_held");
        else if (attempt.side === "sell" && attempt.maxSell === 0n)
          expect(code).toBe("nobody_can_sell");
      }),
      propertyOptions(400)
    );
  });

  test("every refusal says something true, with the amounts it names, written exactly or as the trade box writes them", () => {
    fc.assert(
      fc.property(
        fc.oneof(attemptArb, edgeArb, nearlyArb),
        writerArb,
        (shaped, writer) => {
          const a = { ...shaped, words: writer.words };
          const refusal = tradeRefusal(a);
          if (!refusal) return;
          const sell = a.side === "sell";
          const figures = figuresOf(refusal.message, writer);
          // A least amount stands for at least what it names, a most amount
          // for at most; the exact writer's for exactly that.
          const least = (figure: string, amount: bigint) =>
            writer.exact
              ? expect(typedBack(figure, writer)).toBe(amount)
              : expect(typedBack(figure, writer) >= amount).toBe(true);
          const most = (figure: string, amount: bigint) => {
            if (writer.exact) expect(typedBack(figure, writer)).toBe(amount);
            else if (figure.startsWith("less than ")) {
              // Something, worth less than a cent at the writer's rate.
              const rate = BigInt(Math.round(writer.rate! * 1_000_000));
              expect(amount > 0n && amount * rate < 10n ** 13n).toBe(true);
            } else {
              // No more than the amount, and something wherever there is
              // something: never "$0.00" for an amount.
              const back = typedBack(figure, writer);
              expect(back <= amount && back > 0n === amount > 0n).toBe(true);
            }
          };
          switch (refusal.code) {
            case "own_token":
              expect(a.ownToken).toBe(true);
              break;
            case "wallet_not_plain":
              expect(a.walletPlain).toBe(false);
              break;
            case "account_handed_away":
              expect(a.side === "buy" && a.tokenAccount.handedAway).toBe(true);
              break;
            case "account_delegated":
              expect(a.side === "buy" && a.tokenAccount.delegate !== null).toBe(
                true
              );
              break;
            case "nothing_held":
              expect(sell && a.holding === 0n).toBe(true);
              break;
            case "nobody_can_sell":
              expect(sell && a.maxSell === 0n).toBe(true);
              break;
            case "more_than_it_brings":
              expect(sell && (a.sellsForAtMost ?? 0n) > 0n).toBe(true);
              expect(figures.length).toBe(1);
              most(figures[0], a.sellsForAtMost!);
              break;
            case "too_small":
              expect(
                (sell && a.sellsForAtMost === 0n) || a.quote === null
              ).toBe(true);
              break;
            case "no_amount":
              expect(a.amountIn === null || a.amountIn === 0n).toBe(true);
              break;
            case "more_than_held":
              expect(sell && a.amountIn! > a.holding).toBe(true);
              break;
            case "more_than_the_pool_pays":
              expect(sell && a.amountIn! > a.maxSell).toBe(true);
              break;
            case "not_enough_sol": {
              expect(a.walletLamports < needs(a)).toBe(true);
              // "needs X in your wallet, and you have Y": the two figures,
              // which never read the same; then what stays in the wallet or
              // what comes back with the trade, where the sentence says it.
              least(figures[0], needs(a));
              most(figures[1], a.walletLamports);
              expect(figures[0]).not.toBe(figures[1]);
              const forTheTrade =
                (a.side === "buy" ? a.amountIn! : 0n) + a.costs.needed;
              if (forTheTrade < TRADE_FEE_LAMPORTS + a.walletMinimum)
                least(figures[2], a.walletMinimum);
              else if (a.costs.returned > 0n)
                most(figures[2], a.costs.returned);
              else expect(figures.length).toBe(2);
              break;
            }
            default:
              throw new Error(
                `a refusal no attempt should get: ${refusal.code}`
              );
          }
          // The owner is told first, whatever else stands against the trade.
          if (a.ownToken) expect(refusal.code).toBe("own_token");
        }
      ),
      propertyOptions(500)
    );
  });
});
