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
 * **Nothing is signed that isn't the action asked for.** Bench's server
 * builds the transaction, so before the wallet is asked, this browser reads
 * it and holds it to what the member asked for (`checkPrepared`): a version
 * 1 transaction whose fee Bench pays; exactly the program's approval check
 * and `presale_deposit` for this amount, or exactly `presale_withdraw`; the
 * member's own wallet as the depositor; and the sale's vault and the
 * member's ticket of this mint, which the program derives from the token
 * state's mint, so the deposit can go into no other sale. Anything else is
 * refused as `wrong_transaction`, and nothing is signed.
 *
 * Bench gets 20 seconds to prepare and 90 to relay (its relay waits up to
 * 45 seconds for the confirmation): a request that hangs ends.
 *
 * Fetch and signing are parameters, so tests and the end-to-end test pass
 * their own. No server-only code here.
 */
import {
  address,
  decompileTransactionMessage,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  getPresaleDepositInstructionDataDecoder,
  getPresaleWithdrawInstructionDataDecoder,
  PRESALE_DEPOSIT_DISCRIMINATOR,
  PRESALE_WITHDRAW_DISCRIMINATOR,
} from "../../generated/bench";
import { findTicketAddress } from "./ticket";

/** `fetch`, as far as these calls use it. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Where an action stands: Bench prepares it, the member's wallet signs it, Bench's relay sends it and waits for its confirmation. */
export type TrustedSaleStage = "preparing" | "signing" | "confirming";

/** How long Bench gets to prepare an action. */
export const PREPARE_TIMEOUT_MS = 20_000;
/** How long Bench gets to relay it and wait for its confirmation (its relay waits up to 45 seconds). */
export const RELAY_TIMEOUT_MS = 90_000;

export type TrustedSaleClientDeps = {
  fetch?: FetchLike;
  /** Default: the member's Turnkey session (signTurnkeySolanaTransaction). */
  signTransaction?: (wire: string) => Promise<string>;
  /** Told as each stage begins: a page shows it, and knows how far a failed action got. */
  onStage?: (stage: TrustedSaleStage) => void;
  /** The member's own wallet, where the page knows it: the transaction must be theirs. */
  wallet?: string;
  /** Default: PREPARE_TIMEOUT_MS and RELAY_TIMEOUT_MS. */
  timeouts?: { prepareMs?: number; relayMs?: number };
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
  body: unknown,
  timeoutMs: number
): Promise<T> {
  const response = await fetchImpl(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    cache: "no-store",
    signal: AbortSignal.timeout(timeoutMs),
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

/** A transaction that couldn't be read at all. */
const unreadable = () =>
  new TrustedSaleRequestError(
    "bad_transaction",
    "Bench sent a transaction that can't be read",
    0
  );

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
    throw unreadable();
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

/** The Ed25519 program: the check of Bench's approval that comes before a deposit. */
const ED25519_PROGRAM_ADDRESS = address(
  "Ed25519SigVerify111111111111111111111111111"
);
const INSTRUCTIONS_SYSVAR_ADDRESS = address(
  "Sysvar1nstructions1111111111111111111111111"
);
const SYSTEM_PROGRAM_ADDRESS = address("11111111111111111111111111111111");

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

/** What the member asked for, which the prepared transaction is held to. */
export type AskedAction =
  | { action: "deposit"; mint: string; lamports: bigint; wallet?: string }
  | { action: "withdraw"; mint: string; wallet?: string };

/**
 * Holds what Bench prepared to what the member asked for (see the top of
 * this file); resolves with the wallet that is to sign. Rejects with
 * `wrong_transaction` for a transaction that is anything else, and with
 * `bad_transaction` for one that can't be read.
 */
export async function checkPrepared(
  wire: string,
  asked: AskedAction,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  const what = asked.action === "deposit" ? "deposit" : "take-back";
  const wrong = (why: string) =>
    new TrustedSaleRequestError(
      "wrong_transaction",
      `Bench prepared a transaction that isn't this ${what}: ${why}`,
      0
    );
  let compiled;
  let instructions;
  try {
    const transaction = getTransactionDecoder().decode(
      getBase64Encoder().encode(wire)
    );
    compiled = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    );
    instructions = decompileTransactionMessage(compiled).instructions;
  } catch {
    throw unreadable();
  }
  // An index past the message's accounts decompiles to nothing: no cluster
  // takes such a message, and nothing below could read it.
  if (instructions.some((ix) => ix.accounts?.some((meta) => !meta)))
    throw unreadable();
  if (compiled.version !== 1) throw wrong("it isn't a version 1 transaction");
  // The fee payer is Bench's: memberSigner refuses a transaction without a
  // signer beside it, so the member's wallet never pays.
  const feePayer = compiled.staticAccounts[0];
  const signer = memberSigner(wire);
  if (asked.wallet !== undefined && signer !== asked.wallet)
    throw wrong("another wallet would sign it");

  let mint: Address;
  try {
    mint = address(asked.mint);
  } catch {
    throw wrong("the token's address isn't one");
  }
  const [[global], [saleVault], ticket] = await Promise.all([
    findGlobalPda({ programAddress }),
    findSaleVaultPda({ mint }, { programAddress }),
    findTicketAddress(mint, signer, programAddress),
  ]);

  // The instruction of the program's that does it, with nothing beside it
  // but, for a deposit, the check of Bench's approval.
  let action;
  if (asked.action === "deposit") {
    if (instructions.length !== 2)
      throw wrong("it holds other instructions than the deposit");
    const [check, deposit] = instructions;
    if (
      check.programAddress !== ED25519_PROGRAM_ADDRESS ||
      (check.accounts?.length ?? 0) !== 0
    )
      throw wrong("the approval's check isn't the program's own");
    action = deposit;
  } else {
    if (instructions.length !== 1)
      throw wrong("it holds other instructions than the take-back");
    action = instructions[0];
  }
  if (action.programAddress !== programAddress)
    throw wrong("it is for another program");
  const data = action.data ?? new Uint8Array();
  try {
    if (asked.action === "deposit") {
      if (!startsWith(data, PRESALE_DEPOSIT_DISCRIMINATOR))
        throw wrong("it isn't a deposit");
      const [decoded, end] = getPresaleDepositInstructionDataDecoder().read(
        data,
        0
      );
      if (end !== data.length) throw wrong("its data isn't a deposit's");
      if (decoded.amount !== asked.lamports)
        throw wrong("it is for another amount");
    } else {
      if (!startsWith(data, PRESALE_WITHDRAW_DISCRIMINATOR))
        throw wrong("it isn't a take-back");
      const [, end] = getPresaleWithdrawInstructionDataDecoder().read(data, 0);
      if (end !== data.length) throw wrong("its data isn't a take-back's");
    }
  } catch (error) {
    if (error instanceof TrustedSaleRequestError) throw error;
    throw wrong("its data can't be read");
  }

  // The depositor is the member; Bench's payer is the fee payer; the sale's
  // vault and the ticket are this mint's, which the program checks against
  // the token state's mint.
  const named = (action.accounts ?? []).map((meta) => meta.address);
  const want: (Address | null)[] =
    asked.action === "deposit"
      ? [
          signer,
          feePayer,
          global,
          null, // the token state: at its owner's address, which this page doesn't know
          saleVault,
          ticket,
          INSTRUCTIONS_SYSVAR_ADDRESS,
          SYSTEM_PROGRAM_ADDRESS,
        ]
      : [
          signer,
          feePayer,
          global,
          null,
          saleVault,
          ticket,
          SYSTEM_PROGRAM_ADDRESS,
        ];
  if (
    named.length !== want.length ||
    want.some((account, index) => account !== null && named[index] !== account)
  )
    throw wrong("it names other accounts than this sale's and yours");
  return signer;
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
  asked: AskedAction,
  body: Record<string, string>,
  deps: TrustedSaleClientDeps
): Promise<{ signature: string }> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;
  deps.onStage?.("preparing");
  const { transaction } = await post<{ transaction: string }>(
    fetchImpl,
    "/api/trusted-sale/prepare",
    body,
    deps.timeouts?.prepareMs ?? PREPARE_TIMEOUT_MS
  );
  // Held to what was asked before the wallet sees it.
  await checkPrepared(transaction, { ...asked, wallet: deps.wallet });
  deps.onStage?.("signing");
  const signed = await sign(transaction);
  // From here on Bench's relay may have sent it, whatever comes back.
  deps.onStage?.("confirming");
  const { signature } = await post<{ signature: string }>(
    fetchImpl,
    "/api/trusted-sale/relay",
    { transaction: signed },
    deps.timeouts?.relayMs ?? RELAY_TIMEOUT_MS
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
    { action: "deposit", mint, lamports },
    { action: "deposit", mint, lamports: lamports.toString() },
    deps
  );
}

/** Takes the member's whole deposit in `mint`'s trusted sale back. */
export function withdrawFromTrustedSale(
  mint: string,
  deps: TrustedSaleClientDeps = {}
): Promise<{ signature: string }> {
  return prepareSignRelay(
    { action: "withdraw", mint },
    { action: "withdraw", mint },
    deps
  );
}
