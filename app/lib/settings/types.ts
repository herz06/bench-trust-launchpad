/**
 * What the Settings page asks Bench about a member's email address and
 * display name, and what Bench answers
 * (app/lib/server/account-settings-handlers.ts):
 *
 *   GET  /api/settings                          → AccountSettings
 *   POST /api/settings/name           { name }  → AccountSettings
 *   POST /api/settings/email          { email } → AccountSettings
 *   POST /api/settings/email/confirm  { code }  → AccountSettings
 *   POST /api/settings/email/cancel   {}        → AccountSettings
 *   POST /api/settings/email/undo     { member, token } → { undone: true }
 *
 * The first five are the signed-in member's own (the undo is the link's,
 * mailed to the address a change replaced): `private, no-store`, and never
 * anyone else's. A POST that went through answers the member's settings as
 * they stand now, so a page needs no second request. Types only, so the
 * browser imports them. No server-only code.
 */

/**
 * Why a settings route refused:
 * - `forbidden` (403): a POST that didn't come from Bench's own page;
 * - `signed_out` (401);
 * - `not_set_up` (403): the member hasn't accepted the terms as they stand
 *   or hasn't finished signing up;
 * - `rate_limited` (429);
 * - `bad_request` (400): what was sent isn't what the route takes;
 * - `unavailable` (503): Bench couldn't do it right now;
 * - `invalid_name`, `invalid_email` (400): the field isn't what
 *   app/lib/onboarding/rules.ts takes;
 * - `same_email` (400): the address is the one the member has confirmed
 *   already;
 * - `code_just_sent` (429): a code went out less than a minute ago, also
 *   if its change was cancelled since; `retryAfterSeconds` says how long
 *   until another may be asked for;
 * - `mail_unavailable` (503): the mail with the code didn't go out, and no
 *   code is waiting: ask again;
 * - `no_code` (409), `code_expired` (410), `too_many_attempts` (429): there
 *   is no code that could still be confirmed: ask for a new one;
 * - `wrong_code` (400);
 * - `email_taken` (409): the new address is another member's. Said only
 *   after the right code, so only to whoever reads that mailbox. The change
 *   is dropped, and the member keeps the address they had. Also an undo
 *   whose address another member has by now;
 * - `undo_expired` (410): an undo link that changes nothing any more (ran
 *   out after 7 days, used, or replaced);
 * - `notice_unavailable` (503): the mail to the address a change replaces
 *   didn't go out, so the change wasn't made; the code still works (the
 *   follow-up round's 05-2);
 * - `changed_meanwhile` (409): the member's address changed while a change
 *   was confirmed, so nothing was changed or counted: try again.
 */
export type SettingsErrorCode =
  | "forbidden"
  | "signed_out"
  | "not_set_up"
  | "rate_limited"
  | "bad_request"
  | "unavailable"
  | "invalid_name"
  | "invalid_email"
  | "same_email"
  | "code_just_sent"
  | "mail_unavailable"
  | "no_code"
  | "code_expired"
  | "too_many_attempts"
  | "wrong_code"
  | "email_taken"
  | "notice_unavailable"
  | "changed_meanwhile"
  /** An email change needs a usable passkey's approval, for this address (it ran out, or none was sent). */
  | "passkey_needed"
  /** The approval wasn't by the member's usable passkey. */
  | "wrong_passkey"
  /** An undo link that changes nothing any more (POST /api/settings/email/undo). */
  | "undo_expired";

export type SettingsErrorPayload = {
  error: {
    code: SettingsErrorCode;
    message: string;
    retryAfterSeconds?: number;
  };
};

/** A member's own account settings. Theirs, and nobody else's. */
export type AccountSettings = {
  /** The Bench handle: chosen at sign-up, and not changed here. */
  benchHandle: string | null;
  /** The display name. */
  name: string | null;
  /** The confirmed email address. It stays the member's until a new one is confirmed. */
  email: string | null;
  /**
   * Whether Bench's own code confirmed it (app/lib/server/proven-email.ts):
   * only then do a lost passkey's codes go there. Notices, which carry no
   * code, go to it, or to the address on file where none is proven (the
   * follow-up round's F-H003-V1). An address from phase 1, or confirmed before 2026-11-28, isn't,
   * and is confirmed once more here (the same address can be sent).
   */
  emailProven: boolean;
  /**
   * Unix seconds: until when the address, confirmed less than 7 days ago,
   * gets no code to replace the passkey while the member has it (the
   * verification round's R-H-08-V1); null otherwise.
   */
  emailNewUntil: number | null;
  /** A new address a code was sent to and is still waited for; null if none, and after a cancel. */
  pendingEmail: string | null;
  /**
   * Unix seconds: when that code expires, and from when another may be asked
   * for. null without a code. (After a cancel there is no code, and the
   * minute since the last one still runs: asking sooner is refused with
   * `code_just_sent` and the seconds left.)
   */
  codeExpiresAt: number | null;
  resendAt: number | null;
};
