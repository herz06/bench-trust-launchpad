/**
 * A trade's instructions, built by the code of the token's AMM
 * (trade-instructions.ts). Every token is on DAMM v2, so they have to be
 * DAMM v2's own to the byte (app/lib/trade/instructions.ts), which
 * instructions.test.ts writes out by hand. No network:
 *   bun test --conditions=react-server app/lib/amm/trade-instructions.test.ts
 */
import { describe, expect, test } from "bun:test";
import { address, createNoopSigner } from "@solana/kit";
import { JITO_TIP_ACCOUNTS } from "../jito/tip";
import { getTradeInstructions, type TradeInput } from "../trade/instructions";
import { RECORDED_POOLS } from "../trade/test-pools";
import { getTradeInstructionsFor } from "./trade-instructions";
import { venueOf } from "./venue";

/** TT 10 on devnet and its pool; a wallet standing in for a member's; devnet's referral account. */
const MINT = address("9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy");
const POOL = address("HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC");
const REFERRAL = address("4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin");
const trader = createNoopSigner(
  address("GBA9Vags2ze3QMNBL5FoomXwKmAqXmQfXuhmBr51uAC7")
);

const venue = venueOf({ mint: MINT, pool: POOL, amm: 0 });
/** A pool as a trade's state has it, and one whose price stands elsewhere: two of the program's own test's. */
const [HERE] = RECORDED_POOLS;
const ELSEWHERE = RECORDED_POOLS.find(
  (pool) => pool.sqrtPrice !== HERE.sqrtPrice
)!;

const order = (
  input: Partial<TradeInput> & Pick<TradeInput, "side">
): TradeInput => ({
  trader,
  amountIn: 1_500_000_000n,
  minimumOut: 403_333_661n,
  referralAccount: null,
  ...input,
});

describe("the instructions of a trade, on the token's AMM", () => {
  test("a token on DAMM v2: DAMM v2's own instructions, for a buy and for a sale, with and without what a trade can carry", async () => {
    const orders: TradeInput[] = [
      order({ side: "buy" }),
      order({ side: "buy", referralAccount: REFERRAL }),
      order({ side: "sell" }),
      order({ side: "sell", referralAccount: REFERRAL, sellsAll: true }),
      order({
        side: "buy",
        protection: { tipLamports: 25_000n, tipAccount: JITO_TIP_ACCOUNTS[0] },
      }),
    ];
    for (const input of orders) {
      const built = await getTradeInstructionsFor(venue, HERE, input);
      expect(built.length).toBeGreaterThan(2);
      expect(built).toEqual(
        await getTradeInstructions({ mint: MINT, pool: POOL }, input)
      );
    }
  });

  test("DAMM v2's swap names the same accounts wherever the pool's price stands", async () => {
    expect(ELSEWHERE.sqrtPrice).not.toBe(HERE.sqrtPrice);
    const input = order({ side: "sell" });
    expect(await getTradeInstructionsFor(venue, ELSEWHERE, input)).toEqual(
      await getTradeInstructionsFor(venue, HERE, input)
    );
  });

  test("what DAMM v2's builder refuses to build is refused here the same way", async () => {
    await expect(
      getTradeInstructionsFor(venue, HERE, order({ side: "buy", amountIn: 0n }))
    ).rejects.toThrow(new RangeError("Not an amount to trade"));
    await expect(
      getTradeInstructionsFor(
        venue,
        HERE,
        order({ side: "sell", minimumOut: 0n })
      )
    ).rejects.toThrow(new RangeError("A trade names the least it may bring"));
  });
});
