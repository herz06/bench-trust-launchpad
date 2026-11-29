import "server-only";
import { randomBytes, randomInt } from "node:crypto";
import { pendingSignIns, recoveryCodes } from "@bench-network/db";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { base64url } from "../pull-keys/encoding";
import { RECOVERY_CODE_DIGITS, SIGN_IN_STEP_MS } from "../passkeys/wire";
import type { Database } from "./db";
import { serverEnv } from "./env";
import type { Transaction } from "./onboarding";
import {
  keyedHash,
  openSignInToken,
  sameText,
  sealSignInToken,
} from "./passkey-crypto";

/**
 * The step between X and the passkey at sign-in (migration 0014,
 * `pending_sign_ins`). X's identity token is the only thing that opens the
 * member's signing session (turnkey-session.ts), so it waits here, sealed to
 * its row, until the passkey is checked, and never reaches the browser.
 *
 * - **Found only by its cookie:** a random token in an HttpOnly cookie; the
 *   row's id is the token's keyed hash (`bench-step-id-v1`, since migration
 *   0019; the verification round's N-04), so nobody without the server's
 *   key makes a row that a token of their own finds. Never by member, never
 *   overwritten: each X sign-in makes its own row, so no step can be
 *   swapped for another's.
 * - **At most 10 minutes,** and never past X's token's own expiry less a
 *   minute.
 * - **One per browser:** a new X sign-in replaces the step the browser's
 *   cookie named, and no other. Another browser's sign-ins (whoever else
 *   holds the X account) never end this one's step, with a code or without
 *   (the second review's H-19; the passkey review's finding 4): no step is
 *   ended to make room. What is stored is bounded all the same: every step
 *   needs an X sign-in that X and Turnkey accepted, and those are capped
 *   (passkey-runtime.ts: 60 a minute in all, per server process), and each
 *   step lasts 10 minutes at most, after which the next X sign-in deletes
 *   it.
 * - **Taken once:** a sign-in deletes its row in the transaction that
 *   checks the passkey, before Turnkey is asked for the session.
 * - **A lost-passkey request drops X's token for good** (the database
 *   refuses to put one back): X and a code never open a session.
 * - **A confirmed code is bound under the server's key** (N-04): the right
 *   code writes `code_confirmed_at` with a MAC over the step's id, member,
 *   step, that time and the step's expiry (`confirmationHolds`). A lost
 *   passkey's new passkey is taken only from a step whose MAC holds, so a
 *   confirmation a database writer put on a step of their own, or a step
 *   they planted, confirms nothing.
 * - **The code is the member's, not the step's** (N-19; migration 0019's
 *   `recovery_codes`): one at a time, its keyed hash bound to the member and
 *   to when it was sent. Any of the member's steps takes a code mailed in
 *   its 10 minutes, so whoever else holds the X account and asks for codes
 *   only mails the member codes the member can use; five wrong tries end
 *   it, across steps, so guessing stays at 15 a day.
 */

/** The sign-in step's cookie: a host-only `__Host-` cookie in production. */
export function signInCookieName(): string {
  return serverEnv.NODE_ENV === "production"
    ? "__Host-bench_sign_in"
    : "bench_sign_in";
}

export function signInCookieOptions(expires: Date) {
  return { ...signInCookieAttributes(), expires };
}

/**
 * The cookie's attributes, for clearing it too: a `__Host-` cookie is only
 * replaced by one with the same Secure and Path, so a bare delete (Next's
 * `delete(name)` sends neither) leaves it in the browser.
 */
export function signInCookieAttributes() {
  return {
    httpOnly: true,
    // Set and read by Bench's own page after X sent the member back.
    sameSite: "strict" as const,
    secure: serverEnv.NODE_ENV === "production",
    path: "/",
  };
}

/** A step's id: its cookie token's keyed hash (N-04). Exported for tests. */
export const stepIdOf = (token: string) => keyedHash("bench-step-id-v1", token);

/** A new 32-byte challenge, base64url. */
export function newChallenge(): string {
  return base64url(randomBytes(32));
}

/** A lost passkey's new code: eight digits, each as likely as any other, leading zeros kept. */
export function newRecoveryCode(): string {
  return randomInt(0, 10 ** RECOVERY_CODE_DIGITS)
    .toString()
    .padStart(RECOVERY_CODE_DIGITS, "0");
}

/**
 * What is kept of a member's code: its keyed hash, under the codes' subkey
 * (passkey-crypto.ts: keyedHash), never the code, so a read of the database
 * doesn't give it; bound to the member and to when it was sent (N-19), so a
 * hash copied onto another member, or kept from an earlier code, takes no
 * code.
 */
export function recoveryCodeHash(
  memberId: string,
  sentAt: Date,
  code: string
): string {
  return keyedHash(
    "bench-code-hash-v1",
    `recovery:${memberId.toLowerCase()}:${sentAt.getTime()}:${code}`
  );
}

/** Whether `code` is the member's code sent at `sentAt`, in the same time whether or not it is. */
export function recoveryCodeMatches(
  stored: string,
  memberId: string,
  sentAt: Date,
  code: string
): boolean {
  return sameText(stored, recoveryCodeHash(memberId, sentAt, code));
}

/**
 * The MAC a right code writes on its step (N-04): over the step's id, its
 * member, its kind, when the code was confirmed and when the step runs out,
 * to the millisecond. Exported for tests.
 */
export function confirmationMacOf(
  step: Pick<PendingStep, "id" | "userId" | "expiresAt">,
  confirmedAt: Date
): string {
  return keyedHash(
    "bench-step-confirm-v1",
    JSON.stringify([
      step.id,
      step.userId.toLowerCase(),
      "recovery",
      confirmedAt.getTime(),
      step.expiresAt.getTime(),
    ])
  );
}

/**
 * Whether a lost-passkey step's code was confirmed by Bench: it is a
 * recovery step, and its confirmation's MAC holds for this step, member,
 * moment and expiry. A step marked confirmed without the server's key
 * isn't.
 */
export function confirmationHolds(step: PendingStep): boolean {
  if (
    step.step !== "recovery" ||
    !step.codeConfirmedAt ||
    !step.confirmationMac
  )
    return false;
  return sameText(
    step.confirmationMac,
    confirmationMacOf(step, step.codeConfirmedAt)
  );
}

export type PendingStep = typeof pendingSignIns.$inferSelect;

export type NewPendingStep = {
  userId: string;
  sessionPublicKey: string;
  oidcToken: string;
  /** passkey: sign in with one. create: a first passkey. */
  step: "passkey" | "create";
  challenge: string;
  /** When X's token expires, if it says. */
  tokenExpiresAt: Date | null;
  /** The cookie's token of the step this browser held until now, if any: the new step replaces it. */
  replaces?: string;
};

/** Writes a new step and returns its cookie token and when it runs out. */
export async function createPendingSignIn(
  database: Database,
  input: NewPendingStep,
  now: Date
): Promise<{ token: string; expiresAt: Date }> {
  const token = randomBytes(32).toString("base64url");
  const id = stepIdOf(token);
  const limit = now.getTime() + SIGN_IN_STEP_MS;
  const expiresAt = new Date(
    input.tokenExpiresAt
      ? Math.min(limit, input.tokenExpiresAt.getTime() - 60_000)
      : limit
  );
  if (expiresAt <= now)
    throw new Error("X's token runs out before a step could be taken");
  await database.transaction(async (tx) => {
    // Old steps go: the expired ones of anyone, and the one this browser held.
    await tx.delete(pendingSignIns).where(lt(pendingSignIns.expiresAt, now));
    if (input.replaces && input.replaces.length <= 100)
      await tx
        .delete(pendingSignIns)
        .where(eq(pendingSignIns.id, stepIdOf(input.replaces)));
    await tx.insert(pendingSignIns).values({
      id,
      userId: input.userId,
      sessionPublicKey: input.sessionPublicKey,
      oidcTokenCiphertext: sealSignInToken(id, input.userId, input.oidcToken),
      step: input.step,
      challenge: input.challenge,
      expiresAt,
      createdAt: now,
    });
    // No other step goes: not even another browser's of the same member.
  });
  return { token, expiresAt };
}

/** The live step a cookie names, locked for the transaction; null if there is none. */
export async function lockedPendingSignIn(
  tx: Transaction,
  token: string | undefined,
  now: Date
): Promise<PendingStep | null> {
  if (!token || token.length > 100) return null;
  const [row] = await tx
    .select()
    .from(pendingSignIns)
    .where(
      and(
        eq(pendingSignIns.id, stepIdOf(token)),
        gt(pendingSignIns.expiresAt, now)
      )
    )
    .for("update")
    .limit(1);
  return row ?? null;
}

/** X's token of a step that still has one. */
export function tokenOf(step: PendingStep): string {
  if (!step.oidcTokenCiphertext)
    throw new Error("This sign-in step can't open a session any more");
  return openSignInToken(step.id, step.userId, step.oidcTokenCiphertext);
}

export async function deletePendingSignIn(
  tx: Transaction,
  id: string
): Promise<void> {
  await tx.delete(pendingSignIns).where(eq(pendingSignIns.id, id));
}

/** One more wrong passkey on the step; answers the count. */
export async function countWrongPasskey(
  tx: Transaction,
  id: string
): Promise<number> {
  const [row] = await tx
    .update(pendingSignIns)
    .set({ attempts: sql`${pendingSignIns.attempts} + 1` })
    .where(eq(pendingSignIns.id, id))
    .returning({ attempts: pendingSignIns.attempts });
  return row?.attempts ?? Number.POSITIVE_INFINITY;
}

/**
 * Turns a passkey step into a lost-passkey request: X's token is dropped in
 * the same change. The step waits for the member's code (`liveCode`).
 */
export async function toRecovery(tx: Transaction, id: string): Promise<void> {
  await tx
    .update(pendingSignIns)
    .set({
      step: "recovery",
      oidcTokenCiphertext: null,
      codeHash: null,
      codeExpiresAt: null,
      codeSentAt: null,
      codeAttempts: 0,
      codeConfirmedAt: null,
      confirmationMac: null,
    })
    .where(eq(pendingSignIns.id, id));
}

/**
 * The right code: the request moves on to the new passkey, with a fresh
 * challenge, and the confirmation is bound under the server's key
 * (`confirmationHolds`).
 */
export async function confirmCode(
  tx: Transaction,
  step: Pick<PendingStep, "id" | "userId" | "expiresAt">,
  challenge: string,
  now: Date
): Promise<void> {
  await tx
    .update(pendingSignIns)
    .set({
      codeConfirmedAt: now,
      challenge,
      codeHash: null,
      confirmationMac: confirmationMacOf(step, now),
    })
    .where(eq(pendingSignIns.id, step.id));
}

// ---------------------------------------------------------------- a member's code

export type MemberCode = typeof recoveryCodes.$inferSelect;

/**
 * The member's code that can still be typed in: sent less than its 10
 * minutes ago and with fewer than `maxAttempts` wrong tries; null for none.
 * Read under the member's lock (passkey-store.ts: lockMember).
 */
export async function liveCode(
  tx: Transaction,
  userId: string,
  now: Date,
  maxAttempts: number
): Promise<MemberCode | null> {
  const [row] = await tx
    .select()
    .from(recoveryCodes)
    .where(eq(recoveryCodes.userId, userId))
    .limit(1);
  if (!row || row.expiresAt <= now || row.attempts >= maxAttempts) return null;
  return row;
}

/** The member's last code, live or not: when it was sent says when another may be. */
export async function lastCode(
  tx: Transaction,
  userId: string
): Promise<MemberCode | null> {
  const [row] = await tx
    .select()
    .from(recoveryCodes)
    .where(eq(recoveryCodes.userId, userId))
    .limit(1);
  return row ?? null;
}

/** A new code for the member, in place of the one before: no wrong tries yet. */
export async function putCode(
  tx: Transaction,
  code: { userId: string; hash: string; sentAt: Date; expiresAt: Date }
): Promise<void> {
  const values = {
    userId: code.userId,
    codeHash: code.hash,
    sentAt: code.sentAt,
    expiresAt: code.expiresAt,
    attempts: 0,
  };
  await tx
    .insert(recoveryCodes)
    .values(values)
    .onConflictDoUpdate({ target: recoveryCodes.userId, set: values });
}

/** One more wrong try on the member's code, whichever step it came from. */
export async function countWrongCode(
  tx: Transaction,
  userId: string
): Promise<void> {
  await tx
    .update(recoveryCodes)
    .set({ attempts: sql`${recoveryCodes.attempts} + 1` })
    .where(eq(recoveryCodes.userId, userId));
}

/** The right code is taken once: no other step can type it in afterwards. */
export async function takeCode(tx: Transaction, userId: string): Promise<void> {
  await tx.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId));
}

/**
 * Takes back a code that couldn't be mailed: only the one sent at `sentAt`,
 * never a newer one whose mail went out. The member can ask again at once.
 */
export async function dropCode(
  database: Database,
  userId: string,
  sentAt: Date
): Promise<void> {
  await database
    .delete(recoveryCodes)
    .where(
      and(eq(recoveryCodes.userId, userId), eq(recoveryCodes.sentAt, sentAt))
    );
}
