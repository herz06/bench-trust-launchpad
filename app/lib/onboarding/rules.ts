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

/**
 * Handles nobody can take (phase 1's list, and Bench's own name): a member
 * called "support" or "admin" could pass for Bench. The sign-up answers for
 * them as for a handle that is another member's.
 */
const RESERVED_BENCH_HANDLES: readonly string[] = [
  "admin",
  "administrator",
  "bench",
  "benchmarkets",
  "help",
  "support",
  "team",
  "official",
  "staff",
  "root",
  "system",
  "api",
  "www",
  "mod",
  "moderator",
  "security",
  "settings",
  "me",
  "you",
  "null",
  "undefined",
];

const NAME_MIN = 2;
const NAME_MAX = 50;
/**
 * What a name may not hold: control characters (a tab and a line break are
 * two), line and paragraph separators, half a character (a surrogate
 * without its other half), and the marks that turn the direction of the
 * text around them, with which a name could rewrite the line it is shown
 * in.
 */
const NOT_IN_A_NAME =
  /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/**
 * What nobody sees: format characters (the zero-width ones are among
 * them), spaces of every kind, marks that only sit on another character,
 * and the letters that are drawn as nothing (the Hangul fillers, the
 * Braille blank), and every code point Unicode says to draw as nothing where
 * it isn't known (Default_Ignorable_Code_Point: reserved ones too, which no
 * other class names). A name may hold them, since some scripts and joined
 * emoji need them, but `NAME_MIN` of its characters must be ones a reader
 * sees: a name of these alone would show as nothing.
 *
 * Two symbols are drawn blank by the fonts that have them, though Unicode
 * gives them no property that says so (step 10): the musical null notehead
 * (U+1D159) and the Egyptian full blank (U+13441).
 */
const UNSEEN =
  /[\p{Cf}\p{Z}\p{M}\p{Default_Ignorable_Code_Point}\u115f\u1160\u2800\u3164\uffa0\u{1d159}\u{13441}]/u;

const EMAIL_MAX = 100;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@.]{2,}$/;
/**
 * What the pattern above lets through and no address holds: control
 * characters, format characters (unseen ones, among them the marks that turn
 * the text around: "a\u202eb@example.com" shows as another address), half
 * characters, and the characters that write more than an address around one
 * ("Lena <lena@example.com>", a list, a comment).
 *
 * Of the format characters, the two joiners may stand in an address (step
 * 10): the zero-width non-joiner and joiner (U+200C, U+200D), with which
 * Persian and some Indian scripts write their words, and which the rules
 * for international domain names (IDNA2008) allow in a domain where those
 * scripts need them. Every other one is refused.
 */
const NOT_IN_AN_EMAIL = /[\p{Cc}\p{Cs}<>()[\],;:\\"]|(?![\u200c\u200d])\p{Cf}/u;
/** A dot where no name stands beside it: at either end of a part, or two in a row. */
const EMPTY_PART = /^\.|\.@|@\.|\.\./;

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
 * What a handle reads as (decided 2026-11-28): lowercase, without its dots
 * and underscores, with "rn" read as "m", 0 as o, and 1 and i as l. Two
 * handles that read the same pass for each other at a glance, so a new
 * handle that reads as a held one, or as one of Bench's own words, is
 * refused (app/lib/server/onboarding.ts). The database computes the same
 * for every stored handle (migration 0019: `users.bench_handle_reads_as`,
 * which packages/db/src/one-passkey.test.ts compares with this).
 */
export function handleReadsAs(handle: string): string {
  return handle
    .toLowerCase()
    .replace(/[._]/g, "")
    .replace(/rn/g, "m")
    .replace(/0/g, "o")
    .replace(/[1i]/g, "l");
}

const RESERVED_READS_AS: ReadonlySet<string> = new Set(
  RESERVED_BENCH_HANDLES.map(handleReadsAs)
);

/**
 * Whether nobody can take this handle (as `benchHandleOf` keeps it): it is,
 * or reads as (`handleReadsAs`), one of Bench's own words.
 */
export function isReservedBenchHandle(handle: string): boolean {
  return RESERVED_READS_AS.has(handleReadsAs(handle));
}

/**
 * A display name as it is kept: trimmed, otherwise as typed. 2 to 50
 * characters, each counted once however many units it takes in the text (a
 * plain emoji is one character; one joined from several is several), none
 * of them a control character, and at least 2 of them ones a reader sees;
 * null for anything else.
 */
export function displayNameOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const name = typed.trim();
  // A character is at most two UTF-16 units: longer than this is too long,
  // without counting through it.
  if (name.length > NAME_MAX * 2) return null;
  const characters = [...name];
  if (characters.length < NAME_MIN || characters.length > NAME_MAX) return null;
  if (NOT_IN_A_NAME.test(name)) return null;
  const seen = characters.filter((character) => !UNSEEN.test(character));
  return seen.length < NAME_MIN ? null : name;
}

/**
 * An email address as it is kept: trimmed, otherwise as typed (not
 * lowercased: the database compares addresses without their case). At most
 * 100 characters, something before one "@" and a domain with a dot after
 * it, no spaces, nothing written around the address, and no dot without a
 * name on both sides of it; null for anything else.
 */
export function emailOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const email = typed.trim();
  if (email.length > EMAIL_MAX) return null;
  if (!EMAIL.test(email) || NOT_IN_AN_EMAIL.test(email)) return null;
  if (EMPTY_PART.test(email)) return null;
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
