/**
 * Bench's signing-only session profile in Turnkey (decided 2026-11-25;
 * docs/connections-and-approvals.md, Wallet authority). Every member's
 * signing session is made under it (turnkey-session.ts): such a session may
 * sign transactions and delete its own key at sign-out, nothing else. So
 * one that is stolen can't mint new sessions, add keys or passkeys, or
 * export the wallet's key. scripts/turnkey-session-profile.ts makes it once
 * per organization; Turnkey can't change a profile afterwards, so a new
 * scope is a new profile, with a new TURNKEY_SESSION_PROFILE_ID.
 *
 * [VERIFY] on a real Turnkey organization before go-live: that this scope
 * refuses STAMP_LOGIN, CREATE_API_KEYS, CREATE_AUTHENTICATORS and the
 * exports, and that the browser's reads (its wallets, its key) still work.
 */
export const SESSION_PROFILE_NAME = "bench-signing";

/** Turnkey's policy language: activity kinds match every version of an activity. */
export const SESSION_PROFILE_SCOPE =
  "activity.kind == 'SIGN_TRANSACTION' || activity.kind == 'DELETE_API_KEYS'";

/** A ceiling: a signing session lasts 30 days at most (session.ts: SESSION_DAYS). */
export const SESSION_PROFILE_SECONDS = 30 * 24 * 60 * 60;
