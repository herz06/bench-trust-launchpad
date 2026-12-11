import "server-only";
import { benchPayer } from "./bench-payer";
import type {
  CloseSaleDependencies,
  CloseSaleRpc,
  LaunchOutcome,
} from "./close-sale-relay";
import { serverEnv } from "./env";
import {
  followClose,
  isLive,
  type LauncherDependencies,
  type LaunchFailure,
} from "./launcher";
import { createLauncherDependencies } from "./launcher-runtime";
import { createRpcPullSubmitter, type PullRpc } from "./pull-submitter";
import {
  createInFlight,
  createRateLimiter,
  createRefusalCap,
} from "./rate-limit";
import {
  createRelayRpc,
  createSlotReader,
  RELAY_READ_TIMEOUT_MS,
  type RelayRpcOptions,
} from "./relay-rpc";
import { createAccountReader } from "./token-chain";
import { memberWallet } from "./wallets";

/**
 * The close-sale routes' dependencies from the server's settings: the chain
 * and the RPC on SOLANA_RPC_URL (it may carry an API key: never log it or
 * its errors), bench_payer, the members' wallets in the database, and each
 * route's rate limit. Nothing about a close is stored: it runs on a recent
 * blockhash (close-sale-relay.ts).
 */

/**
 * Prepared closes: 10 per member per 10 minutes. A member closes once (again
 * only after a lapse); the rest is room for closes whose blockhash ran out
 * before they landed, which the owner's browser prepares again.
 */
export const allowCloseSalePrepare = createRateLimiter(10, 10 * 60_000);

/**
 * Relayed closes, whose fee Bench pays, and the launches they ask for: 60 per
 * member per 10 minutes, counted by the route before anything is read (the
 * second review's H-14). The owner's browser asks about its close again every
 * 5 seconds while an answer is lost or the close is still being sent, and
 * those count too, the ones answered "close pending" included: 60 is a
 * press's 5 minutes of them, so an honest close never ends as rate-limited.
 */
export const allowCloseSaleRelay = createRateLimiter(60, 10 * 60_000);

/**
 * One relayed close per member at a time (close-sale-relay.ts). In memory,
 * so per server instance, like the rate limits: two closes relayed at once
 * would both pass the same simulation, and one would land refused at Bench's
 * fee.
 */
export const closeSaleInFlight = createInFlight();

/** How many of a member's closes may land refused within a day (`closeSaleRefusals`). */
export const CLOSE_REFUSALS_A_DAY = 3;

/**
 * Closes that landed and that the program refused: after 3 of a member's
 * within a day, Bench prepares no close for them and sends none of theirs
 * until a day after the first (decided 2026-11-30). Each costs Bench the
 * close's fee, its priority fee included, and an owner can make one happen
 * with a second account, which takes the sale's last deposit back between
 * the relay's simulation and the block (`EmptySale`): by the route's limit
 * alone that could cost Bench about 0.95 SOL a day, and with the cap it is
 * 0.00033 SOL. An honest owner's close lands refused only in that same
 * race, by chance. In memory, so per server instance, like the rate limits:
 * a restart starts every count again.
 */
export const closeSaleRefusals = createRefusalCap(
  CLOSE_REFUSALS_A_DAY,
  24 * 60 * 60_000
);

/**
 * The close's RPC for an RPC URL (may carry an API key: never put its errors
 * in a log or an answer): a recent blockhash, the simulation, whether a
 * blockhash is still valid, and what the sender asks (a send, a signature's
 * status). Every request is the relays' own, within its time limit
 * (relay-rpc.ts): a node that hangs can't hold an owner's close for minutes.
 * The simulation checks no signature: Bench's isn't there yet, by design
 * (close-sale-relay.ts), and the relay checks the member's and its own
 * itself. A send is skipPreflight and without the node's own retries: the
 * sender sends again itself. `options` shortens the limits, for tests.
 */
export function createCloseSaleRpc(
  rpcUrl: string,
  options?: RelayRpcOptions
): CloseSaleRpc & PullRpc {
  // The sender sends the close again itself, as the pull's plain path does:
  // the node doesn't (pull-submitter.ts, PullRpc.send).
  const relay = createRelayRpc(rpcUrl, { sendMaxRetries: 0n, ...options });
  return {
    latestBlockhash: relay.latestBlockhash,
    simulate: (transaction, options) => relay.simulate(transaction, options),
    chainHeight: () => relay.chainHeight(),
    signatureStatus: (signature, options) =>
      relay.signatureStatus(signature, options),
    // Before the sender calls a close run out (pull-submitter.ts; N-20).
    blockhashValid: (blockhash, options) =>
      relay.blockhashValid(blockhash, options),
    send: relay.send,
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
        // An order out of the book, or a level store that can't be trusted,
        // holds the sale's fill: a person looks at once (the go-live
        // monitoring pages on lines marked "[alert]").
        if (launch.status === "failed") console.error(launchLine(launch));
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

/** The follow-up's line for a launch that failed: kinds and counts, and a refused simulation's error by name, never a wallet, a mint or a signature. */
export function launchLine(launch: LaunchFailure): string {
  if (launch.kind === "read-back-failed")
    return `[close-sale] launch read-back failed: ${(launch.checks ?? []).join(", ")}`;
  if (launch.kind === "levels-unreadable")
    return "[close-sale] [alert] the stored trust levels can't be trusted: the launch waits";
  if (launch.kind === "over-cap")
    return "[close-sale] launch passed to the settle job: it needs more than a follow-up may spend";
  if (launch.kind === "cap-reached")
    return "[close-sale] the follow-up's spending cap is reached: the settle job goes on";
  if (launch.kind === "switched-off")
    return "[close-sale] Meteora's switch holds the launch: the settle job launches it once Meteora switches it on again";
  if (!launch.revealHeld)
    return `[close-sale] launch failed: ${launch.kind}${launch.error ? ` (${launch.error})` : ""}`;
  // Orders out of the book (the verification round's N-13 and N-14).
  switch (launch.kind) {
    case "levels-missing":
      return `[close-sale] [alert] sealed orders whose level Bench doesn't hold: ${launch.held?.missing ?? 0}; the launch waits for them`;
    case "levels-spoiled":
      return `[close-sale] [alert] stored levels that don't open to their order: ${launch.held?.spoiled ?? 0}; the launch waits for them`;
    case "listing-mismatch":
      return "[close-sale] [alert] the tickets listed and the orders in the book don't add up to the sale's depositors: the launch waits";
    default:
      return `[close-sale] [alert] a reveal didn't land (${launch.kind}): the launch waits for it`;
  }
}

/**
 * The dependencies of `prepareCloseSale` and `relayCloseSale`, with the
 * route's rate limit, and for both routes the one-close-at-a-time guard and
 * the cap on closes that landed refused. The relay hands a signed close to
 * the sender: the same bytes every 2 seconds until it has landed or its
 * blockhash has run out (pull-submitter.ts: createRpcPullSubmitter, the
 * plain path).
 */
export async function createCloseSaleDependencies(
  allow: (memberId: string) => boolean,
  launch: CloseSaleDependencies["launch"] = launchBySettleJob
): Promise<CloseSaleDependencies> {
  const rpcUrl = serverEnv.SOLANA_RPC_URL;
  const rpc = createCloseSaleRpc(rpcUrl);
  return {
    accounts: createAccountReader(rpcUrl, { timeoutMs: RELAY_READ_TIMEOUT_MS }),
    // The token after a height verdict, held to its slot (N-23).
    accountsAt: createSlotReader(rpcUrl),
    memberWallet: (memberId) => memberWallet(memberId),
    allow,
    inFlight: closeSaleInFlight,
    refusals: closeSaleRefusals,
    benchPayer: await benchPayer(),
    rpc,
    sender: createRpcPullSubmitter(
      { rpc },
      {
        // The blockhash outlived the height prepare gave (N-20): a client
        // that changed it. Followed by the blockhash instead.
        onWrongHeight: () =>
          console.error(
            "[close-sale] a close's last valid height was below the chain's while its blockhash was valid: followed by the blockhash"
          ),
      }
    ),
    launch,
  };
}
