import "server-only";

/**
 * Validators in whose slots Bench never sends a pull
 * (docs/creator-withdrawal-model.md, Pull without warning 5 and 7).
 *
 * The validator that produces a pull's block sees it before anyone else, and
 * could put a sell of its own first. So after every pull, the same slot and
 * the slots before it are checked for sells that look like front-running; a
 * validator whose block front-ran a pull goes on this list, by hand, with
 * the evidence.
 *
 * - `identity` is the validator's identity address, as the leader schedule
 *   names it (not its vote account).
 * - Empty today: no pull has been front-run, and on 2026-11-10 no published,
 *   current list of sandwiching validators was found to start from.
 */
export type BlockedValidator = {
  identity: string;
  /** What it did: the pull it front-ran, or the published list that names it. */
  reason: string;
  /** The day it was listed, YYYY-MM-DD. */
  since: string;
};

export const VALIDATOR_BLOCKLIST: readonly BlockedValidator[] = [];

/**
 * Transactions someone has looked into and settled (index-tokens.ts):
 * - a pull whose check found something, settled without listing a
 *   validator: ordinary trading, a suspected leak that was investigated, or
 *   a pull whose history the node no longer serves (pull-watch.ts);
 * - a transaction stored without its amounts, or of which it couldn't be
 *   told what Bench's program did in it (program-actions.ts).
 *
 * Until a finding's validator is on the list above or its transaction is
 * here, `npm run index-tokens` ends not ok and `--report` shows it.
 *
 * By hand, like the list above: a transaction is public once it has landed,
 * so its signature says nothing new.
 */
export type ReviewedTransaction = {
  /** The transaction's signature. */
  signature: string;
  /** What was found. */
  reason: string;
  /** The day it was settled, YYYY-MM-DD. */
  since: string;
};

export const REVIEWED_TRANSACTIONS: readonly ReviewedTransaction[] = [
  {
    // Devnet, TT 12 (docs/docs-index.md, step 8): the watch's own test.
    signature:
      "5zAriynNkbLkxiL7ewqnGEYJacAaexhggy4d3tMboL3rsikmieeHAFkjdvo4YLL8Gnof5URoPdHCPs4TjRZMxZ8U",
    reason:
      "staged on devnet to check the watch: a generated member sold 0.1 SOL of the token 25 slots before the generated owner's pull",
    since: "2026-11-11",
  },
];
