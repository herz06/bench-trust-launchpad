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
 * server's RPC where it doesn't. Localnet and devnet have no Jito. A cluster
 * added to `CLUSTERS` has to be given its path here, or this doesn't compile:
 * mainnet's is "jito".
 */
export const PULL_PATHS: Record<Cluster, "plain" | "jito"> = {
  localnet: "plain",
  devnet: "plain",
};

/**
 * Relayed pulls: 5 per member per 10 minutes. The owner's wallet pays a
 * pull's fee and tip, but each one Bench takes is a simulation on its RPC
 * and a submission. A pull that didn't land needs a new one, so the limit
 * leaves room for that and stops floods.
 */
export const allowPullRelay = createRateLimiter(5, 10 * 60_000);

/** What the relay and both submitters ask an RPC URL (may carry an API key: never put its errors in a log or an answer). */
export function createPullRpc(
  rpcUrl: string
): PullRelayRpc & PullRpc & LeaderRpc {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async simulate(transaction, benchPayer, watch = []) {
      const { value } = await rpc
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
        .send();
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
    async signatureStatus(signature) {
      const {
        value: [status],
      } = await rpc.getSignatureStatuses([signature]).send();
      if (!status) return null;
      return {
        confirmed:
          status.confirmationStatus === "confirmed" ||
          status.confirmationStatus === "finalized",
        err: status.err,
      };
    },
    async blockhashValid(blockhash) {
      const { value } = await rpc
        .isBlockhashValid(blockhash, { commitment: "confirmed" })
        .send();
      return value;
    },
    async send(transaction) {
      await rpc
        .sendTransaction(transaction, {
          encoding: "base64",
          // Simulated just before; the submitter sends it again itself.
          skipPreflight: true,
          maxRetries: 0n,
        })
        .send();
    },
    async slot() {
      return await rpc.getSlot({ commitment: "processed" }).send();
    },
    async slotLeaders(start, limit) {
      return await rpc.getSlotLeaders(start, limit).send();
    },
  };
}

/** The submitter for a cluster's path. */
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
    accounts: createAccountReader(serverEnv.SOLANA_RPC_URL),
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
