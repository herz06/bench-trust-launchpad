import "server-only";
import { cookies } from "next/headers";
import { after } from "next/server";
import { allowCodeMail } from "./code-mail-limit";
import { db } from "./db";
import { serverEnv } from "./env";
import { newEmailCode } from "./onboarding";
import { serverMailer } from "./outside-runtime";
import {
  addPasskey,
  confirmRecoveryCode,
  currentSignInStep,
  finishRecovery,
  finishWithFirstPasskey,
  finishWithPasskey,
  passkeyList,
  removePasskey,
  requestRecoveryCode,
  settingsOptions,
  startSignInStep,
  stopFromPage,
  stopFromSettings,
  stopPageOptions,
  type PasskeyFlowDependencies,
} from "./passkey-flows";
import type {
  PasskeyRoute,
  PasskeyRouteDependencies,
} from "./passkey-handlers";
import {
  signInCookieAttributes,
  signInCookieName,
  signInCookieOptions,
} from "./pending-sign-in";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { createSession, currentSessionId, getSessionUser } from "./session";
import { turnkeyServer } from "./turnkey-server";
import { beginXSignIn } from "./x-sign-in";

/**
 * The passkey routes' dependencies for this server: Bench's database, the
 * Turnkey organization (the fake one in dev builds), the server's mailer
 * (Resend, or a dev build's outbox), Next's `after` for notices, the
 * sign-in step's cookie, the session's member, and each route's limit.
 *
 * Limits, per server instance (in memory, like every limit here): what
 * protects a member is counted in the database (wrong passkeys per step,
 * codes and wrong codes per member, passkey-flows.ts); these only bound
 * floods.
 *
 * - `signInX`: 20 per browser in 10 minutes, and 60 a minute in all: each
 *   X sign-in asks Turnkey several times, and Turnkey's requests are shared
 *   by everyone (turnkey-throttle.ts).
 * - `step`: 60 per browser in 10 minutes (a step's answers and reloads).
 * - `recovery`: 20 per browser in 10 minutes.
 * - `stopPage`: 20 per browser in 10 minutes, and 120 a minute in all: it
 *   is signed out, and each challenge it hands out is a row.
 * - `settings`: 120 per member in 10 minutes (a page reads its list when it
 *   loads); `settingsChange`: 30 per member in 10 minutes.
 */

const MINUTE = 60_000;

export const PASSKEY_LIMITS: Record<
  PasskeyRoute,
  { limit: number; windowMs: number }
> = {
  signInX: { limit: 20, windowMs: 10 * MINUTE },
  step: { limit: 60, windowMs: 10 * MINUTE },
  recovery: { limit: 20, windowMs: 10 * MINUTE },
  stopPage: { limit: 20, windowMs: 10 * MINUTE },
  settings: { limit: 120, windowMs: 10 * MINUTE },
  settingsChange: { limit: 30, windowMs: 10 * MINUTE },
};

/** X sign-ins in all, per minute. */
export const SIGN_INS_PER_MINUTE = 60;
/** The stop page's answers in all, per minute. */
export const STOP_PAGE_PER_MINUTE = 120;

const limiters = Object.fromEntries(
  Object.entries(PASSKEY_LIMITS).map(([route, { limit, windowMs }]) => [
    route,
    createRateLimiter(limit, windowMs),
  ])
) as Record<PasskeyRoute, (key: string) => boolean>;
const allSignIns = createRateLimiter(SIGN_INS_PER_MINUTE, MINUTE);
const allStops = createRateLimiter(STOP_PAGE_PER_MINUTE, MINUTE);

/** Whether this browser or member may ask this route once more now. Asking counts. */
export function allowPasskeyRoute(key: string, route: PasskeyRoute): boolean {
  if (route === "signInX" && key === "all") return allSignIns("all");
  if (route === "stopPage" && key === "all") return allStops("all");
  return limiters[route](`${route}:${key}`);
}

/** The browser's address as the proxy in front of Bench gives it; one key for all without one. */
export function clientOf(request: Request): string {
  return (
    request.headers.get("cf-connecting-ip") ??
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ??
    "unknown"
  ).slice(0, 64);
}

/** The flows' dependencies for this server. */
export async function passkeyFlowDependencies(): Promise<PasskeyFlowDependencies> {
  const [turnkey, mailer] = await Promise.all([
    turnkeyServer(),
    serverMailer(),
  ]);
  return {
    database: db,
    turnkey,
    send: (mail) => mailer.send(mail),
    later: (task) =>
      after(async () => {
        await task();
      }),
    allowCodeMail: (address) => allowCodeMail(address, "sign-in"),
    newCode: newEmailCode,
    now: () => new Date(),
    rpId: serverEnv.PASSKEY_RP_ID,
    origin: serverEnv.PASSKEY_ORIGIN,
    appUrl: serverEnv.APP_URL,
  };
}

/** The passkey routes' dependencies for this server (see above). The route files pass nothing. */
export function passkeyRouteDependencies(): PasskeyRouteDependencies {
  let flows: Promise<PasskeyFlowDependencies> | undefined;
  const deps = () => (flows ??= passkeyFlowDependencies());
  return {
    sameOrigin: isSameOrigin,
    configured: serverEnv.SIGN_IN_CONFIGURED,
    allow: allowPasskeyRoute,
    clientOf,
    async stepToken() {
      return (await cookies()).get(signInCookieName())?.value;
    },
    async setStepToken(token, expires) {
      (await cookies()).set(
        signInCookieName(),
        token,
        signInCookieOptions(expires)
      );
    },
    async clearStepToken() {
      (await cookies()).delete({
        name: signInCookieName(),
        ...signInCookieAttributes(),
      });
    },
    async member() {
      const user = await getSessionUser();
      return user ? { id: user.id } : null;
    },
    currentSessionId,
    async createSession(userId, expiresAt) {
      await createSession(userId, expiresAt, { endOthers: true });
    },
    async beginXSignIn(input) {
      return beginXSignIn(await turnkeyServer(), input);
    },
    startStep: async (start, publicKey) =>
      startSignInStep(await deps(), start, publicKey),
    currentStep: async (token) => currentSignInStep(await deps(), token),
    signIn: async (token, input) =>
      finishWithPasskey(await deps(), token, input),
    signInFirst: async (token, input) =>
      finishWithFirstPasskey(await deps(), token, input),
    requestCode: async (token) => requestRecoveryCode(await deps(), token),
    confirmCode: async (token, code) =>
      confirmRecoveryCode(await deps(), token, code),
    finishRecovery: async (token, input) =>
      finishRecovery(await deps(), token, input),
    stopOptions: async () => stopPageOptions(await deps()),
    stopFromPage: async (input) => stopFromPage(await deps(), input),
    list: async (userId) => passkeyList(await deps(), userId),
    options: async (userId, request) =>
      settingsOptions(await deps(), userId, request),
    add: async (userId, input) => addPasskey(await deps(), userId, input),
    remove: async (userId, input) => removePasskey(await deps(), userId, input),
    stop: async (userId, input) =>
      stopFromSettings(await deps(), userId, input),
  };
}
