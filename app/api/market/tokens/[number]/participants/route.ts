import { handleMarketParticipants } from "@/app/lib/server/market-participants-handlers";
import { marketParticipantsDependencies } from "@/app/lib/server/market-runtime";

// Answered from what the server has read of the chain on every request,
// never at build time.
export const dynamic = "force-dynamic";

/**
 * Who has put money into a token's trusted sale while it runs, by the
 * token's number (the n in "TT n"): the largest deposit first, 100 at the
 * most, with how many there are in all. Public and read-only: what the
 * chain shows anyone. A participant is the number of the Bench token their
 * wallet owns, or the wallet: never a name. The number in the path is all
 * that is taken from the request (market-participants-handlers.ts,
 * market-runtime.ts).
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ number: string }> }
) {
  const { number } = await context.params;
  return handleMarketParticipants(number, marketParticipantsDependencies());
}
