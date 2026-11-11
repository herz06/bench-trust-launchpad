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
 * - `since` is the day it was listed, by UTC. Listing a validator settles
 *   the pulls it front-ran up to and on that day (index-tokens.ts). A pull
 *   it front-runs after that day reached a validator Bench sends no pull
 *   to: that is a finding of its own, settled only by listing the pull as
 *   reviewed. A `since` that is no day of the calendar, or a day that
 *   hasn't begun by UTC, settles nothing.
 * - Empty today: no pull has been front-run, and on 2026-11-10 no published,
 *   current list of sandwiching validators was found to start from.
 */
export type BlockedValidator = {
  identity: string;
  /** What it did: the pull it front-ran, or the published list that names it. */
  reason: string;
  /** The day it was listed, YYYY-MM-DD, by UTC: not a day still to come. */
  since: string;
};

export const VALIDATOR_BLOCKLIST: readonly BlockedValidator[] = [];

/**
 * What a reviewed transaction can be settled for (index-tokens.ts):
 * - "front-run", "leak suspected": what a pull's check found, settled
 *   without listing a validator: ordinary trading, or a suspicion that was
 *   investigated;
 * - "unchecked": a pull whose history the node no longer serves, so it
 *   can't be checked anymore (pull-watch.ts);
 * - "not read whole": a transaction stored without its amounts, or of which
 *   it couldn't be told what Bench's program did in it (program-actions.ts).
 */
export type Settled =
  "front-run" | "leak suspected" | "unchecked" | "not read whole";

/**
 * Transactions someone has looked into and settled (index-tokens.ts).
 *
 * An entry settles the kinds it names and no other. A pull listed because
 * its amounts weren't read still shows a front-run its check finds later,
 * and one settled as a front-run still shows a leak that comes with it.
 *
 * Until a finding's validator is on the list above or its transaction is
 * here for that kind, `npm run index-tokens` ends not ok and `--report`
 * shows it, with the entry to add.
 *
 * By hand, like the list above: a transaction is public once it has landed,
 * so its signature says nothing new.
 */
export type ReviewedTransaction = {
  /** The transaction's signature. */
  signature: string;
  /** What of it is settled. */
  settles: readonly Settled[];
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
    settles: ["leak suspected"],
    reason:
      "staged on devnet to check the watch: a generated member sold 0.1 SOL of the token 25 slots before the generated owner's pull",
    since: "2026-11-11",
  },
];
