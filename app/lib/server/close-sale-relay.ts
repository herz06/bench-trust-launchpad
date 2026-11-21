import "server-only";
import {
  areV1ConfigsEqual,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  CLOSE_SALE_DISCRIMINATOR,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getGlobalDecoder,
  getGlobalSize,
  getPullKeysDecoder,
  getPullKeysSize,
  getTokenStateDecoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  PULL_KEYS_DISCRIMINATOR,
  SalePhase,
  TOKEN_STATE_DISCRIMINATOR,
  type TokenState,
} from "../../generated/bench";
import {
  buildCloseSaleTransaction,
  CLOSE_SALE_BUDGET,
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../close-sale/transactions";
import { closableFrom } from "../market/sale";
import type { MessageSigner } from "./bench-payer";
import { DLMM_LAUNCH_MIN_PAYER_LAMPORTS } from "./dlmm-launch-chain";
import { effectivePhase, LAUNCH_MIN_PAYER_LAMPORTS } from "./launch-chain";
import { decodeWireTransaction, malformedV1Message } from "./pull-key-relay";
import { EXPIRY_GRACE_MS, type PullSubmitter } from "./pull-submitter";
import {
  LAMPORTS_PER_SIGNATURE,
  type AccountReader,
  type ChainAccount,
} from "./token-chain";

/**
 * The owner closes their trusted sale with one signature
 * (docs/creator-withdrawal-model.md, Closing the trusted sale and Launch
 * reliability; docs/connections-and-approvals.md §7.1):
 *
 * - `prepareCloseSale` checks what the program will check, so the owner reads
 *   a clear refusal before signing, and that bench_payer can pay for the
 *   launch that follows. It builds the unsigned version 1 transaction
 *   `[close_sale]` on a recent blockhash: bench_payer is the fee payer, the
 *   owner's wallet the other signer. It simulates it and reserves nothing.
 *   The builder is browser-safe (../close-sale/transactions.ts): the owner's
 *   browser builds the same close from their own wallet and signs only that.
 * - The owner signs it in their browser with their Turnkey wallet.
 * - `relayCloseSale` trusts nothing from prepare. It builds the close again
 *   for the member's own wallet on the blockhash the message names, and takes
 *   only a message that is the same byte for byte, with the member's valid
 *   signature. It simulates the close as the member sent it, adds
 *   bench_payer's signature, and sends the same bytes every 2 seconds until
 *   they land or their blockhash runs out (pull-submitter.ts, its plain
 *   path); then it asks for the launch.
 *
 * A signed close can land only while its blockhash is valid, about a minute
 * after prepare, so nothing is kept. A close that ran out ("expired") can
 * never land, and the owner's browser prepares a new one and signs it,
 * without asking the owner again. So "ran out" takes two looks at the
 * blockhash, CLOSE_EXPIRY_GRACE_MS apart: a node of a pooled RPC that hasn't
 * seen the block behind a fresh blockhash yet answers "not valid" too, and a
 * close it misjudged could still land beside the new one (afterRunOut). Until 2026-11-15 the close ran on a
 * durable nonce, which stays valid until it is used, and Bench had to keep
 * every signed close and send it until it could no longer land.
 *
 * Asking about the same signed close again is always safe: bench_payer signs
 * the same message the same way (Ed25519), so it is the very same
 * transaction, which lands at most once. The owner's browser does that when
 * an answer is lost.
 *
 * Nothing here logs, and refusals name no wallet, member or token.
 */

/** The close's budget (../close-sale/transactions.ts), as the relay's caps. */
export {
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
};

/** The close's fee: two signatures, bench_payer's and the owner's. Prepare sets no priority fee. */
export const CLOSE_SALE_FEE_LAMPORTS = 2n * LAMPORTS_PER_SIGNATURE;

/**
 * What bench_payer must hold before an owner may close: the launch follows
 * within seconds and can't wait for a top-up. So it is what the launcher
 * itself asks for before it sends a launch (LAUNCH_MIN_PAYER_LAMPORTS: the
 * 0.05 SOL the launch lends DAMM v2's new accounts and gets back in part, and
 * what it costs in the end), and the close's own fee on top. A close that
 * passes here doesn't leave its launch waiting for SOL, unless other
 * launches spend it in between.
 */
export const MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE =
  LAUNCH_MIN_PAYER_LAMPORTS + CLOSE_SALE_FEE_LAMPORTS;

/**
 * The same for the AMM the global settings send new launches to
 * (`launchAmm`, as `set_launch_amm` set it): MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE
 * on DAMM v2, and on DLMM Pro what the launcher asks for before a DLMM Pro
 * launch (DLMM_LAUNCH_MIN_PAYER_LAMPORTS: the 0.05 SOL it lends DLMM Pro's
 * new accounts and gets back, and what it costs in the end), with the
 * close's fee on top. Any other value is read as DAMM v2, as before DLMM
 * Pro: no launch runs on it anyway.
 */
export function minBenchPayerLamportsToClose(launchAmm: number): bigint {
  return launchAmm === AMM_DLMM_PRO
    ? DLMM_LAUNCH_MIN_PAYER_LAMPORTS + CLOSE_SALE_FEE_LAMPORTS
    : MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE;
}

/** How long the relay's answer waits for the launch; a slower launch is reported as pending. */
export const LAUNCH_WAIT_MS = 30_000;

/**
 * Once a close's blockhash has run out without its landing being seen, the
 * token is read again this much later: a block may have taken the close just
 * before, and not every node of the RPC may have that block yet (as the
 * sender's own wait, pull-submitter.ts: EXPIRY_GRACE_MS).
 */
export const CLOSE_EXPIRY_GRACE_MS = EXPIRY_GRACE_MS;

/** The signed-in member, from Bench's session. */
export type CloseSaleMember = { id: string };

/** What the launch that follows a close came to. */
export type LaunchOutcome = "launched" | "pending" | "failed";

/** Reads the chain at "confirmed" (token-chain.ts: createAccountReader). */
export type CloseSaleAccounts = AccountReader;

/** The RPC calls a close makes besides sending it; tests replace them. */
export type CloseSaleRpc = {
  /** A recent blockhash, at "confirmed". */
  latestBlockhash(): Promise<{
    blockhash: string;
    lastValidBlockHeight: bigint;
  }>;
  /**
   * Without signature checks: prepare simulates the unsigned close, the relay
   * the one only the member has signed. At "confirmed". Prepare's runs on the
   * node's own latest blockhash (`replaceRecentBlockhash`): it only checks
   * that the close would pass, and a node of a pooled RPC that hasn't seen
   * the blockhash prepare just got would answer BlockhashNotFound.
   */
  simulate(
    transaction: Base64EncodedWireTransaction,
    options?: { replaceRecentBlockhash?: boolean }
  ): Promise<{
    err: unknown;
    logs: readonly string[] | null;
  }>;
  /** Whether a transaction with this blockhash can still land, at "confirmed". */
  blockhashValid(blockhash: Blockhash): Promise<boolean>;
};

export type CloseSaleDependencies = {
  accounts: CloseSaleAccounts;
  /** The member's own wallet, decrypted from their row (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Rate limit per member (close-sale-runtime.ts). */
  allow?(memberId: string): boolean;
  /**
   * One relayed close per member at a time (close-sale-runtime.ts): `begin`
   * answers false while an earlier one of theirs hasn't ended, and `end`
   * releases it. Asked before the rate limit: the owner's browser asks about
   * its close again while an earlier request is still sending it, and those
   * questions mustn't use the limit up. Two closes relayed at once could both
   * pass the same simulation, and one would land refused at Bench's fee.
   */
  inFlight?: {
    begin(memberId: string): boolean;
    end(memberId: string): void;
  };
  /** Fee payer of every close; signs in the relay only, after the simulation. */
  benchPayer: MessageSigner;
  rpc: CloseSaleRpc;
  /**
   * Hands a signed close to the cluster and follows it until it has landed or
   * its blockhash has run out: the same bytes again every 2 seconds, read
   * back from the chain (pull-submitter.ts: createRpcPullSubmitter, the plain
   * path, which has nothing of a pull's about it).
   */
  sender: PullSubmitter;
  /**
   * Launches the token whose sale just closed (the launcher). The relay
   * reports its outcome and never fails on it: the close has landed, and the
   * settle job launches whatever is still closed. It is asked on every
   * request that finds the sale closed, also by requests posted at once (the
   * owner's browser asking again, or another close of the owner's), so it
   * must take that: the route's runs one follow-up per token at a time
   * (close-sale-runtime.ts: createCloseFollowUp).
   */
  launch(token: { owner: Address; mint: Address }): Promise<LaunchOutcome>;
  /** Unix seconds; tests inject. */
  now?: () => bigint;
  programAddress?: Address;
  /** Tests shorten the waits. */
  timing?: {
    launchWaitMs?: number;
    expiryGraceMs?: number;
    sleep?(ms: number): Promise<void>;
  };
};

export type CloseSaleErrorCode =
  | "signed_out"
  | "rate_limited"
  /** A relayed close of this member's hasn't ended yet: ask again with the same close in a few seconds. */
  | "close_pending"
  | "no_wallet"
  /** The member has no token on-chain: it opens with their first connection. */
  | "no_token"
  | "launches_not_open"
  /** Closed already (the launch follows), or live. */
  | "sale_not_open"
  /** A lapse reopened the sale less than a day ago: depositors get that day. */
  | "reopened"
  | "empty_sale"
  | "no_pull_key"
  /** bench_payer holds too little for the launch that follows. */
  | "payer_low"
  | "bad_transaction"
  | "not_own_wallet"
  /** The close's blockhash ran out before it landed: it can never land. Prepare it again. */
  | "expired"
  | "simulation_failed"
  /** The close landed, and the program refused it. */
  | "close_failed"
  | "send_failed";

/** HTTP statuses for the routes. */
export const CLOSE_SALE_STATUS: Record<CloseSaleErrorCode, number> = {
  signed_out: 401,
  rate_limited: 429,
  close_pending: 409,
  no_wallet: 403,
  no_token: 404,
  launches_not_open: 409,
  sale_not_open: 409,
  reopened: 409,
  empty_sale: 409,
  no_pull_key: 409,
  payer_low: 503,
  bad_transaction: 400,
  not_own_wallet: 403,
  expired: 409,
  simulation_failed: 422,
  close_failed: 409,
  send_failed: 502,
};

/** The refusals that mean "this signed close can never land: prepare a new one". */
export const PREPARE_AGAIN_CODES: readonly CloseSaleErrorCode[] = ["expired"];

export class CloseSaleError extends Error {
  readonly status: number;
  constructor(
    readonly code: CloseSaleErrorCode,
    message: string,
    readonly logs?: readonly string[]
  ) {
    super(message);
    this.name = "CloseSaleError";
    this.status = CLOSE_SALE_STATUS[code];
  }
}

export type CloseSaleResult =
  /** The sale is closed. `signature` is this close's, when it is known to be the one that landed. */
  | { status: "closed"; signature?: Signature; launch: LaunchOutcome }
  /**
   * What became of the close isn't known yet: it was sent and the RPC
   * stopped answering before it was seen to land (`signature` is this
   * close's), or one look said its blockhash ran out and the next didn't. It
   * may still land until its blockhash runs out. Asked again with the same
   * close, the relay says what became of it.
   */
  | { status: "pending"; signature?: Signature };

const badTransaction = (message: string) =>
  new CloseSaleError("bad_transaction", message);

const closeFailed = () =>
  new CloseSaleError(
    "close_failed",
    "The close was refused on-chain and nothing changed; try again"
  );

const expired = () =>
  new CloseSaleError(
    "expired",
    "The close's blockhash ran out before it landed, so it can't land any more; prepare it again"
  );

const nowSeconds = (deps: { now?: () => bigint }) =>
  deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The error an RPC answers for a transaction whose blockhash it doesn't know (any more). */
const BLOCKHASH_NOT_FOUND = "BlockhashNotFound";

/** The error a simulation answers for a transaction that has landed already, refused or not. */
const ALREADY_PROCESSED = "AlreadyProcessed";

// ---------------------------------------------------------------- the chain

/** The program owns it, it has the account's size, and its discriminator. */
function isProgramAccount(
  account: ChainAccount | null,
  programAddress: Address,
  size: number,
  discriminator: ReadonlyUint8Array
): account is ChainAccount {
  return (
    account !== null &&
    account.owner === programAddress &&
    account.data.length === size &&
    discriminator.every((byte, i) => account.data[i] === byte)
  );
}

type OwnToken = { address: Address; state: TokenState };

/** Reads `account`, found at `wallet`'s token state address, as that wallet's token. */
function decodeOwnToken(
  account: ChainAccount | null,
  address: Address,
  wallet: Address,
  programAddress: Address
): OwnToken | null {
  if (
    !isProgramAccount(
      account,
      programAddress,
      getTokenStateSize(),
      TOKEN_STATE_DISCRIMINATOR
    )
  )
    return null;
  const state = getTokenStateDecoder().decode(account.data);
  return state.owner === wallet ? { address, state } : null;
}

/** The token of `wallet` as the chain has it now; null if the wallet has none. */
async function readOwnToken(
  deps: Pick<CloseSaleDependencies, "accounts">,
  wallet: Address,
  programAddress: Address
): Promise<OwnToken | null> {
  const [address] = await findTokenStatePda(
    { owner: wallet },
    { programAddress }
  );
  return decodeOwnToken(
    await deps.accounts.getAccount(address),
    address,
    wallet,
    programAddress
  );
}

/** The same, where a failed read is no answer: undefined. */
const readOwnTokenIfAnswered = (
  deps: Pick<CloseSaleDependencies, "accounts">,
  wallet: Address,
  programAddress: Address
): Promise<OwnToken | null | undefined> =>
  readOwnToken(deps, wallet, programAddress).catch(() => undefined);

/** Closed (and not lapsed) or live: a close has nothing left to do. */
const isClosed = (token: OwnToken, deps: { now?: () => bigint }) =>
  effectivePhase(token.state, nowSeconds(deps)) !== SalePhase.Open;

/** Prepare's refusal for a sale that `isClosed`. */
const saleNotOpen = (token: OwnToken) =>
  new CloseSaleError(
    "sale_not_open",
    token.state.phase === SalePhase.Live
      ? "Your token is already live"
      : "Your trusted sale is already closed; its launch follows"
  );

/**
 * What `close_sale` checks besides the phase (close_sale.rs), so the member
 * reads a clear refusal instead of a failed transaction, and Bench's own
 * rule: bench_payer can pay for the launch that follows. One read for the
 * global settings, the owner's pull keys and bench_payer.
 */
async function checkClosePreconditions(
  wallet: Address,
  token: OwnToken,
  deps: Pick<CloseSaleDependencies, "accounts" | "benchPayer" | "now">,
  programAddress: Address
): Promise<void> {
  // A sale a lapse reopened closes again only a day later (close_sale.rs,
  // `TokenState::may_close`; step 10, part 6): depositors get that day.
  const closable = closableFrom(token.state);
  if (closable > nowSeconds(deps))
    throw new CloseSaleError(
      "reopened",
      "Your sale opened again less than a day ago: depositors get that day to take their SOL back, and you can close it once it is over"
    );
  const [globalAddress] = await findGlobalPda({ programAddress });
  const [pullKeysAddress] = await findPullKeysPda(
    { owner: wallet },
    { programAddress }
  );
  const [global = null, pullKeys = null, payer = null] =
    await deps.accounts.getAccounts([
      globalAddress,
      pullKeysAddress,
      deps.benchPayer.address,
    ]);
  const settings = isProgramAccount(
    global,
    programAddress,
    getGlobalSize(),
    GLOBAL_DISCRIMINATOR
  )
    ? getGlobalDecoder().decode(global.data)
    : null;
  if (!settings?.launchesOpen)
    throw new CloseSaleError(
      "launches_not_open",
      "Launches aren't open yet, so no trusted sale can close"
    );
  if (token.state.presaleTotal === 0n)
    throw new CloseSaleError(
      "empty_sale",
      "Your trusted sale holds no deposits; it can close once it does"
    );
  if (
    !isProgramAccount(
      pullKeys,
      programAddress,
      getPullKeysSize(),
      PULL_KEYS_DISCRIMINATOR
    ) ||
    getPullKeysDecoder().decode(pullKeys.data).owner !== wallet
  )
    throw new CloseSaleError(
      "no_pull_key",
      "Register your passkey first: no token goes live without one"
    );
  // The launch that follows goes to the AMM the settings name now.
  if (
    (payer?.lamports ?? 0n) < minBenchPayerLamportsToClose(settings.launchAmm)
  )
    throw new CloseSaleError(
      "payer_low",
      "Bench can't pay for launches right now; try again later"
    );
}

// ---------------------------------------------------------------- the transaction

/** Refuses a budget that's missing, over the caps, or asks for more heap. */
function checkBudget(
  config: V1TransactionConfig | undefined
): V1TransactionConfig {
  const {
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    priorityFeeLamports,
    heapSize,
  } = config ?? {};
  if (!computeUnitLimit || computeUnitLimit > CLOSE_SALE_COMPUTE_UNIT_LIMIT)
    throw badTransaction(
      `The transaction must set a compute unit limit of at most ${CLOSE_SALE_COMPUTE_UNIT_LIMIT}`
    );
  if (
    !loadedAccountsDataSizeLimit ||
    loadedAccountsDataSizeLimit > CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT
  )
    throw badTransaction(
      `The transaction must set a loaded accounts data size limit of at most ${CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT} bytes`
    );
  // Bench pays the fee, and its pages set no priority fee: a member's own
  // client can't make Bench pay one (decided 2026-11-13, step 10).
  if (priorityFeeLamports !== undefined)
    throw badTransaction(
      "Bench pays this transaction's fee, so it carries no priority fee"
    );
  if (heapSize !== undefined)
    throw badTransaction("A close doesn't need a larger heap");
  return config ?? {};
}

/**
 * Checks that `transaction` is exactly the close Bench prepares for the
 * member's own wallet:
 * - a version 1 message a cluster can read as kit does (malformedV1Message),
 *   paid by bench_payer, stating exactly the close's budget
 *   (CLOSE_SALE_BUDGET: no priority fee);
 * - exactly one instruction, `close_sale` with the member's wallet as owner;
 * - and nothing else: the message must be, byte for byte, the one Bench
 *   builds from those parts on the blockhash the message names, which
 *   settles every account, role and order (the token state and pull keys
 *   derived from the wallet included). A durable nonce can't pass: it needs
 *   an instruction before the close.
 * Returns the blockhash the transaction is valid for.
 */
async function checkCloseSaleTransaction(
  transaction: Transaction,
  expected: { wallet: Address; benchPayer: Address; programAddress: Address }
): Promise<{ blockhash: Blockhash }> {
  const { wallet, benchPayer, programAddress } = expected;
  let compiled;
  try {
    compiled = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    );
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  if (
    !sameBytes(
      getCompiledTransactionMessageEncoder().encode(compiled),
      transaction.messageBytes
    )
  )
    throw badTransaction("The transaction message has unexpected bytes");
  if (compiled.version !== 1)
    throw badTransaction("Only version 1 transactions are relayed");
  const malformed = malformedV1Message(compiled);
  if (malformed) throw badTransaction(malformed);
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  if (compiled.staticAccounts[0] !== benchPayer)
    throw badTransaction("The fee payer must be Bench's payer");
  // Within the caps, and then exactly the budget Bench's own page states
  // (CLOSE_SALE_BUDGET): Bench pays the close, so a member's own client
  // can't make it pay a priority fee.
  const config = checkBudget(message.config);
  if (!areV1ConfigsEqual(config, CLOSE_SALE_BUDGET))
    throw badTransaction(
      "A close states the budget Bench prepares it with, and no priority fee"
    );

  const instructions = message.instructions;
  if (instructions.length !== 1)
    throw badTransaction("A close is exactly close_sale, and nothing else");
  const [close] = instructions;
  if (
    close.programAddress !== programAddress ||
    !sameBytes(close.data ?? new Uint8Array(), CLOSE_SALE_DISCRIMINATOR)
  )
    throw badTransaction("The instruction must be close_sale");
  const named = (close.accounts ?? []).map((meta) => meta.address);
  if (named.length !== 4)
    throw badTransaction("The close_sale instruction has unexpected accounts");
  if (named[0] !== wallet)
    throw new CloseSaleError(
      "not_own_wallet",
      "You can only close your own trusted sale"
    );

  const blockhash = compiled.lifetimeToken as string as Blockhash;
  const prepared = await buildCloseSaleTransaction({
    benchPayer,
    owner: wallet,
    // Not part of the message: it only tells a client when to give up.
    lifetime: { blockhash, lastValidBlockHeight: 0n },
    config: CLOSE_SALE_BUDGET,
    programAddress,
  });
  if (!sameBytes(prepared.messageBytes, transaction.messageBytes))
    throw badTransaction("The transaction isn't the close Bench prepared");
  return { blockhash };
}

/** The member's own signature, made in their browser; bench_payer's slot still empty. */
async function checkMemberSignature(
  transaction: Transaction,
  wallet: Address,
  benchPayer: Address
): Promise<void> {
  for (const [slot, value] of Object.entries(transaction.signatures)) {
    if (slot !== wallet && slot !== benchPayer)
      throw badTransaction("The transaction has unexpected signers");
    if (slot === benchPayer && value !== null)
      throw badTransaction("Bench's payer's signature slot must be empty");
  }
  const sent = transaction.signatures[wallet];
  let valid = false;
  try {
    valid =
      !!sent &&
      (await verifySignature(
        await getPublicKeyFromAddress(wallet),
        sent as SignatureBytes,
        transaction.messageBytes
      ));
  } catch {
    valid = false;
  }
  if (!valid) throw badTransaction("Your signature is missing or invalid");
}

// ---------------------------------------------------------------- prepare

async function ownWallet(
  member: CloseSaleMember | null,
  deps: Pick<CloseSaleDependencies, "allow" | "memberWallet">
): Promise<Address> {
  if (!member) throw new CloseSaleError("signed_out", "Sign in first");
  if (deps.allow && !deps.allow(member.id))
    throw new CloseSaleError(
      "rate_limited",
      "Too many requests; try again in a few minutes"
    );
  const wallet = await deps.memberWallet(member.id);
  if (!wallet)
    throw new CloseSaleError("no_wallet", "Your wallet can't be read");
  return wallet;
}

/**
 * Builds the unsigned close for the signed-in member's own token: the
 * program's preconditions and bench_payer's balance first, then
 * `[close_sale]` on a recent blockhash, simulated. Returns base64 wire bytes
 * with empty signatures. Nothing is reserved or stored.
 */
export async function prepareCloseSale(
  member: CloseSaleMember | null,
  deps: CloseSaleDependencies
): Promise<{ transaction: string }> {
  const wallet = await ownWallet(member, deps);
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const benchPayer = deps.benchPayer.address;

  const token = await readOwnToken(deps, wallet, programAddress);
  if (!token)
    throw new CloseSaleError(
      "no_token",
      "You have no token yet: it opens with your first connection"
    );
  if (isClosed(token, deps)) throw saleNotOpen(token);
  await checkClosePreconditions(wallet, token, deps, programAddress);

  let lifetime;
  try {
    lifetime = await deps.rpc.latestBlockhash();
  } catch {
    throw new CloseSaleError(
      "send_failed",
      "The RPC didn't answer with a blockhash"
    );
  }
  const transaction = getBase64EncodedWireTransaction(
    await buildCloseSaleTransaction({
      benchPayer,
      owner: wallet,
      lifetime: {
        blockhash: lifetime.blockhash as Blockhash,
        lastValidBlockHeight: lifetime.lastValidBlockHeight,
      },
      config: CLOSE_SALE_BUDGET,
      programAddress,
    })
  );
  let simulation;
  try {
    simulation = await deps.rpc.simulate(transaction, {
      replaceRecentBlockhash: true,
    });
  } catch {
    throw new CloseSaleError(
      "send_failed",
      "The RPC didn't answer the simulation"
    );
  }
  if (simulation.err) {
    // Another close of the owner's may have landed a moment ago.
    const now = await readOwnTokenIfAnswered(deps, wallet, programAddress);
    if (now && isClosed(now, deps)) throw saleNotOpen(now);
    throw new CloseSaleError(
      "simulation_failed",
      "The close failed in simulation",
      simulation.logs ?? undefined
    );
  }
  return { transaction };
}

// ---------------------------------------------------------------- the relay

/**
 * Asks for the launch and reports what it came to. Never throws and never
 * waits longer than `launchWaitMs`: the close has landed either way.
 */
async function launchAfterClose(
  token: OwnToken,
  deps: Pick<CloseSaleDependencies, "launch" | "timing">
): Promise<LaunchOutcome> {
  const launch = (async () =>
    deps.launch({ owner: token.state.owner, mint: token.state.mint }))().then(
    (outcome): LaunchOutcome =>
      outcome === "launched" || outcome === "pending" ? outcome : "failed",
    (): LaunchOutcome => "failed"
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<LaunchOutcome>((resolve) => {
    timer = setTimeout(
      () => resolve("pending"),
      deps.timing?.launchWaitMs ?? LAUNCH_WAIT_MS
    );
  });
  try {
    return await Promise.race([launch, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The answer once the sale is closed: a token that was live already has
 * launched; any other is launched now.
 */
async function closedResult(
  token: OwnToken,
  signature: Signature | undefined,
  deps: Pick<CloseSaleDependencies, "launch" | "timing">
): Promise<CloseSaleResult> {
  const launch =
    token.state.phase === SalePhase.Live
      ? "launched"
      : await launchAfterClose(token, deps);
  return { status: "closed", ...(signature ? { signature } : {}), launch };
}

/**
 * The answer for a close whose blockhash one look said had run out, without
 * its landing being seen. One look isn't enough: a block may have taken the
 * close in the last moment, and a node of a pooled RPC that hasn't seen the
 * block behind a fresh blockhash yet answers "not valid" too. So
 * CLOSE_EXPIRY_GRACE_MS after the first look (`wait`, where nobody has waited
 * since it; the sender has), the token is read and the blockhash looked at
 * again:
 * - closed by then, by this close or another: "closed";
 * - the blockhash still not valid: `expired`, this close never landed and
 *   never will, and the owner's browser prepares a new one;
 * - valid after all, or no answer: "pending" (`signature` where it was sent),
 *   and the owner's browser asks again with the same close.
 */
async function afterRunOut(
  wallet: Address,
  blockhash: Blockhash,
  deps: CloseSaleDependencies,
  programAddress: Address,
  { wait, signature }: { wait: boolean; signature?: Signature }
): Promise<CloseSaleResult> {
  if (wait)
    await (deps.timing?.sleep ?? defaultSleep)(
      deps.timing?.expiryGraceMs ?? CLOSE_EXPIRY_GRACE_MS
    );
  const token = await readOwnTokenIfAnswered(deps, wallet, programAddress);
  if (token === undefined)
    throw new CloseSaleError("send_failed", "The chain couldn't be read");
  if (token && isClosed(token, deps))
    return await closedResult(token, undefined, deps);
  const valid = await deps.rpc.blockhashValid(blockhash).catch(() => null);
  if (valid === false) throw expired();
  return { status: "pending", ...(signature ? { signature } : {}) };
}

/**
 * Relays the member's signed close. It checks everything again, trusting
 * nothing from prepare:
 * - v1, fee payer bench_payer, exactly the close's budget;
 * - exactly `close_sale`, byte for byte the message Bench builds for the
 *   member's own wallet on the blockhash the message names;
 * - the member's signature valid, bench_payer's slot empty;
 * - the program's preconditions and bench_payer's balance.
 * Then it simulates, adds bench_payer's signature and sends until the close
 * lands or its blockhash runs out; then it asks for the launch.
 *
 * One relayed close per member at a time (`deps.inFlight`): one asked for
 * meanwhile is refused as "close_pending" before anything is read.
 *
 * Idempotent: once the sale is closed or live it answers "closed" (and asks
 * for the launch of a closed one) without signing anything, and a close
 * whose blockhash has run out is answered "closed" or "expired" without
 * signing anything. So the owner's browser may ask about the same close as
 * often as it needs to.
 */
export async function relayCloseSale(
  member: CloseSaleMember | null,
  transaction: string,
  deps: CloseSaleDependencies
): Promise<CloseSaleResult> {
  if (!member) throw new CloseSaleError("signed_out", "Sign in first");
  if (deps.inFlight && !deps.inFlight.begin(member.id))
    throw new CloseSaleError(
      "close_pending",
      "A close of yours is still on its way; ask again in a few seconds"
    );
  try {
    return await relayOwnClose(member, transaction, deps);
  } finally {
    deps.inFlight?.end(member.id);
  }
}

/** The relay itself, for the signed-in member (relayCloseSale). */
async function relayOwnClose(
  member: CloseSaleMember,
  transaction: string,
  deps: CloseSaleDependencies
): Promise<CloseSaleResult> {
  const wallet = await ownWallet(member, deps);
  let decoded: Transaction;
  try {
    decoded = decodeWireTransaction(transaction);
  } catch (error) {
    throw badTransaction(
      error instanceof Error ? error.message : "The transaction can't be read"
    );
  }
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const benchPayer = deps.benchPayer.address;
  const { blockhash } = await checkCloseSaleTransaction(decoded, {
    wallet,
    benchPayer,
    programAddress,
  });
  await checkMemberSignature(decoded, wallet, benchPayer);

  const token = await readOwnToken(deps, wallet, programAddress);
  if (!token) throw new CloseSaleError("no_token", "You have no token yet");
  // Closed already: by this close, asked about again, or by another one.
  // Nothing is signed; the launch follows.
  if (isClosed(token, deps)) return await closedResult(token, undefined, deps);
  // A close whose blockhash has run out can never land: nothing is signed,
  // and Bench says what became of it. An RPC that doesn't answer leaves it
  // to the simulation below.
  const valid = await deps.rpc.blockhashValid(blockhash).catch(() => null);
  if (valid === false)
    return await afterRunOut(wallet, blockhash, deps, programAddress, {
      wait: true,
    });

  await checkClosePreconditions(wallet, token, deps, programAddress);

  // Simulated as the member sent it: bench_payer signs only what passed, and
  // no RPC holds a fully signed close that Bench decided not to send.
  let simulation;
  try {
    simulation = await deps.rpc.simulate(
      getBase64EncodedWireTransaction(decoded)
    );
  } catch {
    throw new CloseSaleError(
      "send_failed",
      "The RPC didn't answer the simulation"
    );
  }
  if (simulation.err) {
    // Another close may have landed a moment ago, or the blockhash run out.
    const now = await readOwnTokenIfAnswered(deps, wallet, programAddress);
    if (now && isClosed(now, deps))
      return await closedResult(now, undefined, deps);
    // A look like any other: the simulation's node may be behind too.
    if (simulation.err === BLOCKHASH_NOT_FOUND)
      return await afterRunOut(wallet, blockhash, deps, programAddress, {
        wait: true,
      });
    // This very close landed already, and the answer about it was lost: a
    // close that landed refused leaves the sale open. A moment later the
    // token says which, also where the RPC's node was behind.
    if (simulation.err === ALREADY_PROCESSED) {
      await (deps.timing?.sleep ?? defaultSleep)(
        deps.timing?.expiryGraceMs ?? CLOSE_EXPIRY_GRACE_MS
      );
      const later = await readOwnTokenIfAnswered(deps, wallet, programAddress);
      if (later === undefined)
        throw new CloseSaleError("send_failed", "The chain couldn't be read");
      if (later && isClosed(later, deps))
        return await closedResult(later, undefined, deps);
      throw closeFailed();
    }
    throw new CloseSaleError(
      "simulation_failed",
      "The close failed in simulation",
      simulation.logs ?? undefined
    );
  }

  const payerSignature = await deps.benchPayer.sign(
    new Uint8Array(decoded.messageBytes)
  );
  // Checked here, since no RPC verifies it before the send: a close with a
  // bad signature would be sent until its blockhash ran out, for nothing.
  if (
    !(await verifySignature(
      await getPublicKeyFromAddress(benchPayer),
      payerSignature,
      decoded.messageBytes
    ))
  )
    throw new CloseSaleError("send_failed", "Bench's payer couldn't sign");
  const signed: Transaction = {
    ...decoded,
    signatures: { ...decoded.signatures, [benchPayer]: payerSignature },
  };
  const signature = getSignatureFromTransaction(signed);

  const outcome = await deps.sender.submit({
    wire: getBase64EncodedWireTransaction(signed),
    signature,
    blockhash,
  });
  if (outcome.status === "landed")
    return await closedResult(token, signature, deps);
  if (outcome.status === "expired")
    // The sender looked at the blockhash and waited the grace already: the
    // token and a second look say the rest.
    return await afterRunOut(wallet, blockhash, deps, programAddress, {
      wait: false,
      signature,
    });
  // Landed and refused, or not seen to land while the RPC stopped answering:
  // another close of the owner's may have got there first.
  const now = await readOwnTokenIfAnswered(deps, wallet, programAddress);
  if (now && isClosed(now, deps))
    return await closedResult(now, undefined, deps);
  if (outcome.status === "landed-with-error") throw closeFailed();
  // It may still land until its blockhash runs out. Asked again with the
  // same close, the relay says what became of it.
  return { status: "pending", signature };
}
