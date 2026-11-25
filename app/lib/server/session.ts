import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { sessions, users } from "@bench-network/db";
import { and, eq, gt, lt, ne } from "drizzle-orm";
import { cookies } from "next/headers";
import { db, type Database } from "./db";
import { serverEnv } from "./env";

/**
 * Bench sessions (phase 1's session.ts): a random token in an HttpOnly cookie,
 * its SHA-256 in the `sessions` table. Same cookie names, hashing, table and
 * 30 days as phase 1, so phase-1 sessions stay valid at go-live. A sign-in
 * gives the session the Turnkey session's expiry, so both end together.
 */

export const SESSION_DAYS = 30;

export function sessionCookieName() {
  return serverEnv.NODE_ENV === "production"
    ? "__Host-bench_session"
    : "bench_session";
}

function cookieOptions(expires: Date) {
  return { ...sessionCookieAttributes(), expires };
}

/**
 * The cookie's attributes, for clearing it too: a `__Host-` cookie is only
 * replaced by one with the same Secure and Path, so a bare delete (Next's
 * `delete(name)` sends neither) leaves it in the browser.
 */
export function sessionCookieAttributes() {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: serverEnv.NODE_ENV === "production",
    path: "/",
  };
}

function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

/** A session's id in the `sessions` table: the hash of its token. Exported for tests. */
export function sessionIdOf(token: string): string {
  return hashToken(token);
}

export type SessionUser = typeof users.$inferSelect;

/** Stores a new session and returns its token. Exported for tests. */
export async function insertSession(
  userId: string,
  expiresAt: Date,
  database: Database = db
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  await database
    .insert(sessions)
    .values({ id: hashToken(token), userId, expiresAt });
  // Opportunistic cleanup of this user's expired sessions.
  await database
    .delete(sessions)
    .where(
      and(eq(sessions.userId, userId), lt(sessions.expiresAt, new Date()))
    );
  return token;
}

/** The member a session token belongs to, while it hasn't expired. Exported for tests. */
export async function findSessionUser(
  token: string | undefined,
  database: Database = db
): Promise<SessionUser | null> {
  if (!token || token.length > 200) return null;
  const [row] = await database
    .select({ user: users })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(eq(sessions.id, hashToken(token)), gt(sessions.expiresAt, new Date()))
    )
    .limit(1);
  return row?.user ?? null;
}

/** Deletes a session by its token. Exported for tests. */
export async function deleteSession(
  token: string,
  database: Database = db
): Promise<void> {
  await database.delete(sessions).where(eq(sessions.id, hashToken(token)));
}

/**
 * Creates a session and sets the cookie. Only call from a Route Handler or
 * Server Function. Defaults to phase 1's 30 days. With `endOthers`, the
 * member's other Bench sessions end: a sign-in with a passkey leaves one
 * device signed in, as the signing session does (turnkey-session.ts).
 */
export async function createSession(
  userId: string,
  expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000),
  options: { endOthers?: boolean; database?: Database } = {}
) {
  const database = options.database ?? db;
  const token = await insertSession(userId, expiresAt, database);
  if (options.endOthers)
    await database
      .delete(sessions)
      .where(
        and(eq(sessions.userId, userId), ne(sessions.id, hashToken(token)))
      );
  (await cookies()).set(sessionCookieName(), token, cookieOptions(expiresAt));
}

/** The hash of the session the request came with (the `sessions` row's id), or null. */
export async function currentSessionId(): Promise<string | null> {
  const token = (await cookies()).get(sessionCookieName())?.value;
  return token && token.length <= 200 ? hashToken(token) : null;
}

/** Reads the signed-in member from the session cookie, or null. Safe in Server Components. */
export async function getSessionUser(): Promise<SessionUser | null> {
  return findSessionUser((await cookies()).get(sessionCookieName())?.value);
}

/** Deletes the current session and clears the cookie. Route Handler or Server Function only. */
export async function destroySession() {
  const store = await cookies();
  const token = store.get(sessionCookieName())?.value;
  if (token) await deleteSession(token);
  store.delete({ name: sessionCookieName(), ...sessionCookieAttributes() });
}
