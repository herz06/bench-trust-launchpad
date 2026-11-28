/**
 * Claiming the member's own token's trading fees in the browser
 * (docs/creator-withdrawal-model.md, Requirement 5): one button, one
 * signature, no passkey. Bench's server prepares the claim and says what it
 * would pay, the member signs it with their Turnkey wallet (their browser's
 * signing session, app/lib/turnkey), and Bench's relay checks it again, adds
 * bench_payer's signature, sends and confirms it.
 *
 *   claimFees({ wallet, mint, pool, dlmm }) → { status: "claimed", signature, payout: { owner, bench } }
 *
 * `payout` is what prepare answered, in lamports: what the claim pays into
 * the member's wallet, and Bench's half of the fees it takes out of the
 * position. It is what Bench read from the chain when it prepared the claim;
 * fees from trades in the seconds until the claim landed come on top.
 *
 * **Nothing is signed that isn't the claim of the member's own fees.**
 * Bench's server builds the transaction, so before the wallet is asked, this
 * browser builds the claim again (./transactions.ts) from the member's own
 * wallet, their token and its pool, which the page has read from the chain,
 * Bench's payer as the program's settings name it, read from the chain too
 * (the second review's H-37: never whoever Bench's answer names), and the
 * blockhash, which alone is Bench's to choose, and takes the prepared one
 * only if it is the same byte for byte (`checkPreparedClaim`). Anything
 * else is refused as `wrong_transaction`, and nothing is signed.
 *
 * Whatever prepare or the relay refuses or fails at throws
 * `ClaimFeesRequestError`: with the server's code, or "request_failed" where
 * Bench gave no answer that can be read. Bench gets 20 seconds to prepare and
 * 90 to relay (its relay waits up to 45 seconds for the confirmation).
 * Nothing is tried twice here: a claim that didn't land is simply made again.
 * After "not_confirmed", or a relay that didn't answer, the claim may still
 * land, so the page should load what is left to claim (chain.ts) before the
 * member claims again.
 *
 * Fetch and signing are parameters, so tests and the end-to-end test pass
 * their own. No server-only code here.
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
import {
  browserChain,
  memberSigner,
  type FetchLike,
  type TrustedSaleChain,
} from "../trusted-sale/client";
import { buildClaimFeesTransactionFor } from "../amm/fees";
import type { DlmmPoolAccounts } from "../dlmm/bench-addresses";

export type { FetchLike };

/** Where a claim stands: Bench prepares it, the member's wallet signs it, Bench's relay sends it and waits for its confirmation. */
export type ClaimFeesStage = "preparing" | "signing" | "confirming";

/** How long Bench gets to prepare a claim. */
export const CLAIM_PREPARE_TIMEOUT_MS = 20_000;
/** How long Bench gets to relay it and wait for its confirmation (its relay waits up to 45 seconds). */
export const CLAIM_RELAY_TIMEOUT_MS = 90_000;

export type ClaimFeesClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
  /** Told as each stage begins: a page shows it, and knows how far a failed claim got. */
  onStage?: (stage: ClaimFeesStage) => void;
  /** Default: CLAIM_PREPARE_TIMEOUT_MS and CLAIM_RELAY_TIMEOUT_MS. */
  timeouts?: { prepareMs?: number; relayMs?: number };
  /** Default: BENCH_PROGRAM_ADDRESS. */
  programAddress?: Address;
  /**
   * Where Bench's payer is read from where the page passes none
   * (`AskedClaim.benchPayer`): the browser's RPC by default
   * (../trusted-sale/client.ts: browserChain).
   */
  chain?: Pick<TrustedSaleChain, "benchPayer">;
};

/** What the member asks to claim: their own token's fees, from its pool. */
export type AskedClaim = {
  /** The member's own wallet: the claim's owner, where the SOL goes. */
  wallet: Address;
  /** The member's token, read from their token state. */
  mint: Address;
  /** The token's pool, read from its launch record. */
  pool: Address;
  /**
   * The pool's accounts as the token's DLMM Pro record names them, read by
   * this browser from the chain: the claim it builds to hold Bench's to.
   */
  dlmm: DlmmPoolAccounts;
  /**
   * Bench's payer as the program's global settings name it, read by this
   * browser from the chain (../chain/global.ts): the claim's only fee
   * payer. `claimFees` reads it where the page passes none; the check
   * refuses a claim without it.
   */
  benchPayer?: Address;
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
  timeoutMs: number,
  unanswered: string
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

/** Bench's settings couldn't be read from the chain: nothing is asked of Bench, and nothing signed. */
const settingsUnread = () =>
  new ClaimFeesRequestError(
    "settings_unread",
    "Bench's settings can't be read from the chain, so the claim can't be checked",
    0
  );

/** A lamport amount as Bench sends it: a decimal string within u64's 20 digits. */
function lamports(value: unknown): bigint {
  if (typeof value !== "string" || !/^[0-9]{1,20}$/.test(value))
    throw unreadable();
  return BigInt(value);
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The transaction's one signer besides its fee payer, as a claim error. */
function signerOf(wire: string): Address {
  try {
    return memberSigner(wire);
  } catch (error) {
    throw new ClaimFeesRequestError(
      "bad_transaction",
      error instanceof Error
        ? error.message
        : "Bench sent a transaction that can't be read",
      0
    );
  }
}

/**
 * Holds a claim Bench prepared to what the member asked for: the claim of
 * their own token's fees, from its pool, paid into their own wallet, signed
 * by that wallet, and nothing else. The browser builds the claim again from
 * `asked` and the parts that are Bench's to choose (the fee payer and the
 * blockhash), and takes the prepared one only if its message is the same
 * byte for byte: that settles every account, role and the budget. Returns
 * the wallet that signs: the member's.
 *
 * Throws `ClaimFeesRequestError` "bad_transaction" for bytes that can't be
 * read, and "wrong_transaction" for a transaction that is anything else.
 */
export async function checkPreparedClaim(
  wire: string,
  asked: AskedClaim,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const wrong = (why: string) =>
    new ClaimFeesRequestError(
      "wrong_transaction",
      `Bench prepared a transaction that isn't the claim of your fees: ${why}`,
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
    throw new ClaimFeesRequestError(
      "bad_transaction",
      "Bench sent a transaction that can't be read",
      0
    );
  }
  if (compiled.version !== 1) throw wrong("it isn't a version 1 transaction");
  // Paid by Bench's payer as the chain names it, never by whoever Bench's
  // answer names (the second review's H-37).
  if (!asked.benchPayer) throw settingsUnread();
  if (compiled.staticAccounts[0] !== asked.benchPayer)
    throw wrong(
      "it isn't paid by Bench's payer as the program's settings name it"
    );
  // The one signer beside the fee payer, so the member's wallet never pays.
  const signer = signerOf(wire);
  if (signer !== asked.wallet)
    throw wrong("it would be signed by another wallet");
  let expected;
  try {
    expected = await buildClaimFeesTransactionFor(
      {
        benchPayer: asked.benchPayer,
        owner: asked.wallet,
        // The token's pool, as this browser read it from the chain.
        venue: { amm: "dlmm", mint: asked.mint, pool: asked.pool },
        dlmm: asked.dlmm,
        // The last valid block height isn't part of the message.
        lifetime: {
          blockhash: compiled.lifetimeToken as string as Blockhash,
          lastValidBlockHeight: 0n,
        },
      },
      programAddress
    );
  } catch {
    throw wrong("your browser can't build the same claim");
  }
  if (!sameBytes(expected.messageBytes, messageBytes))
    throw wrong("it differs from the claim your browser builds for your token");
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

/**
 * Claims the member's own token's fees: prepare, one signature, relay. Bench
 * pays the fee. Returns what the claim was prepared to pay, once it is
 * confirmed. `asked` is what the page read from the chain: only that claim
 * is signed.
 */
export async function claimFees(
  asked: AskedClaim,
  deps: ClaimFeesClientDeps = {}
): Promise<ClaimFeesOutcome> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;

  deps.onStage?.("preparing");
  // Bench's payer as the program's settings name it, from the chain, before
  // Bench is asked: where the page read it, that one.
  const benchPayer =
    asked.benchPayer ??
    (await (deps.chain ?? browserChain())
      .benchPayer(deps.programAddress ?? BENCH_PROGRAM_ADDRESS)
      .catch(() => null));
  if (!benchPayer) throw settingsUnread();
  const held: AskedClaim = { ...asked, benchPayer };
  const prepared = await post<{
    transaction?: unknown;
    payout?: { owner?: unknown; bench?: unknown } | null;
  } | null>(
    fetchImpl,
    "/api/claim-fees/prepare",
    {},
    deps.timeouts?.prepareMs ?? CLAIM_PREPARE_TIMEOUT_MS,
    "Bench didn't answer"
  );
  // Read in full before anything is signed.
  if (typeof prepared?.transaction !== "string" || !prepared.transaction)
    throw unreadable();
  const payout = {
    owner: lamports(prepared.payout?.owner),
    bench: lamports(prepared.payout?.bench),
  };
  // Held to the member's own claim before the wallet sees it.
  await checkPreparedClaim(prepared.transaction, held, deps.programAddress);

  deps.onStage?.("signing");
  const signed = await sign(prepared.transaction);

  // From here on Bench's relay may have sent it, whatever comes back.
  deps.onStage?.("confirming");
  const answer = await post<{ status?: unknown; signature?: unknown } | null>(
    fetchImpl,
    "/api/claim-fees/relay",
    { transaction: signed },
    deps.timeouts?.relayMs ?? CLAIM_RELAY_TIMEOUT_MS,
    "Bench didn't answer, so the claim may or may not have been sent. Look at what is left to claim before you claim again"
  );
  if (answer?.status !== "claimed" || typeof answer.signature !== "string")
    throw unreadable();
  return { status: "claimed", signature: answer.signature, payout };
}
