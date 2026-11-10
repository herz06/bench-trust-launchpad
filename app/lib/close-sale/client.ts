/**
 * Closing the member's own trusted sale in the browser
 * (docs/creator-withdrawal-model.md, Launch reliability, item 1): one button,
 * one signature. Bench's server prepares the close on a durable nonce, the
 * member signs it with their Turnkey wallet (their browser's signing session,
 * app/lib/turnkey), and Bench's relay checks it again, adds bench_payer's
 * signature and sends it until it lands; the launch follows.
 *
 *   closeTrustedSale()            → { status: "closed", launch, signature? }
 *                                 | { status: "pending", signature, transaction }
 *   resumeCloseSale(transaction)  → the same, for a close that was pending
 *
 * "pending" means the signed close is still on its way and Bench keeps
 * sending it. It needs no new signature: `resumeCloseSale` asks again with
 * the same transaction, as often as needed.
 *
 * Fetch and signing are parameters, so tests and the end-to-end test pass
 * their own. No server-only code here.
 */
import { getBase64Decoder, getBase64Encoder } from "@solana/kit";
import { memberSigner, type FetchLike } from "../trusted-sale/client";

export type { FetchLike };

export type CloseSaleClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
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

async function post<T>(
  fetchImpl: FetchLike,
  path: string,
  body: unknown
): Promise<T> {
  const response = await fetchImpl(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
  });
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

/** Signs with the member's Turnkey wallet, in this browser's signing session. */
async function signWithTurnkeySession(wire: string): Promise<string> {
  let signer;
  try {
    // The transaction's one signer besides its fee payer, Bench's payer.
    signer = memberSigner(wire);
  } catch (error) {
    throw new CloseSaleRequestError(
      "bad_transaction",
      error instanceof Error
        ? error.message
        : "Bench sent a transaction that can't be read",
      0
    );
  }
  const { signWithTurnkey } = await import("../turnkey/client");
  const signed = await signWithTurnkey(signer, getBase64Encoder().encode(wire));
  return getBase64Decoder().decode(signed);
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const LAUNCH_OUTCOMES = ["launched", "pending", "failed"] as const;

/** Relays a signed close and reads Bench's answer. */
async function relay(
  fetchImpl: FetchLike,
  transaction: string
): Promise<CloseSaleOutcome> {
  const answer = await post<{
    status?: string;
    signature?: string;
    launch?: string;
  } | null>(fetchImpl, "/api/close-sale/relay", { transaction });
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
    "Bench's answer can't be read",
    0
  );
}

/**
 * Closes the member's own trusted sale: prepare, one signature, relay. Bench
 * pays the fee. If another close took the nonce in between, a new close is
 * prepared and signed, without asking the member again (their signing session
 * signs).
 */
export async function closeTrustedSale(
  deps: CloseSaleClientDeps = {}
): Promise<CloseSaleOutcome> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;
  for (let attempt = 1; ; attempt++) {
    const { transaction } = await post<{ transaction: string }>(
      fetchImpl,
      "/api/close-sale/prepare",
      {}
    );
    const signed = await sign(transaction);
    try {
      return await relay(fetchImpl, signed);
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
  deps: Pick<CloseSaleClientDeps, "fetch"> = {}
): Promise<CloseSaleOutcome> {
  return relay(deps.fetch ?? defaultFetch, transaction);
}
