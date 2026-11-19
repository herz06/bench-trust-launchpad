/**
 * Property tests of the line above which a trade goes privately
 * (protection.ts: sandwichSize), played out: a bot's best wrap of a member's
 * buy, with the exact quote (quote.ts) on the program's own pools and those
 * pools moved to every size and price (test-pools.ts). The bot buys first;
 * the member's buy then fills on the pool the bot moved, if it still brings
 * the minimum of the quote the member saw (at the default slippage); then
 * the bot sells everything it bought.
 * - Up to half of `sandwichSize` no buy before it pays the bot: a trade that
 *   goes the normal way loses nothing to a wrap.
 * - From twice `sandwichSize` some buy within the member's slippage does:
 *   such a trade needs to go privately.
 *
 * Where a bot first wins lies between the two, at about the size itself:
 * 1.03 times it at the 1.5% fee, and down to 0.94 times it right below one
 * of the fee schedule's steps, where the bot's sale pays the next step's
 * lower fee (found on these pools at slippages of 2.5%, 10% and 25% alike).
 * Not played: a bot that names its own referral account in its swaps gets
 * 4% of its fees back (a fifth of DAMM v2's protocol share, which is a fifth
 * of the fee), which lowers where it first wins by about as much: still far
 * above half.
 *
 * The second property needs a trade that can be wrapped at all: a size of
 * at least 100 lamports and a buy of at least 100 base units, below which
 * whole lamports and whole base units eat all a wrap would gain. A real
 * Bench pool is far from both: its size is a large share of a SOL, and a
 * trade that large buys millions of base units.
 * No network:
 *   bun test --conditions=react-server app/lib/trade/protection.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { DammPool } from "../damm-pool";
import { propertyOptions, propertyTimeout } from "../property-testing";
import { sandwichSize } from "./protection";
import { minimumOut, quoteBuy, quoteSell, type TradeQuote } from "./quote";
import { ENABLED_POOLS, movedPoolArb } from "./test-pools";

const U64_MAX = (1n << 64n) - 1n;

/** Each run plays a few hundred trades: a test gets this long. */
const SLOW = propertyTimeout(60_000);

/** The pool once a trade quoted on it has filled. */
const after = (pool: DammPool, quote: TradeQuote): DammPool => ({
  ...pool,
  sqrtPrice: quote.nextSqrtPrice,
});

/**
 * What a bot makes, in lamports, by buying for `botLamports` just before a
 * member's buy for `lamports` and selling all it bought just after. Null
 * where there is no wrap: the member's buy would no longer bring the
 * minimum of the quote they saw, so it fails (and the bot is left with a
 * round trip, which never pays: quote.property.test.ts), or a trade quotes
 * nothing.
 */
function wrap(
  pool: DammPool,
  lamports: bigint,
  botLamports: bigint
): bigint | null {
  const seen = quoteBuy(pool, lamports);
  if (!seen) return null;
  const front = quoteBuy(pool, botLamports);
  if (!front) return null;
  const moved = after(pool, front);
  const member = quoteBuy(moved, lamports);
  if (!member || member.amountOut < minimumOut(seen.amountOut)) return null;
  const back = quoteSell(after(moved, member), front.amountOut);
  return back ? back.amountOut - botLamports : null;
}

/**
 * The buys a bot would try before a member's buy: up to the most that still
 * leaves the member their minimum (found by doubling, then halving), in
 * 32 even parts, and every power of two up to twice it.
 */
function botBuys(pool: DammPool, lamports: bigint): bigint[] {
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
  pool: DammPool,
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

/** The recorded pools as they were, and moved: any a buy can be quoted on. */
const poolArb = fc
  .oneof(fc.constantFrom(...ENABLED_POOLS), movedPoolArb)
  .filter((pool) => pool.liquidity > 0n);

describe("wrapping a member's buy, played out (sandwichSize)", () => {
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
        .filter(({ pool, lamports }) => quoteBuy(pool, lamports) !== null);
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
            (quoteBuy(pool, lamports)?.amountOut ?? 0n) >= 100n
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
