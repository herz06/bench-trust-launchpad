import "server-only";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { TERMS_VERSION } from "../onboarding/terms";
import { toHex } from "../trusted-sale/seal";
import { approvalSigner } from "./approval-signer";
import { isMemberBarred } from "./member-bar";
import { benchPayer } from "./bench-payer";
import { asOneReader, sharedPacedSender } from "./chain-history";
import { areConnected } from "./connections";
import { serverEnv } from "./env";
import { listUnpaidTickets, readTokenState } from "./launch-chain";
import { hasAcceptedTerms } from "./onboarding";
import { allowTrustedSaleReseal, trustedSaleRelayInFlight } from "./rate-limit";
import { serverPayerBudget } from "./payer-budget";
import { createRelayRpc, RELAY_READ_TIMEOUT_MS } from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import { createLevelPruner } from "./trust-level-pruning";
import { findBenchToken } from "./trusted-sale-access";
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
 * it or its errors), bench_payer, the approval key (a keypair file, which
 * only deposits load: approval-signer.ts),
 * the database's members, their acceptance of the terms and their
 * connections, the orders' trust levels (trust_levels, migration 0016), the
 * route's rate limit, and the relay's rule of one deposit or take-back per
 * member at a time and its memory of the approvals used.
 */
export async function createTrustedSaleDependencies(
  allow: (memberId: string) => boolean,
  options: {
    /** Keeps work alive after the answer (next/server's `after`): the levels' pruning. */
    keepAlive?: (work: Promise<unknown>) => void;
  } = {}
): Promise<TrustedSaleDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  const payer = await benchPayer();
  const levels = databaseTrustLevels();
  // Each read within its time limit (the second review's H-33).
  const accounts = createAccountReader(rpcUrl, {
    timeoutMs: RELAY_READ_TIMEOUT_MS,
  });
  return {
    accounts,
    memberIdForWallet: (wallet) => memberIdForWallet(wallet),
    memberBarred: (memberId) => isMemberBarred(memberId),
    areConnected: (memberA, memberB) => areConnected(memberA, memberB),
    acceptedTerms: (memberId) => hasAcceptedTerms(memberId, TERMS_VERSION),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    inFlight: trustedSaleRelayInFlight,
    approvals: usedApprovals,
    // Level changes, counted apart within the relay's limit (H-15).
    allowReseal: allowTrustedSaleReseal,
    benchPayer: payer,
    // Loaded where a deposit needs it, not for a take-back (the second
    // review's H-26).
    approvalKey: approvalSigner,
    trustLevels: levels,
    // A sale's levels no ticket holds, pruned after a deposit's prepare
    // (H-20): its tickets listed through the server's line for its RPC, and
    // its depositors read after that, which the listing must match (the
    // verification round's R-H-13-V1 and N-16).
    pruneLevels: createLevelPruner({
      store: levels,
      listing: async (mint) => {
        const tickets = await listUnpaidTickets(
          rpcUrl,
          mint,
          BENCH_PROGRAM_ADDRESS,
          asOneReader(sharedPacedSender(rpcUrl))
        );
        const token = await findBenchToken(accounts, mint);
        const state = token
          ? await readTokenState(accounts, token.owner)
          : null;
        return {
          seals: new Set(tickets.map((ticket) => toHex(ticket.seal))),
          tickets: tickets.length,
          depositors: state && state.mint === mint ? state.depositors : -1,
        };
      },
      keepAlive: options.keepAlive,
    }),
    // Every request within its time limit, the blockhash for prepare too.
    rpc: createRelayRpc(rpcUrl),
    // A relayed deposit is paid within the day's budget (N-07).
    payerBudget: serverPayerBudget(),
  };
}
