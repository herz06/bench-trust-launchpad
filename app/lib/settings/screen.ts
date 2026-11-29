/**
 * The Settings page's email and name panels, as plain functions
 * (app/components/site/account-panels.tsx draws them).
 *
 * The rule the sign-up taught (app/lib/onboarding/setup.ts): what the
 * code's step names is what Bench holds. Here that comes for free: every
 * answer of the settings routes is the member's settings as they stand
 * (`AccountSettings`), and the step is worked out from it alone. The
 * address a code went to is `pendingEmail` of Bench's last answer, never
 * what stands in the form. No server-only code.
 */
import type { AccountSettings } from "./types";

/**
 * What the email panel shows:
 * - `show`: the confirmed address, with a way to change it. `expiredFor`
 *   is the address whose code ran out while the page was open, to say so;
 *   null otherwise;
 * - `form`: the field for a new address;
 * - `code`: the code's field, for the address Bench waits for.
 *
 * A code that is waited for always wins: whoever left the page in the
 * middle finds it again, and the form can't hide that a change is open.
 * A code is waited for until its time is up (Bench takes it no longer),
 * whether or not the page has heard so from Bench yet.
 *
 * Whatever went wrong last is shown in whichever of these the panel is on
 * when it is said: a refusal that makes the page read the settings again
 * (`readAgainAfter`) can move the panel to another step.
 */
export type EmailStep =
  | { kind: "show"; email: string | null; expiredFor: string | null }
  | { kind: "form"; email: string | null }
  | { kind: "code"; email: string | null; sentTo: string; expiresAt: number };

export function emailStep(
  settings: AccountSettings,
  /** The member pressed "Change" and hasn't sent or left the form since. */
  editing: boolean,
  /** Unix time, in seconds. */
  nowSeconds: number
): EmailStep {
  const sent =
    settings.pendingEmail !== null && settings.codeExpiresAt !== null
      ? { to: settings.pendingEmail, expiresAt: settings.codeExpiresAt }
      : null;
  if (sent && sent.expiresAt > nowSeconds)
    return {
      kind: "code",
      email: settings.email,
      sentTo: sent.to,
      expiresAt: sent.expiresAt,
    };
  return editing
    ? { kind: "form", email: settings.email }
    : { kind: "show", email: settings.email, expiredFor: sent?.to ?? null };
}

/**
 * What the email panel says of the member's address, with `confirmAgain`
 * where it offers to confirm one (the verification round's R-H-08 and
 * R-H-08-V1; app/lib/server/proven-email.ts):
 * - only an address Bench's own code confirmed is shown. One on file that
 *   Bench hasn't confirmed (from phase 1, confirmed before 2026-11-28, or
 *   put there by a writer of the database) isn't sent to the page at all
 *   (`emailOnFile`): it may be a look-alike of the member's, so the member
 *   types their address and confirms it with a code (the re-check round's
 *   T-02-1-V1), and until then gets no code to replace the passkey;
 *   notices, which carry no code, still go to the one on file (the
 *   follow-up round's F-H003-V1);
 * - one confirmed less than 7 days ago gets a lost passkey's code only from
 *   then (while the member has their passkey, which a signed-in member has).
 */
export function addressNote(
  settings: Pick<
    AccountSettings,
    "email" | "emailProven" | "emailOnFile" | "emailNewUntil"
  >,
  /** How the page writes a day, from an ISO time. */
  day: (iso: string) => string
): { text: string; confirmAgain: boolean } {
  const { email } = settings;
  // Never an address Bench hasn't proven, whatever an answer holds.
  if (!email || !settings.emailProven)
    return settings.emailOnFile
      ? {
          text: "Your account has an email address from before that Bench hasn't confirmed. Enter your email address and confirm it with a code: until then Bench sends no code to replace your passkey.",
          confirmAgain: true,
        }
      : {
          text: "No email address is confirmed for your account. Without one, your passkey can't be replaced if you lose it.",
          confirmAgain: false,
        };
  const shown = `Your address: ${email}. It is never shown to others.`;
  if (settings.emailNewUntil !== null)
    return {
      text: `${shown} It was confirmed less than 7 days ago, so it gets a code to replace your passkey from ${day(
        new Date(settings.emailNewUntil * 1000).toISOString()
      )}.`,
      confirmAgain: false,
    };
  return { text: shown, confirmAgain: false };
}

/** What the form says under its field: what stays the member's address until the code is entered. */
export function formNote(email: string | null): string {
  return email
    ? `We send a code to it. ${email} stays your address until you enter that code.`
    : "We send a code to it. Until you enter that code, no address is confirmed for your account.";
}

/** "in 7 minutes", "in 1 minute", "in less than a minute". */
function inMinutes(seconds: number): string {
  if (seconds < 60) return "in less than a minute";
  const minutes = Math.floor(seconds / 60);
  return `in ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** What the code's step says: where the code went, when it runs out, and what stays the member's address until then. */
export function codeNote(
  step: Extract<EmailStep, { kind: "code" }>,
  nowSeconds: number
): string {
  const left = Math.max(0, step.expiresAt - nowSeconds);
  const stays = step.email
    ? `Until you enter it, ${step.email} stays your address.`
    : "Until you enter it, no address is confirmed for your account.";
  return `Enter the six-digit code we sent to ${step.sentTo}. It expires ${inMinutes(left)}. ${stays}`;
}

/** What the panel says once the code for `sentTo` has run out. */
export function expiredNote(sentTo: string, email: string | null): string {
  return `The code sent to ${sentTo} has expired, so nothing was changed. ${
    email ? `${email} is still your address. ` : ""
  }Change it again to get a new code.`;
}

/**
 * Whether the settings must be read again after a refusal or a failure:
 * an earlier confirmation (a second press, a second tab) may have gone
 * through, the code may be gone, a mail that didn't go out took its code
 * back, or a request whose answer didn't come may have changed something.
 * What the page shows then is Bench's word.
 */
export function readAgainAfter(code: string): boolean {
  return (
    code === "no_code" ||
    code === "code_expired" ||
    code === "too_many_attempts" ||
    code === "email_taken" ||
    code === "changed_meanwhile" ||
    code === "not_set_up" ||
    code === "mail_unavailable" ||
    code === "unavailable" ||
    code === "request_failed"
  );
}

/** What the name panel's button may do: the name as it would be kept is new. */
export function nameChanged(
  typed: string,
  current: string | null,
  kept: (typed: string) => string | null
): boolean {
  const next = kept(typed);
  return next !== null && next !== current;
}

/**
 * What the Settings page says ends a session (the second review's H-09):
 * a sign-in on any device ends the others, signing key and all; signing
 * out, changing the email or a new passkey taking over (one passkey per
 * member since 2026-11-28) ends only Bench's sessions on the other
 * devices, so a copy of a signing key someone took keeps working until the
 * member's next sign-in or the 30 days are over
 * (docs/connections-and-approvals.md, Wallet authority, item 1).
 */
export const SESSIONS_NOTE: readonly string[] = [
  "You stay signed in on a device for up to 30 days. Signing in again, on any device, signs out every other one, its signing key included.",
  "Signing out, changing your email, or a new passkey taking over from your old one signs your other devices out of Bench. A copy of a signing key that someone took from one of them still works until your next sign-in, or for up to 30 days: if you think that happened, sign in again.",
];
