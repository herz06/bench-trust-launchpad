import { isNetworkMember } from "@/app/lib/server/network";
import { handlePullRelay } from "@/app/lib/server/pull-handler";
import {
  allowPullRelay,
  createPullRelayDependencies,
} from "@/app/lib/server/pull-runtime";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";

/**
 * A pull is followed until it has landed or its blockhash has run out, which
 * takes up to about a minute and a half: a host that limits a request's time
 * must allow that much.
 */
export const maxDuration = 120;

/**
 * Relays the signed-in member's pull, built, approved with the passkey and
 * signed in their browser: checks that it is exactly their own pull,
 * simulates it, adds bench_payer's signature and submits it privately
 * (pull-handler.ts, pull-relay.ts). Nothing about it is logged or stored.
 */
export async function POST(request: Request) {
  return handlePullRelay(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    allow: allowPullRelay,
    dependencies: createPullRelayDependencies,
  });
}
