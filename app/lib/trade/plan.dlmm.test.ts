/**
 * The trade box's plan on a DLMM Pro pool (plan.ts): the largest buy the
 * pool fills (app/lib/amm/trade.ts: maxBuyOn) reaches the refusals, and
 * Max never offers more. On the SDK's pools (app/lib/dlmm/test-pools.ts):
 * one a pull left with a single token in its range, whose largest buy a
 * wallet can hold; one bought to a tick below its top, where nobody can
 * buy; and one fresh after a buy, which takes more than any wallet holds.
 * No network:
 *   bun test --conditions=react-server app/lib/trade/plan.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import { maxBuyOn, quoteBuyOn, type TradePool } from "../amm/trade";
import { largestBuyLamports } from "../dlmm/quote";
import { poolNamed } from "../dlmm/test-pools";
import type { TradeState } from "./chain";
import type { TradeProtectionConfig } from "./config";
import { tradeCosts } from "./instructions";
import { checkTrade, maxBuyLamports, planTrade, type TradeForm } from "./plan";
import { RECORDED_POOLS } from "./test-pools";

const SOL = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;
const RENTS = { tokenAccount: 2_039_280n, wallet: 890_880n };
const EXACT = {
  atLeast: (lamports: bigint) => `${lamports} lamports`,
  atMost: (lamports: bigint) => `${lamports} lamports`,
};
const BAND: TradeProtectionConfig = {
  tipLowLamports: 10_000n,
  tipHighLamports: 90_000n,
};
const FEE = 5_000n;

/** One token left in the range: its largest buy, about 300,600 SOL, buys nearly all of it. */
const THIN = poolNamed("one-token");
/** Bought up to the tick below its top: no token left to sell. */
const NONE = poolNamed("one-token-below-the-top");
/** A launch's pool after a buy for 1 SOL: no wallet can buy its range. */
const FULL = poolNamed("after-1-sol");
const MOST = largestBuyLamports(THIN);

type Member = NonNullable<TradeState["member"]>;
/** A member with both accounts: a buy needs only the fee besides its amount. */
const ready = (walletLamports: bigint, more: Partial<Member> = {}): Member => ({
  walletLamports,
  holding: 0n,
  hasTokenAccount: true,
  hasWsolAccount: true,
  ownsToken: false,
  ...more,
});
const form = (more: Partial<TradeForm> = {}): TradeForm => ({
  side: "buy",
  text: "",
  unit: "sol",
  sellAll: false,
  ...more,
});
const check = (
  pool: TradePool,
  amountIn: bigint | null,
  walletLamports: bigint,
  side: "buy" | "sell" = "buy"
) =>
  checkTrade({
    side,
    amountIn,
    pool,
    member: ready(walletLamports, { holding: 10n ** 12n }),
    ownToken: false,
    rents: RENTS,
    words: EXACT,
  });

describe("the largest buy a DLMM Pro pool fills, in the plan", () => {
  test("the pools these tests trade on are what they are taken for", () => {
    expect(maxBuyOn(THIN)).toBe(MOST);
    expect(MOST).toBeGreaterThan(300_000n * SOL);
    expect(MOST).toBeLessThan(301_000n * SOL);
    expect(quoteBuyOn(THIN, MOST)?.amountOut).toBeGreaterThan(0n);
    expect(maxBuyOn(NONE)).toBe(0n);
    expect(maxBuyOn(FULL)).toBe(U64_MAX);
  });

  test("a buy above it is refused before anything is signed; at it, it is quoted and nothing stands against it", () => {
    const rich = 400_000n * SOL;
    expect(check(THIN, MOST + 1n, rich)).toEqual({
      quote: null,
      refusal: {
        code: "more_than_the_pool_fills",
        message:
          "The pool can't fill a trade of this size right now. Try a smaller amount.",
      },
    });
    const at = check(THIN, MOST, rich);
    expect(at.refusal).toBeNull();
    expect(at.quote).toEqual(quoteBuyOn(THIN, MOST));
    // A wallet that can't pay for it is told that first.
    expect(check(THIN, MOST + 1n, SOL).refusal?.code).toBe("not_enough_sol");
  });

  test("Max never offers more: the wallet's most where that is less, the pool's line where the wallet holds more", () => {
    // A wallet that holds more than the line: Max is the line.
    const rich = ready(400_000n * SOL);
    expect(maxBuyLamports(rich, RENTS, { pool: THIN, protection: null })).toBe(
      MOST
    );
    const all = planTrade({
      form: form({ buyAll: true }),
      pool: THIN,
      member: rich,
      ownToken: false,
      solUsd: null,
      rents: RENTS,
      words: EXACT,
    });
    expect(all.amountIn).toBe(MOST);
    expect(all.refusal).toBeNull();
    // One that holds less: all it can pay, as on DAMM v2.
    const small = ready(2n * SOL);
    expect(maxBuyLamports(small, RENTS, { pool: THIN, protection: null })).toBe(
      2n * SOL - FEE
    );
    // A first buy puts the accounts' rent aside, as on DAMM v2.
    const first = ready(2n * SOL, {
      hasTokenAccount: false,
      hasWsolAccount: false,
    });
    const { needed } = tradeCosts({
      side: "buy",
      hasTokenAccount: false,
      hasWsolAccount: false,
      tokenAccountRent: RENTS.tokenAccount,
    });
    expect(maxBuyLamports(first, RENTS, { pool: THIN, protection: null })).toBe(
      2n * SOL - needed
    );
    // No pool, no line: what it was before.
    expect(maxBuyLamports(rich, RENTS)).toBe(400_000n * SOL - FEE);
  });

  test("Max with a large buy's tip put aside is capped the same way, and can be paid", () => {
    const rich = ready(400_000n * SOL);
    const most = maxBuyLamports(rich, RENTS, { pool: THIN, protection: BAND });
    expect(most).toBe(MOST);
    const all = planTrade({
      form: form({ buyAll: true }),
      pool: THIN,
      member: rich,
      ownToken: false,
      solUsd: null,
      rents: RENTS,
      words: EXACT,
      protection: BAND,
    });
    expect(all.amountIn).toBe(MOST);
    expect(all.refusal).toBeNull();
    // A wallet just short of the line and its tip: below the line, and
    // what it can pay.
    const short = ready(MOST + FEE);
    const capped = maxBuyLamports(short, RENTS, {
      pool: THIN,
      protection: BAND,
    })!;
    expect(capped).toBeLessThan(MOST);
    expect(
      checkTrade({
        side: "buy",
        amountIn: capped,
        pool: THIN,
        member: short,
        ownToken: false,
        rents: RENTS,
        words: EXACT,
        protection: BAND,
      }).refusal
    ).toBeNull();
  });

  test("where nobody can buy: Max offers nothing, and the box says so before anything is typed", () => {
    const rich = ready(400_000n * SOL);
    expect(
      maxBuyLamports(rich, RENTS, { pool: NONE, protection: null })
    ).toBeNull();
    for (const typed of [form(), form({ text: "1" }), form({ buyAll: true })])
      expect(
        planTrade({
          form: typed,
          pool: NONE,
          member: rich,
          ownToken: false,
          solUsd: null,
          rents: RENTS,
          words: EXACT,
        }).refusal?.code
      ).toBe("nobody_can_buy");
    // A sale there is a sale like any other.
    expect(check(NONE, 1_000n, SOL, "sell").refusal?.code).not.toBe(
      "nobody_can_buy"
    );
    // A visitor is told nothing that needs a member, as of a sale.
    expect(
      planTrade({
        form: form(),
        pool: NONE,
        member: null,
        ownToken: false,
        solUsd: null,
        rents: RENTS,
        words: EXACT,
      }).refusal
    ).toBeNull();
  });

  test("a launch's pool: Max is the wallet's, as on DAMM v2, and DAMM v2's own pools have no line", () => {
    const rich = ready(400_000n * SOL);
    expect(maxBuyLamports(rich, RENTS, { pool: FULL, protection: null })).toBe(
      400_000n * SOL - FEE
    );
    for (const pool of RECORDED_POOLS) {
      expect(maxBuyLamports(rich, RENTS, { pool, protection: null })).toBe(
        400_000n * SOL - FEE
      );
      expect(check(pool, 10n ** 15n, 10n ** 16n).refusal?.code).not.toBe(
        "more_than_the_pool_fills"
      );
    }
  });

  test("a launch's pool: Max is the wallet's, and no wallet's buy reaches the pool's line", () => {
    // A launch's pool holds the unsold supply in its range up to the top of
    // the grid: no wallet can buy it up to the tick below the top, so the
    // wallet decides, as launched, after buys, and after a pull.
    const rich = ready(400_000n * SOL);
    for (const name of [
      "fresh",
      "after-1-sol",
      "after-1000-sol",
      "after-a-pull",
    ]) {
      const pool = poolNamed(name);
      expect(maxBuyOn(pool)).toBe(U64_MAX);
      expect(maxBuyLamports(rich, RENTS, { pool, protection: null })).toBe(
        400_000n * SOL - FEE
      );
      // A million SOL is quoted, and nothing stands against it.
      const large = check(pool, 10n ** 15n, 10n ** 16n);
      expect(large.refusal).toBeNull();
      expect(large.quote).toEqual(quoteBuyOn(pool, 10n ** 15n));
      expect(large.quote?.amountOut).toBeGreaterThan(0n);
    }
  });
});
