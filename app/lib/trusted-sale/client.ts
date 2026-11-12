/**
 * A member's trusted-sale actions in the browser (docs/connections-and-
 * approvals.md §5): Bench's server prepares the transaction (a deposit
 * carries Bench's approval), the member signs it with their Turnkey wallet
 * (their browser's signing session, app/lib/turnkey), and Bench's relay
 * checks it again, adds bench_payer's signature and sends it.
 *
 *   depositIntoTrustedSale(mint, lamports) → { signature }
 *   withdrawFromTrustedSale(mint)          → { signature }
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
} from "@solana/kit";

/** `fetch`, as far as these calls use it. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Where an action stands: Bench prepares it, the member's wallet signs it, Bench's relay sends it and waits for its confirmation. */
export type TrustedSaleStage = "preparing" | "signing" | "confirming";

export type TrustedSaleClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
  /** Told as each stage begins: a page shows it, and knows how far a failed action got. */
  onStage?: (stage: TrustedSaleStage) => void;
};

/** Bench refused or failed a request: the server's code and message. */
export class TrustedSaleRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "TrustedSaleRequestError";
  }
}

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
    throw new TrustedSaleRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status,
      json?.error?.logs
    );
  }
  return json as T;
}

/**
 * The wallet the member signs with: the transaction's one required signer
 * besides its fee payer (Bench's payer). Turnkey signs only with the wallet
 * the member's session holds, so a transaction for another wallet fails there.
 */
export function memberSigner(wire: string): Address {
  let feePayer: Address;
  let slots: Address[];
  try {
    const transaction = getTransactionDecoder().decode(
      getBase64Encoder().encode(wire)
    );
    feePayer = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    ).staticAccounts[0];
    slots = Object.keys(transaction.signatures) as Address[];
  } catch {
    throw new TrustedSaleRequestError(
      "bad_transaction",
      "Bench sent a transaction that can't be read",
      0
    );
  }
  const others = slots.filter((slot) => slot !== feePayer);
  if (others.length !== 1)
    throw new TrustedSaleRequestError(
      "bad_transaction",
      "Bench sent a transaction with unexpected signers",
      0
    );
  return others[0];
}

/** Signs with the member's Turnkey wallet, in this browser's signing session. */
async function signWithTurnkeySession(wire: string): Promise<string> {
  const { signWithTurnkey } = await import("../turnkey/client");
  const signed = await signWithTurnkey(
    memberSigner(wire),
    getBase64Encoder().encode(wire)
  );
  return getBase64Decoder().decode(signed);
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

async function prepareSignRelay(
  body: Record<string, string>,
  deps: TrustedSaleClientDeps
): Promise<{ signature: string }> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;
  deps.onStage?.("preparing");
  const { transaction } = await post<{ transaction: string }>(
    fetchImpl,
    "/api/trusted-sale/prepare",
    body
  );
  deps.onStage?.("signing");
  const signed = await sign(transaction);
  // From here on Bench's relay may have sent it, whatever comes back.
  deps.onStage?.("confirming");
  const { signature } = await post<{ signature: string }>(
    fetchImpl,
    "/api/trusted-sale/relay",
    { transaction: signed }
  );
  return { signature };
}

/**
 * Deposits `lamports` (at least 0.001 SOL) into `mint`'s trusted sale, from
 * the member's own wallet. Bench pays the fee and the ticket's rent.
 */
export function depositIntoTrustedSale(
  mint: string,
  lamports: bigint,
  deps: TrustedSaleClientDeps = {}
): Promise<{ signature: string }> {
  if (typeof lamports !== "bigint" || lamports <= 0n)
    return Promise.reject(
      new TrustedSaleRequestError("bad_request", "Not an amount of lamports", 0)
    );
  return prepareSignRelay(
    { action: "deposit", mint, lamports: lamports.toString() },
    deps
  );
}

/** Takes the member's whole deposit in `mint`'s trusted sale back. */
export function withdrawFromTrustedSale(
  mint: string,
  deps: TrustedSaleClientDeps = {}
): Promise<{ signature: string }> {
  return prepareSignRelay({ action: "withdraw", mint }, deps);
}
