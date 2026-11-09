import "server-only";
import { db, type Database } from "./db";
import { SESSION_DAYS } from "./session";
import { signInWithX } from "./signup";
import { createBrowserSession } from "./turnkey-session";
import type { TurnkeyServer } from "./turnkey-server";
import { checkTurnkeyWallet } from "./turnkey-wallet";
import { memberWalletDetails } from "./wallets";
import { completeXLogin } from "./x-oauth";

/**
 * The whole sign-in, after the browser comes back from X with a code:
 * 1. the X login through Turnkey, bound to the browser's session key;
 * 2. the member, signed in or signed up (phase 1's rules, open sign-up);
 * 3. the independent check: Turnkey's record of this X login is exactly the
 *    member's saved wallet;
 * 4. the browser's signing session, registered by Turnkey and checked.
 * The route then gives the Bench session the same expiry. Nothing here is
 * logged: the pairing of member and wallet stays in memory.
 */
export async function signInWithXAndTurnkey(
  turnkey: TurnkeyServer,
  input: { code: string; codeVerifier: string; publicKey: string },
  {
    database = db,
    now = Date.now(),
  }: { database?: Database; now?: number } = {}
): Promise<{ userId: string; sessionJwt: string; expiresAt: Date }> {
  const identity = await completeXLogin(turnkey, input);
  const { userId } = await signInWithX(identity, turnkey.api, database);

  const wallet = await memberWalletDetails(userId, database);
  if (!wallet) throw new Error("The member's wallet isn't ready yet");
  await checkTurnkeyWallet(turnkey.api, identity.oidcToken, wallet);

  const { sessionJwt, expiresAt } = await createBrowserSession(
    turnkey,
    {
      organizationId: wallet.turnkeySubOrganizationId,
      oidcToken: identity.oidcToken,
      publicKey: input.publicKey,
      expiresAt: new Date(now + SESSION_DAYS * 24 * 60 * 60 * 1000),
    },
    now
  );
  return { userId, sessionJwt, expiresAt };
}
