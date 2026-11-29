import "server-only";
import {
  createSolanaRpc,
  getBase64Encoder,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Signature,
} from "@solana/kit";
import type { RelayRpc, RelayStatusRpc } from "./pull-key-relay";
import type { AccountReader, ChainAccount } from "./token-chain";

/**
 * The relays' RPC calls against the server's RPC (SOLANA_RPC_URL, which may
 * carry an API key: callers never log its errors, which could name it): a
 * member's pull-key changes, trusted-sale deposits and take-backs, fee
 * claims and closes.
 *
 * Every request has a time limit of its own, so a node that hangs can't
 * hold a member's request, or the server's, for minutes:
 * - the simulation and the send, 15 seconds each;
 * - each poll for the transaction's status, 10 seconds. A poll that gets no
 *   answer in time says nothing about the transaction: it counts as "not
 *   confirmed yet", and the polls go on;
 * - the confirmation as a whole, 45 seconds. Past that it has failed for
 *   whoever waited, which says nothing about the transaction either: it may
 *   still land;
 * - a single look at a signature's status, at whether a blockhash is still
 *   valid, or at the chain's block height (what follows a pull-key change
 *   after the answer, pull-key-relay.ts: followSentChange; a close as the
 *   sender follows it, close-sale-runtime.ts), 10 seconds as a poll, or
 *   less where its caller has less time left;
 * - a recent blockhash for a transaction Bench prepares, 10 seconds.
 * A request whose time is up is aborted, and given up whether or not it
 * heeds the abort. Its error names no URL. A caller with a deadline of its
 * own (a route's `maxDuration`) passes what is left of it, and no request
 * outlasts that either (the second review's H-33).
 *
 * A look can be held to a slot (`minContextSlot`): an answer from a node
 * that hasn't reached it says nothing, and is no answer (`RelayBehindError`).
 * A verdict that something can't land any more is then never a lagging
 * node's (the second review's H-17).
 *
 * The simulation checks no signature: every relay simulates what the member
 * signed, before Bench's payer has signed it, and signs only what passed.
 * So no RPC is handed a transaction Bench could send and then doesn't. Each
 * relay checks the member's signature, and its own, itself.
 */

/** How long the node gets to answer a simulation. */
export const RELAY_SIMULATE_TIMEOUT_MS = 15_000;
/** How long the node gets to take a transaction. */
export const RELAY_SEND_TIMEOUT_MS = 15_000;
/** How long the node gets to answer one poll for a transaction's status. */
export const RELAY_STATUS_TIMEOUT_MS = 10_000;
/** How long the node gets to answer for a recent blockhash. */
export const RELAY_BLOCKHASH_TIMEOUT_MS = 10_000;
/** How long the node gets to answer an account read of the close's and the claim's relays (token-chain.ts: createAccountReader). */
export const RELAY_READ_TIMEOUT_MS = 10_000;
/** How long a transaction gets to be confirmed, all polls together. */
export const RELAY_CONFIRM_TIMEOUT_MS = 45_000;
/** The pause between two polls. */
export const RELAY_POLL_INTERVAL_MS = 500;
/** The least a relay's confirmation is given where its request's budget is nearly spent: a few polls. */
export const RELAY_MIN_CONFIRM_MS = 5_000;

/**
 * What is left of a relay request's budget for its confirmation (the second
 * review's H-33): `budgetMs` less what the request took since `startedMs`,
 * never less than RELAY_MIN_CONFIRM_MS. The confirmation takes no more than
 * its own limit (RELAY_CONFIRM_TIMEOUT_MS) either way.
 */
export function confirmTimeLeft(
  startedMs: number,
  budgetMs: number,
  nowMs: number
): number {
  return Math.max(RELAY_MIN_CONFIRM_MS, budgetMs - (nowMs - startedMs));
}

/** A request the node didn't answer in its time. Its text names no URL. */
export class RelayTimeoutError extends Error {
  constructor() {
    super("The node didn't answer in time");
    this.name = "RelayTimeoutError";
  }
}

/** An answer from a node behind the slot the look was held to: no answer. */
export class RelayBehindError extends Error {
  constructor() {
    super("The node hasn't reached the slot the look was held to");
    this.name = "RelayBehindError";
  }
}

/**
 * `request`'s answer, or `RelayTimeoutError` once `timeoutMs` are over: the
 * request is aborted then (`AbortSignal.timeout`), and given up whether or
 * not it heeds that.
 */
export function inTime<T>(
  timeoutMs: number,
  request: (abortSignal: AbortSignal) => Promise<T>
): Promise<T> {
  const signal = AbortSignal.timeout(timeoutMs);
  return new Promise<T>((resolve, reject) => {
    const late = () => reject(new RelayTimeoutError());
    // Before the request is made: its own end of an abort comes after this.
    signal.addEventListener("abort", late, { once: true });
    const done = () => signal.removeEventListener("abort", late);
    let answer: Promise<T>;
    try {
      answer = request(signal);
    } catch (error) {
      done();
      reject(error);
      return;
    }
    answer.then(
      (value) => {
        done();
        resolve(value);
      },
      (error: unknown) => {
        done();
        reject(error);
      }
    );
  });
}

/** The limits, for tests to shorten. */
export type RelayRpcOptions = {
  /** Default: RELAY_CONFIRM_TIMEOUT_MS. */
  confirmTimeoutMs?: number;
  /** Default: RELAY_POLL_INTERVAL_MS. */
  pollIntervalMs?: number;
  /** Default: RELAY_SIMULATE_TIMEOUT_MS. */
  simulateTimeoutMs?: number;
  /** Default: RELAY_SEND_TIMEOUT_MS. */
  sendTimeoutMs?: number;
  /** Default: RELAY_STATUS_TIMEOUT_MS. */
  statusTimeoutMs?: number;
  /** Default: RELAY_BLOCKHASH_TIMEOUT_MS. */
  blockhashTimeoutMs?: number;
  /**
   * How often the node itself sends a transaction again. Default 5. The
   * close's sender sends it again every 2 seconds itself, as the pull's plain
   * path does (pull-submitter.ts), so the close asks for none (0).
   */
  sendMaxRetries?: bigint;
};

/**
 * A simulation that runs on the node's own latest blockhash in place of the
 * transaction's: only for a check of a transaction Bench just built and
 * hasn't handed out yet (the close's prepare, close-sale-relay.ts), where a
 * node of a pooled RPC that hasn't seen that blockhash yet would answer
 * BlockhashNotFound. A relay simulates what it will sign as it is.
 */
export type RelaySimulateOptions = { replaceRecentBlockhash?: boolean };

/** The chain's block height at "confirmed", and the slot it was read at (getEpochInfo). */
export type ChainHeight = { blockHeight: bigint; slot: bigint };

/** A recent blockhash, for a transaction Bench prepares. */
export type RelayBlockhashRpc = {
  /** At "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: bigint;
  }>;
};

export function createRelayRpc(
  rpcUrl: string,
  options: RelayRpcOptions = {}
): RelayRpc &
  RelayStatusRpc &
  RelayBlockhashRpc & {
    simulate(
      transaction: Base64EncodedWireTransaction,
      options?: RelaySimulateOptions
    ): ReturnType<RelayRpc["simulate"]>;
    /** The chain's block height at "confirmed", within a look's time (or the caller's, where shorter). */
    chainHeight(options?: { timeoutMs?: number }): Promise<ChainHeight>;
    /**
     * Whether a transaction with this blockhash can still land, at
     * "confirmed", and the slot the node answered at: a verdict that it
     * can't is held to that slot afterwards (pull-key-relay.ts:
     * followSentChange; the verification round's N-22).
     */
    blockhashValidAt(
      blockhash: Blockhash,
      options?: { timeoutMs?: number }
    ): Promise<{ valid: boolean; slot: bigint }>;
  } {
  const rpc = createSolanaRpc(rpcUrl);
  const confirmTimeoutMs = options.confirmTimeoutMs ?? RELAY_CONFIRM_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? RELAY_POLL_INTERVAL_MS;
  const simulateTimeoutMs =
    options.simulateTimeoutMs ?? RELAY_SIMULATE_TIMEOUT_MS;
  const sendTimeoutMs = options.sendTimeoutMs ?? RELAY_SEND_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? RELAY_STATUS_TIMEOUT_MS;
  const blockhashTimeoutMs =
    options.blockhashTimeoutMs ?? RELAY_BLOCKHASH_TIMEOUT_MS;
  const sendMaxRetries = options.sendMaxRetries ?? 5n;
  /** A look's time: a poll's, or the caller's where that is shorter (a millisecond at least). */
  const lookTimeoutMs = (callerMs: number | undefined) =>
    callerMs !== undefined && callerMs < statusTimeoutMs
      ? Math.max(1, callerMs)
      : statusTimeoutMs;
  return {
    async simulate(
      transaction: Base64EncodedWireTransaction,
      options?: RelaySimulateOptions
    ) {
      const { value } = await inTime(simulateTimeoutMs, (abortSignal) =>
        rpc
          .simulateTransaction(transaction, {
            encoding: "base64",
            // Bench's payer hasn't signed it yet, by design (see above).
            sigVerify: false,
            // Only where asked: every relay simulates what it will sign as
            // it is, on the transaction's own blockhash.
            ...(options?.replaceRecentBlockhash
              ? { replaceRecentBlockhash: true }
              : {}),
            commitment: "confirmed",
          })
          .send({ abortSignal })
      );
      return { err: value.err, logs: value.logs };
    },
    async send(transaction) {
      await inTime(sendTimeoutMs, (abortSignal) =>
        rpc
          .sendTransaction(transaction, {
            encoding: "base64",
            // Simulated just before; the relay checked every signature.
            skipPreflight: true,
            maxRetries: sendMaxRetries,
          })
          .send({ abortSignal })
      );
    },
    async confirm(signature: Signature, options?: { timeoutMs?: number }) {
      // The caller's time where it has less: no confirmation outlasts its route.
      const deadline =
        Date.now() +
        Math.max(1, Math.min(confirmTimeoutMs, options?.timeoutMs ?? Infinity));
      while (Date.now() < deadline) {
        // No poll outlasts the confirmation's own time.
        const pollMs = Math.max(
          1,
          Math.min(statusTimeoutMs, deadline - Date.now())
        );
        const statuses = await inTime(pollMs, (abortSignal) =>
          rpc.getSignatureStatuses([signature]).send({ abortSignal })
        ).catch((error: unknown) => {
          // No answer in time: not confirmed yet.
          if (error instanceof RelayTimeoutError) return null;
          throw error;
        });
        const status = statuses?.value[0];
        if (
          status?.confirmationStatus === "confirmed" ||
          status?.confirmationStatus === "finalized"
        ) {
          return { err: status.err };
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      throw new Error("The transaction wasn't confirmed in time");
    },
    async signatureStatus(
      signature,
      { searchHistory = false, timeoutMs, minContextSlot } = {}
    ) {
      const {
        context,
        value: [status],
      } = await inTime(lookTimeoutMs(timeoutMs), (abortSignal) =>
        rpc
          .getSignatureStatuses([signature], {
            searchTransactionHistory: searchHistory,
          })
          .send({ abortSignal })
      );
      // A node behind the slot asked for says nothing of what landed before it.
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
    async latestBlockhash() {
      const { value } = await inTime(blockhashTimeoutMs, (abortSignal) =>
        rpc
          .getLatestBlockhash({ commitment: "confirmed" })
          .send({ abortSignal })
      );
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    async chainHeight({ timeoutMs } = {}) {
      const info = await inTime(lookTimeoutMs(timeoutMs), (abortSignal) =>
        rpc.getEpochInfo({ commitment: "confirmed" }).send({ abortSignal })
      );
      return { blockHeight: info.blockHeight, slot: info.absoluteSlot };
    },
    async blockhashValid(blockhash, { timeoutMs, minContextSlot } = {}) {
      const { context, value } = await inTime(
        lookTimeoutMs(timeoutMs),
        (abortSignal) =>
          rpc
            .isBlockhashValid(blockhash, { commitment: "confirmed" })
            .send({ abortSignal })
      );
      // A node behind the slot asked for says nothing of where the chain is.
      if (minContextSlot !== undefined && context.slot < minContextSlot)
        throw new RelayBehindError();
      return value;
    },
    async blockhashValidAt(blockhash, { timeoutMs } = {}) {
      const { context, value } = await inTime(
        lookTimeoutMs(timeoutMs),
        (abortSignal) =>
          rpc
            .isBlockhashValid(blockhash, { commitment: "confirmed" })
            .send({ abortSignal })
      );
      return { valid: value, slot: context.slot };
    },
  };
}

/**
 * Reads of the chain held to a slot (the verification round's N-17 and
 * N-23): `at(minContextSlot)` reads at "confirmed" from a node that has
 * reached that slot. A node behind it is no answer (`RelayBehindError`),
 * also where it ignored the request's own `minContextSlot`, and so is a
 * node that refused the request for it. Each read within RELAY_READ_TIMEOUT_MS
 * (or `timeoutMs`). For what decides that something didn't happen after a
 * verdict read at that slot: a node behind it may not show it yet.
 */
export function createSlotReader(
  rpcUrl: string,
  options: { timeoutMs?: number } = {}
): (
  minContextSlot: bigint
) => Pick<AccountReader, "getAccount" | "getAccounts"> {
  const rpc = createSolanaRpc(rpcUrl);
  const timeoutMs = options.timeoutMs ?? RELAY_READ_TIMEOUT_MS;
  const base64 = getBase64Encoder();
  const chainAccount = (
    address: Address,
    value: {
      owner: Address;
      lamports: bigint;
      executable: boolean;
      data: readonly [string, string];
    }
  ): ChainAccount => ({
    address,
    owner: value.owner,
    lamports: value.lamports,
    executable: value.executable,
    data: new Uint8Array(base64.encode(value.data[0])),
  });
  return (minContextSlot) => ({
    async getAccount(address) {
      const { context, value } = await inTime(timeoutMs, (abortSignal) =>
        rpc
          .getAccountInfo(address, {
            encoding: "base64",
            commitment: "confirmed",
            minContextSlot,
          })
          .send({ abortSignal })
      );
      if (context.slot < minContextSlot) throw new RelayBehindError();
      return value ? chainAccount(address, value) : null;
    },
    async getAccounts(addresses) {
      if (addresses.length === 0) return [];
      const { context, value } = await inTime(timeoutMs, (abortSignal) =>
        rpc
          .getMultipleAccounts([...addresses], {
            encoding: "base64",
            commitment: "confirmed",
            minContextSlot,
          })
          .send({ abortSignal })
      );
      if (context.slot < minContextSlot) throw new RelayBehindError();
      if (value.length !== addresses.length)
        throw new Error("The node answered for other accounts");
      return value.map((account, index) =>
        account ? chainAccount(addresses[index], account) : null
      );
    },
  });
}
