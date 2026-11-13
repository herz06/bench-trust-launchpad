import "server-only";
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
import { createRelayRpc, type RelayRpcOptions } from "./relay-rpc";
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

/**
 * CloseSaleRpc for an RPC URL (may carry an API key: never put its errors in
 * a log or an answer). Every request is the relays' own, within its time
 * limit (relay-rpc.ts): a node that hangs can't hold an owner's close, or
 * the settle job, for minutes. The simulation checks no signature: Bench's
 * isn't there yet, by design (close-sale-relay.ts), and the relay checks the
 * member's and its own itself. A send is skipPreflight, and the node retries
 * a few times. `options` shortens the limits, for tests.
 */
export function createCloseSaleRpc(
  rpcUrl: string,
  options?: RelayRpcOptions
): CloseSaleRpc {
  const relay = createRelayRpc(rpcUrl, options);
  return {
    simulate: relay.simulate,
    send: relay.send,
    signatureStatus: (signature, searchHistory) =>
      relay.signatureStatus(signature, { searchHistory }),
  };
}

/**
 * No launch from here: the settle job launches every closed sale, and
 * "pending" says exactly that. The default, for the prepare route, which
 * never launches.
 */
const launchBySettleJob = async (): Promise<LaunchOutcome> => "pending";

/** A token's follow-up while it runs: what the relay answers, and the whole work. */
type RunningFollowUp = {
  launch: Promise<LaunchOutcome>;
  work: Promise<unknown>;
};

/**
 * The follow-ups this server instance is running, by the token's mint
 * (createCloseFollowUp). In memory, so per instance, like the rate limits.
 */
export type RunningFollowUps = Map<string, RunningFollowUp>;

const runningFollowUps: RunningFollowUps = new Map();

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
 * - One follow-up per token at a time (`running`, per server instance): the
 *   relay asks for the launch on every request while the sale is closed, so
 *   requests posted at once would each send a launch and payout batches,
 *   all but one refused on-chain at Bench's fee. A request that finds the
 *   token's follow-up running joins it: it is answered with that launch,
 *   and keeps that work alive too. Once the work has ended, the next request
 *   starts a new one, which finds a live token and sends nothing.
 * - Logs kinds and check names only: never a wallet, a mint, a signature or
 *   an error's text.
 */
export function createCloseFollowUp(
  keepAlive: (work: Promise<unknown>) => void,
  dependencies: () => Promise<LauncherDependencies> = () =>
    createLauncherDependencies(),
  running: RunningFollowUps = runningFollowUps
): CloseSaleDependencies["launch"] {
  const keep = (work: Promise<unknown>) => {
    try {
      keepAlive(work);
    } catch {
      console.error("[close-sale] follow-up can't be kept alive");
    }
  };
  return (token) => {
    const joined = running.get(token.mint);
    if (joined) {
      keep(joined.work);
      return joined.launch;
    }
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
      })
      // The work never rejects: the token is free again however it ended.
      .finally(() => {
        if (running.get(token.mint)?.work === work) running.delete(token.mint);
      });
    const launch = followUp
      .then(({ launch }) => launch)
      .then((launch): LaunchOutcome =>
        isLive(launch) ? "launched" : "failed"
      );
    running.set(token.mint, { launch, work });
    keep(work);
    return launch;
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
