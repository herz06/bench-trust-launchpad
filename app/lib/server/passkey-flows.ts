import "server-only";
import { createHash, randomBytes } from "node:crypto";
import {
  recoveryCodeEvents,
  users,
  webauthnChallenges,
} from "@bench-network/db";
import { and, count, eq, gt, isNull, lt, ne, or, sql } from "drizzle-orm";
import { base64url, bytesToHex, fromBase64url } from "../pull-keys/encoding";
import {
  addApprovalChallenge,
  PASSKEY_HOLD_MS,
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
  type StopOptions,
  type StopResult,
} from "../passkeys/wire";
import type { Database } from "./db";
import {
  passkeyAddedMail,
  passkeyRemovedMail,
  passkeyRequestedMail,
  passkeyStoppedMail,
  recoveryCodeMail,
  type Mail,
} from "./mailer";
import {
  EMAIL_CODE_MAX_ATTEMPTS,
  EMAIL_CODE_RESEND_MS,
  EMAIL_CODE_TTL_MS,
  type Transaction,
} from "./onboarding";
import { makeStopChallenge, stopChallengeExpiry } from "./passkey-crypto";
import {
  addedAt,
  approvingPasskeys,
  canAdd,
  canRemove,
  canRemovePasskey,
  firstPasskeyAllowed,
  heldUntil,
  usableByCredential,
} from "./passkey-rules";
import {
  announcePasskey,
  CredentialTakenError,
  effective,
  endOtherSessions,
  endPasskey,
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
  confirmCode,
  countWrongCode,
  countWrongPasskey,
  createPendingSignIn,
  deletePendingSignIn,
  lockedPendingSignIn,
  newChallenge,
  recoveryCodeHash,
  recoveryCodeMatches,
  toRecovery,
  tokenOf,
  withoutCode,
} from "./pending-sign-in";
import type { TurnkeyServer } from "./turnkey-server";
import {
  verifyAssertion,
  verifyAttestation,
  WebAuthnError,
  type VerifiedPasskey,
} from "./webauthn-verify";
import { openSignInSession, type XSignInStart } from "./x-sign-in";

/**
 * A member's sign-in passkeys, in every place they are asked for
 * (docs/connections-and-approvals.md, Wallet authority):
 *
 * - **After X** a step begins (`startSignInStep`): a member who never had a
 *   passkey makes their first one, everyone else uses one of theirs. Only
 *   then is Turnkey asked for the signing session (`openSignInSession`),
 *   after the step's row is gone, so no answer can be used twice.
 * - **A lost passkey** (every one of them): a code to the confirmed address,
 *   then a new passkey that works only 7 days later and then replaces the
 *   others. X and the code never open a session. A mail goes out each time
 *   one is asked for; if it can't, the new passkey is taken back.
 * - **The stop page**, signed out: any usable passkey of the member stops a
 *   waiting replacement. Its challenge is kept nowhere until an answer over
 *   it verified (passkey-crypto.ts: makeStopChallenge), so handing one out
 *   writes nothing and needs no limit shared by everyone.
 * - **Settings:** add (a usable passkey approves exactly the new one),
 *   remove (never the last, nor the last that approves), stop. A
 *   passkey-approved change while a replacement waits stops it too.
 * - **Approving** is for a usable passkey past its hold: one added in
 *   Settings signs in at once, but approves nothing for its first 6 days
 *   (passkey-rules.ts: heldUntil), on the stop page neither.
 *
 * Every check runs on one answer of which passkeys count (passkey-rules.ts),
 * read under the member's lock (passkey-store.ts). A refusal changes nothing
 * but its own count: a wrong passkey or code is counted, and enough of them
 * end the step. Refusals are `PasskeyFlowError`s, with a code for the page
 * and a sentence for the member; nothing in them, or in a log, names a
 * member, an address, a key or a code.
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
      "That passkey isn't one of yours, or it didn't sign. Try again with one of your passkeys."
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
      "No email address is confirmed for your account, so a lost passkey can't be replaced."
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
  limitReached: () =>
    new PasskeyFlowError(
      "limit_reached",
      409,
      "You have 4 passkeys, the most there can be. Remove one first."
    ),
  lastPasskey: () =>
    new PasskeyFlowError(
      "last_passkey",
      409,
      "That's your only passkey, so it can't be removed."
    ),
  /** The last passkey past its hold, while the others are in theirs: nothing could approve anything after it. */
  lastApprover: () =>
    new PasskeyFlowError(
      "last_approver",
      409,
      "Your other passkeys are new and approve nothing for 6 days after they were added, so this one can't be removed until then."
    ),
  /** A passkey added in Settings, in its first 6 days: it signs in, but approves nothing yet. */
  passkeyHeld: () =>
    new PasskeyFlowError(
      "passkey_held",
      403,
      "That passkey was added less than 6 days ago, so it can't approve this yet. Use one of your other passkeys."
    ),
  /** One passkey's answers on the stop page, beyond their limit. */
  rateLimited: () =>
    new PasskeyFlowError(
      "rate_limited",
      429,
      "Too many requests. Wait a little and try again."
    ),
  notFound: () =>
    new PasskeyFlowError("not_found", 404, "That passkey isn't one of yours."),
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
  now(): Date;
  rpId: string;
  origin: string;
  appUrl: string;
};

/** Wrong passkeys a step takes. */
export const MAX_PASSKEY_TRIES = 5;
/**
 * Lost-passkey codes per member a day. Wrong codes count in their own step
 * only (five a code, as the sign-up's), so someone else's wrong codes never
 * refuse the member's right one (the second review's H-19): these codes
 * are what bounds guessing, at 15 tries a day.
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
    // Random per passkey: a second one on the same device stays a separate credential.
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

async function memberOf(tx: Transaction, userId: string) {
  const [row] = await tx
    .select({ email: users.email, xHandle: users.xHandle })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? { email: null, xHandle: "member" };
}

/** Mails `mail` after the answer, to a confirmed address only. */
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
 * Tells the member that a waiting replacement was stopped, if one was. A
 * stop, and every change a passkey approves, ends the member's request
 * whether its mail went out yet or not (`pendingRow`): so one stopped in
 * the moment between its mail and its announcement never starts to wait.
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
  | { purpose: "add" | "stop"; userId: string }
  | { purpose: "remove"; userId: string; passkeyId: string }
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
        match.purpose === "remove"
          ? eq(webauthnChallenges.passkeyId, match.passkeyId)
          : isNull(webauthnChallenges.passkeyId),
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
 * After X: the step the member's passkeys call for, and its cookie.
 * `replaces` is the token of the step this browser's cookie named until
 * now, if any: the new step takes its place (pending-sign-in.ts).
 */
export async function startSignInStep(
  deps: PasskeyFlowDependencies,
  start: XSignInStart,
  sessionPublicKey: string,
  replaces?: string
): Promise<StartedStep> {
  const now = deps.now();
  const challenge = newChallenge();
  const { rows, email } = await deps.database.transaction(async (tx) => ({
    rows: await lockedPasskeys(tx, start.userId, now),
    email: (await memberOf(tx, start.userId)).email,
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
  const now = deps.now();
  return deps.database.transaction(async (tx) => {
    const pending = await lockedPendingSignIn(tx, token, now);
    if (!pending) throw refuse.stepExpired();
    const member = await memberOf(tx, pending.userId);
    const rows = await lockedPasskeys(tx, pending.userId, now);
    const { usable, waiting } = effective(rows, now);
    const expiresAt = pending.expiresAt.toISOString();
    if (pending.step === "create")
      return {
        step: "create",
        handle: member.xHandle,
        options: creationOptions(deps, pending.challenge, member.xHandle, rows),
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
    if (pending.codeConfirmedAt)
      return {
        step: "recovery_passkey",
        handle: member.xHandle,
        options: creationOptions(deps, pending.challenge, member.xHandle, rows),
        expiresAt,
      };
    return {
      step: "recovery_code",
      handle: member.xHandle,
      sentTo: member.email ? maskEmail(member.email) : "your email",
      resendAt: new Date(
        (pending.codeSentAt?.getTime() ?? 0) + EMAIL_CODE_RESEND_MS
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
  const now = deps.now();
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
  };
}

/** A first passkey, for a member who never had one: checked, kept, then the session opened. */
export async function finishWithFirstPasskey(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  input: { attestation: AttestationJSON; publicKey: string }
): Promise<SignedInMember> {
  const now = deps.now();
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
      const oidcToken = tokenOf(pending);
      await deletePendingSignIn(tx, pending.id);
      return ok({
        userId: pending.userId,
        oidcToken,
        email: (await memberOf(tx, pending.userId)).email,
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
  notify(deps, checked.email, (to) =>
    passkeyAddedMail({ to, appUrl: deps.appUrl, first: true })
  );
  return {
    userId: checked.userId,
    sessionJwt: session.sessionJwt,
    expiresAt: session.expiresAt.toISOString(),
    replacement: null,
  };
}

// ---------------------------------------------------------------- a lost passkey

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
 * the member's lock. Wrong codes pause nothing: each counts in its step.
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

/** The seconds from `now` until `until`, at least one. */
const secondsUntil = (until: Date, now: Date) =>
  Math.max(1, (until.getTime() - now.getTime()) / 1000);

/** A code to the member's confirmed address: the step becomes a lost-passkey request, X's token gone. */
export async function requestRecoveryCode(
  deps: PasskeyFlowDependencies,
  token: string | undefined
): Promise<SignInStep> {
  const now = deps.now();
  const asked = unwrap(
    await deps.database.transaction(async (tx) => {
      const pending = await lockedPendingSignIn(tx, token, now);
      type Asked = {
        id: string;
        /** The code's "sent" count, taken back if its mail doesn't go out. */
        eventId: string;
        email: string;
        code: string;
        handle: string;
        expiresAt: Date;
      };
      if (!pending || (pending.step === "recovery" && pending.codeConfirmedAt))
        return fail(refuse.stepExpired());
      if (pending.step === "create") return fail(refuse.notRecoverable());
      const member = await memberOf(tx, pending.userId);
      if (!member.email) return fail(refuse.noEmail());
      // Counted under the member's lock: steps at once can't go over the limits.
      await lockMember(tx, pending.userId);
      // The member's old counts go; what is left bounds them across steps and restarts.
      await tx
        .delete(recoveryCodeEvents)
        .where(
          and(
            eq(recoveryCodeEvents.userId, pending.userId),
            lt(recoveryCodeEvents.at, new Date(now.getTime() - WEEK))
          )
        );
      const pausedUntil = await recoveryPause(tx, pending.userId, now);
      if (pausedUntil)
        return fail(refuse.codeLimit(secondsUntil(pausedUntil, now)));
      if (
        pending.codeSentAt &&
        now.getTime() < pending.codeSentAt.getTime() + EMAIL_CODE_RESEND_MS
      )
        return fail(
          refuse.codeLimit(
            (pending.codeSentAt.getTime() +
              EMAIL_CODE_RESEND_MS -
              now.getTime()) /
              1000
          )
        );
      if (!deps.allowCodeMail(member.email))
        return fail(refuse.mailUnavailable());
      const code = deps.newCode();
      // A code that couldn't be typed in must never be mailed.
      if (!recoveryCodeSchema.safeParse(code).success)
        throw new Error("passkey flows: a lost passkey's code is eight digits");
      await toRecovery(tx, pending.id, {
        hash: recoveryCodeHash(pending, code),
        expiresAt: new Date(now.getTime() + EMAIL_CODE_TTL_MS),
        sentAt: now,
      });
      // Counted here, under the member's lock; taken back if its mail doesn't go out.
      const [sent] = await tx
        .insert(recoveryCodeEvents)
        .values({ userId: pending.userId, kind: "sent", at: now })
        .returning({ id: recoveryCodeEvents.id });
      return ok<Asked>({
        id: pending.id,
        eventId: sent.id,
        email: member.email,
        code,
        handle: member.xHandle,
        expiresAt: pending.expiresAt,
      });
    })
  );
  if (
    !(await deps.send(recoveryCodeMail({ to: asked.email, code: asked.code })))
  ) {
    // Nothing changed: no code waits, and none was counted against the day's three.
    await withoutCode(deps.database, asked.id);
    await deps.database
      .delete(recoveryCodeEvents)
      .where(eq(recoveryCodeEvents.id, asked.eventId));
    throw refuse.mailUnavailable();
  }
  return {
    step: "recovery_code",
    handle: asked.handle,
    sentTo: maskEmail(asked.email),
    resendAt: new Date(now.getTime() + EMAIL_CODE_RESEND_MS).toISOString(),
    expiresAt: asked.expiresAt.toISOString(),
  };
}

/**
 * The code from the mail: right, the request moves on to the new passkey.
 * A wrong code counts against its own step alone, five to a code: wrong
 * codes typed into other steps (whoever else holds the X account) never
 * refuse this step's right one.
 */
export async function confirmRecoveryCode(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  code: string
): Promise<SignInStep> {
  const now = deps.now();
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
    const member = await memberOf(tx, pending.userId);
    if (pending.codeConfirmedAt)
      return ok<Confirmed>({
        challenge: pending.challenge,
        handle: member.xHandle,
        rows: await lockedPasskeys(tx, pending.userId, now),
        expiresAt: pending.expiresAt,
      });
    if (
      !pending.codeHash ||
      !pending.codeExpiresAt ||
      pending.codeExpiresAt <= now ||
      pending.codeAttempts >= EMAIL_CODE_MAX_ATTEMPTS
    )
      return fail(refuse.codeExpired());
    if (!recoveryCodeMatches(pending.codeHash, pending, code)) {
      await countWrongCode(tx, pending.id);
      return fail(refuse.codeWrong());
    }
    const challenge = newChallenge();
    await confirmCode(tx, pending.id, challenge, now);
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

/** The new passkey of a lost-passkey request: it waits 7 days. No session. */
export async function finishRecovery(
  deps: PasskeyFlowDependencies,
  token: string | undefined,
  input: { attestation: AttestationJSON }
): Promise<ReplacementRequested> {
  const now = deps.now();
  const requested = unwrap(
    await deps.database.transaction(async (tx) => {
      const pending = await lockedPendingSignIn(tx, token, now);
      type Requested = {
        id: string;
        userId: string;
        email: string;
        activatesAt: Date;
      };
      if (!pending || pending.step !== "recovery" || !pending.codeConfirmedAt)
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
      const member = await memberOf(tx, pending.userId);
      if (!member.email) return fail(refuse.noEmail());
      const rows = await lockedPasskeys(tx, pending.userId, now);
      if (rows.length === 0) return fail(refuse.notRecoverable());
      const activatesAt = new Date(now.getTime() + REPLACEMENT_DELAY_MS);
      let created: StoredPasskey;
      try {
        // In a savepoint: a passkey that is already registered leaves the
        // request that waits as it was.
        created = await tx.transaction(async (savepoint) => {
          // Asking again replaces the request before, announced or not (one
          // waits at a time), and the 7 days start over.
          const before = pendingRow(rows);
          if (before) await endPasskey(savepoint, before.id, "cancelled", now);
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
      return announcePasskey(tx, requested.id, deps.now());
    }));
  if (!announced) {
    await deps.database.transaction(async (tx) => {
      await lockMember(tx, requested.userId);
      await endPasskey(tx, requested.id, "cancelled", deps.now());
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
  const now = deps.now();
  const challenge = base64url(
    makeStopChallenge(new Date(now.getTime() + CHALLENGE_MS))
  );
  // No list of passkeys: the device offers its Bench passkeys, and the one used says whose.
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
 * Any usable passkey of the member stops their waiting replacement, one
 * past its hold (passkey-rules.ts: heldUntil). What can be checked without
 * the database is checked first: the challenge is one Bench made and still
 * holds, then the answer's passkey and signature, so that an answer that
 * doesn't verify takes no member's lock and writes nothing. Once one
 * verified, its challenge is recorded as used (`webauthn_challenges`), so a
 * second answer over it is refused, and stays recorded whatever follows:
 * under the one spelling of its bytes, and until a minute past its expiry,
 * so that a server whose clock runs behind still finds it.
 *
 * `allowVerified` is the route's limit per passkey (passkey-handlers.ts),
 * asked once an answer verified: nobody but the passkey's holder can make
 * one count, though the passkeys' ids aren't secret (X's sign-in step lists
 * a member's).
 */
export async function stopFromPage(
  deps: PasskeyFlowDependencies,
  input: { assertion: AssertionJSON },
  allowVerified: (credentialId: string) => boolean = () => true
): Promise<StopResult> {
  const now = deps.now();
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
      if (heldUntil(row, rows, now)) return fail(refuse.passkeyHeld());
      await markUsed(tx, row.id, now);
      // The member's request, announced or not: one stopped while its mail
      // is still on its way never starts to wait.
      const waiting = pendingRow(rows);
      if (!waiting) return ok<Stopped>({ stopped: null, email: null });
      await endPasskey(tx, waiting.id, "cancelled", now);
      return ok<Stopped>({
        stopped: waiting,
        email: (await memberOf(tx, named!.userId)).email,
      });
    })
  );
  notifyStopped(deps, result.email, result.stopped);
  return { stopped: replacementOf(result.stopped) };
}

// ---------------------------------------------------------------- Settings (signed in)

function summaryOf(
  row: StoredPasskey,
  rows: readonly StoredPasskey[],
  now: Date
): PasskeySummary {
  const pending = row.state === "pending";
  return {
    id: row.id,
    credentialId: row.credentialId,
    publicKey: bytesToHex(publicKeyOf(row)),
    state: pending ? "pending" : "active",
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
    activatesAt: pending ? (row.activatesAt?.toISOString() ?? null) : null,
    approvesFrom: pending
      ? null
      : (heldUntil(row, rows, now)?.toISOString() ?? null),
  };
}

function listOf(rows: readonly StoredPasskey[], now: Date): PasskeyList {
  const { usable, waiting } = effective(rows, now);
  return {
    passkeys: [...usable, ...(waiting ? [waiting] : [])].map((row) =>
      summaryOf(row, rows, now)
    ),
    replacement: replacementOf(waiting),
    // A member who never had a passkey makes their first at sign-in, never here.
    canAdd: !firstPasskeyAllowed(rows) && canAdd(rows, now),
    canRemove: canRemove(rows, now),
  };
}

/** The member's passkeys for their own Settings page. */
export async function passkeyList(
  deps: PasskeyFlowDependencies,
  userId: string
): Promise<PasskeyList> {
  const now = deps.now();
  return deps.database.transaction(async (tx) =>
    listOf(await lockedPasskeys(tx, userId, now), now)
  );
}

/** A one-time challenge for a change in Settings or an email change. */
export async function settingsOptions(
  deps: PasskeyFlowDependencies,
  userId: string,
  request: PasskeyOptionsRequest
): Promise<PasskeyOptions> {
  const now = deps.now();
  const challenge = newChallenge();
  await dropExpiredChallenges(deps.database, now);
  return unwrap(
    await deps.database.transaction(async (tx) => {
      const rows = await lockedPasskeys(tx, userId, now);
      // A Bench session alone never sets up a first passkey, nor approves
      // anything without one: that passkey is made at sign-in, after X.
      if (firstPasskeyAllowed(rows)) return fail(refuse.noPasskey());
      const { usable } = effective(rows, now);
      if (request.purpose === "remove") {
        if (!usable.some((row) => row.id === request.passkeyId))
          return fail(refuse.notFound());
        // Said before the prompt; the removal asks again.
        if (!canRemove(rows, now)) return fail(refuse.lastPasskey());
        if (!canRemovePasskey(rows, request.passkeyId, now))
          return fail(refuse.lastApprover());
      }
      // The prompt offers only the passkeys that approve now, none in its hold.
      const approving = approvingPasskeys(rows, now);
      await tx.insert(webauthnChallenges).values({
        challenge,
        userId,
        purpose: request.purpose,
        passkeyId: request.purpose === "remove" ? request.passkeyId : null,
        target: request.purpose === "email" ? emailTarget(request.email) : null,
        expiresAt: new Date(now.getTime() + CHALLENGE_MS),
        createdAt: now,
      });
      if (request.purpose === "add") {
        const handle = (await memberOf(tx, userId)).xHandle;
        return ok<PasskeyOptions>({
          purpose: "add",
          creation: creationOptions(deps, challenge, handle, rows),
          approval: {
            rpId: deps.rpId,
            allowCredentials: descriptors(approving),
            timeoutMs: PASSKEY_TIMEOUT_MS,
          },
        });
      }
      return ok<PasskeyOptions>({
        purpose: request.purpose,
        options: assertionOptions(deps, challenge, approving),
      });
    })
  );
}

/**
 * An approval by a usable passkey past its hold, over `challenge`, from
 * locked rows: its row, or the refusal. A passkey in its first 6 days is
 * refused once its answer verified (`passkey_held`), and only then: whoever
 * can't sign with it learns nothing of it here.
 */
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
  if (heldUntil(row!, rows, now)) return fail(refuse.passkeyHeld());
  return ok(row!);
}

/** Adds a passkey, approved by a usable one. A member who never had one makes it at sign-in. */
export async function addPasskey(
  deps: PasskeyFlowDependencies,
  userId: string,
  input: { attestation: AttestationJSON; approval: AssertionJSON | null }
): Promise<PasskeyList> {
  const now = deps.now();
  const creationChallenge = challengeOf(input.attestation.clientDataJSON);
  const added = unwrap(
    await deps.database.transaction(async (tx) => {
      type Added = {
        rows: StoredPasskey[];
        email: string | null;
        stopped: StoredPasskey | null;
        /** When the new passkey's hold ends. */
        approvesFrom: Date;
      };
      if (
        !(await takeChallenge(
          tx,
          creationChallenge,
          { purpose: "add", userId },
          now
        ))
      )
        return fail(refuse.challengeExpired());
      const challengeBytes = fromBase64url(creationChallenge!);
      const verified = await checkedAttestation(
        deps,
        input.attestation,
        challengeBytes
      );
      if (!verified) return fail(refuse.passkeyRefused());
      const rows = await lockedPasskeys(tx, userId, now);
      if (firstPasskeyAllowed(rows)) return fail(refuse.noPasskey());
      const waiting = pendingRow(rows);
      if (!input.approval) return fail(refuse.wrongPasskey());
      const by = await approver(
        deps,
        rows,
        input.approval,
        addApprovalChallenge({
          creationChallenge: challengeBytes,
          credentialId: verified.credentialId,
          publicKey: verified.publicKey,
        }),
        now
      );
      if (!by.ok) return by;
      if (!canAdd(rows, now)) return fail(refuse.limitReached());
      await markUsed(tx, by.value.id, now);
      let inserted: StoredPasskey;
      try {
        inserted = await insertPasskey(tx, {
          userId,
          credentialId: input.attestation.credentialId,
          publicKey: verified.publicKey,
          transports: input.attestation.transports,
          // Later than every row before it: its 6 days' hold counts from here.
          createdAt: addedAt(rows, now),
          activatesAt: null,
        });
      } catch (error) {
        if (error instanceof CredentialTakenError)
          return fail(refuse.passkeyRefused());
        throw error;
      }
      // A passkey-approved change while a replacement waits stops it.
      if (waiting) await endPasskey(tx, waiting.id, "cancelled", now);
      return ok<Added>({
        rows: await lockedPasskeys(tx, userId, now),
        email: (await memberOf(tx, userId)).email,
        stopped: waiting,
        approvesFrom: new Date(inserted.createdAt.getTime() + PASSKEY_HOLD_MS),
      });
    })
  );
  notify(deps, added.email, (to) =>
    passkeyAddedMail({
      to,
      appUrl: deps.appUrl,
      first: false,
      approvesFrom: added.approvesFrom,
    })
  );
  notifyStopped(deps, added.email, added.stopped);
  return listOf(added.rows, now);
}

/** Removes a usable passkey (never the last), approved by a usable one, the removed one included. */
export async function removePasskey(
  deps: PasskeyFlowDependencies,
  userId: string,
  input: {
    passkeyId: string;
    approval: AssertionJSON;
    /** The Bench session the request came with: it stays, the member's others end. */
    keepSessionId: string | null;
  }
): Promise<PasskeyList> {
  const now = deps.now();
  const challenge = challengeOf(input.approval.clientDataJSON);
  const removed = unwrap(
    await deps.database.transaction(async (tx) => {
      type Removed = {
        rows: StoredPasskey[];
        email: string | null;
        stopped: StoredPasskey | null;
      };
      if (
        !(await takeChallenge(
          tx,
          challenge,
          { purpose: "remove", userId, passkeyId: input.passkeyId },
          now
        ))
      )
        return fail(refuse.challengeExpired());
      const rows = await lockedPasskeys(tx, userId, now);
      const { usable } = effective(rows, now);
      const waiting = pendingRow(rows);
      const target = usable.find((row) => row.id === input.passkeyId);
      if (!target) return fail(refuse.notFound());
      if (!canRemove(rows, now)) return fail(refuse.lastPasskey());
      if (!canRemovePasskey(rows, target.id, now))
        return fail(refuse.lastApprover());
      const by = await approver(
        deps,
        rows,
        input.approval,
        fromBase64url(challenge!),
        now
      );
      if (!by.ok) return by;
      await endPasskey(tx, target.id, "removed", now);
      if (by.value.id !== target.id) await markUsed(tx, by.value.id, now);
      if (waiting) await endPasskey(tx, waiting.id, "cancelled", now);
      await endOtherSessions(tx, userId, input.keepSessionId);
      return ok<Removed>({
        rows: await lockedPasskeys(tx, userId, now),
        email: (await memberOf(tx, userId)).email,
        stopped: waiting,
      });
    })
  );
  notify(deps, removed.email, (to) =>
    passkeyRemovedMail({ to, appUrl: deps.appUrl })
  );
  notifyStopped(deps, removed.email, removed.stopped);
  return listOf(removed.rows, now);
}

/** Stops a waiting replacement from Settings, approved by a usable passkey. */
export async function stopFromSettings(
  deps: PasskeyFlowDependencies,
  userId: string,
  input: { approval: AssertionJSON }
): Promise<PasskeyList> {
  const now = deps.now();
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
      if (waiting) await endPasskey(tx, waiting.id, "cancelled", now);
      return ok<Stopped>({
        rows: await lockedPasskeys(tx, userId, now),
        stopped: waiting,
        email: (await memberOf(tx, userId)).email,
      });
    })
  );
  notifyStopped(deps, result.email, result.stopped);
  return listOf(result.rows, now);
}

/**
 * An email change's approval (account-settings.ts), and the sign-up's
 * (onboarding.ts): a usable passkey's answer, past its hold, over the
 * challenge made for exactly this new address. A member who never had a
 * passkey can't set it: their passkey is made at sign-in first. A
 * passkey-approved change stops a replacement that waits: the stopped one
 * is answered, for its mail once the change is written (`notifyStopped`),
 * along with the address that mail goes to.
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
  const now = deps.now();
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
  if (waiting) await endPasskey(tx, waiting.id, "cancelled", now);
  return {
    stopped: waiting,
    email: waiting ? (await memberOf(tx, userId)).email : null,
  };
}
