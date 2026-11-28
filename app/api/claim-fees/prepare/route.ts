import { handleClaimFeesPrepare } from "@/app/lib/server/claim-fees-handlers";
import {
  allowClaimFeesPrepare,
  createClaimFeesDependencies,
} from "@/app/lib/server/claim-fees-runtime";
import { isNetworkMember } from "@/app/lib/server/network";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * Prepares the signed-in member's claim of their own token's trading fees:
 * the unsigned transaction that their browser signs with Turnkey, and what
 * it would pay (claim-fees-handlers.ts, claim-fees-relay.ts).
 */
export async function POST(request: Request) {
  return handleClaimFeesPrepare(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    allow: allowClaimFeesPrepare,
    dependencies: () => createClaimFeesDependencies(allowClaimFeesPrepare),
  });
}
