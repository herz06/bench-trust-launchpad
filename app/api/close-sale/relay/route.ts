import { handleCloseSaleRelay } from "@/app/lib/server/close-sale-handlers";
import {
  allowCloseSaleRelay,
  createCloseSaleDependencies,
} from "@/app/lib/server/close-sale-runtime";
import { isNetworkMember } from "@/app/lib/server/network";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * Relays the signed-in member's close, signed in their browser: checks it
 * again, adds bench_payer's signature, sends it until it lands, then asks
 * for the launch (close-sale-handlers.ts, close-sale-relay.ts).
 *
 * The launcher isn't wired in yet: pass it to createCloseSaleDependencies as
 * its second argument. Until then the settle job launches every closed sale.
 */
export async function POST(request: Request) {
  return handleCloseSaleRelay(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    dependencies: () => createCloseSaleDependencies(allowCloseSaleRelay),
  });
}
