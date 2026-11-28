import "server-only";
import { sessions, users } from "@bench-network/db";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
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
import { PasskeyFlowError } from "./passkey-flows";
import {
  codeOf,
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_TTL_MS,
  emailCodeHash,
  isMemberId,
  refusedOver,
  sameHash,
  UNIQUE,
  withoutCode,
  type Transaction,
} from "./onboarding";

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
 *   only its SHA-256 stored. After the fifth wrong guess the right code no
 *   longer counts: a new one has to be asked for.
 * - **One code a minute at the most, and cancelling is no way around
 *   that.** A cancelled change loses its address and its code's hash, so
 *   nothing can be confirmed any more, and keeps the two times of its code:
 *   the minute goes on. Only a mail that didn't go out, and a code that was
 *   entered right, leave nothing to wait for.
 * - **The confirmed address stays the member's until the new one is
 *   confirmed.** The new one waits in `pending_email`; with the right code
 *   it becomes `email`, in the statement that ends the code. The address it
 *   replaced is handed back, so the caller can tell that mailbox.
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
  if (error.code === "passkey_held") return refusal.passkeyHeld();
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
      "Approve the new address with one of your passkeys, then try again. Without a passkey yet, sign out and sign in with X again first: it is made then."
    ),
  wrongPasskey: () =>
    new SettingsError(
      "wrong_passkey",
      401,
      "That passkey isn't one of yours, or it didn't sign. Try again with one of your passkeys."
    ),
  passkeyHeld: () =>
    new SettingsError(
      "passkey_held",
      403,
      "That passkey was added less than 7 days ago, so it can't approve this yet. Use one of your other passkeys."
    ),
  notSetUp: () =>
    new SettingsError("not_set_up", 403, "Finish signing up first"),
  invalidName: () => new SettingsError("invalid_name", 400, DISPLAY_NAME_RULE),
  invalidEmail: () => new SettingsError("invalid_email", 400, EMAIL_RULE),
  sameEmail: () =>
    new SettingsError("same_email", 400, "That is already your email address"),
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
 * cancelled change left.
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
        pendingEmail: users.pendingEmail,
        // Whether there is a hash, not the hash: this answer is for a page.
        hasCodeHash: sql<boolean>`${users.emailCodeHash} is not null`,
        emailCodeExpiresAt: users.emailCodeExpiresAt,
        emailCodeSentAt: users.emailCodeSentAt,
      })
      .from(users)
      .where(eq(users.id, memberId))
      .limit(1);
    return found;
  });
  if (!row) return null;
  if (row.onboardedAt === null) throw refusal.notSetUp();

  const code = codeOf(row, row.hasCodeHash === true);
  const waiting = code !== null && code.expiresAt > now.getTime() ? code : null;
  return {
    benchHandle: row.benchHandle,
    name: row.name,
    email: row.email,
    pendingEmail: waiting ? waiting.email : null,
    // Rounded to the safe side: a page stops taking the code no later than
    // Bench does, and offers another no earlier than Bench sends one.
    codeExpiresAt: waiting ? Math.floor(waiting.expiresAt / 1000) : null,
    resendAt: waiting ? Math.ceil(waiting.resendAt / 1000) : null,
  };
}

/**
 * The member's row, locked until the transaction ends: whatever else is
 * changing this member's settings, or signing them up, waits here, and then
 * reads what this step left.
 */
async function lockedMember(tx: Transaction, memberId: string) {
  const [member] = await tx
    .select({
      onboardedAt: users.onboardedAt,
      email: users.email,
      pendingEmail: users.pendingEmail,
      emailCodeHash: users.emailCodeHash,
      emailCodeExpiresAt: users.emailCodeExpiresAt,
      emailCodeSentAt: users.emailCodeSentAt,
      emailCodeAttempts: users.emailCodeAttempts,
    })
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
  deps: { now(): Date },
  database: Database = db
): Promise<void> {
  // The caller has checked it: checked again, and kept as the rule gives it.
  const kept = displayNameOf(name);
  if (kept === null) throw refusal.invalidName();
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = deps.now();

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
 * signing up (`not_set_up`), the address the member has confirmed already,
 * however it is capitalized (`same_email`: waiting wouldn't make it another
 * one, so it is said first), and a code that went out less than a minute
 * ago and hasn't run out (`code_just_sent`, with the seconds left), whether
 * it still waits or its change was cancelled. If the mail doesn't go out
 * the code is taken back and the refusal is `mail_unavailable`: another
 * code can be asked for at once.
 *
 * A passkey's refusal (`wrong_passkey`, `passkey_held`, `passkey_needed`)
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
    now(): Date;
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

  const now = deps.now();
  const code = deps.newCode();
  // A code that couldn't be typed in must never be mailed.
  if (emailCodeOf(code) !== code)
    throw new Error("account settings: a code is six digits");
  const hash = emailCodeHash(code);

  const refused = await inDatabase(() =>
    database.transaction(async (tx): Promise<SettingsError | null> => {
      const member = await lockedMember(tx, memberId);
      if (!member) throw refusal.signedOut();
      if (!member.onboardedAt) throw refusal.notSetUp();
      // Compared without their case: the unique index, too, takes addresses
      // that differ only in it for one.
      if (
        member.email !== null &&
        member.email.toLowerCase() === address.toLowerCase()
      )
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

/** How a confirmation ended, as its transaction hands it out: only then is a refusal thrown, so a wrong guess stays counted. */
type Confirmation =
  | { ended: "confirmed"; previousEmail: string | null }
  | {
      ended:
        | "signedOut"
        | "notSetUp"
        | "noCode"
        | "codeExpired"
        | "tooManyAttempts"
        | "wrongCode"
        | "emailTaken";
    };

/**
 * Confirms the member's new email address with the code from the mail: the
 * address that was waited for is theirs from now on, confirmed at this
 * moment, and no code is left. Answers the address it replaced (null if
 * the member had none), so the caller can tell that mailbox.
 *
 * Rejects with a `SettingsError`: for text that can't be a code
 * (`bad_request`, not counted), a member who hasn't finished signing up
 * (`not_set_up`: the sign-up's code is not confirmed here), no code waiting
 * (`no_code`, which a cancelled change is too), an expired one
 * (`code_expired`), a code with five wrong guesses against it
 * (`too_many_attempts`: the right code no longer counts), a wrong code
 * (`wrong_code`, counted), and, after the right code only, an address that
 * is another member's (`email_taken`: the change is ended, the member keeps
 * the address they had, and another can be entered at once).
 *
 * With `keepSessionId`, a confirmed change also ends the member's other
 * Bench sessions in the same transaction, keeping the one it came with
 * (decided 2026-11-25): the address is the way back to a lost passkey, so
 * whoever else was signed in is signed out once it changes.
 */
export async function confirmEmailChange(
  memberId: string,
  code: string,
  deps: { now(): Date; keepSessionId?: () => Promise<string | null> },
  database: Database = db
): Promise<{ previousEmail: string | null }> {
  const digits = emailCodeOf(code);
  if (digits === null) throw refusal.notACode();
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = deps.now();
  const typedHash = emailCodeHash(digits);
  const keep = deps.keepSessionId ? await deps.keepSessionId() : undefined;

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
      if (!sameHash(member.emailCodeHash, typedHash)) {
        await tx
          .update(users)
          .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
          .where(setUpMember(memberId));
        return { ended: "wrongCode" };
      }

      try {
        // In a transaction of its own inside this one (a savepoint): if the
        // unique index refuses the address, this one goes on and ends the
        // change.
        const confirmed = await tx.transaction((attempt) =>
          attempt
            .update(users)
            .set({
              email: waiting.email,
              emailVerifiedAt: now,
              ...withoutCode(now),
            })
            .where(setUpMember(memberId))
            .returning({ id: users.id })
        );
        // No row: there is no such member who has finished signing up, and
        // no address was replaced.
        if (confirmed.length !== 1) return { ended: "notSetUp" };
        if (keep !== undefined)
          await tx
            .delete(sessions)
            .where(
              keep
                ? and(eq(sessions.userId, memberId), ne(sessions.id, keep))
                : eq(sessions.userId, memberId)
            );
        return { ended: "confirmed", previousEmail: member.email };
      } catch (error) {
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
  return { previousEmail: outcome.previousEmail };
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
  deps: { now(): Date },
  database: Database = db
): Promise<void> {
  if (!isMemberId(memberId)) throw refusal.signedOut();
  const now = deps.now();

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
          emailCodeHash: null,
          emailCodeAttempts: 0,
          updatedAt: now,
        })
        .where(setUpMember(memberId));
    })
  );
}
