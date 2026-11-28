import "server-only";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { pendingSignIns } from "@bench-network/db";
import { and, asc, eq, gt, isNull, lt, ne, sql } from "drizzle-orm";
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
 *   row's id is the token's SHA-256. Never by member, never overwritten:
 *   each X sign-in makes its own row, so no step can be swapped for
 *   another's.
 * - **At most 10 minutes,** and never past X's token's own expiry less a
 *   minute.
 * - **One per browser:** a new X sign-in replaces the step the browser's
 *   cookie named, and no other. Another browser's sign-ins (whoever else
 *   holds the X account) never end this one's step (the second review's
 *   H-19). A member keeps at most ten live steps without a code, to bound
 *   what is stored: beyond those the oldest go, but never a step whose
 *   code was sent, so a lost passkey's request in flight stays.
 * - **Taken once:** a sign-in deletes its row in the transaction that
 *   checks the passkey, before Turnkey is asked for the session.
 * - **A lost-passkey request drops X's token for good** (the database
 *   refuses to put one back): X and a code never open a session.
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

const idOf = (token: string) =>
  createHash("sha256").update(token).digest("hex");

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
 * What a step keeps of its code: the code's keyed hash, under the codes'
 * subkey (passkey-crypto.ts: keyedHash), never the code. A read of the
 * database doesn't give it.
 */
export function recoveryCodeHash(code: string): string {
  return keyedHash("bench-code-hash-v1", `recovery:${code}`);
}

/**
 * Whether `code` is the step's, in the same time whether or not it is. Only
 * a keyed hash counts: a code mailed before keyed hashes had six digits,
 * and is asked for again.
 */
export function recoveryCodeMatches(stored: string, code: string): boolean {
  return sameText(stored, recoveryCodeHash(code));
}

/** At most this many live steps per member without a code; a step whose code was sent is never ended for room. */
export const LIVE_STEPS_PER_MEMBER = 10;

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
  const id = idOf(token);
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
        .where(eq(pendingSignIns.id, idOf(input.replaces)));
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
    // Beyond the member's newest steps without a code, the oldest go, never
    // the new one. A step whose code was sent stays (they are few: 3 codes
    // a day).
    const others = await tx
      .select({ id: pendingSignIns.id })
      .from(pendingSignIns)
      .where(
        and(
          eq(pendingSignIns.userId, input.userId),
          ne(pendingSignIns.id, id),
          isNull(pendingSignIns.codeSentAt),
          isNull(pendingSignIns.codeConfirmedAt)
        )
      )
      .orderBy(asc(pendingSignIns.createdAt), asc(pendingSignIns.id));
    for (const old of others.slice(
      0,
      Math.max(0, others.length - (LIVE_STEPS_PER_MEMBER - 1))
    ))
      await tx.delete(pendingSignIns).where(eq(pendingSignIns.id, old.id));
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
      and(eq(pendingSignIns.id, idOf(token)), gt(pendingSignIns.expiresAt, now))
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

/** Turns a passkey step into a lost-passkey request: X's token is dropped in the same change. */
export async function toRecovery(
  tx: Transaction,
  id: string,
  code: { hash: string; expiresAt: Date; sentAt: Date }
): Promise<void> {
  await tx
    .update(pendingSignIns)
    .set({
      step: "recovery",
      oidcTokenCiphertext: null,
      codeHash: code.hash,
      codeExpiresAt: code.expiresAt,
      codeSentAt: code.sentAt,
      codeAttempts: 0,
      codeConfirmedAt: null,
    })
    .where(eq(pendingSignIns.id, id));
}

/** Takes a code back that couldn't be mailed: the member can ask again at once. */
export async function withoutCode(
  database: Database,
  id: string
): Promise<void> {
  await database
    .update(pendingSignIns)
    .set({
      codeHash: null,
      codeExpiresAt: null,
      codeSentAt: null,
      codeAttempts: 0,
    })
    .where(eq(pendingSignIns.id, id));
}

export async function countWrongCode(
  tx: Transaction,
  id: string
): Promise<void> {
  await tx
    .update(pendingSignIns)
    .set({ codeAttempts: sql`${pendingSignIns.codeAttempts} + 1` })
    .where(eq(pendingSignIns.id, id));
}

/** The right code: the request moves on to the new passkey, with a fresh challenge. */
export async function confirmCode(
  tx: Transaction,
  id: string,
  challenge: string,
  now: Date
): Promise<void> {
  await tx
    .update(pendingSignIns)
    .set({ codeConfirmedAt: now, challenge, codeHash: null })
    .where(eq(pendingSignIns.id, id));
}
