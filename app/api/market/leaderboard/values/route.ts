import { handleLeaderboardValues } from "@/app/lib/server/leaderboard-handlers";
import { marketLeaderboardDependencies } from "@/app/lib/server/market-runtime";

// Answered from the server's ranking of the chain on every request, never at
// build time.
export const dynamic = "force-dynamic";

/**
 * What every ranked wallet is worth, the most first, without the wallets:
 * a signed-in viewer's browser finds its own place among them, so no
 * request names the viewer's wallet. Public and read-only, the same for
 * everyone; nothing is taken from the request (leaderboard-handlers.ts).
 */
export async function GET() {
  return handleLeaderboardValues(marketLeaderboardDependencies());
}
