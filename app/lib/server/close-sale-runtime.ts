import "server-only";
import { createSolanaRpc } from "@solana/kit";
import { benchPayer } from "./bench-payer";
import { createAccountsReader } from "./close-nonces";
import type {
  CloseSaleAccounts,
  CloseSaleDependencies,
  CloseSaleRpc,
  LaunchOutcome,
  resendPendingCloses,
} from "./close-sale-relay";
import { serverEnv } from "./env";
import { createPendingCloseStore } from "./pending-closes";
import { createRateLimiter } from "./rate-limit";
import { createRelayRpc } from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import { memberWallet } from "./wallets";

/**
 * The close-sale routes' dependencies from the server's settings: the chain
 * and the RPC on SOLANA_RPC_URL (it may carry an API key: never log it or
 * its errors), bench_payer, the members' wallets and the `pending_closes`
 * table in the database, and each route's rate limit.
 */

/**
 * Prepared closes: 10 per member per 10 minutes. A member closes once (again
 * only after a lapse); the rest is room for a nonce another close took first.
 */
export const allowCloseSalePrepare = createRateLimiter(10, 10 * 60_000);

/**
 * Relayed closes, whose fee Bench pays, and the launches they ask for: 10 per
 * member per 10 minutes. Asking again about a close that is still on its way
 * counts too.
 */
export const allowCloseSaleRelay = createRateLimiter(10, 10 * 60_000);

/** CloseSaleAccounts for an RPC URL: single reads and several accounts in one request. */
export function createCloseSaleAccounts(rpcUrl: string): CloseSaleAccounts {
  return { ...createAccountReader(rpcUrl), ...createAccountsReader(rpcUrl) };
}

/** CloseSaleRpc for an RPC URL (may carry an API key: never put its errors in a log or an answer). */
export function createCloseSaleRpc(rpcUrl: string): CloseSaleRpc {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async simulate(transaction) {
      const { value } = await rpc
        .simulateTransaction(transaction, {
          encoding: "base64",
          // Bench's signature isn't there yet, by design (close-sale-relay.ts);
          // the relay checks the member's and its own signature itself.
          sigVerify: false,
          commitment: "confirmed",
        })
        .send();
      return { err: value.err, logs: value.logs };
    },
    // As every relay sends: skipPreflight, and the node retries a few times.
    send: createRelayRpc(rpcUrl).send,
    async signatureStatus(signature, searchHistory) {
      const {
        value: [status],
      } = await rpc
        .getSignatureStatuses([signature], {
          searchTransactionHistory: searchHistory,
        })
        .send();
      if (!status) return null;
      return {
        confirmed:
          status.confirmationStatus === "confirmed" ||
          status.confirmationStatus === "finalized",
        err: status.err,
      };
    },
  };
}

/**
 * Until the launcher is wired in here, nothing launches from the relay: the
 * settle job launches every closed sale, and "pending" says exactly that.
 */
const launchBySettleJob = async (): Promise<LaunchOutcome> => "pending";

/** The dependencies of `prepareCloseSale` and `relayCloseSale`, with the route's rate limit. */
export async function createCloseSaleDependencies(
  allow: (memberId: string) => boolean,
  launch: CloseSaleDependencies["launch"] = launchBySettleJob
): Promise<CloseSaleDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  return {
    accounts: createCloseSaleAccounts(rpcUrl),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    benchPayer: await benchPayer(),
    rpc: createCloseSaleRpc(rpcUrl),
    pending: createPendingCloseStore(),
    launch,
  };
}

/** The dependencies of `resendPendingCloses`, for the settle job: no key and no member. */
export function createResendDependencies(): Parameters<
  typeof resendPendingCloses
>[0] {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  return {
    accounts: createCloseSaleAccounts(rpcUrl),
    rpc: createCloseSaleRpc(rpcUrl),
    pending: createPendingCloseStore(),
  };
}
