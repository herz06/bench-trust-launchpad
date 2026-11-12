/**
 * Closing the member's own trusted sale in the browser
 * (docs/creator-withdrawal-model.md, Launch reliability, item 1): one button,
 * one signature. Bench's server prepares the close on a durable nonce, the
 * member signs it with their Turnkey wallet (their browser's signing session,
 * app/lib/turnkey), and Bench's relay checks it again, adds bench_payer's
 * signature and sends it until it lands; the launch follows.
 *
 *   closeTrustedSale({ wallet })  → { status: "closed", launch, signature? }
 *                                 | { status: "pending", signature, transaction }
 *   resumeCloseSale(transaction)  → the same, for a close that was pending
 *
 * "pending" means the signed close is still on its way and Bench keeps
 * sending it. It needs no new signature: `resumeCloseSale` asks again with
 * the same transaction, as often as needed.
 *
 * **Nothing is signed that isn't the member's own close.** Bench's server
 * builds the transaction, so before the wallet is asked, this browser builds
 * the close again from the member's own wallet and the parts that are
 * Bench's to choose (its payer, which pays the fee and is the nonce's
 * authority; the nonce account and its value), and takes the prepared one
 * only if it is the same byte for byte (`checkPreparedClose`). That settles
 * every instruction, account and role. Anything else is refused as
 * `wrong_transaction`, and nothing is signed.
 *
 * Bench gets 20 seconds to prepare and 120 to relay (its relay sends for up
 * to 45 seconds and then waits up to 30 for the launch): a request that
 * hangs ends. Where the relay was asked and its answer didn't come or can't
 * be read, the close may be on its way: the error carries the signed close
 * (`signedClose`), for `resumeCloseSale`.
 *
 * Fetch and signing are parameters, so tests and the end-to-end test pass
 * their own. No server-only code here.
 */
import {
  decompileTransactionMessage,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Nonce,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { memberSigner, type FetchLike } from "../trusted-sale/client";
import { buildCloseSaleTransaction, CLOSE_SALE_BUDGET } from "./transactions";

export type { FetchLike };

/** Where a close stands: Bench prepares it, the member's wallet signs it, Bench's relay sends it until it lands. */
export type CloseSaleStage = "preparing" | "signing" | "confirming";

/** How long Bench gets to prepare a close. */
export const CLOSE_PREPARE_TIMEOUT_MS = 20_000;
/** How long Bench gets to relay it: its relay sends for up to 45 seconds, then waits up to 30 for the launch. */
export const CLOSE_RELAY_TIMEOUT_MS = 120_000;

export type CloseSaleClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
  /** Told as each stage begins, for each attempt where a close is prepared again. */
  onStage?: (stage: CloseSaleStage) => void;
  /** Default: CLOSE_PREPARE_TIMEOUT_MS and CLOSE_RELAY_TIMEOUT_MS. */
  timeouts?: { prepareMs?: number; relayMs?: number };
  /** Default: BENCH_PROGRAM_ADDRESS. */
  programAddress?: Address;
};

/** Bench refused or failed a request: the server's code and message. */
export class CloseSaleRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly logs?: readonly string[],
    /**
     * The signed close, where Bench's relay was asked and its answer didn't
     * come or can't be read: the close may be on its way.
     * `resumeCloseSale(signedClose)` asks about it.
     */
    readonly signedClose?: string
  ) {
    super(message);
    this.name = "CloseSaleRequestError";
  }
}

export type CloseSaleOutcome =
  | {
      /** The trusted sale is closed. */
      status: "closed";
      /** This close's signature, when it is known to be the one that landed. */
      signature?: string;
      /**
       * The launch that follows: done, still on its way, or failed for now.
       * Bench retries a launch until it lands; the member does nothing more.
       */
      launch: "launched" | "pending" | "failed";
    }
  | {
      /** Signed and sent, not landed yet. */
      status: "pending";
      signature: string;
      /** The signed close, for `resumeCloseSale`. */
      transaction: string;
    };

/**
 * Bench's refusals that mean "this signed close can't land": another close
 * took its nonce, or the nonce moved on. A new one is prepared and signed.
 */
const PREPARE_AGAIN_CODES = new Set(["nonce_taken", "stale_nonce"]);
/** Prepare, sign and relay at most this often for one close. */
const MAX_ATTEMPTS = 3;

/**
 * Posts `body` to `path`. Without an answer in `timeoutMs`, or with an error
 * that can't be read, the error is "request_failed", and it carries
 * `signedClose` where one was sent.
 */
async function post<T>(
  fetchImpl: FetchLike,
  path: string,
  body: unknown,
  timeoutMs: number,
  signedClose?: string
): Promise<T> {
  let response;
  try {
    response = await fetchImpl(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new CloseSaleRequestError(
      "request_failed",
      signedClose === undefined
        ? "Bench didn't answer"
        : "Bench didn't answer, so your close may be on its way",
      0,
      undefined,
      signedClose
    );
  }
  const json = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string; logs?: string[] };
  } | null;
  if (!response.ok) {
    const code = json?.error?.code ?? "request_failed";
    throw new CloseSaleRequestError(
      code,
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      json?.error?.logs,
      // No answer that says otherwise: the close may be on its way.
      code === "request_failed" || code === "send_failed"
        ? signedClose
        : undefined
    );
  }
  return json as T;
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** A transaction that couldn't be read at all. */
const unreadableTransaction = () =>
  new CloseSaleRequestError(
    "bad_transaction",
    "Bench sent a transaction that can't be read",
    0
  );

/** The transaction's one signer besides its fee payer, as a close-sale error. */
function signerOf(wire: string): Address {
  try {
    return memberSigner(wire);
  } catch (error) {
    throw new CloseSaleRequestError(
      "bad_transaction",
      error instanceof Error
        ? error.message
        : "Bench sent a transaction that can't be read",
      0
    );
  }
}

/**
 * Holds a close Bench prepared to what the member asked for: the close of
 * their own sale, signed by their own wallet, and nothing else. The browser
 * builds the close again from `asked.wallet` and the parts that are Bench's
 * to choose (the fee payer, which is the nonce's authority too; the nonce
 * account and the value it holds), with the budget every close states, and
 * takes the prepared one only if its message is the same byte for byte.
 * Returns the wallet that signs: the member's.
 *
 * Throws `CloseSaleRequestError` "bad_transaction" for bytes that can't be
 * read, and "wrong_transaction" for a transaction that is anything else.
 */
export async function checkPreparedClose(
  wire: string,
  asked: { wallet: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const wrong = (why: string) =>
    new CloseSaleRequestError(
      "wrong_transaction",
      `Bench prepared a transaction that isn't the close of your sale: ${why}`,
      0
    );
  let messageBytes;
  let compiled;
  let instructions;
  try {
    messageBytes = getTransactionDecoder().decode(
      getBase64Encoder().encode(wire)
    ).messageBytes;
    compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
    instructions = decompileTransactionMessage(compiled).instructions;
  } catch {
    throw unreadableTransaction();
  }
  if (compiled.version !== 1) throw wrong("it isn't a version 1 transaction");
  // The one signer beside the fee payer, so the member's wallet never pays.
  const signer = signerOf(wire);
  if (signer !== asked.wallet)
    throw wrong("it would be signed by another wallet");
  const nonceAccount = instructions[0]?.accounts?.[0]?.address;
  if (instructions.length !== 2 || nonceAccount === undefined)
    throw wrong("it isn't exactly the nonce's advance and close_sale");
  let expected;
  try {
    expected = await buildCloseSaleTransaction({
      benchPayer: compiled.staticAccounts[0],
      owner: asked.wallet,
      nonceAccount,
      nonce: compiled.lifetimeToken as string as Nonce,
      config: CLOSE_SALE_BUDGET,
      programAddress,
    });
  } catch {
    throw wrong("your browser can't build the same close");
  }
  if (!sameBytes(expected.messageBytes, messageBytes))
    throw wrong(
      "it differs from the close your browser builds for your wallet"
    );
  return signer;
}

/** Signs with the member's Turnkey wallet, in this browser's signing session. */
async function signWithTurnkeySession(wire: string): Promise<string> {
  // The transaction's one signer besides its fee payer, Bench's payer.
  const signer = signerOf(wire);
  const { signWithTurnkey } = await import("../turnkey/client");
  const signed = await signWithTurnkey(signer, getBase64Encoder().encode(wire));
  return getBase64Decoder().decode(signed);
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const LAUNCH_OUTCOMES = ["launched", "pending", "failed"] as const;

/** Relays a signed close and reads Bench's answer. */
async function relay(
  fetchImpl: FetchLike,
  transaction: string,
  timeoutMs: number
): Promise<CloseSaleOutcome> {
  const answer = await post<{
    status?: string;
    signature?: string;
    launch?: string;
  } | null>(
    fetchImpl,
    "/api/close-sale/relay",
    { transaction },
    timeoutMs,
    transaction
  );
  const launch = LAUNCH_OUTCOMES.find((outcome) => outcome === answer?.launch);
  if (answer?.status === "closed" && launch)
    return {
      status: "closed",
      ...(typeof answer.signature === "string"
        ? { signature: answer.signature }
        : {}),
      launch,
    };
  if (answer?.status === "pending" && typeof answer.signature === "string")
    return { status: "pending", signature: answer.signature, transaction };
  throw new CloseSaleRequestError(
    "request_failed",
    "Bench's answer can't be read, so your close may be on its way",
    0,
    undefined,
    transaction
  );
}

/**
 * Closes the member's own trusted sale: prepare, one signature, relay. Bench
 * pays the fee. If another close took the nonce in between, a new close is
 * prepared and signed, without asking the member again (their signing session
 * signs). `asked.wallet` is the member's own wallet: only its close is signed.
 */
export async function closeTrustedSale(
  asked: { wallet: Address },
  deps: CloseSaleClientDeps = {}
): Promise<CloseSaleOutcome> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;
  for (let attempt = 1; ; attempt++) {
    deps.onStage?.("preparing");
    const prepared = await post<{ transaction?: unknown } | null>(
      fetchImpl,
      "/api/close-sale/prepare",
      {},
      deps.timeouts?.prepareMs ?? CLOSE_PREPARE_TIMEOUT_MS
    );
    if (typeof prepared?.transaction !== "string")
      throw new CloseSaleRequestError(
        "request_failed",
        "Bench's answer can't be read",
        0
      );
    // Held to the member's own close before the wallet sees it.
    await checkPreparedClose(prepared.transaction, asked, deps.programAddress);
    deps.onStage?.("signing");
    const signed = await sign(prepared.transaction);
    // From here on Bench's relay may have sent it, whatever comes back.
    deps.onStage?.("confirming");
    try {
      return await relay(
        fetchImpl,
        signed,
        deps.timeouts?.relayMs ?? CLOSE_RELAY_TIMEOUT_MS
      );
    } catch (error) {
      if (
        !(error instanceof CloseSaleRequestError) ||
        !PREPARE_AGAIN_CODES.has(error.code) ||
        attempt >= MAX_ATTEMPTS
      )
        throw error;
    }
  }
}

/**
 * Asks Bench again about a close that was pending, with the same signed
 * transaction: closed by now, or still on its way. If it can't land anymore
 * (code `stale_nonce`), `closeTrustedSale` starts a new one.
 */
export function resumeCloseSale(
  transaction: string,
  deps: Pick<CloseSaleClientDeps, "fetch" | "timeouts"> = {}
): Promise<CloseSaleOutcome> {
  return relay(
    deps.fetch ?? defaultFetch,
    transaction,
    deps.timeouts?.relayMs ?? CLOSE_RELAY_TIMEOUT_MS
  );
}
