import "server-only";
import { randomInt } from "node:crypto";
import { termsAcceptances, users } from "@bench-network/db";
import { and, eq, isNull, ne, or, sql } from "drizzle-orm";
import {
  BENCH_HANDLE_RULE,
  benchHandleOf,
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
  handleReadsAs,
  isReservedBenchHandle,
} from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import type { OnboardingErrorCode, OnboardingState } from "../onboarding/types";
import { db, type Database } from "./db";
import { confirmationCodeMail, type Mail } from "./mailer";
import { MEMBER_ID } from "./member-sql";
import { KEYED_HASH_PREFIX, keyedHash, sameText } from "./passkey-crypto";
import {
  confirmedAddress,
  pendingEmailMacOf,
  waitingAddress,
  type WaitingColumns,
} from "./proven-email";

/**
 * Signing up after the first X sign-in, in Bench's database
 * (docs/README__Bench.md, "1. Signing Up"; docs/connections-and-approvals.md,
 * sections 2 and 3.7): a member accepts Bench's terms, chooses a Bench
 * handle and a display name, and confirms an email address with a six-digit
 * code sent to it. The member made their first passkey at sign-in, right
 * after X; the address is approved with it, as a change of address in
 * Settings is (`startSignUp`: the second review's H-08): the email is the
 * way back to a lost passkey, so a copy of the Bench session alone mustn't
 * set it. Its confirmation writes the MAC that makes it the member's proven
 * address (proven-email.ts; the verification round's N-04), at the
 * address's next epoch (the follow-up round's F-R-H-08-V2), and only for the
 * address the code was mailed to (02-1).
 *
 * - **The address a code waits at is Bench's own** (the re-check round's
 *   T-02-1-V1): every code is written with a MAC over the member, the address
 *   and when the code went out (proven-email.ts: pendingEmailMacOf), cleared
 *   with the code. Where it doesn't hold, a writer of the database put the
 *   address there: the member's state shows no code waiting, so the dialog
 *   neither names that address nor sends it a new code. "use another
 *   address" opens an empty field (app/components/site/sign-up-gates.tsx),
 *   and a finished sign-up can't be opened again (migration 0019's member
 *   trigger keeps `onboarded_at` once it is set).
 * - **Handles** (decided 2026-11-28): a handle held by a sign-up that never
 *   confirmed its email is freed 7 days after it was saved
 *   (`HANDLE_HOLD_MS`), and a handle that reads as one held already, or as
 *   one of Bench's own words, is refused (app/lib/onboarding/rules.ts:
 *   handleReadsAs). Members keep the handles they have, look-alikes from
 *   phase 1 included.
 *
 * - **Phase 1's statements, kept.** The handle and the name, a new code, a
 *   wrong guess and the confirmation are written with the four statements
 *   phase 1 used (packages/db/src/permanence.test.ts, `onboard`): the same
 *   columns, and the same `where` (`id = ? and onboarded_at is null`; the
 *   count of a wrong guess goes by the id alone). Since migration 0019 the
 *   handle's statement also writes when it was saved, the code's the
 *   waiting address's MAC, and the confirmation the address's MAC and
 *   epoch, clearing the waiting one's. No table is added, and the app's
 *   role (bench_app) is granted what they need.
 * - **The terms come first.** A handle is only taken from a member who
 *   accepted the current terms. An acceptance is one row per member and
 *   version, only ever added: the database refuses to change or remove one
 *   (migration 0011), so nothing here tries. Only the current version can
 *   be accepted.
 * - **A code is six digits, lasts 10 minutes and takes five wrong guesses.**
 *   Only its keyed hash is stored (`emailCodeHash`), bound to the member and
 *   to the address it was mailed to. After the fifth wrong guess the right
 *   code no longer counts: a new one has to be asked for. One code a minute
 *   at the most.
 * - **One member's sign-up goes one step at a time.** Every step locks the
 *   member's row for its transaction. So five wrong guesses are five,
 *   however many arrive at once; a right code is never counted as a wrong
 *   one; and two confirmations at once finish the sign-up once.
 * - **A refusal changes nothing.** What can be checked is checked before
 *   anything is written. Three refusals come after a write, and say so
 *   below: a wrong guess is counted; an address that turns out to be
 *   another member's ends its code; and when a mail didn't go out, the
 *   handle and the name stay saved and only the code is taken back.
 * - **Whether an address is another member's is not looked at when a code
 *   is asked for,** and so not said: the answer, the mail and what is
 *   written are the same either way. Only whoever reads that mailbox learns
 *   it, after entering the right code: the unique index on the confirmed
 *   addresses refuses then (`users_email_lower_unique`, which takes
 *   addresses that differ only in their case for one).
 * - **A mail that didn't go out leaves no code behind,** so the member can
 *   ask again at once.
 * - **No wallet is read here,** and nothing leaves this module that names
 *   another member.
 *
 * A refusal is an `OnboardingError`: a code for the page, a status, and a
 * sentence for the member. Whatever else fails is passed on without the
 * database's own words: drizzle writes a failed statement's parameters into
 * its message, and here those are an email address, a handle, a code's hash
 * and the member's id, which must not travel into a log.
 */

/** How long a code can be entered. The mail says "expires in 10 minutes". */
export const EMAIL_CODE_TTL_MS = 10 * 60_000;
/** One code a minute at the most. */
export const EMAIL_CODE_RESEND_MS = 60_000;
/** Wrong guesses per code. */
export const EMAIL_CODE_MAX_ATTEMPTS = 5;
/** How long a sign-up that never confirmed its email holds the handle it saved. */
export const HANDLE_HOLD_MS = 7 * 24 * 60 * 60 * 1000;

/** Why a step of signing up was refused: a code for the page, and a sentence for the member. */
export class OnboardingError extends Error {
  constructor(
    readonly code: OnboardingErrorCode,
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "OnboardingError";
  }
}

/** Every refusal of this module, each made in one place. */
const refusal = {
  /** The session names a member the database doesn't have. */
  signedOut: () => new OnboardingError("signed_out", 401, "Sign in first"),
  termsChanged: () =>
    new OnboardingError(
      "terms_changed",
      409,
      "Bench's terms have changed. Read them again before you accept."
    ),
  termsNotAccepted: () =>
    new OnboardingError(
      "terms_not_accepted",
      403,
      "Accept Bench's terms first"
    ),
  alreadySetUp: () =>
    new OnboardingError(
      "already_set_up",
      409,
      "You have already finished signing up"
    ),
  invalidHandle: () =>
    new OnboardingError("invalid_handle", 400, BENCH_HANDLE_RULE),
  invalidName: () =>
    new OnboardingError("invalid_name", 400, DISPLAY_NAME_RULE),
  invalidEmail: () => new OnboardingError("invalid_email", 400, EMAIL_RULE),
  handleTaken: () =>
    new OnboardingError(
      "handle_taken",
      409,
      "That handle is taken. Choose another."
    ),
  /** A handle that reads as a held one: refused as taken, said as what it is. */
  handleLookalike: () =>
    new OnboardingError(
      "handle_taken",
      409,
      "That handle reads like one that is taken. Choose another."
    ),
  codeJustSent: (retryAfterSeconds: number) =>
    new OnboardingError(
      "code_just_sent",
      429,
      `A code was just sent. You can ask for another in ${retryAfterSeconds} ${
        retryAfterSeconds === 1 ? "second" : "seconds"
      }.`,
      retryAfterSeconds
    ),
  mailUnavailable: () =>
    new OnboardingError(
      "mail_unavailable",
      503,
      "The mail with your code couldn't be sent. Please try again."
    ),
  notACode: () =>
    new OnboardingError(
      "bad_request",
      400,
      "Enter the six-digit code from the mail"
    ),
  noCode: () =>
    new OnboardingError(
      "no_code",
      409,
      "There is no code waiting. Ask for a new one."
    ),
  codeExpired: () =>
    new OnboardingError(
      "code_expired",
      410,
      "That code has expired. Ask for a new one."
    ),
  tooManyAttempts: () =>
    new OnboardingError(
      "too_many_attempts",
      429,
      "Too many wrong tries. Ask for a new code."
    ),
  wrongCode: () =>
    new OnboardingError(
      "wrong_code",
      400,
      "That code isn't right. Check the mail and try again."
    ),
  emailTaken: () =>
    new OnboardingError(
      "email_taken",
      409,
      "That email address is already used on Bench. Use another one."
    ),
  passkeyNeeded: () =>
    new OnboardingError(
      "passkey_needed",
      403,
      "Approve the address with your passkey, then try again. Without a passkey yet, sign out and sign in with X again first: it is made then."
    ),
  wrongPasskey: () =>
    new OnboardingError(
      "wrong_passkey",
      401,
      "That passkey isn't yours on Bench, or it didn't sign. Try again with your passkey."
    ),
};

/**
 * A passkey's refusal of the address, by its code (passkey-flows.ts:
 * checkEmailApproval), as the sign-up answers it.
 */
export function passkeyApprovalRefusal(code: string): OnboardingError {
  if (code === "wrong_passkey") return refusal.wrongPasskey();
  return refusal.passkeyNeeded();
}

/** A new code: six digits, each as likely as any other, leading zeros kept. */
export function newEmailCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

/**
 * What is stored of an email code: its keyed hash, under a subkey of its own
 * (passkey-crypto.ts: keyedHash; the second review's H-31), so a read of the
 * database doesn't give the code; bound to the member it was mailed for
 * (the passkey review's finding 8), so one code gives another hash on every
 * member's row, and the codes someone mailed to accounts of their own tell
 * nothing of anyone else's; and bound to the address it was mailed to, as
 * written beside it in `pending_email` (the follow-up round's 02-1), so a
 * code confirms that address and no other: one a writer of the database
 * puts in its place after the code went out confirms nothing. The code
 * itself is never stored.
 */
export function emailCodeHash(
  memberId: string,
  address: string,
  code: string
): string {
  return keyedHash(
    "bench-code-hash-v1",
    JSON.stringify(["email", memberId.toLowerCase(), address, code])
  );
}

/**
 * Whether `code` is the one whose hash is stored on `memberId`'s row for
 * `address`, the address waiting there as it is stored, in the same time
 * whether or not it is. Only a keyed hash made for this member and this
 * address counts. A plain SHA-256, as phase 1 and phase 2 before migration
 * 0018 stored codes, is nobody's code any more (02-1: a writer with a copy
 * of the member's session would plant one of a code of its own); nor is a
 * stored text of any other form.
 */
export function emailCodeMatches(
  stored: string,
  memberId: string,
  address: string,
  code: string
): boolean {
  return (
    stored.startsWith(KEYED_HASH_PREFIX) &&
    sameText(stored, emailCodeHash(memberId, address, code))
  );
}

/** users.id is a uuid: anything else names no member, and never reaches Postgres as one. */
export const isMemberId = (memberId: unknown): memberId is string =>
  typeof memberId === "string" && MEMBER_ID.test(memberId);

export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];
/** The database, or a transaction on it: whichever a read goes through. */
type Reader = Pick<Database, "select">;

/** What Postgres says of a statement it refused, as postgres.js names it. */
type Refused = { code?: unknown; constraint_name?: unknown };

/**
 * Whether an error is Postgres refusing a statement over the constraint (or
 * the unique index) `constraint`, with the error code `code`: the error
 * itself, or the one behind it (drizzle wraps what postgres.js throws).
 */
export function refusedOver(
  error: unknown,
  code: string,
  constraint: string
): boolean {
  for (let at = error, depth = 0; at && depth < 5; depth++) {
    const refused = at as Refused;
    if (refused.code === code && refused.constraint_name === constraint)
      return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/** Postgres' code for a second row with a unique value, and for a row that points at none. */
export const UNIQUE = "23505";
const FOREIGN_KEY = "23503";

/**
 * Runs what a step does in the database. A refusal passes as it is.
 * Whatever else fails is passed on as a short error with Postgres' or the
 * driver's error code alone: the database's own message would carry the
 * statement's parameters (see above).
 */
async function inDatabase<Result>(run: () => Promise<Result>): Promise<Result> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OnboardingError) throw error;
    const failed = error as { code?: unknown; cause?: { code?: unknown } };
    const code = failed?.cause?.code ?? failed?.code;
    throw new Error(
      typeof code === "string" && /^[0-9A-Z_]{1,40}$/.test(code)
        ? `onboarding: the database failed (${code})`
        : "onboarding: the database failed"
    );
  }
}

/** Whether `memberId` accepted `version` of the terms, read through `reader`. */
async function accepted(
  reader: Reader,
  memberId: string,
  version: string
): Promise<boolean> {
  const [row] = await reader
    .select({ version: termsAcceptances.version })
    .from(termsAcceptances)
    .where(
      and(
        eq(termsAcceptances.userId, memberId),
        eq(termsAcceptances.version, version)
      )
    )
    .limit(1);
  return Boolean(row);
}

/** Whether a member accepted this version of Bench's terms. */
export async function hasAcceptedTerms(
  memberId: string,
  version: string,
  database: Database = db
): Promise<boolean> {
  if (!isMemberId(memberId)) return false;
  return inDatabase(() => accepted(database, memberId, version));
}

/**
 * Records that a member accepted the terms: one row per member and version.
 * Accepting twice is not an error and changes nothing: the first
 * acceptance, with its time, stays.
 *
 * Only the current version can be accepted (`terms_changed` otherwise): a
 * row is never removed, so none is written for a text the member wasn't
 * shown.
 */
export async function acceptTerms(
  memberId: string,
  version: string,
  database: Database = db
): Promise<void> {
  if (version !== TERMS_VERSION) throw refusal.termsChanged();
  if (!isMemberId(memberId)) throw refusal.signedOut();
  await inDatabase(async () => {
    try {
      await database
        .insert(termsAcceptances)
        .values({ userId: memberId, version })
        .onConflictDoNothing();
    } catch (error) {
      if (
        refusedOver(error, FOREIGN_KEY, "terms_acceptances_user_id_users_id_fk")
      )
        throw refusal.signedOut();
      throw error;
    }
  });
}

/** The columns of a member's row that say whether a code is waiting. */
type CodeColumns = {
  pendingEmail: string | null;
  emailCodeExpiresAt: Date | null;
  emailCodeSentAt: Date | null;
};

/**
 * The code a member's row holds: the address it went to, when it expires
 * and from when another may be asked for. null if the row holds none.
 * `hasHash` says whether the row has a code's hash, which a reader that
 * only reports doesn't need to see.
 */
export function codeOf(
  row: CodeColumns,
  hasHash: boolean
): { email: string; expiresAt: number; resendAt: number } | null {
  if (row.pendingEmail === null || !hasHash || row.emailCodeExpiresAt === null)
    return null;
  return {
    email: row.pendingEmail,
    expiresAt: row.emailCodeExpiresAt.getTime(),
    // A code without the time it was sent holds nobody up.
    resendAt: (row.emailCodeSentAt?.getTime() ?? 0) + EMAIL_CODE_RESEND_MS,
  };
}

/**
 * The code a member's own page is told of (`codeOf`), only where Bench wrote
 * its address there with the code it mailed (proven-email.ts:
 * waitingAddress; the re-check round's T-02-1-V1). An address a writer of
 * the database put in `pending_email` is no code waiting: the page neither
 * names it nor sends it a new code. What confirms a code is its hash, bound
 * to the address it was mailed to (02-1): this is what is shown.
 */
export function shownCode(
  memberId: string,
  row: CodeColumns & WaitingColumns,
  hasHash: boolean
): ReturnType<typeof codeOf> {
  const code = codeOf(row, hasHash);
  return code !== null && waitingAddress(memberId, row) !== null ? code : null;
}

/**
 * Where a member stands with signing up, for their own browser: written out
 * field by field, so nothing else of their row can follow. null if there is
 * no such member. A code that has expired is no code, and neither is one
 * whose address Bench didn't write (`shownCode`).
 */
export async function onboardingState(
  memberId: string,
  now: Date,
  database: Database = db
): Promise<OnboardingState | null> {
  if (!isMemberId(memberId)) return null;
  const row = await inDatabase(async () => {
    const [found] = await database
      .select({
        onboardedAt: users.onboardedAt,
        benchHandle: users.benchHandle,
        name: users.name,
        xHandle: users.xHandle,
        xName: users.xName,
        pendingEmail: users.pendingEmail,
        // Whether there is a hash, not the hash: this answer is for a page.
        hasCodeHash: sql<boolean>`${users.emailCodeHash} is not null`,
        emailCodeExpiresAt: users.emailCodeExpiresAt,
        emailCodeSentAt: users.emailCodeSentAt,
        pendingEmailMac: users.pendingEmailMac,
        // The member's acceptance of the current terms, if there is one: at
        // most one row, since a member accepts a version once.
        termsAcceptedAt: termsAcceptances.acceptedAt,
      })
      .from(users)
      .leftJoin(
        termsAcceptances,
        and(
          eq(termsAcceptances.userId, users.id),
          eq(termsAcceptances.version, TERMS_VERSION)
        )
      )
      .where(eq(users.id, memberId))
      .limit(1);
    return found;
  });
  if (!row) return null;

  const onboarded = row.onboardedAt !== null;
  const code = onboarded
    ? null
    : shownCode(memberId, row, row.hasCodeHash === true);
  const waiting = code !== null && code.expiresAt > now.getTime() ? code : null;
  return {
    terms: { version: TERMS_VERSION, accepted: row.termsAcceptedAt !== null },
    onboarded,
    profile: {
      benchHandle: row.benchHandle,
      name: row.name,
      xHandle: row.xHandle,
      xName: row.xName,
    },
    pendingEmail: waiting ? waiting.email : null,
    // Rounded to the safe side: a page stops taking the code no later than
    // Bench does, and offers another no earlier than Bench sends one.
    codeExpiresAt: waiting ? Math.floor(waiting.expiresAt / 1000) : null,
    resendAt: waiting ? Math.ceil(waiting.resendAt / 1000) : null,
  };
}

/**
 * The member's row, locked until the transaction ends: whatever else is
 * signing this member up waits here, and then reads what this step left.
 *
 * Not FOR UPDATE, as Settings' email change doesn't (account-settings.ts):
 * that would also hold up the key checks of rows that name the member. The
 * email step takes the member's passkeys lock after this one
 * (passkey-flows.ts: checkEmailApproval), and a passkey added in Settings
 * at the same moment holds that lock while its row's key check waits here:
 * the two would wait on each other, and Postgres would end one of them.
 */
async function lockedMember(tx: Transaction, memberId: string) {
  const [member] = await tx
    .select({
      onboardedAt: users.onboardedAt,
      benchHandle: users.benchHandle,
      // The address's epoch, which the confirmation moves on (proven-email.ts).
      emailEpoch: users.emailEpoch,
      pendingEmail: users.pendingEmail,
      emailCodeHash: users.emailCodeHash,
      emailCodeExpiresAt: users.emailCodeExpiresAt,
      emailCodeSentAt: users.emailCodeSentAt,
      emailCodeAttempts: users.emailCodeAttempts,
    })
    .from(users)
    .where(eq(users.id, memberId))
    .for("no key update")
    .limit(1);
  return member;
}

/** A member's row without a code: what a mail that didn't go out, and an address that is taken, leave. */
export const withoutCode = (now: Date) => ({
  pendingEmail: null,
  pendingEmailMac: null,
  emailCodeHash: null,
  emailCodeExpiresAt: null,
  emailCodeSentAt: null,
  emailCodeAttempts: 0,
  updatedAt: now,
});

/** The sign-up's fields as the rules keep them (startSignUp, and a first passkey's sign-up at sign-in). */
export type SignUpFields = { benchHandle: string; name: string; email: string };

/**
 * The sign-up's fields checked and kept as the rules give them. Throws an
 * `OnboardingError` for a field that isn't one (`invalid_handle`,
 * `invalid_name`, `invalid_email`) and for a handle that is one of Bench's
 * own words (`handle_taken`), before any database is asked.
 */
export function signUpFields(input: SignUpFields): SignUpFields {
  const benchHandle = benchHandleOf(input.benchHandle);
  if (benchHandle === null) throw refusal.invalidHandle();
  const name = displayNameOf(input.name);
  if (name === null) throw refusal.invalidName();
  const email = emailOf(input.email);
  if (email === null) throw refusal.invalidEmail();
  // One of Bench's own words is nobody's: answered as a handle that is
  // another member's, before the database is asked.
  if (isReservedBenchHandle(benchHandle)) throw refusal.handleTaken();
  return { benchHandle, name, email };
}

/**
 * The sign-up's form as a first passkey brings it at sign-in
 * (passkey-flows.ts: finishWithFirstPasskey; since 2026-11-30): the terms'
 * version the browser accepted before signing in must be the current one
 * (`terms_changed` otherwise), and the fields are checked as signUpFields
 * checks them.
 */
export function firstPasskeySignUp(
  input: SignUpFields & { termsVersion: string }
): SignUpFields {
  if (input.termsVersion !== TERMS_VERSION) throw refusal.termsChanged();
  return signUpFields(input);
}

/**
 * The sign-up's checks and writes, in a transaction the caller holds:
 * startSignUp's own, or a first passkey's at sign-in
 * (passkey-flows.ts: finishWithFirstPasskey). Saves the Bench handle and the
 * display name, and writes the code (`hash`, made for `fields.email`).
 *
 * Throws an `OnboardingError` for a refusal that comes before `approve`
 * (startSignUp lists them): nothing of the sign-up is written, and the
 * caller's transaction should end without it. Returns one that comes after
 * it, which the caller commits (startSignUp: so the approval's challenge
 * stays taken), or null once the handle, the name and the code are written.
 */
export async function writeSignUp(
  tx: Transaction,
  memberId: string,
  fields: SignUpFields,
  written: { now: Date; hash: string },
  approve: (tx: Transaction, address: string) => Promise<void>
): Promise<OnboardingError | null> {
  const { benchHandle, name, email } = fields;
  const { now, hash } = written;
  const member = await lockedMember(tx, memberId);
  if (!member) throw refusal.signedOut();
  if (!(await accepted(tx, memberId, TERMS_VERSION)))
    throw refusal.termsNotAccepted();
  if (member.onboardedAt) throw refusal.alreadySetUp();

  // Handles are stored lowercase; compared without their case all the
  // same. Every other member's handle that is this one, or reads as it.
  const holders = await tx
    .select({
      id: users.id,
      benchHandle: users.benchHandle,
      onboardedAt: users.onboardedAt,
      heldSince:
        sql<Date>`coalesce(${users.benchHandleAt}, ${users.updatedAt})`.mapWith(
          (value: string | Date) => new Date(value)
        ),
    })
    .from(users)
    .where(
      and(
        or(
          sql`lower(${users.benchHandle}) = ${benchHandle}`,
          eq(users.benchHandleReadsAs, handleReadsAs(benchHandle))
        ),
        ne(users.id, memberId)
      )
    );
  // A finished member's handle is theirs for good; an unfinished
  // sign-up's for 7 days after it saved it. One's own saved handle,
  // sent again, is kept, whatever reads like it (phase 1 may have left
  // such pairs).
  const held = (holder: (typeof holders)[number]) =>
    holder.onboardedAt !== null ||
    holder.heldSince.getTime() + HANDLE_HOLD_MS > now.getTime();
  const own = member.benchHandle?.toLowerCase() === benchHandle;
  for (const holder of holders) {
    const same = holder.benchHandle?.toLowerCase() === benchHandle;
    if (held(holder) && (same || !own))
      throw same ? refusal.handleTaken() : refusal.handleLookalike();
  }
  const stale = holders.filter(
    (holder) => holder.benchHandle?.toLowerCase() === benchHandle
  );

  const last = codeOf(member, member.emailCodeHash !== null);
  if (last && last.expiresAt > now.getTime()) {
    const wait = last.resendAt - now.getTime();
    if (wait > 0) throw refusal.codeJustSent(Math.ceil(wait / 1000));
  }

  // Every check that needs no passkey comes before: a refusal from here
  // on keeps the approval's challenge taken.
  try {
    await approve(tx, email);
  } catch (error) {
    if (error instanceof OnboardingError) return error;
    throw error;
  }

  try {
    // In a transaction of its own inside this one (a savepoint): a
    // handle taken meanwhile leaves the approval's challenge taken.
    await tx.transaction(async (attempt) => {
      // Freed: an unfinished sign-up held it more than 7 days.
      for (const holder of stale)
        await attempt
          .update(users)
          .set({ benchHandle: null, benchHandleAt: null })
          .where(
            and(
              eq(users.id, holder.id),
              isNull(users.onboardedAt),
              sql`lower(${users.benchHandle}) = ${benchHandle}`
            )
          );
      await attempt
        .update(users)
        .set({ benchHandle, benchHandleAt: now, name, updatedAt: now })
        .where(and(eq(users.id, memberId), isNull(users.onboardedAt)));
    });
  } catch (error) {
    // Someone took the handle between the look above and here.
    if (refusedOver(error, UNIQUE, "users_bench_handle_unique"))
      return refusal.handleTaken();
    throw error;
  }
  await tx
    .update(users)
    .set({
      pendingEmail: email,
      // Bench's own: only an address written with it is shown, or sent
      // a new code (T-02-1-V1).
      pendingEmailMac: pendingEmailMacOf(memberId, email, now),
      emailCodeHash: hash,
      emailCodeExpiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
      emailCodeSentAt: now,
      emailCodeAttempts: 0,
      updatedAt: now,
    })
    .where(and(eq(users.id, memberId), isNull(users.onboardedAt)));
  return null;
}

/**
 * Mails the sign-up's code, after the transaction that wrote it: a slow mail
 * must not hold a database connection, or the member's row. Answers whether
 * it went out; if it didn't, the code this call wrote is taken back (never a
 * newer one, whose mail went out), and the handle and the name stay saved.
 */
export async function mailSignUpCode(
  memberId: string,
  email: string,
  code: string,
  written: { now: Date; hash: string },
  send: (mail: Mail) => Promise<boolean>,
  database: Database = db
): Promise<boolean> {
  let sent = false;
  try {
    sent = (await send(confirmationCodeMail({ to: email, code }))) === true;
  } catch {
    // A mailer never throws (mailer.ts). One that did sent nothing.
  }
  if (!sent)
    await inDatabase(() =>
      database
        .update(users)
        .set(withoutCode(written.now))
        .where(
          and(
            eq(users.id, memberId),
            isNull(users.onboardedAt),
            eq(users.emailCodeHash, written.hash)
          )
        )
    );
  return sent;
}

/**
 * Saves the member's Bench handle and display name, and mails a new code to
 * `input.email`.
 *
 * Rejects with an `OnboardingError`, and then nothing was written: for a
 * field that isn't one (`invalid_handle`, `invalid_name`, `invalid_email`),
 * a member who hasn't accepted the current terms (`terms_not_accepted`) or
 * has finished signing up (`already_set_up`), a handle that is another
 * member's, or reads as one held or as one of Bench's own words
 * (`handle_taken`: one's own, sent again, is fine; one an unfinished
 * sign-up saved more than 7 days ago is freed and taken), and a code
 * that went out less than a minute ago and hasn't expired
 * (`code_just_sent`, with the seconds left). If the mail doesn't go out the
 * code is taken back and the refusal is `mail_unavailable`: the handle and
 * the name stay saved, and another code can be asked for at once.
 *
 * The address is approved by the member's passkey, as a change of
 * address in Settings is (`deps.approve`). Its refusals (`passkey_needed`,
 * `wrong_passkey`) come after the approval's challenge was
 * taken, and that stays taken: nothing else is written, and the
 * transaction is committed, so the same answer can't be tried again.
 *
 * Whether the address is another member's is not looked at (see above).
 */
export async function startSignUp(
  memberId: string,
  input: SignUpFields,
  deps: {
    now(): Date | Promise<Date>;
    newCode(): string;
    send(mail: Mail): Promise<boolean>;
    /**
     * The member's passkey approves exactly this address, in the sign-up's
     * own transaction (passkey-flows.ts: checkEmailApproval, by way of
     * onboarding-runtime.ts). Throws an OnboardingError when it doesn't
     * (`passkeyApprovalRefusal`).
     */
    approve(tx: Transaction, address: string): Promise<void>;
    /**
     * The handle, the name and the code are written: called once the
     * transaction is committed, before the code's mail is sent, whatever
     * then becomes of it. A replacement the approval stopped is mailed from
     * here.
     */
    written?(): void;
  },
  database: Database = db
): Promise<void> {
  // The caller has checked these: checked again, and kept as the rules give them.
  const fields = signUpFields(input);
  if (!isMemberId(memberId)) throw refusal.signedOut();

  const now = await deps.now();
  const code = deps.newCode();
  // A code that couldn't be typed in must never be mailed.
  if (emailCodeOf(code) !== code)
    throw new Error("onboarding: a code is six digits");
  // For the address it is mailed to, as written beside it (02-1).
  const hash = emailCodeHash(memberId, fields.email, code);

  const refused = await inDatabase(() =>
    database.transaction((tx) =>
      writeSignUp(tx, memberId, fields, { now, hash }, (tx, address) =>
        deps.approve(tx, address)
      )
    )
  );
  if (refused) throw refused;
  try {
    deps.written?.();
  } catch {
    // A notice never fails the sign-up: its step is written.
  }

  if (
    !(await mailSignUpCode(
      memberId,
      fields.email,
      code,
      { now, hash },
      deps.send,
      database
    ))
  )
    throw refusal.mailUnavailable();
}

/** How a confirmation ended, as its transaction hands it out: only then is a refusal thrown, so a wrong guess stays counted. */
type Confirmation =
  | "confirmed"
  | "signedOut"
  | "alreadySetUp"
  | "noCode"
  | "codeExpired"
  | "tooManyAttempts"
  | "wrongCode"
  | "emailTaken";

/**
 * Confirms the member's email address with the code from the mail, which
 * finishes signing up: the address is theirs, and they are onboarded.
 *
 * Rejects with an `OnboardingError`: for text that can't be a code
 * (`bad_request`, not counted), a member who has finished (`already_set_up`),
 * no code waiting (`no_code`), an expired one (`code_expired`), a code with
 * five wrong guesses against it (`too_many_attempts`: the right code no
 * longer counts), a wrong code (`wrong_code`, counted: also the right one
 * where the address waiting isn't the one it was mailed to, 02-1), and,
 * after the right code only, an address that is another member's
 * (`email_taken`: the code is ended, so another address can be entered at
 * once).
 */
export async function confirmSignUp(
  memberId: string,
  code: string,
  deps: { now(): Date | Promise<Date> },
  database: Database = db
): Promise<void> {
  const digits = emailCodeOf(code);
  if (digits === null) throw refusal.notACode();
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = await deps.now();

  const outcome = await inDatabase(() =>
    database.transaction(async (tx): Promise<Confirmation> => {
      const member = await lockedMember(tx, memberId);
      if (!member) return "signedOut";
      if (member.onboardedAt) return "alreadySetUp";
      const waiting = codeOf(member, member.emailCodeHash !== null);
      if (!waiting || member.emailCodeHash === null) return "noCode";
      if (waiting.expiresAt <= now.getTime()) return "codeExpired";
      if (member.emailCodeAttempts >= EMAIL_CODE_MAX_ATTEMPTS)
        return "tooManyAttempts";
      // Held against the address waiting as it is stored now: the code was
      // for the address it was mailed to, and for no other put there since
      // (02-1).
      if (
        !emailCodeMatches(member.emailCodeHash, memberId, waiting.email, digits)
      ) {
        await tx
          .update(users)
          .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
          .where(eq(users.id, memberId));
        return "wrongCode";
      }

      try {
        // In a transaction of its own inside this one (a savepoint): if the
        // unique index refuses the address, this one goes on and ends the code.
        const confirmed = await tx.transaction((attempt) =>
          attempt
            .update(users)
            .set({
              // Proven: Bench's own code confirmed it, at the address's next
              // epoch (proven-email.ts).
              ...confirmedAddress(
                memberId,
                waiting.email,
                now,
                member.emailEpoch
              ),
              onboardedAt: now,
              pendingEmail: null,
              pendingEmailMac: null,
              emailCodeHash: null,
              emailCodeExpiresAt: null,
              emailCodeAttempts: 0,
              updatedAt: now,
            })
            .where(and(eq(users.id, memberId), isNull(users.onboardedAt)))
            .returning({ id: users.id })
        );
        // No row: someone else finished it meanwhile.
        return confirmed.length === 1 ? "confirmed" : "alreadySetUp";
      } catch (error) {
        if (!refusedOver(error, UNIQUE, "users_email_lower_unique"))
          throw error;
        await tx
          .update(users)
          .set(withoutCode(now))
          .where(and(eq(users.id, memberId), isNull(users.onboardedAt)));
        return "emailTaken";
      }
    })
  );
  if (outcome !== "confirmed") throw refusal[outcome]();
}
