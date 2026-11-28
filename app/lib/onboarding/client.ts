/**
 * Signing up, from the member's own browser
 * (app/lib/server/onboarding-handlers.ts):
 *
 *   fetchOnboarding()        → where the member stands
 *   acceptTerms(version)     → accepts the terms as the page showed them
 *   saveSignUp({ … }, approval) → saves the Bench handle and the name, and
 *                              sends a code to the email address, which
 *                              one of the member's passkeys approved
 *                              (app/lib/passkeys/settings-client.ts:
 *                              approveEmailChange)
 *   confirmEmail(code)       → confirms the address with that code
 *
 * Each answers with the member's new `OnboardingState`. Whatever Bench
 * refuses or fails at throws `OnboardingRequestError` with the server's
 * code and its sentence, or "request_failed" where Bench gave no answer
 * that can be read.
 *
 * Fetch is a parameter, so tests pass their own. No server-only code.
 */
import type { AssertionJSON } from "../passkeys/wire";
import type { FetchLike } from "../trusted-sale/client";
import type { OnboardingErrorCode, OnboardingState } from "./types";

export type OnboardingClientDeps = { fetch?: FetchLike };

/** Bench refused or failed a request: the server's code and message. */
export class OnboardingRequestError extends Error {
  constructor(
    readonly code: OnboardingErrorCode | "request_failed",
    message: string,
    readonly status: number,
    /** For "code_just_sent": how long until another code may be asked for. */
    readonly retryAfterSeconds: number | null = null
  ) {
    super(message);
    this.name = "OnboardingRequestError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** One request: the member's state as Bench answers it, or the refusal it gave. */
async function ask(
  deps: OnboardingClientDeps,
  path: string,
  body?: unknown
): Promise<OnboardingState> {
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
    throw new OnboardingRequestError(
      "request_failed",
      "Bench didn't answer. Check your connection and try again.",
      0
    );
  }
  const json = (await response.json().catch(() => null)) as
    | (Partial<OnboardingState> & {
        error?: {
          code?: OnboardingErrorCode;
          message?: string;
          retryAfterSeconds?: number;
        };
      })
    | null;
  if (!response.ok) {
    const seconds = json?.error?.retryAfterSeconds;
    throw new OnboardingRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      typeof seconds === "number" && Number.isFinite(seconds) ? seconds : null
    );
  }
  if (
    typeof json !== "object" ||
    json === null ||
    typeof json.terms !== "object" ||
    typeof json.profile !== "object"
  )
    throw new OnboardingRequestError(
      "request_failed",
      "Bench's answer can't be read",
      0
    );
  return json as OnboardingState;
}

/** Where the signed-in member stands with signing up. */
export function fetchOnboarding(
  deps: OnboardingClientDeps = {}
): Promise<OnboardingState> {
  return ask(deps, "/api/onboarding");
}

/** Accepts the terms of `version`: the one the page showed. */
export function acceptTerms(
  version: string,
  deps: OnboardingClientDeps = {}
): Promise<OnboardingState> {
  return ask(deps, "/api/onboarding/terms", { version });
}

/**
 * Saves the Bench handle and the name, and has a code sent to the email
 * address, with a passkey's approval of exactly that address: the email is
 * the way back to an account whose passkeys are lost.
 */
export function saveSignUp(
  input: { benchHandle: string; name: string; email: string },
  approval: AssertionJSON,
  deps: OnboardingClientDeps = {}
): Promise<OnboardingState> {
  return ask(deps, "/api/onboarding/profile", {
    benchHandle: input.benchHandle,
    name: input.name,
    email: input.email,
    approval,
  });
}

/** Confirms the email address with the code that was sent to it. */
export function confirmEmail(
  code: string,
  deps: OnboardingClientDeps = {}
): Promise<OnboardingState> {
  return ask(deps, "/api/onboarding/confirm", { code });
}
