import "server-only";
import { TERMS_VERSION } from "../onboarding/terms";
import type {
  ConnectionsAction,
  ConnectionsHandlerDependencies,
  XLookup,
} from "./connections-handlers";
import { serverEnv } from "./env";
import {
  acceptInvite,
  assertInvitesLeft,
  connectionsOverview,
  sendInvite,
} from "./invites";
import { invitationMail, MAIL_ALERT_PREFIX, type Mailer } from "./mailer";
import { isNetworkMember } from "./network";
import { hasAcceptedTerms } from "./onboarding";
import { serverMailer, serverXDirectory } from "./outside-runtime";
import { serverPayerBudget } from "./payer-budget";
import { PAYER_COSTS } from "./payer-kinds";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { getSessionUser } from "./session";
import { openTokensForConnection, type OpenOutcome } from "./token-opening";
import { createOpeningDependencies } from "./token-opening-runtime";
import {
  normalizeXHandle,
  XDirectoryError,
  type XDirectory,
} from "./x-directory";

/**
 * What the Connections page's four routes run on, on this server
 * (connections-handlers.ts has the rules; this wires them to the session,
 * the database, twitterapi.io, Resend and the token opener).
 *
 * - **Who asks** is the session's member. They count as set up once they
 *   have accepted the terms as they stand now and finished signing up (a
 *   Bench handle and a confirmed email).
 * - **An X handle is looked up at twitterapi.io** (x-directory.ts), or
 *   among the fake login's accounts in a dev build. A lookup that was told
 *   to wait is "busy"; any other failure is "unavailable". Neither says
 *   anything about the handle.
 * - **What follows an answer runs after it** (`after`, Next's, from the
 *   route): the mail that an invitation is waiting, and the opening of the
 *   two members' tokens once an invite is accepted, which can take minutes.
 *   Neither can fail the request any more. A token that couldn't be opened
 *   is logged by its kind, and the catch-up run opens it
 *   (scripts/open-tokens.ts). A server that isn't set up to open tokens
 *   (no uploader key, say) says that, as `not_configured`.
 * - **Limits per member**, per server instance: what a page asks by itself
 *   (the lists every ten seconds, a search and a lookup of the typed handle
 *   per pause in typing) has room for a few tabs; invites and accepts are
 *   few.
 *
 * Logs carry fixed words only: never a member, a handle, an address or an
 * error's own text.
 */

/** Thrown by `openTokens` where the opener itself can't be made: a setting is missing on this server. */
export class TokenOpenerNotConfiguredError extends Error {
  constructor() {
    super("The token opener isn't configured on this server");
    this.name = "TokenOpenerNotConfiguredError";
  }
}

/** The parts a test replaces. */
export type ConnectionsRuntimeParts = {
  /** Next's `after`: runs a task once the answer is out. */
  after(task: () => Promise<void>): void;
  sessionUser(): Promise<{
    id: string;
    xUserId: string;
    onboardedAt: Date | null;
  } | null>;
  /** Whether the member accepted the terms as they stand now. */
  acceptedTerms(memberId: string): Promise<boolean>;
  directory(): Promise<XDirectory>;
  mailer(): Promise<Mailer>;
  /** Opens whichever of the two members' tokens isn't open yet. Rejects with `TokenOpenerNotConfiguredError` where this server can't open tokens at all. */
  openTokens(memberA: string, memberB: string): Promise<readonly OpenOutcome[]>;
  /** Where the mail's link leads: Bench's own address. */
  appUrl: string;
  allow(memberId: string, what: ConnectionsAction): boolean;
} & Pick<
  ConnectionsHandlerDependencies,
  | "sameOrigin"
  | "isNetworkMember"
  | "overview"
  | "assertInvitesLeft"
  | "sendInvite"
  | "acceptInvite"
  | "now"
>;

export function createConnectionsDependencies(
  parts: ConnectionsRuntimeParts
): ConnectionsHandlerDependencies {
  return {
    sameOrigin: parts.sameOrigin,
    isNetworkMember: parts.isNetworkMember,
    overview: parts.overview,
    assertInvitesLeft: parts.assertInvitesLeft,
    sendInvite: parts.sendInvite,
    acceptInvite: parts.acceptInvite,
    allow: parts.allow,
    now: parts.now,
    normalizeHandle: normalizeXHandle,

    async member() {
      const user = await parts.sessionUser();
      if (!user) return null;
      return {
        id: user.id,
        xUserId: user.xUserId,
        setUp:
          user.onboardedAt !== null && (await parts.acceptedTerms(user.id)),
      };
    },

    async lookUp(handle): Promise<XLookup> {
      try {
        const account = await (await parts.directory()).byHandle(handle);
        if (!account) return { kind: "none" };
        return {
          kind: "found",
          // Field by field: whatever else a lookup holds stays here.
          account: {
            id: account.id,
            handle: account.handle,
            name: account.name,
            avatarUrl: account.avatarUrl,
            followers: account.followers,
          },
        };
      } catch (error) {
        // The directory has logged why. Its error names nothing of the request.
        return error instanceof XDirectoryError &&
          error.reason === "rate_limited"
          ? { kind: "busy" }
          : { kind: "unavailable" };
      }
    },

    async search(query) {
      try {
        const accounts = await (await parts.directory()).search(query);
        // Without the accounts' ids: a browser never learns one.
        return accounts.map((account) => ({
          handle: account.handle,
          name: account.name,
          avatarUrl: account.avatarUrl,
          followers: account.followers,
        }));
      } catch {
        return null;
      }
    },

    mailInvitation(to) {
      parts.after(async () => {
        try {
          // `send` never throws and logs its own failures, without the address.
          await (
            await parts.mailer()
          ).send(invitationMail({ to, appUrl: parts.appUrl }));
        } catch {
          console.error(
            `${MAIL_ALERT_PREFIX} [connections] invitation mail: no mailer`
          );
        }
      });
    },

    openTokens(memberA, memberB) {
      parts.after(async () => {
        try {
          for (const outcome of await parts.openTokens(memberA, memberB))
            if (outcome.status === "failed")
              console.error(`[connections] token not opened: ${outcome.kind}`);
        } catch (error) {
          // The kind of failure only: an error's text can name a key's path
          // or the RPC.
          console.error(
            error instanceof TokenOpenerNotConfiguredError
              ? "[connections] token not opened: not_configured"
              : "[connections] token not opened: error"
          );
        }
      });
    },
  };
}

const TEN_MINUTES = 10 * 60_000;
/**
 * Per member and ten minutes: the lists (a page asks every ten seconds),
 * searches, invites, accepts. Sending has its own limit besides, 20 a day
 * (invites.ts); accepting has none (decided 2026-11-23), so its guard here
 * is only against a script: a person accepting by hand, a pop-up each time,
 * doesn't reach 120 in ten minutes (it was 20).
 */
const limiters: Record<ConnectionsAction, (memberId: string) => boolean> = {
  list: createRateLimiter(300, TEN_MINUTES),
  // Two a pause in typing since 2026-12-09: the search, and the account that
  // holds the typed handle (it was 120, for the search alone).
  search: createRateLimiter(240, TEN_MINUTES),
  invite: createRateLimiter(20, TEN_MINUTES),
  accept: createRateLimiter(120, TEN_MINUTES),
};

/**
 * The four routes' dependencies for this server. `after` is Next's, from
 * the route: it keeps the server at the mail and at the tokens' opening
 * once the answer is out. A token opened at a connection is paid within
 * the day's budget for openings (payer-budget.ts; the verification round's
 * N-07): one past it isn't opened now, and the catch-up job opens it.
 */
export function connectionsDependencies(
  after: (task: () => Promise<void>) => void
): ConnectionsHandlerDependencies {
  return createConnectionsDependencies({
    after,
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    isNetworkMember: (member) => isNetworkMember(member),
    allow: (memberId, what) => limiters[what](memberId),
    overview: (me, limits) => connectionsOverview(me, limits),
    assertInvitesLeft: (memberId) => assertInvitesLeft(memberId),
    sendInvite: (me, invitee) => sendInvite(me, invitee),
    acceptInvite: (me, requestId) => acceptInvite(me, requestId),
    directory: serverXDirectory,
    mailer: serverMailer,
    openTokens: async (memberA, memberB) => {
      let opening;
      try {
        opening = await createOpeningDependencies();
      } catch {
        throw new TokenOpenerNotConfiguredError();
      }
      const payer = serverPayerBudget();
      return openTokensForConnection(memberA, memberB, {
        ...opening,
        payFor: async (member) =>
          (await payer.reserve(
            "token_opening",
            member.id,
            PAYER_COSTS.tokenOpening
          )) === "ok",
      });
    },
    appUrl: serverEnv.APP_ORIGIN,
    now: Date.now,
  });
}
