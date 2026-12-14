/**
 * "Closing soon" (docs/creator-withdrawal-model.md, Closing the trusted
 * sale, rule 7): while their trusted sale is open, an owner tells their
 * connections that they mean to close it soon. Each connection gets an
 * email that names nobody, and sees a green circle around the owner's
 * picture in their Connections for 3 days. It can't be taken back early,
 * can be given again once the 3 days are over, and ends at the close.
 * Nothing on-chain is involved.
 *
 * What My Token asks Bench and what Bench answers
 * (app/lib/server/closing-soon-handlers.ts):
 *
 *   GET  /api/my-token/closing-soon              → ClosingSoonPayload
 *   POST /api/my-token/closing-soon/announce {}  → AnnouncedPayload
 *
 * Both are the signed-in owner's own: `private, no-store`. Types and one
 * number, so the browser imports them. No server-only code.
 */

/** How long a signal shows: 3 days from the press (decided 2026-11-27), in seconds. */
export const CLOSING_SOON_SECONDS = 3 * 24 * 60 * 60;

/**
 * The owner's own signal: until when it shows, in Unix seconds; null where
 * none is active. And whether Bench has paused closing for everyone
 * (close-sale/paused.ts): My Token then offers neither the close nor a new
 * signal.
 */
export type ClosingSoonPayload = {
  until: number | null;
  allClosesPaused: boolean;
};

/** What a press that started a signal answers. */
export type AnnouncedPayload = {
  /** Unix seconds: until when the signal shows. */
  until: number;
  /** How many of the owner's connections are being mailed: those with a confirmed address. */
  mailed: number;
};

/**
 * Why a route refused:
 * - `forbidden` (403): the press didn't come from Bench's own page;
 * - `signed_out` (401);
 * - `not_set_up` (403): the member hasn't finished signing up or accepted
 *   the terms as they stand now;
 * - `not_in_network` (403): only network members have a token;
 * - `rate_limited` (429);
 * - `bad_request` (400): a press sends `{}` and nothing else;
 * - `no_token` (404): the member's token isn't open yet;
 * - `sale_not_open` (409): the sale is closed (the token is launching) or
 *   the token is live;
 * - `launches_not_open` (409): Bench hasn't opened launches yet, so nobody
 *   can close;
 * - `all_closes_paused` (409): Bench has paused closing for everyone
 *   (close-sale/paused.ts), so nobody can close for now;
 * - `already_active` (409): the connections were told less than 3 days
 *   ago; `until` says when that signal ends;
 * - `unavailable` (503): the chain or Bench's database can't be read.
 */
export type ClosingSoonErrorCode =
  | "forbidden"
  | "signed_out"
  | "not_set_up"
  | "not_in_network"
  | "rate_limited"
  | "bad_request"
  | "no_token"
  | "sale_not_open"
  | "launches_not_open"
  | "all_closes_paused"
  | "already_active"
  | "unavailable";

export type ClosingSoonErrorPayload = {
  error: {
    code: ClosingSoonErrorCode;
    message: string;
    /** `already_active` only: Unix seconds, when the active signal ends. */
    until?: number;
  };
};
