import "server-only";
import { users } from "@bench-network/db";
import { eq } from "drizzle-orm";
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
 */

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

/**
 * Both halves at once, without a passkey: the sign-in as it was before a
 * passkey was asked for at sign-in. Only the old one-step route uses it,
 * until the switch to the passkey's step.
 */
export async function signInWithXAndTurnkey(
  turnkey: TurnkeyServer,
  input: { code: string; codeVerifier: string; publicKey: string },
  {
    database = db,
    now = Date.now(),
  }: { database?: Database; now?: number } = {}
): Promise<{ userId: string; sessionJwt: string; expiresAt: Date }> {
  const start = await beginXSignIn(turnkey, input, { database });
  const session = await openSignInSession(
    turnkey,
    {
      userId: start.userId,
      oidcToken: start.oidcToken,
      publicKey: input.publicKey,
    },
    { database, now }
  );
  return { userId: start.userId, ...session };
}
