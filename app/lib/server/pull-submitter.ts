import "server-only";
import type {
  Base64EncodedWireTransaction,
  Blockhash,
  Signature,
} from "@solana/kit";
import {
  createBlockEngineClient,
  JITO_MAINNET_ENDPOINTS,
} from "../jito/block-engine";
import type { LeaderFilter } from "./leader-filter";
import { inTime } from "./relay-rpc";

/**
 * Hands a signed pull to the cluster and follows it until it has landed or
 * can't land anymore (docs/creator-withdrawal-model.md, Pull without warning
 * 5). Two paths, one per kind of cluster:
 *
 * - **Jito** (mainnet): only ever as a bundle of this one transaction, to
 *   Jito's block engine, and only while no validator on Bench's list leads
 *   the coming slots (leader-filter.ts). Never through an RPC's
 *   `sendTransaction`, which would pass it on to whoever leads next.
 * - **Plain** (localnet and devnet, where Jito doesn't run): the server's
 *   RPC, as every other Bench transaction goes.
 *
 * Either way:
 * - The same signed bytes are offered again every few seconds: a bundle that
 *   loses one leader's auction is simply dropped, and a transaction can be
 *   lost on its way. Its blockhash limits how long that goes on (about a
 *   minute); a pull whose blockhash ran out can never land, and the owner
 *   approves a new one with the passkey.
 * - "Ran out" is decided by block height (the second review's H-17): once
 *   the chain is past the blockhash's last valid block height. A node that
 *   is behind answers a lower height, so it can only delay that verdict,
 *   never bring it forward; until it comes, the bytes are offered again.
 *   Whether a block took them before is then read from a node that has
 *   reached the slot the height was read at. The height comes from whoever
 *   gave the blockhash (the owner's browser for a pull): before any verdict
 *   the server's RPC is asked whether the blockhash itself can still land,
 *   at that slot, and while it can, nothing is called run out (the
 *   verification round's N-20).
 * - Whether it landed is read from the chain (the signature's status on the
 *   server's RPC), never from what the sender was told.
 * - An offer whose answer failed may still have reached the node or Jito
 *   (the second review's H-32): it counts as possibly sent, so the end is
 *   "expired" or "unknown", never "not sent".
 * - Every call is given up at the submission's limit: its own
 *   (`SUBMIT_LIMIT_MS`), or the caller's `deadline` where that comes first
 *   (the second review's H-33).
 * - The signed pull lives only in this call. Nothing is stored, and nothing
 *   here logs. RPC and network errors stay out of the outcome too: their
 *   text could name the server's RPC URL, which may carry an API key.
 */

export type PullSubmission = {
  /** Fully signed: the owner and bench_payer. */
  wire: Base64EncodedWireTransaction;
  signature: Signature;
  /** The transaction's recent blockhash: it can land while this is valid. */
  blockhash: Blockhash;
  /**
   * The last block height at which the blockhash is valid, as the
   * `getLatestBlockhash` that gave it answered (the owner's browser for a
   * pull, Bench's prepare for a close): no block above it takes the
   * transaction. It only says when to ask (the verification round's N-20):
   * past it, the blockhash's own validity is asked of the server's RPC
   * before the submission is called run out, so one too low doesn't end it
   * early; and it is held to the server's own height plus
   * MAX_HEIGHT_AHEAD, so one too high doesn't hold it to its limit.
   */
  lastValidBlockHeight: bigint;
};

export type PullOutcome =
  /** On-chain and successful. */
  | { status: "landed" }
  /**
   * On-chain but failed: bench_payer paid the fee and nothing else happened.
   * The plain path only: Jito includes no transaction that fails. `err` is
   * the chain's error, which says why (the close tells another close's
   * landing from its own refusal by it).
   */
  | { status: "landed-with-error"; err: unknown }
  /** Offered, and its blockhash ran out before any block took it: nothing happened. */
  | { status: "expired" }
  /**
   * Never offered to anyone, so nothing happened: no offer was made, or
   * every one was refused (an offer whose answer failed may have reached
   * someone, and ends "expired" or "unknown" instead):
   * - "no-trusted-leader": a listed validator led every slot until the
   *   blockhash ran out;
   * - "refused": Jito wouldn't take the bundle;
   * - "unreachable": the RPC didn't answer before anything was offered.
   */
  | {
      status: "not-sent";
      reason: "no-trusted-leader" | "refused" | "unreachable";
    }
  /**
   * Offered, but the RPC stopped answering before the chain could be read:
   * it may have landed. The owner's page reads the token again.
   */
  | { status: "unknown" };

export type PullSubmitter = {
  /**
   * `limits.deadline`: when, in milliseconds since the epoch, the
   * submission ends wherever it stands (the route's `maxDuration`, less
   * what came before): no call outlasts it.
   */
  submit(
    submission: PullSubmission,
    limits?: { deadline?: number }
  ): Promise<PullOutcome>;
};

/** What both paths ask the server's RPC; tests replace it. */
export type PullRpc = {
  /**
   * null while the cluster doesn't know the signature. `confirmed`: at
   * "confirmed" or later. With `minContextSlot`, an answer from a node
   * behind that slot is no answer: it throws.
   */
  signatureStatus(
    signature: Signature,
    options?: { minContextSlot?: bigint }
  ): Promise<{ confirmed: boolean; err: unknown } | null>;
  /** The chain's block height at "confirmed", and the slot it was read at. */
  chainHeight(): Promise<{ blockHeight: bigint; slot: bigint }>;
  /**
   * Whether a transaction with this blockhash can still land, at
   * "confirmed", from a node at least at `minContextSlot`: one behind it is
   * no answer, and throws (relay-rpc.ts: RelayBehindError). Asked before a
   * submission is called run out (N-20). A stub without it decides by the
   * height alone, as before.
   */
  blockhashValid?(
    blockhash: Blockhash,
    options: { minContextSlot: bigint }
  ): Promise<boolean>;
  /** The plain path only: sent as it is, without a preflight and without the node's own retries. */
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
};

/** Jito's block engine, as far as a pull needs it; tests replace it. */
export type BlockEngine = {
  /**
   * Offers a bundle of this one transaction.
   * - "accepted": Jito took it, which doesn't mean it will land.
   * - "busy": Jito's rate limit (one request a second without a key), or it
   *   couldn't be reached: worth another try.
   * - "refused": Jito won't take this bundle.
   */
  sendBundle(
    transaction: Base64EncodedWireTransaction
  ): Promise<"accepted" | "busy" | "refused">;
};

export type SubmitOptions = {
  /** How often the chain is asked whether the pull has landed. Default 500 ms. */
  pollIntervalMs?: number;
  /** How often the same bytes are offered again. Default 2,000 ms (plain), 3,000 ms (Jito). */
  resendIntervalMs?: number;
  /** How often the chain's block height is read. Default 2,000 ms. */
  expiryCheckIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Called once where the given height was wrong: the chain was past it and
   * the blockhash still valid (N-20). The close logs it; a pull logs
   * nothing, since nothing at Bench may show that one is being tried
   * (docs/creator-withdrawal-model.md, Pull without warning 3).
   */
  onWrongHeight?: () => void;
};

/**
 * A blockhash's last valid height is the height it was issued at plus 150
 * (Agave's MAX_PROCESSING_AGE), and it was issued no later than now: a
 * given height more than this far above the server's own is held to it
 * (N-20). One block of room for a browser's node a block ahead of the
 * server's.
 */
export const MAX_HEIGHT_AHEAD = 151n;

/**
 * If the cluster has seen the pull by then but not confirmed it, its
 * confirmation is waited for this much longer.
 */
export const CONFIRMATION_WAIT_MS = 15_000;
/** After Jito answers "busy", the next try waits at least this long (its limit is one request a second). */
export const BUSY_RETRY_MS = 1_200;
/** Jito refusing this often, without ever accepting, means it won't take the bundle. */
export const REFUSAL_LIMIT = 2;
/** This many RPC calls failing in a row means the RPC is gone. */
export const RPC_FAILURE_LIMIT = 5;
/**
 * The longest a submission runs, whatever the RPC says about the blockhash
 * (a blockhash lasts about a minute): a safety net, not a timeout anyone
 * should meet.
 */
export const SUBMIT_LIMIT_MS = 3 * 60_000;

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * An offer that failed before anything went out (Jito's leader schedule
 * couldn't be read): an RPC failure, but nothing may have been offered.
 */
class NothingOffered extends Error {
  constructor() {
    super("Nothing was offered");
    this.name = "NothingOffered";
  }
}

/** What one offer came to. */
type Offer =
  /** Handed over. */
  | "offered"
  /** Not now (a listed validator leads, or Jito is busy): try again after `retryMs`. */
  | { wait: "leader" | "busy"; retryMs: number }
  | "refused";

/**
 * Offers the pull with `offer` until the chain has it or its blockhash has
 * run out (by block height). `offer` may throw (an RPC that doesn't answer):
 * that counts as an RPC failure, and as an offer that may have reached
 * someone.
 */
async function follow(
  submission: PullSubmission,
  rpc: PullRpc,
  offer: () => Promise<Offer>,
  resendIntervalMs: number,
  options: SubmitOptions,
  deadline: number | undefined
): Promise<PullOutcome> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const expiryCheckIntervalMs = options.expiryCheckIntervalMs ?? 2_000;
  const started = now();
  const limit = Math.min(started + SUBMIT_LIMIT_MS, deadline ?? Infinity);
  const left = () => limit - now();

  let offered = false;
  /** An offer whose answer failed: it may have reached the node or Jito. */
  let mayHaveOffered = false;
  /** Why it hasn't been offered yet, if it hasn't. */
  let held: "no-trusted-leader" | "refused" | "unreachable" = "unreachable";
  let refusals = 0;
  let rpcFailures = 0;
  let nextOffer = started;
  let nextExpiryCheck = started + expiryCheckIntervalMs;
  /**
   * When to ask whether it can still land: the given height, held to the
   * server's first reading plus MAX_HEIGHT_AHEAD (N-20).
   */
  let askFrom = submission.lastValidBlockHeight;
  let heldToServer = false;
  /** The given height was wrong (the blockhash outlived it): from then on its own validity decides. */
  let byValidity = false;

  /** `call`, given up once the submission's time is up. */
  const bounded = <T>(call: () => Promise<T>): Promise<T> =>
    inTime(Math.max(1, left()), () => call());

  /** One RPC call; undefined if it failed. Too many in a row end the submission. */
  async function ask<T>(call: () => Promise<T>): Promise<T | undefined> {
    try {
      const answer = await bounded(call);
      rpcFailures = 0;
      return answer;
    } catch {
      rpcFailures += 1;
      if (!offered) held = "unreachable";
      return undefined;
    }
  }
  const sent = () => offered || mayHaveOffered;
  const gaveUp = (): PullOutcome =>
    sent() ? { status: "unknown" } : { status: "not-sent", reason: held };
  const landed = (status: { err: unknown }): PullOutcome =>
    status.err
      ? { status: "landed-with-error", err: status.err }
      : { status: "landed" };

  for (;;) {
    // 1. Has the chain got it?
    const status = await ask(() => rpc.signatureStatus(submission.signature));
    if (status?.confirmed) return landed(status);

    // 2. Can it still land? Only a height past the blockhash's says no, and
    //    the blockhash itself, where the server's RPC can be asked (N-20).
    if (now() >= nextExpiryCheck) {
      nextExpiryCheck = now() + expiryCheckIntervalMs;
      const height = await ask(() => rpc.chainHeight());
      if (height && !heldToServer) {
        heldToServer = true;
        const most = height.blockHeight + MAX_HEIGHT_AHEAD;
        if (askFrom > most) askFrom = most;
      }
      let verdict = height ? byValidity || height.blockHeight > askFrom : false;
      if (height && verdict && rpc.blockhashValid) {
        const blockhashValid = rpc.blockhashValid;
        // Past the given height: the blockhash's own validity, from a node
        // that has reached the slot the height was read at.
        const valid = await ask(() =>
          blockhashValid(submission.blockhash, {
            minContextSlot: height.slot,
          })
        );
        if (valid === true && !byValidity) {
          // The given height was wrong: the blockhash decides from now on.
          byValidity = true;
          options.onWrongHeight?.();
        }
        // Still valid, or no answer from a node far enough on: no verdict.
        verdict = valid === false;
      }
      if (height && verdict) {
        if (!sent()) return { status: "not-sent", reason: held };
        // No block can take it anymore. Whether one did is read from a node
        // that has reached the slot past the last one that could.
        const waitUntil = now() + CONFIRMATION_WAIT_MS;
        for (;;) {
          const last = await ask(() =>
            rpc.signatureStatus(submission.signature, {
              minContextSlot: height.slot,
            })
          );
          if (last === null) return { status: "expired" };
          if (last?.confirmed) return landed(last);
          // Seen but not confirmed, or no answer from a node far enough on:
          // a little longer.
          if (
            now() >= waitUntil ||
            rpcFailures >= RPC_FAILURE_LIMIT ||
            left() <= 0
          )
            return { status: "unknown" };
          await sleep(pollIntervalMs);
        }
      }
    }
    if (rpcFailures >= RPC_FAILURE_LIMIT) return gaveUp();
    if (left() <= 0) return gaveUp();

    // 3. Offer it, again if it's time, until a verdict comes.
    if (now() >= nextOffer) {
      let result: Offer | undefined;
      try {
        result = await bounded(offer);
      } catch (error) {
        rpcFailures += 1;
        // Its answer failed, not necessarily the offer: unless it failed
        // before anything went out.
        if (!(error instanceof NothingOffered)) mayHaveOffered = true;
        if (!offered) held = "unreachable";
      }
      if (result === "offered") {
        offered = true;
        nextOffer = now() + resendIntervalMs;
      } else if (result === "refused") {
        refusals += 1;
        held = "refused";
        // Once it may have been taken, a later refusal says nothing (it may
        // have landed).
        if (!sent() && refusals >= REFUSAL_LIMIT)
          return { status: "not-sent", reason: "refused" };
        nextOffer = now() + resendIntervalMs;
      } else if (result) {
        if (result.wait === "busy")
          // Jito busy: its rate limit, or no answer in time, which may
          // have taken the bundle (block-engine.ts can't tell them apart).
          mayHaveOffered = true;
        if (!offered)
          held = result.wait === "leader" ? "no-trusted-leader" : "unreachable";
        nextOffer = now() + result.retryMs;
      } else {
        nextOffer = now() + pollIntervalMs;
      }
    }

    await sleep(Math.max(0, Math.min(pollIntervalMs, left())));
  }
}

/** The plain path: the server's RPC, for clusters without Jito. */
export function createRpcPullSubmitter(
  deps: { rpc: PullRpc },
  options: SubmitOptions = {}
): PullSubmitter {
  return {
    submit: (submission, limits) =>
      follow(
        submission,
        deps.rpc,
        async () => {
          await deps.rpc.send(submission.wire);
          return "offered";
        },
        options.resendIntervalMs ?? 2_000,
        options,
        limits?.deadline
      ),
  };
}

/**
 * The private path: a Jito bundle of the pull alone, offered only while no
 * listed validator leads the coming slots. The RPC is asked for the chain's
 * state only, never to send.
 */
export function createJitoPullSubmitter(
  deps: { rpc: PullRpc; blockEngine: BlockEngine; leaders: LeaderFilter },
  options: SubmitOptions = {}
): PullSubmitter {
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  return {
    submit: (submission, limits) =>
      follow(
        submission,
        deps.rpc,
        async () => {
          // A leader schedule that can't be read: nothing is sent.
          let clear: boolean;
          try {
            clear = await deps.leaders.clear();
          } catch {
            throw new NothingOffered();
          }
          if (!clear) return { wait: "leader", retryMs: pollIntervalMs };
          const answer = await deps.blockEngine.sendBundle(submission.wire);
          if (answer === "accepted") return "offered";
          if (answer === "busy")
            return { wait: "busy", retryMs: BUSY_RETRY_MS };
          return "refused";
        },
        options.resendIntervalMs ?? 3_000,
        options,
        limits?.deadline
      ),
  };
}

/** Jito's mainnet block engine: the global endpoint, routed to the nearest region. */
export const JITO_MAINNET_BLOCK_ENGINE_URL = JITO_MAINNET_ENDPOINTS[0];

/**
 * Jito's block engine over its JSON-RPC API (`sendBundle`, one transaction,
 * base64), at the one endpoint `url`, through the client a member's
 * browser sends large trades with (app/lib/jito/block-engine.ts). Verified
 * against mainnet on 2026-11-10 with a stand-in
 * (spike/scripts/16-jito-private-path.ts). Without an API key Jito allows one
 * request a second per region: its 429 is "busy", and so is no answer
 * within the client's time limit.
 */
export function createBlockEngine(
  url: string = JITO_MAINNET_BLOCK_ENGINE_URL,
  fetchImpl: typeof fetch = fetch
): BlockEngine {
  const client = createBlockEngineClient({
    endpoints: [url],
    fetch: fetchImpl,
  });
  return {
    sendBundle: (transaction) => client.sendBundle(url, [transaction]),
  };
}
