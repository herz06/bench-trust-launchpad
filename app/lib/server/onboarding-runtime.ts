import "server-only";
import { allowCodeMail } from "./code-mail-limit";
import { db, type Database } from "./db";
import {
  acceptTerms,
  confirmSignUp,
  newEmailCode,
  onboardingState,
  startSignUp,
} from "./onboarding";
import type {
  OnboardingAction,
  OnboardingHandlerDependencies,
} from "./onboarding-handlers";
import { serverMailer } from "./outside-runtime";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { getSessionUser } from "./session";

/**
 * The sign-up routes' dependencies for this server: the member from their
 * session, Bench's database (onboarding.ts), the server's mailer
 * (outside-runtime.ts: Resend, or a dev build's outbox), the server's
 * clock, and each route's rate limit.
 *
 * Of the session's member only the id is taken: nothing else of their row,
 * and nothing of a wallet, goes any further from here.
 */

const MINUTE = 60_000;

/**
 * How often one member may ask each route, per server instance (in memory,
 * like every limit here):
 *
 * - `state`: 120 in 10 minutes. A page asks when it loads, so this only
 *   stops a loop.
 * - `terms`: 10 in 10 minutes.
 * - `profile`: 10 in an hour. Each can send a mail to an address the member
 *   typed, which may be someone else's, and a code goes out once a minute
 *   at the most anyway (onboarding.ts). Refused requests count too, so the
 *   number leaves room for a few tries at a free handle and a new code.
 * - `confirm`: 30 in 10 minutes. A code takes five wrong guesses anyway
 *   (onboarding.ts); this bounds the requests.
 *
 * Besides these, the mails with a code are counted per address and in all
 * (code-mail-limit.ts): what many accounts ask for together.
 */
export const ONBOARDING_LIMITS: Record<
  OnboardingAction,
  { limit: number; windowMs: number }
> = {
  state: { limit: 120, windowMs: 10 * MINUTE },
  terms: { limit: 10, windowMs: 10 * MINUTE },
  profile: { limit: 10, windowMs: 60 * MINUTE },
  confirm: { limit: 30, windowMs: 10 * MINUTE },
};

const limiter = ({ limit, windowMs }: { limit: number; windowMs: number }) =>
  createRateLimiter(limit, windowMs);

/** One limiter per route, each counting members on its own. */
const limiters: Record<OnboardingAction, (memberId: string) => boolean> = {
  state: limiter(ONBOARDING_LIMITS.state),
  terms: limiter(ONBOARDING_LIMITS.terms),
  profile: limiter(ONBOARDING_LIMITS.profile),
  confirm: limiter(ONBOARDING_LIMITS.confirm),
};

/** Whether this member may ask this route once more now. Asking counts. */
export function allowOnboarding(
  memberId: string,
  what: OnboardingAction
): boolean {
  return limiters[what](memberId);
}

const now = () => new Date();

/**
 * The sign-up routes' dependencies for this server (see above). The route
 * files pass nothing. A test passes its own database, and its own way to
 * the session's member in place of the request's cookie, and so runs these
 * very dependencies.
 */
export function onboardingDependencies(
  on: {
    database?: Database;
    sessionUser?: () => Promise<{ id: string } | null>;
  } = {}
): OnboardingHandlerDependencies {
  const database = on.database ?? db;
  const sessionUser = on.sessionUser ?? getSessionUser;
  return {
    sameOrigin: isSameOrigin,
    memberId: async () => (await sessionUser())?.id ?? null,
    allow: allowOnboarding,
    state: (memberId) => onboardingState(memberId, now(), database),
    acceptTerms: (memberId, version) =>
      acceptTerms(memberId, version, database),
    startSignUp: (memberId, input) =>
      startSignUp(
        memberId,
        input,
        {
          now,
          newCode: newEmailCode,
          // Held back by the counts per address and in all: not sent.
          send: async (mail) =>
            allowCodeMail(mail.to, "onboarding") &&
            (await serverMailer()).send(mail),
        },
        database
      ),
    confirmSignUp: (memberId, code) =>
      confirmSignUp(memberId, code, { now }, database),
  };
}
