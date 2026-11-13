import { handleLeaderboard } from "@/app/lib/server/leaderboard-handlers";
import { marketLeaderboardDependencies } from "@/app/lib/server/market-runtime";

// Answered from the server's ranking of the chain on every request, never at
// build time.
export const dynamic = "force-dynamic";

/**
 * A page of the leaderboard, the most first: every wallet that holds a live
 * Bench token or a trusted-sale deposit, by what that is worth, with its TT
 * number where it owns a token, never a name. Public and read-only, the same
 * for everyone; the page's place in the list is all that is taken from the
 * request (leaderboard-handlers.ts, leaderboard-runtime.ts).
 */
export async function GET(request: Request) {
  return handleLeaderboard(marketLeaderboardDependencies(), {
    offset: new URL(request.url).searchParams.get("offset"),
    limit: new URL(request.url).searchParams.get("limit"),
  });
}
