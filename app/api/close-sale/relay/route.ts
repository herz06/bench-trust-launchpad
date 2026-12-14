import { after } from "next/server";
import { handleCloseSaleRelay } from "@/app/lib/server/close-sale-handlers";
import {
  allowCloseSaleRelay,
  createCloseFollowUp,
  createCloseSaleDependencies,
} from "@/app/lib/server/close-sale-runtime";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import { serverEnv } from "@/app/lib/server/env";
import { isNetworkMember } from "@/app/lib/server/network";
import { hasAcceptedTerms } from "@/app/lib/server/onboarding";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * The relay answers once the close has landed or its blockhash has run out,
 * which takes up to about a minute and a half, and then waits up to 30
 * seconds for the launch: a host that limits a request's time must allow
 * that much. A request cut off sooner stops sending, but what it sent can
 * still land until the blockhash runs out, and the owner's browser asks
 * again with the same close.
 */
export const maxDuration = 180;

/**
 * Relays the signed-in member's close, signed in their browser: checks it
 * again, adds bench_payer's signature, sends it until it lands or its
 * blockhash runs out, then launches the token (close-sale-handlers.ts,
 * close-sale-relay.ts).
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
    allow: allowCloseSaleRelay,
    closesPaused: () => serverEnv.CLOSES_PAUSED,
    dependencies: () =>
      createCloseSaleDependencies(
        allowCloseSaleRelay,
        createCloseFollowUp(after)
      ),
  });
}
