import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { sessions, unkeyedSessions, users } from "@bench-network/db";
import { and, eq, gt, inArray, isNull, lt, ne, sql } from "drizzle-orm";
import { cookies } from "next/headers";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import { keyedHash, sameText } from "./passkey-crypto";

/**
 * Bench sessions (phase 1's session.ts): a random token in an HttpOnly cookie,
 * a hash of it in the `sessions` table. Same cookie names and table as phase
 * 1. A sign-in gives the session the Turnkey session's expiry, at most 30
 * days (turnkey-session.ts), so both end together.
 *
 * - **Keyed ids** (the second review's H-31): a session's id is its token's
 *   HMAC under a key derived from WALLET_ENCRYPTION_KEY (passkey-crypto.ts),
 *   no longer its plain SHA-256, so nobody without that key makes an id for
 *   a token of their own.
 * - **A row is bound to its member and its expiry** (the passkey review's
 *   finding 1): it carries a MAC over its id, member and expiry under a
 *   subkey of its own, checked, in constant time, on every lookup. The app's
 *   role may delete rows and insert them under any id it has read, so the
 *   id alone would let whoever got the app's database password put their
 *   own session's id onto another member's row, or give it a later expiry.
 *   With the MAC, a row written into the database without the key, a real
 *   id copied onto another member or another expiry included, opens no
 *   session for anyone; nor does a row without a MAC.
 * - **Sessions from before** keep working: those stored by the plain hash
 *   when migration 0018 ran are listed in `unkeyed_sessions`, and each is
 *   stored again under its keyed id, with its MAC, at its first use. The app
 *   can't add to that list, so no row written later is found by the plain
 *   hash.
 * - **A barred member** (scripts/bar-member.ts) has no session that counts,
 *   not even one made in the moment of the bar.
 *
 * What ends a session: signing out (here), a sign-in with a passkey on
 * another device, removing a passkey, a confirmed change of email, a
 * replacement taking effect, a bar, and its expiry. None of them but a new
 * sign-in and the expiry ends the browser's signing session at Turnkey.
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

/** A session's id in the `sessions` table: its token's keyed hash. Exported for tests. */
export function sessionIdOf(token: string): string {
  return keyedHash("bench-session-id-v1", token);
}

/** A session's id as it was stored until migration 0018: its token's SHA-256, in hex. */
export function unkeyedSessionIdOf(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * What binds a session's row to its member and its expiry: a MAC over the
 * three under the session rows' own subkey. The member's id in its
 * lowercase form, as Postgres hands a uuid back; the expiry to the
 * millisecond, as a Date carries it. Exported for tests.
 */
export function sessionMacOf(
  id: string,
  userId: string,
  expiresAt: Date
): string {
  return keyedHash(
    "bench-session-row-v1",
    JSON.stringify([id, userId.toLowerCase(), expiresAt.getTime()])
  );
}

/** A cookie's value that could be a token: anything else names no session. */
const tokenShaped = (token: string | undefined): token is string =>
  typeof token === "string" && token.length > 0 && token.length <= 200;

export type SessionUser = typeof users.$inferSelect;

/** Stores a new session and returns its token. Exported for tests. */
export async function insertSession(
  userId: string,
  expiresAt: Date,
  database: Database = db
): Promise<string> {
  const token = randomBytes(32).toString("base64url");
  const id = sessionIdOf(token);
  await database.insert(sessions).values({
    id,
    userId,
    expiresAt,
    mac: sessionMacOf(id, userId, expiresAt),
  });
  // Opportunistic cleanup of this user's expired sessions.
  await database
    .delete(sessions)
    .where(
      and(eq(sessions.userId, userId), lt(sessions.expiresAt, new Date()))
    );
  return token;
}

/**
 * The member of a live session with this id, unless they are barred, and
 * only if the row's MAC is the one Bench made for this id, this member and
 * this expiry.
 */
async function memberOfSession(
  database: Database,
  id: string,
  now: Date
): Promise<SessionUser | null> {
  const [row] = await database
    .select({
      user: users,
      userId: sessions.userId,
      expiresAt: sessions.expiresAt,
      mac: sessions.mac,
    })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.id, id),
        gt(sessions.expiresAt, now),
        isNull(users.barredAt)
      )
    )
    .limit(1);
  if (!row?.mac) return null;
  if (!sameText(row.mac, sessionMacOf(id, row.userId, row.expiresAt)))
    return null;
  return row.user;
}

/**
 * A session from before keyed ids, at its first use: if migration 0018
 * listed it, it is stored again under its keyed id, with its member, its
 * expiry and when it was made, and the MAC over them, in one transaction.
 * Taken first, so two requests at once move it once (the second waits for
 * the first, then finds nothing to take), and a sign-out in between leaves
 * nothing behind.
 */
async function rekeyUnkeyedSession(
  database: Database,
  token: string,
  now: Date
): Promise<void> {
  await database.transaction(async (tx) => {
    const unkeyedId = unkeyedSessionIdOf(token);
    const [taken] = await tx
      .delete(sessions)
      .where(
        and(
          eq(sessions.id, unkeyedId),
          gt(sessions.expiresAt, now),
          inArray(
            sessions.id,
            tx
              .select({ id: unkeyedSessions.id })
              .from(unkeyedSessions)
              .where(eq(unkeyedSessions.id, unkeyedId))
          )
        )
      )
      .returning({
        userId: sessions.userId,
        expiresAt: sessions.expiresAt,
        createdAt: sessions.createdAt,
      });
    if (!taken) return;
    const id = sessionIdOf(token);
    await tx
      .insert(sessions)
      .values({
        id,
        ...taken,
        mac: sessionMacOf(id, taken.userId, taken.expiresAt),
      })
      .onConflictDoNothing();
  });
}

/** The member a session token belongs to, while it hasn't expired. Exported for tests. */
export async function findSessionUser(
  token: string | undefined,
  database: Database = db
): Promise<SessionUser | null> {
  if (!tokenShaped(token)) return null;
  const now = new Date();
  const id = sessionIdOf(token);
  const member = await memberOfSession(database, id, now);
  if (member) return member;
  // Only a session from before keyed ids is left to look for.
  const [listed] = await database
    .select({ found: sql<number>`1` })
    .from(unkeyedSessions)
    .where(eq(unkeyedSessions.id, unkeyedSessionIdOf(token)))
    .limit(1);
  if (!listed) return null;
  await rekeyUnkeyedSession(database, token, now);
  return memberOfSession(database, id, now);
}

/** Deletes a session by its token, in either form. Exported for tests. */
export async function deleteSession(
  token: string,
  database: Database = db
): Promise<void> {
  await database
    .delete(sessions)
    .where(
      inArray(sessions.id, [sessionIdOf(token), unkeyedSessionIdOf(token)])
    );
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
        and(eq(sessions.userId, userId), ne(sessions.id, sessionIdOf(token)))
      );
  (await cookies()).set(sessionCookieName(), token, cookieOptions(expiresAt));
}

/**
 * The id of the session the request came with (the `sessions` row's id),
 * or null. A session from before keyed ids has it once it was read
 * (`getSessionUser`), which every route that keeps it does first.
 */
export async function currentSessionId(): Promise<string | null> {
  const token = (await cookies()).get(sessionCookieName())?.value;
  return tokenShaped(token) ? sessionIdOf(token) : null;
}

/** Reads the signed-in member from the session cookie, or null. Safe in Server Components. */
export async function getSessionUser(): Promise<SessionUser | null> {
  return findSessionUser((await cookies()).get(sessionCookieName())?.value);
}

/** Deletes the current session and clears the cookie. Route Handler or Server Function only. */
export async function destroySession() {
  const store = await cookies();
  const token = store.get(sessionCookieName())?.value;
  if (tokenShaped(token)) await deleteSession(token);
  store.delete({ name: sessionCookieName(), ...sessionCookieAttributes() });
}
