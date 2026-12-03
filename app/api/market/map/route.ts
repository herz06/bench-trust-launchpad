import { handleMarketMap } from "@/app/lib/server/market-map-handlers";
import { marketMapDependencies } from "@/app/lib/server/market-runtime";

// Answered from what the server has read of its database on every request,
// never at build time.
export const dynamic = "force-dynamic";

/**
 * The map's tokens and lines: every token on Bench's list, live or in its
 * trusted sale, and every connection between members, by token number.
 * Public, read-only and the same for everyone: numbers, never a name.
 * Nothing is taken from the request (market-map-handlers.ts,
 * market-map.ts).
 */
export async function GET() {
  return handleMarketMap(marketMapDependencies());
}
