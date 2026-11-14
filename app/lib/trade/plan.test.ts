import { describe, expect, test } from "bun:test";
import { getBase64Encoder } from "@solana/kit";
import golden from "../../../anchor/programs/bench/tests/fixtures/quote.vectors.json";
import { decodeDammPool, type DammPool } from "../damm-pool";
import { tokensForProceeds } from "./amounts";
import type { TradeState } from "./chain";
import {
  checkTrade,
  maxBuyLamports,
  orderOf,
  planTrade,
  type TradeForm,
} from "./plan";
import { maxSellTokens, minimumOut, quoteBuy, quoteSell } from "./quote";

const SOL = 1_000_000_000n;
const RENTS = { tokenAccount: 2_039_280n, wallet: 890_880n };
/** Amounts as a test reads them, to the lamport, least and most alike. */
const EXACT = {
  atLeast: (lamports: bigint) => `${lamports} lamports`,
  atMost: (lamports: bigint) => `${lamports} lamports`,
};

/** A real pool account, as the Rust test recorded it before the trade with that note. */
function poolBefore(note: string): DammPool {
  const vector = golden.vectors.find((one) => one.note === note);
  if (!vector) throw new Error(`No vector "${note}"`);
  return decodeDammPool(new Uint8Array(getBase64Encoder().encode(vector.pool)));
}
/** A pool at its lowest price: it holds no SOL, so nobody can sell. */
const AT_MINIMUM = poolBefore("at the minimum: sell 1000000 base units");
/** The same pool after a buy for 1 SOL. */
const TRADED = poolBefore("1 SOL: sell half back");

type Member = NonNullable<TradeState["member"]>;
const member = (more: Partial<Member> = {}): Member => ({
  walletLamports: 10n * SOL,
  holding: 0n,
  hasTokenAccount: false,
  hasWsolAccount: false,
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
    pool: TRADED,
    member: member(),
    ownToken: false,
    solUsd: 200,
    rents: RENTS,
    words: EXACT,
    ...more,
  });

describe("the trade a form stands for", () => {
  test("the pools these tests trade on are what they are taken for", () => {
    expect(maxSellTokens(AT_MINIMUM)).toBe(0n);
    expect(maxSellTokens(TRADED)).toBeGreaterThan(0n);
  });

  test("a buy pays what was typed: dollars at the rate, or SOL without one", () => {
    // $100 at $200 a SOL is half a SOL.
    const dollars = plan({ form: form({ text: "100" }) });
    expect(dollars.side).toBe("buy");
    expect(dollars.amountIn).toBe(SOL / 2n);
    expect(dollars.quote).toEqual(quoteBuy(TRADED, SOL / 2n));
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
      expect(orderOf(none)).toBeNull();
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
        expect(not.refusal).toEqual({ code: "not_an_amount", message });
        expect(orderOf(not)).toBeNull();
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
          expect(orderOf(not)).toBeNull();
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
    expect(orderOf(short)).toBeNull();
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

  test("a sale is typed as what it should bring, and sells the fewest tokens that bring it", () => {
    const holding = maxSellTokens(TRADED);
    // $20 at $200 a SOL: a tenth of a SOL.
    const sale = plan({
      form: form({ side: "sell", text: "20" }),
      member: member({ holding, hasTokenAccount: true }),
    });
    expect(sale.side).toBe("sell");
    expect(sale.amountIn).toBe(tokensForProceeds(TRADED, SOL / 10n, holding));
    expect(sale.amountIn).toBeGreaterThan(0n);
    expect(sale.amountIn).toBeLessThan(holding);
    expect(sale.quote).toEqual(quoteSell(TRADED, sale.amountIn!));
    expect(sale.quote!.amountOut).toBeGreaterThanOrEqual(SOL / 10n);
    // One base unit less would bring less than was typed.
    expect(quoteSell(TRADED, sale.amountIn! - 1n)!.amountOut).toBeLessThan(
      SOL / 10n
    );
    expect(sale.refusal).toBeNull();
  });

  test("Max sells all the member holds, or as much of it as the pool can pay for", () => {
    const most = maxSellTokens(TRADED);
    // All of it; what is typed beside it doesn't count.
    const all = plan({
      form: form({ side: "sell", text: "0.01", sellAll: true }),
      member: member({ holding: 1_000_000n, hasTokenAccount: true }),
    });
    expect(all.amountIn).toBe(1_000_000n);
    expect(all.quote).toEqual(quoteSell(TRADED, 1_000_000n));
    expect(all.refusal).toBeNull();
    // More than the pool can pay for: what it can.
    const capped = plan({
      form: form({ side: "sell", sellAll: true }),
      member: member({ holding: most * 3n, hasTokenAccount: true }),
    });
    expect(capped.amountIn).toBe(most);
    expect(capped.quote).toEqual(quoteSell(TRADED, most));
    expect(capped.refusal).toBeNull();
  });

  test("a sale typed for more than the member's tokens bring says what they bring", () => {
    const holding = 1_000_000_000n;
    const brings = quoteSell(TRADED, holding)!.amountOut;
    const sale = plan({
      form: form({ side: "sell", text: "5000" }),
      member: member({ holding, hasTokenAccount: true }),
    });
    expect([sale.amountIn, sale.quote]).toEqual([null, null]);
    expect(sale.refusal).toEqual({
      code: "more_than_it_brings",
      message: `You can sell for ${brings} lamports at the most right now. Max sells that much.`,
    });
    expect(orderOf(sale)).toBeNull();
  });

  test("where nobody can sell, a sale says so, with Max too; a buy goes through", () => {
    const holder = member({ holding: 5_000_000n, hasTokenAccount: true });
    for (const one of [
      form({ side: "sell", text: "20" }),
      form({ side: "sell", sellAll: true }),
      form({ side: "sell" }),
    ]) {
      const sale = plan({ form: one, pool: AT_MINIMUM, member: holder });
      expect(sale.amountIn).toBeNull();
      expect(sale.refusal?.code).toBe("nobody_can_sell");
    }
    expect(
      plan({ form: form({ text: "100" }), pool: AT_MINIMUM }).refusal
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

  test("a visitor sees a buy's quote, and nothing that is a member's own", () => {
    const buy = plan({ form: form({ text: "100" }), member: null });
    expect(buy.quote).toEqual(quoteBuy(TRADED, SOL / 2n));
    expect(buy.refusal).toBeNull();
    const sale = plan({
      form: form({ side: "sell", text: "20" }),
      member: null,
    });
    expect([sale.amountIn, sale.quote, sale.refusal]).toEqual([
      null,
      null,
      null,
    ]);
  });

  test("a pool whose fee Bench can't quote isn't traded here, by anyone", () => {
    const other = { ...TRADED, dynamicFee: true };
    for (const who of [member({ holding: 5_000_000n }), null])
      for (const one of [
        form({ text: "100" }),
        form({ side: "sell", text: "20" }),
        form({ side: "sell", sellAll: true }),
      ]) {
        const refused = plan({ form: one, pool: other, member: who });
        expect(refused.quote).toBeNull();
        expect(refused.refusal?.code).toBe("not_traded_here");
        expect(orderOf(refused)).toBeNull();
      }
  });
});

describe("the order a press of the button sends", () => {
  test("the plan's amount, for at least 2.5% less than the quote the member saw", () => {
    const buy = plan({ form: form({ text: "100" }) });
    expect(orderOf(buy)).toEqual({
      side: "buy",
      amountIn: SOL / 2n,
      minimumOut: minimumOut(buy.quote!.amountOut),
    });
    // 2.5%, rounded up: never more than 2.5% below the quote.
    const { minimumOut: least } = orderOf(buy)!;
    expect(least * 10_000n).toBeGreaterThanOrEqual(
      buy.quote!.amountOut * 9_750n
    );
    expect((least - 1n) * 10_000n).toBeLessThan(buy.quote!.amountOut * 9_750n);

    const sale = plan({
      form: form({ side: "sell", sellAll: true }),
      member: member({ holding: 1_000_000_000n, hasTokenAccount: true }),
    });
    expect(orderOf(sale)).toEqual({
      side: "sell",
      amountIn: 1_000_000_000n,
      minimumOut: minimumOut(sale.quote!.amountOut),
    });
  });
});

describe("the same check on a set amount, as it runs before a trade is built", () => {
  const setting = {
    pool: TRADED,
    member: member({ holding: 1_000_000_000n, hasTokenAccount: true }),
    ownToken: false,
    rents: RENTS,
    words: EXACT,
  };

  test("the amount is taken as it is, not worked out again", () => {
    const buy = checkTrade({ ...setting, side: "buy", amountIn: 123_456_789n });
    expect(buy.quote).toEqual(quoteBuy(TRADED, 123_456_789n));
    expect(buy.refusal).toBeNull();
    const sale = checkTrade({ ...setting, side: "sell", amountIn: 777_777n });
    expect(sale.quote).toEqual(quoteSell(TRADED, 777_777n));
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
        pool: AT_MINIMUM,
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
    // With both accounts there already, only the fee is put aside.
    const again = member({
      walletLamports: SOL,
      hasTokenAccount: true,
      hasWsolAccount: true,
    });
    expect(maxBuyLamports(again, RENTS)).toBe(SOL - FEE);
  });

  test("the plan pays exactly that, whatever was typed, and nothing refuses it", () => {
    const wallet = member({ walletLamports: SOL, hasTokenAccount: true });
    const most = maxBuyLamports(wallet, RENTS)!;
    const all = plan({
      member: wallet,
      form: form({ text: "abc", buyAll: true }),
    });
    expect(all.amountIn).toBe(most);
    expect(all.quote).toEqual(quoteBuy(TRADED, most));
    expect(all.refusal).toBeNull();
    expect(orderOf(all)?.amountIn).toBe(most);
    // A lamport more is refused for want of SOL: Max is the most there is.
    const over = checkTrade({
      side: "buy",
      amountIn: most + 1n,
      pool: TRADED,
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
