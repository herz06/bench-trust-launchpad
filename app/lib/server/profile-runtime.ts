import "server-only";
import { TERMS_VERSION } from "../onboarding/terms";
import { db, type Database } from "./db";
import { isNetworkMember } from "./network";
import { hasAcceptedTerms } from "./onboarding";
import { publishProfile } from "./profile";
import type { ProfileHandlerDependencies } from "./profile-handlers";
import { createRateLimiter } from "./rate-limit";
import { isSameOrigin } from "./same-origin";
import { getSessionUser } from "./session";

/**
 * `POST /api/profile/publish`'s dependencies for this server: the member
 * from their session, Bench's database (profile.ts), and a limit per
 * member.
 *
 * Who asks is the session's member. They count as set up once they have
 * finished signing up and accepted the terms as they stand now, as on the
 * Connections page (connections-runtime.ts). Of their row only the id, the
 * X account id and that go any further from here: nothing of a wallet.
 */

/**
 * Publishing: 10 requests per member per 10 minutes, per server instance
 * (in memory, like every limit here). A profile is published once; this
 * leaves room to try again after a failure, and stops a loop.
 */
export const PUBLISH_LIMIT = { limit: 10, windowMs: 10 * 60_000 };

export const allowPublish = createRateLimiter(
  PUBLISH_LIMIT.limit,
  PUBLISH_LIMIT.windowMs
);

/**
 * The route's dependencies for this server (see above). The route file
 * passes nothing. A test passes its own database, and its own way to the
 * session's member in place of the request's cookie, and so runs these very
 * dependencies.
 */
export function profileDependencies(
  on: {
    database?: Database;
    sessionUser?: () => Promise<{
      id: string;
      xUserId: string;
      onboardedAt: Date | null;
    } | null>;
  } = {}
): ProfileHandlerDependencies {
  const database = on.database ?? db;
  const sessionUser = on.sessionUser ?? getSessionUser;
  return {
    sameOrigin: isSameOrigin,
    member: async () => {
      const user = await sessionUser();
      if (!user) return null;
      return {
        id: user.id,
        xUserId: user.xUserId,
        setUp:
          user.onboardedAt !== null &&
          (await hasAcceptedTerms(user.id, TERMS_VERSION, database)),
      };
    },
    isNetworkMember: (member) => isNetworkMember(member, database),
    allow: allowPublish,
    publish: (memberId) => publishProfile(memberId, database),
  };
}
