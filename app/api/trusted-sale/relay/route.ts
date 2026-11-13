import { allowTrustedSaleRelay } from "@/app/lib/server/rate-limit";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";
import { handleRelayRequest } from "@/app/lib/server/trusted-sale-handlers";
import { createTrustedSaleDependencies } from "@/app/lib/server/trusted-sale-runtime";

/**
 * Relays the signed-in member's trusted-sale deposit or withdrawal, signed in
 * their browser: checks it again, simulates it, adds bench_payer's
 * signature, sends and confirms it (trusted-sale-handlers.ts,
 * trusted-sale-relay.ts).
 */
export async function POST(request: Request) {
  return handleRelayRequest(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    dependencies: () => createTrustedSaleDependencies(allowTrustedSaleRelay),
  });
}
