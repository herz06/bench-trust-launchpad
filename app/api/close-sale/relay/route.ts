import { after } from "next/server";
import { handleCloseSaleRelay } from "@/app/lib/server/close-sale-handlers";
import {
  allowCloseSaleRelay,
  createCloseFollowUp,
  createCloseSaleDependencies,
} from "@/app/lib/server/close-sale-runtime";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import { isNetworkMember } from "@/app/lib/server/network";
import { hasAcceptedTerms } from "@/app/lib/server/onboarding";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * Relays the signed-in member's close, signed in their browser: checks it
 * again, adds bench_payer's signature, sends it until it lands, then
 * launches the token (close-sale-handlers.ts, close-sale-relay.ts).
 *
 * The launch and the depositors' payouts go on after the answer: `after`
 * keeps the server at them. The settle job finishes whatever they leave.
 */
export async function POST(request: Request) {
  return handleCloseSaleRelay(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    dependencies: () =>
      createCloseSaleDependencies(
        allowCloseSaleRelay,
        createCloseFollowUp(after)
      ),
  });
}
