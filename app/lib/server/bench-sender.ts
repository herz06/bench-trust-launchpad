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
  RelayBehindError,
} from "./relay-rpc";
import { LAMPORTS_PER_SIGNATURE } from "./token-chain";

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
 *   `resendIntervalMs` until it's confirmed. A simulation answered
 *   BlockhashNotFound comes from a node behind the one that gave the
 *   blockhash: it is asked again, as signed (`simulateAsSigned`), and only
 *   then signed anew under a fresh blockhash. Until 2026-12-02 that answer
 *   ended the send, the likely cause of mainnet's first launch waiting a
 *   minute for the settle job's next run. When its blockhash expires
 *   unconfirmed, `landed()` asks the chain whether its effect is there
 *   anyway; if not, the same instructions (same mint, same URI) are signed
 *   again with a fresh blockhash. After `timeoutMs` it gives up: the
 *   catch-up run retries later, and the chain allows one token per wallet,
 *   so a late landing can't make a second one.
 * - The verdict that a blockhash ran out is held to one slot (the
 *   verification round's N-17, as the relays since the second review's
 *   H-17): the chain's height comes with the slot it was read at, and the
 *   signature's last status and `landed()` are asked of a node at least
 *   that far on. A read that fails, or comes from a node behind, means
 *   "look again", never "sign again". A height that passes the blockhash's
 *   within seconds isn't believed (MIN_BLOCKHASH_LIFETIME_MS), and one
 *   transaction is signed under at most MAX_BLOCKHASHES_PER_SEND
 *   blockhashes: a lying RPC can't make bench_payer sign without end
 *   (N-15).
 * - What bench_payer may spend is counted here, before each signature
 *   (`SpendCap`): never read back from the RPC's balance (N-15).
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
  /**
   * The chain's block height at "confirmed", and the slot it was read at
   * (getEpochInfo). Where there is one, the verdict that a blockhash ran
   * out is held to that slot (see above). A stub without it decides from
   * `blockHeight` alone, held to nothing.
   */
  chainHeight?(): Promise<{ blockHeight: bigint; slot: bigint }>;
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
    unitsConsumed: bigint | null;
  }>;
  /** skipPreflight (simulated just before); the sender resends itself. */
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
  /**
   * null while the cluster doesn't know the signature. With
   * `minContextSlot`, an answer from a node behind that slot is no answer:
   * it throws (relay-rpc.ts: RelayBehindError).
   */
  signatureStatus(
    signature: Signature,
    options?: { minContextSlot?: bigint }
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
    async chainHeight() {
      const info = await inTime(blockhashMs, (abortSignal) =>
        rpc.getEpochInfo({ commitment: "confirmed" }).send({ abortSignal })
      );
      return { blockHeight: info.blockHeight, slot: info.absoluteSlot };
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
    async signatureStatus(signature, { minContextSlot } = {}) {
      const {
        context,
        value: [status],
      } = await inTime(statusMs, (abortSignal) =>
        rpc.getSignatureStatuses([signature]).send({ abortSignal })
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
   * re-signs with a fresh blockhash. `at`: the slot the expiry was read at,
   * where the RPC tells it: read from a node at least that far on, or
   * throw. A throw says nothing, and is asked again: never a reason to sign
   * again (N-17).
   */
  landed(at?: { minContextSlot: bigint }): Promise<boolean>;
};

/**
 * What bench_payer may still spend in one run of the settle job, or in one
 * close's follow-up, counted where it is spent and never read back from the
 * RPC's balance (the verification round's N-15): the fee of each signature
 * the sender makes, at its highest (every signature's base fee and the
 * round's priority fee), before it is made, whether or not the transaction
 * then lands; and the rent the launcher lends, before it sends what lends
 * it (launcher.ts). Neither is counted back: rent that returns later is
 * spent for the cap.
 */
export type SpendCap = {
  /** Takes `lamports` from what is left; false, taking nothing, where that is more than is left. */
  take(lamports: bigint): boolean;
  /** Whether `lamports` more would still fit, taking nothing. */
  fits(lamports: bigint): boolean;
  /** What has been taken. */
  spent(): bigint;
  /** The cap. */
  readonly maxLamports: bigint;
};

/** A cap of `maxLamports` (SpendCap). */
export function createSpendCap(maxLamports: bigint): SpendCap {
  let spent = 0n;
  return {
    maxLamports,
    take(lamports) {
      if (lamports < 0n || spent + lamports > maxLamports) return false;
      spent += lamports;
      return true;
    },
    fits: (lamports) => lamports >= 0n && spent + lamports <= maxLamports,
    spent: () => spent,
  };
}

/**
 * The next signature, or rent to lend, would pass the spend cap: nothing
 * more is signed. Its text names nothing.
 */
export class SpendCapError extends Error {
  constructor() {
    super("Bench's spending cap for this run is reached");
    this.name = "SpendCapError";
  }
}

export type SendDependencies = {
  rpc: SenderRpc;
  benchPayer: MessageSigner;
  /** Where set, each signature's fee is taken from it first (SpendCap); one that doesn't fit throws SpendCapError. */
  spend?: SpendCap;
};

export type SendOptions = {
  /** Default 2000 ms. */
  resendIntervalMs?: number;
  /** Give up after this long; default 120_000 ms (the catch-up run retries later). */
  timeoutMs?: number;
  /** A height past the blockhash's sooner than this after it was given isn't believed. Default MIN_BLOCKHASH_LIFETIME_MS. */
  minBlockhashLifetimeMs?: number;
  /** The most blockhashes one transaction is signed under. Default MAX_BLOCKHASHES_PER_SEND. */
  maxBlockhashes?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
};

/**
 * A blockhash is valid for 150 blocks, about a minute at 400 ms a slot: a
 * height that passes it sooner than this after the RPC gave it isn't
 * believed (N-15). The sender looks again, and signs nothing new, until it
 * is this old.
 */
export const MIN_BLOCKHASH_LIFETIME_MS = 30_000;

/**
 * The most blockhashes one transaction is signed under: about a minute
 * each, so ten minutes of resending (launcher.ts: SEND_TIMEOUT_MS) take
 * about ten. Past that the send ends as a timeout (N-15).
 */
export const MAX_BLOCKHASHES_PER_SEND = 12;

export type SendOutcome =
  | { status: "confirmed"; signature: Signature }
  | { status: "landed" }
  | {
      status: "failed";
      kind: "simulation-failed" | "landed-with-error" | "timeout" | "rpc-error";
      logs?: readonly string[];
      /** With `simulation-failed`: the node's error by name (`simulationErrorName`), for a log line. */
      error?: string;
    };

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The error a node answers for a transaction whose blockhash it doesn't know (yet, or any more). */
const BLOCKHASH_NOT_FOUND = "BlockhashNotFound";

/**
 * How often a simulation answered BlockhashNotFound is asked again, as
 * signed, and how far apart. The blockhash was just given, so it hasn't run
 * out: the node that answered is behind the one that gave it, as a node of
 * a pooled RPC can be, and knows it a moment later. Asking again signs and
 * spends nothing; three seconds in all, before a fresh blockhash.
 */
export const UNKNOWN_BLOCKHASH_RETRIES = 3;
export const UNKNOWN_BLOCKHASH_RETRY_MS = 1_000;

/** A TransactionError's or an InstructionError's variant: a few capitalised words, never digits (an address has them). */
const ERROR_NAME = /^(?:[A-Z][a-z]+){1,12}$/;

/** A whole number from 0, as a node gives an instruction's index or a program's code. */
const wholeNumber = (value: unknown): string | null =>
  (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) ||
  (typeof value === "bigint" && value >= 0n && value < 2n ** 64n)
    ? String(value)
    : null;

/**
 * A simulation's error by name, for a log line: the variant of the node's
 * TransactionError ("BlockhashNotFound"), and for an instruction that
 * failed its index and its own error ("InstructionError 2 Custom 6012").
 * Nothing else of the answer, which could name an account; "unknown" for
 * an error in no such form.
 */
export function simulationErrorName(err: unknown): string {
  if (typeof err === "string") return ERROR_NAME.test(err) ? err : "unknown";
  if (err === null || typeof err !== "object" || Array.isArray(err))
    return "unknown";
  const keys = Object.keys(err);
  if (keys.length !== 1 || !ERROR_NAME.test(keys[0])) return "unknown";
  const [name] = keys;
  const value = (err as Record<string, unknown>)[name];
  if (name !== "InstructionError" || !Array.isArray(value)) return name;
  const index = wholeNumber(value[0]);
  if (index === null || value.length !== 2) return name;
  const reason = value[1];
  if (typeof reason === "string")
    return ERROR_NAME.test(reason)
      ? `${name} ${index} ${reason}`
      : `${name} ${index}`;
  if (reason === null || typeof reason !== "object" || Array.isArray(reason))
    return `${name} ${index}`;
  const inner = Object.keys(reason);
  if (inner.length !== 1 || !ERROR_NAME.test(inner[0]))
    return `${name} ${index}`;
  const code =
    inner[0] === "Custom"
      ? wholeNumber((reason as Record<string, unknown>).Custom)
      : null;
  return code === null
    ? `${name} ${index} ${inner[0]}`
    : `${name} ${index} Custom ${code}`;
}

/**
 * Simulates `wire`, and again while the node answers BlockhashNotFound:
 * the same signed transaction, UNKNOWN_BLOCKHASH_RETRY_MS apart, at most
 * UNKNOWN_BLOCKHASH_RETRIES more times and never past `msLeft()`. Throws
 * what `simulate` throws.
 */
async function simulateAsSigned(
  rpc: SenderRpc,
  wire: Base64EncodedWireTransaction,
  sleep: (ms: number) => Promise<void>,
  msLeft: () => number
): ReturnType<SenderRpc["simulate"]> {
  let simulation = await rpc.simulate(wire);
  for (
    let again = 0;
    again < UNKNOWN_BLOCKHASH_RETRIES &&
    simulation.err === BLOCKHASH_NOT_FOUND &&
    msLeft() > 0;
    again++
  ) {
    await sleep(Math.min(UNKNOWN_BLOCKHASH_RETRY_MS, msLeft()));
    simulation = await rpc.simulate(wire);
  }
  return simulation;
}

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

/**
 * What a signing of `transaction` under the `round`-th blockhash can cost
 * bench_payer at most: every signature's base fee and the round's priority
 * fee.
 */
export function signingFeeLamports(
  transaction: Pick<BenchTransaction, "signers" | "priorityFee">,
  round: number
): bigint {
  return (
    LAMPORTS_PER_SIGNATURE * BigInt(1 + transaction.signers.length) +
    (transaction.priorityFee
      ? priorityFeeLamports(transaction.priorityFee, round)
      : 0n)
  );
}

/** Takes a signing's fee from `deps.spend`, where there is one; throws SpendCapError where it doesn't fit. */
function spendOn(
  deps: SendDependencies,
  transaction: Pick<BenchTransaction, "signers" | "priorityFee">,
  round: number
) {
  if (deps.spend && !deps.spend.take(signingFeeLamports(transaction, round)))
    throw new SpendCapError();
}

/**
 * Version 1 message, bench_payer the fee payer and the last to sign;
 * simulated, sent and resent until confirmed, re-signed with a fresh
 * blockhash (and, if it has a priority fee, a higher one) when one expires
 * and `landed()` says no, or when the simulation's node still doesn't know
 * the blockhash after `simulateAsSigned` asked again. Throws SpendCapError,
 * before signing, where the signing's fee doesn't fit `deps.spend`.
 */
export async function sendBenchTransaction(
  transaction: BenchTransaction,
  deps: SendDependencies,
  options: SendOptions = {}
): Promise<SendOutcome> {
  const resendIntervalMs = options.resendIntervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const minLifetimeMs =
    options.minBlockhashLifetimeMs ?? MIN_BLOCKHASH_LIFETIME_MS;
  const maxBlockhashes = options.maxBlockhashes ?? MAX_BLOCKHASHES_PER_SEND;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const deadline = now() + timeoutMs;

  // One round per blockhash, at most maxBlockhashes of them.
  for (let round = 0; now() < deadline; round++) {
    if (round >= maxBlockhashes) return { status: "failed", kind: "timeout" };
    let lifetime;
    try {
      lifetime = await deps.rpc.latestBlockhash();
    } catch {
      return { status: "failed", kind: "rpc-error" };
    }
    const givenAt = now();
    spendOn(deps, transaction, round);
    const { wire, signature } = await signBenchTransaction(
      transaction,
      deps.benchPayer,
      lifetime,
      round
    );

    let simulation;
    try {
      simulation = await simulateAsSigned(
        deps.rpc,
        wire,
        sleep,
        () => deadline - now()
      );
    } catch {
      return { status: "failed", kind: "rpc-error" };
    }
    // Still unknown to the node: signed anew under a fresh blockhash, a
    // round of its own like an expiry's, while rounds and time are left.
    if (
      simulation.err === BLOCKHASH_NOT_FOUND &&
      round + 1 < maxBlockhashes &&
      now() < deadline
    )
      continue;
    if (simulation.err) {
      return {
        status: "failed",
        kind: "simulation-failed",
        error: simulationErrorName(simulation.err),
        ...(simulation.logs ? { logs: simulation.logs } : {}),
      };
    }

    /**
     * Whether this signing can still land: "live", "look-again" (no verdict
     * yet: a read that failed, a node behind the slot, a height not to be
     * believed yet), "expired" (sign again), or how it ended.
     */
    const verdict = async (): Promise<
      "live" | "look-again" | "expired" | SendOutcome
    > => {
      const height = deps.rpc.chainHeight
        ? await deps.rpc.chainHeight().catch(() => null)
        : await deps.rpc
            .blockHeight()
            .then((blockHeight) => ({ blockHeight, slot: undefined }))
            .catch(() => null);
      if (height === null) return "look-again";
      if (height.blockHeight <= lifetime.lastValidBlockHeight) return "live";
      // A blockhash lasts about a minute: a height past it within seconds
      // is a node's mistake, or a lie (N-15).
      if (now() - givenAt < minLifetimeMs) return "look-again";
      const at =
        height.slot === undefined ? undefined : { minContextSlot: height.slot };
      if (at) {
        // Whether a block took it, from a node that has reached that slot.
        let last;
        try {
          last = await deps.rpc.signatureStatus(signature, at);
        } catch {
          return "look-again";
        }
        if (last?.confirmed)
          return last.err
            ? { status: "failed", kind: "landed-with-error" }
            : { status: "confirmed", signature };
        // Seen but not confirmed: a little longer.
        if (last !== null) return "look-again";
      }
      // This signature can't land anymore. Its effect may have landed
      // through an earlier signing, or another sender's.
      let effect: boolean;
      try {
        effect = await transaction.landed(at);
      } catch {
        // A read that failed says nothing: never a reason to sign again.
        return "look-again";
      }
      return effect ? { status: "landed" } : "expired";
    };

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
      const ended = await verdict();
      if (ended === "expired") break; // sign again, with a fresh blockhash
      if (typeof ended === "object") return ended;
      if (now() >= deadline) return { status: "failed", kind: "timeout" };
    }
  }
  return { status: "failed", kind: "timeout" };
}

/**
 * One simulation (sigVerify), nothing sent, asked again as signed while its
 * node doesn't know the blockhash (`simulateAsSigned`): one signing. `err`
 * is the node's own error of a failed simulation, as it answered it (`{
 * InstructionError: [index, reason] }` for an instruction that failed), for
 * a caller that has to tell one failure from another; null where it passed.
 */
export async function simulateBenchTransaction(
  transaction: Omit<BenchTransaction, "landed">,
  deps: SendDependencies,
  options: Pick<SendOptions, "sleep"> = {}
): Promise<{
  ok: boolean;
  unitsConsumed: bigint | null;
  logs: readonly string[] | null;
  err: unknown;
}> {
  const lifetime = await deps.rpc.latestBlockhash();
  // A signed transaction handed to an RPC may land: its fee counts.
  spendOn(deps, transaction, 0);
  const { wire } = await signBenchTransaction(
    transaction,
    deps.benchPayer,
    lifetime
  );
  const { err, logs, unitsConsumed } = await simulateAsSigned(
    deps.rpc,
    wire,
    options.sleep ?? defaultSleep,
    () => Infinity
  );
  return { ok: !err, unitsConsumed, logs, err: err ?? null };
}
