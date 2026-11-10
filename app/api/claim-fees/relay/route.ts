import { handleClaimFeesRelay } from "@/app/lib/server/claim-fees-handlers";
import {
  allowClaimFeesRelay,
  createClaimFeesDependencies,
} from "@/app/lib/server/claim-fees-runtime";
import { isNetworkMember } from "@/app/lib/server/network";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * The relay answers once the claim is confirmed or given up, which takes up
 * to about a minute (it waits 45 seconds for the confirmation): a host that
 * limits a request's time must allow that much.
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
    dependencies: () => createClaimFeesDependencies(allowClaimFeesRelay),
  });
}
