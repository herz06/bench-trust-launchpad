/**
 * Closing paused for everyone (the server's CLOSES_PAUSED;
 * app/lib/server/env.ts).
 *
 * Bench can pause closing a Trusted Sale for all owners at once, for the
 * days between a change at Meteora that a close's launch depends on and
 * Bench's own update for it: a sale closed then couldn't launch. While it
 * is paused:
 * - the close's two routes refuse with `ALL_CLOSES_PAUSED_CODE`, before
 *   anything is prepared, signed or sent (close-sale-handlers.ts);
 * - "closing soon" can't be announced, and its read says that closing is
 *   paused (closing-soon-handlers.ts), which is how My Token knows;
 * - My Token says `ALL_CLOSES_PAUSED_TEXT` in place of the close's offer
 *   (my-token/screen.ts: closeBoxOf).
 * Open sales, deposits and withdrawals go on, and so does everything on a
 * live token. A sale that is closed already still launches: the launcher
 * doesn't read this.
 *
 * It holds the app's path, not the chain: the program accepts a close the
 * owner signs whoever pays its fee (docs/creator-withdrawal-model.md,
 * Closing the trusted sale, rule 8).
 *
 * Not the pause of one member's closes after several of theirs landed and
 * were refused (`closes_paused`; close-sale-runtime.ts: closeSaleRefusals).
 *
 * Two strings, so the browser and the server both import them. No
 * server-only code.
 */

/** Why a route refused: closing is paused for everyone. */
export const ALL_CLOSES_PAUSED_CODE = "all_closes_paused";

/** What My Token says in place of the close's offer, and the routes' own sentence. */
export const ALL_CLOSES_PAUSED_TEXT =
  "Closing is paused for a few days while Bench updates for a change at Meteora. Your sale stays open and nothing is lost.";
