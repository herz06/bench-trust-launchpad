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
 *    (on version 1 an unset limit is zero, not a default), with the
 *    headroom Bench's other transactions take: the same swap costs more or
 *    less compute as the pool moves, and a trade that lands behind someone
 *    else's must not run out. A trade the program would refuse fails here:
 *    nothing is signed and nothing is sent.
 *    Nor is anything where the simulation couldn't be run at all, which is
 *    said apart: it says nothing about the trade.
 * 3. The member's wallet signs it (Turnkey, in this browser's session).
 *    What comes back must be the transaction that was simulated, signed:
 *    nothing else is sent.
 * 4. It is sent, and followed by its signature until it is confirmed, has
 *    failed, or can't land any more because its blockhash has expired.
 *    - **Only a confirmed answer says what became of it,** a failure as
 *      much as a fill: a block that is still being voted on can be dropped,
 *      and the same transaction can land again in one that stays.
 *    - **That it can't land any more is only taken from a node that is
 *      itself past the trade's last block,** twice in a row: the answers
 *      can come from two nodes, one of which is behind.
 *    - No request waits for longer than 15 seconds.
 *
 * **"Nothing was traded" is only said where that is known.** A trade's
 * signature is the wallet's own, on the transaction: it is known before
 * anything is sent. So a send that got no answer is not taken for a trade
 * that wasn't sent: it is tried again, and then followed like one that
 * went out, until the chain says what became of it. Only the node's own
 * answer that it won't take the transaction, on the first try, ends a
 * trade as not sent.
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
  type estimateAndSetResourceLimitsFactory,
  estimateResourceLimitsFactory,
  fillTransactionMessageProvisoryResourceLimits,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isSolanaError,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import { computeUnitBudget, loadedDataBudget } from "../pull-keys/transactions";

/** Where a trade stands, for the page to say. */
export type TradeStage = "simulating" | "signing" | "sending" | "confirming";

/**
 * How a trade ended without being confirmed:
 * - `unchecked`: the trade couldn't be built or simulated (the node didn't
 *   answer, say), so nothing was signed or sent;
 * - `refused`: the simulation ran and the trade failed in it, so nothing
 *   was signed or sent;
 * - `not_signed`: the wallet didn't sign (the signing session has ended,
 *   say), or what it returned isn't the transaction it was given;
 * - `not_sent`: the node answered that it won't take the transaction;
 * - `failed`: it landed and the program refused it: only the fee was paid;
 * - `expired`: it wasn't seen before its blockhash expired, and can't land
 *   any more;
 * - `unknown`: it was sent and could no longer be followed: it may still
 *   land.
 */
export type TradeFailure =
  | "unchecked"
  | "refused"
  | "not_signed"
  | "not_sent"
  | "failed"
  | "expired"
  | "unknown";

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

/**
 * Sets a message's two resource limits from a simulation of it, with
 * headroom; rejects if the simulation fails or can't be run.
 */
type WithLimits = ReturnType<typeof estimateAndSetResourceLimitsFactory>;

/** How long the browser's RPC gets for one request. */
export const TRADE_REQUEST_TIMEOUT_MS = 15_000;

/**
 * The node's own answer that it doesn't take a transaction: it was not
 * sent. Anything else `TradeNetwork.send` rejects with is no answer at all,
 * after which the node may have taken the transaction all the same.
 */
export class NotTakenError extends Error {
  constructor(
    /** What the node answered, for the program's error in it. Never shown. */
    readonly reason: unknown
  ) {
    super("The node didn't take the transaction");
    this.name = "NotTakenError";
  }
}

/**
 * The answers of a node that mean it didn't pass a transaction on, by
 * their JSON-RPC codes: it failed the node's own simulation (-32002), its
 * signature doesn't verify (-32003), the node is unhealthy (-32005), or it
 * can't be read as a transaction (-32602). Every other failure of a send,
 * a connection that broke and a rate limit among them, says nothing about
 * where the transaction is.
 */
const NOT_TAKEN_CODES = new Set([-32002, -32003, -32005, -32602]);

/** What sending a trade asks of the network; tests replace it. */
export type TradeNetwork = {
  /** A recent blockhash at "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: Blockhash;
    lastValidBlockHeight: bigint;
  }>;
  withLimits: WithLimits;
  /**
   * Hands the signed transaction to the node. Rejects with a
   * `NotTakenError` where the node answered that it won't take it, and
   * with anything else where no answer came.
   */
  send(wire: Base64EncodedWireTransaction): Promise<void>;
  /**
   * What a node knows of a transaction, and the slot its answer speaks for.
   * `status` is null while that node hasn't seen the transaction.
   */
  status(signature: Signature): Promise<{
    slot: bigint;
    status: { confirmed: boolean; err: unknown } | null;
  }>;
  /** The chain's tip at "confirmed": its slot and its block height, from one answer. */
  tip(): Promise<{ slot: bigint; blockHeight: bigint }>;
};

/**
 * The network behind the browser's RPC URL (the public one of the trade
 * config). Every request gets `requestTimeoutMs` and is given up after it:
 * a node that doesn't answer mustn't leave a trade at "Preparing" or
 * "Confirming" for good.
 */
export function createTradeNetwork(
  rpcUrl: string,
  requestTimeoutMs: number = TRADE_REQUEST_TIMEOUT_MS
): TradeNetwork {
  const rpc = createSolanaRpc(rpcUrl);
  const estimate = estimateResourceLimitsFactory({ rpc });
  /** Ends a request the node doesn't answer in time. */
  const inTime = () => ({
    abortSignal: AbortSignal.timeout(requestTimeoutMs),
  });
  return {
    async latestBlockhash() {
      const { value } = await rpc
        .getLatestBlockhash({ commitment: "confirmed" })
        .send(inTime());
      return {
        blockhash: value.blockhash,
        lastValidBlockHeight: value.lastValidBlockHeight,
      };
    },
    withLimits: (async (message: Parameters<WithLimits>[0]) => {
      const measured = await estimate(message, inTime());
      // A trade is a version 1 message (sendTrade builds it): the version
      // that takes both limits.
      const trade = message as Parameters<
        typeof setTransactionMessageConfig
      >[1];
      return setTransactionMessageConfig(
        {
          computeUnitLimit: computeUnitBudget(measured.computeUnitLimit),
          ...(measured.loadedAccountsDataSizeLimit === undefined
            ? {}
            : {
                loadedAccountsDataSizeLimit: loadedDataBudget(
                  measured.loadedAccountsDataSizeLimit
                ),
              }),
        },
        trade
      );
    }) as WithLimits,
    async send(wire) {
      try {
        await rpc
          .sendTransaction(wire, {
            encoding: "base64",
            preflightCommitment: "confirmed",
          })
          .send(inTime());
      } catch (error) {
        if (isSolanaError(error) && NOT_TAKEN_CODES.has(error.context.__code))
          throw new NotTakenError(error);
        throw error;
      }
    },
    async status(signature) {
      const {
        context,
        value: [status],
      } = await rpc.getSignatureStatuses([signature]).send(inTime());
      return {
        slot: context.slot,
        status: status
          ? {
              confirmed:
                status.confirmationStatus === "confirmed" ||
                status.confirmationStatus === "finalized",
              err: status.err,
            }
          : null,
      };
    },
    async tip() {
      const info = await rpc
        .getEpochInfo({ commitment: "confirmed" })
        .send(inTime());
      return { slot: info.absoluteSlot, blockHeight: info.blockHeight };
    },
  };
}

/**
 * The number of a program's own error in whatever a failed simulation or a
 * failed transaction left behind: `{ Custom: 6002 }` in an instruction
 * error as a node writes it, the same error as @solana/kit reads it, or
 * "custom program error: 0x1772" in a log line or a message. Null if there
 * is none. It looks through an error's own fields, its cause and its
 * context, a few levels deep.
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
    if (isSolanaError(value, SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM))
      return Number(value.context.code);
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
/** How often a send that gets no answer is tried, before the trade is followed all the same. */
export const TRADE_SEND_ATTEMPTS = 3;
/**
 * How many times in a row a trade must be unseen, by a node that is past
 * the trade's last block, before it counts as expired.
 */
const EXPIRED_AFTER = 2;

/** Whether two byte strings are the same. */
function sameBytes(
  a: { length: number; [index: number]: number },
  b: { length: number; [index: number]: number }
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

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
  let simulated: ReturnType<typeof compileTransaction>;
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
    simulated = compileTransaction(message);
  } catch (error) {
    // The trade failed in the simulation: a program refused it, or the
    // chain did before any program ran. Anything else is a simulation that
    // never ran: that says nothing about the trade.
    const programError = programErrorOf(error);
    const failedInSimulation =
      programError !== null ||
      isSolanaError(
        error,
        SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS
      );
    throw new TradeSendError(
      failedInSimulation ? "refused" : "unchecked",
      programError
    );
  }

  deps.onStage?.("signing");
  let signed: Base64EncodedWireTransaction;
  let signature: Signature;
  try {
    const bytes = await deps.sign(
      input.wallet,
      new Uint8Array(
        getBase64Encoder().encode(getBase64EncodedWireTransaction(simulated))
      )
    );
    const transaction = getTransactionDecoder().decode(bytes);
    // What is sent is what was simulated, and nothing else.
    if (!sameBytes(transaction.messageBytes, simulated.messageBytes))
      throw new Error("The wallet returned another transaction");
    // The fee payer's signature: the wallet's. Throws if it is missing.
    signature = getSignatureFromTransaction(transaction);
    signed = getBase64Decoder().decode(bytes) as Base64EncodedWireTransaction;
  } catch {
    throw new TradeSendError("not_signed");
  }

  deps.onStage?.("sending");
  for (let attempt = 1; ; attempt++) {
    try {
      await network.send(signed);
      break;
    } catch (error) {
      if (error instanceof NotTakenError) {
        // The first answer of all: nothing has left the node. (It simulates
        // once more before it takes a transaction.)
        if (attempt === 1)
          throw new TradeSendError("not_sent", programErrorOf(error.reason));
        // After a send that went unanswered the node may hold the
        // transaction already, and refuse it for that. What became of it
        // is on the chain.
        break;
      }
      if (attempt >= TRADE_SEND_ATTEMPTS) break;
      await sleep(TRADE_POLL_MS);
    }
  }

  deps.onStage?.("confirming");
  const startedAt = now();
  /** The slot at which the chain was first seen past the trade's last block. */
  let pastTheEndAt: bigint | null = null;
  let unseenPastTheEnd = 0;
  for (;;) {
    let seen: Awaited<ReturnType<TradeNetwork["status"]>> | null = null;
    let tip: Awaited<ReturnType<TradeNetwork["tip"]>> | null = null;
    try {
      [seen, tip] = await Promise.all([
        network.status(signature),
        network.tip(),
      ]);
    } catch {
      // A request that failed says nothing about the trade: ask again.
    }
    // Only a confirmed answer counts, for a failure too: one from a block
    // that is still being voted on can be taken back.
    if (seen?.status?.confirmed) {
      if (seen.status.err)
        throw new TradeSendError(
          "failed",
          programErrorOf(seen.status.err),
          signature
        );
      return signature;
    }
    if (
      pastTheEndAt === null &&
      tip !== null &&
      tip.blockHeight > lastValidBlockHeight
    )
      pastTheEndAt = tip.slot;
    // Not seen by a node that is itself past the last block it could land
    // in: a node that is behind can't say that.
    unseenPastTheEnd =
      seen !== null &&
      seen.status === null &&
      pastTheEndAt !== null &&
      seen.slot >= pastTheEndAt
        ? unseenPastTheEnd + 1
        : 0;
    if (unseenPastTheEnd >= EXPIRED_AFTER)
      throw new TradeSendError("expired", null, signature);
    if (now() - startedAt >= TRADE_FOLLOW_MS)
      throw new TradeSendError("unknown", null, signature);
    await sleep(TRADE_POLL_MS);
  }
}
