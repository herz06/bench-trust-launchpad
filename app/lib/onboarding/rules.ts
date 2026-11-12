/**
 * What a member types when signing up, and what Bench keeps of it
 * (docs/README__Bench.md, "1. Signing Up"): a Bench handle, a display name,
 * an email address, and the six-digit code that confirms the address.
 *
 * Each function takes what was typed and gives what is kept, or null if it
 * can't be kept. The page checks with them before it asks, and the server
 * checks again with the same ones (app/lib/server/onboarding-handlers.ts,
 * onboarding.ts), so the two can't disagree. Pure, and no imports: the
 * browser loads this file.
 */

/** What a refusal says of each field, in one sentence: the page can say the same before it asks. */
export const BENCH_HANDLE_RULE =
  "Bench handles use 3 to 20 letters, numbers, underscores or dots";
export const DISPLAY_NAME_RULE = "Names have 2 to 50 characters";
export const EMAIL_RULE = "That doesn't look like an email address";

/** The prototype's rule for a Bench handle, as it is stored: lowercase. */
const BENCH_HANDLE = /^[a-z0-9_.]{3,20}$/;

const NAME_MIN = 2;
const NAME_MAX = 50;
/**
 * What a name may not hold: control characters (a tab and a line break are
 * two), line and paragraph separators, half a character (a surrogate
 * without its other half), and the marks that turn the direction of the
 * text around them, with which a name could rewrite the line it is shown
 * in.
 */
const NOT_IN_A_NAME = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u;

const EMAIL_MAX = 100;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
/** What the pattern above lets through and no address holds: control characters and half characters. */
const NOT_IN_AN_EMAIL = /[\p{Cc}\p{Cs}]/u;

const EMAIL_CODE = /^[0-9]{6}$/;

/**
 * A Bench handle as it is kept: trimmed, without one leading "@",
 * lowercase. 3 to 20 of the letters a to z, the digits, "_" and "."; null
 * for anything else.
 */
export function benchHandleOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const handle = typed.trim().replace(/^@/, "").toLowerCase();
  return BENCH_HANDLE.test(handle) ? handle : null;
}

/**
 * A display name as it is kept: trimmed, otherwise as typed. 2 to 50
 * characters, each counted once however many units it takes in the text (a
 * plain emoji is one character; one joined from several is several), and
 * none of them a control character; null for anything else.
 */
export function displayNameOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const name = typed.trim();
  // A character is at most two UTF-16 units: longer than this is too long,
  // without counting through it.
  if (name.length > NAME_MAX * 2) return null;
  const characters = [...name].length;
  if (characters < NAME_MIN || characters > NAME_MAX) return null;
  return NOT_IN_A_NAME.test(name) ? null : name;
}

/**
 * An email address as it is kept: trimmed, otherwise as typed (not
 * lowercased: the database compares addresses without their case). At most
 * 100 characters, something before one "@" and a domain with a dot after
 * it, no spaces; null for anything else.
 */
export function emailOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const email = typed.trim();
  if (email.length > EMAIL_MAX) return null;
  if (!EMAIL.test(email) || NOT_IN_AN_EMAIL.test(email)) return null;
  return email;
}

/**
 * The code from the mail as it is checked: its six digits, without the
 * spaces someone typed or pasted between or around them; null for anything
 * that isn't exactly six digits.
 */
export function emailCodeOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const code = typed.replace(/\s+/g, "");
  return EMAIL_CODE.test(code) ? code : null;
}
