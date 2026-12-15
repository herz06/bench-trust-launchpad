import { solUsdHoursDependencies } from "@/app/lib/server/market-runtime";
import { handleSolUsdHours } from "@/app/lib/server/sol-usd-hours-handlers";

// Answered from what the server keeps of SOL's past prices on every
// request, never at build time.
export const dynamic = "force-dynamic";

/**
 * SOL's price in dollars over each of the hours `?at=` names (their starts,
 * in unix seconds, oldest first, comma-separated, 200 at the most), as the
 * server keeps it from CoinGecko (from Birdeye with MARKET_DATA_SOURCE set
 * to it): what a token's page shows each trade in the dollars of its own
 * hour with. Public and read-only, the same for
 * everyone. The hours are all that is taken from the request
 * (sol-usd-hours-handlers.ts, market-runtime.ts).
 */
export async function GET(request: Request) {
  return handleSolUsdHours(
    new URL(request.url).searchParams.get("at"),
    solUsdHoursDependencies
  );
}
