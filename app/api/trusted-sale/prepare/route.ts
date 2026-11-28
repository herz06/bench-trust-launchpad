import { after } from "next/server";
import { allowTrustedSaleApproval } from "@/app/lib/server/rate-limit";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";
import { handlePrepareRequest } from "@/app/lib/server/trusted-sale-handlers";
import { createTrustedSaleDependencies } from "@/app/lib/server/trusted-sale-runtime";

/**
 * Prepares the signed-in member's trusted-sale deposit (with Bench's approval)
 * or withdrawal: the unsigned transaction their browser signs with Turnkey
 * (trusted-sale-handlers.ts, trusted-sale-relay.ts). A deposit's prepare
 * prunes the sale's unused levels after the answer (`after`).
 */
export async function POST(request: Request) {
  return handlePrepareRequest(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    allow: allowTrustedSaleApproval,
    dependencies: () =>
      createTrustedSaleDependencies(allowTrustedSaleApproval, {
        keepAlive: after,
      }),
  });
}
