/**
 * The kinds of Bench's mails, which of its two Resend keys each goes
 * through, and how many of each may go out in a day (the verification
 * round's N-06). No server-only code and no imports: env.ts reads these to
 * check its settings.
 *
 * - **Two lanes, two keys.** Security mail (`SECURITY_MAIL_KINDS`) goes
 *   through RESEND_SECURITY_API_KEY: the codes that confirm an address, a
 *   lost passkey's code and the notices of its replacement, a pull key's
 *   replacement, a change of address. Everything else (`NOTICE_MAIL_KINDS`:
 *   invitations, closing soon, the level notice) through RESEND_API_KEY. So
 *   a flood of notices can't use up the quota or the rate the codes need,
 *   as long as the two keys are two Resend teams. Bench starts with one
 *   team and two keys of it (decided 2026-12-01; docs/docs-index.md, step
 *   28): there the quota and the rate are shared, and the daily caps below
 *   are what keeps the kinds apart.
 * - **A mail without a kind is a security notice** (`notice`): a mail added
 *   later goes the safer lane until it says what it is.
 * - **Each kind has a daily cap, counted in the database for every server
 *   together** (mail-caps.ts), so one kind's flood stops that kind only,
 *   and only until the day (UTC) is over. The defaults are below; the
 *   setting MAIL_DAILY_CAPS changes any of them.
 * - **Each security kind gives one address a share of its cap**
 *   (`MAIL_ADDRESS_SHARES`), counted the same way (the follow-up round's
 *   05-2, 02-4, 05-1 and 01-7), so no one address, a member's own
 *   included, can use up a kind's day for everyone. A member who changes
 *   their address between tries, or many throwaway accounts with addresses
 *   of their own, still can (the re-check round's 01-1 and 01-2, left for
 *   later).
 */

/** Mail that keeps members' accounts safe: through its own key. */
export const SECURITY_MAIL_KINDS = [
  /** The six-digit code that confirms an address: sign-up and Settings. */
  "code",
  /** A lost passkey's eight-digit code. */
  "recovery_code",
  /** A pull key's replacement: the approval's mail, and what became of it. */
  "replacement",
  /** Every other security notice: a new passkey asked for or stopped, an address changed. */
  "notice",
] as const;

/** Mail that tells members of something on Bench: through the other key. */
export const NOTICE_MAIL_KINDS = [
  "invitation",
  "closing_soon",
  "level_public",
] as const;

export const MAIL_KINDS = [...SECURITY_MAIL_KINDS, ...NOTICE_MAIL_KINDS];

export type SecurityMailKind = (typeof SECURITY_MAIL_KINDS)[number];
export type NoticeMailKind = (typeof NOTICE_MAIL_KINDS)[number];
export type MailKind = SecurityMailKind | NoticeMailKind;

/** Which key a kind goes through. */
export type MailLane = "security" | "notices";

export function isMailKind(value: string): value is MailKind {
  return (MAIL_KINDS as readonly string[]).includes(value);
}

/** The lane of `kind`: security unless it is one of the notices'. */
export function laneOf(kind: MailKind): MailLane {
  return (NOTICE_MAIL_KINDS as readonly string[]).includes(kind)
    ? "notices"
    : "security";
}

/** Whether `kind` is security mail: one with a share per address (`MAIL_ADDRESS_SHARES`). */
export function isSecurityMailKind(kind: MailKind): kind is SecurityMailKind {
  return (SECURITY_MAIL_KINDS as readonly string[]).includes(kind);
}

/**
 * How many mails of each security kind one address may get in a day, for
 * every server together: its share of the kind's cap (mail-caps.ts counts
 * both; an address is compared without its case, as the members' table
 * keeps it unique). Sized from what one member's own day needs, and small
 * against the caps, so that using up a kind's day takes hundreds of
 * addresses instead of one:
 * - `code` 5: the code that confirms an address, asked again a few times
 *   (each lasts 10 minutes); as many as one server lets one address have in
 *   an hour (code-mail-limit.ts), now for the day on every server. Anyone
 *   can ask for a code to any address, so whoever asks 5 for one keeps a
 *   code from it until the day is over (UTC), and its mailbox gets no more
 *   than 5 a day from Bench. With the cap of 2,000: 400 addresses.
 * - `recovery_code` 3: a lost passkey's codes, which are 3 a day per member
 *   already (passkey-flows.ts); a proven address is one member's. 67
 *   addresses.
 * - `replacement` 5: a pull key's replacement mails twice, when Bench
 *   approves it and once it has landed: two tries and one approval more.
 *   40 addresses.
 * - `notice` 10: a new passkey requested, stopped or set up, an address
 *   changed and changed back are five notices; ten leave room to do some of
 *   them twice. 200 addresses.
 */
export const MAIL_ADDRESS_SHARES: Readonly<Record<SecurityMailKind, number>> = {
  code: 5,
  recovery_code: 3,
  replacement: 5,
  notice: 10,
};

/**
 * How many mails of each kind go out in a day, for every server together,
 * by default. Sized from the docs' expected scale (members joining by the
 * thousand on a busy day; sales of up to thousands of depositors; networks
 * of thousands of connections), as ceilings against a flood rather than
 * what a day brings:
 * - `code` 2,000 and `notice` 2,000: a day with about 1,000 sign-ups sends
 *   a code and a "passkey set up" notice each, and some send a code twice.
 * - `recovery_code` 200 and `replacement` 200: replacing a lost passkey or
 *   pull key is rare; each member may ask a few times a day.
 * - `invitation` 5,000: members invite at most 20 a day each.
 * - `closing_soon` 10,000: one press mails every connection, which for a
 *   well-connected owner is thousands.
 * - `level_public` 5,000: one lapsed close tells its depositors, thousands
 *   for a large sale.
 * Their sums, 4,400 a day of security mail and 20,000 of the rest, must
 * fit what the Resend plan carries: the go-live list sets them to it. For
 * the one team Bench starts with, which has no daily quota and 50,000
 * mails a month, that is invitations 1,000, closing soon 1,500 and level
 * notices 500 (docs/docs-index.md, step 28).
 */
export const DEFAULT_MAIL_DAILY_CAPS: Readonly<Record<MailKind, number>> = {
  code: 2_000,
  recovery_code: 200,
  replacement: 200,
  notice: 2_000,
  invitation: 5_000,
  closing_soon: 10_000,
  level_public: 5_000,
};
