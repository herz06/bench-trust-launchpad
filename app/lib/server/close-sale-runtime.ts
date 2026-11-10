import "server-only";
import { createSolanaRpc } from "@solana/kit";
import { benchPayer } from "./bench-payer";
import { createAccountsReader } from "./close-nonces";
import {
  resendPendingCloses,
  type CloseSaleAccounts,
  type CloseSaleDependencies,
  type CloseSaleRpc,
  type LaunchOutcome,
} from "./close-sale-relay";
import { serverEnv } from "./env";
import {
  followClose,
  isLive,
  type LauncherDependencies,
  type PendingCloses,
} from "./launcher";
import { createLauncherDependencies } from "./launcher-runtime";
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
 * No launch from here: the settle job launches every closed sale, and
 * "pending" says exactly that. The default, for the prepare route, which
 * never launches.
 */
const launchBySettleJob = async (): Promise<LaunchOutcome> => "pending";

/**
 * The relay's launch (CloseSaleDependencies.launch): the launcher's launch of
 * the token whose sale just closed, with its depositors' payouts behind it
 * (launcher.ts: followClose).
 *
 * - The answer is the launch's alone, so the owner doesn't wait for the
 *   payouts. A token that is live counts as launched, also where its
 *   read-back failed: that is Bench's to look into, not the owner's.
 * - `keepAlive` gets the whole follow-up at once, while the request is still
 *   open, so the server goes on with it after the answer (the route passes
 *   next/server's `after`). Whatever it leaves unfinished, the settle job
 *   finishes. On a host that can't keep work alive `after` throws: the
 *   follow-up then runs as far as the host lets it, and the answer is still
 *   the launch's.
 * - Logs kinds and check names only: never a wallet, a mint, a signature or
 *   an error's text.
 */
export function createCloseFollowUp(
  keepAlive: (work: Promise<unknown>) => void,
  dependencies: () => Promise<LauncherDependencies> = () =>
    createLauncherDependencies()
): CloseSaleDependencies["launch"] {
  return (token) => {
    const followUp = Promise.resolve()
      .then(dependencies)
      .then((deps) => followClose(token, deps));
    const work = followUp
      .then(({ settled }) => settled)
      .then(({ launch, payout }) => {
        if (launch.status === "failed")
          console.error(
            launch.kind === "read-back-failed"
              ? `[close-sale] launch read-back failed: ${(launch.checks ?? []).join(", ")}`
              : `[close-sale] launch failed: ${launch.kind}`
          );
        if (payout && payout.status !== "complete")
          console.error(
            `[close-sale] payout ${payout.status}${payout.status === "failed" ? `: ${payout.kind}` : ""}`
          );
      })
      .catch(() => {
        console.error("[close-sale] follow-up failed");
      });
    try {
      keepAlive(work);
    } catch {
      console.error("[close-sale] follow-up can't be kept alive");
    }
    return followUp
      .then(({ launch }) => launch)
      .then((launch): LaunchOutcome =>
        isLive(launch) ? "launched" : "failed"
      );
  };
}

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

/**
 * The owners' pending closes as the settle job takes them (launcher.ts:
 * PendingCloses): the `pending_closes` table, each row sent again until its
 * close can't land anymore. They need the database; the job's other steps
 * read the chain alone and go on without it.
 */
export function createPendingCloses(): PendingCloses {
  return {
    resendAll: () => resendPendingCloses(createResendDependencies()),
    count: async () => (await createPendingCloseStore().list()).length,
  };
}
