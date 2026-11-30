import "server-only";
import { TERMS_VERSION } from "../onboarding/terms";
import {
  accountSettings,
  cancelEmailChange,
  startConfirmOnFile,
  changeDisplayName,
  confirmEmailChange,
  SettingsError,
  startEmailChange,
  undoEmailChange,
} from "./account-settings";
import type {
  SettingsAction,
  SettingsHandlerDependencies,
} from "./account-settings-handlers";
import { allowCodeMail } from "./code-mail-limit";
import { databaseNow } from "./database-clock";
import { db, type Database } from "./db";
import { serverEnv } from "./env";
import {
  NO_MAIL_SERVER,
  refuseUnmailableAddress,
  serverMailDomainCheck,
  type MailDomainVerdict,
} from "./mail-domain";
import { emailChangedBackMail, emailChangedMail, emailUndoUrl } from "./mailer";
import { checkEmailApproval, notifyStopped } from "./passkey-flows";
import { clientOf, passkeyFlowDependencies } from "./passkey-runtime";
import { hasAcceptedTerms, isMemberId, newEmailCode } from "./onboarding";
import { serverMailer } from "./outside-runtime";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { currentSessionId, getSessionUser } from "./session";

/**
 * The settings routes' dependencies for this server: the member from their
 * session, Bench's database (account-settings.ts), the server's mailer
 * (outside-runtime.ts: Resend, or a dev build's outbox), the database's
 * clock (database-clock.ts: the verification round's N-19), and each
 * route's rate limit.
 *
 * - **Who asks** is the session's member. They count as set up once they
 *   have finished signing up and accepted the terms as they stand now, as
 *   on the Connections page (connections-runtime.ts). Of their row only the
 *   id and that go any further from here: nothing else, and nothing of a
 *   wallet.
 * - **A mail with a code is counted like the sign-up's** (code-mail-limit.ts:
 *   per address and in all, together with the sign-up's mails): one that is
 *   held back counts as one that couldn't be sent.
 * - **The notice to the address that was replaced** leads to Bench's own
 *   address, with the undo link where there is one (only for an address
 *   Bench proved at least 7 days before), and is not counted by the code-mail
 *   limit (code-mail-limit.ts), since it carries no code; it counts against
 *   the day's notice cap and the address's share, and the change stands only
 *   once it went out (the follow-up round's 05-2). It goes to the address
 *   on file that was replaced, proven or not (F-R-H-08-V1).
 * - **The undo** (POST /api/settings/email/undo) has no member's session:
 *   20 per browser in 10 minutes (`UNDO_LIMIT`).
 */

const MINUTE = 60_000;

/**
 * How often one member may ask each route, per server instance (in memory,
 * like every limit here):
 *
 * - `state`: 120 in 10 minutes. A page asks when it loads, so this only
 *   stops a loop.
 * - `name`: 20 in an hour.
 * - `email`: 10 in an hour. Each can send a mail to an address the member
 *   typed, which may be someone else's, and a code goes out once a minute
 *   at the most anyway (account-settings.ts). Refused requests count too.
 * - `confirm`: 30 in 10 minutes. A code takes five wrong guesses anyway
 *   (account-settings.ts); this bounds the requests.
 * - `cancel`: 20 in 10 minutes.
 *
 * Besides these, the mails with a code are counted per address and in all
 * (code-mail-limit.ts): what many accounts ask for together.
 */
export const SETTINGS_LIMITS: Record<
  SettingsAction,
  { limit: number; windowMs: number }
> = {
  state: { limit: 120, windowMs: 10 * MINUTE },
  name: { limit: 20, windowMs: 60 * MINUTE },
  email: { limit: 10, windowMs: 60 * MINUTE },
  confirm: { limit: 30, windowMs: 10 * MINUTE },
  cancel: { limit: 20, windowMs: 10 * MINUTE },
};

const limiter = ({ limit, windowMs }: { limit: number; windowMs: number }) =>
  createRateLimiter(limit, windowMs);

/** One limiter per route, each counting members on its own. */
const limiters: Record<SettingsAction, (memberId: string) => boolean> = {
  state: limiter(SETTINGS_LIMITS.state),
  name: limiter(SETTINGS_LIMITS.name),
  email: limiter(SETTINGS_LIMITS.email),
  confirm: limiter(SETTINGS_LIMITS.confirm),
  cancel: limiter(SETTINGS_LIMITS.cancel),
};

/** Whether this member may ask this route once more now. Asking counts. */
export function allowSettings(memberId: string, what: SettingsAction): boolean {
  return limiters[what](memberId);
}

/** Undo links per browser (its address, passkey-runtime.ts: clientOf), per server instance. */
export const UNDO_LIMIT = { limit: 20, windowMs: 10 * MINUTE };
const undoLimiter = createRateLimiter(UNDO_LIMIT.limit, UNDO_LIMIT.windowMs);

/**
 * The settings routes' dependencies for this server (see above). The route
 * files pass nothing. A test passes its own database, and its own way to
 * the session's member in place of the request's cookie, and so runs these
 * very dependencies.
 */
export function accountSettingsDependencies(
  on: {
    database?: Database;
    sessionUser?: () => Promise<{
      id: string;
      onboardedAt: Date | null;
    } | null>;
    /** The id of the session the request came with; the cookie's by default. */
    sessionId?: () => Promise<string | null>;
    /** Runs a notice after the answer; Next's `after` by default (passkey-runtime.ts). */
    after?: (task: () => Promise<unknown>) => void;
    /** Whether an address's domain takes mail (mail-domain.ts); DNS in production by default. */
    mailDomain?: (address: string) => Promise<MailDomainVerdict>;
    /** The clock; the database's by default. */
    now?: () => Date | Promise<Date>;
  } = {}
): SettingsHandlerDependencies {
  const database = on.database ?? db;
  const sessionUser = on.sessionUser ?? getSessionUser;
  const sessionId = on.sessionId ?? currentSessionId;
  // The database's clock: every date written here is the database's (N-19).
  const now = on.now ?? (() => databaseNow(database));
  return {
    sameOrigin: isSameOrigin,
    member: async () => {
      const user = await sessionUser();
      if (!user) return null;
      return {
        id: user.id,
        setUp:
          user.onboardedAt !== null &&
          (await hasAcceptedTerms(user.id, TERMS_VERSION, database)),
      };
    },
    allow: allowSettings,
    // Nobody's settings are read for an id that can't be a member's: not even the clock.
    settings: async (memberId) =>
      isMemberId(memberId)
        ? accountSettings(memberId, await now(), database)
        : null,
    changeDisplayName: (memberId, name) =>
      changeDisplayName(memberId, name, { now }, database),
    startEmailChange: async (memberId, email, approval) => {
      // An address whose domain has no mail server gets no code (N-06).
      await refuseUnmailableAddress(
        email,
        on.mailDomain ?? serverMailDomainCheck(),
        () => new SettingsError("invalid_email", 400, NO_MAIL_SERVER)
      );
      const passkeys = {
        ...(await passkeyFlowDependencies()),
        database,
        // The approval reads the clock through the change's own transaction.
        ...(on.now ? { now: on.now } : {}),
        ...(on.after ? { later: on.after } : {}),
      };
      // A replacement the approval stopped: told of once the change is written.
      const approved: {
        outcome: Awaited<ReturnType<typeof checkEmailApproval>> | null;
      } = { outcome: null };
      await startEmailChange(
        memberId,
        email,
        {
          now,
          newCode: newEmailCode,
          // Held back by the counts per address and in all: not sent.
          send: async (mail) =>
            allowCodeMail(mail.to, "settings") &&
            (await serverMailer()).send(mail),
          // The member's passkey approves exactly this address.
          approve: async (tx, address) => {
            approved.outcome = await checkEmailApproval(
              passkeys,
              tx,
              memberId,
              approval,
              address
            );
          },
          // Written: a stopped replacement is mailed whatever the code's mail does.
          written: () => {
            const told = approved.outcome;
            if (told) notifyStopped(passkeys, told.email, told.stopped);
          },
        },
        database
      );
    },
    confirmEmailChange: (memberId, code, tellReplaced) =>
      confirmEmailChange(
        memberId,
        code,
        // The member's other sessions end with the change (decided 2026-11-25).
        { now, keepSessionId: sessionId, tellReplaced },
        database
      ),
    cancelEmailChange: (memberId) =>
      cancelEmailChange(memberId, { now }, database),
    confirmOnFile: (memberId) =>
      startConfirmOnFile(
        memberId,
        {
          now,
          newCode: newEmailCode,
          // Held back by the counts per address and in all, as a change's.
          send: async (mail) =>
            allowCodeMail(mail.to, "settings") &&
            (await serverMailer()).send(mail),
        },
        database
      ),
    mailEmailChanged: async (to, undo) =>
      (await serverMailer()).send(
        emailChangedMail({
          to,
          appUrl: serverEnv.APP_ORIGIN,
          undo: undo && {
            url: emailUndoUrl(
              serverEnv.APP_ORIGIN,
              `${undo.member}.${undo.token}`
            ),
            until: undo.until,
          },
        })
      ),
    undoEmailChange: (member, token) =>
      undoEmailChange(member, token, { now }, database),
    mailEmailChangedBack: async (to) =>
      (await serverMailer()).send(
        emailChangedBackMail({ to, appUrl: serverEnv.APP_ORIGIN })
      ),
    allowUndo: (request) => undoLimiter(`undo:${clientOf(request)}`),
  };
}
