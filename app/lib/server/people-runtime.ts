import "server-only";
import { sharedConnections } from "./connections";
import { tokenOwners } from "./market-runtime";
import type { MyPeopleDependencies } from "./people-handlers";
import { createRateLimiter } from "./rate-limit";
import { getSessionUser } from "./session";
import { knownPeople } from "./visibility";

/**
 * `GET /api/me/people`'s dependencies for this server: the member from
 * their session, the live tokens' owners from the server's token directory
 * (market-runtime.ts), and who the member may see from visibility.ts.
 *
 * Apart from the public profiles' (market-runtime.ts), which read no
 * session: nothing a market route loads may reach one.
 */

/**
 * A member's own people: 60 requests per member per minute. The page asks
 * every 30 seconds, so this only stops a loop.
 */
export const allowMyPeople = createRateLimiter(60, 60_000);

export const myPeopleDependencies: MyPeopleDependencies = {
  sessionUser: getSessionUser,
  allow: allowMyPeople,
  owners: tokenOwners,
  knownPeople: (viewer, pulled) => knownPeople(viewer, pulled),
  sharedConnections: (viewerId, ownerIds) =>
    sharedConnections(viewerId, ownerIds),
};
