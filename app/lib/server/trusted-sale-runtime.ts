import "server-only";
import { TERMS_VERSION } from "../onboarding/terms";
import { approvalSigner } from "./approval-signer";
import { benchPayer } from "./bench-payer";
import { areConnected } from "./connections";
import { serverEnv } from "./env";
import { hasAcceptedTerms } from "./onboarding";
import { trustedSaleRelayInFlight } from "./rate-limit";
import { createRelayRpc } from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import { databaseTrustLevels } from "./trust-levels";
import type {
  TrustedSaleDependencies,
  UsedApproval,
} from "./trusted-sale-relay";
import { memberIdForWallet, memberWallet } from "./wallets";

/**
 * Remembers the approvals of the deposits handed to the network
 * (trusted-sale-relay.ts: `approvals`), each by its wallet, token and
 * expiry. `use` answers false for one it has seen. One is let go once it
 * has expired, by the relay's clock: by then the relay refuses it as
 * expired itself.
 */
export function createApprovalMemory(): {
  use(approval: UsedApproval, now: bigint): boolean;
} {
  // In the order they were relayed. The relay takes no approval that lasts
  // more than 15 minutes, so letting go of the oldest while they have
  // expired keeps none for longer than 15 minutes after it was relayed.
  const used = new Map<string, bigint>();
  return {
    use(approval, now) {
      for (const [key, expiresAt] of used) {
        if (expiresAt >= now) break;
        used.delete(key);
      }
      const key = `${approval.wallet} ${approval.mint} ${approval.expiresAt}`;
      if (used.has(key)) return false;
      used.set(key, approval.expiresAt);
      return true;
    },
  };
}

/**
 * The deposits' approvals this server instance has handed to the network.
 * In memory, so per instance, like the rate limits and the one-at-a-time
 * rule: those stop deposits posted at once, this one a deposit whose
 * approval was used by one that may still land.
 */
export const usedApprovals = createApprovalMemory();

/**
 * The trusted-sale routes' dependencies from the server's settings: the chain
 * and the relay's RPC on SOLANA_RPC_URL (it may carry an API key: never log
 * it or its errors), bench_payer, the approval key (a keypair file on local
 * and devnet, refused in production until its key-management signer exists),
 * the database's members, their acceptance of the terms and their
 * connections, the orders' trust levels (trust_levels, migration 0016), the
 * route's rate limit, and the relay's rule of one deposit or take-back per
 * member at a time and its memory of the approvals used.
 */
export async function createTrustedSaleDependencies(
  allow: (memberId: string) => boolean
): Promise<TrustedSaleDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  const [payer, approvalKey] = await Promise.all([
    benchPayer(),
    approvalSigner(),
  ]);
  return {
    accounts: createAccountReader(rpcUrl),
    memberIdForWallet: (wallet) => memberIdForWallet(wallet),
    areConnected: (memberA, memberB) => areConnected(memberA, memberB),
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    inFlight: trustedSaleRelayInFlight,
    approvals: usedApprovals,
    benchPayer: payer,
    approvalKey,
    trustLevels: databaseTrustLevels(),
    // Every request within its time limit, the blockhash for prepare too.
    rpc: createRelayRpc(rpcUrl),
  };
}
