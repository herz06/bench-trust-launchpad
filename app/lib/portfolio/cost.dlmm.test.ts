/**
 * What the tokens a wallet holds cost it (cost.ts) for a token whose pool
 * is on DLMM Pro: the same replay, its buys and sales read by DLMM Pro's
 * trades reader (app/lib/chain/dlmm-swaps.ts, through pool-swaps.ts). On
 * the portfolio's made-up chain (test-history.ts), with DLMM Pro's swaps
 * landed in it as the node lists them (app/lib/chain/test-dlmm-swaps.ts):
 * the instruction, its two transfers and its event, laid out by DLMM Pro's
 * interface file. No network:
 *   bun test --conditions=react-server app/lib/portfolio/cost.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  benchDlmmRan,
  DLMM_SIDE,
  dlmmSwapRan,
  type MadeDlmmSwap,
} from "../chain/test-dlmm-swaps";
import { effectOf, replayCost, type CostSubject } from "./cost";
import {
  ACCOUNT,
  createAccountRan,
  MINT,
  OTHER_POOL,
  own,
  PAYOUT_VAULT,
  POOL,
  SECOND_ACCOUNT,
  STRANGER,
  STRANGERS_ACCOUNT,
  TestChain,
  TOKEN_STATE,
  TOKEN_VAULT,
  WALLET,
  type Made,
  type PaidTicket,
} from "./test-history";

/** The wallet's token: its pool is POOL, on DLMM Pro. */
const SUBJECT: CostSubject = {
  wallet: WALLET,
  mint: MINT,
  pool: POOL,
  programId: BENCH_PROGRAM_ADDRESS,
  payoutVault: PAYOUT_VAULT,
  accounts: [ACCOUNT],
};

/** A made-up chain whose pool on DLMM Pro holds tokens to sell, from before any history read. */
function dlmmChain(): TestChain {
  const chain = new TestChain();
  chain.tokens.set(DLMM_SIDE.reserveX, {
    mint: MINT,
    owner: DLMM_SIDE.poolAuthority,
    amount: 10n ** 18n,
  });
  chain.tokens.set(TOKEN_VAULT, {
    mint: MINT,
    owner: TOKEN_STATE,
    amount: 10n ** 15n,
  });
  return chain;
}

type Swap = Omit<MadeDlmmSwap, "side" | "pool" | "mint"> & {
  pool?: Address;
};

/** A swap of DLMM Pro's as the transaction's own instruction, with what it called. */
function swapTop(swap: MadeDlmmSwap) {
  const [ran, ...called] = dlmmSwapRan(swap);
  return { ran, called };
}

/** A buy on DLMM Pro: the trader's account is created first where it isn't there, then the swap brings the tokens into it. */
function buy(chain: TestChain, swap: Swap, made: Partial<Made> = {}) {
  const owner = chain.tokens.get(swap.account)?.owner ?? swap.trader;
  const create = !chain.tokens.has(swap.account);
  return chain.land({
    payer: swap.trader,
    instructions: [
      ...(create ? own(createAccountRan(owner, swap.account)) : []),
      swapTop({ ...swap, side: "buy", pool: swap.pool ?? POOL, mint: MINT }),
    ],
    moves: [
      ...(create
        ? [{ kind: "create" as const, account: swap.account, owner }]
        : []),
      {
        kind: "move",
        from: DLMM_SIDE.reserveX,
        to: swap.account,
        amount: swap.tokens,
      },
    ],
    ...made,
  });
}

/** A sale on DLMM Pro, out of the trader's account. */
function sell(chain: TestChain, swap: Swap, made: Partial<Made> = {}) {
  return chain.land({
    payer: swap.trader,
    instructions: [
      swapTop({ ...swap, side: "sell", pool: swap.pool ?? POOL, mint: MINT }),
    ],
    moves: [
      {
        kind: "move",
        from: swap.account,
        to: DLMM_SIDE.reserveX,
        amount: swap.tokens,
      },
    ],
    ...made,
  });
}

/** The wallet's cost of what its accounts hold now, from their whole history. */
function costNow(
  chain: TestChain,
  accounts: readonly Address[] = [ACCOUNT],
  subject: Partial<CostSubject> = {}
) {
  const amount = accounts.reduce(
    (sum, account) => sum + chain.balance(account),
    0n
  );
  return replayCost(
    chain.history(...accounts),
    { ...SUBJECT, accounts, ...subject },
    amount
  );
}

/** What one landed transaction did, for `subject`. */
const effect = (
  chain: TestChain,
  signature: Signature,
  subject: CostSubject = SUBJECT
) =>
  effectOf(
    chain
      .history(...subject.accounts)
      .find((transaction) => transaction.signature === signature)!,
    subject
  );

const mine = (lamports: bigint, tokens: bigint): Swap => ({
  trader: WALLET,
  account: ACCOUNT,
  lamports,
  tokens,
});

describe("a member's cost on DLMM Pro", () => {
  test("a buy: the tokens cost what was paid, the fee included", () => {
    const chain = dlmmChain();
    const signature = buy(chain, mine(1_000_000_000n, 4_000_000_000_000n));
    expect(effect(chain, signature)!.steps).toEqual([
      { kind: "buy", tokens: 4_000_000_000_000n, lamports: 1_000_000_000n },
    ]);
    expect(costNow(chain)).toEqual({
      invested: 1_000_000_000n,
      received: false,
    });
  });

  test("a part sold: what stays costs its share, rounded down, whatever the sale brought; everything sold leaves nothing", () => {
    const chain = dlmmChain();
    buy(chain, mine(1_000n, 3_000n));
    const signature = sell(chain, mine(999_999n, 1_000n));
    expect(effect(chain, signature)!.steps).toEqual([
      { kind: "sale", tokens: 1_000n },
    ]);
    // 1,000 × 2,000 / 3,000 = 666.67
    expect(costNow(chain)).toEqual({ invested: 666n, received: false });
    sell(chain, mine(5n, 2_000n));
    expect(costNow(chain)).toEqual({ invested: 0n, received: false });
  });

  test("exact after a trusted sale's payout, a buy, a part sold and tokens sent in from elsewhere", () => {
    const chain = dlmmChain();
    const ticket: PaidTicket = {
      wallet: WALLET,
      account: ACCOUNT,
      deposit: 2_000_000_000n,
      tokens: 9_000n,
    };
    chain.payout([ticket]);
    buy(chain, mine(1_000_000_000n, 1_000n));
    // 10,000 tokens for 3 SOL; 4,000 sold: 3 SOL × 6,000 / 10,000.
    sell(chain, mine(1n, 4_000n));
    expect(costNow(chain)).toEqual({
      invested: 1_800_000_000n,
      received: false,
    });
    // Someone else's tokens, bought on the pool, sent to the wallet:
    // they cost nothing, and the position says so.
    buy(chain, {
      trader: STRANGER,
      account: STRANGERS_ACCOUNT,
      lamports: 50n,
      tokens: 500n,
    });
    chain.transfer(STRANGERS_ACCOUNT, ACCOUNT, 500n);
    expect(costNow(chain)).toEqual({
      invested: 1_800_000_000n,
      received: true,
    });
  });

  test("another's swap into the wallet's account, and a swap of another pool, bring tokens that cost nothing", () => {
    const chain = dlmmChain();
    buy(chain, mine(100n, 10n));
    buy(chain, {
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 7n,
      tokens: 3n,
    });
    expect(costNow(chain)).toEqual({ invested: 100n, received: true });
    const other = dlmmChain();
    buy(other, { ...mine(100n, 10n), pool: OTHER_POOL });
    expect(costNow(other)).toEqual({ invested: 0n, received: true });
  });

  test("a pull's own sale is no sale of the token state's: Bench's program signed it, and the tokens just left", () => {
    const vault = { ...SUBJECT, wallet: TOKEN_STATE, accounts: [TOKEN_VAULT] };
    const sale: MadeDlmmSwap = {
      side: "sell",
      trader: TOKEN_STATE,
      account: TOKEN_VAULT,
      lamports: 1_000n,
      tokens: 104_981_639n,
      pool: POOL,
      mint: MINT,
    };
    const moves: Made["moves"] = [
      {
        kind: "move",
        from: TOKEN_VAULT,
        to: DLMM_SIDE.reserveX,
        amount: sale.tokens,
      },
    ];
    const chain = dlmmChain();
    const pulled = chain.land({
      payer: STRANGER,
      instructions: [
        {
          ran: benchDlmmRan("dlmm_withdraw_all", TOKEN_STATE),
          called: dlmmSwapRan(sale),
        },
      ],
      moves,
    });
    expect(effect(chain, pulled, vault)!.steps).toEqual([
      { kind: "out", tokens: 104_981_639n },
    ]);
    // The same swap signed by the token state without Bench's pull before
    // it would be its own sale: the reader tells the two apart.
    const alone = chain.land({
      payer: STRANGER,
      instructions: [swapTop(sale)],
      moves,
    });
    expect(effect(chain, alone, vault)!.steps).toEqual([
      { kind: "sale", tokens: 104_981_639n },
    ]);
  });

  test("the launch's buy for the trusted sale is Bench's: its tokens reach the payout vault, and the payout is what a depositor's cost comes from", () => {
    const LAUNCH_PAYER = STRANGER;
    const chain = dlmmChain();
    chain.tokens.set(SECOND_ACCOUNT, {
      mint: MINT,
      owner: LAUNCH_PAYER,
      amount: 0n,
    });
    const launch = chain.land({
      payer: LAUNCH_PAYER,
      instructions: [
        {
          ran: benchDlmmRan("dlmm_launch", LAUNCH_PAYER),
          called: dlmmSwapRan({
            side: "buy",
            trader: LAUNCH_PAYER,
            account: SECOND_ACCOUNT,
            lamports: 50_000_000_000n,
            tokens: 6_928_836_333_960n,
            pool: POOL,
            mint: MINT,
          }),
        },
      ],
      moves: [
        {
          kind: "move",
          from: DLMM_SIDE.reserveX,
          to: SECOND_ACCOUNT,
          amount: 6_928_836_333_960n,
        },
      ],
    });
    const payer = {
      ...SUBJECT,
      wallet: LAUNCH_PAYER,
      accounts: [SECOND_ACCOUNT],
    };
    expect(effect(chain, launch, payer)!.steps).toEqual([
      { kind: "in", tokens: 6_928_836_333_960n },
    ]);
  });
});
