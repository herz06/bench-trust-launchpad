import { after } from "next/server";
import { handleMarketToken } from "@/app/lib/server/market-handlers";
import { marketTokenDependencies } from "@/app/lib/server/market-runtime";

// Answered from the server's snapshot of the chain on every request, never
// at build time.
export const dynamic = "force-dynamic";

/**
 * One live token's numbers, by its number (the n in "TT n"): price, market
 * cap and "trusted with", in dollars and in SOL, and its pulls so far, each
 * with its time and what it paid. Public and read-only: what the chain shows
 * anyone. The number in the path is all that is taken from the request
 * (market-handlers.ts, market-runtime.ts).
 *
 * When the chain counts a pull that Bench hasn't stored yet, the token's new
 * events are read once the answer is out: `after` keeps the server at it.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ number: string }> }
) {
  const { number } = await context.params;
  return handleMarketToken(number, marketTokenDependencies(after));
}
