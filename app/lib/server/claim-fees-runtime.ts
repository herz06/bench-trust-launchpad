import "server-only";
import { benchPayer } from "./bench-payer";
import { serverPayerBudget } from "./payer-budget";
import type { ClaimFeesDependencies, ClaimFeesRpc } from "./claim-fees-relay";
import { serverEnv } from "./env";
import { createInFlight, createRateLimiter } from "./rate-limit";
import {
  createRelayRpc,
  RELAY_READ_TIMEOUT_MS,
  type RelayRpcOptions,
} from "./relay-rpc";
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

/**
 * One relayed claim per member at a time (claim-fees-relay.ts). In memory,
 * so per server instance, like the rate limits: it stops claims posted at
 * once, which would all pass the same simulation, and the limit above
 * bounds whatever gets past it.
 */
export const claimFeesInFlight = createInFlight();

/**
 * ClaimFeesRpc for an RPC URL (may carry an API key: never put its errors in
 * a log or an answer). Every request is the relays' own, within its time
 * limit (relay-rpc.ts): a node that hangs can't hold a member's claim, and
 * with it their turn at the relay, for minutes. The simulation checks no
 * signature: Bench's isn't there yet, by design (claim-fees-relay.ts), and
 * the relay checks the member's and its own itself. `options` shortens the
 * limits, for tests.
 */
export function createClaimFeesRpc(
  rpcUrl: string,
  options?: RelayRpcOptions
): ClaimFeesRpc {
  const { latestBlockhash, simulate, send, confirm } = createRelayRpc(
    rpcUrl,
    options
  );
  return { latestBlockhash, simulate, send, confirm };
}

/** The dependencies of `prepareClaimFees` and `relayClaimFees`, with the route's rate limit. */
export async function createClaimFeesDependencies(
  allow: (memberId: string) => boolean
): Promise<ClaimFeesDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  return {
    accounts: createAccountReader(rpcUrl, { timeoutMs: RELAY_READ_TIMEOUT_MS }),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    inFlight: claimFeesInFlight,
    benchPayer: await benchPayer(),
    // A relayed claim is paid within the day's budget (N-07).
    payerBudget: serverPayerBudget(),
    rpc: createClaimFeesRpc(rpcUrl),
  };
}
