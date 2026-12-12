import "server-only";
import { createHash } from "node:crypto";
import { decryptCredentialBundle, generateP256KeyPair } from "@turnkey/crypto";
import { z } from "zod";
import { xHandleSchema } from "@/app/lib/x-handle";
import { serverEnv } from "./env";
import type { TurnkeyApi, TurnkeyServer, XLoginBundle } from "./turnkey-server";

/**
 * Sign in with X through Turnkey's OAuth 2.0 proxy (phase 1's x-oauth.ts, the
 * server half). The browser runs the X authorization itself, as bench-network
 * does, and sends back the code, its PKCE verifier and its new session key.
 * Turnkey holds the X app's client secret, exchanges the code and returns an
 * OIDC token carrying the X bearer token, encrypted to a key made per request.
 * The bearer token is used once, to read the X profile.
 *
 * The exchange is Turnkey's second version, in two steps (`exchangeXCode`):
 * the first one, which took the code as it is, ends on 2027-01-23.
 *
 * The token's nonce binds the sign-in to the browser's session key: Turnkey's
 * `oauthLogin` accepts only that key with this token (turnkey-session.ts).
 */

/** The browser's Turnkey session key: a compressed P-256 public key in lowercase hex. */
export const sessionPublicKeySchema = z
  .string()
  .regex(/^0[23][0-9a-f]{64}$/, "must be a compressed P-256 public key");

/** PKCE verifier (RFC 7636): 43 to 128 unreserved characters. */
export const codeVerifierSchema = z
  .string()
  .regex(/^[A-Za-z0-9\-._~]{43,128}$/, "must be a PKCE code verifier");

/**
 * The OIDC nonce Turnkey requires for a session key: SHA-256 of the key's hex
 * text, in hex (Turnkey's docs, "Nonce restrictions in OIDC tokens").
 */
export function sessionKeyNonce(publicKey: string): string {
  return createHash("sha256").update(publicKey, "utf8").digest("hex");
}

export type XIdentity = {
  xUserId: string;
  handle: string;
  name: string | null;
  avatarUrl: string | null;
  /** Turnkey's identity token for this sign-in. Never log or store it. */
  oidcToken: string;
};

function readClaims(token: string): Record<string, unknown> {
  const payload = token.split(".")[1];
  if (!payload) throw new Error("Invalid X identity token");
  const claims = JSON.parse(
    Buffer.from(payload, "base64url").toString("utf8")
  ) as unknown;
  if (!claims || typeof claims !== "object")
    throw new Error("Invalid X identity claims");
  return claims as Record<string, unknown>;
}

/** When X's identity token runs out, by its own `exp`; null if it doesn't say. */
export function identityTokenExpiry(token: string): Date | null {
  try {
    const exp = readClaims(token).exp;
    return typeof exp === "number" && Number.isFinite(exp)
      ? new Date(exp * 1000)
      : null;
  } catch {
    return null;
  }
}

/**
 * Runs one step of the exchange. A failed one is logged by its name and
 * Turnkey's error number, or the error's kind, and nothing else: X's code and
 * its verifier are secrets, and a message could repeat them. Turnkey's 7 says
 * that Bench's key may not do this step; 13 is its answer to a code X refused.
 */
async function exchangeStep<T>(name: string, run: () => Promise<T>) {
  try {
    return await run();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.error(
      `[x-login] ${name} failed: ${
        typeof code === "number"
          ? `Turnkey error ${code}`
          : error instanceof Error
            ? error.name
            : "unknown error"
      }`
    );
    throw error;
  }
}

/**
 * Exchanges an X login for Turnkey's identity token, in two steps: Turnkey's
 * enclave hands out a key made for this one exchange, good for 5 minutes, and
 * takes the login encrypted to it. A step that fails ends the sign-in: never
 * the old exchange instead.
 *
 * - X's code runs out after 30 seconds, and both steps wait for their turn
 *   among Turnkey's requests: passkey-runtime.ts holds back what wouldn't
 *   make it in time.
 * - Turnkey answers two requests with the same body as one, and the first
 *   step's body is the same for every member but for its time, in
 *   milliseconds. Two sent in the same one would share a key that works once:
 *   the throttle keeps them apart (turnkey-throttle.ts), so never call this
 *   past it.
 */
export async function exchangeXCode(
  turnkey: Pick<TurnkeyServer, "encryptXLogin"> & {
    api: Pick<TurnkeyApi, "initOauth2Authenticate" | "oauth2Authenticate">;
  },
  login: XLoginBundle
): Promise<string> {
  const { organizationId } = login;
  // Turnkey takes the id in lower case alone, and the encryption is bound to it.
  const oauth2CredentialId = login.oauth2CredentialId.toLowerCase();
  const target = await exchangeStep("asking Turnkey for a key", async () => {
    const { enclaveTargetMessage } = await turnkey.api.initOauth2Authenticate({
      organizationId,
      oauth2CredentialId,
      encryptionSuite: "TRANSPORT_ENCRYPTION_SUITE_ENCLAVE_ENCRYPT_V2",
    });
    if (!enclaveTargetMessage) throw new Error("Turnkey handed out no key");
    return enclaveTargetMessage;
  });
  const encrypted = await exchangeStep("encrypting the login", () =>
    turnkey.encryptXLogin({ ...login, oauth2CredentialId }, target)
  );
  return exchangeStep("exchanging the code", async () => {
    const { oidcToken } = await turnkey.api.oauth2Authenticate({
      organizationId,
      oauth2CredentialId,
      ...encrypted,
    });
    if (!oidcToken) throw new Error("X did not return an identity token");
    return oidcToken;
  });
}

/** Exchanges the X authorization code through Turnkey and reads the X profile. */
export async function completeXLogin(
  turnkey: TurnkeyServer,
  input: { code: string; codeVerifier: string; publicKey: string }
): Promise<XIdentity> {
  const bearerKeys = generateP256KeyPair();
  const oidcToken = await exchangeXCode(turnkey, {
    organizationId: serverEnv.TURNKEY_ORGANIZATION_ID,
    oauth2CredentialId: serverEnv.TURNKEY_X_OAUTH2_CREDENTIAL_ID,
    clientId: serverEnv.TURNKEY_X_CLIENT_ID,
    provider: "OAUTH2_PROVIDER_X",
    authCode: input.code,
    codeVerifier: input.codeVerifier,
    // Bench's own setting, never the browser's: X checks it against the app.
    redirectUri: serverEnv.X_REDIRECT_URI,
    nonce: sessionKeyNonce(input.publicKey),
    bearerTokenTargetPublicKey: bearerKeys.publicKeyUncompressed,
  });

  const encryptedBearerToken = readClaims(oidcToken).encrypted_bearer_token;
  if (typeof encryptedBearerToken !== "string" || !encryptedBearerToken) {
    throw new Error("Turnkey did not return an X bearer token");
  }
  const bearerToken = Buffer.from(
    decryptCredentialBundle(encryptedBearerToken, bearerKeys.privateKey),
    "hex"
  ).toString("utf8");

  const me = await turnkey.fetchXProfile(bearerToken);
  return {
    xUserId: me.id,
    handle: xHandleSchema.parse(me.username),
    name: me.name?.trim() || null,
    // X serves 48px "_normal" avatars by default; ask for the 200px version.
    avatarUrl: me.profile_image_url?.replace("_normal.", "_200x200.") ?? null,
    oidcToken,
  };
}
