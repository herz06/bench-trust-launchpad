import "server-only";
import { createHash, randomBytes } from "node:crypto";
import {
  recoveryCodeEvents,
  termsAcceptances,
  users,
  webauthnChallenges,
} from "@bench-network/db";
import { and, count, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import { EMAIL_RULE, emailCodeOf, emailOf } from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import { base64url, bytesToHex, fromBase64url } from "../pull-keys/encoding";
import {
  PASSKEY_TIMEOUT_MS,
  recoveryCodeSchema,
  REPLACEMENT_DELAY_MS,
  type AssertionJSON,
  type AssertionOptionsJSON,
  type AttestationJSON,
  type CreationOptionsJSON,
  type PasskeyErrorCode,
  type PasskeyList,
  type PasskeyOptions,
  type PasskeyOptionsRequest,
  type PasskeySummary,
  type PasskeyTransport,
  type PendingReplacement,
  type ReplacementRequested,
  type SignedIn,
  type SignInStep,
  type SignUpPrefill,
  type SignUpRequest,
  type StopOptions,
  type StopResult,
} from "../passkeys/wire";
// Types only: account-settings.ts imports this module (PasskeyFlowError).
import type { mailEmailChangeCode, writeEmailChange } from "./account-settings";
import { databaseNow } from "./database-clock";
import type { Database } from "./db";
import {
  passkeyRequestedMail,
  passkeySetUpMail,
  passkeyStoppedMail,
  recoveryCodeMail,
  type Mail,
} from "./mailer";
import {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_TTL_MS,
  emailCodeHash,
  firstPasskeySignUp,
  mailSignUpCode,
  newEmailCode,
  OnboardingError,
  writeSignUp,
  type Transaction,
} from "./onboarding";
import { makeStopChallenge, stopChallengeExpiry } from "./passkey-crypto";
import { firstPasskeyAllowed, usableByCredential } from "./passkey-rules";
import {
  announcePasskey,
  cancelReplacement,
  CredentialTakenError,
  effective,
  insertPasskey,
  lockedPasskeys,
  lockMember,
  markUsed,
  passkeyByCredential,
  pendingRow,
  publicKeyOf,
  type StoredPasskey,
} from "./passkey-store";
import {
  confirmationHolds,
  confirmCode,
  countWrongCode,
  countWrongPasskey,
  createPendingSignIn,
  deletePendingSignIn,
  dropCode,
  lastCode,
  liveCode,
  lockedPendingSignIn,
  newChallenge,
  putCode,
  recoveryCodeHash,
  recoveryCodeMatches,
  takeCode,
  toRecovery,
  tokenOf,
} from "./pending-sign-in";
import {
  newAddressWaitsUntil,
  noticeAddress,
  provenEmail,
} from "./proven-email";
import type { TurnkeyServer } from "./turnkey-server";
import {
  verifyAssertion,
  verifyAttestation,
  WebAuthnError,
  type VerifiedPasskey,
} from "./webauthn-verify";
import { openSignInSession, type XSignInStart } from "./x-sign-in";

/**
 * A member's sign-in passkey, in every place it is asked for
 * (docs/connections-and-approvals.md, Wallet authority). One per member
 * (decided 2026-11-28): there is no adding or removing one, and no hold.
 *
 * - **After X** a step begins (`startSignInStep`): a member who never had a
 *   passkey makes their first one, everyone else uses theirs. Only then is
 *   Turnkey asked for the signing session (`openSignInSession`), after the
 *   step's row is gone, so no answer can be used twice.
 * - **A new passkey,** for a lost phone or a new device, comes one way only
 *   (the replacement): X, a code to the member's proven address
 *   (proven-email.ts), then a new passkey that works only 7 days later and
 *   then replaces the old one. X and the code never open a session. A mail
 *   goes out each time one is asked for; if it can't, the new passkey is
 *   taken back. An address confirmed less than 7 days ago gets no code
 *   while the member has a passkey (the verification round's R-H-08-V1). The
 *   code is the member's, not the step's (pending-sign-in.ts: N-19), and the
 *   step's confirmation is bound under the server's key (N-04).
 * - **The stop page**, signed out: the member's passkey stops a waiting
 *   replacement. Its challenge is kept nowhere until an answer over it
 *   verified (passkey-crypto.ts: makeStopChallenge), so handing one out
 *   writes nothing and needs no limit shared by everyone.
 * - **Settings:** the member's passkey stops a waiting replacement, and
 *   approves an email change, which stops one too.
 * - **Codes go only to the proven address; notices, which carry none, also
 *   to the address on file** where Bench proved none (a first passkey, a
 *   replacement stopped: the follow-up round's F-H003-V1 and 02-5), so a
 *   phase-1 member, whose address counts as unconfirmed, is still told.
 * - **The clock is the database's** in production (passkey-runtime.ts;
 *   N-19): every date these flows write or compare comes from `deps.now()`,
 *   read once per flow, so no server's own clock moves a replacement's 7
 *   days.
 *
 * Every check runs on one answer of which passkeys count (passkey-rules.ts),
 * read under the member's lock (passkey-store.ts). A refusal changes nothing
 * but its own count: a wrong passkey or code is counted, and enough of them
 * end the step or the code. Refusals are `PasskeyFlowError`s, with a code
 * for the page and a sentence for the member; nothing in them, or in a log,
 * names a member, an address, a key or a code.
 */

export class PasskeyFlowError extends Error {
  constructor(
    readonly code: PasskeyErrorCode,
    readonly status: number,
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = "PasskeyFlowError";
  }
}

/** The seconds from `now` until `until`, at least one. */
const secondsUntil = (until: Date, now: Date) =>
  Math.max(1, Math.ceil((until.getTime() - now.getTime()) / 1000));

const refuse = {
  stepExpired: () =>
    new PasskeyFlowError(
      "step_expired",
      410,
      "This sign-in has run out. Sign in with X again."
    ),
  challengeExpired: () =>
    new PasskeyFlowError("step_expired", 410, "That took too long. Try again."),
  forbidden: () =>
    new PasskeyFlowError(
      "forbidden",
      403,
      "This sign-in belongs to another browser. Sign in with X again."
    ),
  wrongPasskey: () =>
    new PasskeyFlowError(
      "wrong_passkey",
      401,
      "That passkey isn't yours on Bench, or it didn't sign. Try again with your passkey."
    ),
  tooManyTries: () =>
    new PasskeyFlowError(
      "too_many_tries",
      429,
      "Too many tries. Sign in with X again."
    ),
  passkeyRefused: () =>
    new PasskeyFlowError(
      "passkey_refused",
      400,
      "Bench couldn't accept that passkey. Try again; if it keeps failing, try another browser or device."
    ),
  hasPasskey: () =>
    new PasskeyFlowError(
      "has_passkey",
      409,
      "Your account already has a passkey. Sign in with X again and use it."
    ),
  noEmail: () =>
    new PasskeyFlowError(
      "no_email",
      409,
      "No email address is confirmed for your account, so your passkey can't be replaced. Confirm your address in Settings while you can still sign in."
    ),
  /** A new address, while the member has a passkey (R-H-08-V1). */
  addressNew: (until: Date, now: Date) =>
    new PasskeyFlowError(
      "address_new",
      409,
      "Your email address was confirmed less than 7 days ago, so it gets no code to replace your passkey yet. Sign in with your passkey, or try again once those days are over.",
      secondsUntil(until, now)
    ),
  notRecoverable: () =>
    new PasskeyFlowError(
      "bad_request",
      400,
      "There is no passkey to replace: make your first one instead."
    ),
  codeWrong: () =>
    new PasskeyFlowError("code_wrong", 400, "That code isn't right."),
  codeExpired: () =>
    new PasskeyFlowError(
      "code_expired",
      410,
      "That code has run out. Ask for a new one."
    ),
  codeLimit: (retryAfterSeconds: number) =>
    new PasskeyFlowError(
      "code_limit",
      429,
      "No more codes for now. Try again later.",
      Math.max(1, Math.ceil(retryAfterSeconds))
    ),
  mailUnavailable: () =>
    new PasskeyFlowError(
      "mail_unavailable",
      503,
      "The mail couldn't be sent, so nothing changed. Try again in a while."
    ),
  /** One passkey's answers on the stop page, beyond their limit. */
  rateLimited: () =>
    new PasskeyFlowError(
      "rate_limited",
      429,
      "Too many requests. Wait a little and try again."
    ),
  /** A member who never had a passkey: theirs is made at sign-in, right after X, never here. */
  noPasskey: () =>
    new PasskeyFlowError(
      "no_passkey",
      409,
      "Your passkey is made when you sign in: sign out, then sign in with X again."
    ),
};

export type PasskeyFlowDependencies = {
  database: Database;
  turnkey: TurnkeyServer;
  /** Sends a mail; never throws, answers whether it went out. */
  send(mail: Mail): Promise<boolean>;
  /** Runs `task` after the answer (Next's `after`); tests run it at once. */
  later(task: () => Promise<unknown>): void;
  /** Whether one more mail with a code may go to this address (code-mail-limit.ts). */
  allowCodeMail(address: string): boolean;
  /** A lost passkey's new code: eight digits (pending-sign-in.ts: newRecoveryCode). */
  newCode(): string;
  /**
   * The code mail sent with a first passkey (finishWithFirstPasskey): a new
   * member's sign-up's, or a phase-1 member's for the address they typed.
   * Held back by the counts per address and in all, as the sign-up's own
   * route holds it (onboarding-runtime.ts). Without it, `send`.
   */
  sendSignUpCode?(mail: Mail): Promise<boolean>;
  /** That code's six digits; onboarding.ts's newEmailCode by default. */
  newEmailCode?(): string;
  /**
   * A phase-1 member's address, typed beside their first passkey (since
   * 2026-11-30): Settings' change of address (account-settings.ts), written
   * in the passkey's transaction and mailed after it. The runtime wires it;
   * without it such an address is refused, and nothing is written.
   */
  emailChange?: {
    write: typeof writeEmailChange;
    mail: typeof mailEmailChangeCode;
  };
  /**
   * The clock every date of a flow comes from, read once per flow; without
   * one, the database's (`database`'s: database-clock.ts), as in
   * production. Tests pass a fake one.
   */
  now?(): Date | Promise<Date>;
  rpId: string;
  origin: string;
  appUrl: string;
};

/**
 * The flow's clock: the one the dependencies name, or the database's (N-19),
 * read through `through` where a transaction is open (database-clock.ts).
 */
function clockOf(
  deps: PasskeyFlowDependencies,
  through: Pick<Database, "execute"> = deps.database
): Date | Promise<Date> {
  return deps.now ? deps.now() : databaseNow(through);
}

/** Wrong passkeys a step takes. */
export const MAX_PASSKEY_TRIES = 5;
/**
 * Lost-passkey codes per member a day. A code is the member's, and takes
 * five wrong tries across every step (pending-sign-in.ts: N-19): these
 * codes are what bounds guessing, at 15 tries a day.
 */
export const RECOVERY_CODES_PER_DAY = 3;
/** How long a challenge outside sign-in lasts (Settings, the stop page, an email change). */
export const CHALLENGE_MS = 5 * 60_000;
/** How far ahead of this server's clock a stop challenge may say it runs out: another process's clock. */
const STOP_CHALLENGE_SKEW_MS = 60_000;

const DAY = 24 * 60 * 60_000;
const WEEK = 7 * DAY;

// ---------------------------------------------------------------- shared pieces

/**
 * An address as a step shows it to whoever holds the X account: the first
 * letters of its name and its domain, and the domain's ending. Neither the
 * name's length nor the domain is told: they would help someone guess the
 * mailbox to break into.
 */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return "your email";
  const domain = email.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const ending = dot > 0 && dot < domain.length - 1 ? domain.slice(dot) : "";
  // Whole characters, not halves of one (an address may start with an emoji).
  const first = (text: string) => Array.from(text)[0];
  return `${first(email)}•••@${first(domain)}•••${ending}`;
}

function replacementOf(row: StoredPasskey | null): PendingReplacement | null {
  if (!row || !row.activatesAt) return null;
  return {
    requestedAt: row.createdAt.toISOString(),
    activatesAt: row.activatesAt.toISOString(),
  };
}

function descriptors(rows: readonly StoredPasskey[]) {
  return rows.map((row) => ({
    id: row.credentialId,
    transports: row.transports as PasskeyTransport[],
  }));
}

function assertionOptions(
  deps: PasskeyFlowDependencies,
  challenge: string,
  usable: readonly StoredPasskey[]
): AssertionOptionsJSON {
  return {
    challenge,
    rpId: deps.rpId,
    allowCredentials: descriptors(usable),
    timeoutMs: PASSKEY_TIMEOUT_MS,
  };
}

function creationOptions(
  deps: PasskeyFlowDependencies,
  challenge: string,
  handle: string,
  rows: readonly StoredPasskey[]
): CreationOptionsJSON {
  return {
    challenge,
    rpId: deps.rpId,
    rpName: "Bench",
    // Random per passkey: a new one on the same device stays a separate credential.
    user: {
      id: base64url(randomBytes(16)),
      name: `@${handle}`,
      displayName: `@${handle} on Bench`,
    },
    excludeCredentials: descriptors(
      rows.filter((row) => row.state === "active" || row.state === "pending")
    ),
    timeoutMs: PASSKEY_TIMEOUT_MS,
  };
}

/** The challenge a WebAuthn answer's client data names, or null if it can't be read. */
function challengeOf(clientDataJSON: string): string | null {
  try {
    const data = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        fromBase64url(clientDataJSON)
      )
    ) as { challenge?: unknown };
    return typeof data.challenge === "string" &&
      /^[A-Za-z0-9_-]{43}$/.test(data.challenge)
      ? data.challenge
      : null;
  } catch {
    return null;
  }
}

async function checkedAssertion(
  deps: PasskeyFlowDependencies,
  assertion: AssertionJSON,
  challenge: Uint8Array,
  row: StoredPasskey | null
): Promise<boolean> {
  if (!row) return false;
  try {
    await verifyAssertion(assertion, {
      challenge,
      rpId: deps.rpId,
      origin: deps.origin,
      publicKey: publicKeyOf(row),
    });
    return true;
  } catch (error) {
    if (!(error instanceof WebAuthnError)) throw error;
    console.error("[passkeys] assertion refused:", error.reason);
    return false;
  }
}

async function checkedAttestation(
  deps: PasskeyFlowDependencies,
  attestation: AttestationJSON,
  challenge: Uint8Array
): Promise<VerifiedPasskey | null> {
  try {
    return await verifyAttestation(attestation, {
      challenge,
      rpId: deps.rpId,
      origin: deps.origin,
    });
  } catch (error) {
    if (!(error instanceof WebAuthnError)) throw error;
    console.error("[passkeys] new passkey refused:", error.reason);
    return null;
  }
}

/**
 * What the flows need of the member's row: their handle; their proven
 * address (proven-email.ts: null for none, for one written without the
 * server's key, and for an earlier proof written back), the only one a code
 * goes to; where a notice goes, which carries no code (`noticeEmail`: the
 * proven address, or the address on file where Bench proved none, so a
 * phase-1 member is told too: the follow-up round's F-H003-V1 and 02-5);
 * and until when the proven address, being new, gets no code.
 */
async function memberOf(tx: Transaction, userId: string, now: Date) {
  const [row] = await tx
    .select({
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      emailMac: users.emailMac,
      emailEpoch: users.emailEpoch,
      xHandle: users.xHandle,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row)
    return {
      email: null,
      noticeEmail: null,
      xHandle: "member",
      newUntil: null,
    };
  return {
    email: provenEmail(userId, row),
    noticeEmail: noticeAddress(userId, row),
    xHandle: row.xHandle,
    newUntil: newAddressWaitsUntil(userId, row, now),
  };
}

/**
 * What a first passkey's step offers with it (since 2026-11-30, UI round
 * 10), as the step's `signUp` and `emailToConfirm`:
 * - a member who hasn't finished signing up: the sign-up's form, filled in
 *   with the handle and the name Bench holds, or the X account's;
 * - one who has (a phase-1 member) with no address Bench proved, whatever
 *   is on file: an email field beside the passkey's line. The member types
 *   the address and the first passkey approves it; nothing of the address
 *   on file goes to the page, and it is never mailed a code: it may be a
 *   look-alike a writer of the database put there (T-02-1-V1);
 * - otherwise neither: the passkey alone.
 */
async function firstPasskeyFormOf(
  tx: Transaction,
  userId: string
): Promise<{ signUp: SignUpPrefill | null; emailToConfirm: boolean }> {
  const [row] = await tx
    .select({
      onboardedAt: users.onboardedAt,
      benchHandle: users.benchHandle,
      name: users.name,
      xHandle: users.xHandle,
      xName: users.xName,
      email: users.email,
      emailVerifiedAt: users.emailVerifiedAt,
      emailMac: users.emailMac,
      emailEpoch: users.emailEpoch,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!row) return { signUp: null, emailToConfirm: false };
  if (!row.onboardedAt)
    return {
      signUp: {
        benchHandle: row.benchHandle ?? row.xHandle,
        name: row.name ?? row.xName ?? "",
      },
      emailToConfirm: false,
    };
  return { signUp: null, emailToConfirm: provenEmail(userId, row) === null };
}

/**
 * Mails `mail` after the answer, to `email`: a notice's address (memberOf:
 * `noticeEmail`), or nobody where the member has none.
 */
function notify(
  deps: PasskeyFlowDependencies,
  email: string | null,
  mail: (to: string) => Mail
) {
  if (!email) return;
  deps.later(async () => {
    if (!(await deps.send(mail(email))))
      console.error("[passkeys] a notice mail didn't go out");
  });
}

/**
 * Tells the member that a waiting replacement was stopped, if one was, at
 * their notice address (memberOf: `noticeEmail`). A stop, and every change
 * the passkey approves, ends the member's request whether its mail went out
 * yet or not (`pendingRow`): so one stopped in the moment between its mail
 * and its announcement never starts to wait.
 */
export function notifyStopped(
  deps: PasskeyFlowDependencies,
  email: string | null,
  stopped: { createdAt: Date } | null
): void {
  if (!stopped) return;
  const requestedAt = stopped.createdAt;
  notify(deps, email, (to) => passkeyStoppedMail({ to, requestedAt }));
}

/**
 * What a challenge was made for: its purpose, whose it is, and what it
 * names. The stop page's are made and checked without a row (`stopFromPage`).
 */
type ChallengeMatch =
  | { purpose: "stop"; userId: string }
  | { purpose: "email"; userId: string; target: string };

/**
 * Takes a one-time challenge outside sign-in; false if it isn't there, ran
 * out, or was made for anything else than `match` says. Only this one row
 * is touched: expired ones go in `dropExpiredChallenges`, outside any
 * change's transaction, so that no two of them ever wait on each other.
 */
async function takeChallenge(
  tx: Transaction,
  challenge: string | null,
  match: ChallengeMatch,
  now: Date
): Promise<boolean> {
  if (!challenge) return false;
  const taken = await tx
    .delete(webauthnChallenges)
    .where(
      and(
        eq(webauthnChallenges.challenge, challenge),
        eq(webauthnChallenges.purpose, match.purpose),
        eq(webauthnChallenges.userId, match.userId),
        isNull(webauthnChallenges.passkeyId),
        match.purpose === "email"
          ? eq(webauthnChallenges.target, match.target)
          : isNull(webauthnChallenges.target),
        gt(webauthnChallenges.expiresAt, now)
      )
    )
    .returning({ challenge: webauthnChallenges.challenge });
  return taken.length === 1;
}

/**
 * Deletes the challenges that ran out: one statement of its own, before a
 * new one is made. A used stop page's challenge is kept a while longer, for
 * as far as another server's clock may run behind this one's
 * (`STOP_CHALLENGE_SKEW_MS`): such a server still takes the challenge for
 * live, and only its record says it was used (the passkey review's finding
 * 7).
 */
async function dropExpiredChallenges(
  database: Database,
  now: Date
): Promise<void> {
  await database
    .delete(webauthnChallenges)
    .where(
      or(
        and(
          ne(webauthnChallenges.purpose, "stop_page"),
          lt(webauthnChallenges.expiresAt, now)
        ),
        lt(
          webauthnChallenges.expiresAt,
          new Date(now.getTime() - STOP_CHALLENGE_SKEW_MS)
        )
      )
    );
}

/** What an email change's approval is bound to: the new address, without its case. */
export function emailTarget(email: string): string {
  return createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
}

// ---------------------------------------------------------------- sign-in

export type StartedStep = {
  /** The step's cookie token: set it HttpOnly, never show it. */
  token: string;
  expiresAt: Date;
  step: SignInStep;
};

/**
 * After X: the step the member's passkey calls for, and its cookie.
 * `replaces` is the token of the step this browser's cookie named until
 * now, if any: the new step takes its place (pending-sign-in.ts).
 */
export async function startSignInStep(
  deps: PasskeyFlowDependencies,
  start: XSignInStart,
  sessionPublicKey: string,
  replaces?: string
): Promise<StartedStep> {
  const now = await clockOf(deps);
  const challenge = newChallenge();
  const { rows, email, form } = await deps.database.transaction(async (tx) => ({
    rows: await lockedPasskeys(tx, start.userId, now),
    email: (await memberOf(tx, start.userId, now)).email,
    form: await firstPasskeyFormOf(tx, start.userId),
  }));
  const first = firstPasskeyAllowed(rows);
  const { token, expiresAt } = await createPendingSignIn(
    deps.database,
    {
      userId: start.userId,
      sessionPublicKey,
      oidcToken: start.oidcToken,
      step: first ? "create" : "passkey",
      challenge,
      tokenExpiresAt: start.tokenExpiresAt,
      replaces,
    },
    now
  );
  const { usable, waiting } = effective(rows, now);
  return {
    token,
    expiresAt,
    step: first
      ? {
          step: "create",
          handle: start.xHandle,
          options: creationOptions(deps, challenge, start.xHandle, rows),
          ...form,
          expiresAt: expiresAt.toISOString(),
        }
      : {
          step: "passkey",
          handle: start.xHandle,
          options: assertionOptions(deps, challenge, usable),
          replacement: replacementOf(waiting),
          recoveryEmail: email ? maskEmail(email) : null,
          expiresAt: expiresAt.toISOString(),
        },
  };
}

/** The step a cookie names, again (a reload, or after a code was asked for). */
export async function currentSignInStep(
  deps: PasskeyFlowDependencies,
  token: string | undefined
): Promise<SignInStep> {
  const now = await clockOf(deps);
  return deps.database.transaction(async (tx) => {
    const pending = await lockedPendingSignIn(tx, token, now);
    if (!pending) throw refuse.stepExpired();
    const member = await memberOf(tx, pending.userId, now);
    const rows = await lockedPasskeys(tx, pending.userId, now);
    const { usable, waiting } = effective(rows, now);
    const expiresAt = pending.expiresAt.toISOString();
    if (pending.step === "create")
      return {
        step: "create",
        handle: member.xHandle,
        options: creationOptions(deps, pending.challenge, member.xHandle, rows),
        ...(await firstPasskeyFormOf(tx, pending.userId)),
        expiresAt,
      };
    if (pending.step === "passkey")
      return {
        step: "passkey",
        handle: member.xHandle,
        options: assertionOptions(deps, pending.challenge, usable),
        replacement: replacementOf(waiting),
        recoveryEmail: member.email ? maskEmail(member.email) : null,
        expiresAt,
      };
    if (confirmationHolds(pending))
      return {
        step: "recovery_passkey",
        handle: member.xHandle,
        options: creationOptions(deps, pending.challenge, member.xHandle, rows),
        expiresAt,
      };
    const code = await lastCode(tx, pending.userId);
    return {
      step: "recovery_code",
      handle: member.xHandle,
      sentTo: member.email ? maskEmail(member.email) : "your email",
      resendAt: new Date(
        (code?.sentAt.getTime() ?? 0) + EMAIL_CODE_RESEND_MS
      ).toISOString(),
      expiresAt,
    };
  });
}

/** A refusal decided inside a transaction: returned, so the counts written before it stay. */
type Failure = { ok: false; error: Error };
type Outcome<T> = { ok: true; value: T } | Failure;
const ok = <T>(value: T): Outcome<T> => ({ ok: true, value });
const fail = (error: Error): Failure => ({ ok: false, error });
function unwrap<T>(outcome: Outcome<T>): T {
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}

export type SignedInMember = SignedIn & { userId: string };

/** The step's passkey answer: checked, the step taken, then the signing session opened. */
export async function finishWithPasskey(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  input: { assertion: AssertionJSON; publicKey: string }
): Promise<SignedInMember> {
  const now = await clockOf(deps);
  const checked = unwrap(
    await deps.database.transaction(async (tx) => {
      const pending = await lockedPendingSignIn(tx, token, now);
      if (!pending || pending.step !== "passkey")
        return fail(refuse.stepExpired());
      if (pending.sessionPublicKey !== input.publicKey)
        return fail(refuse.forbidden());
      const rows = await lockedPasskeys(tx, pending.userId, now);
      const row = usableByCredential(rows, input.assertion.credentialId, now);
      if (
        !(await checkedAssertion(
          deps,
          input.assertion,
          fromBase64url(pending.challenge),
          row
        ))
      ) {
        if ((await countWrongPasskey(tx, pending.id)) >= MAX_PASSKEY_TRIES) {
          await deletePendingSignIn(tx, pending.id);
          return fail(refuse.tooManyTries());
        }
        return fail(refuse.wrongPasskey());
      }
      await markUsed(tx, row!.id, now);
      const oidcToken = tokenOf(pending);
      await deletePendingSignIn(tx, pending.id);
      return ok({
        userId: pending.userId,
        oidcToken,
        waiting: effective(rows, now).waiting,
        // A replacement that took over: the pull key may still be the old passkey.
        replaced: row!.activatesAt !== null,
      });
    })
  );
  const session = await openSignInSession(
    deps.turnkey,
    {
      userId: checked.userId,
      oidcToken: checked.oidcToken,
      publicKey: input.publicKey,
    },
    { database: deps.database, now: now.getTime() }
  );
  return {
    userId: checked.userId,
    sessionJwt: session.sessionJwt,
    expiresAt: session.expiresAt.toISOString(),
    replacement: replacementOf(checked.waiting),
    replaced: checked.replaced,
  };
}

/**
 * A first passkey, for a member who never had one: checked, kept, then the
 * session opened.
 *
 * **With the sign-up's form** (`input.signUp`; since 2026-11-30, UI round
 * 10: after X, the passkey is a line of that form, and the terms came on
 * entering the site): in the same transaction, the terms' version the
 * browser accepted is recorded and the handle, the name and the code are
 * written, as the sign-up's own route writes them (onboarding.ts:
 * writeSignUp), or none of it is, the passkey neither. A refusal of the form
 * (`sign_up_refused` at the route) leaves the step and its challenge, so
 * the passkey just made goes again with the form put right.
 *
 * **With an address** (`input.email`; since 2026-11-30, the user's
 * decision): a phase-1 member's first sign-in, whose step offered the email
 * field (firstPasskeyFormOf: finished signing up, no address Bench proved).
 * In the same transaction the typed address is written as a change of
 * address waiting for its code (account-settings.ts: writeEmailChange), or
 * nothing is, the passkey neither; the code is confirmed once signed in
 * (sign-up-gates.tsx: EmailConfirmGate). An address from a member whose
 * step offered no field is refused before anything is checked or written:
 * a proven address never moves this way. The address on file is never
 * mailed a code (T-02-1-V1).
 *
 * Neither address needs a passkey's approval here, as one does on the
 * sign-up's route and in Settings after a sign-in (the second review's
 * H-08: a copied session mustn't be able to redirect the way back to a lost
 * passkey): no session exists yet, and the passkey that will open the first
 * one is made by this same request. The code's mail goes out after the transaction and before the
 * session is asked for, so the code is there however the session goes;
 * where it doesn't go out, the code is taken back and the member asks for
 * a new one once signed in.
 */
export async function finishWithFirstPasskey(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  input: {
    attestation: AttestationJSON;
    publicKey: string;
    signUp?: SignUpRequest;
    email?: string;
  }
): Promise<SignedInMember> {
  // The route takes one or the other (wire.ts).
  if (input.signUp && input.email !== undefined)
    throw new Error("passkeys: a sign-up's form and an address, both");
  // The form's own checks first: a refusal here asks nothing and counts nothing.
  const form = input.signUp ? firstPasskeySignUp(input.signUp) : null;
  let typed: string | null = null;
  if (input.email !== undefined) {
    typed = emailOf(input.email);
    if (typed === null)
      throw new OnboardingError("invalid_email", 400, `${EMAIL_RULE}.`);
    if (!deps.emailChange)
      throw new Error("passkeys: no change of address is wired");
  }
  const code =
    form || typed !== null ? (deps.newEmailCode ?? newEmailCode)() : null;
  // A code that couldn't be typed in must never be mailed.
  if (code !== null && emailCodeOf(code) !== code)
    throw new Error("passkeys: a sign-up code is six digits");
  const now = await clockOf(deps);
  const checked = unwrap(
    await deps.database.transaction(async (tx) => {
      const pending = await lockedPendingSignIn(tx, token, now);
      if (!pending || pending.step !== "create")
        return fail(refuse.stepExpired());
      if (pending.sessionPublicKey !== input.publicKey)
        return fail(refuse.forbidden());
      const rows = await lockedPasskeys(tx, pending.userId, now);
      // Made meanwhile, in another browser: this step can't add a first one any more.
      if (!firstPasskeyAllowed(rows)) {
        await deletePendingSignIn(tx, pending.id);
        return fail(refuse.hasPasskey());
      }
      // An address goes only where the step offered its field: never one
      // that would move a proven address. Refused before the passkey is
      // checked, nothing written, the step kept.
      if (
        typed !== null &&
        !(await firstPasskeyFormOf(tx, pending.userId)).emailToConfirm
      )
        return fail(refuse.forbidden());
      const verified = await checkedAttestation(
        deps,
        input.attestation,
        fromBase64url(pending.challenge)
      );
      if (!verified) {
        if ((await countWrongPasskey(tx, pending.id)) >= MAX_PASSKEY_TRIES) {
          await deletePendingSignIn(tx, pending.id);
          return fail(refuse.tooManyTries());
        }
        return fail(refuse.passkeyRefused());
      }
      try {
        await insertPasskey(tx, {
          userId: pending.userId,
          credentialId: input.attestation.credentialId,
          publicKey: verified.publicKey,
          transports: input.attestation.transports,
          createdAt: now,
          activatesAt: null,
        });
      } catch (error) {
        if (error instanceof CredentialTakenError)
          return fail(refuse.passkeyRefused());
        throw error;
      }
      let signUp: { email: string; code: string; hash: string } | null = null;
      if (form && code !== null) {
        // The terms this browser accepted before signing in, recorded with
        // the sign-up (a second acceptance changes nothing).
        await tx
          .insert(termsAcceptances)
          .values({ userId: pending.userId, version: TERMS_VERSION })
          .onConflictDoNothing();
        // For the address it is mailed to, as written beside it (02-1).
        const hash = emailCodeHash(pending.userId, form.email, code);
        // A refusal before the approval is thrown, and ends this
        // transaction with nothing written; the one after it (a handle
        // taken meanwhile) is thrown here too, for the same end. The
        // approval: the first passkey checked above, made by this request.
        const refused = await writeSignUp(
          tx,
          pending.userId,
          form,
          { now, hash },
          async () => {}
        );
        if (refused) throw refused;
        signUp = { email: form.email, code, hash };
      }
      let change: { email: string; code: string; hash: string } | null = null;
      if (typed !== null && code !== null && deps.emailChange) {
        // For the address it is mailed to, as written beside it (02-1).
        const hash = emailCodeHash(pending.userId, typed, code);
        // The approval: the first passkey checked above, made by this
        // request. A refusal is thrown, and ends this transaction with
        // nothing written.
        const refused = await deps.emailChange.write(
          tx,
          pending.userId,
          typed,
          { now, hash },
          async () => {}
        );
        if (refused) throw refused;
        change = { email: typed, code, hash };
      }
      const oidcToken = tokenOf(pending);
      await deletePendingSignIn(tx, pending.id);
      return ok({
        userId: pending.userId,
        oidcToken,
        // A notice, proven address or not: a phase-1 member is told at the
        // address on file that their X account made a passkey (F-H003-V1).
        email: (await memberOf(tx, pending.userId, now)).noticeEmail,
        signUp,
        change,
      });
    })
  );
  if (checked.signUp)
    await mailSignUpCode(
      checked.userId,
      checked.signUp.email,
      checked.signUp.code,
      { now, hash: checked.signUp.hash },
      (mail) => (deps.sendSignUpCode ?? deps.send)(mail),
      deps.database
    );
  if (checked.change && deps.emailChange)
    await deps.emailChange.mail(
      checked.userId,
      checked.change.email,
      checked.change.code,
      { now, hash: checked.change.hash },
      (mail) => (deps.sendSignUpCode ?? deps.send)(mail),
      deps.database
    );
  const session = await openSignInSession(
    deps.turnkey,
    {
      userId: checked.userId,
      oidcToken: checked.oidcToken,
      publicKey: input.publicKey,
    },
    { database: deps.database, now: now.getTime() }
  );
  notify(deps, checked.email, (to) =>
    passkeySetUpMail({ to, appUrl: deps.appUrl })
  );
  return {
    userId: checked.userId,
    sessionJwt: session.sessionJwt,
    expiresAt: session.expiresAt.toISOString(),
    replacement: null,
    replaced: false,
  };
}

// ---------------------------------------------------------------- a new passkey (a replacement)

/** A member's codes sent since `since`: how many, and the oldest one's time. */
async function codesSentSince(
  tx: Transaction,
  userId: string,
  since: Date
): Promise<{ total: number; oldest: Date | null }> {
  const [row] = await tx
    .select({
      total: count(),
      oldest: sql<Date | null>`min(${recoveryCodeEvents.at})`.mapWith(
        (value: string | Date | null) => (value ? new Date(value) : null)
      ),
    })
    .from(recoveryCodeEvents)
    .where(
      and(
        eq(recoveryCodeEvents.userId, userId),
        eq(recoveryCodeEvents.kind, "sent"),
        gt(recoveryCodeEvents.at, since)
      )
    );
  return { total: row?.total ?? 0, oldest: row?.oldest ?? null };
}

/**
 * Whether the member's lost-passkey codes are paused, and until when: 3
 * codes sent in a day, until the oldest of them is a day old. Read under
 * the member's lock.
 */
async function recoveryPause(
  tx: Transaction,
  userId: string,
  now: Date
): Promise<Date | null> {
  const sent = await codesSentSince(tx, userId, new Date(now.getTime() - DAY));
  if (sent.total < RECOVERY_CODES_PER_DAY) return null;
  return new Date((sent.oldest ?? now).getTime() + DAY);
}

/**
 * A code to the member's proven address: the step becomes a replacement
 * request, X's token gone. A step that isn't yet on its code takes the
 * member's code mailed in its 10 minutes, if there is one, and nothing is
 * mailed (N-19: whoever else holds the X account and asked for it mailed
 * the member a code the member can use); asked for on the code's own step
 * ("Send a new code"), a new one goes out, within the limits.
 */
export async function requestRecoveryCode(
  deps: PasskeyFlowDependencies,
  token: string | undefined
): Promise<SignInStep> {
  const now = await clockOf(deps);
  const asked = unwrap(
    await deps.database.transaction(async (tx) => {
      const pending = await lockedPendingSignIn(tx, token, now);
      type Asked = {
        userId: string;
        /** The new code's mail, or null where the step took the member's live code. */
        mail: {
          /** The code's "sent" count, taken back if its mail doesn't go out. */
          eventId: string;
          code: string;
          sentAt: Date;
        } | null;
        email: string;
        handle: string;
        /** When the code the step waits for was sent. */
        sentAt: Date;
        expiresAt: Date;
      };
      if (!pending || confirmationHolds(pending))
        return fail(refuse.stepExpired());
      if (pending.step === "create") return fail(refuse.notRecoverable());
      const member = await memberOf(tx, pending.userId, now);
      if (!member.email) return fail(refuse.noEmail());
      // Counted under the member's lock: steps at once can't go over the limits.
      const rows = await lockedPasskeys(tx, pending.userId, now);
      // A new address waits its 7 days while the member has a passkey (R-H-08-V1).
      if (member.newUntil && effective(rows, now).usable.length > 0)
        return fail(refuse.addressNew(member.newUntil, now));
      // The member's old counts go; what is left bounds them across steps and restarts.
      await tx
        .delete(recoveryCodeEvents)
        .where(
          and(
            eq(recoveryCodeEvents.userId, pending.userId),
            lt(recoveryCodeEvents.at, new Date(now.getTime() - WEEK))
          )
        );
      const live = await liveCode(
        tx,
        pending.userId,
        now,
        EMAIL_CODE_MAX_ATTEMPTS
      );
      if (pending.step === "passkey" && live) {
        await toRecovery(tx, pending.id);
        return ok<Asked>({
          userId: pending.userId,
          mail: null,
          email: member.email,
          handle: member.xHandle,
          sentAt: live.sentAt,
          expiresAt: pending.expiresAt,
        });
      }
      const pausedUntil = await recoveryPause(tx, pending.userId, now);
      if (pausedUntil)
        return fail(refuse.codeLimit(secondsUntil(pausedUntil, now)));
      const last = await lastCode(tx, pending.userId);
      if (last && now.getTime() < last.sentAt.getTime() + EMAIL_CODE_RESEND_MS)
        return fail(
          refuse.codeLimit(
            (last.sentAt.getTime() + EMAIL_CODE_RESEND_MS - now.getTime()) /
              1000
          )
        );
      if (!deps.allowCodeMail(member.email))
        return fail(refuse.mailUnavailable());
      const code = deps.newCode();
      // A code that couldn't be typed in must never be mailed.
      if (!recoveryCodeSchema.safeParse(code).success)
        throw new Error("passkey flows: a lost passkey's code is eight digits");
      if (pending.step === "passkey") await toRecovery(tx, pending.id);
      await putCode(tx, {
        userId: pending.userId,
        hash: recoveryCodeHash(pending.userId, now, code),
        sentAt: now,
        expiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
      });
      // Counted here, under the member's lock; taken back if its mail doesn't go out.
      const [sent] = await tx
        .insert(recoveryCodeEvents)
        .values({ userId: pending.userId, kind: "sent", at: now })
        .returning({ id: recoveryCodeEvents.id });
      return ok<Asked>({
        userId: pending.userId,
        mail: { eventId: sent.id, code, sentAt: now },
        email: member.email,
        handle: member.xHandle,
        sentAt: now,
        expiresAt: pending.expiresAt,
      });
    })
  );
  if (
    asked.mail &&
    !(await deps.send(
      recoveryCodeMail({ to: asked.email, code: asked.mail.code })
    ))
  ) {
    // Nothing changed: no code waits, and none was counted against the day's three.
    await dropCode(deps.database, asked.userId, asked.mail.sentAt);
    await deps.database
      .delete(recoveryCodeEvents)
      .where(eq(recoveryCodeEvents.id, asked.mail.eventId));
    throw refuse.mailUnavailable();
  }
  return {
    step: "recovery_code",
    handle: asked.handle,
    sentTo: maskEmail(asked.email),
    resendAt: new Date(
      asked.sentAt.getTime() + EMAIL_CODE_RESEND_MS
    ).toISOString(),
    expiresAt: asked.expiresAt.toISOString(),
  };
}

/**
 * The code from the mail: right, the request moves on to the new passkey,
 * its confirmation bound under the server's key (pending-sign-in.ts:
 * confirmCode), and the code is taken. A wrong code counts against the
 * code, five to it, whichever of the member's steps typed it.
 */
export async function confirmRecoveryCode(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  code: string
): Promise<SignInStep> {
  const now = await clockOf(deps);
  const outcome = await deps.database.transaction(async (tx) => {
    const pending = await lockedPendingSignIn(tx, token, now);
    type Confirmed = {
      challenge: string;
      handle: string;
      rows: StoredPasskey[];
      expiresAt: Date;
    };
    if (!pending || pending.step !== "recovery")
      return fail(refuse.stepExpired());
    const member = await memberOf(tx, pending.userId, now);
    if (confirmationHolds(pending))
      return ok<Confirmed>({
        challenge: pending.challenge,
        handle: member.xHandle,
        rows: await lockedPasskeys(tx, pending.userId, now),
        expiresAt: pending.expiresAt,
      });
    await lockMember(tx, pending.userId);
    const live = await liveCode(
      tx,
      pending.userId,
      now,
      EMAIL_CODE_MAX_ATTEMPTS
    );
    if (!live) return fail(refuse.codeExpired());
    if (
      !recoveryCodeMatches(live.codeHash, pending.userId, live.sentAt, code)
    ) {
      await countWrongCode(tx, pending.userId);
      return fail(refuse.codeWrong());
    }
    await takeCode(tx, pending.userId);
    const challenge = newChallenge();
    await confirmCode(tx, pending, challenge, now);
    return ok<Confirmed>({
      challenge,
      handle: member.xHandle,
      rows: await lockedPasskeys(tx, pending.userId, now),
      expiresAt: pending.expiresAt,
    });
  });
  const confirmed = unwrap(outcome);
  return {
    step: "recovery_passkey",
    handle: confirmed.handle,
    options: creationOptions(
      deps,
      confirmed.challenge,
      confirmed.handle,
      confirmed.rows
    ),
    expiresAt: confirmed.expiresAt.toISOString(),
  };
}

/** The new passkey of a replacement request: it waits 7 days, then replaces the member's. No session. */
export async function finishRecovery(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  input: { attestation: AttestationJSON }
): Promise<ReplacementRequested> {
  const now = await clockOf(deps);
  const requested = unwrap(
    await deps.database.transaction(async (tx) => {
      const pending = await lockedPendingSignIn(tx, token, now);
      type Requested = {
        id: string;
        userId: string;
        email: string;
        activatesAt: Date;
      };
      // Only a confirmation Bench wrote: one written without its key confirms nothing (N-04).
      if (!pending || !confirmationHolds(pending))
        return fail(refuse.stepExpired());
      const verified = await checkedAttestation(
        deps,
        input.attestation,
        fromBase64url(pending.challenge)
      );
      /** A refused passkey counts as a wrong try; the fifth ends the step. */
      const refusedTry = async () => {
        if ((await countWrongPasskey(tx, pending.id)) >= MAX_PASSKEY_TRIES) {
          await deletePendingSignIn(tx, pending.id);
          return fail(refuse.tooManyTries());
        }
        return fail(refuse.passkeyRefused());
      };
      if (!verified) return refusedTry();
      // The proven address, where the code went: its warning goes there too.
      const member = await memberOf(tx, pending.userId, now);
      if (!member.email) return fail(refuse.noEmail());
      const rows = await lockedPasskeys(tx, pending.userId, now);
      if (rows.length === 0) return fail(refuse.notRecoverable());
      if (member.newUntil && effective(rows, now).usable.length > 0)
        return fail(refuse.addressNew(member.newUntil, now));
      const activatesAt = new Date(now.getTime() + REPLACEMENT_DELAY_MS);
      let created: StoredPasskey;
      try {
        // In a savepoint: a passkey that is already registered leaves the
        // request that waits as it was.
        created = await tx.transaction(async (savepoint) => {
          // Asking again replaces the request before, announced or not (one
          // waits at a time), and the 7 days start over.
          const before = pendingRow(rows);
          if (before) await cancelReplacement(savepoint, before.id, now);
          return insertPasskey(savepoint, {
            userId: pending.userId,
            credentialId: input.attestation.credentialId,
            publicKey: verified.publicKey,
            transports: input.attestation.transports,
            createdAt: now,
            activatesAt,
          });
        });
      } catch (error) {
        if (error instanceof CredentialTakenError) return refusedTry();
        throw error;
      }
      await deletePendingSignIn(tx, pending.id);
      return ok<Requested>({
        id: created.id,
        userId: pending.userId,
        email: member.email,
        activatesAt,
      });
    })
  );
  // The mail is the member's warning: only once it went out does the new
  // passkey wait (and take effect at its date). Until then it counts for
  // nothing, so a request whose mail never went out, a crash between the
  // two included, never takes effect.
  const sent = await deps.send(
    passkeyRequestedMail({
      to: requested.email,
      appUrl: deps.appUrl,
      activatesAt: requested.activatesAt,
    })
  );
  const announced =
    sent &&
    (await deps.database.transaction(async (tx) => {
      await lockMember(tx, requested.userId);
      return announcePasskey(tx, requested.id, await clockOf(deps, tx));
    }));
  if (!announced) {
    await deps.database.transaction(async (tx) => {
      await lockMember(tx, requested.userId);
      await cancelReplacement(tx, requested.id, await clockOf(deps, tx));
    });
    // Another request replaced this one meanwhile, or its mail didn't go out.
    throw sent ? refuse.stepExpired() : refuse.mailUnavailable();
  }
  return {
    step: "recovery_requested",
    activatesAt: requested.activatesAt.toISOString(),
  };
}

// ---------------------------------------------------------------- the stop page (signed out)

/**
 * The stop page's challenge, made and kept nowhere (passkey-crypto.ts:
 * makeStopChallenge): asking for one writes nothing, so it needs no limit
 * shared by everyone, which a flood could fill (the second review's H-01).
 */
export async function stopPageOptions(
  deps: PasskeyFlowDependencies
): Promise<StopOptions> {
  const now = await clockOf(deps);
  const challenge = base64url(
    makeStopChallenge(new Date(now.getTime() + CHALLENGE_MS))
  );
  // No passkey named: the device offers its Bench passkeys, and the one used says whose.
  return { options: assertionOptions(deps, challenge, []) };
}

/** When a stop challenge Bench made runs out, if it still holds at `now`; null otherwise. */
function liveStopChallenge(challenge: string | null, now: Date): Date | null {
  if (!challenge) return null;
  const expiresAt = stopChallengeExpiry(fromBase64url(challenge));
  if (!expiresAt || expiresAt <= now) return null;
  // Made for 5 minutes, by a server whose clock is no further ahead than this.
  if (
    expiresAt.getTime() >
    now.getTime() + CHALLENGE_MS + STOP_CHALLENGE_SKEW_MS
  )
    return null;
  return expiresAt;
}

/**
 * The member's passkey stops their waiting replacement. What can be checked
 * without the database is checked first: the challenge is one Bench made
 * and still holds, then the answer's passkey and signature, so that an
 * answer that doesn't verify takes no member's lock and writes nothing.
 * Once one verified, its challenge is recorded as used
 * (`webauthn_challenges`), so a second answer over it is refused, and stays
 * recorded whatever follows: under the one spelling of its bytes, and until
 * a minute past its expiry, so that a server whose clock runs behind still
 * finds it.
 *
 * `allowVerified` is the route's limit per passkey (passkey-handlers.ts),
 * asked once an answer verified: nobody but the passkey's holder can make
 * one count, though a passkey's id isn't secret (X's sign-in step names the
 * member's).
 */
export async function stopFromPage(
  deps: PasskeyFlowDependencies,
  input: { assertion: AssertionJSON },
  allowVerified: (credentialId: string) => boolean = () => true
): Promise<StopResult> {
  const now = await clockOf(deps);
  const challenge = challengeOf(input.assertion.clientDataJSON);
  const expiresAt = liveStopChallenge(challenge, now);
  if (!challenge || !expiresAt) throw refuse.challengeExpired();
  const named = await passkeyByCredential(
    deps.database,
    input.assertion.credentialId
  );
  if (
    !(await checkedAssertion(
      deps,
      input.assertion,
      fromBase64url(challenge),
      named
    ))
  )
    throw refuse.wrongPasskey();
  if (!allowVerified(named!.credentialId)) throw refuse.rateLimited();
  await dropExpiredChallenges(deps.database, now);
  const result = unwrap(
    await deps.database.transaction(async (tx) => {
      type Stopped = {
        stopped: StoredPasskey | null;
        email: string | null;
      };
      // Used once: recorded now that an answer over it verified, under the
      // one spelling of its 32 bytes, so that no other spelling of them (the
      // last of 43 characters carries 2 spare bits) counts as a new one.
      const recorded = await tx
        .insert(webauthnChallenges)
        .values({
          challenge: base64url(fromBase64url(challenge)),
          userId: null,
          purpose: "stop_page",
          expiresAt,
          createdAt: now,
        })
        .onConflictDoNothing({ target: webauthnChallenges.challenge })
        .returning({ challenge: webauthnChallenges.challenge });
      if (recorded.length === 0) return fail(refuse.challengeExpired());
      const rows = await lockedPasskeys(tx, named!.userId, now);
      // The passkey's state now, under the member's lock: its key never changes.
      const row = usableByCredential(rows, named!.credentialId, now);
      if (!row) return fail(refuse.wrongPasskey());
      await markUsed(tx, row.id, now);
      // The member's request, announced or not: one stopped while its mail
      // is still on its way never starts to wait.
      const waiting = pendingRow(rows);
      if (!waiting) return ok<Stopped>({ stopped: null, email: null });
      await cancelReplacement(tx, waiting.id, now);
      return ok<Stopped>({
        stopped: waiting,
        email: (await memberOf(tx, named!.userId, now)).noticeEmail,
      });
    })
  );
  notifyStopped(deps, result.email, result.stopped);
  return { stopped: replacementOf(result.stopped) };
}

// ---------------------------------------------------------------- Settings (signed in)

function summaryOf(row: StoredPasskey): PasskeySummary {
  const pending = row.state === "pending";
  return {
    id: row.id,
    credentialId: row.credentialId,
    publicKey: bytesToHex(publicKeyOf(row)),
    state: pending ? "pending" : "active",
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    activatesAt: pending ? (row.activatesAt?.toISOString() ?? null) : null,
  };
}

function listOf(rows: readonly StoredPasskey[], now: Date): PasskeyList {
  const { usable, waiting } = effective(rows, now);
  return {
    passkeys: [...usable, ...(waiting ? [waiting] : [])].map(summaryOf),
    replacement: replacementOf(waiting),
  };
}

/** The member's passkey, and a waiting replacement, for their own Settings page. */
export async function passkeyList(
  deps: PasskeyFlowDependencies,
  userId: string
): Promise<PasskeyList> {
  const now = await clockOf(deps);
  return deps.database.transaction(async (tx) =>
    listOf(await lockedPasskeys(tx, userId, now), now)
  );
}

/** A one-time challenge for a stop in Settings, or an email change. */
export async function settingsOptions(
  deps: PasskeyFlowDependencies,
  userId: string,
  request: PasskeyOptionsRequest
): Promise<PasskeyOptions> {
  const now = await clockOf(deps);
  const challenge = newChallenge();
  await dropExpiredChallenges(deps.database, now);
  return unwrap(
    await deps.database.transaction(async (tx) => {
      const rows = await lockedPasskeys(tx, userId, now);
      // A Bench session alone never sets up a first passkey, nor approves
      // anything without one: that passkey is made at sign-in, after X.
      if (firstPasskeyAllowed(rows)) return fail(refuse.noPasskey());
      const { usable } = effective(rows, now);
      await tx.insert(webauthnChallenges).values({
        challenge,
        userId,
        purpose: request.purpose,
        passkeyId: null,
        target: request.purpose === "email" ? emailTarget(request.email) : null,
        expiresAt: new Date(now.getTime() + CHALLENGE_MS),
        createdAt: now,
      });
      return ok<PasskeyOptions>({
        purpose: request.purpose,
        options: assertionOptions(deps, challenge, usable),
      });
    })
  );
}

/** An approval by the member's usable passkey, over `challenge`, from locked rows: its row, or the refusal. */
async function approver(
  deps: PasskeyFlowDependencies,
  rows: readonly StoredPasskey[],
  approval: AssertionJSON,
  challenge: Uint8Array,
  now: Date
): Promise<Outcome<StoredPasskey>> {
  const row = usableByCredential(rows, approval.credentialId, now);
  if (!(await checkedAssertion(deps, approval, challenge, row)))
    return fail(refuse.wrongPasskey());
  return ok(row!);
}

/** Stops a waiting replacement from Settings, approved by the member's passkey. */
export async function stopFromSettings(
  deps: PasskeyFlowDependencies,
  userId: string,
  input: { approval: AssertionJSON }
): Promise<PasskeyList> {
  const now = await clockOf(deps);
  const challenge = challengeOf(input.approval.clientDataJSON);
  const result = unwrap(
    await deps.database.transaction(async (tx) => {
      type Stopped = {
        rows: StoredPasskey[];
        stopped: StoredPasskey | null;
        email: string | null;
      };
      if (
        !(await takeChallenge(tx, challenge, { purpose: "stop", userId }, now))
      )
        return fail(refuse.challengeExpired());
      const rows = await lockedPasskeys(tx, userId, now);
      const by = await approver(
        deps,
        rows,
        input.approval,
        fromBase64url(challenge!),
        now
      );
      if (!by.ok) return by;
      await markUsed(tx, by.value.id, now);
      const waiting = pendingRow(rows);
      if (waiting) await cancelReplacement(tx, waiting.id, now);
      return ok<Stopped>({
        rows: await lockedPasskeys(tx, userId, now),
        stopped: waiting,
        email: (await memberOf(tx, userId, now)).noticeEmail,
      });
    })
  );
  notifyStopped(deps, result.email, result.stopped);
  return listOf(result.rows, now);
}

/**
 * An email change's approval (account-settings.ts), and the sign-up's
 * (onboarding.ts): the member's usable passkey's answer over the challenge
 * made for exactly this new address. A member who never had a passkey
 * can't set it: their passkey is made at sign-in first. A passkey-approved
 * change stops a replacement that waits: the stopped one is answered, for
 * its mail once the change is written (`notifyStopped`), along with the
 * address that mail goes to (memberOf: `noticeEmail`).
 *
 * Its refusals are thrown, inside the caller's transaction, after the
 * challenge was taken: the caller commits that transaction all the same
 * (nothing else was written), so a refused answer's challenge stays used.
 */
export async function checkEmailApproval(
  deps: PasskeyFlowDependencies,
  tx: Transaction,
  userId: string,
  approval: AssertionJSON | null,
  newEmail: string
): Promise<{ stopped: StoredPasskey | null; email: string | null }> {
  const now = await clockOf(deps, tx);
  const rows = await lockedPasskeys(tx, userId, now);
  if (firstPasskeyAllowed(rows)) throw refuse.noPasskey();
  if (!approval) throw refuse.wrongPasskey();
  const challenge = challengeOf(approval.clientDataJSON);
  if (
    !(await takeChallenge(
      tx,
      challenge,
      { purpose: "email", userId, target: emailTarget(newEmail) },
      now
    ))
  )
    throw refuse.challengeExpired();
  const by = await approver(
    deps,
    rows,
    approval,
    fromBase64url(challenge!),
    now
  );
  if (!by.ok) throw by.error;
  await markUsed(tx, by.value.id, now);
  const waiting = pendingRow(rows);
  if (waiting) await cancelReplacement(tx, waiting.id, now);
  return {
    stopped: waiting,
    email: waiting ? (await memberOf(tx, userId, now)).noticeEmail : null,
  };
}
