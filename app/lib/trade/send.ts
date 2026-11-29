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
 * **A large trade goes privately through Jito first**
 * (docs/creator-withdrawal-model.md, Fees: large trades; protection.ts says
 * which), where `privately` is given. Steps 1 to 3 are the same, and so is
 * following it: only the way it goes out differs, and nothing of it is
 * shown.
 * - The signed transaction is offered at once to three of Jito's endpoints
 *   in parallel, as a bundle of one (jito/block-engine.ts), then about once
 *   a second to the next one in turn. Without a key each takes a request a
 *   second from one address, so none is asked more often, none again before
 *   it has answered, and one that said it was busy is left alone a little
 *   longer.
 * - Jito drops a transaction that would fail instead of landing it, so a
 *   trade whose price has moved past the member's minimum would never land,
 *   and the member would wait a minute for nothing. So on every round the
 *   signed transaction is simulated again on the browser's RPC. If a
 *   program now refuses it, and the chain hasn't seen it, it is stopped
 *   (below).
 * - If it hasn't landed within PRIVATE_WINDOW_MS, the very same signed
 *   transaction also goes out the normal way, while Jito is still offered
 *   it. It is one transaction with one signature: it can land only once,
 *   whichever way gets it into a block first. A second version is never
 *   signed. Once the browser's RPC may hold it, the chain alone says what
 *   became of it, as for any trade, and it isn't simulated again.
 * - A node that won't take it then doesn't mean that it wasn't traded:
 *   Jito may have landed it already, which a node refuses as processed.
 *   Only a program's refusal in the node's own simulation, on the first
 *   try and while the chain hasn't seen it, stops it.
 * - **A stopped trade** is offered and sent no more. A copy Jito took a
 *   moment before could still land, so its status is read for
 *   PRIVATE_STOP_GRACE_ROUNDS more rounds first: one that shows up is
 *   followed to its outcome as any trade is. Only one that stays unseen
 *   ends, as not sent, with the program's error: it was signed, and
 *   nothing was traded.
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
import {
  PRIVATE_WINDOW_MS,
  type BlockEngineAnswer,
  type BlockEngineClient,
  type PrivateSend,
} from "../jito/block-engine";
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
 * - `not_sent`: the node answered that it won't take the transaction. For a
 *   private trade: a program refused the signed transaction (simulated
 *   again, or in the node's own simulation) while only Jito could land it,
 *   which then doesn't (it drops what would fail), and the chain didn't
 *   show it within the grace after that;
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

/**
 * A trade as the wallet signed it (the verification round's N-05): what a
 * Retry sends again, byte for byte, after the trade ended as `expired` or
 * `not_sent` (`resendTrade`). One signature can land only once, so sending
 * it again can never trade twice, where a new trade beside it could, if
 * the node that said it expired or wasn't taken holds it all the same.
 */
export type SignedTrade = {
  wallet: Address;
  wire: Base64EncodedWireTransaction;
  signature: Signature;
  /** The last block height its blockhash lands in, as the node said when it was built. */
  lastValidBlockHeight: bigint;
  /** It went privately through Jito first: it goes that way again. */
  privately: boolean;
};

export class TradeSendError extends Error {
  constructor(
    readonly failure: TradeFailure,
    /** The number of the program's own error, where one refused the trade. */
    readonly programError: number | null = null,
    /** The transaction, where one was sent. */
    readonly signature: Signature | null = null,
    /**
     * The signed trade, where it ended as `expired` or `not_sent`: what a
     * Retry sends again instead of a new trade (`resendTrade`).
     */
    readonly signed: SignedTrade | null = null
  ) {
    super(`The trade ended as ${failure}`);
    this.name = "TradeSendError";
  }
}

/** The signed trade a Retry sends again, where `error` left one (`TradeSendError.signed`); else null. */
export function signedTradeOf(error: unknown): SignedTrade | null {
  return error instanceof TradeSendError ? error.signed : null;
}

/**
 * `wire` with every signature zeroed: the copy a node is asked to simulate
 * (the verification round's N-05). Asked with `sigVerify: false`, the node
 * checks no signature, and runs the message, which is unchanged; but a
 * signed transaction handed over for a simulation is one anybody who reads
 * it can send, seconds before Jito would have it alone.
 */
export function withoutSignatures(
  wire: Base64EncodedWireTransaction
): Base64EncodedWireTransaction {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const zeroed = Object.fromEntries(
    Object.keys(transaction.signatures).map((signer) => [signer, null])
  ) as typeof transaction.signatures;
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: zeroed,
  });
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
  /** The chain's head at "confirmed": its slot and its block height, from one answer. */
  head(): Promise<{ slot: bigint; blockHeight: bigint }>;
  /**
   * Simulates a signed transaction as it is, on the chain at "confirmed":
   * with its own blockhash, and without checking its signature again: a
   * copy with its signatures zeroed is what the node gets
   * (`withoutSignatures`). Resolves with what it failed with (`err` is
   * null where it would go through); rejects where the simulation couldn't
   * be run. A private trade is asked after this way on every round
   * (sendTrade).
   */
  simulateSigned(wire: Base64EncodedWireTransaction): Promise<{ err: unknown }>;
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
    async head() {
      const info = await rpc
        .getEpochInfo({ commitment: "confirmed" })
        .send(inTime());
      return { slot: info.absoluteSlot, blockHeight: info.blockHeight };
    },
    async simulateSigned(wire) {
      // Its copy without signatures: the node runs the same message, and
      // never holds the trade as signed (N-05).
      const { value } = await rpc
        .simulateTransaction(withoutSignatures(wire), {
          encoding: "base64",
          commitment: "confirmed",
          // The transaction as it was signed: a blockhash the chain has
          // passed, or a transaction it has processed already, shows as
          // such instead of being simulated afresh.
          replaceRecentBlockhash: false,
          // What it would do is asked, not whether its signature verifies.
          sigVerify: false,
        })
        .send(inTime());
      return { err: value.err };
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
/** How many of Jito's endpoints a private trade is offered to at once, first. */
export const PRIVATE_FIRST_OFFERS = 3;
/**
 * How often a private trade is offered to Jito again, to one endpoint at a
 * time, and how often one endpoint is asked at the most: without a key,
 * Jito takes a request a second from one address.
 */
export const PRIVATE_OFFER_MS = 1_000;
/** How long an endpoint that answered that it was busy is left alone. */
export const PRIVATE_BUSY_WAIT_MS = 1_200;
/**
 * How many more rounds a stopped private trade is looked for on the chain
 * before it ends as not sent: a copy Jito took a moment before the stop
 * could still land.
 */
export const PRIVATE_STOP_GRACE_ROUNDS = 3;

/**
 * Offers one signed transaction to Jito's endpoints, for a private trade
 * (see above): `first` to the first few at once, then `next`, once a
 * round, to the next one in turn that may be asked again: not within
 * PRIVATE_OFFER_MS of the last request, not before it has answered that
 * one, and not within PRIVATE_BUSY_WAIT_MS of a request it answered as
 * busy. An endpoint's answer decides only that: whether the trade landed
 * is read from the chain.
 */
function jitoOffers(
  engine: BlockEngineClient,
  wire: Base64EncodedWireTransaction,
  now: () => number
) {
  const { endpoints } = engine;
  const each = endpoints.map(() => ({
    answering: false,
    askAgainAt: Number.NEGATIVE_INFINITY,
  }));
  /** The endpoint whose turn it is. */
  let turn = 0;
  let nextAt = Number.NEGATIVE_INFINITY;
  const offer = (index: number) => {
    const endpoint = each[index];
    const askedAt = now();
    endpoint.answering = true;
    endpoint.askAgainAt = askedAt + PRIVATE_OFFER_MS;
    let answer: Promise<BlockEngineAnswer>;
    try {
      answer = engine.sendTransaction(endpoints[index], wire);
    } catch {
      answer = Promise.resolve("busy");
    }
    // Not waited for: an endpoint that is slow to answer holds up neither
    // the others nor the reading of the chain.
    void answer
      .catch((): BlockEngineAnswer => "busy")
      .then((answered) => {
        endpoint.answering = false;
        if (answered === "busy")
          endpoint.askAgainAt = askedAt + PRIVATE_BUSY_WAIT_MS;
      });
  };
  return {
    first() {
      const count = Math.min(PRIVATE_FIRST_OFFERS, endpoints.length);
      for (let index = 0; index < count; index++) offer(index);
      turn = count < endpoints.length ? count : 0;
      nextAt = now() + PRIVATE_OFFER_MS;
    },
    next() {
      if (now() < nextAt) return;
      for (let step = 0; step < endpoints.length; step++) {
        const index = (turn + step) % endpoints.length;
        if (each[index].answering || now() < each[index].askAgainAt) continue;
        offer(index);
        turn = (index + 1) % endpoints.length;
        nextAt = now() + PRIVATE_OFFER_MS;
        return;
      }
    },
  };
}

/** Whether two byte strings are the same. */
function sameBytes(
  a: { length: number; [index: number]: number },
  b: { length: number; [index: number]: number }
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** What following a signed trade needs (`sendTrade`, `resendTrade`). */
export type TradeFollowDeps = {
  network: TradeNetwork;
  /** Told where the trade stands, as it gets there. */
  onStage?(stage: TradeStage): void;
  /** Default: a timer. */
  sleep?(ms: number): Promise<void>;
  /** Default: the wall clock. */
  now?(): number;
};

/**
 * Sends one trade (see above). Resolves with its signature once it is
 * confirmed; rejects with a `TradeSendError` otherwise.
 *
 * `instructions` is given the member's wallet as the signer its
 * instructions name (`getTradeInstructionsFor` in
 * app/lib/amm/trade-instructions.ts takes it as `trader`): a stand-in that
 * signs nothing, since the wallet's signature comes from `sign`.
 */
export async function sendTrade(
  deps: TradeFollowDeps & {
    /** Signs a wire transaction with the member's wallet (turnkey/client.ts: signWithTurnkey). */
    sign(wallet: Address, transaction: Uint8Array): Promise<Uint8Array>;
  },
  input: {
    wallet: Address;
    instructions(trader: TransactionSigner): Promise<readonly Instruction[]>;
    /**
     * Where the trade goes privately through Jito first (a large trade on a
     * Jito cluster: protection.ts); null or absent for the normal way.
     */
    privately?: PrivateSend | null;
  }
): Promise<Signature> {
  const { network } = deps;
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

  return followTrade(
    deps,
    {
      wallet: input.wallet,
      wire: signed,
      signature,
      lastValidBlockHeight,
      privately: Boolean(input.privately),
    },
    input.privately ?? null
  );
}

/**
 * Sends a trade that was signed before once more, byte for byte, and
 * follows it as `sendTrade` does (the verification round's N-05): a
 * Retry after the trade ended as `expired` or `not_sent`
 * (`TradeSendError.signed`). Nothing is built, simulated or signed: if its
 * blockhash has run out, it ends the same way again, and a new trade is
 * the member's own press of the button. It goes privately again where it
 * did and `privately` is given; the normal way otherwise.
 */
export async function resendTrade(
  deps: TradeFollowDeps,
  trade: SignedTrade,
  privately: PrivateSend | null = null
): Promise<Signature> {
  return followTrade(deps, trade, trade.privately ? privately : null);
}

/**
 * One trade as the pop-up runs it, again on each Retry (the verification
 * round's N-05): the first run makes it (`make`); after a run that ended as
 * `expired` or `not_sent`, the next sends that same signed trade again
 * (`resend`), never a new one beside it, which could land too where the
 * node's word was wrong; after any other ending, or none, the next run
 * makes a new one.
 */
export function sameTradeOnRetry<Deps>(
  make: (deps: Deps) => Promise<Signature>,
  resend: (deps: Deps, trade: SignedTrade) => Promise<Signature>
): (deps: Deps) => Promise<Signature> {
  let again: SignedTrade | null = null;
  return async (deps) => {
    const pending = again;
    try {
      const signature = await (pending ? resend(deps, pending) : make(deps));
      again = null;
      return signature;
    } catch (error) {
      again = signedTradeOf(error);
      throw error;
    }
  };
}

/**
 * Hands a signed trade to the network, the normal way or privately, and
 * follows it to its outcome (see above). Where it ends as `expired` or
 * `not_sent`, the error carries it, for a Retry to send again.
 */
async function followTrade(
  deps: TradeFollowDeps,
  trade: SignedTrade,
  privately: PrivateSend | null
): Promise<Signature> {
  const { network } = deps;
  const sleep =
    deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  const { wire: signed, signature, lastValidBlockHeight } = trade;
  /** An ending after which the very same trade may be sent again. */
  const again = (
    failure: "expired" | "not_sent",
    programError: number | null
  ) =>
    new TradeSendError(
      failure,
      programError,
      failure === "expired" ? signature : null,
      trade
    );

  deps.onStage?.("sending");
  /** Jito's offers, for a trade that goes privately; null for the normal way. */
  const jito = privately ? jitoOffers(privately.engine, signed, now) : null;
  if (jito) {
    jito.first();
  } else {
    for (let attempt = 1; ; attempt++) {
      try {
        await network.send(signed);
        break;
      } catch (error) {
        if (error instanceof NotTakenError) {
          // The first answer of all: nothing has left the node. (It
          // simulates once more before it takes a transaction.)
          if (attempt === 1)
            throw again("not_sent", programErrorOf(error.reason));
          // After a send that went unanswered the node may hold the
          // transaction already, and refuse it for that. What became of it
          // is on the chain.
          break;
        }
        if (attempt >= TRADE_SEND_ATTEMPTS) break;
        await sleep(TRADE_POLL_MS);
      }
    }
  }

  deps.onStage?.("confirming");
  const startedAt = now();
  /** How long a private trade is Jito's alone (measured from its first offers, just made). */
  const windowMs = privately?.windowMs ?? PRIVATE_WINDOW_MS;
  /**
   * A private trade's normal send: whether the browser's RPC may hold the
   * trade too (until then only Jito can land it), how often it was handed
   * the trade, and whether it is done with.
   */
  let rpcMayHoldIt = false;
  let rpcTries = 0;
  let rpcDone = false;
  /** Whether a private trade is still offered: to Jito, and to the browser's RPC once the window has passed. */
  let offering = jito !== null;
  /**
   * A stopped private trade's grace (see above): the program's error it
   * ends with, and how many rounds it has left to show up. Null while
   * there is none.
   */
  let grace: { programError: number; roundsLeft: number } | null = null;
  /** The slot at which the chain was first seen past the trade's last block. */
  let pastTheEndAt: bigint | null = null;
  let unseenPastTheEnd = 0;
  for (;;) {
    // While only Jito may hold a private trade that is still offered, it
    // is simulated again on each round, signed, beside what every trade is
    // followed by. A simulation that couldn't be run says nothing.
    const resimulation =
      offering && !rpcMayHoldIt
        ? network.simulateSigned(signed).catch(() => null)
        : null;
    let seen: Awaited<ReturnType<TradeNetwork["status"]>> | null = null;
    let head: Awaited<ReturnType<TradeNetwork["head"]>> | null = null;
    try {
      [seen, head] = await Promise.all([
        network.status(signature),
        network.head(),
      ]);
    } catch {
      // A request that failed says nothing about the trade: ask again.
    }
    const resimulated = await resimulation;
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
      head !== null &&
      head.blockHeight > lastValidBlockHeight
    )
      pastTheEndAt = head.slot;
    /** The node answered, and it hasn't seen the trade. */
    const unseen = seen?.status === null;
    if (grace) {
      if (seen?.status) {
        // A copy Jito took before the stop is in a block: from here it is
        // followed as any trade is, though offered and sent no more.
        grace = null;
      } else {
        // Unseen, or its status couldn't be read: a round of the grace is
        // gone. It is waited out in full either way.
        grace.roundsLeft -= 1;
        if (grace.roundsLeft <= 0) throw again("not_sent", grace.programError);
        await sleep(TRADE_POLL_MS);
        continue;
      }
    }
    // A private trade that a program would now refuse can't land through
    // Jito, which drops what would fail, and no other node holds it: it is
    // stopped. One the chain may have seen is followed on.
    const refusedNow =
      resimulated && unseen ? programErrorOf(resimulated.err) : null;
    if (refusedNow !== null) {
      offering = false;
      grace = {
        programError: refusedNow,
        roundsLeft: PRIVATE_STOP_GRACE_ROUNDS,
      };
      await sleep(TRADE_POLL_MS);
      continue;
    }
    // Not seen by a node that is itself past the last block it could land
    // in: a node that is behind can't say that.
    unseenPastTheEnd =
      seen !== null &&
      seen.status === null &&
      pastTheEndAt !== null &&
      seen.slot >= pastTheEndAt
        ? unseenPastTheEnd + 1
        : 0;
    if (unseenPastTheEnd >= EXPIRED_AFTER) throw again("expired", null);
    if (now() - startedAt >= TRADE_FOLLOW_MS)
      throw new TradeSendError("unknown", null, signature);
    if (jito && offering) {
      // Not landed within the window: the very same signed transaction goes
      // the normal way too, tried as a normal send is (on the rounds that
      // follow, where a try gets no answer).
      if (!rpcDone && now() - startedAt >= windowMs) {
        rpcTries += 1;
        try {
          await network.send(signed);
          rpcMayHoldIt = true;
          rpcDone = true;
        } catch (error) {
          if (error instanceof NotTakenError) {
            rpcDone = true;
            // A program refused it in the node's own simulation, on the
            // first try, and the chain hasn't seen it: it is stopped, as a
            // normal send ends. Anything else the node says, that it has
            // processed the transaction already among them, says nothing
            // of Jito's copy.
            const programError = programErrorOf(error.reason);
            if (rpcTries === 1 && unseen && programError !== null) {
              offering = false;
              grace = { programError, roundsLeft: PRIVATE_STOP_GRACE_ROUNDS };
            }
          } else {
            // No answer: the node may hold it all the same.
            rpcMayHoldIt = true;
            rpcDone = rpcTries >= TRADE_SEND_ATTEMPTS;
          }
        }
      }
      if (offering) jito.next();
    }
    await sleep(TRADE_POLL_MS);
  }
}
