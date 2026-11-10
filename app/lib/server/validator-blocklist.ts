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
