/**
 * What the Connections page asks Bench and what Bench answers
 * (app/lib/server/connections-handlers.ts):
 *
 *   GET  /api/connections          → ConnectionsOverviewPayload
 *   GET  /api/connections/search   → ConnectionsSearchPayload
 *   POST /api/connections/invites  → InviteSentPayload
 *   POST /api/connections/accept   → InviteAcceptedPayload
 *
 * All four are a signed-in network member's own: `private, no-store`, and
 * never anyone else's. Types only, so the browser imports them. No
 * server-only code.
 */

/** How many rows of each list an answer holds. */
export type ConnectionsLimits = {
  received: number;
  sent: number;
  connected: number;
};

/**
 * A member as the Connections page may show them to someone they invited
 * or are connected with (docs/connections-and-approvals.md, section 1).
 */
export type ConnectionsPerson = {
  /** The n of their `TT n`. */
  tokenNumber: number;
  xHandle: string;
  benchHandle: string | null;
  name: string | null;
  avatarUrl: string | null;
};

/**
 * Who sent the member an invite: who they are, and nothing of their token
 * (decided 2026-11-27): not its number, where it stands, what it is trusted
 * with or whether it was pulled. That shows once the two are connected.
 */
export type InviteSender = {
  xHandle: string;
  name: string | null;
  avatarUrl: string | null;
};

export type ConnectionsOverview = {
  /** Each list's full size. */
  totals: ConnectionsLimits;
  /** Invites to this member that wait for their answer, the newest first, each with who sent it. */
  received: Array<{
    requestId: string;
    /** Unix time, in seconds. */
    at: number;
    from: InviteSender;
  }>;
  /**
   * This member's invites that haven't been accepted, the newest first.
   * Each shows the X account as it was when the invite was sent, and
   * nothing newer: whether that account has joined Bench since is not for
   * the sender to see.
   */
  sent: Array<{
    requestId: string;
    at: number;
    to: { xHandle: string; name: string | null; avatarUrl: string | null };
  }>;
  /** This member's connections, the newest first. */
  connected: Array<{
    at: number;
    person: ConnectionsPerson;
    /**
     * Where this connection has said that they are closing their trusted
     * sale soon (app/lib/closing-soon/types.ts): until when the signal
     * shows, in Unix seconds; null where none is active. Only a
     * connection's own row carries it: an invite's sender never does.
     * The page also draws it only while their token isn't live
     * (app/lib/closing-soon/screen.ts).
     */
    closingSoonUntil: number | null;
  }>;
};

/** What `GET /api/connections` answers: the lists, and when Bench read them. */
export type ConnectionsOverviewPayload = ConnectionsOverview & {
  /** Unix time, in seconds, by the server's clock: what "3d ago" is counted from. */
  readAt: number;
};

/** An X account suggested while a member types a handle. It says nothing about Bench: not whether the account is a member. */
export type XSuggestion = {
  /** Lowercase, without "@". */
  handle: string;
  name: string;
  avatarUrl: string | null;
  followers: number | null;
};

export type ConnectionsSearchPayload = { accounts: XSuggestion[] };

/** The invite went out to the X account that holds this handle. */
export type InviteSentPayload = { handle: string };

export type InviteAcceptedPayload = { ok: true };

/**
 * Why a connections route refused:
 * - `forbidden` (403): the request didn't come from Bench's own page;
 * - `signed_out` (401);
 * - `not_set_up` (403): the member hasn't accepted the terms or finished
 *   signing up;
 * - `not_in_network` (403): nobody has invited them yet;
 * - `rate_limited` (429);
 * - `bad_request` (400): what was sent isn't what the route takes;
 * - `no_such_account` (404), `x_busy` (429), `x_unavailable` (503): the
 *   lookup of an X handle found nobody, was told to wait, or failed;
 * - `self` (400), `already_connected`, `already_invited`,
 *   `they_invited_you` (409), `daily_limit` (429), `not_invitable` (403:
 *   one of the two is one of Bench's own test accounts, which connect only
 *   with each other): why an invite wasn't sent;
 * - `not_found` (404): the invite to accept is no longer available;
 * - `unavailable` (503): Bench couldn't do it right now.
 */
export type ConnectionsErrorCode =
  | "forbidden"
  | "signed_out"
  | "not_set_up"
  | "not_in_network"
  | "rate_limited"
  | "bad_request"
  | "no_such_account"
  | "x_busy"
  | "x_unavailable"
  | "self"
  | "already_connected"
  | "already_invited"
  | "they_invited_you"
  | "daily_limit"
  | "not_invitable"
  | "not_found"
  | "unavailable";

export type ConnectionsErrorPayload = {
  error: { code: ConnectionsErrorCode; message: string };
};
