/**
 * Sends a trade from the member's own browser. The member's wallet pays the
 * network fee, signs alone, and the transaction goes out through the
 * browser's RPC: no server of Bench's is in a trade's path
 * (docs/docs-index.md, step 9; docs/creator-withdrawal-model.md, Who pays
 * transaction fees and rent).
 *
 * 1. The trade's instructions and a recent blockhash go into a version 1
 *    message paid by the member's wallet.
 * 2. **It is simulated before anything is signed,** on the browser's RPC,
 *    and both of its resource limits are set from what the simulation used
 *    (on version 1 an unset limit is zero, not a default). A trade the
 *    program would refuse fails here: nothing is signed and nothing is sent.
 * 3. The member's wallet signs it (Turnkey, in this browser's session).
 * 4. It is sent, and followed until it is confirmed, has failed, or can't
 *    land any more because its blockhash has expired.
 *
 * What goes wrong is said as a `TradeSendError` that names the stage and,
 * where a program refused, its error's number (errors.ts turns that into
 * words). No error's own text is shown to anyone: it can carry whatever a
 * node wrote into it.
 */
import {
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createSolanaRpc,
  createTransactionMessage,
  estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";

/** Where a trade stands, for the page to say. */
export type TradeStage = "simulating" | "signing" | "sending" | "confirming";

/**
 * How a trade ended without being confirmed:
 * - `refused`: the simulation failed, so nothing was signed or sent;
 * - `not_signed`: the wallet didn't sign (the signing session has ended, say);
 * - `not_sent`: the node didn't take the transaction;
 * - `failed`: it landed and the program refused it: only the fee was paid;
 * - `expired`: it wasn't seen before its blockhash expired, and can't land
 *   any more;
 * - `unknown`: it was sent and could no longer be followed: it may still
 *   land.
 */
export type TradeFailure =
  "refused" | "not_signed" | "not_sent" | "failed" | "expired" | "unknown";

export class TradeSendError extends Error {
  constructor(
    readonly failure: TradeFailure,
    /** The number of the program's own error, where one refused the trade. */
    readonly programError: number | null = null,
    /** The transaction, where one was sent. */
    readonly signature: Signature | null = null
  ) {
    super(`The trade ended as ${failure}`);
    this.name = "TradeSendError";
  }
}

/** Sets a message's resource limits from a simulation of it; rejects if the simulation fails. */
type WithLimits = ReturnType<typeof estimateAndSetResourceLimitsFactory>;

/** What sending a trade asks of the network; tests replace it. */
export type TradeNetwork = {
  /** A recent blockhash at "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }>;
  withLimits: WithLimits;
  /** Hands the signed transaction to the node; its signature. */
  send(wire: Base64EncodedWireTransaction): Promise<Signature>;
  /** What became of a transaction: null while the node hasn't seen it. */
  status(
    signature: Signature
  ): Promise<{ confirmed: boolean; err: unknown } | null>;
  /** The chain's block height at "confirmed". */
  blockHeight(): Promise<bigint>;
};

/** The network behind the browser's RPC URL (the public one of the trade config). */
export function createTradeNetwork(rpcUrl: string): TradeNetwork {
  const rpc = createSolanaRpc(rpcUrl);
  return {
    async latestBlockhash() {
      const { value } = await rpc
        .getLatestBlockhash({ commitment: "confirmed" })
        .send();
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    withLimits: estimateAndSetResourceLimitsFactory(
      estimateResourceLimitsFactory({ rpc })
    ),
    send: (wire) =>
      rpc
        .sendTransaction(wire, {
          encoding: "base64",
          preflightCommitment: "confirmed",
        })
        .send(),
    async status(signature) {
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
    blockHeight: () => rpc.getBlockHeight({ commitment: "confirmed" }).send(),
  };
}

/**
 * The number of a program's own error in whatever a failed simulation or a
 * failed transaction left behind: `{ Custom: 6002 }` in an instruction
 * error, or "custom program error: 0x1772" in a log line or a message.
 * Null if there is none. It looks through an error's own fields, its cause
 * and its context, a few levels deep.
 */
export function programErrorOf(error: unknown): number | null {
  const seen = new Set<unknown>();
  const look = (value: unknown, depth: number): number | null => {
    if (typeof value === "string") {
      const hex = /custom program error: 0x([0-9a-fA-F]+)/.exec(value);
      return hex ? Number.parseInt(hex[1], 16) : null;
    }
    if (typeof value !== "object" || value === null) return null;
    if (depth > 6 || seen.has(value)) return null;
    seen.add(value);
    const record = value as Record<string, unknown>;
    const custom = record.Custom;
    if (typeof custom === "number" || typeof custom === "bigint")
      return Number(custom);
    const parts: unknown[] = Array.isArray(value) ? value : [];
    if (!Array.isArray(value)) {
      for (const key of Object.keys(record)) parts.push(record[key]);
      // An error's message, cause and context aren't always enumerable.
      if (value instanceof Error) parts.push(value.message, value.cause);
      parts.push(record.context);
    }
    for (const part of parts) {
      const found = look(part, depth + 1);
      if (found !== null) return found;
    }
    return null;
  };
  return look(error, 0);
}

/** How often a sent trade is asked after. */
export const TRADE_POLL_MS = 1_000;
/** How long a sent trade is followed at the most: longer than any blockhash lives. */
export const TRADE_FOLLOW_MS = 120_000;

/**
 * Sends one trade (see above). Resolves with its signature once it is
 * confirmed; rejects with a `TradeSendError` otherwise.
 *
 * `instructions` is given the member's wallet as the signer its
 * instructions name (instructions.ts: getTradeInstructions takes it as
 * `trader`): a stand-in that signs nothing, since the wallet's signature
 * comes from `sign`.
 */
export async function sendTrade(
  deps: {
    network: TradeNetwork;
    /** Signs a wire transaction with the member's wallet (turnkey/client.ts: signWithTurnkey). */
    sign(wallet: Address, transaction: Uint8Array): Promise<Uint8Array>;
    /** Told where the trade stands, as it gets there. */
    onStage?(stage: TradeStage): void;
    /** Default: a timer. */
    sleep?(ms: number): Promise<void>;
    /** Default: the wall clock. */
    now?(): number;
  },
  input: {
    wallet: Address;
    instructions(trader: TransactionSigner): Promise<readonly Instruction[]>;
  }
): Promise<Signature> {
  const { network } = deps;
  const sleep =
    deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const trader = createNoopSigner(input.wallet);

  deps.onStage?.("simulating");
  let wire: Base64EncodedWireTransaction;
  let lastValidBlockHeight: bigint;
  try {
    const [lifetime, instructions] = await Promise.all([
      network.latestBlockhash(),
      input.instructions(trader),
    ]);
    lastValidBlockHeight = lifetime.lastValidBlockHeight;
    const message = await network.withLimits(
      pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(trader, m),
        (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
        (m) => appendTransactionMessageInstructions(instructions, m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      )
    );
    wire = getBase64EncodedWireTransaction(compileTransaction(message));
  } catch (error) {
    throw new TradeSendError("refused", programErrorOf(error));
  }

  deps.onStage?.("signing");
  let signed: Base64EncodedWireTransaction;
  try {
    signed = getBase64Decoder().decode(
      await deps.sign(
        input.wallet,
        new Uint8Array(getBase64Encoder().encode(wire))
      )
    ) as Base64EncodedWireTransaction;
  } catch {
    throw new TradeSendError("not_signed");
  }

  deps.onStage?.("sending");
  let signature: Signature;
  try {
    signature = await network.send(signed);
  } catch (error) {
    // The node simulates once more before it takes a transaction.
    throw new TradeSendError("not_sent", programErrorOf(error));
  }

  deps.onStage?.("confirming");
  const startedAt = now();
  for (;;) {
    let status: Awaited<ReturnType<TradeNetwork["status"]>> = null;
    let height: bigint | null = null;
    try {
      [status, height] = await Promise.all([
        network.status(signature),
        network.blockHeight(),
      ]);
    } catch {
      // A request that failed says nothing about the trade: ask again.
    }
    if (status?.err)
      throw new TradeSendError("failed", programErrorOf(status.err), signature);
    if (status?.confirmed) return signature;
    // Not seen, and the chain is past the last block it could land in.
    if (!status && height !== null && height > lastValidBlockHeight)
      throw new TradeSendError("expired", null, signature);
    if (now() - startedAt >= TRADE_FOLLOW_MS)
      throw new TradeSendError("unknown", null, signature);
    await sleep(TRADE_POLL_MS);
  }
}
