import { handleMarketToken } from "@/app/lib/server/market-handlers";
import { marketDependencies } from "@/app/lib/server/market-runtime";

// Answered from the server's snapshot of the chain on every request, never
// at build time.
export const dynamic = "force-dynamic";

/**
 * One live token's numbers, by its number (the n in "TT n"): price, market
 * cap and "trusted with", in dollars and in SOL. Public and read-only: what
 * the chain shows anyone. The number in the path is all that is taken from
 * the request (market-handlers.ts, market-runtime.ts).
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ number: string }> }
) {
  const { number } = await context.params;
  return handleMarketToken(number, marketDependencies);
}
