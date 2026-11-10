import "server-only";
import { createSolanaRpc } from "@solana/kit";
import { benchPayer } from "./bench-payer";
import type { ClaimFeesDependencies, ClaimFeesRpc } from "./claim-fees-relay";
import { serverEnv } from "./env";
import { createRateLimiter } from "./rate-limit";
import { createRelayRpc } from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import { memberWallet } from "./wallets";

/**
 * The claim-fees routes' dependencies from the server's settings: the chain
 * and the RPC on SOLANA_RPC_URL (it may carry an API key: never log it or
 * its errors), bench_payer, the members' wallets in the database, and each
 * route's rate limit.
 */

/**
 * Prepared claims: 10 per member per 10 minutes. A prepared claim costs
 * Bench nothing on-chain, only a few reads and a simulation on its RPC.
 */
export const allowClaimFeesPrepare = createRateLimiter(10, 10 * 60_000);

/**
 * Relayed claims, whose fee Bench pays: 10 per member per 10 minutes. A claim
 * that wasn't seen to land needs a new one, so the limit leaves room for
 * that and stops floods.
 */
export const allowClaimFeesRelay = createRateLimiter(10, 10 * 60_000);

/** The members with a claim on its way through the relay. */
const claimsInFlight = new Set<string>();

/**
 * One relayed claim per member at a time (claim-fees-relay.ts). In memory,
 * so per server instance, like the rate limits: it stops claims posted at
 * once, which would all pass the same simulation, and the limit above
 * bounds whatever gets past it.
 */
export const claimFeesInFlight = {
  begin(memberId: string): boolean {
    if (claimsInFlight.has(memberId)) return false;
    claimsInFlight.add(memberId);
    return true;
  },
  end(memberId: string): void {
    claimsInFlight.delete(memberId);
  },
};

/** ClaimFeesRpc for an RPC URL (may carry an API key: never put its errors in a log or an answer). */
export function createClaimFeesRpc(rpcUrl: string): ClaimFeesRpc {
  const rpc = createSolanaRpc(rpcUrl);
  // As every relay sends and confirms: skipPreflight, a few retries by the
  // node, and the signature's status until it is confirmed or time runs out.
  const { send, confirm } = createRelayRpc(rpcUrl);
  return {
    async latestBlockhash() {
      const { value } = await rpc
        .getLatestBlockhash({ commitment: "confirmed" })
        .send();
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    async simulate(transaction) {
      const { value } = await rpc
        .simulateTransaction(transaction, {
          encoding: "base64",
          // Bench's signature isn't there yet, by design (claim-fees-relay.ts);
          // the relay checks the member's and its own signature itself.
          sigVerify: false,
          commitment: "confirmed",
        })
        .send();
      return { err: value.err, logs: value.logs };
    },
    send,
    confirm,
  };
}

/** The dependencies of `prepareClaimFees` and `relayClaimFees`, with the route's rate limit. */
export async function createClaimFeesDependencies(
  allow: (memberId: string) => boolean
): Promise<ClaimFeesDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  return {
    accounts: createAccountReader(rpcUrl),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    inFlight: claimFeesInFlight,
    benchPayer: await benchPayer(),
    rpc: createClaimFeesRpc(rpcUrl),
  };
}
