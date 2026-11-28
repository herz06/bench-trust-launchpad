import { after } from "next/server";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import { approvalSigner } from "@/app/lib/server/approval-signer";
import { benchPayer } from "@/app/lib/server/bench-payer";
import { serverEnv } from "@/app/lib/server/env";
import { isNetworkMember } from "@/app/lib/server/network";
import { hasAcceptedTerms } from "@/app/lib/server/onboarding";
import { serverPayerBudget } from "@/app/lib/server/payer-budget";
import { chainClock } from "@/app/lib/server/pull-key-approval";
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

/**
 * Relays a member's pull-key transaction (relay-handler.ts, pull-key-relay.ts).
 * A first key's or a replacement's approval is checked against Bench's
 * approval key and the chain's clock, each read only for those two: the
 * other changes never wait on the approval key.
 */
export async function POST(request: Request) {
  const notice = passkeyReplacementNotice(after);
  return handleRelayRequest(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    allow: allowPullKeyRelay,
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    devMembers,
    relay: async () => ({
      memberWallet: (id) => memberWallet(id),
      benchPayer: await benchPayer(),
      rpc: createRelayRpc(serverEnv.SOLANA_RPC_URL),
      approvalSigner: async () => (await approvalSigner()).address,
      chainTime: chainClock(serverEnv.SOLANA_RPC_URL),
      inFlight: pullKeyRelayInFlight,
      payerBudget: serverPayerBudget(),
    }),
    replacementStarted: notice.landed,
    replacementUnconfirmed: notice.unconfirmed,
  });
}
