import "server-only";
import type { Address } from "@solana/kit";
import { isTrialTokenNumber } from "../trial-tokens";
import { serverEnv } from "./env";

/**
 * Bench's own trial tokens (../trial-tokens.ts), left out of what everyone
 * sees (docs/docs-index.md, step 19). While the trial runs they show like
 * any token; after it they are hidden: the list of tokens, the search, a
 * token's page and its lists, a sale's page, the leaderboard, the public
 * profiles and the TT numbers beside wallets all answer as if those tokens
 * didn't exist.
 *
 * One filter stands where the server reads what those answers are made of
 * (market-runtime.ts wires it), not in every route:
 * - **the chain's list of sales:** the tokens, live or in their sale. All
 *   that a page shows of a token starts from this list, so a token that
 *   isn't on it has no page, no figures, no holders and no trades;
 * - **the deposits** the leaderboard adds up, which name a mint and are
 *   read apart from that list;
 * - **the TT number beside a wallet** in a trade list, a sale's
 *   participants, a holders list and the leaderboard: a test account's
 *   wallet stays a bare wallet there;
 * - **the public profiles:** a test account that published its profile.
 *
 * What it doesn't touch, on purpose:
 * - the jobs (settle, the token and holder indexes): they read the chain's
 *   list themselves and serve a hidden token like any other, so its payouts
 *   and its fees go on;
 * - the owner's own My Token, which reads the owner's token state by their
 *   wallet: close, claim and pull stay. What that page takes from the public
 *   routes (holders, a running sale's participants, the market's figures in
 *   dollars) goes with the hiding;
 * - the chain itself: a hidden token trades on its pool like before.
 *
 * `hidden` is the server's setting (env.ts: TRIAL_TOKENS_SHOWN; hidden
 * unless it is `1`), read when the server's one filter is made
 * (`serverTrialFilter`).
 */
export type TrialFilter = {
  /** Whether trial tokens are left out. */
  readonly hidden: boolean;
  /**
   * The chain's list of sales without the trial tokens'. Their mints are
   * kept for `deposits`: for good, since a mint never changes and a list
   * read later may lack a token only because that read was cut short.
   */
  sales<Sale extends { number: number; mint: Address }>(
    list: readonly Sale[]
  ): readonly Sale[];
  /**
   * Deposits without those into a trial token's sale, by the mints every
   * `sales` so far has seen. So a list has to be read before the deposits
   * are filtered (market-runtime.ts waits for one).
   */
  deposits<Deposit extends { mint: Address }>(
    list: readonly Deposit[]
  ): readonly Deposit[];
  /** Wallets' token numbers without the trial tokens': such a wallet has none. */
  numbers<Wallet>(numbers: ReadonlyMap<Wallet, number>): Map<Wallet, number>;
  /** People without the owners of trial tokens. */
  people<Person extends { tokenNumber: number }>(
    list: readonly Person[]
  ): readonly Person[];
};

export function createTrialFilter(hidden: boolean): TrialFilter {
  /** The mints of the trial tokens every list so far has named. */
  const mints = new Set<Address>();
  if (!hidden)
    return {
      hidden,
      sales: (list) => list,
      deposits: (list) => list,
      numbers: (numbers) => new Map(numbers),
      people: (list) => list,
    };
  return {
    hidden,
    sales(list) {
      return list.filter((sale) => {
        if (!isTrialTokenNumber(sale.number)) return true;
        mints.add(sale.mint);
        return false;
      });
    },
    deposits(list) {
      return list.filter((deposit) => !mints.has(deposit.mint));
    },
    numbers<Wallet>(numbers: ReadonlyMap<Wallet, number>) {
      const kept = new Map<Wallet, number>();
      for (const [wallet, number] of numbers)
        if (!isTrialTokenNumber(number)) kept.set(wallet, number);
      return kept;
    },
    people(list) {
      return list.filter((person) => !isTrialTokenNumber(person.tokenNumber));
    },
  };
}

/** This server's filter: made on first use. */
let serverFilter: TrialFilter | undefined;

/**
 * This server's one filter, from the setting as it is at its first use:
 * the trial tokens are hidden unless TRIAL_TOKENS_SHOWN is `1`, so a setting
 * that gets lost never shows them. One for the whole server, since it keeps
 * the trial tokens' mints from the list of sales for the deposits; a change
 * of the setting takes a restart.
 */
export function serverTrialFilter(): TrialFilter {
  serverFilter ??= createTrialFilter(!serverEnv.TRIAL_TOKENS_SHOWN);
  return serverFilter;
}
