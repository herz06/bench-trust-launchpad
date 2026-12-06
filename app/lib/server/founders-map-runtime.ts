import "server-only";
import type { FoundersMapDependencies } from "./market-map-handlers";
import { marketMapDependencies } from "./market-runtime";
import { isFounder } from "./network";
import { getSessionUser } from "./session";

/**
 * `GET /api/me/map`'s dependencies for this server: the member's X account
 * id from their session, the server's list of founders (network.ts), and
 * the map the server keeps (market-runtime.ts: one read a minute, the same
 * for every founder, nothing of any viewer in it).
 *
 * The session is read here and not in market-runtime.ts: no market route
 * may load the session's code (route-sources.test.ts).
 */
export function foundersMapDependencies(): FoundersMapDependencies {
  return {
    member: async () => {
      const user = await getSessionUser();
      // The X account id alone: the founders' list is kept by it.
      return user === null ? null : { xUserId: user.xUserId };
    },
    isFounder: (xUserId) => isFounder(xUserId),
    map: marketMapDependencies().map,
  };
}
