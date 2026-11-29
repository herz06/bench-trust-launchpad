import "server-only";
import { after } from "next/server";
import { allowCodeMail } from "./code-mail-limit";
import { databaseNow } from "./database-clock";
import { db, type Database } from "./db";
import {
  NO_MAIL_SERVER,
  refuseUnmailableAddress,
  serverMailDomainCheck,
  type MailDomainVerdict,
} from "./mail-domain";
import {
  acceptTerms,
  confirmSignUp,
  isMemberId,
  newEmailCode,
  OnboardingError,
  onboardingState,
  passkeyApprovalRefusal,
  startSignUp,
} from "./onboarding";
import type {
  OnboardingAction,
  OnboardingHandlerDependencies,
} from "./onboarding-handlers";
import { serverMailer } from "./outside-runtime";
import {
  checkEmailApproval,
  notifyStopped,
  PasskeyFlowError,
} from "./passkey-flows";
import { passkeyFlowDependencies } from "./passkey-runtime";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { getSessionUser } from "./session";
import {
  prepareMemberTokenFile,
  TokenFilesNotConfiguredError,
} from "./token-opening-runtime";

/**
 * The sign-up routes' dependencies for this server: the member from their
 * session, Bench's database (onboarding.ts), the server's mailer
 * (outside-runtime.ts: Resend, or a dev build's outbox), the server's
 * clock, and each route's rate limit.
 *
 * Of the session's member only the id is taken: nothing else of their row,
 * and nothing of a wallet, goes any further from here.
 *
 * The sign-up's address is approved by one of the member's passkeys, as a
 * change of address in Settings is (passkey-flows.ts: checkEmailApproval;
 * account-settings-runtime.ts), with the passkeys' own dependencies on
 * this database. A replacement that approval stopped is mailed once the
 * sign-up's step is written, whatever its code's mail does.
 *
 * Once a member finishes signing up, their token's metadata file goes up in
 * the background (Next's `after`; token-files.ts), so that their first
 * connection opens their token in seconds. Nothing of it can fail the
 * sign-up, and its log line names nothing but the kind of failure.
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

/**
 * The sign-up routes' dependencies for this server (see above). The route
 * files pass nothing. A test passes its own database, and its own way to
 * the session's member in place of the request's cookie, and so runs these
 * very dependencies; and its own `after` and file upload in place of Next's
 * and Arweave.
 */
export function onboardingDependencies(
  on: {
    database?: Database;
    sessionUser?: () => Promise<{ id: string } | null>;
    after?: (task: () => Promise<void>) => void;
    prepareTokenFile?: (memberId: string) => Promise<unknown>;
    /** Whether an address's domain takes mail (mail-domain.ts); DNS in production by default. */
    mailDomain?: (address: string) => Promise<MailDomainVerdict>;
    /** The clock; the database's by default (database-clock.ts: the verification round's N-19). */
    now?: () => Date | Promise<Date>;
  } = {}
): OnboardingHandlerDependencies {
  const database = on.database ?? db;
  const now = on.now ?? (() => databaseNow(database));
  const sessionUser = on.sessionUser ?? getSessionUser;
  const later =
    on.after ??
    ((task: () => Promise<void>) => {
      try {
        after(task);
      } catch {
        // Outside a request (a script, or a test of the routes' own
        // dependencies) there's no answer to run it after. Nothing is lost:
        // the opener uploads a missing file itself, and the go-live job's
        // --prepare-files puts up any that are missing.
      }
    });
  const prepareFile =
    on.prepareTokenFile ??
    ((memberId: string) => prepareMemberTokenFile(memberId, { database }));
  return {
    sameOrigin: isSameOrigin,
    memberId: async () => (await sessionUser())?.id ?? null,
    allow: allowOnboarding,
    // Nobody's state is read for an id that can't be a member's: not even the clock.
    state: async (memberId) =>
      isMemberId(memberId)
        ? onboardingState(memberId, await now(), database)
        : null,
    acceptTerms: (memberId, version) =>
      acceptTerms(memberId, version, database),
    startSignUp: async (memberId, input, approval) => {
      // An address whose domain has no mail server gets no code (N-06).
      await refuseUnmailableAddress(
        input.email,
        on.mailDomain ?? serverMailDomainCheck(),
        () => new OnboardingError("invalid_email", 400, NO_MAIL_SERVER)
      );
      const passkeys = {
        ...(await passkeyFlowDependencies()),
        database,
        // The approval reads the clock through the change's own transaction.
        ...(on.now ? { now: on.now } : {}),
        ...(on.after ? { later: on.after } : {}),
      };
      // A replacement the approval stopped: told of once the step is written.
      const approved: {
        outcome: Awaited<ReturnType<typeof checkEmailApproval>> | null;
      } = { outcome: null };
      await startSignUp(
        memberId,
        input,
        {
          now,
          newCode: newEmailCode,
          // Held back by the counts per address and in all: not sent.
          send: async (mail) =>
            allowCodeMail(mail.to, "onboarding") &&
            (await serverMailer()).send(mail),
          // The member's passkey approves exactly this address.
          approve: async (tx, address) => {
            // None sent: the page asks for one (`passkey_needed`).
            if (!approval) throw passkeyApprovalRefusal("passkey_needed");
            try {
              approved.outcome = await checkEmailApproval(
                passkeys,
                tx,
                memberId,
                approval,
                address
              );
            } catch (error) {
              if (error instanceof PasskeyFlowError)
                throw passkeyApprovalRefusal(error.code);
              throw error;
            }
          },
          written: () => {
            const told = approved.outcome;
            if (told) notifyStopped(passkeys, told.email, told.stopped);
          },
        },
        database
      );
    },
    async confirmSignUp(memberId, code) {
      await confirmSignUp(memberId, code, { now }, database);
      // Signed up: their token's file goes up now, after the answer.
      later(async () => {
        try {
          await prepareFile(memberId);
        } catch (error) {
          console.error(
            error instanceof TokenFilesNotConfiguredError
              ? "[onboarding] token file not prepared: not_configured"
              : "[onboarding] token file not prepared: error"
          );
        }
      });
    },
  };
}
