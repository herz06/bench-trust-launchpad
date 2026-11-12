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
 * - `show`: the confirmed address, with a way to change it;
 * - `form`: the field for a new address;
 * - `code`: the code's field, for the address Bench waits for.
 *
 * A code that is waited for always wins: whoever left the page in the
 * middle finds it again, and the form can't hide that a change is open.
 */
export type EmailStep =
  | { kind: "show"; email: string | null }
  | { kind: "form"; email: string | null }
  | { kind: "code"; email: string | null; sentTo: string; expiresAt: number };

export function emailStep(
  settings: AccountSettings,
  /** The member pressed "Change" and hasn't sent or left the form since. */
  editing: boolean
): EmailStep {
  if (settings.pendingEmail !== null && settings.codeExpiresAt !== null)
    return {
      kind: "code",
      email: settings.email,
      sentTo: settings.pendingEmail,
      expiresAt: settings.codeExpiresAt,
    };
  return editing
    ? { kind: "form", email: settings.email }
    : { kind: "show", email: settings.email };
}

/**
 * Whether the settings must be read again after a refusal of the code: an
 * earlier confirmation (a second press, a second tab) may have gone through,
 * or the code may be gone. What the page shows then is Bench's word.
 */
export function readAgainAfter(code: string): boolean {
  return (
    code === "no_code" ||
    code === "code_expired" ||
    code === "too_many_attempts" ||
    code === "email_taken" ||
    code === "not_set_up"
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
