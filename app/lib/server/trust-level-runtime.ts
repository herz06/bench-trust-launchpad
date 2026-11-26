import "server-only";
import { serverEnv } from "./env";
import { createRateLimiter } from "./rate-limit";
import { getSessionUser } from "./session";
import {
  isSameOriginRead,
  type OwnTrustLevelDependencies,
} from "./trust-level-handlers";
import { databaseTrustLevels } from "./trust-levels";
import { memberWallet } from "./wallets";

/**
 * `GET /api/me/trusted-sale/level`'s dependencies for this server: the
 * member from their session, their own wallet from their row, and the
 * orders' levels from `trust_levels` (migration 0016).
 */

/**
 * A member's own level: 60 requests per member per minute. A sale's page
 * asks once for each seal it reads, so this only stops a loop.
 */
export const allowOwnTrustLevel = createRateLimiter(60, 60_000);

/** The store on Bench's database: it connects on first use, not when loaded. */
const levels = databaseTrustLevels();

export const ownTrustLevelDependencies: OwnTrustLevelDependencies = {
  sameOrigin: (request) => isSameOriginRead(request, serverEnv.APP_ORIGIN),
  sessionUser: getSessionUser,
  allow: allowOwnTrustLevel,
  memberWallet: (memberId) => memberWallet(memberId),
  ownLevel: (query) => levels.own(query),
};
