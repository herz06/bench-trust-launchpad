import "server-only";
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type KeyPairSigner,
  type Signature,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";
import type { MessageSigner } from "./bench-payer";
import {
  inTime,
  RELAY_BLOCKHASH_TIMEOUT_MS,
  RELAY_SEND_TIMEOUT_MS,
  RELAY_SIMULATE_TIMEOUT_MS,
  RELAY_STATUS_TIMEOUT_MS,
} from "./relay-rpc";

/**
 * Sends Bench-only transactions: transactions Bench builds and pays for
 * itself, with no member signing (create_token, close_ticket, the launch and
 * the payouts). Members' own transactions go through the relay
 * (pull-key-relay.ts) instead.
 *
 * - A version 1 message with bench_payer as the fee payer. Both resource
 *   limits sit in the message config (on v1 an unset limit means zero, and
 *   ComputeBudget instructions do nothing).
 * - The other signers (the new mint) sign first; bench_payer signs last,
 *   once the message is final.
 * - Simulated with signature checks, then sent and resent every
 *   `resendIntervalMs` until it's confirmed. When its blockhash expires
 *   unconfirmed, `landed()` asks the chain whether its effect is there
 *   anyway; if not, the same instructions (same mint, same URI) are signed
 *   again with a fresh blockhash. After `timeoutMs` it gives up: the
 *   catch-up run retries later, and the chain allows one token per wallet,
 *   so a late landing can't make a second one.
 * - A priority fee only for a transaction that asks for one (the launch and
 *   the payouts): it rises with each new blockhash, up to its cap, and sits
 *   in the same message config.
 * - Nothing here logs. RPC errors stay out of outcomes too: the server's RPC
 *   URL may carry an API key, which an error message could name.
 */

/** The RPC calls the sender makes; tests replace them. */
export type SenderRpc = {
  /** At "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: bigint;
  }>;
  /** At "confirmed". */
  blockHeight(): Promise<bigint>;
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
    unitsConsumed: bigint | null;
  }>;
  /** skipPreflight (simulated just before); the sender resends itself. */
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
  /** null while the cluster doesn't know the signature. */
  signatureStatus(
    signature: Signature
  ): Promise<{ confirmed: boolean; err: unknown } | null>;
};

/** Each call's own time limit; tests shorten them. */
export type SenderRpcOptions = {
  /** Default: RELAY_BLOCKHASH_TIMEOUT_MS (the blockhash and the block height). */
  blockhashTimeoutMs?: number;
  /** Default: RELAY_SIMULATE_TIMEOUT_MS. */
  simulateTimeoutMs?: number;
  /** Default: RELAY_SEND_TIMEOUT_MS. */
  sendTimeoutMs?: number;
  /** Default: RELAY_STATUS_TIMEOUT_MS. */
  statusTimeoutMs?: number;
};

/**
 * SenderRpc for SOLANA_RPC_URL (may carry an API key: never put its errors
 * in a log or an outcome). Every call is given up at its own time limit
 * (relay-rpc.ts: inTime), whether or not the request heeds the abort: a
 * node that hangs can't hold a launch or a payout, nor the close's
 * follow-up, past the sender's own `timeoutMs` (the second review's H-33).
 */
export function createSenderRpc(
  rpcUrl: string,
  options: SenderRpcOptions = {}
): SenderRpc {
  const rpc = createSolanaRpc(rpcUrl);
  const blockhashMs = options.blockhashTimeoutMs ?? RELAY_BLOCKHASH_TIMEOUT_MS;
  const simulateMs = options.simulateTimeoutMs ?? RELAY_SIMULATE_TIMEOUT_MS;
  const sendMs = options.sendTimeoutMs ?? RELAY_SEND_TIMEOUT_MS;
  const statusMs = options.statusTimeoutMs ?? RELAY_STATUS_TIMEOUT_MS;
  return {
    async latestBlockhash() {
      const { value } = await inTime(blockhashMs, (abortSignal) =>
        rpc
          .getLatestBlockhash({ commitment: "confirmed" })
          .send({ abortSignal })
      );
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    async blockHeight() {
      return await inTime(blockhashMs, (abortSignal) =>
        rpc.getBlockHeight({ commitment: "confirmed" }).send({ abortSignal })
      );
    },
    async simulate(transaction) {
      const { value } = await inTime(simulateMs, (abortSignal) =>
        rpc
          .simulateTransaction(transaction, {
            encoding: "base64",
            sigVerify: true,
            commitment: "confirmed",
          })
          .send({ abortSignal })
      );
      return {
        err: value.err,
        logs: value.logs,
        unitsConsumed: value.unitsConsumed ?? null,
      };
    },
    async send(transaction) {
      await inTime(sendMs, (abortSignal) =>
        rpc
          .sendTransaction(transaction, {
            encoding: "base64",
            // Simulated just before, with signature checks.
            skipPreflight: true,
            // The sender resends every resendIntervalMs itself.
            maxRetries: 0n,
          })
          .send({ abortSignal })
      );
    },
    async signatureStatus(signature) {
      const {
        value: [status],
      } = await inTime(statusMs, (abortSignal) =>
        rpc.getSignatureStatuses([signature]).send({ abortSignal })
      );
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
 * A priority fee that rises until the transaction lands
 * (docs/creator-withdrawal-model.md, Launch reliability 3): `startLamports`
 * under the first blockhash, doubled under each new one, never more than
 * `maxLamports`. Both are totals in lamports for the whole transaction, as a
 * version 1 message states the fee (not a price per compute unit).
 */
export type PriorityFee = { startLamports: bigint; maxLamports: bigint };

/**
 * No fee policy may ask for more than this (0.01 SOL): a larger cap is a
 * mistake in a constant, not a fee Bench would pay to be first.
 */
export const PRIORITY_FEE_LIMIT_LAMPORTS = 10_000_000n;

/**
 * The fee under the `round`-th blockhash (0 is the first): the start doubled
 * `round` times, capped. Throws for a policy that can't rise (a start of 0),
 * whose cap is below its start or above PRIORITY_FEE_LIMIT_LAMPORTS.
 */
export function priorityFeeLamports(fee: PriorityFee, round: number): bigint {
  if (fee.startLamports <= 0n || fee.maxLamports < fee.startLamports)
    throw new Error("A priority fee starts above 0, at or below its cap");
  if (fee.maxLamports > PRIORITY_FEE_LIMIT_LAMPORTS)
    throw new Error(
      `A priority fee's cap may be at most ${PRIORITY_FEE_LIMIT_LAMPORTS} lamports`
    );
  if (!Number.isInteger(round) || round < 0)
    throw new Error("A blockhash round is a whole number from 0");
  // 64 doublings of any start pass any amount of lamports (a u64).
  const doubled =
    round >= 64 ? fee.maxLamports : fee.startLamports << BigInt(round);
  return doubled < fee.maxLamports ? doubled : fee.maxLamports;
}

export type BenchTransaction = {
  /** Built once, the same on every re-sign (same mint, same URI). */
  instructions: readonly Instruction[];
  /** Signers besides bench_payer (the new mint). */
  signers: readonly KeyPairSigner[];
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
  /** Unset: no priority fee, and nothing about one in the message. */
  priorityFee?: PriorityFee;
  /**
   * Asked when a blockhash expired unconfirmed: is the effect on-chain anyway
   * (create_token: the token state exists)? true ends as "landed"; false
   * re-signs with a fresh blockhash.
   */
  landed(): Promise<boolean>;
};

export type SendDependencies = { rpc: SenderRpc; benchPayer: MessageSigner };

export type SendOptions = {
  /** Default 2000 ms. */
  resendIntervalMs?: number;
  /** Give up after this long; default 120_000 ms (the catch-up run retries later). */
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

export type SendOutcome =
  | { status: "confirmed"; signature: Signature }
  | { status: "landed" }
  | {
      status: "failed";
      kind: "simulation-failed" | "landed-with-error" | "timeout" | "rpc-error";
      logs?: readonly string[];
    };

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The transaction for one blockhash: a version 1 message paid by
 * bench_payer, with both limits in its config, signed by the other signers
 * and then by bench_payer. `round` counts the blockhashes this transaction
 * has been signed under (0 for the first): it sets the priority fee, if the
 * transaction has one. Throws if a signer the message needs is missing, or
 * one is given that it doesn't need.
 */
export async function signBenchTransaction(
  transaction: Omit<BenchTransaction, "landed">,
  benchPayer: MessageSigner,
  lifetime: { blockhash: string; lastValidBlockHeight: bigint },
  round = 0
): Promise<{ wire: Base64EncodedWireTransaction; signature: Signature }> {
  const priorityFee = transaction.priorityFee
    ? priorityFeeLamports(transaction.priorityFee, round)
    : undefined;
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(benchPayer.address),
        m
      ),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: lifetime.blockhash as Blockhash,
          lastValidBlockHeight: lifetime.lastValidBlockHeight,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(transaction.instructions, m),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: transaction.computeUnitLimit,
          loadedAccountsDataSizeLimit: transaction.loadedAccountsDataSizeLimit,
          // A total in lamports, next to the limits: on v1 a ComputeBudget
          // instruction would set nothing.
          ...(priorityFee === undefined
            ? {}
            : { priorityFeeLamports: priorityFee }),
        },
        m
      )
  );
  const compiled = compileTransaction(message);
  const messageBytes = new Uint8Array(compiled.messageBytes);
  const signatures: Record<string, SignatureBytes | null> = {
    ...compiled.signatures,
  };
  for (const signer of transaction.signers) {
    if (
      !(signer.address in signatures) ||
      signer.address === benchPayer.address
    )
      throw new Error("A signer the transaction doesn't need");
    signatures[signer.address] = await signBytes(
      signer.keyPair.privateKey,
      messageBytes
    );
  }
  // bench_payer last, over the final message.
  signatures[benchPayer.address] = await benchPayer.sign(messageBytes);
  if (Object.values(signatures).some((signature) => !signature))
    throw new Error("A signer the transaction needs is missing");
  const signed = {
    ...compiled,
    signatures,
  } as Transaction;
  return {
    wire: getBase64EncodedWireTransaction(signed),
    signature: getSignatureFromTransaction(signed),
  };
}

/** Version 1 message, bench_payer the fee payer and the last to sign; simulated, sent and resent until confirmed, re-signed with a fresh blockhash (and, if it has a priority fee, a higher one) when one expires and `landed()` says no. */
export async function sendBenchTransaction(
  transaction: BenchTransaction,
  deps: SendDependencies,
  options: SendOptions = {}
): Promise<SendOutcome> {
  const resendIntervalMs = options.resendIntervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;

  // One round per blockhash.
  for (let round = 0; now() < deadline; round++) {
    let lifetime;
    try {
      lifetime = await deps.rpc.latestBlockhash();
    } catch {
      return { status: "failed", kind: "rpc-error" };
    }
    const { wire, signature } = await signBenchTransaction(
      transaction,
      deps.benchPayer,
      lifetime,
      round
    );

    let simulation;
    try {
      simulation = await deps.rpc.simulate(wire);
    } catch {
      return { status: "failed", kind: "rpc-error" };
    }
    if (simulation.err) {
      return {
        status: "failed",
        kind: "simulation-failed",
        ...(simulation.logs ? { logs: simulation.logs } : {}),
      };
    }

    for (;;) {
      try {
        await deps.rpc.send(wire);
      } catch {
        // Sent again at the next interval.
      }
      await sleep(Math.max(0, Math.min(resendIntervalMs, deadline - now())));

      const status = await deps.rpc
        .signatureStatus(signature)
        .catch(() => null);
      if (status?.confirmed) {
        return status.err
          ? { status: "failed", kind: "landed-with-error" }
          : { status: "confirmed", signature };
      }
      const height = await deps.rpc.blockHeight().catch(() => null);
      if (height !== null && height > lifetime.lastValidBlockHeight) {
        // This signature can't land anymore. Its effect may have landed
        // between the two reads above, or through an earlier signing.
        if (await transaction.landed().catch(() => false))
          return { status: "landed" };
        break; // sign again, with a fresh blockhash
      }
      if (now() >= deadline) return { status: "failed", kind: "timeout" };
    }
  }
  return { status: "failed", kind: "timeout" };
}

/**
 * One simulation (sigVerify), nothing sent. `err` is the node's own error
 * of a failed simulation, as it answered it (`{ InstructionError: [index,
 * reason] }` for an instruction that failed), for a caller that has to
 * tell one failure from another; null where it passed.
 */
export async function simulateBenchTransaction(
  transaction: Omit<BenchTransaction, "landed">,
  deps: SendDependencies
): Promise<{
  ok: boolean;
  unitsConsumed: bigint | null;
  logs: readonly string[] | null;
  err: unknown;
}> {
  const lifetime = await deps.rpc.latestBlockhash();
  const { wire } = await signBenchTransaction(
    transaction,
    deps.benchPayer,
    lifetime
  );
  const { err, logs, unitsConsumed } = await deps.rpc.simulate(wire);
  return { ok: !err, unitsConsumed, logs, err: err ?? null };
}
