import "server-only";
import { users } from "@bench-network/db";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
} from "../onboarding/rules";
import type { AccountSettings, SettingsErrorCode } from "../settings/types";
import { db, type Database } from "./db";
import { confirmationCodeMail, type Mail } from "./mailer";
import { maskEmail, PasskeyFlowError } from "./passkey-flows";
import {
  codeOf,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_TTL_MS,
  emailCodeHash,
  emailCodeMatches,
  isMemberId,
  refusedOver,
  shownCode,
  UNIQUE,
  withoutCode,
  type Transaction,
} from "./onboarding";
import { sameText } from "./passkey-crypto";
import {
  confirmedAddress,
  emailUndoHash,
  NEW_ADDRESS_WAIT_MS,
  newAddressWaitsUntil,
  newUndoToken,
  noticeAddress,
  pendingEmailMacOf,
  provenEmail,
} from "./proven-email";
import { endMemberSessions, endOtherSessions } from "./session";

/**
 * A member's email address and display name, changed on the Settings page,
 * in Bench's database (docs/README__Bench.md, "5. Settings"): a new display
 * name is saved at once, and a new email address is confirmed with a
 * six-digit code sent to it. The Bench handle stays what was chosen at
 * sign-up: nothing here writes it.
 *
 * - **Only for a member who has finished signing up.** Every function
 *   refuses anyone else (`not_set_up`), and every statement that writes
 *   names `onboarded_at is not null`.
 * - **The sign-up and a change of address use the same columns, and never
 *   the same row.** A code's five columns (`pending_email`,
 *   `email_code_hash`, `email_code_expires_at`, `email_code_sent_at`,
 *   `email_code_attempts`) hold the sign-up's code while `onboarded_at` is
 *   empty, and onboarding.ts acts on such rows only. Once it is set they
 *   hold a change's code, and this module acts on such rows only. The
 *   sign-up's confirmation sets `onboarded_at` and ends its code in one
 *   statement, so no code is ever carried across: a sign-up's code can't be
 *   confirmed here, and a change's code can't be confirmed there. No table
 *   and no column is added.
 * - **A code is the sign-up's kind of code** (onboarding.ts, whose helpers
 *   and numbers these are): six digits, 10 minutes, five wrong guesses,
 *   only its keyed hash stored, bound to the member and to the address it
 *   was mailed to: an address a writer of the database puts in its place
 *   after the code went out confirms nothing (the follow-up round's 02-1).
 *   After the fifth wrong guess the right code no longer counts: a new one
 *   has to be asked for.
 * - **One code a minute at the most, and cancelling is no way around
 *   that.** A cancelled change loses its address and its code's hash, so
 *   nothing can be confirmed any more, and keeps the two times of its code:
 *   the minute goes on. Only a mail that didn't go out, and a code that was
 *   entered right, leave nothing to wait for.
 * - **The confirmed address stays the member's until the new one is
 *   confirmed.** The new one waits in `pending_email`; with the right code
 *   it becomes `email`, in the statement that ends the code, with the MAC
 *   that makes it the member's proven address (proven-email.ts; the
 *   verification round's N-04 and R-H-08), at the address's next epoch (the
 *   follow-up round's F-R-H-08-V2). The address it replaced is handed back,
 *   proven or not, so the caller can tell that mailbox (F-R-H-08-V1), and,
 *   where Bench proved it at least 7 days before, with a link that changes
 *   it back for 7 days (R-H-08-V1; `undoEmailChange`), unless one sent for
 *   an earlier change still holds. One Bench never proved gets no link: the
 *   undo makes the address it gives back proven, and an address Bench never
 *   proved, phase 1's or one a writer of the database put there, mustn't be
 *   proven so. Nor does one proven less than 7 days ago (the re-check
 *   round's T-F-R-H-08-V1): a member who corrects a redirect at once would
 *   otherwise mail whoever made it a link that undoes the correction.
 * - **An address without a MAC can be confirmed again,** the same one too:
 *   phase 1's addresses, and every one confirmed before migration 0019, get
 *   no lost-passkey code until the member confirms them once more here. The
 *   member types it: the page is never sent an address on file Bench hasn't
 *   proven, only that there is one (`accountSettings`: `emailOnFile`), since
 *   a writer of the database could have put a look-alike there (the
 *   re-check round's T-02-1-V1). Nor is it sent an address a code waits at
 *   that Bench didn't write there with its code (onboarding.ts: shownCode).
 * - **One member's change goes one step at a time.** Every step locks the
 *   member's row for its transaction, as each step of the sign-up does. So
 *   five wrong guesses are five, however many arrive at once; a right code
 *   is never counted as a wrong one; and two confirmations at once change
 *   the address once, and hand the replaced address back once.
 * - **A refusal changes nothing.** What can be checked is checked before
 *   anything is written. Three refusals come after a write, and say so
 *   below: a wrong guess is counted; an address that turns out to be
 *   another member's ends the change; and when a mail didn't go out, its
 *   code is taken back.
 * - **Whether an address is another member's is not looked at when a code
 *   is asked for,** and so not said: the answer, the mail and what is
 *   written are the same either way. Only whoever reads that mailbox learns
 *   it, after entering the right code: the unique index on the confirmed
 *   addresses refuses then (`users_email_lower_unique`). The member's own
 *   confirmed address is theirs to know, and is said at once
 *   (`same_email`).
 * - **A mail that didn't go out leaves no code behind,** so the member can
 *   ask again at once.
 * - **No wallet is read here,** and nothing leaves this module that names
 *   another member.
 *
 * A refusal is a `SettingsError`: a code for the page, a status, and a
 * sentence for the member, the sign-up's own sentence where it refuses the
 * same thing. Whatever else fails is passed on without the database's own
 * words: drizzle writes a failed statement's parameters into its message,
 * and here those are an email address, a name, a code's hash and the
 * member's id, which must not travel into a log.
 */

/** Why a change of the settings was refused: a code for the page, and a sentence for the member. */
export class SettingsError extends Error {
  constructor(
    readonly code: SettingsErrorCode,
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "SettingsError";
  }
}

/** A passkey's refusal of an email change, as this module answers it. */
function passkeyRefusal(error: PasskeyFlowError): SettingsError {
  if (error.code === "wrong_passkey") return refusal.wrongPasskey();
  return refusal.passkeyNeeded();
}

/** Every refusal of this module, each made in one place. */
const refusal = {
  /** The session names a member the database doesn't have. */
  signedOut: () => new SettingsError("signed_out", 401, "Sign in first"),
  passkeyNeeded: () =>
    new SettingsError(
      "passkey_needed",
      403,
      "Approve the new address with your passkey, then try again. Without a passkey yet, sign out and sign in with X again first: it is made then."
    ),
  wrongPasskey: () =>
    new SettingsError(
      "wrong_passkey",
      401,
      "That passkey isn't yours on Bench, or it didn't sign. Try again with your passkey."
    ),
  undoExpired: () =>
    new SettingsError(
      "undo_expired",
      410,
      "This link doesn't change anything any more: it ran out, was used, or a later change replaced it. Sign in to Bench and look at your settings."
    ),
  notSetUp: () =>
    new SettingsError("not_set_up", 403, "Finish signing up first"),
  invalidName: () => new SettingsError("invalid_name", 400, DISPLAY_NAME_RULE),
  invalidEmail: () => new SettingsError("invalid_email", 400, EMAIL_RULE),
  sameEmail: () =>
    new SettingsError("same_email", 400, "That is already your email address"),
  nothingOnFile: () =>
    new SettingsError(
      "invalid_email",
      400,
      "No email address is on file to confirm. Enter yours."
    ),
  codeJustSent: (retryAfterSeconds: number) =>
    new SettingsError(
      "code_just_sent",
      429,
      `A code was just sent. You can ask for another in ${retryAfterSeconds} ${
        retryAfterSeconds === 1 ? "second" : "seconds"
      }.`,
      retryAfterSeconds
    ),
  mailUnavailable: () =>
    new SettingsError(
      "mail_unavailable",
      503,
      "The mail with your code couldn't be sent. Please try again."
    ),
  notACode: () =>
    new SettingsError(
      "bad_request",
      400,
      "Enter the six-digit code from the mail"
    ),
  noCode: () =>
    new SettingsError(
      "no_code",
      409,
      "There is no code waiting. Ask for a new one."
    ),
  codeExpired: () =>
    new SettingsError(
      "code_expired",
      410,
      "That code has expired. Ask for a new one."
    ),
  tooManyAttempts: () =>
    new SettingsError(
      "too_many_attempts",
      429,
      "Too many wrong tries. Ask for a new code."
    ),
  wrongCode: () =>
    new SettingsError(
      "wrong_code",
      400,
      "That code isn't right. Check the mail and try again."
    ),
  emailTaken: () =>
    new SettingsError(
      "email_taken",
      409,
      "That email address is already used on Bench. Use another one."
    ),
  noticeUnavailable: () =>
    new SettingsError(
      "notice_unavailable",
      503,
      "The mail to your current address couldn't be sent, so your address wasn't changed. Your code still works: please try again later."
    ),
  changedMeanwhile: () =>
    new SettingsError(
      "changed_meanwhile",
      409,
      "Your address changed meanwhile, so nothing was changed. Please try again."
    ),
};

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
    if (error instanceof SettingsError) throw error;
    const failed = error as { code?: unknown; cause?: { code?: unknown } };
    const code = failed?.cause?.code ?? failed?.code;
    throw new Error(
      typeof code === "string" && /^[0-9A-Z_]{1,40}$/.test(code)
        ? `account settings: the database failed (${code})`
        : "account settings: the database failed"
    );
  }
}

/**
 * A member's own settings, for their own browser: written out field by
 * field, so nothing else of their row can follow. null if there is no such
 * member. A code that has expired is no code, and neither is what a
 * cancelled change left, nor one whose address Bench didn't write there with
 * its code (onboarding.ts: shownCode).
 *
 * The address is the one Bench proved, and only that: an address on file
 * Bench hasn't proven may be a look-alike a writer of the database put
 * there, so the page is told only that there is one (`emailOnFile`), and
 * the member types the address they confirm (the re-check round's
 * T-02-1-V1).
 *
 * Rejects with `not_set_up` for a member who hasn't finished signing up:
 * the code their row may hold is the sign-up's, and is not shown here.
 */
export async function accountSettings(
  memberId: string,
  now: Date,
  database: Database = db
): Promise<AccountSettings | null> {
  if (!isMemberId(memberId)) return null;
  const row = await inDatabase(async () => {
    const [found] = await database
      .select({
        onboardedAt: users.onboardedAt,
        benchHandle: users.benchHandle,
        name: users.name,
        email: users.email,
        emailVerifiedAt: users.emailVerifiedAt,
        emailMac: users.emailMac,
        emailEpoch: users.emailEpoch,
        pendingEmail: users.pendingEmail,
        // Whether there is a hash, not the hash: this answer is for a page.
        hasCodeHash: sql<boolean>`${users.emailCodeHash} is not null`,
        emailCodeExpiresAt: users.emailCodeExpiresAt,
        emailCodeSentAt: users.emailCodeSentAt,
        pendingEmailMac: users.pendingEmailMac,
      })
      .from(users)
      .where(eq(users.id, memberId))
      .limit(1);
    return found;
  });
  if (!row) return null;
  if (row.onboardedAt === null) throw refusal.notSetUp();

  const proven = provenEmail(memberId, row);
  const code = shownCode(memberId, row, row.hasCodeHash === true);
  const waiting = code !== null && code.expiresAt > now.getTime() ? code : null;
  const newUntil = newAddressWaitsUntil(memberId, row, now);
  return {
    benchHandle: row.benchHandle,
    name: row.name,
    // Never an address Bench didn't prove: the page shows this one, and
    // fills nothing in with any other (T-02-1-V1).
    email: proven,
    emailProven: proven !== null,
    emailOnFile: proven === null && Boolean(row.email),
    // Partly hidden: the member confirms it with a code sent to it (UI round 10).
    emailOnFileMasked:
      proven === null && row.email ? maskEmail(row.email) : null,
    emailNewUntil: newUntil ? Math.ceil(newUntil.getTime() / 1000) : null,
    pendingEmail: waiting ? waiting.email : null,
    // Rounded to the safe side: a page stops taking the code no later than
    // Bench does, and offers another no earlier than Bench sends one.
    codeExpiresAt: waiting ? Math.floor(waiting.expiresAt / 1000) : null,
    resendAt: waiting ? Math.ceil(waiting.resendAt / 1000) : null,
  };
}

/**
 * Whether a member who has finished signing up has no address Bench proved
 * (an address on file from before, or none): the page asks them to confirm
 * one before anything else (since 2026-11-30, the user: "Everybody who signs
 * in should have to have their email confirmed"). False for anyone else.
 */
export async function emailToConfirm(
  memberId: string,
  database: Database = db
): Promise<boolean> {
  if (!isMemberId(memberId)) return false;
  const [row] = await database
    .select({
      onboardedAt: users.onboardedAt,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      emailMac: users.emailMac,
      emailEpoch: users.emailEpoch,
    })
    .from(users)
    .where(eq(users.id, memberId))
    .limit(1);
  return Boolean(row?.onboardedAt) && provenEmail(memberId, row!) === null;
}

/** What this module reads of a member's row. */
const MEMBER_COLUMNS = {
  onboardedAt: users.onboardedAt,
  email: users.email,
  emailVerifiedAt: users.emailVerifiedAt,
  emailMac: users.emailMac,
  emailEpoch: users.emailEpoch,
  emailUndoAddress: users.emailUndoAddress,
  emailUndoHash: users.emailUndoHash,
  emailUndoUntil: users.emailUndoUntil,
  pendingEmail: users.pendingEmail,
  emailCodeHash: users.emailCodeHash,
  emailCodeExpiresAt: users.emailCodeExpiresAt,
  emailCodeSentAt: users.emailCodeSentAt,
  emailCodeAttempts: users.emailCodeAttempts,
};

/**
 * The member's row, locked until the transaction ends: whatever else is
 * changing this member's settings, or signing them up, waits here, and then
 * reads what this step left.
 */
async function lockedMember(tx: Transaction, memberId: string) {
  const [member] = await tx
    .select(MEMBER_COLUMNS)
    .from(users)
    .where(eq(users.id, memberId))
    // Not FOR UPDATE: that would also hold up the key checks of rows that
    // name the member (a passkey added meanwhile), and two changes could
    // then wait on each other. Two steps of one member still go one by one.
    .for("no key update")
    .limit(1);
  return member;
}

/** A member who has finished signing up, by their id: the only rows this module writes. */
const setUpMember = (memberId: string) =>
  and(eq(users.id, memberId), isNotNull(users.onboardedAt));

/**
 * Saves a new display name, as `displayNameOf` keeps it
 * (app/lib/onboarding/rules.ts), at once. The Bench handle is not touched.
 *
 * Rejects with a `SettingsError`, and then nothing was written: for a name
 * that isn't one (`invalid_name`) and a member who hasn't finished signing
 * up (`not_set_up`).
 */
export async function changeDisplayName(
  memberId: string,
  name: string,
  deps: { now(): Date | Promise<Date> },
  database: Database = db
): Promise<void> {
  // The caller has checked it: checked again, and kept as the rule gives it.
  const kept = displayNameOf(name);
  if (kept === null) throw refusal.invalidName();
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = await deps.now();

  await inDatabase(() =>
    database.transaction(async (tx) => {
      const member = await lockedMember(tx, memberId);
      if (!member) throw refusal.signedOut();
      if (!member.onboardedAt) throw refusal.notSetUp();
      await tx
        .update(users)
        .set({ name: kept, updatedAt: now })
        .where(setUpMember(memberId));
    })
  );
}

/**
 * Starts a change of the member's email address: stores `email` as the
 * address that is waited for, with a new code's hash, and mails the code to
 * it. The member's confirmed address stays as it is.
 *
 * Rejects with a `SettingsError`, and then nothing was written: for an
 * address that isn't one (`invalid_email`), a member who hasn't finished
 * signing up (`not_set_up`), the address the member has proven already,
 * however it is capitalized (`same_email`: waiting wouldn't make it another
 * one, so it is said first; one without a MAC can be confirmed again), and
 * a code that went out less than a minute
 * ago and hasn't run out (`code_just_sent`, with the seconds left), whether
 * it still waits or its change was cancelled. If the mail doesn't go out
 * the code is taken back and the refusal is `mail_unavailable`: another
 * code can be asked for at once.
 *
 * A passkey's refusal (`wrong_passkey`, `passkey_needed`)
 * comes after the approval's challenge was taken, and that stays taken:
 * the change's transaction is committed with nothing else in it, so the
 * same answer can't be tried again (the second review's H-30).
 *
 * Whether the address is another member's is not looked at (see above).
 */
export async function startEmailChange(
  memberId: string,
  email: string,
  deps: {
    now(): Date | Promise<Date>;
    newCode(): string;
    send(mail: Mail): Promise<boolean>;
    /**
     * The member's passkey approves exactly this address, in the change's
     * own transaction (passkey-flows.ts: checkEmailApproval): the email is
     * the way back after a lost passkey, so a Bench session alone mustn't
     * redirect it. Throws a PasskeyFlowError when it doesn't.
     */
    approve(tx: Transaction, address: string): Promise<void>;
    /**
     * The change is written: called once its transaction is committed,
     * before the code's mail is sent, whatever then becomes of it. A
     * replacement the approval stopped is mailed from here (H-30).
     */
    written?(): void;
  },
  database: Database = db
): Promise<void> {
  // The caller has checked it: checked again, and kept as the rule gives it.
  const address = emailOf(email);
  if (address === null) throw refusal.invalidEmail();
  if (!isMemberId(memberId)) throw refusal.signedOut();

  const now = await deps.now();
  const code = deps.newCode();
  // A code that couldn't be typed in must never be mailed.
  if (emailCodeOf(code) !== code)
    throw new Error("account settings: a code is six digits");
  // For the address it is mailed to, as written beside it (02-1).
  const hash = emailCodeHash(memberId, address, code);

  const refused = await inDatabase(() =>
    database.transaction(async (tx): Promise<SettingsError | null> => {
      const member = await lockedMember(tx, memberId);
      if (!member) throw refusal.signedOut();
      if (!member.onboardedAt) throw refusal.notSetUp();
      // Compared without their case: the unique index, too, takes addresses
      // that differ only in it for one. One Bench's code never confirmed (no
      // MAC: phase 1's, or one from before migration 0019) is confirmed again.
      const proven = provenEmail(memberId, member);
      if (proven !== null && proven.toLowerCase() === address.toLowerCase())
        throw refusal.sameEmail();

      // The times of the last code, which a cancelled change keeps: only
      // while that code could still have been entered does it hold the
      // next one up. One without the time it was sent holds nobody up.
      // Before the approval: a refusal after it would hand its challenge
      // back, for the same answer to be used again.
      if (
        member.emailCodeExpiresAt !== null &&
        member.emailCodeExpiresAt.getTime() > now.getTime()
      ) {
        const wait =
          (member.emailCodeSentAt?.getTime() ?? 0) +
          EMAIL_CODE_RESEND_MS -
          now.getTime();
        if (wait > 0) throw refusal.codeJustSent(Math.ceil(wait / 1000));
      }

      try {
        await deps.approve(tx, address);
      } catch (error) {
        // Returned, not thrown: the challenge it took stays taken.
        if (error instanceof PasskeyFlowError) return passkeyRefusal(error);
        throw error;
      }

      await tx
        .update(users)
        .set({
          pendingEmail: address,
          // Bench's own: only an address written with it is shown, or sent
          // a new code (T-02-1-V1).
          pendingEmailMac: pendingEmailMacOf(memberId, address, now),
          emailCodeHash: hash,
          emailCodeExpiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
          emailCodeSentAt: now,
          emailCodeAttempts: 0,
          updatedAt: now,
        })
        .where(setUpMember(memberId));
      return null;
    })
  );
  if (refused) throw refused;
  try {
    deps.written?.();
  } catch {
    // A notice never fails the change: it is written.
  }

  // After the transaction: a slow mail must not hold a database connection,
  // or the member's row.
  let sent = false;
  try {
    sent =
      (await deps.send(confirmationCodeMail({ to: address, code }))) === true;
  } catch {
    // A mailer never throws (mailer.ts). One that did sent nothing.
  }
  if (!sent) {
    // Only the code this call wrote: by its hash, or, if its change was
    // cancelled meanwhile and the hash is gone, by the moment it was sent.
    // Never a newer one, whose mail went out.
    await inDatabase(() =>
      database
        .update(users)
        .set(withoutCode(now))
        .where(
          and(
            setUpMember(memberId),
            or(
              eq(users.emailCodeHash, hash),
              and(isNull(users.emailCodeHash), eq(users.emailCodeSentAt, now))
            )
          )
        )
    );
    throw refusal.mailUnavailable();
  }
}

/**
 * Sends a code to the address on file that Bench never proved (phase 1's, or
 * one from before migration 0019), so the member confirms it without typing
 * it (since 2026-11-30, the user's decision, UI round 10: phase 1's database
 * was never touched, so the address on file is the member's, and every
 * member confirms theirs once, at their first sign-in). Stores it as the
 * address that is waited for, with a new code's hash, as a change does, and
 * mails the code to it. The address doesn't change, so no passkey approves
 * it: the approval guards a change of address (the second review's H-08),
 * and a session can only send this address's own mailbox a code. The code
 * then confirms it as a change's does (confirmEmailChange): proven, with no
 * notice and no undo link, since the address it confirms is the one on file.
 *
 * Rejects with a `SettingsError`, and then nothing was written: for a member
 * who hasn't finished signing up (`not_set_up`), one whose address is proven
 * already (`same_email`), one with no address on file, or one that isn't an
 * address by the rules (`invalid_email`), and a code that went out less than
 * a minute ago and hasn't run out (`code_just_sent`). If the mail doesn't go
 * out the code is taken back and the refusal is `mail_unavailable`.
 */
export async function startConfirmOnFile(
  memberId: string,
  deps: {
    now(): Date | Promise<Date>;
    newCode(): string;
    send(mail: Mail): Promise<boolean>;
  },
  database: Database = db
): Promise<void> {
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = await deps.now();
  const code = deps.newCode();
  // A code that couldn't be typed in must never be mailed.
  if (emailCodeOf(code) !== code)
    throw new Error("account settings: a code is six digits");

  const written = await inDatabase(() =>
    database.transaction(async (tx) => {
      const member = await lockedMember(tx, memberId);
      if (!member) throw refusal.signedOut();
      if (!member.onboardedAt) throw refusal.notSetUp();
      if (provenEmail(memberId, member) !== null) throw refusal.sameEmail();
      if (!member.email) throw refusal.nothingOnFile();
      const address = emailOf(member.email);
      if (address === null) throw refusal.invalidEmail();
      // As for a change: only while the last code could still be entered
      // does it hold the next one up.
      if (
        member.emailCodeExpiresAt !== null &&
        member.emailCodeExpiresAt.getTime() > now.getTime()
      ) {
        const wait =
          (member.emailCodeSentAt?.getTime() ?? 0) +
          EMAIL_CODE_RESEND_MS -
          now.getTime();
        if (wait > 0) throw refusal.codeJustSent(Math.ceil(wait / 1000));
      }
      // For the address it is mailed to, as written beside it (02-1).
      const hash = emailCodeHash(memberId, address, code);
      await tx
        .update(users)
        .set({
          pendingEmail: address,
          pendingEmailMac: pendingEmailMacOf(memberId, address, now),
          emailCodeHash: hash,
          emailCodeExpiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
          emailCodeSentAt: now,
          emailCodeAttempts: 0,
          updatedAt: now,
        })
        .where(setUpMember(memberId));
      return { address, hash };
    })
  );

  // After the transaction: a slow mail must not hold a database connection,
  // or the member's row.
  let sent = false;
  try {
    sent =
      (await deps.send(confirmationCodeMail({ to: written.address, code }))) ===
      true;
  } catch {
    // A mailer never throws (mailer.ts). One that did sent nothing.
  }
  if (!sent) {
    // Only the code this call wrote, never a newer one whose mail went out.
    await inDatabase(() =>
      database
        .update(users)
        .set(withoutCode(now))
        .where(
          and(setUpMember(memberId), eq(users.emailCodeHash, written.hash))
        )
    );
    throw refusal.mailUnavailable();
  }
}

/** The link that changes a confirmed change back, for the address it replaced: its token, mailed and never stored, and until when it holds. */
export type EmailUndo = { member: string; token: string; until: Date };

/** How a confirmation ended, as its transaction hands it out: only then is a refusal thrown, so a wrong guess stays counted. */
type Confirmation =
  | {
      ended: "confirmed";
      previousEmail: string | null;
      undo: EmailUndo | null;
    }
  | {
      ended:
        | "signedOut"
        | "notSetUp"
        | "noCode"
        | "codeExpired"
        | "tooManyAttempts"
        | "wrongCode"
        | "emailTaken"
        | "changedMeanwhile";
    };

/** A member's row as this module reads it. */
type MemberRow = NonNullable<Awaited<ReturnType<typeof lockedMember>>>;

/**
 * What a confirmation tells the address it replaces: that address, as on
 * file, proven or not (null if the member had none, or it is the new one),
 * and whether the undo link goes with it: only to one Bench proved, since
 * the undo makes the address it gives back proven, and not while a link of
 * an earlier change still holds, which stays the way back (R-H-08-V1,
 * F-R-H-08-V1). Nor to one Bench proved less than 7 days ago
 * (`newAddressWaitsUntil`; the re-check round's T-F-R-H-08-V1): an address
 * that came by a redirect minutes ago would otherwise get a link that undoes
 * the member's own correction, and an undone change's address, proven anew
 * by the undo, one that undoes the member's next change.
 */
function noticeOfChange(
  memberId: string,
  member: MemberRow,
  waitingEmail: string,
  now: Date
): { replaced: string | null; withUndo: boolean } {
  const previous = noticeAddress(memberId, member);
  const replaced =
    previous !== null && previous.toLowerCase() !== waitingEmail.toLowerCase()
      ? previous
      : null;
  const earlierUndo =
    member.emailUndoUntil !== null &&
    member.emailUndoUntil.getTime() > now.getTime();
  return {
    replaced,
    withUndo:
      replaced !== null &&
      provenEmail(memberId, member) !== null &&
      newAddressWaitsUntil(memberId, member, now) === null &&
      !earlierUndo,
  };
}

/**
 * The change this code would confirm, judged from the member's row: the
 * address waiting, and what its notice tells (noticeOfChange). Null where
 * the code wouldn't be taken: the transaction then says why, and counts a
 * wrong guess.
 */
function changeOfCode(
  memberId: string,
  member: MemberRow,
  digits: string,
  now: Date
): { email: string; replaced: string | null; withUndo: boolean } | null {
  if (!member.onboardedAt || member.emailCodeHash === null) return null;
  const waiting = codeOf(member, true);
  if (!waiting || waiting.expiresAt <= now.getTime()) return null;
  if (member.emailCodeAttempts >= EMAIL_CODE_MAX_ATTEMPTS) return null;
  if (!emailCodeMatches(member.emailCodeHash, memberId, waiting.email, digits))
    return null;
  return {
    email: waiting.email,
    ...noticeOfChange(memberId, member, waiting.email, now),
  };
}

/** Thrown inside the change's savepoint to take it back: the notice that went out wasn't this change's (05-2). */
class NotTheToldChange extends Error {}

/**
 * Confirms the member's new email address with the code from the mail: the
 * address that was waited for is theirs from now on, confirmed at this
 * moment and proven (proven-email.ts), the address's epoch moved on, and no
 * code is left. Answers the address it replaced, as on file, proven or not
 * (null if the member had none: F-R-H-08-V1), and the undo link its mail
 * carried: kept for 7 days (R-H-08-V1), only where Bench proved the
 * replaced address at least 7 days before (T-F-R-H-08-V1), and unless the
 * link of an earlier change still holds, which then stays the one (null).
 * A new address gets no lost-passkey code for those 7 days while the member
 * has a passkey (passkey-flows.ts: requestRecoveryCode).
 *
 * Rejects with a `SettingsError`: for text that can't be a code
 * (`bad_request`, not counted), a member who hasn't finished signing up
 * (`not_set_up`: the sign-up's code is not confirmed here), no code waiting
 * (`no_code`, which a cancelled change is too), an expired one
 * (`code_expired`), a code with five wrong guesses against it
 * (`too_many_attempts`: the right code no longer counts), a wrong code
 * (`wrong_code`, counted: also the right one where the address waiting
 * isn't the one it was mailed to, 02-1), and, after the right code only, an
 * address that is another member's (`email_taken`: the change is ended, the
 * member keeps the address they had, and another can be entered at once).
 *
 * The address it replaces is told first, with `tellReplaced`, and the
 * change stands only once that mail went out (the follow-up round's 05-2):
 * a notice held back by a daily cap or a failed mail changes nothing and
 * counts nothing, and the code still works (`notice_unavailable`, 503).
 * The mail goes out before the transaction, judged from the row read
 * without a lock, so no connection is held while mailing; the transaction
 * then takes the change only if it is the one that was told, to the same
 * address and with the same link, and otherwise changes nothing
 * (`changed_meanwhile`, 409, not counted). No notice goes out for a wrong
 * code. One for an address another member has goes out before the unique
 * index ends the change (`email_taken`), as this module never reads
 * another member's row: that mail's link then changes nothing, as after a
 * change that changed meanwhile.
 *
 * With `keepSessionId`, a confirmed change also ends the member's other
 * Bench sessions in the same transaction, for good (session.ts:
 * endOtherSessions), keeping the one it came with (decided 2026-11-25): the
 * address is the way back to a lost passkey, so whoever else was signed in
 * is signed out once it changes.
 */
export async function confirmEmailChange(
  memberId: string,
  code: string,
  deps: {
    now(): Date | Promise<Date>;
    keepSessionId?: () => Promise<string | null>;
    /** Mails the address the change replaces, with the undo link where there is one: whether it went out. */
    tellReplaced(to: string, undo: EmailUndo | null): Promise<boolean>;
  },
  database: Database = db
): Promise<{ previousEmail: string | null; undo: EmailUndo | null }> {
  const digits = emailCodeOf(code);
  if (digits === null) throw refusal.notACode();
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = await deps.now();
  const keep = deps.keepSessionId ? await deps.keepSessionId() : undefined;

  let told: { replaced: string; undo: EmailUndo | null } | null = null;
  const due = await inDatabase(async () => {
    const [member] = await database
      .select(MEMBER_COLUMNS)
      .from(users)
      .where(eq(users.id, memberId))
      .limit(1);
    return member ? changeOfCode(memberId, member, digits, now) : null;
  });
  if (due !== null && due.replaced !== null) {
    const undo: EmailUndo | null = due.withUndo
      ? {
          member: memberId,
          token: newUndoToken(),
          until: new Date(now.getTime() + NEW_ADDRESS_WAIT_MS),
        }
      : null;
    let sent = false;
    try {
      sent = (await deps.tellReplaced(due.replaced, undo)) === true;
    } catch {
      // A mailer never throws (mailer.ts). One that did sent nothing.
    }
    if (!sent) {
      console.error("[settings] notice not sent");
      throw refusal.noticeUnavailable();
    }
    told = { replaced: due.replaced, undo };
  }

  const outcome = await inDatabase(() =>
    database.transaction(async (tx): Promise<Confirmation> => {
      const member = await lockedMember(tx, memberId);
      if (!member) return { ended: "signedOut" };
      if (!member.onboardedAt) return { ended: "notSetUp" };
      const waiting = codeOf(member, member.emailCodeHash !== null);
      if (!waiting || member.emailCodeHash === null) return { ended: "noCode" };
      if (waiting.expiresAt <= now.getTime()) return { ended: "codeExpired" };
      if (member.emailCodeAttempts >= EMAIL_CODE_MAX_ATTEMPTS)
        return { ended: "tooManyAttempts" };
      // Held against the address waiting as it is stored now: the code was
      // for the address it was mailed to, and for no other put there since
      // (02-1).
      if (
        !emailCodeMatches(member.emailCodeHash, memberId, waiting.email, digits)
      ) {
        await tx
          .update(users)
          .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
          .where(setUpMember(memberId));
        return { ended: "wrongCode" };
      }

      // Only the change whose notice went out stands: to the address it
      // replaces as found now, with the link it was sent (05-2).
      const { replaced, withUndo } = noticeOfChange(
        memberId,
        member,
        waiting.email,
        now
      );
      const asTold =
        (told?.replaced ?? null) === replaced &&
        (told?.undo != null) === withUndo;
      const undo = asTold ? (told?.undo ?? null) : null;
      try {
        // In a transaction of its own inside this one (a savepoint): if the
        // unique index refuses the address, this one goes on and ends the
        // change; if the change isn't the one that was told, it is taken
        // back here, and nothing is changed or counted.
        const confirmed = await tx.transaction(async (attempt) => {
          const rows = await attempt
            .update(users)
            .set({
              ...confirmedAddress(
                memberId,
                waiting.email,
                now,
                member.emailEpoch
              ),
              ...(undo && replaced
                ? {
                    emailUndoAddress: replaced,
                    emailUndoUntil: undo.until,
                    emailUndoHash: emailUndoHash(
                      memberId,
                      replaced,
                      undo.until,
                      undo.token
                    ),
                  }
                : {}),
              ...withoutCode(now),
            })
            .where(setUpMember(memberId))
            .returning({ id: users.id });
          if (rows.length === 1 && !asTold) throw new NotTheToldChange();
          return rows;
        });
        // No row: there is no such member who has finished signing up, and
        // no address was replaced.
        if (confirmed.length !== 1) return { ended: "notSetUp" };
        if (keep !== undefined) await endOtherSessions(tx, memberId, keep);
        return { ended: "confirmed", previousEmail: replaced, undo };
      } catch (error) {
        if (error instanceof NotTheToldChange)
          return { ended: "changedMeanwhile" };
        if (!refusedOver(error, UNIQUE, "users_email_lower_unique"))
          throw error;
        await tx
          .update(users)
          .set(withoutCode(now))
          .where(setUpMember(memberId));
        return { ended: "emailTaken" };
      }
    })
  );
  if (outcome.ended !== "confirmed") throw refusal[outcome.ended]();
  return { previousEmail: outcome.previousEmail, undo: outcome.undo };
}

/** How an undo ended: the address it gave back, and the one it replaced, proven or not (for its notice). */
type Undone =
  | { ended: "undone"; replaced: string | null }
  | { ended: "undoExpired" | "emailTaken" };

/**
 * Changes a confirmed change back, with the link mailed to the address it
 * replaced (R-H-08-V1): signed out too, from the mail. The member's address
 * is that one again, confirmed and proven now, so it too gets no
 * lost-passkey code for 7 days while the member has a passkey; every Bench
 * session of theirs ends, for good; the address's epoch moves on; and a
 * change of address waiting for its code is dropped. The link works once,
 * until its deadline, and only for the latest change it was made for: its
 * keyed hash binds the member, the address and the deadline, so a stored
 * address or deadline written without the server's key makes it worthless.
 * Answers the address it replaced, as on file, proven or not, for that
 * mailbox's notice, which carries no code (F-H003-V1, 02-5).
 *
 * Rejects with `undo_expired` (410) for a link that doesn't hold (ran out,
 * used, or never was), and `email_taken` (409) where another member has
 * that address by now. Nothing was changed then.
 */
export async function undoEmailChange(
  memberId: string,
  token: string,
  deps: { now(): Date | Promise<Date> },
  database: Database = db
): Promise<{ replaced: string | null }> {
  if (!isMemberId(memberId) || !/^[A-Za-z0-9_-]{43}$/.test(token))
    throw refusal.undoExpired();
  const now = await deps.now();
  const outcome = await inDatabase(() =>
    database.transaction(async (tx): Promise<Undone> => {
      const member = await lockedMember(tx, memberId);
      if (
        !member?.onboardedAt ||
        !member.emailUndoAddress ||
        !member.emailUndoHash ||
        !member.emailUndoUntil ||
        member.emailUndoUntil.getTime() <= now.getTime()
      )
        return { ended: "undoExpired" };
      if (
        !sameText(
          member.emailUndoHash,
          emailUndoHash(
            memberId,
            member.emailUndoAddress,
            member.emailUndoUntil,
            token
          )
        )
      )
        return { ended: "undoExpired" };
      const replaced = noticeAddress(memberId, member);
      const address = member.emailUndoAddress;
      try {
        await tx.transaction((attempt) =>
          attempt
            .update(users)
            .set({
              ...confirmedAddress(memberId, address, now, member.emailEpoch),
              emailUndoAddress: null,
              emailUndoHash: null,
              emailUndoUntil: null,
              ...withoutCode(now),
            })
            .where(setUpMember(memberId))
        );
      } catch (error) {
        if (!refusedOver(error, UNIQUE, "users_email_lower_unique"))
          throw error;
        return { ended: "emailTaken" };
      }
      await endMemberSessions(tx, memberId);
      return {
        ended: "undone",
        replaced:
          replaced !== null && replaced.toLowerCase() !== address.toLowerCase()
            ? replaced
            : null,
      };
    })
  );
  if (outcome.ended !== "undone") throw refusal[outcome.ended]();
  return { replaced: outcome.replaced };
}

/**
 * Drops a change of address that is waiting for its code: the address and
 * the code's hash go, so nothing can be confirmed any more, and the
 * member's confirmed address is theirs as before. Nothing is written if no
 * change is waiting.
 *
 * The two times of the dropped code stay (when it was sent, and when it
 * would have run out): another code can be asked for a minute after the
 * last one went out, as if nothing had been cancelled.
 *
 * Rejects with a `SettingsError` for a member who hasn't finished signing
 * up (`not_set_up`: the sign-up's code is not dropped here).
 */
export async function cancelEmailChange(
  memberId: string,
  deps: { now(): Date | Promise<Date> },
  database: Database = db
): Promise<void> {
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = await deps.now();

  await inDatabase(() =>
    database.transaction(async (tx) => {
      const member = await lockedMember(tx, memberId);
      if (!member) throw refusal.signedOut();
      if (!member.onboardedAt) throw refusal.notSetUp();
      if (member.pendingEmail === null && member.emailCodeHash === null) return;
      await tx
        .update(users)
        .set({
          pendingEmail: null,
          pendingEmailMac: null,
          emailCodeHash: null,
          emailCodeAttempts: 0,
          updatedAt: now,
        })
        .where(setUpMember(memberId));
    })
  );
}
