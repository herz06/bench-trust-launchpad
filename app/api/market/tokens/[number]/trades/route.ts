import { marketTradesDependencies } from "@/app/lib/server/market-runtime";
import { handleMarketTrades } from "@/app/lib/server/market-trades-handlers";

// Answered from what the server has read of the chain on every request,
// never at build time.
export const dynamic = "force-dynamic";

/**
 * One live token's trades, by its number (the n in "TT n"), the newest
 * first, 25 a page; with `?before=<cursor>` the page before one already
 * had. Public and read-only: what the chain shows anyone. A trader is the
 * number of the Bench token their wallet owns, or the wallet: never a name.
 * The number in the path and the cursor are all that is taken from the
 * request (market-trades-handlers.ts, market-runtime.ts).
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ number: string }> }
) {
  const { number } = await context.params;
  return handleMarketTrades(
    number,
    new URL(request.url).searchParams.get("before"),
    marketTradesDependencies()
  );
}
