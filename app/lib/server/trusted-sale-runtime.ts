import "server-only";
import { TERMS_VERSION } from "../onboarding/terms";
import { approvalSigner } from "./approval-signer";
import { benchPayer } from "./bench-payer";
import { createSenderRpc } from "./bench-sender";
import { areConnected } from "./connections";
import { serverEnv } from "./env";
import { hasAcceptedTerms } from "./onboarding";
import { createRelayRpc } from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import type { TrustedSaleDependencies } from "./trusted-sale-relay";
import { memberIdForWallet, memberWallet } from "./wallets";

/**
 * The trusted-sale routes' dependencies from the server's settings: the chain
 * and the relay's RPC on SOLANA_RPC_URL (it may carry an API key: never log
 * it or its errors), bench_payer, the approval key (a keypair file on local
 * and devnet, refused in production until its key-management signer exists),
 * the database's members, their acceptance of the terms and their
 * connections, and the route's rate limit.
 */
export async function createTrustedSaleDependencies(
  allow: (memberId: string) => boolean
): Promise<TrustedSaleDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  const [payer, approvalKey] = await Promise.all([
    benchPayer(),
    approvalSigner(),
  ]);
  const sender = createSenderRpc(rpcUrl);
  return {
    accounts: createAccountReader(rpcUrl),
    memberIdForWallet: (wallet) => memberIdForWallet(wallet),
    areConnected: (memberA, memberB) => areConnected(memberA, memberB),
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    benchPayer: payer,
    approvalKey,
    rpc: {
      ...createRelayRpc(rpcUrl),
      latestBlockhash: () => sender.latestBlockhash(),
    },
  };
}
