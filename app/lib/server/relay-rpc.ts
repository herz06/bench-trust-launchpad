import "server-only";
import { createSolanaRpc, type Signature } from "@solana/kit";
import type { RelayRpc, RelayStatusRpc } from "./pull-key-relay";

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
 * - a single look at a signature's status, or at whether a blockhash is
 *   still valid (what follows a pull-key change after the answer,
 *   pull-key-relay.ts: followSentChange), 10 seconds as a poll, or less
 *   where its caller has less time left.
 * A request whose time is up is aborted, and given up whether or not it
 * heeds the abort. Its error names no URL.
 */

/** How long the node gets to answer a simulation. */
export const RELAY_SIMULATE_TIMEOUT_MS = 15_000;
/** How long the node gets to take a transaction. */
export const RELAY_SEND_TIMEOUT_MS = 15_000;
/** How long the node gets to answer one poll for a transaction's status. */
export const RELAY_STATUS_TIMEOUT_MS = 10_000;
/** How long a transaction gets to be confirmed, all polls together. */
export const RELAY_CONFIRM_TIMEOUT_MS = 45_000;
/** The pause between two polls. */
export const RELAY_POLL_INTERVAL_MS = 500;

/** A request the node didn't answer in its time. Its text names no URL. */
export class RelayTimeoutError extends Error {
  constructor() {
    super("The node didn't answer in time");
    this.name = "RelayTimeoutError";
  }
}

/**
 * `request`'s answer, or `RelayTimeoutError` once `timeoutMs` are over: the
 * request is aborted then (`AbortSignal.timeout`), and given up whether or
 * not it heeds that.
 */
function inTime<T>(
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

export function createRelayRpc(
  rpcUrl: string,
  options: {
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
  } = {}
): RelayRpc & RelayStatusRpc {
  const rpc = createSolanaRpc(rpcUrl);
  const confirmTimeoutMs = options.confirmTimeoutMs ?? RELAY_CONFIRM_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? RELAY_POLL_INTERVAL_MS;
  const simulateTimeoutMs =
    options.simulateTimeoutMs ?? RELAY_SIMULATE_TIMEOUT_MS;
  const sendTimeoutMs = options.sendTimeoutMs ?? RELAY_SEND_TIMEOUT_MS;
  const statusTimeoutMs = options.statusTimeoutMs ?? RELAY_STATUS_TIMEOUT_MS;
  /** A look's time: a poll's, or the caller's where that is shorter (a millisecond at least). */
  const lookTimeoutMs = (callerMs: number | undefined) =>
    callerMs !== undefined && callerMs < statusTimeoutMs
      ? Math.max(1, callerMs)
      : statusTimeoutMs;
  return {
    async simulate(transaction) {
      const { value } = await inTime(simulateTimeoutMs, (abortSignal) =>
        rpc
          .simulateTransaction(transaction, {
            encoding: "base64",
            sigVerify: true,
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
            // Simulated just before, with signature checks.
            skipPreflight: true,
            maxRetries: 5n,
          })
          .send({ abortSignal })
      );
    },
    async confirm(signature: Signature) {
      const deadline = Date.now() + confirmTimeoutMs;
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
      { searchHistory = false, timeoutMs } = {}
    ) {
      const {
        value: [status],
      } = await inTime(lookTimeoutMs(timeoutMs), (abortSignal) =>
        rpc
          .getSignatureStatuses([signature], {
            searchTransactionHistory: searchHistory,
          })
          .send({ abortSignal })
      );
      if (!status) return null;
      return {
        confirmed:
          status.confirmationStatus === "confirmed" ||
          status.confirmationStatus === "finalized",
        err: status.err,
      };
    },
    async blockhashValid(blockhash, { timeoutMs } = {}) {
      const { value } = await inTime(lookTimeoutMs(timeoutMs), (abortSignal) =>
        rpc
          .isBlockhashValid(blockhash, { commitment: "confirmed" })
          .send({ abortSignal })
      );
      return value;
    },
  };
}
