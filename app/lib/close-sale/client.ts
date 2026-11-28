/**
 * Closing the member's own trusted sale in the browser
 * (docs/creator-withdrawal-model.md, Launch reliability, item 1): one button,
 * one signature. Bench's server prepares the close on a recent blockhash, the
 * member signs it with their Turnkey wallet (their browser's signing session,
 * app/lib/turnkey), and Bench's relay checks it again, adds bench_payer's
 * signature and sends it; the launch follows.
 *
 *   closeTrustedSale({ wallet, benchPayer }) → { status: "closed", launch, signature? }
 *
 * **Nothing is signed that isn't the member's own close, and only Bench's
 * payer can send it.** Bench's server builds the transaction, so before the
 * wallet is asked, this browser builds the close again from the member's own
 * wallet, Bench's payer as the program's global settings name it (read from
 * the chain by this browser, app/lib/my-token/load.ts) and the blockhash, and
 * takes the prepared one only if it is the same byte for byte
 * (`checkPreparedClose`). That settles every instruction, account and role.
 * Anything else is refused as `wrong_transaction`, and nothing is signed.
 *
 * Bench's payer pays the fee, so the close needs its signature too: it lands
 * only where Bench's relay sends it, and the relay is what starts the launch
 * and tells this page what became of the close. So the payer isn't taken
 * from Bench's answer: a wrong answer could otherwise name someone else's
 * key, and they would decide whether and when the owner's close lands, for
 * as long as its blockhash lasts.
 *
 * A close on a recent blockhash can land only while its blockhash lasts,
 * about a minute, and never after. So no signed close is kept for later:
 * - Where Bench's answer leaves open whether the close landed (it was sent
 *   and the network stopped answering, another request of the member's is
 *   still at it, the network failed, Bench isn't available for a moment, or
 *   the answer didn't come or can't be read), this browser waits 5 seconds
 *   and asks again with the same signed close. That is always safe: Bench's
 *   payer signs it the same way each time, so it is the very same
 *   transaction, and it can land only once. The member never signs again for
 *   it.
 * - Where it ran out before a block took it (`expired`), it can never land:
 *   a new close is prepared, checked and signed, three at most in all.
 * - Where a new close is refused because the sale is closed already
 *   (`sale_not_open`), an earlier one landed after all, or another close of
 *   the member's did: Bench's relay is asked once more about the last signed
 *   close, finds the sale closed and starts the launch, and its answer is
 *   the outcome. Where the relay still says the last one ran out, its node
 *   hasn't seen the close yet: the refusal stands, the sale is closed.
 * - Once Bench's answer has left a close open, a later refusal of the relay
 *   doesn't say what became of it: it ends as `not_confirmed` (below). Only
 *   `expired` and `close_failed` (it landed and the program refused it) say
 *   that.
 *
 * Bench gets 30 seconds to prepare and 190 for each request to the relay,
 * and the whole close stops after 5 minutes. Where the relay was asked and
 * no clear answer came by then, the error is `not_confirmed`: the close may
 * still land within a minute or two, so the page should be read again then.
 * Every other refusal or failure throws `CloseSaleRequestError` at once, with
 * the server's code, or "request_failed" where Bench gave no answer that can
 * be read before anything was signed.
 *
 * Fetch, signing and the clock are parameters, so tests and the end-to-end
 * test pass their own. No server-only code here.
 */
import {
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Blockhash,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { memberSigner, type FetchLike } from "../trusted-sale/client";
import { buildCloseSaleTransaction, CLOSE_SALE_BUDGET } from "./transactions";

export type { FetchLike };

/** Where a close stands: Bench prepares it, the member's wallet signs it, Bench's relay sends it until it is known what became of it. */
export type CloseSaleStage = "preparing" | "signing" | "confirming";

/**
 * What the member asked for: the close of their own sale (`wallet`), paid by
 * Bench's payer as the program's global settings name it (`benchPayer`),
 * which this browser read from the chain, never from Bench's answer.
 */
export type AskedClose = { wallet: Address; benchPayer: Address };

/** How long Bench gets to prepare a close. */
export const CLOSE_PREPARE_TIMEOUT_MS = 30_000;
/** How long one request to Bench's relay may take, never past the close's own end. */
export const CLOSE_RELAY_TIMEOUT_MS = 190_000;
/** How long the whole close may take, every close prepared and every request included. */
export const CLOSE_TOTAL_TIMEOUT_MS = 300_000;
/** How long to wait before asking the relay again about the same signed close. */
export const CLOSE_ASK_AGAIN_MS = 5_000;
/** Prepare, check and sign at most this many closes for one press of the button. */
export const CLOSE_MAX_ATTEMPTS = 3;

/** The clock: the time in milliseconds, and a wait. */
export type CloseSaleClock = {
  now(): number;
  sleep(ms: number): Promise<void>;
};

export type CloseSaleClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
  /** Told as each stage begins, for each close that is prepared. */
  onStage?: (stage: CloseSaleStage) => void;
  /** Default: CLOSE_PREPARE_TIMEOUT_MS, CLOSE_RELAY_TIMEOUT_MS, CLOSE_TOTAL_TIMEOUT_MS and CLOSE_ASK_AGAIN_MS. */
  timeouts?: {
    prepareMs?: number;
    relayMs?: number;
    totalMs?: number;
    askAgainMs?: number;
  };
  /** Default: BENCH_PROGRAM_ADDRESS. */
  programAddress?: Address;
  /** Default: the browser's own (Date.now and setTimeout). */
  clock?: CloseSaleClock;
};

/** Bench refused or failed a request: the server's code and message. */
export class CloseSaleRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "CloseSaleRequestError";
  }
}

export type CloseSaleOutcome = {
  /** The trusted sale is closed. */
  status: "closed";
  /** This close's signature, when it is known to be the one that landed. */
  signature?: string;
  /**
   * The launch that follows: done, still on its way, or failed for now.
   * Bench retries a launch until it lands; the member does nothing more.
   */
  launch: "launched" | "pending" | "failed";
};

/**
 * The relay's answers that leave open what became of the close: another
 * request of the member's is still at it, the network failed, Bench isn't
 * available for a moment, or no answer came that can be read. (A 202, "still
 * on its way", is one too.) The same signed close is asked about again.
 */
const ASK_AGAIN_CODES: ReadonlySet<string> = new Set([
  "close_pending",
  "send_failed",
  "unavailable",
  "request_failed",
]);

/**
 * The relay's answers that say what became of the close even after an
 * answer that left it open: it ran out before a block took it, or it landed
 * and the program refused it.
 */
const SETTLED_CODES: ReadonlySet<string> = new Set(["expired", "close_failed"]);

const isCode = (error: unknown, code: string) =>
  error instanceof CloseSaleRequestError && error.code === code;

/**
 * Posts `body` to `path`. Without an answer in `timeoutMs`, or with an error
 * that can't be read, the error is "request_failed".
 */
async function post<T>(
  fetchImpl: FetchLike,
  path: string,
  body: unknown,
  timeoutMs: number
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
    throw new CloseSaleRequestError("request_failed", "Bench didn't answer", 0);
  }
  const json = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string; logs?: string[] };
  } | null;
  if (!response.ok) {
    throw new CloseSaleRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      json?.error?.logs
    );
  }
  return json as T;
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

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
 * their own sale, signed by their own wallet, paid by Bench's payer as the
 * chain's settings name it, and nothing else. The browser builds the close
 * again from `asked.wallet`, `asked.benchPayer` and the blockhash, with the
 * budget every close states, and takes the prepared one only if its message
 * is the same byte for byte. Only the blockhash is Bench's to choose: one
 * that isn't recent only makes the close run out unlanded. Returns the
 * wallet that signs: the member's.
 *
 * Throws `CloseSaleRequestError` "bad_transaction" for bytes that can't be
 * read, and "wrong_transaction" for a transaction that is anything else.
 */
export async function checkPreparedClose(
  wire: string,
  asked: AskedClose,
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
  try {
    messageBytes = getTransactionDecoder().decode(
      getBase64Encoder().encode(wire)
    ).messageBytes;
    compiled = getCompiledTransactionMessageDecoder().decode(messageBytes);
  } catch {
    throw new CloseSaleRequestError(
      "bad_transaction",
      "Bench sent a transaction that can't be read",
      0
    );
  }
  if (compiled.version !== 1) throw wrong("it isn't a version 1 transaction");
  // The one signer beside the fee payer, so the member's wallet never pays.
  const signer = signerOf(wire);
  if (signer !== asked.wallet)
    throw wrong("it would be signed by another wallet");
  // Whoever pays signs too, and so decides whether the close is sent.
  if (compiled.staticAccounts[0] !== asked.benchPayer)
    throw wrong("it would be paid by another key than Bench's payer");
  let expected;
  try {
    expected = await buildCloseSaleTransaction({
      benchPayer: asked.benchPayer,
      owner: asked.wallet,
      // The last valid block height isn't part of the message.
      lifetime: {
        blockhash: compiled.lifetimeToken as string as Blockhash,
        lastValidBlockHeight: 0n,
      },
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

const browserClock: CloseSaleClock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const LAUNCH_OUTCOMES = ["launched", "pending", "failed"] as const;

/**
 * A signed close, with the last valid block height of its blockhash as
 * prepare answered it: the relay sends it until the chain is past that
 * height (the second review's H-17).
 */
type SignedClose = { signed: string; lastValidBlockHeight: string };

/**
 * Asks Bench's relay about a signed close: the outcome once the sale is
 * closed, or null where the answer leaves it open (202, "still on its way",
 * or an answer that can't be read). Refusals throw.
 */
async function askRelay(
  fetchImpl: FetchLike,
  close: SignedClose,
  timeoutMs: number
): Promise<CloseSaleOutcome | null> {
  const answer = await post<{
    status?: unknown;
    signature?: unknown;
    launch?: unknown;
  } | null>(
    fetchImpl,
    "/api/close-sale/relay",
    {
      transaction: close.signed,
      lastValidBlockHeight: close.lastValidBlockHeight,
    },
    timeoutMs
  );
  const launch = LAUNCH_OUTCOMES.find((outcome) => outcome === answer?.launch);
  if (answer?.status !== "closed" || !launch) return null;
  return {
    status: "closed",
    ...(typeof answer.signature === "string"
      ? { signature: answer.signature }
      : {}),
    launch,
  };
}

const notConfirmed = () =>
  new CloseSaleRequestError(
    "not_confirmed",
    "Bench couldn't say in time what became of your close: it may still land within a minute or two",
    0
  );

/**
 * Closes the member's own trusted sale: prepare, one signature, relay. Bench
 * pays the fee. `asked.wallet` is the member's own wallet, and
 * `asked.benchPayer` Bench's payer as the chain's settings name it: every
 * close prepared, the first and each one after, is held to both before it is
 * signed, so none can be sent by anyone but that payer. A new close is
 * prepared and signed only after the last one ran out (`expired`), without
 * asking the member again (their signing session signs).
 */
export async function closeTrustedSale(
  asked: AskedClose,
  deps: CloseSaleClientDeps = {}
): Promise<CloseSaleOutcome> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;
  const clock = deps.clock ?? browserClock;
  const prepareMs = deps.timeouts?.prepareMs ?? CLOSE_PREPARE_TIMEOUT_MS;
  const relayMs = deps.timeouts?.relayMs ?? CLOSE_RELAY_TIMEOUT_MS;
  const askAgainMs = deps.timeouts?.askAgainMs ?? CLOSE_ASK_AGAIN_MS;
  const deadline =
    clock.now() + (deps.timeouts?.totalMs ?? CLOSE_TOTAL_TIMEOUT_MS);
  const timeLeft = () => deadline - clock.now();

  /**
   * Asks the relay about one signed close, with the same bytes each time,
   * until its answer says what became of it or the time is up.
   */
  const settle = async (close: SignedClose): Promise<CloseSaleOutcome> => {
    // Whether an answer has left it open: the close may be on its way.
    let open = false;
    for (;;) {
      const left = timeLeft();
      if (left <= 0) throw notConfirmed();
      try {
        const outcome = await askRelay(
          fetchImpl,
          close,
          Math.min(relayMs, left)
        );
        if (outcome) return outcome;
      } catch (error) {
        const code = error instanceof CloseSaleRequestError ? error.code : null;
        if (code === null || !ASK_AGAIN_CODES.has(code)) {
          // A refusal says what became of the close only before an answer
          // left it open, or where it says so itself.
          if (!open || (code !== null && SETTLED_CODES.has(code))) throw error;
          throw notConfirmed();
        }
      }
      open = true;
      const wait = Math.min(askAgainMs, timeLeft());
      if (wait <= 0) throw notConfirmed();
      await clock.sleep(wait);
    }
  };

  /** The last signed close, and the relay's answer that it ran out. */
  let last: { close: SignedClose; ranOut: CloseSaleRequestError } | null = null;
  for (let attempt = 1; ; attempt++) {
    deps.onStage?.("preparing");
    // The time is up before a new close could be sent: the last one ran out.
    if (last && timeLeft() <= 0) throw last.ranOut;
    let prepared;
    try {
      prepared = await post<{
        transaction?: unknown;
        lastValidBlockHeight?: unknown;
      } | null>(
        fetchImpl,
        "/api/close-sale/prepare",
        {},
        Math.max(0, Math.min(prepareMs, timeLeft()))
      );
    } catch (error) {
      if (last && isCode(error, "sale_not_open")) {
        // An earlier close landed after all, or another of the member's
        // did: asked about the last one once more, the relay finds the sale
        // closed and starts the launch.
        if (timeLeft() <= 0) throw error;
        deps.onStage?.("confirming");
        try {
          return await settle(last.close);
        } catch (relayError) {
          // The relay's node may not see the close yet and call the last one
          // run out: Bench's prepare found the sale closed, and that stands.
          if (isCode(relayError, "expired")) throw error;
          throw relayError;
        }
      }
      if (last && timeLeft() <= 0) throw last.ranOut;
      throw error;
    }
    // The close, and its blockhash's last valid block height as a whole
    // number: anything else isn't an answer that can be read.
    if (
      typeof prepared?.transaction !== "string" ||
      typeof prepared.lastValidBlockHeight !== "string" ||
      !/^[0-9]{1,20}$/.test(prepared.lastValidBlockHeight)
    )
      throw new CloseSaleRequestError(
        "request_failed",
        "Bench's answer can't be read",
        0
      );
    const lastValidBlockHeight = prepared.lastValidBlockHeight;
    // Held to the member's own close before the wallet sees it.
    await checkPreparedClose(prepared.transaction, asked, deps.programAddress);
    deps.onStage?.("signing");
    const signed = await sign(prepared.transaction);
    // Not sent, so it can't land: the time is up.
    if (timeLeft() <= 0)
      throw (
        last?.ranOut ??
        new CloseSaleRequestError(
          "request_failed",
          "Your close took too long to sign",
          0
        )
      );
    // From here on Bench's relay may have sent it, whatever comes back.
    deps.onStage?.("confirming");
    const close: SignedClose = { signed, lastValidBlockHeight };
    try {
      return await settle(close);
    } catch (error) {
      if (
        !(error instanceof CloseSaleRequestError) ||
        error.code !== "expired" ||
        attempt >= CLOSE_MAX_ATTEMPTS
      )
        throw error;
      // It can never land: a new one is prepared and signed.
      last = { close, ranOut: error };
    }
  }
}
