import { handleMarketHolders } from "@/app/lib/server/market-holders-handlers";
import { marketHoldersDependencies } from "@/app/lib/server/market-runtime";

// Answered from what the server has read of the chain on every request,
// never at build time.
export const dynamic = "force-dynamic";

/**
 * A live token's largest holders, by its number (the n in "TT n"): 20 at
 * the most, the largest first, with how many hold it in all. Public and
 * read-only: what the chain shows anyone. A holder is the number of the
 * Bench token their wallet owns, or the wallet: never a name. The number
 * in the path is all that is taken from the request
 * (market-holders-handlers.ts, market-runtime.ts).
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ number: string }> }
) {
  const { number } = await context.params;
  return handleMarketHolders(number, marketHoldersDependencies());
}
