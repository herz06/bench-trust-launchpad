import "server-only";
import { z } from "zod";
import { serverEnv } from "./env";
import {
  profileDifferences,
  SESSION_PROFILE_NAME,
  SESSION_PROFILE_SCOPE,
  SESSION_PROFILE_SECONDS,
} from "./session-profile";
import type { TurnkeyServer } from "./turnkey-server";

/**
 * The browser's Turnkey signing session (docs/connections-and-approvals.md,
 * Wallet authority, item 1). The browser makes the session key; the X sign-in's
 * OIDC token names it through its nonce; Bench's server, with the parent
 * organization's API key, asks Turnkey to register it on the member's
 * sub-organization (`oauthLogin`), then checks the token Turnkey returns, as
 * bench-network does, before anything relies on it.
 *
 * Before a process's first login, Bench's server reads the profile behind
 * TURNKEY_SESSION_PROFILE_ID and checks that it is Bench's (its name, scope
 * and 30 days; the passkey review's finding 9): a login under a weaker
 * profile would already have ended the member's other sessions and
 * registered the browser's key before the token's check could refuse it.
 * Until that check passes, no sign-in asks Turnkey for a session.
 */

/** One signing device per member: a new sign-in ends the others. */
export const INVALIDATE_OTHER_SESSIONS = true;

/**
 * How far past the profile's 30 days a token's expiry may lie: Turnkey
 * counts the 30 days from its own clock, which may be a little ahead of
 * this server's.
 */
export const EXPIRY_SKEW_MS = 5 * 60_000;

const claimsSchema = z.object({
  exp: z.number().int().positive(),
  public_key: z.string().min(1),
  session_type: z.string().min(1),
  user_id: z.string().min(1),
  organization_id: z.string().min(1),
  /** Set when the session was made under a session profile (Turnkey's "scoped" sessions). */
  session_profile_id: z.string().min(1).optional(),
  /** The profile's scope, as the session was made under it. */
  scope: z.string().min(1).optional(),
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

/**
 * Checks the signature, organization, key, profile and expiry of a session
 * token. Only Bench's signing-only kind passes (the second review's H-12):
 * made under Bench's profile by its id, and named and scoped as Bench's
 * profile is (Turnkey sets `session_type` to the profile's name, and
 * `scope` to its scope), so a production id that names a weaker profile is
 * refused. No read-write session passes, wherever no profile is set. And it
 * lasts at most the profile's 30 days (H-09).
 */
export async function verifyBrowserSession(
  turnkey: Pick<TurnkeyServer, "verifySessionSignature">,
  token: string,
  expected: {
    organizationId: string;
    publicKey: string;
    /** The profile it must be made under: Bench's signing-only one. */
    sessionProfileId: string;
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
  // Bench's signing-only sessions: anything else could do more than sign.
  if (
    !expected.sessionProfileId ||
    claims.session_profile_id !== expected.sessionProfileId
  )
    throw new SessionTokenError("The session isn't limited to signing");
  if (
    claims.session_type !== SESSION_PROFILE_NAME ||
    claims.scope !== SESSION_PROFILE_SCOPE
  )
    throw new SessionTokenError(
      "The session's profile isn't Bench's signing-only one"
    );
  if (claims.exp * 1000 <= now)
    throw new SessionTokenError("The session has expired");
  if (claims.exp * 1000 > now + SESSION_PROFILE_SECONDS * 1000 + EXPIRY_SKEW_MS)
    throw new SessionTokenError("The session lasts longer than 30 days");
  return claims;
}

// ---------------------------------------------------------------- the profile, before any login

/**
 * How long a failed check of the profile holds: meanwhile every sign-in is
 * refused without asking Turnkey, then the next one asks again.
 */
export const PROFILE_RECHECK_MS = 30_000;

/** Thrown when Bench's session profile isn't known to be Bench's: no session is asked for. */
export class SessionProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionProfileError";
  }
}

/**
 * Resolves once the profile `sessionProfileId` of the parent organization
 * `organizationId` is known to be Bench's; throws a SessionProfileError
 * otherwise. `now` is the sign-in's clock, in milliseconds.
 */
export type ProfileCheck = (
  turnkey: Pick<TurnkeyServer, "api">,
  profile: { organizationId: string; sessionProfileId: string },
  now: number
) => Promise<void>;

/** Reads the parent organization's profiles and compares the one Bench names with Bench's. */
async function readProfile(
  turnkey: Pick<TurnkeyServer, "api">,
  organizationId: string,
  sessionProfileId: string
): Promise<void> {
  let differences: string[];
  try {
    const { sessionProfiles } = await turnkey.api.getSessionProfiles({
      organizationId,
    });
    differences = profileDifferences(sessionProfiles ?? [], sessionProfileId);
  } catch (error) {
    // Turnkey's words could name the organization: the kind of failure only.
    console.error(
      "[turnkey] sign-ins refused: the session profile couldn't be read:",
      error instanceof Error ? error.name : "unknown error"
    );
    throw new SessionProfileError("Bench's session profile couldn't be read");
  }
  if (differences.length > 0) {
    console.error(
      `[turnkey] sign-ins refused: TURNKEY_SESSION_PROFILE_ID isn't Bench's profile: ${differences.join("; ")}`
    );
    throw new SessionProfileError("The session profile isn't Bench's");
  }
}

/**
 * A check of the profile for one process: a pass is kept for the process's
 * life (Turnkey can't change a profile), a failure for `recheckMs`, and
 * sign-ins that come while it is being read wait for that one read.
 */
export function createProfileCheck(
  recheckMs = PROFILE_RECHECK_MS
): ProfileCheck {
  const passed = new Set<string>();
  const failed = new Map<string, { at: number; error: SessionProfileError }>();
  const reading = new Map<string, Promise<void>>();
  return async (turnkey, { organizationId, sessionProfileId }, now) => {
    const key = JSON.stringify([organizationId, sessionProfileId]);
    if (passed.has(key)) return;
    const last = failed.get(key);
    // A clock that went back asks again rather than wait.
    if (last && now >= last.at && now - last.at < recheckMs) throw last.error;
    let read = reading.get(key);
    if (!read) {
      read = readProfile(turnkey, organizationId, sessionProfileId)
        .then(
          () => {
            passed.add(key);
            failed.delete(key);
          },
          (error: unknown) => {
            const refused =
              error instanceof SessionProfileError
                ? error
                : new SessionProfileError(
                    "Bench's session profile couldn't be read"
                  );
            failed.set(key, { at: now, error: refused });
            throw refused;
          }
        )
        .finally(() => reading.delete(key));
      reading.set(key, read);
    }
    return read;
  };
}

/** This server process's check: the one every sign-in goes through. */
export const sessionProfileCheck = createProfileCheck();

/**
 * Registers the browser's key as a signing session on the member's
 * sub-organization until `expiresAt`, and returns Turnkey's checked token,
 * with when it ends: the token's expiry, at most 30 days from now, which the
 * Bench session gets too. Without Bench's profile it asks Turnkey for
 * nothing: a session without it could export the wallet's key. Nor before
 * the profile is checked to be Bench's (`profile.check`, in the parent
 * organization `profile.organizationId`).
 */
export async function createBrowserSession(
  turnkey: TurnkeyServer,
  args: {
    organizationId: string;
    oidcToken: string;
    publicKey: string;
    expiresAt: Date;
  },
  now = Date.now(),
  sessionProfileId: string = serverEnv.TURNKEY_SESSION_PROFILE_ID,
  profile: { organizationId: string; check: ProfileCheck } = {
    organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
    check: sessionProfileCheck,
  }
): Promise<{ sessionJwt: string; expiresAt: Date }> {
  const expirationSeconds = Math.min(
    Math.floor((args.expiresAt.getTime() - now) / 1000),
    SESSION_PROFILE_SECONDS
  );
  if (expirationSeconds <= 0)
    throw new Error("The session would already have expired");
  if (!sessionProfileId)
    throw new SessionTokenError("Bench's session profile isn't set");
  await profile.check(
    turnkey,
    { organizationId: profile.organizationId, sessionProfileId },
    now
  );
  const result = await turnkey.api.oauthLogin({
    organizationId: args.organizationId,
    oidcToken: args.oidcToken,
    publicKey: args.publicKey,
    expirationSeconds: String(expirationSeconds),
    invalidateExisting: INVALIDATE_OTHER_SESSIONS,
    // Signing only (decided 2026-11-25): such a session can't mint
    // sessions, add keys or export the wallet's key.
    sessionProfileId,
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
  return {
    sessionJwt: result.session,
    expiresAt: new Date(
      Math.min(claims.exp * 1000, now + SESSION_PROFILE_SECONDS * 1000)
    ),
  };
}
