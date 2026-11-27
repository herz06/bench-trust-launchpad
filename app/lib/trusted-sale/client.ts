/**
 * A member's trusted-sale actions in the browser (docs/connections-and-
 * approvals.md §5): Bench's server prepares the transaction (a deposit
 * carries Bench's approval), the member signs it with their Turnkey wallet
 * (their browser's signing session, app/lib/turnkey), and Bench's relay
 * checks it again, adds bench_payer's signature and sends it.
 *
 *   depositIntoTrustedSale(mint, lamports, { level, typed, … }) → { signature }
 *   withdrawFromTrustedSale(mint)                               → { signature }
 *
 * **A deposit is an order** (step 15): its SOL and its trust level, the
 * biggest the sale may grow while the member still buys (`NO_LIMIT` for
 * none). Only the level's seal goes on the chain (seal.ts): before Bench is
 * asked, this browser derives the member's secret for the sale (their
 * wallet signs a transaction that can never land, `secretTransaction`) and
 * makes the seal of the level with it. The level and the secret go to Bench,
 * which keeps them to reveal the order at the close and signs an approval
 * that names the seal. A deposit of 0 SOL seals the order anew: a level
 * change, for a ticket that holds SOL.
 *
 * **Nothing is signed that isn't the action asked for.** Bench's server
 * builds the transaction, so before the wallet is asked, this browser reads
 * it and holds it to what the member asked for (`checkPrepared`): a version
 * 1 transaction whose fee Bench pays; exactly the creation of the member's
 * own token account of this token (the associated token program's
 * idempotent one, paid by their wallet: a first deposit opens the account
 * the payout pays the tokens into, since the second review's H-11), the
 * program's approval check and `presale_deposit` for this amount, or
 * exactly `presale_withdraw`; the member's own wallet as the depositor; the
 * sale's vault and the member's ticket of this mint, which the program
 * derives from the token state's mint, so the deposit can go into no other
 * sale; and, for a deposit, an approval for this wallet and this token that
 * carries exactly the seal this browser made, so Bench can't swap the
 * level. Anything else is refused as `wrong_transaction`, and nothing is
 * signed.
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
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
} from "@solana-program/token";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import type { AmountUnit } from "../trade/amounts";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  getPresaleDepositInstructionDataDecoder,
  getPresaleWithdrawInstructionDataDecoder,
  PRESALE_DEPOSIT_DISCRIMINATOR,
  PRESALE_WITHDRAW_DISCRIMINATOR,
} from "../../generated/bench";
import { approvalMessageOf, readApprovalMessage } from "./approval";
import {
  isSealableLevel,
  NO_LIMIT,
  sealOf,
  secretFromSigned,
  secretTransaction,
  toHex,
} from "./seal";
import { findTicketAddress } from "./ticket";

/** `fetch`, as far as these calls use it. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/**
 * Where an action stands: Bench prepares it (for a deposit, after the
 * wallet has signed the order's secret, which moves nothing), the member's
 * wallet signs it, Bench's relay sends it and waits for its confirmation.
 */
export type TrustedSaleStage = "preparing" | "signing" | "confirming";

/** How long Bench gets to prepare an action. */
export const PREPARE_TIMEOUT_MS = 20_000;
/** How long Bench gets to relay it and wait for its confirmation (its relay waits up to 45 seconds). */
export const RELAY_TIMEOUT_MS = 90_000;

export type TrustedSaleClientDeps = {
  fetch?: FetchLike;
  /**
   * Signs as the member's wallet: the action, and for a deposit first the
   * transaction its secret comes from. Default: the member's Turnkey session
   * (signTurnkeySolanaTransaction).
   */
  signTransaction?: (wire: string) => Promise<string>;
  /** Told as each stage begins: a page shows it, and knows how far a failed action got. */
  onStage?: (stage: TrustedSaleStage) => void;
  /**
   * The member's own wallet: the transaction must be theirs. A deposit needs
   * it (its seal names the wallet); a take-back checks it where it is given.
   */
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
/** The associated token program's CreateIdempotent: its one byte of data. */
const CREATE_IDEMPOTENT = new Uint8Array([1]);

const startsWith = (data: ReadonlyUint8Array, prefix: ReadonlyUint8Array) =>
  data.length >= prefix.length && prefix.every((byte, i) => data[i] === byte);

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** What the member asked for, which the prepared transaction is held to. */
export type AskedAction =
  | {
      action: "deposit";
      mint: string;
      /** 0 for a level change: the order's SOL stays, sealed anew. */
      lamports: bigint;
      /** The seal of the order's level, as this browser made it: the approval must name exactly it. */
      seal: ReadonlyUint8Array;
      wallet?: string;
    }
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
  const [[global], [saleVault], ticket, [tokenAccount]] = await Promise.all([
    findGlobalPda({ programAddress }),
    findSaleVaultPda({ mint }, { programAddress }),
    findTicketAddress(mint, signer, programAddress),
    findAssociatedTokenPda({
      owner: signer,
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    }),
  ]);

  // The instruction of the program's that does it, with nothing beside it
  // but, for a deposit, the creation of the member's own token account and
  // the check of Bench's approval.
  let action;
  if (asked.action === "deposit") {
    if (instructions.length !== 3)
      throw wrong("it holds other instructions than the deposit");
    const [creation, check, deposit] = instructions;
    // The member's own token account of this token, paid by their own
    // wallet: [payer, the account, owner, mint, System Program, SPL Token],
    // the idempotent creation (1), which does nothing where it is there.
    const opens = [
      signer,
      tokenAccount,
      signer,
      mint,
      SYSTEM_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
    ];
    const named = (creation.accounts ?? []).map((meta) => meta.address);
    if (
      creation.programAddress !== ASSOCIATED_TOKEN_PROGRAM_ADDRESS ||
      !sameBytes(creation.data ?? new Uint8Array(), CREATE_IDEMPOTENT) ||
      named.length !== opens.length ||
      named.some((account, index) => account !== opens[index])
    )
      throw wrong(
        "it doesn't open your own token account of this token, paid by your wallet"
      );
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

  // The approval names this program, the member's wallet, this token and
  // exactly the seal this browser made: the order's level is the member's.
  // Its expiry and its key are the program's to check: a wrong one fails on
  // the chain, and moves nothing.
  if (asked.action === "deposit") {
    const message = approvalMessageOf(instructions[1].data ?? new Uint8Array());
    if (!message) throw wrong("its approval can't be read");
    const terms = readApprovalMessage(message);
    if (!terms || terms.programId !== programAddress)
      throw wrong("its approval isn't one of this program's deposit approvals");
    if (terms.wallet !== signer)
      throw wrong("its approval is for another wallet");
    if (terms.mint !== mint) throw wrong("its approval is for another token");
    if (!sameBytes(terms.seal, asked.seal))
      throw wrong("its approval seals another trust level than yours");
  }
  return signer;
}

/**
 * Signs with the member's Turnkey wallet, in this browser's signing session:
 * as `signer`, by default the transaction's one signer besides Bench's payer.
 */
async function signWithTurnkeySession(
  wire: string,
  signer: Address = memberSigner(wire)
): Promise<string> {
  const { signWithTurnkey } = await import("../turnkey/client");
  const signed = await signWithTurnkey(signer, getBase64Encoder().encode(wire));
  return getBase64Decoder().decode(signed);
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

/** What `prepareSignRelay` asks Bench to prepare, and what Bench's answer is held to. */
type Request = { body: Record<string, unknown>; asked: AskedAction };

async function prepareSignRelay(
  deps: TrustedSaleClientDeps,
  /** Worked out once "preparing" has begun. */
  request: () => Promise<Request>
): Promise<{ signature: string }> {
  const fetchImpl = deps.fetch ?? defaultFetch;
  const sign = deps.signTransaction ?? signWithTurnkeySession;
  deps.onStage?.("preparing");
  const { body, asked } = await request();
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

/** What the member typed in the level field, kept with the level so their own view shows it as typed. */
export type TypedLevel = { text: string; unit: AmountUnit };

/** The longest text a level is typed as that Bench is sent. */
export const TYPED_LEVEL_MAX_LENGTH = 32;

/** A deposit's order, beside its SOL. */
export type DepositOrder = {
  /** The trust level, in lamports: `NO_LIMIT` for none, otherwise at least 0.001 SOL (seal.ts: isSealableLevel). */
  level: bigint;
  /** What was typed for it; null for No limit, or where nothing was typed. */
  typed: TypedLevel | null;
  /**
   * The ticket's seal, where this deposit keeps the order's level as it
   * is: the seal made here must come out the same (the same level and the
   * same secret), or nothing is asked of Bench. So a level Bench showed
   * that isn't the one sealed is never sealed in its place.
   */
  keeps?: ReadonlyUint8Array;
};

/** A request this browser refuses before anything is asked of Bench. */
const badRequest = (why: string) =>
  new TrustedSaleRequestError("bad_request", why, 0);

/** The wallet didn't sign the order's secret, or signed something else. */
const secretNotSigned = () =>
  new TrustedSaleRequestError(
    "not_signed",
    "The wallet didn't sign the order's secret",
    0
  );

/**
 * The member's secret for `mint`'s sale: `wallet`'s signature of the
 * transaction that can never land, hashed (seal.ts). The same every time,
 * so a level kept keeps its seal.
 */
async function orderSecret(
  mint: Address,
  wallet: Address,
  sign: (wire: string) => Promise<string>
): Promise<Uint8Array> {
  const unsigned = getBase64Decoder().decode(secretTransaction(mint, wallet));
  let signed: ReadonlyUint8Array;
  try {
    signed = getBase64Encoder().encode(await sign(unsigned));
  } catch {
    throw secretNotSigned();
  }
  try {
    return await secretFromSigned(mint, wallet, signed);
  } catch {
    throw secretNotSigned();
  }
}

function isTypedLevel(typed: unknown): typed is TypedLevel {
  if (typeof typed !== "object" || typed === null) return false;
  const { text, unit } = typed as Record<string, unknown>;
  return (
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= TYPED_LEVEL_MAX_LENGTH &&
    (unit === "usd" || unit === "sol")
  );
}

/**
 * Deposits `lamports` (at least 0.001 SOL) into `mint`'s trusted sale, from
 * the member's own wallet (`wallet`, which the seal names), as an order of
 * `level`. 0 lamports seals the order the ticket holds anew with `level`: a
 * level change, for a ticket that holds SOL. Bench pays the fee and the
 * ticket's rent; the member's wallet pays the rent of their token account of
 * the token where the deposit opens it (decisions.ts says so beforehand).
 */
export function depositIntoTrustedSale(
  mint: string,
  lamports: bigint,
  options: DepositOrder & TrustedSaleClientDeps
): Promise<{ signature: string }> {
  const { level, typed, keeps, ...deps } = options;
  if (typeof lamports !== "bigint" || lamports < 0n)
    return Promise.reject(badRequest("Not an amount of lamports"));
  if (typeof level !== "bigint" || !isSealableLevel(level))
    return Promise.reject(badRequest("Not a trust level"));
  if (typed !== null && !isTypedLevel(typed))
    return Promise.reject(badRequest("Not a level as typed"));
  let token: Address;
  let wallet: Address;
  try {
    token = address(mint);
    wallet = address(deps.wallet ?? "");
  } catch {
    return Promise.reject(
      badRequest("The token and the wallet must be addresses")
    );
  }
  return prepareSignRelay(deps, async () => {
    const secret = await orderSecret(
      token,
      wallet,
      deps.signTransaction ?? ((wire) => signWithTurnkeySession(wire, wallet))
    );
    const seal = await sealOf(token, wallet, level, secret);
    if (keeps !== undefined && !sameBytes(seal, keeps))
      throw new TrustedSaleRequestError(
        "level_unconfirmed",
        "The level to keep isn't the one the order is sealed with",
        0
      );
    return {
      body: {
        action: "deposit",
        mint,
        lamports: lamports.toString(),
        level: level === NO_LIMIT ? "none" : level.toString(),
        secret: toHex(secret),
        typed,
      },
      asked: { action: "deposit", mint, lamports, seal },
    };
  });
}

/** Takes the member's whole deposit in `mint`'s trusted sale back. */
export function withdrawFromTrustedSale(
  mint: string,
  deps: TrustedSaleClientDeps = {}
): Promise<{ signature: string }> {
  return prepareSignRelay(deps, async () => ({
    body: { action: "withdraw", mint },
    asked: { action: "withdraw", mint },
  }));
}
