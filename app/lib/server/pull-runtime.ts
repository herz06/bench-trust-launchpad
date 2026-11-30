import "server-only";
import { createSolanaRpc, type Address } from "@solana/kit";
import { benchPayer } from "./bench-payer";
import { serverEnv, type Cluster } from "./env";
import { pullTipLamports, readJitoTipFigures } from "./jito-tips";
import { createLeaderFilter, type LeaderRpc } from "./leader-filter";
import type { PullRelayDependencies, PullRelayRpc } from "./pull-relay";
import {
  createBlockEngine,
  createJitoPullSubmitter,
  createRpcPullSubmitter,
  type PullRpc,
  type PullSubmitter,
} from "./pull-submitter";
import { createRateLimiter } from "./rate-limit";
import {
  inTime,
  RELAY_READ_TIMEOUT_MS,
  RELAY_SEND_TIMEOUT_MS,
  RELAY_SIMULATE_TIMEOUT_MS,
  RELAY_STATUS_TIMEOUT_MS,
  RelayBehindError,
  type RelayRpcOptions,
} from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import { VALIDATOR_BLOCKLIST } from "./validator-blocklist";
import { memberWallet } from "./wallets";

/**
 * The pull route's dependencies from the server's settings: the chain and
 * the RPC on SOLANA_RPC_URL (it may carry an API key: never log it or its
 * errors), bench_payer, the members' wallets, the rate limit, and the path a
 * pull takes to the cluster.
 */

/**
 * How a pull reaches each cluster (docs/creator-withdrawal-model.md, Pull
 * without warning 5): as a Jito bundle wherever Jito runs, through the
 * server's RPC where it doesn't. Localnet and devnet have no Jito; mainnet
 * has, and its pulls go no other way (since 2026-11-30, when mainnet became
 * a cluster of the app). A cluster added to `CLUSTERS` has to be given its
 * path here, or this doesn't compile.
 */
export const PULL_PATHS: Record<Cluster, "plain" | "jito"> = {
  localnet: "plain",
  devnet: "plain",
  mainnet: "jito",
};

/**
 * Relayed pulls: 5 per member per 10 minutes. The owner's wallet pays a
 * pull's fee and tip, but each one Bench takes is a simulation on its RPC
 * and a submission. A pull that didn't land needs a new one, so the limit
 * leaves room for that and stops floods.
 */
export const allowPullRelay = createRateLimiter(5, 10 * 60_000);

/** How long the node gets to answer for the leader schedule: the Jito path's look before each offer. */
export const LEADER_TIMEOUT_MS = 5_000;

/** The pull's RPC limits, for tests to shorten (relay-rpc.ts's own defaults otherwise). */
export type PullRpcOptions = Pick<
  RelayRpcOptions,
  "simulateTimeoutMs" | "sendTimeoutMs" | "statusTimeoutMs"
> & { leaderTimeoutMs?: number };

/**
 * What the relay and both submitters ask an RPC URL (may carry an API key:
 * never put its errors in a log or an answer). Every call has a time limit
 * of its own (relay-rpc.ts: inTime; the second review's H-33): the
 * simulation and the send 15 seconds, a look at a status or at the chain's
 * height 10, the leader schedule 5. A status look, and a look at whether
 * the pull's blockhash is still valid, can be held to a slot: a node behind
 * it answers nothing (RelayBehindError).
 */
export function createPullRpc(
  rpcUrl: string,
  options: PullRpcOptions = {}
): PullRelayRpc & PullRpc & LeaderRpc {
  const rpc = createSolanaRpc(rpcUrl);
  const simulateMs = options.simulateTimeoutMs ?? RELAY_SIMULATE_TIMEOUT_MS;
  const sendMs = options.sendTimeoutMs ?? RELAY_SEND_TIMEOUT_MS;
  const statusMs = options.statusTimeoutMs ?? RELAY_STATUS_TIMEOUT_MS;
  const leaderMs = options.leaderTimeoutMs ?? LEADER_TIMEOUT_MS;
  return {
    async simulate(transaction, benchPayer, watch = []) {
      const { value } = await inTime(simulateMs, (abortSignal) =>
        rpc
          .simulateTransaction(transaction, {
            encoding: "base64",
            // Bench's signature isn't there yet, by design (pull-relay.ts);
            // the relay checks the member's signature itself.
            sigVerify: false,
            commitment: "confirmed",
            // bench_payer's account after the pull, for a node that gives no
            // balances with a simulation (pull-relay.ts: payerMovement), and
            // the accounts the relay watches besides.
            accounts: {
              addresses: [benchPayer, ...watch],
              encoding: "base64",
            },
          })
          .send({ abortSignal })
      );
      // A node before Agave 3.0 leaves the balances out altogether.
      const before = value.preBalances ?? null;
      const after = value.postBalances ?? null;
      const payer = value.accounts?.[0] ?? null;
      return {
        err: value.err,
        logs: value.logs,
        balances:
          before && after
            ? {
                before: before.map((lamports) => BigInt(lamports)),
                after: after.map((lamports) => BigInt(lamports)),
              }
            : null,
        benchPayerAfter: payer ? BigInt(payer.lamports) : null,
        // Only where something is watched: a closed account is answered as
        // nothing, which holds no lamports.
        ...(watch.length > 0
          ? {
              watchedAfter: value.accounts
                ? watch.map((_, index) => {
                    const found = value.accounts?.[index + 1];
                    return found ? BigInt(found.lamports) : 0n;
                  })
                : null,
            }
          : {}),
      };
    },
    async signatureStatus(signature, { minContextSlot } = {}) {
      const {
        context,
        value: [status],
      } = await inTime(statusMs, (abortSignal) =>
        rpc.getSignatureStatuses([signature]).send({ abortSignal })
      );
      if (minContextSlot !== undefined && context.slot < minContextSlot)
        throw new RelayBehindError();
      if (!status) return null;
      return {
        confirmed:
          status.confirmationStatus === "confirmed" ||
          status.confirmationStatus === "finalized",
        err: status.err,
      };
    },
    async chainHeight() {
      const info = await inTime(statusMs, (abortSignal) =>
        rpc.getEpochInfo({ commitment: "confirmed" }).send({ abortSignal })
      );
      return { blockHeight: info.blockHeight, slot: info.absoluteSlot };
    },
    async blockhashValid(blockhash, { minContextSlot }) {
      const { context, value } = await inTime(statusMs, (abortSignal) =>
        rpc
          .isBlockhashValid(blockhash, { commitment: "confirmed" })
          .send({ abortSignal })
      );
      // A node behind that slot says nothing of where the chain is now.
      if (context.slot < minContextSlot) throw new RelayBehindError();
      return value;
    },
    async send(transaction) {
      await inTime(sendMs, (abortSignal) =>
        rpc
          .sendTransaction(transaction, {
            encoding: "base64",
            // Simulated just before; the submitter sends it again itself.
            skipPreflight: true,
            maxRetries: 0n,
          })
          .send({ abortSignal })
      );
    },
    async slot() {
      return await inTime(leaderMs, (abortSignal) =>
        rpc.getSlot({ commitment: "processed" }).send({ abortSignal })
      );
    },
    async slotLeaders(start, limit) {
      return await inTime(leaderMs, (abortSignal) =>
        rpc.getSlotLeaders(start, limit).send({ abortSignal })
      );
    },
  };
}

/**
 * The submitter for a cluster's path. A given height that was wrong (N-20:
 * pull-submitter.ts, `onWrongHeight`) isn't logged: nothing at Bench may
 * show that a pull is being tried (docs/creator-withdrawal-model.md, Pull
 * without warning 3).
 */
export function createPullSubmitter(
  path: "plain" | "jito",
  rpc: PullRpc & LeaderRpc
): PullSubmitter {
  if (path === "plain") return createRpcPullSubmitter({ rpc });
  return createJitoPullSubmitter({
    rpc,
    blockEngine: createBlockEngine(),
    leaders: createLeaderFilter({
      rpc,
      blocklist: VALIDATOR_BLOCKLIST.map((validator) => validator.identity),
    }),
  });
}

/** The relay's dependencies for this server. */
export async function createPullRelayDependencies(): Promise<PullRelayDependencies> {
  const path = PULL_PATHS[serverEnv.SOLANA_CLUSTER];
  const rpc = createPullRpc(serverEnv.SOLANA_RPC_URL);
  return {
    // Each read within its time limit (the second review's H-33).
    accounts: createAccountReader(serverEnv.SOLANA_RPC_URL, {
      timeoutMs: RELAY_READ_TIMEOUT_MS,
    }),
    memberWallet: (id) => memberWallet(id),
    allow: allowPullRelay,
    benchPayer: await benchPayer(),
    rpc,
    submitter: createPullSubmitter(path, rpc),
    tip: path === "jito",
  };
}

/** What a page needs to build a pull, besides what it reads from the chain. Public values only. */
export type PullConfig = {
  cluster: Cluster;
  /** The browser's RPC, never the server's. */
  rpcUrl: string;
  programId: Address;
  benchPayer: Address;
  rpId: string;
  origin: string;
  /**
   * Where pulls go through Jito: what a pull tips, in lamports (a string: it
   * travels as JSON), from Jito's live figures (jito-tips.ts: the 99th
   * percentile, within 0.0001 to 0.005 SOL). Null elsewhere. Jito's tip
   * accounts and its marker are constants of the page's own code
   * (app/lib/jito/tip.ts).
   */
  tip: { lamports: string } | null;
};

export async function readPullConfig(programId: Address): Promise<PullConfig> {
  const payer = await benchPayer();
  return {
    cluster: serverEnv.SOLANA_CLUSTER,
    rpcUrl: serverEnv.PUBLIC_SOLANA_RPC_URL,
    programId,
    benchPayer: payer.address,
    rpId: serverEnv.PASSKEY_RP_ID,
    origin: serverEnv.PASSKEY_ORIGIN,
    tip:
      PULL_PATHS[serverEnv.SOLANA_CLUSTER] === "jito"
        ? {
            lamports: pullTipLamports(await readJitoTipFigures()).toString(),
          }
        : null,
  };
}
