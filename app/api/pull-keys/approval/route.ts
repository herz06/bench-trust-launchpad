import { after } from "next/server";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import { approvalSigner } from "@/app/lib/server/approval-signer";
import { db } from "@/app/lib/server/db";
import { serverEnv } from "@/app/lib/server/env";
import { isNetworkMember } from "@/app/lib/server/network";
import { hasAcceptedTerms } from "@/app/lib/server/onboarding";
import { passkeyReplacementNotice } from "@/app/lib/server/passkey-notice";
import {
  chainClock,
  handleKeyApprovalRequest,
  passkeyRowsOf,
  pullKeyReader,
  tokenStateReader,
} from "@/app/lib/server/pull-key-approval";
import { allowPullKeyApproval } from "@/app/lib/server/rate-limit";
import { isSameOrigin } from "@/app/lib/server/same-origin";
import { getSessionUser } from "@/app/lib/server/session";
import { memberWallet } from "@/app/lib/server/wallets";

/**
 * Bench's approval of one of the signed-in member's sign-in passkeys as
 * their first pull key or a replacement of their pull keys
 * (pull-key-approval.ts). Their passkey rows are read plainly, never through
 * passkey-store.ts's lockedPasskeys: asking for an approval writes nothing.
 * A replacement's approval asks for a pull key on the chain to replace, by
 * another key than the ones registered there, and is mailed to the member's
 * proven address first (passkey-notice.ts).
 */
export async function POST(request: Request) {
  return handleKeyApprovalRequest(request, {
    sameOrigin: isSameOrigin,
    sessionUser: getSessionUser,
    isNetworkMember: (member) => isNetworkMember(member),
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    allow: allowPullKeyApproval,
    memberWallet: (memberId) => memberWallet(memberId),
    ownsToken: tokenStateReader(serverEnv.SOLANA_RPC_URL),
    pullKeysOf: pullKeyReader(serverEnv.SOLANA_RPC_URL),
    passkeyRows: (memberId) => passkeyRowsOf(db, memberId),
    approvalKey: approvalSigner,
    chainTime: chainClock(serverEnv.SOLANA_RPC_URL),
    mailReplacement: (memberId) =>
      passkeyReplacementNotice((task) => after(task)).approving(memberId),
  });
}
