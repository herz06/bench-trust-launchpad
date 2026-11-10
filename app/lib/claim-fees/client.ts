/**
 * Claiming the member's own token's trading fees in the browser
 * (docs/creator-withdrawal-model.md, Requirement 5): one button, one
 * signature, no passkey. Bench's server prepares the claim and says what it
 * would pay, the member signs it with their Turnkey wallet (their browser's
 * signing session, app/lib/turnkey), and Bench's relay checks it again, adds
 * bench_payer's signature, sends and confirms it.
 *
 *   claimFees() → { status: "claimed", signature, payout: { owner, bench } }
 *
 * `payout` is what prepare answered, in lamports: what the claim pays into
 * the member's wallet, and Bench's half of the fees it takes out of the
 * position. It is what Bench read from the chain when it prepared the claim;
 * fees from trades in the seconds until the claim landed come on top.
 *
 * Whatever prepare or the relay refuses or fails at throws
 * `ClaimFeesRequestError`: with the server's code, or "request_failed" where
 * Bench gave no answer that can be read. Nothing is tried twice here: a claim
 * that didn't land is simply made again. After "not_confirmed", or a relay
 * that didn't answer, the claim may still land, so the page should load what
 * is left to claim (chain.ts) before the member claims again.
 *
 * Fetch and signing are parameters, so tests and the end-to-end test pass
 * their own. No server-only code here.
 */
import { getBase64Decoder, getBase64Encoder } from "@solana/kit";
import { memberSigner, type FetchLike } from "../trusted-sale/client";

export type { FetchLike };

export type ClaimFeesClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
};

/** Bench refused or failed a request: the server's code and message. */
export class ClaimFeesRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "ClaimFeesRequestError";
  }
}

export type ClaimFeesOutcome = {
  /** The claim is on-chain: the member is paid. */
  status: "claimed";
  signature: string;
  /** What prepare answered, in lamports. */
  payout: {
    /** What the claim pays into the member's wallet. */
    owner: bigint;
    /** Bench's half of the fees the claim takes out of the position. */
    bench: bigint;
  };
};

async function post<T>(
  fetchImpl: FetchLike,
  path: string,
  body: unknown,
  unanswered: string
): Promise<T> {
  let response;
  try {
    response = await fetchImpl(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      cache: "no-store",
    });
  } catch {
    throw new ClaimFeesRequestError("request_failed", unanswered, 0);
  }
  const json = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string; logs?: string[] };
  } | null;
  if (!response.ok) {
    throw new ClaimFeesRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      json?.error?.logs
    );
  }
  return json as T;
}

const unreadable = () =>
  new ClaimFeesRequestError(
    "request_failed",
    "Bench's answer can't be read",
    0
  );

/** A lamport amount as Bench sends it: a decimal string within u64's 20 digits. */
function lamports(value: unknown): bigint {
  if (typeof value !== "string" || !/^[0-9]{1,20}$/.test(value))
    throw unreadable();
  return BigInt(value);
}

/** Signs with the member's Turnkey wallet, in this browser's signing session. */
async function signWithTurnkeySession(wire: string): Promise<string> {
  let signer;
  try {
    // The transaction's one signer besides its fee payer, Bench's payer.
    signer = memberSigner(wire);
  } catch (error) {
    throw new ClaimFeesRequestError(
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

/**
 * Claims the member's own token's fees: prepare, one signature, relay. Bench
 * pays the fee. Returns what the claim was prepared to pay, once it is
 * confirmed.
 */
export async function claimFees(
  deps: ClaimFeesClientDeps = {}
): Promise<ClaimFeesOutcome> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;

  const prepared = await post<{
    transaction?: unknown;
    payout?: { owner?: unknown; bench?: unknown } | null;
  } | null>(fetchImpl, "/api/claim-fees/prepare", {}, "Bench didn't answer");
  // Read in full before anything is signed.
  if (typeof prepared?.transaction !== "string" || !prepared.transaction)
    throw unreadable();
  const payout = {
    owner: lamports(prepared.payout?.owner),
    bench: lamports(prepared.payout?.bench),
  };

  const signed = await sign(prepared.transaction);

  const answer = await post<{ status?: unknown; signature?: unknown } | null>(
    fetchImpl,
    "/api/claim-fees/relay",
    { transaction: signed },
    "Bench didn't answer, so the claim may or may not have been sent. Look at what is left to claim before you claim again"
  );
  if (answer?.status !== "claimed" || typeof answer.signature !== "string")
    throw unreadable();
  return { status: "claimed", signature: answer.signature, payout };
}
