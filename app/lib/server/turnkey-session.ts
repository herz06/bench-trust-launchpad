import "server-only";
import { z } from "zod";
import { serverEnv } from "./env";
import type { TurnkeyServer } from "./turnkey-server";

/**
 * The browser's Turnkey signing session (docs/connections-and-approvals.md,
 * Wallet authority, item 1). The browser makes the session key; the X sign-in's
 * OIDC token names it through its nonce; Bench's server, with the parent
 * organization's API key, asks Turnkey to register it on the member's
 * sub-organization (`oauthLogin`), then checks the token Turnkey returns, as
 * bench-network does, before anything relies on it.
 */

/** One signing device per member: a new sign-in ends the others. */
export const INVALIDATE_OTHER_SESSIONS = true;

export const READ_WRITE_SESSION = "SESSION_TYPE_READ_WRITE";

const claimsSchema = z.object({
  exp: z.number().int().positive(),
  public_key: z.string().min(1),
  session_type: z.string().min(1),
  user_id: z.string().min(1),
  organization_id: z.string().min(1),
  /** Set when the session was made under a session profile (Turnkey's "scoped" sessions). */
  session_profile_id: z.string().min(1).optional(),
});
export type SessionClaims = z.infer<typeof claimsSchema>;

/** Thrown when a session token from Turnkey doesn't check out. */
export class SessionTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionTokenError";
  }
}

function decodeClaims(token: string): SessionClaims {
  const payload = token.split(".")[1];
  if (!payload) throw new SessionTokenError("The session token can't be read");
  try {
    return claimsSchema.parse(
      JSON.parse(Buffer.from(payload, "base64").toString("utf8"))
    );
  } catch {
    throw new SessionTokenError("The session token can't be read");
  }
}

/** Checks the signature, organization, key, type and expiry of a session token. */
export async function verifyBrowserSession(
  turnkey: Pick<TurnkeyServer, "verifySessionSignature">,
  token: string,
  expected: {
    organizationId: string;
    publicKey: string;
    /** The profile it must be made under: Bench's signing-only one, where one is set. */
    sessionProfileId?: string;
  },
  now = Date.now()
): Promise<SessionClaims> {
  let valid = false;
  try {
    valid = await turnkey.verifySessionSignature(token);
  } catch {
    valid = false;
  }
  if (!valid)
    throw new SessionTokenError("The session token's signature is invalid");
  const claims = decodeClaims(token);
  if (claims.organization_id !== expected.organizationId)
    throw new SessionTokenError("The session is for another organization");
  if (claims.public_key !== expected.publicKey)
    throw new SessionTokenError("The session is for another key");
  if (expected.sessionProfileId) {
    // Bench's signing-only sessions: anything else could do more than sign.
    if (claims.session_profile_id !== expected.sessionProfileId)
      throw new SessionTokenError("The session isn't limited to signing");
  } else if (claims.session_type !== READ_WRITE_SESSION) {
    throw new SessionTokenError("The session can't sign");
  }
  if (claims.exp * 1000 <= now)
    throw new SessionTokenError("The session has expired");
  return claims;
}

/**
 * Registers the browser's key as a signing session on the member's
 * sub-organization until `expiresAt`, and returns Turnkey's checked token.
 */
export async function createBrowserSession(
  turnkey: TurnkeyServer,
  args: {
    organizationId: string;
    oidcToken: string;
    publicKey: string;
    expiresAt: Date;
  },
  now = Date.now()
): Promise<{ sessionJwt: string; expiresAt: Date }> {
  const expirationSeconds = Math.floor((args.expiresAt.getTime() - now) / 1000);
  if (expirationSeconds <= 0)
    throw new Error("The session would already have expired");
  const sessionProfileId = serverEnv.TURNKEY_SESSION_PROFILE_ID || undefined;
  const result = await turnkey.api.oauthLogin({
    organizationId: args.organizationId,
    oidcToken: args.oidcToken,
    publicKey: args.publicKey,
    expirationSeconds: String(expirationSeconds),
    invalidateExisting: INVALIDATE_OTHER_SESSIONS,
    // Signing only (decided 2026-11-25): such a session can't mint
    // sessions, add keys or export the wallet's key.
    ...(sessionProfileId ? { sessionProfileId } : {}),
  });
  if (!result.session)
    throw new SessionTokenError("Turnkey returned no session");
  const claims = await verifyBrowserSession(
    turnkey,
    result.session,
    {
      organizationId: args.organizationId,
      publicKey: args.publicKey,
      sessionProfileId,
    },
    now
  );
  return { sessionJwt: result.session, expiresAt: new Date(claims.exp * 1000) };
}
