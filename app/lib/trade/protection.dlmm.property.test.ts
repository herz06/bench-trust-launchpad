/**
 * Property tests of the line above which a trade goes privately
 * (protection.ts: sandwichSize) on a DLMM Pro pool, played out as
 * protection.property.test.ts plays it on DAMM v2: a bot's best wrap of a
 * member's buy, with DLMM Pro's exact quote (app/lib/dlmm/quote.ts) on the
 * pools of the SDK's vectors and those pools moved to every size and price
 * (app/lib/dlmm/test-pools.ts). The bot buys first; the member's buy then
 * fills on the pool the bot moved, if it still brings the minimum of the
 * quote the member saw in the trade box (at the default slippage); then
 * the bot sells everything it bought.
 * - Up to half of `sandwichSize` no buy before it pays the bot: a trade that
 *   goes the normal way loses nothing to a wrap.
 * - From twice `sandwichSize` some buy within the member's slippage does:
 *   such a trade needs to go privately.
 *
 * Inside its range a Bench pool on DLMM Pro is a constant-product curve, as
 * DAMM v2's single range is, and the depth is the range's virtual SOL
 * (app/lib/amm/trade.ts: depthOn), so the same line holds. The member's
 * quote is the trade box's (quoteBuyOn, which quotes no buy that ends at
 * the tick below the top); the bot's trades and the member's fill are
 * DLMM Pro's own, which take no notice of Bench's line.
 *
 * As there: the second property needs a trade that can be wrapped at all,
 * a size of at least 100 lamports and a buy of at least 100 base units.
 * No network:
 *   bun test --conditions=react-server app/lib/trade/protection.dlmm.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { quoteBuyOn } from "../amm/trade";
import type { DlmmBenchPool } from "../dlmm/pool";
import { quoteBuy, quoteSell } from "../dlmm/quote";
import { afterTrade, benchPoolArb, movedPoolArb } from "../dlmm/test-pools";
import { propertyOptions, propertyTimeout } from "../property-testing";
import { sandwichSize } from "./protection";
import { minimumOut } from "./quote";

const U64_MAX = (1n << 64n) - 1n;

/** Each run plays a few hundred trades: a test gets this long. */
const SLOW = propertyTimeout(60_000);

/**
 * What a bot makes, in lamports, by buying for `botLamports` just before a
 * member's buy for `lamports` and selling all it bought just after. Null
 * where there is no wrap: the member's buy would no longer bring the
 * minimum of the quote they saw, so it fails, or a trade quotes nothing.
 */
function wrap(
  pool: DlmmBenchPool,
  lamports: bigint,
  botLamports: bigint
): bigint | null {
  const seen = quoteBuyOn(pool, lamports);
  if (!seen) return null;
  const front = quoteBuy(pool, botLamports);
  if (!front) return null;
  const moved = afterTrade(pool, front);
  const member = quoteBuy(moved, lamports);
  if (!member || member.amountOut < minimumOut(seen.amountOut)) return null;
  const back = quoteSell(afterTrade(moved, member), front.amountOut);
  return back ? back.amountOut - botLamports : null;
}

/**
 * The buys a bot would try before a member's buy: up to the most that still
 * leaves the member their minimum (found by doubling, then halving), in
 * 32 even parts, and every power of two up to twice it.
 */
function botBuys(pool: DlmmBenchPool, lamports: bigint): bigint[] {
  const fits = (botLamports: bigint) =>
    wrap(pool, lamports, botLamports) !== null;
  let low = 1n;
  while (low <= U64_MAX && !fits(low)) low *= 2n;
  if (low > U64_MAX) return [];
  let high = low * 2n;
  while (high <= U64_MAX && fits(high)) {
    low = high;
    high *= 2n;
  }
  while (high - low > 1n) {
    const middle = (low + high) / 2n;
    if (fits(middle)) low = middle;
    else high = middle;
  }
  const buys = Array.from(
    { length: 32 },
    (_, i) => (low * BigInt(i + 1)) / 32n
  );
  for (let power = 1n; power <= 2n * low; power *= 2n) buys.push(power);
  return buys.filter((buy) => buy >= 1n);
}

/** The bot's best wrap of the member's buy among `buys`: null where none is one. */
function bestWrap(
  pool: DlmmBenchPool,
  lamports: bigint,
  buys: readonly bigint[]
): { botLamports: bigint; made: bigint } | null {
  let best: { botLamports: bigint; made: bigint } | null = null;
  for (const botLamports of buys) {
    const made = wrap(pool, lamports, botLamports);
    if (made !== null && (best === null || made > best.made))
      best = { botLamports, made };
  }
  return best;
}

/** The vectors' pools as they are, and moved: any a buy can be quoted on. */
const poolArb = fc.oneof(benchPoolArb, movedPoolArb);

describe("wrapping a member's buy on DLMM Pro, played out (sandwichSize)", () => {
  test(
    "up to half of the size no buy before it pays the bot: a trade that goes the normal way loses nothing to a wrap",
    () => {
      const smallArb = poolArb
        .map((pool) => ({ pool, size: sandwichSize(pool) }))
        .filter(({ size }) => size >= 2n)
        .chain(({ pool, size }) =>
          fc.record({
            pool: fc.constant(pool),
            lamports: fc.oneof(
              fc.bigInt({ min: 1n, max: size / 2n }),
              fc.constant(size / 2n)
            ),
          })
        )
        .filter(({ pool, lamports }) => quoteBuyOn(pool, lamports) !== null);
      fc.assert(
        fc.property(
          smallArb,
          // And a buy of any size besides those a bot would try.
          fc.oneof(
            fc.bigInt({ min: 1n, max: 1n << 40n }),
            fc.bigInt({ min: 1n, max: U64_MAX })
          ),
          ({ pool, lamports }, anyBuy) => {
            const best = bestWrap(pool, lamports, [
              ...botBuys(pool, lamports),
              anyBuy,
            ]);
            if (best) expect(best.made).toBeLessThanOrEqual(0n);
          }
        ),
        propertyOptions(200)
      );
    },
    SLOW
  );

  test(
    "from twice the size some buy within the member's slippage pays the bot: such a trade needs to go privately",
    () => {
      const largeArb = poolArb
        .map((pool) => ({ pool, size: sandwichSize(pool) }))
        // A trade that can be wrapped at all (see above), and that a token
        // account can pay for eight times over.
        .filter(({ size }) => size >= 100n && size <= U64_MAX / 8n)
        .chain(({ pool, size }) =>
          fc.record({
            pool: fc.constant(pool),
            lamports: fc.oneof(
              fc.constant(2n * size),
              fc.bigInt({ min: 2n * size, max: 8n * size })
            ),
          })
        )
        .filter(
          ({ pool, lamports }) =>
            (quoteBuyOn(pool, lamports)?.amountOut ?? 0n) >= 100n
        );
      fc.assert(
        fc.property(largeArb, ({ pool, lamports }) => {
          const best = bestWrap(pool, lamports, botBuys(pool, lamports));
          expect(best).not.toBeNull();
          expect(best!.made).toBeGreaterThan(0n);
        }),
        propertyOptions(200)
      );
    },
    SLOW
  );
});
