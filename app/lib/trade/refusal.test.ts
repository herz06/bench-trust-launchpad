import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import { CLEAR_STANDING } from "../chain/token-account";
import type { TradeQuote } from "./quote";
import {
  ACCOUNT_DELEGATED_TEXT,
  ACCOUNT_HANDED_AWAY_TEXT,
  saysRefusal,
  tradeRefusal,
  tradeWords,
  WALLET_NOT_PLAIN_TRADE_TEXT,
  type TradeAttempt,
  type TradeRefusalCode,
} from "./refusal";

const SOL = 1_000_000_000n;
const TOKEN = 1_000_000n;

const quote = (side: "buy" | "sell", amountIn: bigint): TradeQuote => ({
  side,
  amountIn,
  amountOut: 1n,
  feeLamports: 1n,
  feeNumerator: 15_000_000n,
  nextSqrtPrice: 1n,
});

/** A buy of 1 SOL by a member with 2 SOL who holds nothing yet. */
const buy = (more: Partial<TradeAttempt> = {}): TradeAttempt => ({
  side: "buy",
  ownToken: false,
  walletPlain: true,
  tokenAccount: CLEAR_STANDING,
  amountIn: SOL,
  quote: quote("buy", SOL),
  maxSell: 5_000n * TOKEN,
  holding: 0n,
  walletLamports: 2n * SOL,
  // Two accounts' rent and the fee; one account's rent comes back.
  costs: { needed: 4_083_560n, returned: 2_039_280n },
  walletMinimum: 890_880n,
  words: {
    atLeast: (lamports) => `${lamports} lamports`,
    atMost: (lamports) => `${lamports} lamports`,
  },
  ...more,
});

/** A sale of 100 tokens by a member who holds 1,000. */
const sell = (more: Partial<TradeAttempt> = {}): TradeAttempt =>
  buy({
    side: "sell",
    amountIn: 100n * TOKEN,
    quote: quote("sell", 100n * TOKEN),
    holding: 1_000n * TOKEN,
    costs: { needed: 2_044_280n, returned: 2_039_280n },
    ...more,
  });

const code = (attempt: TradeAttempt) => tradeRefusal(attempt)?.code ?? null;

describe("why the trade box won't send a trade", () => {
  test("a trade with nothing against it goes through", () => {
    expect(tradeRefusal(buy())).toBeNull();
    expect(tradeRefusal(sell())).toBeNull();
    // Everything the member holds, and everything the pool can pay for.
    expect(tradeRefusal(sell({ amountIn: 1_000n * TOKEN }))).toBeNull();
    expect(
      tradeRefusal(sell({ amountIn: 1_000n * TOKEN, maxSell: 1_000n * TOKEN }))
    ).toBeNull();
  });

  test("the token's own owner trades neither way, whatever else holds", () => {
    expect(code(buy({ ownToken: true }))).toBe("own_token");
    expect(code(sell({ ownToken: true }))).toBe("own_token");
    expect(code(buy({ ownToken: true, amountIn: null, quote: null }))).toBe(
      "own_token"
    );
  });

  test("nothing typed, or no amount", () => {
    expect(code(buy({ amountIn: null, quote: null }))).toBe("no_amount");
    expect(code(buy({ amountIn: 0n, quote: null }))).toBe("no_amount");
    expect(code(sell({ amountIn: null, quote: null }))).toBe("no_amount");
  });

  test("a sale by someone who holds nothing, before anything else about it", () => {
    expect(code(sell({ holding: 0n }))).toBe("nothing_held");
    expect(code(sell({ holding: 0n, amountIn: null, quote: null }))).toBe(
      "nothing_held"
    );
  });

  test("a sale where nobody can sell says so, even before an amount is typed", () => {
    const refusal = tradeRefusal(
      sell({ maxSell: 0n, amountIn: null, quote: null })
    );
    expect(refusal?.code).toBe("nobody_can_sell");
    expect(refusal?.message).toBe("Insufficient liquidity");
    // A buy there is fine: it is what changes it.
    expect(tradeRefusal(buy({ maxSell: 0n }))).toBeNull();
  });

  test("a sale of more than the member holds, or more than the pool can pay for", () => {
    const over = tradeRefusal(sell({ amountIn: 1_000n * TOKEN + 1n }));
    expect(over).toEqual({
      code: "more_than_held",
      message: "You hold 1,000 tokens.",
    });
    const pool = tradeRefusal(
      sell({ amountIn: 600n * TOKEN, maxSell: 500n * TOKEN, quote: null })
    );
    expect(pool).toEqual({
      code: "more_than_the_pool_pays",
      message: "The pool can pay for 500 tokens at the most right now.",
    });
    // To the base unit: what the pool can pay for is sold, one more isn't.
    expect(
      tradeRefusal(sell({ amountIn: 500n * TOKEN, maxSell: 500n * TOKEN }))
    ).toBeNull();
    expect(
      code(sell({ amountIn: 500n * TOKEN + 1n, maxSell: 500n * TOKEN }))
    ).toBe("more_than_the_pool_pays");
    expect(code(sell({ amountIn: 1_000n * TOKEN + 1n, maxSell: 0n }))).toBe(
      "nobody_can_sell"
    );
  });

  test("an amount with no quote is too small, unless the wallet can't pay for it anyway", () => {
    expect(code(buy({ amountIn: 1n, quote: null }))).toBe("too_small");
    expect(code(sell({ amountIn: 1n, quote: null }))).toBe("too_small");
    // More than a token account can hold has no quote either: what is
    // wrong with it is the wallet.
    expect(code(buy({ amountIn: 1n << 70n, quote: null }))).toBe(
      "not_enough_sol"
    );
  });

  test("a buy needs what it pays and what the trade costs in the wallet, to the lamport", () => {
    const needed = SOL + 4_083_560n;
    expect(tradeRefusal(buy({ walletLamports: needed }))).toBeNull();
    const short = tradeRefusal(buy({ walletLamports: needed - 1n }));
    expect(short?.code).toBe("not_enough_sol");
    expect(short?.message).toBe(
      `Not enough SOL. This buy needs ${needed} lamports in your wallet, and you have ${needed - 1n} lamports. 2039280 lamports of it comes back with the trade.`
    );
  });

  test("a trade that creates no account needs what it pays and the fee, and never less than a wallet needs to pay a fee at all", () => {
    // Both of the member's accounts are there: the trade costs its fee,
    // and the wrapped-SOL account it closes pays its rent into the wallet.
    const costs = { needed: 5_000n, returned: 0n };
    expect(
      tradeRefusal(buy({ costs, walletLamports: SOL + 5_000n }))
    ).toBeNull();
    const short = tradeRefusal(buy({ costs, walletLamports: SOL + 4_999n }));
    // The wallet holds the buy's own amount: only the fee is short.
    expect(short?.message).toBe(
      `Not enough SOL. This buy needs ${SOL + 5_000n} lamports in your wallet, and you have ${SOL + 4_999n} lamports. The network fee comes on top of the amount.`
    );
    // Where it doesn't hold even the amount, the note would say nothing new.
    expect(
      tradeRefusal(buy({ costs, walletLamports: SOL - 1n }))?.message
    ).toBe(
      `Not enough SOL. This buy needs ${SOL + 5_000n} lamports in your wallet, and you have ${SOL - 1n} lamports.`
    );
    // Nor where the buy also creates its token account (a wrapped-SOL
    // account of another app's is there, so none of it comes back): the fee
    // isn't all that comes on top.
    const withRent = { needed: 5_000n + 2_039_280n, returned: 0n };
    expect(
      tradeRefusal(buy({ costs: withRent, walletLamports: SOL + 5_000n }))
        ?.message
    ).toBe(
      `Not enough SOL. This buy needs ${SOL + 2_044_280n} lamports in your wallet, and you have ${SOL + 5_000n} lamports.`
    );
    // A small buy from a small wallet: the chain takes a fee only from a
    // wallet that keeps its own minimum.
    const small = { costs, amountIn: 1_000n, quote: quote("buy", 1_000n) };
    expect(
      tradeRefusal(buy({ ...small, walletLamports: 895_880n }))
    ).toBeNull();
    expect(
      tradeRefusal(buy({ ...small, walletLamports: 895_879n }))?.message
    ).toBe(
      "Not enough SOL. This buy needs 895880 lamports in your wallet, and you have 895879 lamports. 890880 lamports of it has to stay in the wallet."
    );
    // A sale, the same.
    expect(tradeRefusal(sell({ costs, walletLamports: 895_880n }))).toBeNull();
    expect(code(sell({ costs, walletLamports: 895_879n }))).toBe(
      "not_enough_sol"
    );
    // Where the trade creates the wrapped-SOL account, its rent is more
    // than that minimum: what the trade needs is all there is to it.
    expect(tradeRefusal(buy({ walletLamports: SOL + 4_083_560n }))).toBeNull();
  });

  test("a large trade's tip counts as network fee: in what is needed, and in the words, which never name it", () => {
    // The fee and a tip of 90,000 lamports; both accounts are there.
    const costs = { needed: 95_000n, returned: 0n };
    const tipped = (walletLamports: bigint) =>
      tradeRefusal(buy({ costs, tipLamports: 90_000n, walletLamports }));
    expect(tipped(SOL + 95_000n)).toBeNull();
    const short = tipped(SOL + 94_999n);
    expect(short?.message).toBe(
      `Not enough SOL. This buy needs ${SOL + 95_000n} lamports in your wallet, and you have ${SOL + 94_999n} lamports. The network fee comes on top of the amount.`
    );
    expect(short?.message).not.toMatch(/tip|Jito|private/i);
    // With the token account's rent besides, the fee isn't all that comes on
    // top, tip or none.
    expect(
      tradeRefusal(
        buy({
          costs: { needed: 95_000n + 2_039_280n, returned: 0n },
          tipLamports: 90_000n,
          walletLamports: SOL + 95_000n,
        })
      )?.message
    ).toBe(
      `Not enough SOL. This buy needs ${SOL + 2_134_280n} lamports in your wallet, and you have ${SOL + 95_000n} lamports.`
    );
    // A sale whose tip is less than the wallet's own minimum needs that
    // minimum and the fee, as any sale does.
    expect(
      tradeRefusal(
        sell({ costs, tipLamports: 90_000n, walletLamports: 895_880n })
      )
    ).toBeNull();
    expect(
      code(sell({ costs, tipLamports: 90_000n, walletLamports: 895_879n }))
    ).toBe("not_enough_sol");
  });

  test("figures that would read the same are told apart: what is needed rounded up, what is held down (step 10)", () => {
    // At $500 a SOL a buy of the whole wallet needs 5,000 lamports more,
    // a quarter of a cent: to the nearest cent both would read $500.00.
    const refusal = tradeRefusal(
      buy({
        costs: { needed: 5_000n, returned: 0n },
        walletLamports: SOL,
        words: tradeWords(500),
      })
    );
    expect(refusal?.message).toBe(
      "Not enough SOL. This buy needs $500.01 in your wallet, and you have $500.00. The network fee comes on top of the amount."
    );
    // Without a rate: SOL to the lamport, either way.
    expect(
      tradeRefusal(
        buy({
          costs: { needed: 5_000n, returned: 0n },
          walletLamports: SOL,
          words: tradeWords(null),
        })
      )?.message
    ).toBe(
      "Not enough SOL. This buy needs 1.000005 SOL in your wallet, and you have 1 SOL. The network fee comes on top of the amount."
    );
  });

  test("a most amount is said rounded down, and never as nothing (step 10)", () => {
    // 7.226266 SOL at $100 is $722.6266: $722.62, not $722.63.
    expect(tradeWords(100).atMost(7_226_266_000n)).toBe("$722.62");
    // Something worth less than a cent is never written as nothing: at
    // $0.01 a SOL, a cent is a whole SOL.
    expect(tradeWords(0.01).atMost(2n)).toBe("less than $0.01");
  });

  test("a sale is typed in tokens: no refusal names what it should bring (decided 2026-12-02)", () => {
    // Until then a sale was typed as money, and one typed for more than the
    // member's tokens bring was refused with the most they bring. Typed in
    // tokens, too many are more than the member holds, and tokens that sell
    // for nothing are too small an amount.
    const messages = [
      sell({ amountIn: 5_001n * TOKEN, holding: 5_000n * TOKEN }),
      sell({ amountIn: 1n, quote: null }),
      sell({ amountIn: null, quote: null }),
    ].map((attempt) => tradeRefusal(attempt)!);
    expect(messages.map((refusal) => refusal.code)).toEqual([
      "more_than_held",
      "too_small",
      "no_amount",
    ]);
    for (const { message } of messages)
      expect(message).not.toMatch(/sell for|at the most right now|Max sells/);
  });

  test("a sale needs only what the trade costs", () => {
    expect(tradeRefusal(sell({ walletLamports: 2_044_280n }))).toBeNull();
    // A lamport short: the sentence is that, whole, and names no sum.
    expect(tradeRefusal(sell({ walletLamports: 2_044_279n }))).toEqual({
      code: "not_enough_sol",
      message: "Not enough SOL for the network fee.",
    });
  });

  test("a sale the wallet can't pay for says why; a buy's button is only off (decided 2026-12-02, 2026-11-14)", () => {
    // A holder whose wallet keeps little more than its minimum, as after a
    // Max buy: the sale lends an account's rent, which it gets back.
    // The sentence is the user's, whole (2026-12-02: "thats all it should
    // say"), in dollars as in SOL, and whatever the wallet lacks.
    for (const words of [tradeWords(100), tradeWords(null)])
      for (const walletLamports of [0n, 1_000_000n, 2_044_279n])
        expect(tradeRefusal(sell({ walletLamports, words }))).toEqual({
          code: "not_enough_sol",
          message: "Not enough SOL for the network fee.",
        });
    expect(saysRefusal("not_enough_sol", "sell")).toBe(true);
    // The same shortfall on a buy: Max says what is possible.
    expect(saysRefusal("not_enough_sol", "buy")).toBe(false);
    // No amount yet is never written: a press asks for one.
    for (const side of ["buy", "sell"] as const)
      expect(saysRefusal("no_amount", side)).toBe(false);
    // Every other reason is, on either side.
    const others: TradeRefusalCode[] = [
      "own_token",
      "wallet_not_plain",
      "account_handed_away",
      "account_delegated",
      "not_traded_here",
      "nobody_can_sell",
      "nobody_can_buy",
      "not_an_amount",
      "more_than_held",
      "more_than_the_pool_pays",
      "more_than_the_pool_fills",
      "too_small",
    ];
    for (const code of others)
      for (const side of ["buy", "sell"] as const)
        expect(saysRefusal(code, side)).toBe(true);
  });

  test("a sale with nothing held isn't written: the Sell box is as tall as the Buy box (the user, 2026-12-03)", () => {
    // "this shouldnt be written in the sell box, because it makes it bigger
    // than the buy box when switching": the button is only off, as the
    // shares and Max beside it are. The reason is still the one given.
    expect(code(sell({ holding: 0n }))).toBe("nothing_held");
    for (const side of ["buy", "sell"] as const)
      expect(saysRefusal("nothing_held", side)).toBe(false);
  });

  test("the first reason is the one given", () => {
    // Own token before everything; nothing held before the amount; the
    // amount before the wallet.
    expect(
      code(sell({ ownToken: true, holding: 0n, walletLamports: 0n }))
    ).toBe("own_token");
    expect(code(sell({ holding: 0n, walletLamports: 0n }))).toBe(
      "nothing_held"
    );
    expect(code(buy({ amountIn: null, quote: null, walletLamports: 0n }))).toBe(
      "no_amount"
    );
    expect(code(buy({ quote: null, walletLamports: 0n }))).toBe(
      "not_enough_sol"
    );
  });
});

describe("a wallet or an account a copied session left behind (the second review's H-23, H-04)", () => {
  /** Someone else's address: a delegate, or a close authority. */
  const SOMEONE = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;

  test("a wallet that isn't plain trades neither way, whatever else stands, and the owner is told first", () => {
    for (const attempt of [buy(), sell()]) {
      expect(tradeRefusal({ ...attempt, walletPlain: false })).toEqual({
        code: "wallet_not_plain",
        message: WALLET_NOT_PLAIN_TRADE_TEXT,
      });
      // Before an amount, the wallet's SOL and what is held.
      expect(
        code({
          ...attempt,
          walletPlain: false,
          amountIn: null,
          walletLamports: 0n,
          holding: 0n,
        })
      ).toBe("wallet_not_plain");
      expect(code({ ...attempt, walletPlain: false, ownToken: true })).toBe(
        "own_token"
      );
    }
    expect(WALLET_NOT_PLAIN_TRADE_TEXT).toBe(
      "Your wallet can't receive SOL from Bench any more: it was changed into another kind of account. Bench doesn't trade from it, and has no way yet to trade from another wallet."
    );
  });

  test("a buy isn't paid into an account with a delegate, or one another wallet holds; a sale from one goes", () => {
    const delegated = { ...CLEAR_STANDING, delegate: SOMEONE };
    const away = { ...CLEAR_STANDING, handedAway: true };
    expect(tradeRefusal(buy({ tokenAccount: delegated }))).toEqual({
      code: "account_delegated",
      message: ACCOUNT_DELEGATED_TEXT,
    });
    expect(tradeRefusal(buy({ tokenAccount: away }))).toEqual({
      code: "account_handed_away",
      message: ACCOUNT_HANDED_AWAY_TEXT,
    });
    // Said whatever is typed, and before the wallet is looked at.
    expect(
      code(buy({ tokenAccount: delegated, amountIn: null, walletLamports: 0n }))
    ).toBe("account_delegated");
    // A sale moves the tokens out: nothing stands against it.
    expect(tradeRefusal(sell({ tokenAccount: delegated }))).toBeNull();
    // A wallet that isn't plain is said first.
    expect(code(buy({ tokenAccount: delegated, walletPlain: false }))).toBe(
      "wallet_not_plain"
    );
  });

  test("a close authority refuses nothing: it can close the account only once it is empty", () => {
    const closable = { ...CLEAR_STANDING, closeAuthority: SOMEONE };
    expect(tradeRefusal(buy({ tokenAccount: closable }))).toBeNull();
    expect(tradeRefusal(sell({ tokenAccount: closable }))).toBeNull();
  });
});
