import { handleMarketConnections } from "@/app/lib/server/market-connections-handlers";
import { marketConnectionsDependencies } from "@/app/lib/server/market-runtime";

// Answered from what the server has read of its database on every request,
// never at build time.
export const dynamic = "force-dynamic";

/**
 * Who a live token's owner is connected with, by the token's number (the n
 * in "TT n"): their token numbers, the lowest first, 2,000 at the most, with
 * how many there are in all. Public and read-only, and only where Bench has
 * confirmed the owner: numbers, never a name. The number in the path is all
 * that is taken from the request (market-connections-handlers.ts,
 * market-runtime.ts).
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ number: string }> }
) {
  const { number } = await context.params;
  return handleMarketConnections(number, marketConnectionsDependencies());
}
