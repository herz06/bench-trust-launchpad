/**
 * What the sign-up pages ask Bench and what Bench answers
 * (app/lib/server/onboarding-handlers.ts):
 *
 *   GET  /api/onboarding                                       → OnboardingState
 *   POST /api/onboarding/terms    { version }                  → OnboardingState
 *   POST /api/onboarding/profile  { benchHandle, name, email, approval } → OnboardingState
 *   POST /api/onboarding/confirm  { code }                     → OnboardingState
 *
 * All four are the signed-in member's own: `private, no-store`, and never
 * anyone else's. A POST that went through answers where the member stands
 * now, so a page needs no second request. Types only, so the browser
 * imports them. No server-only code.
 */

/**
 * Why a sign-up route refused:
 * - `forbidden` (403): a POST that didn't come from Bench's own page;
 * - `signed_out` (401);
 * - `rate_limited` (429);
 * - `bad_request` (400): what was sent isn't what the route takes;
 * - `unavailable` (503): Bench couldn't do it right now;
 * - `terms_changed` (409): the version sent isn't the current one: show the
 *   terms again;
 * - `terms_not_accepted` (403): the current terms come before a handle;
 * - `already_set_up` (409): the member has finished signing up;
 * - `invalid_handle`, `invalid_name`, `invalid_email` (400): the field
 *   isn't what app/lib/onboarding/rules.ts takes;
 * - `handle_taken` (409): the Bench handle is another member's, or reads as
 *   one held or as one of Bench's own words (app/lib/onboarding/rules.ts:
 *   handleReadsAs);
 * - `code_just_sent` (429): a code went out less than a minute ago;
 *   `retryAfterSeconds` says how long until another may be asked for;
 * - `mail_unavailable` (503): the mail with the code didn't go out, and no
 *   code is waiting: ask again;
 * - `no_code` (409), `code_expired` (410), `too_many_attempts` (429): there
 *   is no code that could still be confirmed: ask for a new one;
 * - `wrong_code` (400);
 * - `email_taken` (409): the address is another member's. Said only after
 *   the right code, so only to whoever reads that mailbox;
 * - `passkey_needed` (403): the address wasn't approved by a passkey of the
 *   member's for it (the approval ran out, none was sent, or the member has
 *   no passkey yet: they sign out and sign in with X again, which makes it);
 * - `wrong_passkey` (401): the approval wasn't by their passkey.
 */
export type OnboardingErrorCode =
  | "forbidden"
  | "signed_out"
  | "rate_limited"
  | "bad_request"
  | "unavailable"
  | "terms_changed"
  | "terms_not_accepted"
  | "already_set_up"
  | "invalid_handle"
  | "invalid_name"
  | "invalid_email"
  | "handle_taken"
  | "code_just_sent"
  | "mail_unavailable"
  | "no_code"
  | "code_expired"
  | "too_many_attempts"
  | "wrong_code"
  | "email_taken"
  | "passkey_needed"
  | "wrong_passkey";

export type OnboardingErrorPayload = {
  error: {
    code: OnboardingErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
};

/** Where a signed-in member stands with signing up. Their own, and nobody else's. */
export type OnboardingState = {
  terms: { version: string; accepted: boolean };
  /** Finished: a Bench handle and a confirmed email. */
  onboarded: boolean;
  /** What the form starts with: what was saved so far, and what X gave at sign-in. */
  profile: {
    benchHandle: string | null;
    name: string | null;
    xHandle: string;
    xName: string | null;
  };
  /** The address a code was sent to and is still waited for; null if none. */
  pendingEmail: string | null;
  /** Unix seconds: when that code expires, and from when another may be asked for. null without a code. */
  codeExpiresAt: number | null;
  resendAt: number | null;
};
