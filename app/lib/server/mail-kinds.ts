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
 *   as long as the two keys are two Resend teams (the go-live list).
 * - **A mail without a kind is a security notice** (`notice`): a mail added
 *   later goes the safer lane until it says what it is.
 * - **Each kind has a daily cap, counted in the database for every server
 *   together** (mail-caps.ts), so one kind's flood stops that kind only,
 *   and only until the day (UTC) is over. The defaults are below; the
 *   setting MAIL_DAILY_CAPS changes any of them.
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
 * fit each Resend team's daily quota: the go-live list sets them to the
 * plans.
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
