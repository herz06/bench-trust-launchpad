import type { Address } from "@solana/kit";
import { priceSol } from "../market/numbers";
import { valueOf } from "../portfolio/positions";

/**
 * The leaderboard's ranking (docs/docs-index.md, step 9, part 9): every
 * wallet that holds a live Bench token or a deposit in a trusted sale, by
 * what that is worth, the most first. Pure: leaderboard-runtime.ts reads
 * what it is made from, all of it public chain data.
 *
 * - **What a wallet is worth** is counted as My Portfolio counts it (part 8,
 *   app/lib/portfolio/positions.ts): its tokens of each live token at the
 *   price everyone sees (`priceSol` of the pool's price, rounded down to the
 *   lamport by `valueOf`), and each of its open deposits at what was
 *   deposited. A wallet worth nothing isn't listed.
 * - **A row is a wallet, with its TT number where it owns a Bench token
 *   and Bench confirms that number for it** (`owners`, as
 *   leaderboard-runtime.ts finds them), and never a name: the browser puts
 *   a name to a TT number only where the viewer may see who it is
 *   (decided 2026-11-12; docs/connections-and-approvals.md, Hidden wallets).
 * - **Trusted with** is given for a wallet whose own token is live: the SOL
 *   behind it, as the market's figures have it.
 * - **The order:** the most first; two worth the same by their address, so
 *   every server gives the same order.
 * - **Complete** says every live token's holders were read whole. A token
 *   whose holders couldn't be read, or had more than are kept, leaves its
 *   holders' figures too low: the answer says so rather than guessing.
 */

/** A live token as the market's figures have it. */
export type RankedToken = {
  number: number;
  mint: Address;
  /** The pool's price: sqrt(lamports per base unit) in Q64.64. */
  sqrtPrice: bigint;
  /** The SOL behind the token, in lamports. */
  trustedWithLamports: bigint;
};

/** A token's holders: each wallet with what it holds, in base units. */
export type TokenHolders = {
  holders: readonly { wallet: Address; amount: bigint }[];
  /** It had more holders than were kept. */
  cut: boolean;
};

export type RankInput = {
  /** Every live token. */
  tokens: readonly RankedToken[];
  /** By mint: each live token's holders; a token missing here couldn't be read. */
  holders: ReadonlyMap<Address, TokenHolders>;
  /** Every deposit above 0 in a trusted sale. */
  deposits: readonly { depositor: Address; amount: bigint }[];
  /** By wallet: the number of the token it owns, where that is confirmed (leaderboard-runtime.ts). */
  owners: ReadonlyMap<Address, number>;
};

/** One wallet's place. */
export type RankedWallet = {
  /** 1 for the most. */
  rank: number;
  wallet: Address;
  /** The number of the token this wallet owns; null if it owns none. */
  tt: number | null;
  /** What the wallet is worth, in lamports. */
  lamports: bigint;
  /** The SOL behind the wallet's own token, where that token is live. */
  trustedWithLamports: bigint | null;
};

export type Ranking = {
  /** Every wallet worth more than nothing, the most first. */
  rows: readonly RankedWallet[];
  /** Every live token's holders were read whole. */
  complete: boolean;
};

/** The ranking of `input` (see above). */
export function rankWallets(input: RankInput): Ranking {
  const worth = new Map<Address, bigint>();
  const add = (wallet: Address, lamports: bigint) => {
    if (lamports > 0n) worth.set(wallet, (worth.get(wallet) ?? 0n) + lamports);
  };
  let complete = true;
  const trusted = new Map<number, bigint>();
  for (const token of input.tokens) {
    trusted.set(token.number, token.trustedWithLamports);
    const read = input.holders.get(token.mint);
    if (!read) {
      complete = false;
      continue;
    }
    if (read.cut) complete = false;
    const price = priceSol(token.sqrtPrice);
    for (const { wallet, amount } of read.holders) {
      const value = valueOf(amount, price);
      if (value !== null) add(wallet, value);
    }
  }
  for (const { depositor, amount } of input.deposits) add(depositor, amount);

  const rows = [...worth]
    .sort(([walletA, a], [walletB, b]) =>
      a !== b ? (a > b ? -1 : 1) : walletA < walletB ? -1 : 1
    )
    .map(([wallet, lamports], index): RankedWallet => {
      const tt = input.owners.get(wallet) ?? null;
      return {
        rank: index + 1,
        wallet,
        tt,
        lamports,
        trustedWithLamports: tt === null ? null : (trusted.get(tt) ?? null),
      };
    });
  return { rows, complete };
}
