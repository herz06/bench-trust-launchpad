"use client";

/**
 * The browser's Turnkey session, following bench-network's
 * apps/frontend/src/lib/turnkey/client.ts:
 * - sign-in: a new P-256 key in IndexedDB (non-extractable, `createApiKeyPair`),
 *   then the X authorization, with the pending login in localStorage;
 * - after X: the server binds the key to the X login and registers it with
 *   Turnkey (POST /api/auth/x); the browser stores Turnkey's session token;
 * - signing: `signWithTurnkey`, through signer.ts;
 * - sign-out: Bench's session ends and the key is deleted.
 * One session key name, so one signing session per browser.
 */
import { TurnkeyClient } from "@turnkey/core";
import type { Address, ReadonlyUint8Array } from "@solana/kit";
import {
  authorizeUrl,
  checkCallback,
  newPendingLogin,
  parsePendingLogin,
  PENDING_LOGIN_KEY,
  type AuthConfig,
} from "./pending-login";
import { signTurnkeySolanaTransaction } from "./signer";

export const TURNKEY_SESSION_KEY = "bench-turnkey";

export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

let configPromise: Promise<AuthConfig> | undefined;

/** Bench's public sign-in settings (GET /api/auth/config), loaded once. */
export function fetchAuthConfig(): Promise<AuthConfig> {
  configPromise ??= fetch("/api/auth/config", { cache: "no-store" })
    .then(async (response) => {
      const body = (await response.json().catch(() => null)) as
        (AuthConfig & { error?: { message?: string } }) | null;
      if (!response.ok || !body?.turnkeyApiUrl)
        throw new SignInError(
          body?.error?.message ?? "Sign-in with X isn't available"
        );
      return body;
    })
    .catch((error) => {
      configPromise = undefined;
      throw error;
    });
  return configPromise;
}

let clientPromise: Promise<TurnkeyClient> | undefined;

/** Turnkey's browser client, created once per page. */
export function getTurnkeyClient(): Promise<TurnkeyClient> {
  clientPromise ??= fetchAuthConfig()
    .then(async (config) => {
      const client = new TurnkeyClient({
        apiBaseUrl: config.turnkeyApiUrl,
        organizationId: config.organizationId,
      });
      await client.init();
      return client;
    })
    .catch((error) => {
      clientPromise = undefined;
      throw error;
    });
  return clientPromise;
}

const storageBlocked = () =>
  new SignInError(
    "This browser blocks site storage, where your signing key lives. Allow site data for Bench and try again."
  );

/** Starts "Sign in with X": a new session key, then the trip to X. */
export async function startXSignIn(
  returnTo = `${window.location.pathname}${window.location.search}`
): Promise<void> {
  const [config, client] = await Promise.all([
    fetchAuthConfig(),
    getTurnkeyClient(),
  ]);
  // A new key for every sign-in; an earlier session in this browser ends here.
  await client
    .clearSession({ sessionKey: TURNKEY_SESSION_KEY })
    .catch(() => {});
  await client.clearUnusedKeyPairs().catch(() => {});
  let publicKey: string;
  try {
    publicKey = await client.createApiKeyPair();
  } catch {
    throw storageBlocked();
  }
  const pending = newPendingLogin(publicKey, returnTo);
  try {
    window.localStorage.setItem(PENDING_LOGIN_KEY, JSON.stringify(pending));
  } catch {
    throw storageBlocked();
  }
  window.location.assign(await authorizeUrl(config, pending));
}

function takePendingLogin() {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(PENDING_LOGIN_KEY);
    window.localStorage.removeItem(PENDING_LOGIN_KEY);
  } catch {
    // Storage blocked: the pending login is gone, and the check below says so.
  }
  return parsePendingLogin(raw);
}

/**
 * Finishes the sign-in on the callback page: checks what X sent, has the
 * server sign the member in and register the key, then stores Turnkey's
 * session. Returns where to go next.
 */
export async function finishXSignIn(search: string): Promise<string> {
  const pending = takePendingLogin();
  const checked = checkCallback(pending, new URLSearchParams(search));
  const client = await getTurnkeyClient();
  if (!checked.ok || !pending) {
    await client.clearUnusedKeyPairs().catch(() => {});
    throw new SignInError(
      checked.ok ? "The X sign-in expired" : checked.reason
    );
  }
  const response = await fetch("/api/auth/x", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: checked.code,
      codeVerifier: pending.codeVerifier,
      publicKey: pending.publicKey,
    }),
  });
  const body = (await response.json().catch(() => null)) as {
    sessionJwt?: string;
    error?: { message?: string };
  } | null;
  if (!response.ok || !body?.sessionJwt) {
    await client.clearUnusedKeyPairs().catch(() => {});
    throw new SignInError(body?.error?.message ?? "X sign-in failed");
  }
  await client.storeSession({
    sessionToken: body.sessionJwt,
    sessionKey: TURNKEY_SESSION_KEY,
  });
  await client.setActiveSession({ sessionKey: TURNKEY_SESSION_KEY });
  return pending.returnTo;
}

/** This browser's signing session: until when it can sign, or null. */
export async function signingSession(): Promise<{ expiresAt: Date } | null> {
  const client = await getTurnkeyClient();
  const session = await client
    .getSession({ sessionKey: TURNKEY_SESSION_KEY })
    .catch(() => undefined);
  if (!session || session.expiry * 1000 <= Date.now()) return null;
  return { expiresAt: new Date(session.expiry * 1000) };
}

/** Signs a wire transaction with the member's Turnkey wallet (signer.ts checks the result). */
export async function signWithTurnkey(
  expectedAddress: Address,
  transaction: ReadonlyUint8Array
): Promise<Uint8Array> {
  const client = await getTurnkeyClient();
  await client.setActiveSession({ sessionKey: TURNKEY_SESSION_KEY });
  return signTurnkeySolanaTransaction(
    {
      getSession: () => client.getSession({ sessionKey: TURNKEY_SESSION_KEY }),
      fetchWallets: () => client.fetchWallets(),
      signTransaction: (params) => client.signTransaction(params),
    },
    { expectedAddress, transaction }
  );
}

/** Ends Bench's session and deletes this browser's signing key. */
export async function signOut(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  const client = await getTurnkeyClient().catch(() => null);
  await client
    ?.clearSession({ sessionKey: TURNKEY_SESSION_KEY })
    .catch(() => {});
  await client?.clearUnusedKeyPairs().catch(() => {});
}
