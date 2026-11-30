import "server-only";
import { z } from "zod";
import {
  botCheckTokenSchema,
  passkeyOptionsRequestSchema,
  recoveryConfirmRequestSchema,
  recoveryPasskeyRequestSchema,
  signInCreateRequestSchema,
  signInPasskeyRequestSchema,
  stopFromSettingsRequestSchema,
  stopRequestSchema,
  type PasskeyErrorCode,
  type PasskeyList,
  type PasskeyOptions,
  type ReplacementRequested,
  type SignInStep,
  type StopOptions,
  type StopResult,
} from "../passkeys/wire";
import { SettingsError } from "./account-settings";
import { OnboardingError } from "./onboarding";
import { PasskeyFlowError, type StartedStep } from "./passkey-flows";
import type { SignedInMember } from "./passkey-flows";
import {
  bodyTooLarge,
  MAX_PASSKEY_BODY_BYTES,
  readJsonBody,
} from "./read-body";
import { isTurnkeyRateLimited, TurnkeyBusyError } from "./turnkey-throttle";
import { WalletMismatchError } from "./turnkey-wallet";
import { MemberBarredError, type XSignInStart } from "./x-sign-in";
import { codeVerifierSchema, sessionPublicKeySchema } from "./x-oauth";

/**
 * The passkey routes (the route files pass the real dependencies,
 * passkey-runtime.ts; tests pass their own). What each does is in
 * passkey-flows.ts; here: who may ask, what a body must be, and what the
 * answer says.
 *
 *   POST /api/auth/x                 { code, codeVerifier, publicKey, turnstileToken }: X, then the step
 *   GET  /api/auth/pending           the step again (a reload)
 *   POST /api/auth/passkey           { assertion, publicKey }: sign in with a passkey
 *   POST /api/auth/passkey/create    { attestation, publicKey }: a first passkey
 *   POST /api/auth/recovery/code     {}: a code to replace the passkey
 *   POST /api/auth/recovery/confirm  { code }
 *   POST /api/auth/recovery/passkey  { attestation }: the new passkey, waiting 7 days
 *   POST /api/passkey-stop/options   {}: the signed-out stop page's challenge
 *   POST /api/passkey-stop           { assertion }: stop a waiting replacement
 *   GET  /api/passkeys               the member's passkey (Settings)
 *   POST /api/passkeys/options       { purpose, ... }: a challenge for a stop or an email change
 *   POST /api/passkeys/stop          { approval }
 *
 * One passkey per member (decided 2026-11-28): no route adds or removes one.
 *
 * - **The POSTs come from Bench's own pages:** a request without Bench's
 *   origin is refused before anything is read.
 * - **The sign-in step is the cookie's,** never the body's: the step routes
 *   read nothing else to find it, and the cookie is cleared when a step ends.
 * - **Settings is the signed-in member's own:** who that is comes from the
 *   session. A session is all it takes, as for the pull keys' relay: a
 *   member must be able to stop a hostile replacement whatever else waits.
 * - **Each route has its limit,** per browser address for the steps and the
 *   stop page, per member in Settings, and in all for X sign-ins (Turnkey's
 *   requests are few), counted only for a request whose body is one and
 *   whose bot check passed (Cloudflare Turnstile, bot-check.ts; the
 *   verification round's R-H-01), so junk can't fill it. A refused request
 *   has counted. The count of everyone's sign-ins logs each refusal. The stop page has no limit shared by
 *   everyone (the second review's H-01): its challenge is made without a row
 *   (passkey-flows.ts: stopPageOptions), and a stop counts per passkey once
 *   its answer verified, which only the passkey's holder can make happen.
 *   `GET /api/auth/pending` without a step cookie has no step to show: it is
 *   answered at once and counts nowhere (the second review's H-03), so other
 *   sites' pages can't fill a limit through their visitors' browsers.
 * - **Bodies are read with a cap,** 32 KiB, after the limit (read-body.ts;
 *   the second review's H-14): a larger one is refused with 413.
 * - Every answer is `private, no-store`. Errors answer
 *   `{ error: { code, message } }`; logs carry a route's name and a
 *   refusal's code, never a member, an address, a key or a code.
 */

export type PasskeyRoute =
  | "signInX"
  | "step"
  | "recovery"
  | "stopPage"
  /** The stop page's stops per passkey, counted once an answer verified. */
  | "stopCredential"
  | "settings"
  | "settingsChange";

export type PasskeyRouteDependencies = {
  sameOrigin(request: Request): boolean;
  /** Whether sign-in with X is set up on this server. */
  configured: boolean;
  /**
   * Whether this browser (by address), member or passkey may ask this once
   * more now; "all" is everyone's X sign-ins together. Asking counts.
   */
  allow(key: string, route: PasskeyRoute): boolean;
  /** The browser's address as a limit's key (passkey-runtime.ts: clientOf); never "all". */
  clientOf(request: Request): string;
  /**
   * Whether the X step's bot-check token is good (bot-check.ts), for this
   * request's client address. A dev build with dev mocks lets every one
   * through. Never throws.
   */
  botCheck(token: string | undefined, request: Request): Promise<boolean>;
  stepToken(): Promise<string | undefined>;
  setStepToken(token: string, expires: Date): Promise<void>;
  clearStepToken(): Promise<void>;
  /** The signed-in member; null if nobody is signed in. */
  member(): Promise<{ id: string } | null>;
  /** A new Bench session (cookie) for the member; their other sessions end. */
  createSession(userId: string, expiresAt: Date): Promise<void>;
  beginXSignIn(input: {
    code: string;
    codeVerifier: string;
    publicKey: string;
  }): Promise<XSignInStart>;
  /** `replaces`: the token of the step this browser's cookie named until now. */
  startStep(
    start: XSignInStart,
    publicKey: string,
    replaces: string | undefined
  ): Promise<StartedStep>;
  currentStep(token: string | undefined): Promise<SignInStep>;
  signIn(
    token: string | undefined,
    input: z.infer<typeof signInPasskeyRequestSchema>
  ): Promise<SignedInMember>;
  signInFirst(
    token: string | undefined,
    input: z.infer<typeof signInCreateRequestSchema>
  ): Promise<SignedInMember>;
  requestCode(token: string | undefined): Promise<SignInStep>;
  confirmCode(token: string | undefined, code: string): Promise<SignInStep>;
  finishRecovery(
    token: string | undefined,
    input: z.infer<typeof recoveryPasskeyRequestSchema>
  ): Promise<ReplacementRequested>;
  stopOptions(): Promise<StopOptions>;
  /** `allowVerified`: the limit per passkey, asked once an answer verified. */
  stopFromPage(
    input: z.infer<typeof stopRequestSchema>,
    allowVerified: (credentialId: string) => boolean
  ): Promise<StopResult>;
  list(userId: string): Promise<PasskeyList>;
  options(
    userId: string,
    request: z.infer<typeof passkeyOptionsRequestSchema>
  ): Promise<PasskeyOptions>;
  stop(
    userId: string,
    input: z.infer<typeof stopFromSettingsRequestSchema>
  ): Promise<PasskeyList>;
};

const HEADERS = { "cache-control": "private, no-store" };

function answer(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: HEADERS });
}

function refusal(
  code: PasskeyErrorCode,
  message: string,
  status: number,
  retryAfterSeconds?: number
): Response {
  return answer(
    {
      error: {
        code,
        message,
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
      },
    },
    status
  );
}

const forbidden = () =>
  refusal("forbidden", "Use Bench's own page for this", 403);
const rateLimited = () =>
  refusal(
    "rate_limited",
    "Too many requests. Wait a little and try again.",
    429
  );
const badRequest = () =>
  refusal("bad_request", "That request isn't one Bench takes here", 400);
const signedOut = () => refusal("signed_out", "Sign in first", 401);

/** What a route's body is under its schema, or the answer that refuses it: 413 for one over the cap, 400 for one that isn't the route's. */
async function bodyOf<T>(
  request: Request,
  schema: z.ZodType<T>
): Promise<{ ok: true; data: T } | { ok: false; refusal: Response }> {
  const body = await readJsonBody(request, MAX_PASSKEY_BODY_BYTES);
  if (body.tooLarge) return { ok: false, refusal: bodyTooLarge() };
  const parsed = schema.safeParse(body.value);
  return parsed.success
    ? { ok: true, data: parsed.data }
    : { ok: false, refusal: badRequest() };
}

/**
 * The step's answer without a step cookie: the flows' own refusal for a step
 * that isn't there (passkey-flows.ts: refuse.stepExpired), without asking the
 * database. Logged nowhere: anyone can ask for it.
 */
export const NO_STEP = {
  code: "step_expired",
  status: 410,
  message: "This sign-in has run out. Sign in with X again.",
} as const;

/** A flow's refusal as its answer; anything else as a fixed one, logged by kind. */
function failure(route: string, error: unknown): Response {
  if (error instanceof PasskeyFlowError) {
    console.error(`[passkeys] ${route} refused: ${error.code}`);
    return refusal(
      error.code,
      error.message,
      error.status,
      error.retryAfterSeconds
    );
  }
  // The sign-up's form, or a phase-1 member's typed address, sent with a
  // first passkey: its own sentence, the step kept (passkey-flows.ts:
  // finishWithFirstPasskey).
  if (error instanceof OnboardingError || error instanceof SettingsError) {
    console.error(`[passkeys] ${route} refused: sign-up ${error.code}`);
    return refusal(
      "sign_up_refused",
      error.message,
      error.status,
      error.retryAfterSeconds
    );
  }
  if (error instanceof WalletMismatchError) {
    console.error(`[passkeys] ${route} refused: wallet mismatch`);
    return refusal(
      "wallet_mismatch",
      "Your wallet couldn't be confirmed. Please contact Bench.",
      409
    );
  }
  if (error instanceof MemberBarredError) {
    console.error(`[passkeys] ${route} refused: barred`);
    return refusal(
      "barred",
      "This account is barred from signing in. Please contact Bench.",
      403
    );
  }
  // Turnkey's requests, taken for now: the throttle has logged which.
  if (error instanceof TurnkeyBusyError || isTurnkeyRateLimited(error)) {
    console.error(`[passkeys] ${route} refused: Turnkey busy`);
    return refusal(
      "rate_limited",
      "Too many sign-ins right now. Wait a minute, then sign in with X again.",
      429
    );
  }
  console.error(
    `[passkeys] ${route} failed`,
    error instanceof Error ? error.name : "unknown error"
  );
  return refusal(
    "sign_in_failed",
    "That didn't work. Sign in with X again.",
    400
  );
}

// ---------------------------------------------------------------- sign-in

const signInXSchema = z.object({
  code: z.string().min(1).max(2048),
  codeVerifier: codeVerifierSchema,
  publicKey: sessionPublicKeySchema,
  /** Cloudflare Turnstile's token from the sign-in page's widget (bot-check.ts). */
  turnstileToken: botCheckTokenSchema.optional(),
});

/** POST /api/auth/x: X's code; answers the passkey's step and sets its cookie. No session yet. */
export async function handleSignInX(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  if (!deps.configured)
    return refusal(
      "not_configured",
      "Sign-in with X isn't configured on this server",
      503
    );
  if (!deps.allow(deps.clientOf(request), "signInX")) return rateLimited();
  const body = await bodyOf(request, signInXSchema);
  if (!body.ok) return body.refusal;
  // The bot check, before everyone's count: junk that passes no check counts nowhere.
  if (!(await deps.botCheck(body.data.turnstileToken, request)))
    return refusal(
      "bot_check",
      "Bench couldn't confirm that a person is signing in. Reload the page and sign in with X again.",
      403
    );
  // Everyone's X sign-ins, for Turnkey's sake: only those whose body is one count.
  if (!deps.allow("all", "signInX")) {
    console.error("[passkeys] sign-in refused: everyone's count is full");
    return rateLimited();
  }
  try {
    const { code, codeVerifier, publicKey } = body.data;
    const start = await deps.beginXSignIn({ code, codeVerifier, publicKey });
    const started = await deps.startStep(
      start,
      body.data.publicKey,
      await deps.stepToken()
    );
    await deps.setStepToken(started.token, started.expiresAt);
    return answer(started.step);
  } catch (error) {
    return failure("sign-in", error);
  }
}

/** GET /api/auth/pending: the step the cookie names, again. Without the cookie: no step, counted nowhere. */
export async function handlePendingStep(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  const token = await deps.stepToken();
  if (!token) return refusal(NO_STEP.code, NO_STEP.message, NO_STEP.status);
  if (!deps.allow(deps.clientOf(request), "step")) return rateLimited();
  try {
    return answer(await deps.currentStep(token));
  } catch (error) {
    return failure("step", error);
  }
}

async function signedIn(
  deps: PasskeyRouteDependencies,
  result: SignedInMember
): Promise<Response> {
  await deps.createSession(result.userId, new Date(result.expiresAt));
  await deps.clearStepToken();
  return answer({
    sessionJwt: result.sessionJwt,
    expiresAt: result.expiresAt,
    replacement: result.replacement,
    replaced: result.replaced,
  });
}

/** POST /api/auth/passkey: the step's passkey answer; the sessions open. */
export async function handleSignInPasskey(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  if (!deps.allow(deps.clientOf(request), "step")) return rateLimited();
  const body = await bodyOf(request, signInPasskeyRequestSchema);
  if (!body.ok) return body.refusal;
  try {
    return await signedIn(
      deps,
      await deps.signIn(await deps.stepToken(), body.data)
    );
  } catch (error) {
    return failure("passkey", error);
  }
}

/**
 * POST /api/auth/passkey/create: a first passkey, with the sign-up's form
 * for a member who hasn't finished signing up (since 2026-11-30); the
 * sessions open.
 */
export async function handleSignInCreate(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  if (!deps.allow(deps.clientOf(request), "step")) return rateLimited();
  const body = await bodyOf(request, signInCreateRequestSchema);
  if (!body.ok) return body.refusal;
  try {
    return await signedIn(
      deps,
      await deps.signInFirst(await deps.stepToken(), body.data)
    );
  } catch (error) {
    return failure("first passkey", error);
  }
}

// ---------------------------------------------------------------- a lost passkey

/** POST /api/auth/recovery/code: a code to the confirmed address. */
export async function handleRecoveryCode(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  if (!deps.allow(deps.clientOf(request), "recovery")) return rateLimited();
  const body = await bodyOf(request, z.object({}).strict());
  if (!body.ok) return body.refusal;
  try {
    return answer(await deps.requestCode(await deps.stepToken()));
  } catch (error) {
    return failure("recovery code", error);
  }
}

/** POST /api/auth/recovery/confirm: the code; answers the new passkey's options. */
export async function handleRecoveryConfirm(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  if (!deps.allow(deps.clientOf(request), "recovery")) return rateLimited();
  const body = await bodyOf(request, recoveryConfirmRequestSchema);
  if (!body.ok) return body.refusal;
  try {
    return answer(
      await deps.confirmCode(await deps.stepToken(), body.data.code)
    );
  } catch (error) {
    return failure("recovery confirm", error);
  }
}

/** POST /api/auth/recovery/passkey: the new passkey, which waits. The step ends; no session. */
export async function handleRecoveryPasskey(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  if (!deps.allow(deps.clientOf(request), "recovery")) return rateLimited();
  const body = await bodyOf(request, recoveryPasskeyRequestSchema);
  if (!body.ok) return body.refusal;
  try {
    const requested = await deps.finishRecovery(
      await deps.stepToken(),
      body.data
    );
    await deps.clearStepToken();
    return answer(requested);
  } catch (error) {
    return failure("recovery passkey", error);
  }
}

// ---------------------------------------------------------------- the stop page

/** POST /api/passkey-stop/options: a challenge for the signed-out stop page. */
export async function handleStopOptions(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  // Per browser only: a challenge is made without a row, so nothing a flood
  // writes, and no count of everyone's that it could fill.
  if (!deps.allow(deps.clientOf(request), "stopPage")) return rateLimited();
  const body = await bodyOf(request, z.object({}).strict());
  if (!body.ok) return body.refusal;
  try {
    return answer(await deps.stopOptions());
  } catch (error) {
    return failure("stop options", error);
  }
}

/** POST /api/passkey-stop: any usable passkey of the member stops their waiting replacement. */
export async function handleStop(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  // Per browser, and per passkey once an answer verified: never a count of
  // everyone's, which a flood could fill while a member's stop waits.
  if (!deps.allow(deps.clientOf(request), "stopPage")) return rateLimited();
  const body = await bodyOf(request, stopRequestSchema);
  if (!body.ok) return body.refusal;
  try {
    return answer(
      await deps.stopFromPage(body.data, (credentialId) =>
        deps.allow(credentialId, "stopCredential")
      )
    );
  } catch (error) {
    return failure("stop", error);
  }
}

// ---------------------------------------------------------------- Settings

/** GET /api/passkeys: the signed-in member's passkey. */
export async function handlePasskeyList(
  deps: PasskeyRouteDependencies
): Promise<Response> {
  const member = await deps.member();
  if (!member) return signedOut();
  if (!deps.allow(member.id, "settings")) return rateLimited();
  try {
    return answer(await deps.list(member.id));
  } catch (error) {
    return failure("list", error);
  }
}

async function settingsChange<T>(
  request: Request,
  deps: PasskeyRouteDependencies,
  schema: z.ZodType<T>,
  route: string,
  run: (memberId: string, body: T) => Promise<unknown>
): Promise<Response> {
  if (!deps.sameOrigin(request)) return forbidden();
  const member = await deps.member();
  if (!member) return signedOut();
  if (!deps.allow(member.id, "settingsChange")) return rateLimited();
  const body = await bodyOf(request, schema);
  if (!body.ok) return body.refusal;
  try {
    return answer(await run(member.id, body.data));
  } catch (error) {
    return failure(route, error);
  }
}

/** POST /api/passkeys/options: a challenge for a stop or an email change. */
export function handlePasskeyOptions(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  return settingsChange(
    request,
    deps,
    passkeyOptionsRequestSchema,
    "options",
    (memberId, body) => deps.options(memberId, body)
  );
}

/** POST /api/passkeys/stop: a waiting replacement stopped from Settings. */
export function handleStopFromSettings(
  request: Request,
  deps: PasskeyRouteDependencies
): Promise<Response> {
  return settingsChange(
    request,
    deps,
    stopFromSettingsRequestSchema,
    "stop from settings",
    (memberId, body) => deps.stop(memberId, body)
  );
}
