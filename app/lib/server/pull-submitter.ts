import "server-only";
import type {
  Base64EncodedWireTransaction,
  Blockhash,
  Signature,
} from "@solana/kit";
import type { LeaderFilter } from "./leader-filter";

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
 * - Whether it landed is read from the chain (the signature's status on the
 *   server's RPC), never from what the sender was told.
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
};

export type PullOutcome =
  /** On-chain and successful. */
  | { status: "landed" }
  /**
   * On-chain but failed: bench_payer paid the fee and nothing else happened.
   * The plain path only: Jito includes no transaction that fails.
   */
  | { status: "landed-with-error" }
  /** Offered, and its blockhash ran out before any block took it: nothing happened. */
  | { status: "expired" }
  /**
   * Never offered to anyone, so nothing happened:
   * - "no-trusted-leader": a listed validator led every slot until the
   *   blockhash ran out;
   * - "refused": Jito wouldn't take the bundle;
   * - "unreachable": Jito or the RPC didn't answer.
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
  submit(submission: PullSubmission): Promise<PullOutcome>;
};

/** What both paths ask the server's RPC; tests replace it. */
export type PullRpc = {
  /** null while the cluster doesn't know the signature. `confirmed`: at "confirmed" or later. */
  signatureStatus(
    signature: Signature
  ): Promise<{ confirmed: boolean; err: unknown } | null>;
  /** Whether a transaction with this blockhash can still land, at "confirmed". */
  blockhashValid(blockhash: Blockhash): Promise<boolean>;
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
  /** How often the blockhash is checked. Default 2,000 ms. */
  expiryCheckIntervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * After the blockhash ran out, the chain is read once more this much later:
 * a block may have taken the pull just before.
 */
export const EXPIRY_GRACE_MS = 2_500;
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

/** What one offer came to. */
type Offer =
  /** Handed over. */
  | "offered"
  /** Not now (a listed validator leads, or Jito is busy): try again after `retryMs`. */
  | { wait: "leader" | "busy"; retryMs: number }
  | "refused";

/**
 * Offers the pull with `offer` until the chain has it or its blockhash has
 * run out. `offer` may throw (an RPC that doesn't answer): that counts as an
 * RPC failure.
 */
async function follow(
  submission: PullSubmission,
  rpc: PullRpc,
  offer: () => Promise<Offer>,
  resendIntervalMs: number,
  options: SubmitOptions
): Promise<PullOutcome> {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const pollIntervalMs = options.pollIntervalMs ?? 500;
  const expiryCheckIntervalMs = options.expiryCheckIntervalMs ?? 2_000;
  const started = now();

  let offered = false;
  /** Why it hasn't been offered yet, if it hasn't. */
  let held: "no-trusted-leader" | "refused" | "unreachable" = "unreachable";
  let refusals = 0;
  let rpcFailures = 0;
  let nextOffer = started;
  let nextExpiryCheck = started + expiryCheckIntervalMs;

  /** One RPC call; undefined if it failed. Too many in a row end the submission. */
  async function ask<T>(call: () => Promise<T>): Promise<T | undefined> {
    try {
      const answer = await call();
      rpcFailures = 0;
      return answer;
    } catch {
      rpcFailures += 1;
      if (!offered) held = "unreachable";
      return undefined;
    }
  }
  const gaveUp = (): PullOutcome =>
    offered ? { status: "unknown" } : { status: "not-sent", reason: held };
  const landed = (status: { err: unknown }): PullOutcome =>
    status.err ? { status: "landed-with-error" } : { status: "landed" };

  for (;;) {
    // 1. Has the chain got it?
    const status = await ask(() => rpc.signatureStatus(submission.signature));
    if (status?.confirmed) return landed(status);

    // 2. Can it still land?
    if (now() >= nextExpiryCheck) {
      nextExpiryCheck = now() + expiryCheckIntervalMs;
      const valid = await ask(() => rpc.blockhashValid(submission.blockhash));
      if (valid === false) {
        if (!offered) return { status: "not-sent", reason: held };
        // No block can take it anymore. Whether one did is read once the
        // last blocks have had time to reach the RPC.
        await sleep(EXPIRY_GRACE_MS);
        const waitUntil = now() + CONFIRMATION_WAIT_MS;
        for (;;) {
          const last = await ask(() =>
            rpc.signatureStatus(submission.signature)
          );
          if (last === null) return { status: "expired" };
          if (last?.confirmed) return landed(last);
          // Seen but not confirmed, or the RPC didn't answer: a little longer.
          if (now() >= waitUntil || rpcFailures >= RPC_FAILURE_LIMIT)
            return { status: "unknown" };
          await sleep(pollIntervalMs);
        }
      }
    }
    if (rpcFailures >= RPC_FAILURE_LIMIT) return gaveUp();
    if (now() - started >= SUBMIT_LIMIT_MS) return gaveUp();

    // 3. Offer it, again if it's time.
    if (now() >= nextOffer) {
      let result: Offer | undefined;
      try {
        result = await offer();
      } catch {
        rpcFailures += 1;
        if (!offered) held = "unreachable";
      }
      if (result === "offered") {
        offered = true;
        nextOffer = now() + resendIntervalMs;
      } else if (result === "refused") {
        refusals += 1;
        held = "refused";
        // Once accepted, a later refusal says nothing (it may have landed).
        if (!offered && refusals >= REFUSAL_LIMIT)
          return { status: "not-sent", reason: "refused" };
        nextOffer = now() + resendIntervalMs;
      } else if (result) {
        if (!offered)
          held = result.wait === "leader" ? "no-trusted-leader" : "unreachable";
        nextOffer = now() + result.retryMs;
      } else {
        nextOffer = now() + pollIntervalMs;
      }
    }

    await sleep(pollIntervalMs);
  }
}

/** The plain path: the server's RPC, for clusters without Jito. */
export function createRpcPullSubmitter(
  deps: { rpc: PullRpc },
  options: SubmitOptions = {}
): PullSubmitter {
  return {
    submit: (submission) =>
      follow(
        submission,
        deps.rpc,
        async () => {
          await deps.rpc.send(submission.wire);
          return "offered";
        },
        options.resendIntervalMs ?? 2_000,
        options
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
    submit: (submission) =>
      follow(
        submission,
        deps.rpc,
        async () => {
          // Throws if the leader schedule can't be read: then nothing is sent.
          if (!(await deps.leaders.clear()))
            return { wait: "leader", retryMs: pollIntervalMs };
          const answer = await deps.blockEngine.sendBundle(submission.wire);
          if (answer === "accepted") return "offered";
          if (answer === "busy")
            return { wait: "busy", retryMs: BUSY_RETRY_MS };
          return "refused";
        },
        options.resendIntervalMs ?? 3_000,
        options
      ),
  };
}

/** Jito's mainnet block engine. */
export const JITO_MAINNET_BLOCK_ENGINE_URL =
  "https://mainnet.block-engine.jito.wtf";

/**
 * Jito's block engine over its JSON-RPC API (`sendBundle`, one transaction,
 * base64). Verified against mainnet on 2026-11-10 with a stand-in
 * (spike/scripts/16-jito-private-path.ts). Without an API key Jito allows one
 * request a second per region: its 429 is "busy".
 */
export function createBlockEngine(
  url: string = JITO_MAINNET_BLOCK_ENGINE_URL,
  fetchImpl: typeof fetch = fetch
): BlockEngine {
  const endpoint = `${url.replace(/\/+$/, "")}/api/v1/bundles`;
  return {
    async sendBundle(transaction) {
      let response: Response;
      try {
        response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "sendBundle",
            params: [[transaction], { encoding: "base64" }],
          }),
          cache: "no-store",
        });
      } catch {
        return "busy";
      }
      if (response.status === 429 || response.status >= 500) return "busy";
      const body = (await response.json().catch(() => null)) as {
        result?: unknown;
      } | null;
      // The result is the bundle's id; Bench follows the signature instead.
      return response.ok && typeof body?.result === "string"
        ? "accepted"
        : "refused";
    },
  };
}
