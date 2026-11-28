import "server-only";
import { users } from "@bench-network/db";
import { and, eq, isNotNull } from "drizzle-orm";
import { db, type Database } from "./db";
import { SESSION_DAYS } from "./session";
import { signInWithX } from "./signup";
import { createBrowserSession } from "./turnkey-session";
import type { TurnkeyServer } from "./turnkey-server";
import { checkTurnkeyWallet } from "./turnkey-wallet";
import { memberWalletDetails } from "./wallets";
import { completeXLogin, identityTokenExpiry } from "./x-oauth";

/**
 * Sign-in, in two halves around the passkey (docs/connections-and-approvals.md,
 * Wallet authority): X first, then the passkey, then the session. Nothing
 * here is logged: the pairing of member and wallet stays in memory.
 *
 * 1. `beginXSignIn`, after the browser comes back from X with a code: the X
 *    login through Turnkey, bound to the browser's session key; the member,
 *    signed in or signed up (phase 1's rules, open sign-up); the independent
 *    check that Turnkey's record of this X login is exactly the member's
 *    saved wallet. No session yet, no sign-in time written, and Turnkey's
 *    other sessions of the member stay as they are.
 * 2. `openSignInSession`, once the member's passkey was checked
 *    (passkey-flows.ts): the member's wallet read again, the browser's
 *    signing session registered by Turnkey and checked, and the sign-in's
 *    time written. The route then gives the Bench session the same expiry.
 *
 * A member Bench barred (scripts/bar-member.ts) is refused at both halves:
 * at X, before anything of Turnkey's record is read, and again right
 * before Turnkey is asked for a session, should the bar have come between.
 */

/** A barred member signing in: nothing goes on, and the page says so. */
export class MemberBarredError extends Error {
  constructor() {
    super("This account is barred from signing in");
    this.name = "MemberBarredError";
  }
}

/** Refuses a member Bench barred. */
async function refuseIfBarred(database: Database, userId: string) {
  const [barred] = await database
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, userId), isNotNull(users.barredAt)))
    .limit(1);
  if (barred) throw new MemberBarredError();
}

export type XSignInStart = {
  userId: string;
  /** X's identity token: never logged, sealed if it is kept (pending-sign-in.ts). */
  oidcToken: string;
  xHandle: string;
  /** When X's token runs out, if it says. */
  tokenExpiresAt: Date | null;
};

export async function beginXSignIn(
  turnkey: TurnkeyServer,
  input: { code: string; codeVerifier: string; publicKey: string },
  { database = db }: { database?: Database } = {}
): Promise<XSignInStart> {
  const identity = await completeXLogin(turnkey, input);
  const { userId } = await signInWithX(identity, turnkey.api, database, {
    recordLogin: false,
  });
  await refuseIfBarred(database, userId);
  const wallet = await memberWalletDetails(userId, database);
  if (!wallet) throw new Error("The member's wallet isn't ready yet");
  await checkTurnkeyWallet(turnkey.api, identity.oidcToken, wallet);
  return {
    userId,
    oidcToken: identity.oidcToken,
    xHandle: identity.handle,
    tokenExpiresAt: identityTokenExpiry(identity.oidcToken),
  };
}

export async function openSignInSession(
  turnkey: TurnkeyServer,
  input: { userId: string; oidcToken: string; publicKey: string },
  {
    database = db,
    now = Date.now(),
  }: { database?: Database; now?: number } = {}
): Promise<{ sessionJwt: string; expiresAt: Date }> {
  await refuseIfBarred(database, input.userId);
  const wallet = await memberWalletDetails(input.userId, database);
  if (!wallet) throw new Error("The member's wallet isn't ready yet");
  const session = await createBrowserSession(
    turnkey,
    {
      organizationId: wallet.turnkeySubOrganizationId,
      oidcToken: input.oidcToken,
      publicKey: input.publicKey,
      expiresAt: new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000),
    },
    now
  );
  await database
    .update(users)
    .set({ lastLoginAt: new Date(now) })
    .where(eq(users.id, input.userId));
  return session;
}
