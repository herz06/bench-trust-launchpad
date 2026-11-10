import { handleCloseSalePrepare } from "@/app/lib/server/close-sale-handlers";
import {
  allowCloseSalePrepare,
  createCloseSaleDependencies,
} from "@/app/lib/server/close-sale-runtime";
import { isNetworkMember } from "@/app/lib/server/network";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * Prepares the signed-in member's close of their own trusted sale: the
 * unsigned transaction on a durable nonce that their browser signs with
 * Turnkey (close-sale-handlers.ts, close-sale-relay.ts).
 */
export async function POST(request: Request) {
  return handleCloseSalePrepare(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    dependencies: () => createCloseSaleDependencies(allowCloseSalePrepare),
  });
}
