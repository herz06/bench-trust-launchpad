import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { CLEAR_STANDING } from "../chain/token-account";
import { maxSellTokens, quoteBuy, quoteSell } from "../dlmm/quote";
import { poolNamed } from "../dlmm/test-pools";
import { tokensForProceeds } from "./amounts";
import type { TradeState } from "./chain";
import type { TradeProtectionConfig } from "./config";
import {
  checkTrade,
  maxBuyLamports,
  orderOf,
  planTrade,
  type TradeForm,
} from "./plan";
import { largeTradeFrom } from "./protection";
import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
  SLIPPAGE_PRESETS_BPS,
  minimumOut,
} from "./quote";

const SOL = 1_000_000_000n;
/** A token in its base units: six decimals. */
const TOKEN = 1_000_000n;
const RENTS = { tokenAccount: 2_039_280n, wallet: 890_880n };
/** Amounts as a test reads them, to the lamport, least and most alike. */
const EXACT = {
  atLeast: (lamports: bigint) => `${lamports} lamports`,
  atMost: (lamports: bigint) => `${lamports} lamports`,
};

/**
 * A launch's pool on DLMM Pro as launched, the price on its floor: it holds
 * no SOL, so nobody can sell (app/lib/dlmm/test-pools.ts: the SDK's
 * vectors). DLMM Pro's own quote is the oracle here: the plan asks it
 * through app/lib/amm/trade.ts.
 */
const ON_THE_FLOOR = poolNamed("fresh");
/** The same pool after a buy for 1 SOL. */
const AFTER_A_BUY = poolNamed("after-1-sol");

type Member = NonNullable<TradeState["member"]>;
/** The member's token account a sale sells from: any address does here. */
const SELL_FROM = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const member = (more: Partial<Member> = {}): Member => ({
  walletLamports: 10n * SOL,
  walletPlain: true,
  holding: 0n,
  hasTokenAccount: false,
  sellFrom: SELL_FROM,
  sellFromClosable: true,
  tokenAccount: CLEAR_STANDING,
  wsolAccount: CLEAR_STANDING,
  delegated: [],
  ownsToken: false,
  ...more,
});
const form = (more: Partial<TradeForm> = {}): TradeForm => ({
  side: "buy",
  text: "",
  unit: "usd",
  sellAll: false,
  ...more,
});
const plan = (
  more: Partial<Parameters<typeof planTrade>[0]> & { form: TradeForm }
) =>
  planTrade({
    pool: AFTER_A_BUY,
    member: member(),
    ownToken: false,
    solUsd: 200,
    rents: RENTS,
    words: EXACT,
    ...more,
  });

describe("the trade a form stands for", () => {
  test("the pools these tests trade on are what they are taken for", () => {
    expect(maxSellTokens(ON_THE_FLOOR)).toBe(0n);
    expect(maxSellTokens(AFTER_A_BUY)).toBeGreaterThan(0n);
  });

  test("a buy pays what was typed: dollars at the rate, or SOL without one", () => {
    // $100 at $200 a SOL is half a SOL.
    const dollars = plan({ form: form({ text: "100" }) });
    expect(dollars.side).toBe("buy");
    expect(dollars.amountIn).toBe(SOL / 2n);
    expect(dollars.quote).toEqual(quoteBuy(AFTER_A_BUY, SOL / 2n));
    expect(dollars.quote?.amountOut).toBeGreaterThan(0n);
    expect(dollars.refusal).toBeNull();

    const sol = plan({
      form: form({ text: "0.5", unit: "sol" }),
      solUsd: null,
    });
    expect(sol.amountIn).toBe(SOL / 2n);
    expect(sol.quote).toEqual(dollars.quote);
    expect(sol.refusal).toBeNull();

    // Dollars without a rate are no amount.
    const noRate = plan({ form: form({ text: "100" }), solUsd: null });
    expect([noRate.amountIn, noRate.quote, noRate.refusal?.code]).toEqual([
      null,
      null,
      "no_amount",
    ]);
  });

  test("nothing typed, or nothing: nothing to send", () => {
    for (const text of ["", "  ", "0", "0.00"]) {
      const none = plan({ form: form({ text }) });
      expect(none.quote).toBeNull();
      expect(none.refusal?.code).toBe("no_amount");
      expect(orderOf(none, DEFAULT_SLIPPAGE_BPS)).toBeNull();
    }
  });

  test("text with a comma is refused with the reason: amounts take a dot and no commas (step 10)", () => {
    for (const [text, unit, message] of [
      [
        "1,679.20",
        "usd",
        "Type the amount without commas, with a dot before the cents, like 1679.20.",
      ],
      [
        "1,5",
        "usd",
        "Type the amount without commas, with a dot before the cents, like 1679.20.",
      ],
      [
        "1,000",
        "sol",
        "Type the amount without commas, with a dot before the decimals, like 0.25.",
      ],
    ] as const)
      for (const side of ["buy", "sell"] as const) {
        const not = plan({
          form: form({ side, text, unit }),
          member: member({ holding: 5_000_000n }),
        });
        expect(not.quote).toBeNull();
        expect(not.refusal).toEqual({
          code: "not_an_amount",
          // A sale's text is tokens, whatever unit a buy would be typed
          // in: they have decimals, not cents.
          message:
            side === "sell"
              ? "Type the amount without commas, with a dot before the decimals, like 0.25."
              : message,
        });
        expect(orderOf(not, DEFAULT_SLIPPAGE_BPS)).toBeNull();
      }
  });

  test("text that isn't an amount is said to be none, to a visitor too", () => {
    for (const text of ["abc", "-3", "1.2.3", "$5", "1e3"])
      for (const who of [member({ holding: 5_000_000n }), null])
        for (const side of ["buy", "sell"] as const) {
          const not = plan({ form: form({ side, text }), member: who });
          expect(not.quote).toBeNull();
          expect(not.refusal).toEqual({
            code: "not_an_amount",
            message: "Write the amount with digits and a point, like 12.50.",
          });
          expect(orderOf(not, DEFAULT_SLIPPAGE_BPS)).toBeNull();
        }
    // With Max the text doesn't count; and what stands against the trade
    // whatever is typed comes first.
    expect(
      plan({
        form: form({ side: "sell", text: "abc", sellAll: true }),
        member: member({ holding: 1_000_000n, hasTokenAccount: true }),
      }).refusal
    ).toBeNull();
    expect(
      plan({ form: form({ text: "abc" }), ownToken: true }).refusal?.code
    ).toBe("own_token");
    expect(
      plan({ form: form({ side: "sell", text: "abc" }) }).refusal?.code
    ).toBe("nothing_held");
  });

  test("a first buy needs the amount, the fee and two accounts' rent in the wallet, to the lamport", () => {
    const needed = SOL / 2n + 5_000n + 2n * RENTS.tokenAccount;
    const enough = plan({
      form: form({ text: "100" }),
      member: member({ walletLamports: needed }),
    });
    expect(enough.refusal).toBeNull();
    const short = plan({
      form: form({ text: "100" }),
      member: member({ walletLamports: needed - 1n }),
    });
    expect(short.refusal?.code).toBe("not_enough_sol");
    // The quote is still there to show.
    expect(short.quote).toEqual(enough.quote);
    expect(orderOf(short, DEFAULT_SLIPPAGE_BPS)).toBeNull();
    // A later buy needs one account's rent less.
    const later = plan({
      form: form({ text: "100" }),
      member: member({
        walletLamports: needed - RENTS.tokenAccount,
        hasTokenAccount: true,
        holding: 5n,
      }),
    });
    expect(later.refusal).toBeNull();
  });

  test("a sale is typed in the token, and sells exactly the tokens typed (decided 2026-12-02)", () => {
    const holding = maxSellTokens(AFTER_A_BUY);
    expect(holding).toBeGreaterThan(20n * TOKEN);
    const holder = member({ holding, hasTokenAccount: true });
    // 20 tokens: not $20, and not 20 SOL. The unit and the rate are a buy's.
    for (const unit of ["usd", "sol"] as const)
      for (const solUsd of [200, null]) {
        const sale = plan({
          form: form({ side: "sell", text: "20", unit }),
          member: holder,
          solUsd,
        });
        expect(sale.side).toBe("sell");
        expect(sale.amountIn).toBe(20n * TOKEN);
        expect(sale.quote).toEqual(quoteSell(AFTER_A_BUY, 20n * TOKEN));
        expect(sale.refusal).toBeNull();
      }
    // To the token's sixth decimal; what is typed beyond it is cut.
    const fine = (text: string) =>
      plan({ form: form({ side: "sell", text }), member: holder }).amountIn;
    expect(fine("1500.5")).toBe(1_500_500_000n);
    expect(fine("0.000001")).toBe(1n);
    expect(fine("0.0000019")).toBe(1n);
    expect(fine(".5")).toBe(500_000n);
    // Nothing typed, or nothing: no amount.
    for (const text of ["", " ", "0", "0.0000001"])
      expect(
        plan({ form: form({ side: "sell", text }), member: holder }).refusal
          ?.code
      ).toBe("no_amount");
    // A comma is refused with its reason, in the words for decimals: tokens
    // have no cents.
    expect(
      plan({ form: form({ side: "sell", text: "1,5" }), member: holder })
        .refusal
    ).toEqual({
      code: "not_an_amount",
      message:
        "Type the amount without commas, with a dot before the decimals, like 0.25.",
    });
  });

  test("Max sells all the member holds, 100%: where the pool can't pay for all of it, it says how many it can", () => {
    const most = maxSellTokens(AFTER_A_BUY);
    // All of it; what is typed beside it doesn't count.
    const all = plan({
      form: form({ side: "sell", text: "0.01", sellAll: true }),
      member: member({ holding: 1_000_000n, hasTokenAccount: true }),
    });
    expect(all.amountIn).toBe(1_000_000n);
    expect(all.quote).toEqual(quoteSell(AFTER_A_BUY, 1_000_000n));
    expect(all.refusal).toBeNull();
    // More than the pool can pay for: still all of it, refused with how
    // many the pool can pay for (the user, 2026-12-02: "the max button on
    // Sell should be equivalent to 100%").
    const beyond = plan({
      form: form({ side: "sell", sellAll: true }),
      member: member({ holding: most * 3n, hasTokenAccount: true }),
    });
    expect(beyond.amountIn).toBe(most * 3n);
    expect(beyond.quote).toBeNull();
    expect(beyond.refusal?.code).toBe("more_than_the_pool_pays");
    expect(orderOf(beyond, DEFAULT_SLIPPAGE_BPS)).toBeNull();
  });

  test("a sale typed for more tokens than the member holds says how many they hold", () => {
    const holding = 1_000n * TOKEN;
    const holder = member({ holding, hasTokenAccount: true });
    // All of them go, to the base unit.
    const all = plan({
      form: form({ side: "sell", text: "1000" }),
      member: holder,
    });
    expect(all.amountIn).toBe(holding);
    expect(all.refusal).toBeNull();
    // One base unit more doesn't.
    const sale = plan({
      form: form({ side: "sell", text: "1000.000001" }),
      member: holder,
    });
    expect(sale.amountIn).toBe(holding + 1n);
    expect(sale.refusal).toEqual({
      code: "more_than_held",
      message: "You hold 1,000 tokens.",
    });
    expect(orderOf(sale, DEFAULT_SLIPPAGE_BPS)).toBeNull();
    // More than the pool can pay for, by a member who holds that many.
    const most = maxSellTokens(AFTER_A_BUY);
    const rich = member({ holding: most * 3n, hasTokenAccount: true });
    const beyond = plan({
      form: form({
        side: "sell",
        text: `${(most + 1n) / TOKEN + 1n}`,
      }),
      member: rich,
    });
    expect(beyond.quote).toBeNull();
    expect(beyond.refusal?.code).toBe("more_than_the_pool_pays");
    expect(orderOf(beyond, DEFAULT_SLIPPAGE_BPS)).toBeNull();
  });

  test("where nobody can sell, a sale says so, with Max too; a buy goes through", () => {
    const holder = member({ holding: 5_000_000n, hasTokenAccount: true });
    for (const one of [
      form({ side: "sell", text: "20" }),
      form({ side: "sell", sellAll: true }),
      form({ side: "sell" }),
    ]) {
      const sale = plan({ form: one, pool: ON_THE_FLOOR, member: holder });
      expect(sale.quote).toBeNull();
      expect(sale.refusal?.code).toBe("nobody_can_sell");
      expect(orderOf(sale, DEFAULT_SLIPPAGE_BPS)).toBeNull();
    }
    expect(
      plan({ form: form({ text: "100" }), pool: ON_THE_FLOOR }).refusal
    ).toBeNull();
  });

  test("a member who holds nothing can't sell; the token's own owner trades neither way", () => {
    expect(
      plan({ form: form({ side: "sell", text: "20" }) }).refusal?.code
    ).toBe("nothing_held");
    expect(
      plan({ form: form({ text: "100" }), ownToken: true }).refusal?.code
    ).toBe("own_token");
    expect(
      plan({
        form: form({ side: "sell", sellAll: true }),
        ownToken: true,
        member: member({ holding: 5_000_000n, hasTokenAccount: true }),
      }).refusal?.code
    ).toBe("own_token");
  });

  test("a visitor sees a buy's quote and a sale's, and nothing that is a member's own", () => {
    const buy = plan({ form: form({ text: "100" }), member: null });
    expect(buy.quote).toEqual(quoteBuy(AFTER_A_BUY, SOL / 2n));
    expect(buy.refusal).toBeNull();
    // What 20 tokens would bring: a sale is typed in tokens, so it has a
    // quote without a holding to work it out from.
    const sale = plan({
      form: form({ side: "sell", text: "20" }),
      member: null,
    });
    expect([sale.amountIn, sale.quote, sale.refusal]).toEqual([
      20n * TOKEN,
      quoteSell(AFTER_A_BUY, 20n * TOKEN),
      null,
    ]);
  });
});

describe("the order a press of the button sends", () => {
  test("the plan's amount, for at least 2.5% less than the quote the member saw by default", () => {
    const buy = plan({ form: form({ text: "100" }) });
    expect(orderOf(buy, DEFAULT_SLIPPAGE_BPS)).toEqual({
      side: "buy",
      amountIn: SOL / 2n,
      minimumOut: minimumOut(buy.quote!.amountOut),
      slippageBps: 250n,
    });
    // 2.5%, rounded up: never more than 2.5% below the quote.
    const { minimumOut: least } = orderOf(buy, DEFAULT_SLIPPAGE_BPS)!;
    expect(least * 10_000n).toBeGreaterThanOrEqual(
      buy.quote!.amountOut * 9_750n
    );
    expect((least - 1n) * 10_000n).toBeLessThan(buy.quote!.amountOut * 9_750n);

    const sale = plan({
      form: form({ side: "sell", sellAll: true }),
      member: member({ holding: 1_000_000_000n, hasTokenAccount: true }),
    });
    expect(orderOf(sale, DEFAULT_SLIPPAGE_BPS)).toEqual({
      side: "sell",
      amountIn: 1_000_000_000n,
      minimumOut: minimumOut(sale.quote!.amountOut),
      slippageBps: 250n,
    });
  });

  test("with the member's own slippage: every preset and both bounds, carried with the order", () => {
    const buy = plan({ form: form({ text: "100" }) });
    const quoted = buy.quote!.amountOut;
    for (const slippageBps of [
      ...SLIPPAGE_PRESETS_BPS,
      MIN_SLIPPAGE_BPS,
      MAX_SLIPPAGE_BPS,
      375n,
    ]) {
      const order = orderOf(buy, slippageBps)!;
      expect(order.slippageBps).toBe(slippageBps);
      expect(order.minimumOut).toBe(minimumOut(quoted, slippageBps));
      // The least whole amount within that slippage of the quote.
      expect(order.minimumOut * 10_000n).toBeGreaterThanOrEqual(
        quoted * (10_000n - slippageBps)
      );
      expect((order.minimumOut - 1n) * 10_000n).toBeLessThan(
        quoted * (10_000n - slippageBps)
      );
    }
    // More slippage, a lower minimum.
    expect(orderOf(buy, 1_000n)!.minimumOut).toBeLessThan(
      orderOf(buy, 50n)!.minimumOut
    );
    // A slippage outside the bounds is no order Bench sends.
    for (const slippageBps of [
      0n,
      MIN_SLIPPAGE_BPS - 1n,
      MAX_SLIPPAGE_BPS + 1n,
    ])
      expect(() => orderOf(buy, slippageBps)).toThrow(RangeError);
  });
});

describe("a large trade's tip, where large trades go privately", () => {
  /** A band as Bench's server could give it. */
  const BAND: TradeProtectionConfig = {
    tipLowLamports: 10_000n,
    tipHighLamports: 90_000n,
  };
  const FEE = 5_000n;
  /** The rent a trade lends its own wrapped-SOL account while it runs, and gets back (instructions.ts). */
  const LENT = RENTS.tokenAccount;
  /** A member with their token account: a buy needs the fee and what it lends besides its amount. */
  const ready = (walletLamports: bigint) =>
    member({ walletLamports, hasTokenAccount: true });
  const from = largeTradeFrom(AFTER_A_BUY)!;

  test("counts as network fee at the band's high end, for a large trade only", () => {
    const check = (amountIn: bigint, walletLamports: bigint) =>
      checkTrade({
        side: "buy",
        amountIn,
        pool: AFTER_A_BUY,
        member: ready(walletLamports),
        ownToken: false,
        rents: RENTS,
        words: EXACT,
        protection: BAND,
      }).refusal;
    // A large buy needs its amount, the fee, what it lends and the most the
    // tip can be.
    expect(check(from, from + FEE + LENT + 90_000n)).toBeNull();
    expect(check(from, from + FEE + LENT + 89_999n)).toEqual({
      code: "not_enough_sol",
      message: `Not enough SOL. This buy needs ${from + FEE + LENT + 90_000n} lamports in your wallet, and you have ${from + FEE + LENT + 89_999n} lamports. ${LENT} lamports of it comes back with the trade.`,
    });
    // A lamport less is a buy that goes the normal way: no tip.
    expect(check(from - 1n, from - 1n + FEE + LENT)).toBeNull();
    // Without a band, nothing of it.
    expect(
      checkTrade({
        side: "buy",
        amountIn: from,
        pool: AFTER_A_BUY,
        member: ready(from + FEE + LENT),
        ownToken: false,
        rents: RENTS,
        words: EXACT,
      }).refusal
    ).toBeNull();
  });

  test("a sale by what it brings: a large one needs the fee and the tip in the wallet", () => {
    const tokens = tokensForProceeds(AFTER_A_BUY, from, 10n ** 18n)!;
    const sale = (amountIn: bigint, walletLamports: bigint) =>
      checkTrade({
        side: "sell",
        amountIn,
        pool: AFTER_A_BUY,
        member: { ...ready(walletLamports), holding: tokens },
        ownToken: false,
        // No wallet minimum here, so that the fee, what the sale lends and
        // the tip are all it needs.
        rents: { ...RENTS, wallet: 0n },
        words: EXACT,
        protection: BAND,
      }).refusal?.code ?? null;
    expect(sale(tokens, FEE + LENT + 90_000n)).toBeNull();
    expect(sale(tokens, FEE + LENT + 89_999n)).toBe("not_enough_sol");
    // A base unit fewer brings less than the line: no tip.
    expect(sale(tokens - 1n, FEE + LENT)).toBeNull();
  });

  test("Max puts the most the tip can be aside for a large buy, and the plan pays exactly that", () => {
    const wallet = ready(10n * SOL);
    const most = maxBuyLamports(wallet, RENTS, {
      pool: AFTER_A_BUY,
      protection: BAND,
    })!;
    expect(most).toBe(10n * SOL - FEE - LENT - 90_000n);
    const all = plan({
      member: wallet,
      form: form({ buyAll: true }),
      protection: BAND,
    });
    expect(all.amountIn).toBe(most);
    expect(all.refusal).toBeNull();
    // A lamport more is refused for want of SOL: Max is the most there is.
    expect(
      checkTrade({
        side: "buy",
        amountIn: most + 1n,
        pool: AFTER_A_BUY,
        member: wallet,
        ownToken: false,
        rents: RENTS,
        words: EXACT,
        protection: BAND,
      }).refusal?.code
    ).toBe("not_enough_sol");
  });

  test("where the tip would take a buy below the line, Max is the largest buy that goes the normal way", () => {
    // The wallet pays for a large buy, but not for its tip besides.
    for (const short of [1n, 45_000n, 90_000n]) {
      const wallet = ready(from + FEE + LENT + 90_000n - short);
      const most = maxBuyLamports(wallet, RENTS, {
        pool: AFTER_A_BUY,
        protection: BAND,
      });
      expect(most).toBe(from - 1n);
      expect(
        checkTrade({
          side: "buy",
          amountIn: most!,
          pool: AFTER_A_BUY,
          member: wallet,
          ownToken: false,
          rents: RENTS,
          words: EXACT,
          protection: BAND,
        }).refusal
      ).toBeNull();
    }
    // With exactly enough for it, the large buy.
    expect(
      maxBuyLamports(ready(from + FEE + LENT + 90_000n), RENTS, {
        pool: AFTER_A_BUY,
        protection: BAND,
      })
    ).toBe(from);
    // A small wallet's buy is small: nothing put aside.
    expect(
      maxBuyLamports(ready(SOL / 10n), RENTS, {
        pool: AFTER_A_BUY,
        protection: BAND,
      })
    ).toBe(SOL / 10n - FEE - LENT);
  });
});

describe("the same check on a set amount, as it runs before a trade is built", () => {
  const setting = {
    pool: AFTER_A_BUY,
    member: member({ holding: 1_000_000_000n, hasTokenAccount: true }),
    ownToken: false,
    rents: RENTS,
    words: EXACT,
  };

  test("the amount is taken as it is, not worked out again", () => {
    const buy = checkTrade({ ...setting, side: "buy", amountIn: 123_456_789n });
    expect(buy.quote).toEqual(quoteBuy(AFTER_A_BUY, 123_456_789n));
    expect(buy.refusal).toBeNull();
    const sale = checkTrade({ ...setting, side: "sell", amountIn: 777_777n });
    expect(sale.quote).toEqual(quoteSell(AFTER_A_BUY, 777_777n));
    expect(sale.refusal).toBeNull();
  });

  test("what has changed since the press refuses it", () => {
    // The tokens are gone, the pool can't pay any more, the SOL is spent.
    expect(
      checkTrade({
        ...setting,
        side: "sell",
        amountIn: 777_777n,
        member: member({ holding: 777_776n, hasTokenAccount: true }),
      }).refusal?.code
    ).toBe("more_than_held");
    expect(
      checkTrade({
        ...setting,
        side: "sell",
        amountIn: 777_777n,
        pool: ON_THE_FLOOR,
      }).refusal?.code
    ).toBe("nobody_can_sell");
    expect(
      checkTrade({
        ...setting,
        side: "buy",
        amountIn: SOL,
        member: member({ walletLamports: SOL }),
      }).refusal?.code
    ).toBe("not_enough_sol");
    expect(
      checkTrade({ ...setting, side: "buy", amountIn: SOL, ownToken: true })
        .refusal?.code
    ).toBe("own_token");
  });
});

describe("Max for a buy: all the wallet can pay", () => {
  const FEE = 5_000n;

  test("what the wallet holds, less the fee and the two accounts' rent on a first buy", () => {
    const first = member({ walletLamports: SOL });
    expect(maxBuyLamports(first, RENTS)).toBe(
      SOL - FEE - RENTS.tokenAccount - RENTS.tokenAccount
    );
    // With the token account there already, the fee and what the trade
    // lends its own wrapped-SOL account are put aside.
    const again = member({ walletLamports: SOL, hasTokenAccount: true });
    expect(maxBuyLamports(again, RENTS)).toBe(SOL - FEE - RENTS.tokenAccount);
  });

  test("the plan pays exactly that, whatever was typed, and nothing refuses it", () => {
    const wallet = member({ walletLamports: SOL, hasTokenAccount: true });
    const most = maxBuyLamports(wallet, RENTS)!;
    const all = plan({
      member: wallet,
      form: form({ text: "abc", buyAll: true }),
    });
    expect(all.amountIn).toBe(most);
    expect(all.quote).toEqual(quoteBuy(AFTER_A_BUY, most));
    expect(all.refusal).toBeNull();
    expect(orderOf(all, DEFAULT_SLIPPAGE_BPS)?.amountIn).toBe(most);
    // A lamport more is refused for want of SOL: Max is the most there is.
    const over = checkTrade({
      side: "buy",
      amountIn: most + 1n,
      pool: AFTER_A_BUY,
      member: wallet,
      ownToken: false,
      rents: RENTS,
      words: EXACT,
    });
    expect(over.refusal?.code).toBe("not_enough_sol");
  });

  test("nothing to pay with, or nobody signed in, is no amount", () => {
    expect(
      maxBuyLamports(
        member({ walletLamports: FEE + 2n * RENTS.tokenAccount }),
        RENTS
      )
    ).toBeNull();
    expect(maxBuyLamports(null, RENTS)).toBeNull();
  });

  test("Max on the sale's side doesn't make a buy, and Max for a buy doesn't touch a sale", () => {
    const sale = plan({
      member: member({ holding: 1_000_000n, hasTokenAccount: true }),
      form: form({ side: "sell", text: "1", buyAll: true }),
    });
    expect(sale.side).toBe("sell");
    const typed = plan({ form: form({ text: "100", buyAll: false }) });
    expect(typed.amountIn).toBe(SOL / 2n);
  });
});
