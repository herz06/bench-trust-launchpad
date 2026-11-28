import "server-only";
import { z } from "zod";
import {
  BENCH_HANDLE_RULE,
  benchHandleOf,
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
} from "../onboarding/rules";
import { TERMS_VERSION } from "../onboarding/terms";
import { assertionSchema, type AssertionJSON } from "../passkeys/wire";
import type {
  OnboardingErrorCode,
  OnboardingErrorPayload,
  OnboardingState,
} from "../onboarding/types";
import { OnboardingError } from "./onboarding";
import { bodyTooLarge, readJsonBody } from "./read-body";

/**
 * Signing up after the first X sign-in: the four routes (the route files
 * pass the real dependencies; tests pass their own):
 *
 *   GET  /api/onboarding           where the member stands
 *   POST /api/onboarding/terms     { version }: accept Bench's terms
 *   POST /api/onboarding/profile   { benchHandle, name, email, approval }:
 *                                  save the handle and the name, and mail
 *                                  a code; the address approved by a
 *                                  passkey of the member's, as in Settings
 *   POST /api/onboarding/confirm   { code }: confirm the address
 *
 * - **Every one is the signed-in member's own.** Who that is comes from
 *   their session and from nothing a browser sends. Any X account can sign
 *   up (docs/connections-and-approvals.md, section 3.7): being in the
 *   network is not asked for here.
 * - **The POSTs come from Bench's own pages:** a request without Bench's
 *   origin is refused before the session is read. The GET changes nothing,
 *   and a browser sends no origin with its own page's GET.
 * - **Each route has its own limit per member,** asked before anything is
 *   read or done.
 * - **The terms are accepted by their version.** A version that isn't the
 *   current one is `terms_changed`: the page then shows the text again.
 * - **What was typed is checked with the page's own rules**
 *   (app/lib/onboarding/rules.ts), and passed on as those rules keep it.
 *   Text that can't be a code is refused as a bad request and never counted
 *   as a wrong guess.
 * - **A POST that went through answers where the member stands now,** so
 *   the page needs no second request. Written out field by field: nothing
 *   else a dependency handed over can follow.
 * - Every answer is `private, no-store`.
 *
 * Errors answer `{ error: { code, message } }`, with `retryAfterSeconds`
 * where another code can't be asked for yet. Logs are fixed lines with a
 * route's name and a refusal's code: never an email address, a code, a
 * handle, a member or an error's own text.
 */

export type OnboardingAction = "state" | "terms" | "profile" | "confirm";

export type OnboardingHandlerDependencies = {
  sameOrigin(request: Request): boolean;
  /** The signed-in member's id; null if nobody is signed in. */
  memberId(): Promise<string | null>;
  /** Whether this member may ask this once more now (their rate limit). */
  allow(memberId: string, what: OnboardingAction): boolean;
  /** Where the member stands (onboarding.ts: onboardingState); null if there is no such member. */
  state(memberId: string): Promise<OnboardingState | null>;
  acceptTerms(memberId: string, version: string): Promise<void>;
  /**
   * `approval`: a passkey's answer over the challenge Bench made for this
   * address (POST /api/passkeys/options, purpose "email"), or null.
   */
  startSignUp(
    memberId: string,
    input: { benchHandle: string; name: string; email: string },
    approval: AssertionJSON | null
  ): Promise<void>;
  confirmSignUp(memberId: string, code: string): Promise<void>;
};

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: OnboardingErrorCode,
  message: string,
  retryAfterSeconds?: number
) {
  const body: OnboardingErrorPayload = {
    error:
      retryAfterSeconds === undefined
        ? { code, message }
        : { code, message, retryAfterSeconds },
  };
  return Response.json(body, { status, headers: PRIVATE });
}

const signedOut = () => errorResponse(401, "signed_out", "Sign in first");

const termsSchema = z.strictObject({ version: z.string().min(1).max(64) });
// No lengths here: a field that is too long is that field's own refusal.
// Without an approval the sign-up refuses it (`passkey_needed`), with words.
const profileSchema = z.strictObject({
  benchHandle: z.string(),
  name: z.string(),
  email: z.string(),
  approval: assertionSchema.nullable().optional(),
});
const confirmSchema = z.strictObject({ code: z.string().min(1).max(64) });

/** Where a member stands, as the routes send it: these fields, and nothing else that came with them. */
function stateOf(state: OnboardingState): OnboardingState {
  return {
    terms: { version: state.terms.version, accepted: state.terms.accepted },
    onboarded: state.onboarded,
    profile: {
      benchHandle: state.profile.benchHandle,
      name: state.profile.name,
      xHandle: state.profile.xHandle,
      xName: state.profile.xName,
    },
    pendingEmail: state.pendingEmail,
    codeExpiresAt: state.codeExpiresAt,
    resendAt: state.resendAt,
  };
}

/** The answer of a route that went through: where the member stands now. */
async function stateResponse(
  deps: OnboardingHandlerDependencies,
  memberId: string
): Promise<Response> {
  const state = await deps.state(memberId);
  // A session for a member the database doesn't have is nobody's.
  if (!state) return signedOut();
  return Response.json(stateOf(state), { headers: PRIVATE });
}

/**
 * Runs a route: who asks and whether they may, then `answer`. A refusal of
 * signing up itself is answered as it is and noted by its code; whatever
 * else goes wrong is noted as one fixed line and answered 503.
 */
async function handle(
  request: Request,
  deps: OnboardingHandlerDependencies,
  what: OnboardingAction,
  answer: (memberId: string) => Promise<Response>
): Promise<Response> {
  try {
    if (what !== "state" && !deps.sameOrigin(request))
      return errorResponse(
        403,
        "forbidden",
        "Send sign-up requests from Bench's own page"
      );
    const memberId = await deps.memberId();
    if (!memberId) return signedOut();
    if (!deps.allow(memberId, what))
      return errorResponse(
        429,
        "rate_limited",
        "Too many requests. Try again later."
      );
    return await answer(memberId);
  } catch (error) {
    if (error instanceof OnboardingError) {
      console.error(`[onboarding] ${what} refused: ${error.code}`);
      return errorResponse(
        error.status,
        error.code,
        error.message,
        error.retryAfterSeconds
      );
    }
    console.error(`[onboarding] ${what} failed`);
    return errorResponse(
      503,
      "unavailable",
      "Signing up isn't available right now. Please try again."
    );
  }
}

/** GET /api/onboarding (see above). */
export function handleOnboardingState(
  request: Request,
  deps: OnboardingHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "state", (memberId) =>
    stateResponse(deps, memberId)
  );
}

/** POST /api/onboarding/terms (see above). */
export function handleAcceptTerms(
  request: Request,
  deps: OnboardingHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "terms", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = termsSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(
        400,
        "bad_request",
        "Name the version of the terms you accept"
      );
    if (parsed.data.version !== TERMS_VERSION)
      return errorResponse(
        409,
        "terms_changed",
        "Bench's terms have changed. Read them again before you accept."
      );
    await deps.acceptTerms(memberId, parsed.data.version);
    return stateResponse(deps, memberId);
  });
}

/** POST /api/onboarding/profile (see above). */
export function handleSignUpProfile(
  request: Request,
  deps: OnboardingHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "profile", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = profileSchema.safeParse(requestBody.value);
    if (!parsed.success)
      return errorResponse(
        400,
        "bad_request",
        "Send a Bench handle, a name and an email address"
      );
    const benchHandle = benchHandleOf(parsed.data.benchHandle);
    if (benchHandle === null)
      return errorResponse(400, "invalid_handle", BENCH_HANDLE_RULE);
    const name = displayNameOf(parsed.data.name);
    if (name === null)
      return errorResponse(400, "invalid_name", DISPLAY_NAME_RULE);
    const email = emailOf(parsed.data.email);
    if (email === null) return errorResponse(400, "invalid_email", EMAIL_RULE);
    await deps.startSignUp(
      memberId,
      { benchHandle, name, email },
      parsed.data.approval ?? null
    );
    return stateResponse(deps, memberId);
  });
}

/** POST /api/onboarding/confirm (see above). */
export function handleConfirmEmail(
  request: Request,
  deps: OnboardingHandlerDependencies
): Promise<Response> {
  return handle(request, deps, "confirm", async (memberId) => {
    const requestBody = await readJsonBody(request);
    if (requestBody.tooLarge) return bodyTooLarge();
    const parsed = confirmSchema.safeParse(requestBody.value);
    const code = parsed.success ? emailCodeOf(parsed.data.code) : null;
    // Not a wrong guess: nothing is counted for text that can't be a code.
    if (code === null)
      return errorResponse(
        400,
        "bad_request",
        "Enter the six-digit code from the mail"
      );
    await deps.confirmSignUp(memberId, code);
    return stateResponse(deps, memberId);
  });
}
