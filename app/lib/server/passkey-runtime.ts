import "server-only";
import { isIPv4, isIPv6 } from "node:net";
import { cookies } from "next/headers";
import { after } from "next/server";
import {
  clientAddressOf,
  DEVELOPMENT_CLIENT_ADDRESS,
  type ClientAddressSource,
} from "./client-address";
import { mailEmailChangeCode, writeEmailChange } from "./account-settings";
import { allowCodeMail } from "./code-mail-limit";
import { db } from "./db";
import { serverEnv } from "./env";
import {
  NO_MAIL_SERVER,
  refuseUnmailableAddress,
  serverMailDomainCheck,
} from "./mail-domain";
import { OnboardingError } from "./onboarding";
import { serverMailer } from "./outside-runtime";
import {
  confirmRecoveryCode,
  currentSignInStep,
  finishRecovery,
  finishWithFirstPasskey,
  finishWithPasskey,
  passkeyList,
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
  newRecoveryCode,
  signInCookieAttributes,
  signInCookieName,
  signInCookieOptions,
} from "./pending-sign-in";
import {
  createAtOnce,
  createRateLimiter,
  type RateLimiter,
} from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { createSession, getSessionUser } from "./session";
import { turnkeyServer } from "./turnkey-server";
import { TurnkeyBusyError } from "./turnkey-throttle";
import { beginXSignIn } from "./x-sign-in";

/**
 * The passkey routes' dependencies for this server: Bench's database and
 * its clock (database-clock.ts: the verification round's N-19), the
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
 *   by everyone. Every request whose body is one counts in all, junk with
 *   a body of the right shape too, so a flood of it can hold real sign-ins
 *   up while it lasts: accepted on 2026-12-03, when the bot check that kept
 *   it out (Cloudflare Turnstile, R-H-01) was removed because it turned
 *   real people away. Those calls go through the server's Turnkey
 *   throttle, sign-ins first (turnkey-throttle.ts). And at most 15 at once
 *   (`xSignInsAtOnce`): X's code runs out while it waits in a longer queue.
 * - `step`: 60 per browser in 10 minutes (a step's answers and reloads).
 * - `recovery`: 20 per browser in 10 minutes.
 * - `stopPage`: 20 per browser in 10 minutes. No count of everyone's: a
 *   flood would fill it while a member's stop waits (the second review's
 *   H-01), and a challenge it hands out is no row (passkey-crypto.ts).
 * - `stopCredential`: 10 stops per passkey in 10 minutes, counted once an
 *   answer verified: only the passkey's holder can use it up.
 * - `settings`: 120 per member in 10 minutes (a page reads its list when it
 *   loads); `settingsChange`: 30 per member in 10 minutes.
 *
 * A browser is its address (`clientOf`), from the header the server's
 * CLIENT_ADDRESS_HEADER names (client-address.ts): `cf-connecting-ip` where
 * every request comes through Cloudflare, or the address the outermost of
 * the proxies in front of Bench added to `x-forwarded-for`, never the one a
 * client wrote first; an IPv6 address by its /64.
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
  stopCredential: { limit: 10, windowMs: 10 * MINUTE },
  settings: { limit: 120, windowMs: 10 * MINUTE },
  settingsChange: { limit: 30, windowMs: 10 * MINUTE },
};

/** X sign-ins in all, per minute (only those whose body is one count). */
export const SIGN_INS_PER_MINUTE = 60;

/**
 * How long X's code may wait for its turns among Turnkey's requests: half of
 * the 30 seconds it lives (docs.x.com, OAuth 2.0 Authorization Code Flow).
 * The other half is for the requests themselves, and for those of sign-ins
 * past their X step, which wait in the same line.
 */
const X_CODE_WAIT_SECONDS = 15;

/**
 * How many X sign-ins may be under way at once, at so many Turnkey requests a
 * second: 15 at the default 2. Each waits with one request at a time, so none
 * has more than this many ahead of it, and X's code waits for two turns
 * (x-oauth.ts: exchangeXCode). Without it, 27 to 34 codes of 60 sign-ins in
 * one minute ran out (simulated with the real throttle, 2026-12-12).
 */
export const xSignInsAtOnce = (requestsPerSecond: number): number =>
  Math.max(1, Math.floor((X_CODE_WAIT_SECONDS * requestsPerSecond) / 2));

/** Longer than Cloudflare keeps a browser waiting (125 s): a sign-in still running then reaches nobody. */
const X_SIGN_IN_HOLD_MS = 130_000;

/** Runs an X sign-in, or refuses it at once, its code unused, where too many are under way. */
export const xSignInGate = createAtOnce({
  limit: () => xSignInsAtOnce(serverEnv.TURNKEY_SERVER_REQUESTS_PER_SECOND),
  holdMs: X_SIGN_IN_HOLD_MS,
  refuse: () => {
    console.error("[passkeys] too many X sign-ins at once");
    return new TurnkeyBusyError();
  },
});

const limiters = Object.fromEntries(
  Object.entries(PASSKEY_LIMITS).map(([route, { limit, windowMs }]) => [
    route,
    createRateLimiter(limit, windowMs),
  ])
) as Record<PasskeyRoute, RateLimiter>;
const allSignIns = createRateLimiter(SIGN_INS_PER_MINUTE, MINUTE);

/**
 * Whether this browser, member or passkey may ask this route once more
 * now. Asking counts. "all" is X sign-ins in all; no browser's key is ever
 * "all" (`clientOf`), and on every other route it is a key like any other.
 */
export function allowPasskeyRoute(key: string, route: PasskeyRoute): boolean {
  if (route === "signInX" && key === "all") return allSignIns("all");
  return limiters[route](`${route}:${key}`);
}

/** An IPv6 address's 8 groups, or null for anything else. */
function ipv6Groups(text: string): number[] | null {
  if (!isIPv6(text)) return null;
  let address = text.toLowerCase();
  // An IPv4 address written at the end (::ffff:192.0.2.1): its two groups.
  const tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(address);
  if (tail) {
    const [a, b, c, d] = tail[2].split(".").map(Number);
    address = `${tail[1]}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, rest] = address.split("::");
  const groups = (part: string | undefined) =>
    part ? part.split(":").map((group) => parseInt(group, 16)) : [];
  const front = groups(head);
  const back = groups(rest);
  const zeros = rest === undefined ? 0 : 8 - front.length - back.length;
  return [...front, ...new Array<number>(zeros).fill(0), ...back];
}

/**
 * A limit's key for a browser's address: `ip4:<address>`; `ip6:<its
 * /64>::/64`, since one /64 is one subscriber, and anyone can have a whole
 * one; and `other:<text>` for anything else. Never "all", nor a member's
 * id. Without an address, every such request shares `unknown`.
 */
export function clientKey(address: string | null | undefined): string {
  let text = (address ?? "").trim();
  if (text === "") return "unknown";
  // A port after it, as some proxies write: [2001:db8::1]:443, 192.0.2.1:80.
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(text);
  if (bracketed) text = bracketed[1];
  else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(text)) text = text.split(":")[0];
  // A zone (fe80::1%eth0) says nothing about who sent it.
  text = text.replace(/%.*$/, "");
  if (isIPv4(text)) return `ip4:${text}`;
  const groups = ipv6Groups(text);
  if (groups) {
    // IPv4 as IPv6 (::ffff:192.0.2.1) is that IPv4 address.
    if (
      groups.slice(0, 5).every((group) => group === 0) &&
      groups[5] === 0xffff
    )
      return `ip4:${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
    return `ip6:${groups
      .slice(0, 4)
      .map((group) => group.toString(16))
      .join(":")}::/64`;
  }
  return `other:${text.slice(0, 64)}`;
}

/**
 * The browser's address as the proxies in front of Bench give it, as a
 * limit's key (`clientKey`), from the header the setting names
 * (client-address.ts): a header nothing in front of Bench sets is never
 * read, and of `x-forwarded-for` only the entry the outermost proxy added.
 * Production names its setting, or doesn't start; development and tests
 * without one take the right-most `x-forwarded-for` entry, which Next sets
 * to the socket's address where no proxy did.
 */
export function clientOf(
  request: Request,
  source: ClientAddressSource | null = serverEnv.CLIENT_ADDRESS,
  production: boolean = serverEnv.NODE_ENV === "production"
): string {
  if (source === null && production)
    throw new Error("CLIENT_ADDRESS_HEADER is required in production");
  return clientKey(
    clientAddressOf(request.headers, source ?? DEVELOPMENT_CLIENT_ADDRESS)
  );
}

/** The flows' dependencies for this server. */
export async function passkeyFlowDependencies(): Promise<PasskeyFlowDependencies> {
  const [turnkey, mailer] = await Promise.all([
    turnkeyServer("sign-in"),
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
    newCode: newRecoveryCode,
    // The code sent with a first passkey, a new member's or a phase-1
    // member's: the sign-up's own counts.
    sendSignUpCode: async (mail) =>
      allowCodeMail(mail.to, "onboarding") && (await mailer.send(mail)),
    // A phase-1 member's typed address, written as Settings writes a change.
    emailChange: { write: writeEmailChange, mail: mailEmailChangeCode },
    // No clock of its own: the flows read the database's (passkey-flows.ts: clockOf).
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
    async createSession(userId, expiresAt) {
      await createSession(userId, expiresAt, { endOthers: true });
    },
    beginXSignIn: (input) =>
      xSignInGate(async () =>
        beginXSignIn(await turnkeyServer("sign-in"), input)
      ),
    startStep: async (start, publicKey, replaces) =>
      startSignInStep(await deps(), start, publicKey, replaces),
    currentStep: async (token) => currentSignInStep(await deps(), token),
    signIn: async (token, input) =>
      finishWithPasskey(await deps(), token, input),
    signInFirst: async (token, input) => {
      // An address whose domain has no mail server gets no code (N-06), as
      // on the sign-up's own route: refused before the step is touched.
      const typed = input.signUp?.email ?? input.email;
      if (typed !== undefined)
        await refuseUnmailableAddress(
          typed,
          serverMailDomainCheck(),
          () => new OnboardingError("invalid_email", 400, NO_MAIL_SERVER)
        );
      return finishWithFirstPasskey(await deps(), token, input);
    },
    requestCode: async (token) => requestRecoveryCode(await deps(), token),
    confirmCode: async (token, code) =>
      confirmRecoveryCode(await deps(), token, code),
    finishRecovery: async (token, input) =>
      finishRecovery(await deps(), token, input),
    stopOptions: async () => stopPageOptions(await deps()),
    stopFromPage: async (input, allowVerified) =>
      stopFromPage(await deps(), input, allowVerified),
    list: async (userId) => passkeyList(await deps(), userId),
    options: async (userId, request) =>
      settingsOptions(await deps(), userId, request),
    stop: async (userId, input) =>
      stopFromSettings(await deps(), userId, input),
  };
}
