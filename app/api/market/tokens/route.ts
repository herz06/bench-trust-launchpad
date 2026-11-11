import { handleMarketTokens } from "@/app/lib/server/market-handlers";
import { marketDependencies } from "@/app/lib/server/market-runtime";

// Answered from the server's snapshot of the chain on every request, never
// at build time.
export const dynamic = "force-dynamic";

/**
 * Every live token's numbers: price, market cap and "trusted with", in
 * dollars and in SOL, with the pulls so far. Public and read-only: what the
 * chain shows anyone, for visitors signed in or not. Nothing is taken from
 * the request (market-handlers.ts, market-runtime.ts).
 */
export async function GET() {
  return handleMarketTokens(marketDependencies);
}
