"use client";

/**
 * The browser's Turnkey session, following bench-network's
 * apps/frontend/src/lib/turnkey/client.ts:
 * - sign-in: a new P-256 key in IndexedDB (non-extractable, `createApiKeyPair`),
 *   then the X authorization, with the pending login in localStorage;
 * - after X: the server checks the X login and holds the step between X
 *   and the passkey (POST /api/auth/x answers that step, with no session
 *   yet); the key waits in IndexedDB, unregistered, until the member's
 *   passkey passes (or a first passkey is made), and only then does the
 *   server register it with Turnkey and the browser store Turnkey's
 *   session token (app/lib/passkeys/sign-in-steps.ts has the steps);
 * - signing: `signWithTurnkey`, through signer.ts; Turnkey's refusals for
 *   its rate or quota are reported to Bench (refusal-report.ts; the
 *   verification round's N-01);
 * - sign-out: Bench's session ends and the key is deleted.
 * One session key name, so one signing session per browser.
 *
 * While a step is open nothing here clears unused key pairs: the step's key
 * is one of them until its session is stored.
 */
import { TurnkeyClient } from "@turnkey/core";
import type { Address, ReadonlyUint8Array } from "@solana/kit";
import {
  approveWithOptions,
  createPasskeyFromOptions,
  type CreatedPasskey,
} from "../passkeys/browser";
import {
  askBench,
  fallbackMessage,
  fromX,
  parseSignInMemo,
  RECOVERY_CODE_HINT,
  readReplacementRequested,
  readSignedIn,
  readSignInStep,
  SIGN_IN_MEMO_KEY,
  signInOpening,
  SignInError,
  stepIsOver,
  type SignInMemo,
} from "../passkeys/sign-in-steps";
import {
  PASSKEY_ROUTES,
  recoveryCodeSchema,
  type AssertionOptionsJSON,
  type CreationOptionsJSON,
  type PendingReplacement,
  type ReplacementRequested,
  type SignedIn,
  type SignInStep,
  type SignUpRequest,
} from "../passkeys/wire";
import { safeReturnTo } from "../return-to";
import {
  authorizeUrl,
  checkCallback,
  newPendingLogin,
  parsePendingLogin,
  PENDING_LOGIN_KEY,
  type AuthConfig,
} from "./pending-login";
import { browserPasskeyNote } from "../passkeys/settings-client";
import { reportTurnkeyRefusal } from "./refusal-report";
import { signTurnkeySolanaTransaction } from "./signer";
import { takeBotCheckToken } from "../passkeys/bot-check-token";

export const TURNKEY_SESSION_KEY = "bench-turnkey";

export { SignInError };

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
  new SignInError(fallbackMessage("storage_blocked"), "storage_blocked");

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

// ---------------------------------------------------------------- the open step, in this tab

/** The same as the tab keeps, for a browser whose sessionStorage refuses it: then only a reload loses the step. */
let memoOnPage: string | null = null;

/** What this tab keeps of its open step, or null; a stale one is removed. */
function readMemo(): SignInMemo | null {
  let raw: string | null = null;
  try {
    raw = window.sessionStorage.getItem(SIGN_IN_MEMO_KEY);
  } catch {
    // Storage blocked: the page's own copy below.
  }
  raw ??= memoOnPage;
  const memo = parseSignInMemo(raw);
  if (raw !== null && memo === null) forgetSignIn();
  return memo;
}

function writeMemo(memo: SignInMemo): void {
  memoOnPage = JSON.stringify(memo);
  try {
    window.sessionStorage.setItem(SIGN_IN_MEMO_KEY, memoOnPage);
  } catch {
    // Storage blocked: the page's copy carries the step.
  }
}

/** The open step's memo, or the refusal a step that is gone gets. */
function openStep(): SignInMemo {
  const memo = readMemo();
  if (!memo || memo.finished)
    throw new SignInError(fallbackMessage("step_expired"), "step_expired");
  return memo;
}

/** Forgets this tab's step (not the key: `abandonSignIn` clears that too). */
export function forgetSignIn(): void {
  memoOnPage = null;
  try {
    window.sessionStorage.removeItem(SIGN_IN_MEMO_KEY);
  } catch {
    // Nothing kept, nothing to forget.
  }
}

/** Ends the step in this browser: what the tab keeps, X's pending login and the unregistered key. */
export async function abandonSignIn(): Promise<void> {
  forgetSignIn();
  try {
    window.localStorage.removeItem(PENDING_LOGIN_KEY);
  } catch {
    // Storage blocked: nothing was kept there.
  }
  const client = await getTurnkeyClient().catch(() => null);
  await client?.clearUnusedKeyPairs().catch(() => {});
}

/** Starts over with X, back to where the member started from. */
export async function restartSignIn(returnTo: string): Promise<void> {
  forgetSignIn();
  // startXSignIn clears the old key and session itself.
  await startXSignIn(safeReturnTo(returnTo));
}

/** A request about the open step; a refusal that ends it ends it here too. */
async function askStep<T>(
  path: string,
  body: unknown,
  read: (json: unknown) => T | null
): Promise<T> {
  try {
    return await askBench(
      (input, init) => fetch(input, init),
      path,
      body,
      read
    );
  } catch (error) {
    if (error instanceof SignInError && stepIsOver(error.code))
      await abandonSignIn();
    throw error;
  }
}

/** The browser's prompt failed: its sentence, as the step's refusal. */
const promptFailed = (error: unknown) =>
  new SignInError(
    error instanceof Error && error.message
      ? error.message
      : fallbackMessage("prompt_failed"),
    "prompt_failed"
  );

// ---------------------------------------------------------------- the steps

export type SignInOpened =
  | { kind: "step"; step: SignInStep; returnTo: string }
  /** Signed in already: the waiting replacement to show again, or null to go on at once. */
  | {
      kind: "signed_in";
      replacement: PendingReplacement | null;
      returnTo: string;
    };

/**
 * What the callback page starts with: the step after what X sent, the step
 * this tab kept across a reload (the X code in the address is spent by
 * then), or a sign-in that already finished.
 */
export async function openSignIn(search: string): Promise<SignInOpened> {
  const memo = readMemo();
  let pendingLogin = false;
  try {
    pendingLogin = window.localStorage.getItem(PENDING_LOGIN_KEY) !== null;
  } catch {
    // Storage blocked: X's answer is checked against nothing, and says so.
  }
  switch (
    signInOpening({
      fromX: fromX(search),
      pendingLogin,
      memo,
      now: Date.now(),
    })
  ) {
    case "notice":
      return {
        kind: "signed_in",
        replacement: memo?.finished?.replacement ?? null,
        returnTo: memo?.returnTo ?? "/",
      };
    case "leave":
      forgetSignIn();
      return {
        kind: "signed_in",
        replacement: null,
        returnTo: memo?.returnTo ?? "/",
      };
    case "resume": {
      const returnTo = memo?.returnTo ?? "/";
      try {
        return { kind: "step", step: await resumeSignIn(), returnTo };
      } catch (error) {
        if (error instanceof SignInError && error.returnTo === null)
          throw new SignInError(error.message, error.code, returnTo);
        throw error;
      }
    }
    case "x": {
      const step = await finishXSignIn(search);
      return { kind: "step", step, returnTo: readMemo()?.returnTo ?? "/" };
    }
  }
}

/**
 * Finishes X's part on the callback page: checks what X sent, then has the
 * server check the X login (POST /api/auth/x). Answers the step after X:
 * the passkey, or a first passkey to create. No session yet. If an earlier
 * load of this tab already spent X's code, that load's step goes on.
 */
export async function finishXSignIn(search: string): Promise<SignInStep> {
  const pending = takePendingLogin();
  const kept = readMemo();
  if (!pending && kept && !kept.finished) return resumeSignIn();
  const checked = checkCallback(pending, new URLSearchParams(search));
  if (!checked.ok || !pending) {
    // No step is open in this tab: the key X's trip made is of no use.
    await abandonSignIn();
    throw new SignInError(
      checked.ok ? "The X sign-in expired" : checked.reason,
      "x_callback",
      pending?.returnTo ?? null
    );
  }
  // Ready by the time the session is stored (completeSignIn).
  void getTurnkeyClient().catch(() => {});
  // Kept before asking, so that an answer lost on the way can be asked for again.
  writeMemo({
    returnTo: pending.returnTo,
    publicKey: pending.publicKey,
    startedAt: Date.now(),
    finished: null,
  });
  try {
    return await askBench(
      (input, init) => fetch(input, init),
      PASSKEY_ROUTES.signInX,
      {
        code: checked.code,
        codeVerifier: pending.codeVerifier,
        publicKey: pending.publicKey,
        // Cloudflare's bot check, solved on this page before X's answer is
        // sent (the verification round's R-H-01; passkey-runtime.ts).
        turnstileToken: takeBotCheckToken(),
      },
      readSignInStep
    );
  } catch (error) {
    const refusal =
      error instanceof SignInError
        ? error
        : new SignInError(fallbackMessage("request_failed"), "request_failed");
    // Refused: no step was opened. Without an answer one may have been.
    if (refusal.code !== "request_failed") await abandonSignIn();
    throw new SignInError(refusal.message, refusal.code, pending.returnTo);
  }
}

/** The open step again, as Bench holds it (GET /api/auth/pending). */
export async function resumeSignIn(): Promise<SignInStep> {
  openStep();
  void getTurnkeyClient().catch(() => {});
  return askStep(PASSKEY_ROUTES.pending, undefined, readSignInStep);
}

/** "Continue with your passkey": the prompt, then Bench's check and the session. */
export async function signInWithPasskey(
  options: AssertionOptionsJSON
): Promise<SignedIn> {
  const memo = openStep();
  let approval;
  try {
    approval = await approveWithOptions(options);
  } catch (error) {
    throw promptFailed(error);
  }
  const signedIn = await askStep(
    PASSKEY_ROUTES.signInPasskey,
    { assertion: approval.assertion, publicKey: memo.publicKey },
    readSignedIn
  );
  // Settings marks the passkeys this browser has used "on this device".
  browserPasskeyNote.remember(approval.credentialId);
  return signedIn;
}

/** A member's first passkey: made on this device, then Bench opens the session. */
export async function createFirstPasskey(
  options: CreationOptionsJSON
): Promise<SignedIn> {
  const memo = openStep();
  let created;
  try {
    created = await createPasskeyFromOptions(options);
  } catch (error) {
    throw promptFailed(error);
  }
  const signedIn = await askStep(
    PASSKEY_ROUTES.signInCreate,
    { attestation: created.attestation, publicKey: memo.publicKey },
    readSignedIn
  );
  browserPasskeyNote.remember(created.credentialId);
  return signedIn;
}

/**
 * The sign-up's passkey line (since 2026-11-30): the passkey made on this
 * device, and nothing sent. It goes to Bench with the form
 * (finishFirstPasskey). The prompt opens straight from the press.
 */
export async function makeFirstPasskey(
  options: CreationOptionsJSON
): Promise<CreatedPasskey> {
  openStep();
  try {
    return await createPasskeyFromOptions(options);
  } catch (error) {
    throw promptFailed(error);
  }
}

/**
 * The sign-up's form with the passkey its line made: Bench saves both, or
 * neither, then opens the session (passkey-flows.ts: finishWithFirstPasskey).
 * A new member's form goes as `signUp`; a phase-1 member's typed address as
 * `email` (since 2026-11-30), confirmed with its code once signed in.
 */
export async function finishFirstPasskey(
  created: CreatedPasskey,
  form:
    | { signUp?: SignUpRequest; email?: never }
    | { email?: string; signUp?: never } = {}
): Promise<SignedIn> {
  const memo = openStep();
  const signedIn = await askStep(
    PASSKEY_ROUTES.signInCreate,
    {
      attestation: created.attestation,
      publicKey: memo.publicKey,
      ...(form.signUp ? { signUp: form.signUp } : {}),
      ...(form.email !== undefined ? { email: form.email } : {}),
    },
    readSignedIn
  );
  browserPasskeyNote.remember(created.credentialId);
  return signedIn;
}

/** "Lost your passkey?": a code to the confirmed email (again, after `resendAt`). */
export async function requestRecoveryCode(): Promise<SignInStep> {
  openStep();
  return askStep(PASSKEY_ROUTES.recoveryCode, {}, readSignInStep);
}

/** The code from the mail; answers the new passkey's step. */
export async function confirmRecoveryCode(code: string): Promise<SignInStep> {
  openStep();
  const checked = recoveryCodeSchema.safeParse(code);
  if (!checked.success) throw new SignInError(RECOVERY_CODE_HINT, "code_wrong");
  return askStep(
    PASSKEY_ROUTES.recoveryConfirm,
    { code: checked.data },
    readSignInStep
  );
}

/**
 * The lost passkey's replacement, made on this device. It works only from
 * `activatesAt`; no session now, so the step ends here, key and all.
 */
export async function createRecoveryPasskey(
  options: CreationOptionsJSON
): Promise<ReplacementRequested> {
  openStep();
  let created;
  try {
    created = await createPasskeyFromOptions(options);
  } catch (error) {
    throw promptFailed(error);
  }
  const requested = await askStep(
    PASSKEY_ROUTES.recoveryPasskey,
    { attestation: created.attestation },
    readReplacementRequested
  );
  browserPasskeyNote.remember(created.credentialId);
  await abandonSignIn();
  return requested;
}

/**
 * Stores the session Bench opened (as signing in did before the passkey
 * step) and answers where the member goes next. A waiting replacement is
 * kept, so a reload shows it again before the member goes on.
 */
export async function completeSignIn(signedIn: SignedIn): Promise<string> {
  const memo = readMemo();
  const returnTo = memo?.returnTo ?? "/";
  const client = await getTurnkeyClient();
  try {
    await client.storeSession({
      sessionToken: signedIn.sessionJwt,
      sessionKey: TURNKEY_SESSION_KEY,
    });
    await client.setActiveSession({ sessionKey: TURNKEY_SESSION_KEY });
  } catch {
    throw new SignInError(
      "Your session couldn't be kept in this browser. Allow site data for Bench and sign in with X again.",
      "storage_blocked",
      returnTo
    );
  }
  if (memo && signedIn.replacement)
    writeMemo({
      ...memo,
      finished: { replacement: signedIn.replacement, at: Date.now() },
    });
  else forgetSignIn();
  return returnTo;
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
    { expectedAddress, transaction, onRefusal: reportTurnkeyRefusal }
  );
}

/**
 * Ends Bench's session and deletes this browser's signing key. The session
 * at Turnkey stays until the member's next sign-in anywhere, which ends
 * every other session (`invalidateExisting`), or until its expiry: the
 * session's profile allows signing alone, so the session can't delete its
 * own key (since 2026-11-27, app/lib/server/session-profile.ts; from
 * 2026-11-25 until then sign-out deleted it).
 */
export async function signOut(): Promise<void> {
  await fetch("/api/auth/logout", { method: "POST" }).catch(() => {});
  const client = await getTurnkeyClient().catch(() => null);
  await client
    ?.clearSession({ sessionKey: TURNKEY_SESSION_KEY })
    .catch(() => {});
  await client?.clearUnusedKeyPairs().catch(() => {});
}
