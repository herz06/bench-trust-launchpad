/**
 * The browser's half of "Sign in with X" before and after the trip to X, as
 * in bench-network: a pending login (state, PKCE verifier, the new session
 * key's public half, where to return) kept in localStorage for 10 minutes,
 * the X authorize URL, and the check of what X sends back. Pure functions, so
 * they're tested without a browser.
 */
import { z } from "zod";
import { safeReturnTo } from "../return-to";

export const PENDING_LOGIN_KEY = "bench-x-sign-in";
export const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;
/**
 * X OAuth 2.0 scopes: read access alone. Phase 1 also asked for
 * `offline.access`, a refresh token Bench never uses that would outlive the
 * sign-in (the second review's H-07; dropped 2026-11-27 after a sign-in
 * without it went through on Turnkey's test organization).
 */
export const X_SCOPES = "users.read tweet.read";

/** What the server's /api/auth/config hands the browser. */
export type AuthConfig = {
  turnkeyApiUrl: string;
  organizationId: string;
  xClientId: string;
  xAuthorizeUrl: string;
  redirectUri: string;
};

const pendingSchema = z.object({
  state: z.string().min(16),
  codeVerifier: z.string().regex(/^[A-Za-z0-9\-._~]{43,128}$/),
  publicKey: z.string().regex(/^0[23][0-9a-f]{64}$/),
  returnTo: z.string(),
  createdAt: z.number(),
});
export type PendingLogin = z.infer<typeof pendingSchema>;

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Random URL-safe text from the browser's CSPRNG. */
export function randomUrlSafe(byteLength = 32): string {
  return base64url(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** PKCE S256 challenge for a verifier (RFC 7636). */
export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier)
  );
  return base64url(new Uint8Array(digest));
}

/** A fresh pending login for a new session key. */
export function newPendingLogin(
  publicKey: string,
  returnTo: string,
  now = Date.now()
): PendingLogin {
  return pendingSchema.parse({
    state: randomUrlSafe(24),
    codeVerifier: randomUrlSafe(48),
    publicKey,
    returnTo: safeReturnTo(returnTo),
    createdAt: now,
  });
}

/** The X authorize URL for a pending login. */
export async function authorizeUrl(
  config: AuthConfig,
  pending: PendingLogin
): Promise<string> {
  const url = new URL(config.xAuthorizeUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.xClientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", X_SCOPES);
  url.searchParams.set("state", pending.state);
  url.searchParams.set(
    "code_challenge",
    await pkceChallenge(pending.codeVerifier)
  );
  url.searchParams.set("code_challenge_method", "S256");
  return url.toString();
}

/** Reads a stored pending login; null if missing, malformed or older than 10 minutes. */
export function parsePendingLogin(
  raw: string | null,
  now = Date.now()
): PendingLogin | null {
  if (!raw) return null;
  try {
    const pending = pendingSchema.parse(JSON.parse(raw));
    if (pending.createdAt + PENDING_LOGIN_TTL_MS <= now) return null;
    if (pending.createdAt > now + 60_000) return null;
    return { ...pending, returnTo: safeReturnTo(pending.returnTo) };
  } catch {
    return null;
  }
}

export type CallbackResult =
  { ok: true; code: string } | { ok: false; reason: string };

/** Checks what X sent back against the pending login. */
export function checkCallback(
  pending: PendingLogin | null,
  params: URLSearchParams
): CallbackResult {
  if (params.get("error"))
    return { ok: false, reason: "The X sign-in was cancelled" };
  if (!pending)
    return {
      ok: false,
      reason: "The X sign-in request expired. Please try again.",
    };
  if (params.get("state") !== pending.state)
    return { ok: false, reason: "The X sign-in state is invalid" };
  const code = params.get("code");
  if (!code) return { ok: false, reason: "X returned no authorization code" };
  return { ok: true, code };
}
