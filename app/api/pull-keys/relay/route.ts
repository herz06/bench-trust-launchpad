import { after } from "next/server";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import { benchPayer } from "@/app/lib/server/bench-payer";
import { serverEnv } from "@/app/lib/server/env";
import { isNetworkMember } from "@/app/lib/server/network";
import { hasAcceptedTerms } from "@/app/lib/server/onboarding";
import {
  allowPullKeyRelay,
  pullKeyRelayInFlight,
} from "@/app/lib/server/rate-limit";
import { handleRelayRequest } from "@/app/lib/server/relay-handler";
import { createRelayRpc } from "@/app/lib/server/relay-rpc";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";
import { passkeyReplacementNotice } from "@/app/lib/server/passkey-notice";
import { memberWallet } from "@/app/lib/server/wallets";

/**
 * Dev builds only: dev members and the signer for their dev wallets.
 * Production builds replace NODE_ENV with "production" and drop this branch,
 * dev module included (scripts/check-production-build.mjs checks).
 */
async function devMembers() {
  if (process.env.NODE_ENV !== "production" && serverEnv.DEV_MOCKS) {
    const { isDevMember, signAsDevMember } =
      await import("@/app/lib/server/dev-signer.dev");
    return { isDevMember, signAsDevMember };
  }
  return null;
}

/** Relays a member's pull-key transaction (relay-handler.ts, pull-key-relay.ts). */
export async function POST(request: Request) {
  const notice = passkeyReplacementNotice(after);
  return handleRelayRequest(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    devMembers,
    relay: async () => ({
      memberWallet: (id) => memberWallet(id),
      benchPayer: await benchPayer(),
      rpc: createRelayRpc(serverEnv.SOLANA_RPC_URL),
      allow: allowPullKeyRelay,
      inFlight: pullKeyRelayInFlight,
    }),
    replacementStarted: notice.landed,
    replacementUnconfirmed: notice.unconfirmed,
  });
}
