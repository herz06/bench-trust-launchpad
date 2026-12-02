/**
 * Property tests of the trade box's plan (plan.ts) and its refusals
 * (refusal.ts): over random Bench pools of DLMM Pro (app/lib/dlmm/test-pools.ts:
 * the SDK's vectors, and those pools moved to every size and price), with
 * DLMM Pro's own quote as the oracle, and random members, forms and
 * rates, what the docs promise (docs/docs-index.md, step 9, part 3: "Why a
 * trade isn't sent"):
 * - an order exists exactly where there is a quote and no refusal, and it
 *   is the quote's amount for at least the member's slippage less than the
 *   quote;
 * - no refusal means the wallet holds what the trade needs: what it pays,
 *   the fee (with the most a large trade's tip can be, where large trades
 *   go privately) and the rent of what it creates, and never less than the
 *   fee and the wallet's own rent minimum; a sale is at most what is held
 *   and what the pool pays for, and the owner never trades their own token;
 * - every refusal says something true, and the sentence names the amounts
 *   it is about;
 * - a sale sells the tokens that were typed, to the base unit (decided
 *   2026-12-02), and with Max all the member can sell.
 * Each with the exact writer and with the trade box's own (refusal.ts:
 * tradeWords) at the form's rate. The refusals themselves:
 * refusal.property.test.ts. No network:
 *   bun test --conditions=react-server app/lib/trade/plan.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import fc from "fast-check";
import { CLEAR_STANDING } from "../chain/token-account";
import type { DlmmBenchPool } from "../dlmm/pool";
import {
  largestBuyLamports,
  maxSellTokens,
  quoteBuy,
  quoteSell,
} from "../dlmm/quote";
import { movedPoolArb, poolArb } from "../dlmm/test-pools";
import { propertyOptions } from "../property-testing";
import { typedLamports, typedTokens } from "./amounts";
import type { TradeState } from "./chain";
import type { TradeProtectionConfig } from "./config";
import { TRADE_FEE_LAMPORTS } from "./instructions";
import {
  orderOf,
  planTrade,
  type TradeForm,
  type TradePlan,
  type TradeRents,
} from "./plan";
import { sandwichSize } from "./protection";
import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  minimumOut,
} from "./quote";
import { tradeWords, type TradeWords } from "./refusal";

const SOL = 1_000_000_000n;

type Member = NonNullable<TradeState["member"]>;
/** The member's token account a sale sells from: any address does here. */
const SELL_FROM = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;

/**
 * Where large trades go privately: two bands Bench's server could give, or
 * none (every cluster of the app today).
 */
const protectionArb: fc.Arbitrary<TradeProtectionConfig | null> = fc.option(
  fc.constantFrom(
    { tipLowLamports: 10_000n, tipHighLamports: 90_000n },
    { tipLowLamports: 1_000n, tipHighLamports: 500_000n }
  ),
  { nil: null }
);

/** The slippage a member may set: the default, a preset, or any value within the bounds. */
const slippageArb = fc.oneof(
  fc.constant(DEFAULT_SLIPPAGE_BPS),
  fc.constantFrom(...SLIPPAGE_PRESETS_BPS),
  fc.bigInt({ min: MIN_SLIPPAGE_BPS, max: MAX_SLIPPAGE_BPS })
);

/**
 * What a trade adds to the network fee, by the docs (Fees: large trades):
 * where large trades go privately, the most a tip can be, for a trade whose
 * SOL (a buy's amount, a sale's quoted proceeds) is at least half of the
 * pool's sandwich size.
 */
function tipOf(
  input: { pool: DlmmBenchPool; protection: TradeProtectionConfig | null },
  plan: Pick<TradePlan, "side" | "amountIn" | "quote">
): bigint {
  if (!input.protection || plan.amountIn === null) return 0n;
  const moves = plan.side === "buy" ? plan.amountIn : plan.quote?.amountOut;
  return moves !== undefined && 2n * moves >= sandwichSize(input.pool)
    ? input.protection.tipHighLamports
    : 0n;
}

/** The rents a cluster asks: those of devnet and mainnet, or others. */
const rentsArb: fc.Arbitrary<TradeRents> = fc.oneof(
  fc.constant({ tokenAccount: 2_039_280n, wallet: 890_880n }),
  fc.record({
    tokenAccount: fc.bigInt({ min: 0n, max: 5_000_000n }),
    wallet: fc.bigInt({ min: 0n, max: 2_000_000n }),
  })
);

const memberArb: fc.Arbitrary<Member> = fc.record({
  walletLamports: fc.oneof(
    fc.bigInt({ min: 0n, max: 10_000_000n }),
    fc.bigInt({ min: 0n, max: 100n * SOL })
  ),
  holding: fc.oneof(
    fc.constant(0n),
    fc.bigInt({ min: 0n, max: 10n ** 9n }),
    fc.bigInt({ min: 0n, max: 21n * 10n ** 12n })
  ),
  hasTokenAccount: fc.boolean(),
  sellFrom: fc.constant(SELL_FROM),
  sellFromClosable: fc.constant(true),
  // A plain wallet, and accounts nothing stands on: what a copied session
  // can leave behind is refusal.test.ts's (the second review's H-23, H-04).
  walletPlain: fc.constant(true),
  tokenAccount: fc.constant(CLEAR_STANDING),
  wsolAccount: fc.constant(CLEAR_STANDING),
  delegated: fc.constant([]),
  // The owner is the rare case: every other member's trade is the point.
  ownsToken: fc.oneof(
    { weight: 7, arbitrary: fc.constant(false) },
    { weight: 1, arbitrary: fc.constant(true) }
  ),
});

/** Rates Bench takes (server/sol-usd.ts): $0.01 to $1,000,000 a SOL. */
const rateArb = fc.oneof(
  fc.integer({ min: 1, max: 100_000_000 }).map((cents) => cents / 100),
  fc.double({ min: 0.01, max: 1_000_000, noNaN: true })
);

/** What a member types: amounts of every size in either unit, and text that is no amount. */
const textArb = fc.oneof(
  fc.bigInt({ min: 0n, max: 10n ** 6n }).map((n) => `0.00${n}`),
  fc.bigInt({ min: 0n, max: 10n ** 4n }).map((n) => `${n}`),
  fc
    .tuple(
      fc.bigInt({ min: 0n, max: 10n ** 5n }),
      fc.bigInt({ min: 0n, max: 99n })
    )
    .map(([whole, cents]) => `${whole}.${cents.toString().padStart(2, "0")}`),
  fc.constantFrom(
    "",
    " ",
    "0",
    "0.00",
    "abc",
    "1,5",
    "-3",
    "1e3",
    "$5",
    ".",
    "1.2.3"
  )
);

const formArb: fc.Arbitrary<TradeForm> = fc.record({
  side: fc.constantFrom("buy" as const, "sell" as const),
  text: textArb,
  unit: fc.constantFrom("usd" as const, "sol" as const),
  sellAll: fc.boolean(),
});

/** How the tests write money: to the lamport, least and most alike. */
const EXACT: TradeWords = {
  atLeast: (lamports) => `[${lamports}]`,
  atMost: (lamports) => `[${lamports}]`,
};
/** The writer a form is said with: the exact one, or the trade box's own at the form's rate. */
const wordsOf = (input: { solUsd: number | null; exact: boolean }) =>
  input.exact ? EXACT : tradeWords(input.solUsd);

/** Base units as tokens to the sixth decimal, as a member could type them. */
const tokensText = (baseUnits: bigint) =>
  `${baseUnits / 1_000_000n}.${(baseUnits % 1_000_000n).toString().padStart(6, "0")}`;

/**
 * A form and who fills it in. Half the sales a member types are a part of
 * what they can sell (in tokens to the base unit, or a base unit more or
 * less): random amounts are mostly more than a holding.
 */
const planArb = fc
  .record({
    pool: poolArb,
    member: fc.option(memberArb, { nil: null, freq: 4 }),
    rents: rentsArb,
    solUsd: fc.option(rateArb, { nil: null }),
    form: formArb,
    exact: fc.boolean(),
    protection: protectionArb,
    slippageBps: slippageArb,
  })
  .chain((input) => {
    const { member, form, pool } = input;
    if (!member || form.side !== "sell" || form.sellAll)
      return fc.constant(input);
    const most = maxSellTokens(pool);
    const all = member.holding < most ? member.holding : most;
    if (all <= 0n) return fc.constant(input);
    return fc.oneof(
      fc.constant(input),
      fc
        .tuple(
          fc.bigInt({ min: 1n, max: all }),
          fc.constantFrom(-1n, 0n, 0n, 1n)
        )
        .map(([tokens, off]) => ({
          ...input,
          form: { ...form, text: tokensText(tokens + off) },
        }))
    );
  });

/**
 * What the wallet must hold for a trade, by the docs (step 9, part 3): what
 * a buy pays, the network fee (with a large trade's tip, where large trades
 * go privately: `tipOf`), and the rent of the accounts the trade creates
 * (the token account a buy creates where there is none; the wrapped-SOL
 * account where there is none, which closes again with the trade); and
 * never less than the fee and the wallet's own rent minimum.
 */
function walletNeeds(
  side: "buy" | "sell",
  amountIn: bigint,
  member: Member,
  rents: TradeRents,
  tip: bigint
): bigint {
  // A first buy's token account, and every trade's own wrapped-SOL account
  // (lent, and back when it closes).
  const creates =
    (side === "buy" && !member.hasTokenAccount ? rents.tokenAccount : 0n) +
    rents.tokenAccount;
  const forTheTrade =
    (side === "buy" ? amountIn : 0n) + TRADE_FEE_LAMPORTS + tip + creates;
  const toPayAFee = TRADE_FEE_LAMPORTS + rents.wallet;
  return forTheTrade > toPayAFee ? forTheTrade : toPayAFee;
}

/** The same forms, with the member's wallet at exactly what the trade needs, a lamport less, or a lamport more. */
const tightArb = planArb.chain((input) => {
  const { member } = input;
  if (!member || member.ownsToken) return fc.constant(input);
  const rich = { ...member, walletLamports: 1n << 80n };
  const plan = planTrade({
    ...input,
    member: rich,
    ownToken: false,
    words: wordsOf(input),
  });
  if (plan.amountIn === null) return fc.constant(input);
  const needs = walletNeeds(
    input.form.side,
    plan.amountIn,
    member,
    input.rents,
    tipOf(input, plan)
  );
  return fc.constantFrom(-1n, 0n, 1n).map((off) => ({
    ...input,
    member: { ...member, walletLamports: needs + off },
  }));
});

/** The same forms with a member who can pay for anything and doesn't own the token: where orders are. */
const richArb = planArb.map((input) => ({
  ...input,
  member: {
    walletLamports: 1_000n * SOL,
    walletPlain: true,
    holding: 10n ** 12n,
    hasTokenAccount: true,
    sellFrom: SELL_FROM,
    sellFromClosable: true,
    tokenAccount: CLEAR_STANDING,
    wsolAccount: CLEAR_STANDING,
    delegated: [],
    ownsToken: false,
    ...(input.member ? { hasTokenAccount: input.member.hasTokenAccount } : {}),
  },
}));

/**
 * A member's sale on a pool someone can sell into, typed as a part of what
 * they can sell (in tokens, to the base unit) or a little more than they
 * hold; or Max.
 */
const saleArb = fc
  .record({
    pool: movedPoolArb
      .map((pool) => ({ pool, most: maxSellTokens(pool) }))
      .filter(({ most }) => most > 0n),
    rents: rentsArb,
    solUsd: fc.option(rateArb, { nil: null }),
    exact: fc.boolean(),
    share: fc.integer({ min: 1, max: 1_000 }),
    held: fc.integer({ min: 1, max: 2_000 }),
    typed: fc.constantFrom("part", "part", "part", "beyond", "max"),
    protection: protectionArb,
    slippageBps: slippageArb,
  })
  .map(
    ({
      pool: { pool, most },
      rents,
      solUsd,
      exact,
      share,
      held,
      typed,
      protection,
      slippageBps,
    }) => {
      const holding = (most * BigInt(held)) / 1_000n + 1n;
      const all = holding < most ? holding : most;
      const tokens =
        typed === "beyond"
          ? holding + 1n + holding / 100n
          : (all * BigInt(share)) / 1_000n + 1n;
      const text = tokensText(tokens);
      return {
        pool,
        rents,
        solUsd,
        exact,
        protection,
        slippageBps,
        member: {
          walletLamports: 1_000n * SOL,
          walletPlain: true,
          holding,
          hasTokenAccount: true,
          sellFrom: SELL_FROM,
          sellFromClosable: true,
          tokenAccount: CLEAR_STANDING,
          wsolAccount: CLEAR_STANDING,
          delegated: [],
          ownsToken: false,
        },
        form: {
          side: "sell" as const,
          text,
          unit: solUsd === null ? ("sol" as const) : ("usd" as const),
          sellAll: typed === "max",
        },
      };
    }
  );

describe("the trade a form stands for (planTrade, orderOf)", () => {
  test("an order exists exactly where there is a quote and no refusal, and is the quote's amount for the member's slippage less", () => {
    fc.assert(
      fc.property(planArb, (input) => {
        const plan = planTrade({
          ...input,
          ownToken: input.member?.ownsToken ?? false,
          words: wordsOf(input),
        });
        const order = orderOf(plan, input.slippageBps);
        expect(order !== null).toBe(
          plan.refusal === null && plan.quote !== null && plan.amountIn !== null
        );
        if (plan.quote) {
          // The quote is the pool's for this very amount.
          expect(plan.quote.amountIn).toBe(plan.amountIn!);
          expect(plan.quote).toEqual(
            (plan.side === "buy" ? quoteBuy : quoteSell)(
              input.pool,
              plan.amountIn!
            )!
          );
        }
        if (!order) return;
        expect(order).toEqual({
          side: input.form.side,
          amountIn: plan.amountIn!,
          minimumOut: minimumOut(plan.quote!.amountOut, input.slippageBps),
          slippageBps: input.slippageBps,
        });
      }),
      propertyOptions(400)
    );
  });

  test("an order of a member's: not their own token, within what they hold and the pool pays, and the wallet holds what it needs", () => {
    fc.assert(
      fc.property(fc.oneof(planArb, richArb, saleArb), (input) => {
        const { member } = input;
        if (!member) return;
        const plan = planTrade({
          ...input,
          ownToken: member.ownsToken,
          words: wordsOf(input),
        });
        const order = orderOf(plan, input.slippageBps);
        if (member.ownsToken) {
          expect(plan.refusal?.code).toBe("own_token");
          expect(order).toBeNull();
          return;
        }
        if (!order) return;
        if (order.side === "sell") {
          expect(order.amountIn <= member.holding).toBe(true);
          expect(order.amountIn <= maxSellTokens(input.pool)).toBe(true);
        }
        expect(
          member.walletLamports >=
            walletNeeds(
              order.side,
              order.amountIn,
              member,
              input.rents,
              tipOf(input, plan)
            )
        ).toBe(true);
      }),
      propertyOptions(400)
    );
  });

  test("a member's trade with an amount and a quote goes exactly when the wallet holds what it needs", () => {
    fc.assert(
      fc.property(tightArb, (input) => {
        const { member } = input;
        if (!member || member.ownsToken) return;
        const plan = planTrade({
          ...input,
          ownToken: false,
          words: wordsOf(input),
        });
        if (plan.amountIn === null || plan.quote === null) return;
        // A sale is typed in tokens, so it can name more than the member
        // holds: refused for that, whatever the wallet holds.
        if (input.form.side === "sell" && plan.amountIn > member.holding) {
          expect(["nothing_held", "more_than_held"]).toContain(
            plan.refusal?.code ?? "none"
          );
          return;
        }
        const enough =
          member.walletLamports >=
          walletNeeds(
            input.form.side,
            plan.amountIn,
            member,
            input.rents,
            tipOf(input, plan)
          );
        expect(plan.refusal?.code ?? "none").toBe(
          enough ? "none" : "not_enough_sol"
        );
      }),
      propertyOptions(400)
    );
  });

  test("a buy pays what was typed, in the unit it was typed in", () => {
    fc.assert(
      fc.property(planArb, (input) => {
        if (input.form.side !== "buy") return;
        const plan = planTrade({
          ...input,
          ownToken: false,
          words: wordsOf(input),
        });
        expect(plan.amountIn).toBe(
          typedLamports(input.form.text, input.form.unit, input.solUsd)
        );
      }),
      propertyOptions(300)
    );
  });

  test("a sale sells the tokens that were typed, whatever the unit and the rate; with Max, all the member holds", () => {
    fc.assert(
      fc.property(fc.oneof(planArb, saleArb), (input) => {
        const { member, form } = input;
        if (form.side !== "sell" || !member) return;
        const plan = planTrade({
          ...input,
          ownToken: false,
          words: wordsOf(input),
        });
        if (form.sellAll) {
          // Max is all the member holds, 100% (2026-12-02).
          expect(plan.amountIn).toBe(
            member.holding > 0n ? member.holding : null
          );
          return;
        }
        expect(plan.amountIn).toBe(typedTokens(form.text));
        // The same sale in the other unit and without a rate: both are a
        // buy's.
        const other = planTrade({
          ...input,
          form: { ...form, unit: form.unit === "usd" ? "sol" : "usd" },
          solUsd: null,
          ownToken: false,
          words: wordsOf(input),
        });
        expect(other.amountIn).toBe(plan.amountIn);
        expect(other.quote).toEqual(plan.quote);
      }),
      propertyOptions(400)
    );
  });

  test("a sale of a part of what a member can sell goes, and one of more than they hold doesn't", () => {
    fc.assert(
      fc.property(saleArb, (input) => {
        const { member, form, pool } = input;
        const plan = planTrade({
          ...input,
          ownToken: false,
          words: wordsOf(input),
        });
        const most = maxSellTokens(pool);
        const order = orderOf(plan, input.slippageBps);
        if (form.sellAll) {
          // All the member holds, 100% (2026-12-02): refused with how many
          // the pool can pay for where that is fewer, and as too small
          // where it brings less than a lamport.
          if (member.holding > most)
            expect(plan.refusal?.code).toBe("more_than_the_pool_pays");
          else if (plan.quote !== null)
            expect(order?.amountIn).toBe(member.holding);
          else expect(plan.refusal?.code).toBe("too_small");
          return;
        }
        const typed = typedTokens(form.text)!;
        if (typed > member.holding) {
          expect(plan.refusal?.code).toBe("more_than_held");
          expect(order).toBeNull();
        } else if (typed > most) {
          expect(plan.refusal?.code).toBe("more_than_the_pool_pays");
          expect(order).toBeNull();
        } else if (plan.quote !== null) {
          // The member here can pay for any trade: nothing stands against it.
          expect(plan.refusal).toBeNull();
          expect(order?.amountIn).toBe(typed);
        } else expect(plan.refusal?.code).toBe("too_small");
      }),
      propertyOptions(300)
    );
  });

  test("text that is no amount is never traded, and is said to be none unless something weightier stands against the trade", () => {
    fc.assert(
      fc.property(
        planArb,
        fc.constantFrom("abc", "1,5", "-3", "1e3", "$5", ".", "1.2.3", "1 000"),
        (input, text) => {
          const form = { ...input.form, text, sellAll: false };
          const plan = planTrade({
            ...input,
            form,
            ownToken: input.member?.ownsToken ?? false,
            words: wordsOf(input),
          });
          expect(orderOf(plan, input.slippageBps)).toBeNull();
          // On DLMM Pro a pool bought up to the tick below its top lets
          // nobody buy, and the box says so before anything is typed
          // (plan.dlmm.test.ts): weightier than what was typed, for a
          // member's buy on such a pool alone.
          const nobodyCanBuy =
            input.member !== null &&
            form.side === "buy" &&
            largestBuyLamports(input.pool) === 0n;
          expect([
            "not_an_amount",
            "own_token",
            "nothing_held",
            "nobody_can_sell",
            "not_traded_here",
            ...(nobodyCanBuy ? ["nobody_can_buy"] : []),
          ]).toContain(plan.refusal?.code ?? "none");
        }
      ),
      propertyOptions(200)
    );
  });

  test("a visitor is told nothing that needs a member", () => {
    fc.assert(
      fc.property(planArb, (input) => {
        const plan = planTrade({
          ...input,
          member: null,
          ownToken: false,
          words: wordsOf(input),
        });
        expect([undefined, "not_an_amount", "not_traded_here"]).toContain(
          plan.refusal?.code
        );
      }),
      propertyOptions(200)
    );
  });
});
