/**
 * A member's email address and display name, from their own browser
 * (app/lib/server/account-settings-handlers.ts):
 *
 *   fetchAccountSettings()     → the member's settings
 *   changeDisplayName(name)    → saves a new display name
 *   startEmailChange(email, approval)
 *                              → sends a code to a new email address, with
 *                                a current passkey's approval of it
 *   confirmEmailChange(code)   → confirms the new address with that code
 *   cancelEmailChange()        → drops a change that is waiting for its code
 *
 * The approval comes from app/lib/passkeys/settings-client.ts
 * (approveEmailChange): the email is the way back to an account whose
 * passkeys are lost, so a copied Bench session alone mustn't redirect it.
 *
 * Each answers with the member's `AccountSettings` as they stand now.
 * Whatever Bench refuses or fails at throws `SettingsRequestError` with the
 * server's code and its sentence, or "request_failed" where Bench gave no
 * answer that can be read.
 *
 * Fetch is a parameter, so tests pass their own. No server-only code.
 */
import type { AssertionJSON } from "../passkeys/wire";
import type { FetchLike } from "../trusted-sale/client";
import type { AccountSettings, SettingsErrorCode } from "./types";

export type SettingsClientDeps = { fetch?: FetchLike };

/** Bench refused or failed a request: the server's code and message. */
export class SettingsRequestError extends Error {
  constructor(
    readonly code: SettingsErrorCode | "request_failed",
    message: string,
    readonly status: number,
    /** For "code_just_sent": how long until another code may be asked for. */
    readonly retryAfterSeconds: number | null = null
  ) {
    super(message);
    this.name = "SettingsRequestError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const textOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const secondsOrNull = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isFinite(value));

/** An answer's settings, field by field; null if it isn't a member's settings. */
function settingsOf(json: unknown): AccountSettings | null {
  // Whatever else isn't an object has none of the fields.
  if (json === null) return null;
  const {
    benchHandle,
    name,
    email,
    emailProven,
    emailOnFile,
    emailOnFileMasked,
    emailNewUntil,
    pendingEmail,
    codeExpiresAt,
    resendAt,
  } = json as Record<string, unknown>;
  if (
    !textOrNull(benchHandle) ||
    !textOrNull(name) ||
    !textOrNull(email) ||
    typeof emailProven !== "boolean" ||
    typeof emailOnFile !== "boolean" ||
    !textOrNull(emailOnFileMasked) ||
    !secondsOrNull(emailNewUntil) ||
    !textOrNull(pendingEmail) ||
    !secondsOrNull(codeExpiresAt) ||
    !secondsOrNull(resendAt)
  )
    return null;
  return {
    benchHandle,
    name,
    email,
    emailProven,
    emailOnFile,
    emailOnFileMasked,
    emailNewUntil,
    pendingEmail,
    codeExpiresAt,
    resendAt,
  };
}

/** One request: the member's settings as Bench answers them, or the refusal it gave. */
async function ask(
  deps: SettingsClientDeps,
  path: string,
  body?: unknown
): Promise<AccountSettings> {
  let response;
  try {
    response = await (deps.fetch ?? defaultFetch)(
      path,
      body === undefined
        ? { method: "GET", cache: "no-store" }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          }
    );
  } catch {
    throw new SettingsRequestError(
      "request_failed",
      "Bench didn't answer. Check your connection and try again.",
      0
    );
  }
  const json = (await response.json().catch(() => null)) as {
    error?: {
      code?: SettingsErrorCode;
      message?: string;
      retryAfterSeconds?: number;
    };
  } | null;
  if (!response.ok) {
    const seconds = json?.error?.retryAfterSeconds;
    throw new SettingsRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      typeof seconds === "number" && Number.isFinite(seconds) ? seconds : null
    );
  }
  const settings = settingsOf(json);
  if (settings === null)
    throw new SettingsRequestError(
      "request_failed",
      "Bench's answer can't be read",
      0
    );
  return settings;
}

/** The signed-in member's own settings. */
export function fetchAccountSettings(
  deps: SettingsClientDeps = {}
): Promise<AccountSettings> {
  return ask(deps, "/api/settings");
}

/** Saves a new display name. The Bench handle stays as it is. */
export function changeDisplayName(
  name: string,
  deps: SettingsClientDeps = {}
): Promise<AccountSettings> {
  return ask(deps, "/api/settings/name", { name });
}

/**
 * Has a code sent to a new email address, with a current passkey's approval
 * of exactly that address (also to send a new code). The confirmed one
 * stays the member's until the new one is confirmed.
 */
export function startEmailChange(
  email: string,
  approval: AssertionJSON,
  deps: SettingsClientDeps = {}
): Promise<AccountSettings> {
  return ask(deps, "/api/settings/email", { email, approval });
}

/** Confirms the new email address with the code that was sent to it. */
export function confirmEmailChange(
  code: string,
  deps: SettingsClientDeps = {}
): Promise<AccountSettings> {
  return ask(deps, "/api/settings/email/confirm", { code });
}

/** Drops a change of the email address that is waiting for its code. */
export function cancelEmailChange(
  deps: SettingsClientDeps = {}
): Promise<AccountSettings> {
  return ask(deps, "/api/settings/email/cancel", {});
}

/** A code to the address on file Bench never proved, to confirm it as it is (since 2026-11-30). */
export function confirmEmailOnFile(
  deps: SettingsClientDeps = {}
): Promise<AccountSettings> {
  return ask(deps, "/api/settings/email/on-file", {});
}
