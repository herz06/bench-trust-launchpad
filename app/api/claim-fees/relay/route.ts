import { handleClaimFeesRelay } from "@/app/lib/server/claim-fees-handlers";
import {
  allowClaimFeesRelay,
  createClaimFeesDependencies,
} from "@/app/lib/server/claim-fees-runtime";
import { isNetworkMember } from "@/app/lib/server/network";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * The relay answers once the claim is confirmed or given up: its reads,
 * simulation, send and confirmation fit in this, whatever a node does
 * (claim-fees-relay.ts: CLAIM_RELAY_BUDGET_MS; the second review's H-33).
 */
export const maxDuration = 90;

/**
 * Relays the signed-in member's fee claim, signed in their browser: checks
 * that it is exactly their own claim, simulates it, adds bench_payer's
 * signature, sends and confirms it (claim-fees-handlers.ts,
 * claim-fees-relay.ts).
 */
export async function POST(request: Request) {
  return handleClaimFeesRelay(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    allow: allowClaimFeesRelay,
    dependencies: () => createClaimFeesDependencies(allowClaimFeesRelay),
  });
}
