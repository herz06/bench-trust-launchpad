import "server-only";
import {
  appendTransactionMessageInstruction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  isAdvanceNonceAccountInstruction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingDurableNonce,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Nonce,
  type ReadonlyUint8Array,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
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
import type { MessageSigner } from "./bench-payer";
import {
  closeNonceAddresses,
  decodeNonceAccount,
  listCloseNonces,
  RECENT_BLOCKHASHES_SYSVAR_ADDRESS,
  type AccountsReader,
  type NonceAccount,
} from "./close-nonces";
import {
  buildCloseSaleInstruction,
  effectivePhase,
  LAUNCH_MIN_PAYER_LAMPORTS,
} from "./launch-chain";
import type {
  PendingClose,
  PendingCloseClaim,
  PendingCloseStore,
} from "./pending-closes";
import {
  decodeWireTransaction,
  MAX_PRIORITY_FEE_LAMPORTS,
  SYSTEM_PROGRAM_ADDRESS,
} from "./pull-key-relay";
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
 *   launch that follows. It picks a free nonce account and builds the
 *   unsigned version 1 transaction `[AdvanceNonceAccount, close_sale]`:
 *   bench_payer is the fee payer and the nonce's authority, the owner's
 *   wallet the other signer, and the durable nonce stands where a blockhash
 *   would. It reserves nothing.
 * - The owner signs it in their browser with their Turnkey wallet.
 * - `relayCloseSale` trusts nothing from prepare. It checks the exact
 *   message, for the member's own wallet, on one of Bench's nonce accounts at
 *   its current value, within the budget, with the member's valid signature.
 *   Then it simulates, adds bench_payer's signature, claims the nonce account
 *   in `pending_closes`, and sends the same bytes again and again until they
 *   land; then it asks for the launch. If they haven't landed in time, the
 *   row stays and the settle job goes on (`resendPendingCloses`).
 *
 * A durable transaction stays valid until its nonce advances. So bench_payer
 * signs only a close that just passed simulation, the signed bytes leave the
 * server only to be sent, and a row goes only when its close can never land
 * again: its signature is confirmed, or its nonce has moved on. A close that
 * another one got ahead of is no exception. Forgotten, it would stay valid,
 * and could close the sale once more after a lapse; so Bench sends it until
 * the program has refused it, which uses up its nonce.
 *
 * Nothing here logs, and refusals name no wallet, member or token.
 */

/**
 * The close's budget, stated in its v1 message config (on v1 an unset limit
 * means zero). `close_sale` used 9,006 compute units in the program's tests
 * (LiteSVM, 2026-11-09) and AdvanceNonceAccount adds the System Program's
 * 150; the limit leaves about three times that. Loaded account data is
 * Bench's program (about 0.65 MB after step 5) and a few small accounts.
 */
export const CLOSE_SALE_COMPUTE_UNIT_LIMIT = 30_000;
export const CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 2 * 1024 * 1024;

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

/** The relay sends the signed close again, and looks whether it landed, this often. */
export const CLOSE_RESEND_INTERVAL_MS = 2_000;
/** After this long without a landing the relay answers "pending"; the settle job goes on. */
export const CLOSE_CONFIRM_TIMEOUT_MS = 45_000;
/** How long the relay's answer waits for the launch; a slower launch is reported as pending. */
export const LAUNCH_WAIT_MS = 30_000;

/** The signed-in member, from Bench's session. */
export type CloseSaleMember = { id: string };

/** What the launch that follows a close came to. */
export type LaunchOutcome = "launched" | "pending" | "failed";

/**
 * Reads the chain at "confirmed": one account (token-chain.ts:
 * createAccountReader), or several in one request, which shows them at one
 * and the same moment (close-nonces.ts: createAccountsReader).
 */
export type CloseSaleAccounts = AccountReader & AccountsReader;

/** The RPC calls a close makes; tests replace them. */
export type CloseSaleRpc = {
  /**
   * Without signature checks: prepare simulates the unsigned close, the relay
   * the one only the member has signed. At "confirmed".
   */
  simulate(transaction: Base64EncodedWireTransaction): Promise<{
    err: unknown;
    logs: readonly string[] | null;
  }>;
  /** skipPreflight: simulated just before, and the same bytes are sent many times. */
  send(transaction: Base64EncodedWireTransaction): Promise<void>;
  /**
   * null while the cluster doesn't know the signature. `searchHistory` looks
   * beyond the recent slots too, for a close that was sent long ago.
   */
  signatureStatus(
    signature: Signature,
    searchHistory: boolean
  ): Promise<{ confirmed: boolean; err: unknown } | null>;
};

export type CloseSaleDependencies = {
  accounts: CloseSaleAccounts;
  /** The member's own wallet, decrypted from their row (wallets.ts). */
  memberWallet(memberId: string): Promise<Address | null>;
  /** Rate limit per member (close-sale-runtime.ts). */
  allow?(memberId: string): boolean;
  /** Fee payer and nonce authority of every close; signs in the relay only. */
  benchPayer: MessageSigner;
  rpc: CloseSaleRpc;
  /** The `pending_closes` table (pending-closes.ts). */
  pending: PendingCloseStore;
  /**
   * Launches the token whose sale just closed (the launcher). The relay
   * reports its outcome and never fails on it: the close has landed, and the
   * settle job launches whatever is still closed. It may be asked twice for
   * one token (the same close relayed twice), so it must take that.
   */
  launch(token: { owner: Address; mint: Address }): Promise<LaunchOutcome>;
  /** Unix seconds; tests inject. */
  now?: () => bigint;
  programAddress?: Address;
  /** Picks one of `count` free nonce accounts; at random by default. */
  pick?(count: number): number;
  /** Tests shorten the waits. */
  timing?: {
    resendIntervalMs?: number;
    confirmTimeoutMs?: number;
    launchWaitMs?: number;
    sleep?(ms: number): Promise<void>;
    /** Milliseconds. */
    clock?(): number;
  };
};

export type CloseSaleErrorCode =
  | "signed_out"
  | "rate_limited"
  | "no_wallet"
  /** The member has no token on-chain: it opens with their first connection. */
  | "no_token"
  | "launches_not_open"
  /** Closed already (the launch follows), or live. */
  | "sale_not_open"
  | "empty_sale"
  | "no_pull_key"
  /** A close of this member's is still on its way. */
  | "close_pending"
  /** bench_payer holds too little for the launch that follows. */
  | "payer_low"
  | "no_free_nonce"
  | "bad_transaction"
  | "not_own_wallet"
  /** Another close holds the nonce account: prepare again. */
  | "nonce_taken"
  /** The nonce has moved on since prepare: prepare again. */
  | "stale_nonce"
  | "simulation_failed"
  /** The close landed, and the program refused it. */
  | "close_failed"
  | "send_failed";

/** HTTP statuses for the routes. */
export const CLOSE_SALE_STATUS: Record<CloseSaleErrorCode, number> = {
  signed_out: 401,
  rate_limited: 429,
  no_wallet: 403,
  no_token: 404,
  launches_not_open: 409,
  sale_not_open: 409,
  empty_sale: 409,
  no_pull_key: 409,
  close_pending: 409,
  payer_low: 503,
  no_free_nonce: 503,
  bad_transaction: 400,
  not_own_wallet: 403,
  nonce_taken: 409,
  stale_nonce: 409,
  simulation_failed: 422,
  close_failed: 409,
  send_failed: 502,
};

/** The refusals that mean "this signed close can't land: prepare a new one". */
export const PREPARE_AGAIN_CODES: readonly CloseSaleErrorCode[] = [
  "nonce_taken",
  "stale_nonce",
];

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
  /** Sent, not landed yet: Bench keeps sending it. */
  | { status: "pending"; signature: Signature };

const badTransaction = (message: string) =>
  new CloseSaleError("bad_transaction", message);

const nonceTaken = () =>
  new CloseSaleError(
    "nonce_taken",
    "Another close took this nonce; prepare the close again"
  );

const staleNonce = () =>
  new CloseSaleError(
    "stale_nonce",
    "The nonce has moved on, so this close can't land; prepare it again"
  );

const nowSeconds = (deps: { now?: () => bigint }) =>
  deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** AdvanceNonceAccount's data: the System Program's instruction 4, a u32. */
const ADVANCE_NONCE_ACCOUNT_DATA = new Uint8Array([4, 0, 0, 0]);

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

/**
 * A close's nonce account and its owner's token, in one read: one moment of
 * the chain. A landing advances the nonce and closes the sale at once, so it
 * shows in both or in neither.
 */
async function readCloseState(
  deps: Pick<CloseSaleDependencies, "accounts">,
  close: { nonceAccount: Address; owner: Address },
  programAddress: Address
): Promise<{ nonce: NonceAccount | null; token: OwnToken | null }> {
  const [tokenAddress] = await findTokenStatePda(
    { owner: close.owner },
    { programAddress }
  );
  const [nonce, token] = await deps.accounts.getAccounts([
    close.nonceAccount,
    tokenAddress,
  ]);
  return {
    nonce: decodeNonceAccount(nonce ?? null),
    token: decodeOwnToken(
      token ?? null,
      tokenAddress,
      close.owner,
      programAddress
    ),
  };
}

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

/** Whether the nonce account still holds the value a close was signed for. */
const holdsNonce = (
  account: NonceAccount | null,
  authority: Address,
  nonce: Nonce
) => !!account && account.authority === authority && account.nonce === nonce;

/**
 * What `close_sale` checks besides the phase (close_sale.rs), so the member
 * reads a clear refusal instead of a failed transaction, and Bench's own
 * rule: bench_payer can pay for the launch that follows. One read for the
 * global settings, the owner's pull keys and bench_payer.
 */
async function checkClosePreconditions(
  wallet: Address,
  token: OwnToken,
  deps: Pick<CloseSaleDependencies, "accounts" | "benchPayer">,
  programAddress: Address
): Promise<void> {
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
  if (
    !isProgramAccount(
      global,
      programAddress,
      getGlobalSize(),
      GLOBAL_DISCRIMINATOR
    ) ||
    !getGlobalDecoder().decode(global.data).launchesOpen
  )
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
  if ((payer?.lamports ?? 0n) < MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE)
    throw new CloseSaleError(
      "payer_low",
      "Bench can't pay for launches right now; try again later"
    );
}

// ---------------------------------------------------------------- the transaction

/**
 * The close as a compiled version 1 transaction, without signatures:
 * `[AdvanceNonceAccount, close_sale]`, bench_payer the fee payer and the
 * nonce's authority, `nonce` in the lifetime field, the budget in the config.
 * Prepare builds it; the relay builds it again to compare.
 */
async function buildCloseSaleTransaction(input: {
  benchPayer: Address;
  owner: Address;
  nonceAccount: Address;
  nonce: Nonce;
  config: V1TransactionConfig;
  programAddress: Address;
}): Promise<Transaction> {
  const close = await buildCloseSaleInstruction(
    input.owner,
    input.programAddress
  );
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(input.benchPayer),
        m
      ),
    (m) => appendTransactionMessageInstruction(close, m),
    // Puts AdvanceNonceAccount first and the nonce where a blockhash would go.
    (m) =>
      setTransactionMessageLifetimeUsingDurableNonce(
        {
          nonce: input.nonce,
          nonceAccountAddress: input.nonceAccount,
          nonceAuthorityAddress: input.benchPayer,
        },
        m
      ),
    (m) => setTransactionMessageConfig(input.config, m)
  );
  return compileTransaction(message);
}

/** A signed close as its row and the relay's memory hold it. */
type SignedClose = {
  transaction: Transaction;
  /** The fee payer's signature: the transaction's id. */
  signature: Signature;
  /** `close_sale`'s first account: the owner's wallet. */
  owner: Address;
  nonceAccount: Address;
  nonceAuthority: Address;
  /** The value the transaction is valid for. */
  nonce: Nonce;
};

/** A row and the close it holds. */
type ClaimedClose = { row: PendingCloseClaim; close: SignedClose };

/**
 * Reads a row as a signed close on the row's own nonce account:
 * `[AdvanceNonceAccount, close_sale]` with the fee payer's signature. Null
 * for anything else. The relay checked every row fully before writing it;
 * this only reads back what the resend needs.
 */
function readPendingClose(row: PendingCloseClaim): SignedClose | null {
  try {
    const transaction = decodeWireTransaction(row.transaction);
    const compiled = getCompiledTransactionMessageDecoder().decode(
      transaction.messageBytes
    );
    if (compiled.version !== 1) return null;
    const { instructions } = decompileTransactionMessage(compiled);
    if (instructions.length !== 2) return null;
    const [advance, close] = instructions;
    const owner = close.accounts?.[0]?.address;
    if (
      !isAdvanceNonceAccountInstruction(advance) ||
      advance.accounts[0].address !== row.nonceAccount ||
      !sameBytes(close.data ?? new Uint8Array(), CLOSE_SALE_DISCRIMINATOR) ||
      !owner
    )
      return null;
    return {
      transaction,
      // Throws without the fee payer's signature.
      signature: getSignatureFromTransaction(transaction),
      owner,
      nonceAccount: advance.accounts[0].address,
      nonceAuthority: advance.accounts[2].address,
      nonce: compiled.lifetimeToken as string as Nonce,
    };
  } catch {
    return null;
  }
}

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
  if (
    priorityFeeLamports !== undefined &&
    priorityFeeLamports > MAX_PRIORITY_FEE_LAMPORTS
  )
    throw badTransaction(
      `The priority fee may be at most ${MAX_PRIORITY_FEE_LAMPORTS} lamports`
    );
  if (heapSize !== undefined)
    throw badTransaction("A close doesn't need a larger heap");
  return config ?? {};
}

/**
 * Checks that `transaction` is exactly the close Bench prepares for the
 * member's own wallet:
 * - a version 1 message paid by bench_payer, its budget within the caps;
 * - exactly AdvanceNonceAccount, on one of the pool's nonce accounts with
 *   bench_payer as the authority, then `close_sale` with the member's wallet
 *   as owner;
 * - and nothing else: the message must be, byte for byte, the one Bench
 *   builds from those parts, which settles every account, role and order
 *   (the token state and pull keys derived from the wallet included).
 * Returns the nonce account and the value the transaction is valid for.
 */
async function checkCloseSaleTransaction(
  transaction: Transaction,
  expected: { wallet: Address; benchPayer: Address; programAddress: Address }
): Promise<{ nonceAccount: Address; nonce: Nonce }> {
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
  let message;
  try {
    message = decompileTransactionMessage(compiled);
  } catch {
    throw badTransaction("The transaction message can't be read");
  }
  if (compiled.staticAccounts[0] !== benchPayer)
    throw badTransaction("The fee payer must be Bench's payer");
  const config = checkBudget(message.config);

  const instructions = message.instructions;
  if (instructions.length !== 2)
    throw badTransaction(
      "A close is exactly AdvanceNonceAccount and close_sale"
    );
  const [advance, close] = instructions;
  const advanced = (advance.accounts ?? []).map((meta) => meta.address);
  if (
    advance.programAddress !== SYSTEM_PROGRAM_ADDRESS ||
    !sameBytes(advance.data ?? new Uint8Array(), ADVANCE_NONCE_ACCOUNT_DATA) ||
    advanced.length !== 3 ||
    advanced[1] !== RECENT_BLOCKHASHES_SYSVAR_ADDRESS
  )
    throw badTransaction("The first instruction must be AdvanceNonceAccount");
  const nonceAccount = advanced[0];
  if (!(await closeNonceAddresses(benchPayer)).includes(nonceAccount))
    throw badTransaction("The nonce account isn't one of Bench's");
  if (advanced[2] !== benchPayer)
    throw badTransaction("The nonce's authority must be Bench's payer");

  if (
    close.programAddress !== programAddress ||
    !sameBytes(close.data ?? new Uint8Array(), CLOSE_SALE_DISCRIMINATOR)
  )
    throw badTransaction("The second instruction must be close_sale");
  const named = (close.accounts ?? []).map((meta) => meta.address);
  if (named.length !== 4)
    throw badTransaction("The close_sale instruction has unexpected accounts");
  if (named[0] !== wallet)
    throw new CloseSaleError(
      "not_own_wallet",
      "You can only close your own trusted sale"
    );

  const nonce = compiled.lifetimeToken as string as Nonce;
  const prepared = await buildCloseSaleTransaction({
    benchPayer,
    owner: wallet,
    nonceAccount,
    nonce,
    config,
    programAddress,
  });
  if (!sameBytes(prepared.messageBytes, transaction.messageBytes))
    throw badTransaction("The transaction isn't the close Bench prepared");
  return { nonceAccount, nonce };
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

// ---------------------------------------------------------------- where a signed close stands

/**
 * What the owner is told:
 * - landed: this close is confirmed, or the sale is closed or live anyway;
 * - failed: this close landed and the program refused it;
 * - expired: its nonce has moved on without it;
 * - pending: it can still land, and the sale is still open.
 * `ours`: this close's own signature is the confirmed one.
 *
 * What happens to its row:
 * `alive`: the close can still land: its signature isn't confirmed and its
 * nonce is unused. Its row stays and its bytes are sent again. Every pending
 * close is alive, and so is a landed one that another close got ahead of:
 * sent again, the program refuses it, and that uses up its nonce.
 */
type CloseStanding = {
  outcome: "landed" | "failed" | "expired" | "pending";
  ours: boolean;
  alive: boolean;
};

const STILL_PENDING: CloseStanding = {
  outcome: "pending",
  ours: false,
  alive: true,
};

/**
 * Where a signed close stands: its signature's status, and the nonce account
 * and the owner's token as one moment of the chain shows them. The status
 * not answering leaves the chain's own word.
 */
async function closeStanding(
  close: SignedClose,
  deps: Pick<CloseSaleDependencies, "accounts" | "rpc" | "now">,
  programAddress: Address,
  searchHistory: boolean
): Promise<CloseStanding> {
  const { nonce, token } = await readCloseState(deps, close, programAddress);
  const status = await deps.rpc
    .signatureStatus(close.signature, searchHistory)
    .catch(() => null);
  if (status?.confirmed && !status.err)
    return { outcome: "landed", ours: true, alive: false };
  // A confirmed signature never lands a second time, and no close lands once
  // its nonce has moved on.
  const alive =
    !status?.confirmed && holdsNonce(nonce, close.nonceAuthority, close.nonce);
  // Another close of the owner's got there first, which is success for the
  // owner. This one "fails harmlessly" when it lands; until then it is alive.
  if (token && isClosed(token, deps))
    return { outcome: "landed", ours: false, alive };
  if (status?.confirmed)
    return { outcome: "failed", ours: false, alive: false };
  return alive
    ? STILL_PENDING
    : { outcome: "expired", ours: false, alive: false };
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
 * Refuses while another close of this owner's is still on its way: Bench
 * keeps sending that one, and a second would only take a nonce account from
 * someone else. A row of theirs whose close can't land anymore goes instead,
 * so it never blocks the owner. One that another close got ahead of keeps its
 * row, and with it its nonce account, until it has used up its nonce.
 * Returns the rows that remain.
 */
async function refuseSecondClose(
  wallet: Address,
  rows: readonly PendingClose[],
  deps: Pick<CloseSaleDependencies, "accounts" | "rpc" | "now" | "pending">,
  programAddress: Address
): Promise<PendingClose[]> {
  const remaining: PendingClose[] = [];
  for (const row of rows) {
    const close = readPendingClose(row);
    if (close?.owner !== wallet) {
      remaining.push(row);
      continue;
    }
    const standing = await closeStanding(close, deps, programAddress, true);
    if (standing.outcome === "pending")
      throw new CloseSaleError(
        "close_pending",
        "Your close is already on its way; Bench keeps sending it until it lands"
      );
    if (standing.alive) remaining.push(row);
    else await deps.pending.release(row);
  }
  return remaining;
}

/**
 * Builds the unsigned close for the signed-in member's own token: the
 * program's preconditions and bench_payer's balance first, then a free nonce
 * account with its current value, then `[AdvanceNonceAccount, close_sale]`,
 * simulated. Returns base64 wire bytes with empty signatures. Nothing is
 * reserved: the relay claims the nonce account.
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

  const rows = await refuseSecondClose(
    wallet,
    await deps.pending.list(),
    deps,
    programAddress
  );

  // A free nonce account, at random: prepare reserves nothing, so two owners
  // preparing at once should rarely pick the same one.
  const claimed = new Set(rows.map((row) => row.nonceAccount));
  const free = (await listCloseNonces(deps.accounts, benchPayer)).filter(
    (nonce) => !claimed.has(nonce.address)
  );
  if (free.length === 0)
    throw new CloseSaleError(
      "no_free_nonce",
      "Bench is busy with other closes right now; try again in a moment"
    );
  const pick = deps.pick ?? ((count) => Math.floor(Math.random() * count));
  const chosen = free[pick(free.length)];

  const transaction = getBase64EncodedWireTransaction(
    await buildCloseSaleTransaction({
      benchPayer,
      owner: wallet,
      nonceAccount: chosen.address,
      nonce: chosen.nonce,
      config: {
        computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      },
      programAddress,
    })
  );
  let simulation;
  try {
    simulation = await deps.rpc.simulate(transaction);
  } catch {
    throw new CloseSaleError(
      "send_failed",
      "The RPC didn't answer the simulation"
    );
  }
  if (simulation.err) {
    // Another close of the owner's may have landed a moment ago.
    const now = await readOwnToken(deps, wallet, programAddress).catch(
      () => null
    );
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
 * Answers for a claimed close once it is known where it stands. The row goes
 * unless the close can still land; then it stays for the settle job, which
 * sends it again: until it lands, or, where another close got ahead of it,
 * until the program has refused it.
 */
async function answerClaimed(
  standing: CloseStanding,
  claimed: ClaimedClose,
  token: OwnToken,
  deps: Pick<CloseSaleDependencies, "pending" | "launch" | "timing">
): Promise<CloseSaleResult> {
  const { signature } = claimed.close;
  if (standing.outcome === "pending") return { status: "pending", signature };
  // The settle job removes the row if this fails.
  if (!standing.alive)
    await deps.pending.release(claimed.row).catch(() => false);
  if (standing.outcome === "landed")
    return await closedResult(
      token,
      standing.ours ? signature : undefined,
      deps
    );
  if (standing.outcome === "failed")
    throw new CloseSaleError(
      "close_failed",
      "The close was refused on-chain and nothing changed; try again"
    );
  throw staleNonce();
}

/**
 * Sends a claimed close again and again, looking each time where it stands,
 * until it has landed, can't land anymore, or time runs out. Then answers.
 */
async function sendUntilSettled(
  claimed: ClaimedClose,
  token: OwnToken,
  deps: CloseSaleDependencies,
  programAddress: Address
): Promise<CloseSaleResult> {
  const sleep = deps.timing?.sleep ?? defaultSleep;
  const clock = deps.timing?.clock ?? Date.now;
  const interval = deps.timing?.resendIntervalMs ?? CLOSE_RESEND_INTERVAL_MS;
  const deadline =
    clock() + (deps.timing?.confirmTimeoutMs ?? CLOSE_CONFIRM_TIMEOUT_MS);
  const wire = claimed.row.transaction as Base64EncodedWireTransaction;

  let standing = STILL_PENDING;
  for (;;) {
    try {
      await deps.rpc.send(wire);
    } catch {
      // Sent again at the next interval.
    }
    await sleep(Math.max(0, Math.min(interval, deadline - clock())));
    // The chain not answering leaves the row: the settle job goes on.
    standing = await closeStanding(
      claimed.close,
      deps,
      programAddress,
      false
    ).catch(() => STILL_PENDING);
    if (standing.outcome !== "pending" || clock() >= deadline) break;
  }
  return await answerClaimed(standing, claimed, token, deps);
}

/**
 * Relays the member's signed close. It checks everything again, trusting
 * nothing from prepare:
 * - v1, fee payer bench_payer, budget within the caps;
 * - exactly `[AdvanceNonceAccount, close_sale]`, byte for byte the message
 *   Bench builds for the member's own wallet on one of its nonce accounts;
 * - the member's signature valid, bench_payer's slot empty;
 * - the nonce the account's current value;
 * - the program's preconditions and bench_payer's balance.
 * Then it simulates, adds bench_payer's signature, claims the nonce account
 * and sends until the close lands; then it asks for the launch.
 *
 * Idempotent: once the sale is closed or live it answers "closed" (and asks
 * for the launch of a closed one), and the same signed close sent again
 * while it is on its way joins it instead of starting anything new.
 */
export async function relayCloseSale(
  member: CloseSaleMember | null,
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
  const { nonceAccount, nonce } = await checkCloseSaleTransaction(decoded, {
    wallet,
    benchPayer,
    programAddress,
  });
  await checkMemberSignature(decoded, wallet, benchPayer);

  const state = await readCloseState(
    deps,
    { nonceAccount, owner: wallet },
    programAddress
  );
  const { token } = state;
  if (!token) throw new CloseSaleError("no_token", "You have no token yet");

  /** The row, if it holds this very close. */
  const sameClose = (row: PendingClose | null): ClaimedClose | null => {
    const close = row ? readPendingClose(row) : null;
    return row &&
      close &&
      sameBytes(close.transaction.messageBytes, decoded.messageBytes)
      ? { row, close }
      : null;
  };
  const held = await deps.pending.find(nonceAccount);
  const onItsWay = sameClose(held);

  if (onItsWay) {
    // Relayed before: say what became of it, or go on sending it. Its row
    // goes only once it can't land anymore, also where the sale is closed.
    const standing = await closeStanding(
      onItsWay.close,
      deps,
      programAddress,
      true
    );
    return standing.outcome === "pending"
      ? await sendUntilSettled(onItsWay, token, deps, programAddress)
      : await answerClaimed(standing, onItsWay, token, deps);
  }
  // Closed already, by another close: "fails harmlessly" is success. This one
  // lacks bench_payer's signature, so it can't land and nothing is kept.
  if (isClosed(token, deps)) return await closedResult(token, undefined, deps);
  if (held) throw nonceTaken();
  if (!holdsNonce(state.nonce, benchPayer, nonce)) throw staleNonce();

  await refuseSecondClose(
    wallet,
    await deps.pending.list(),
    deps,
    programAddress
  );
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
    // Another close may have landed, or the nonce moved on, a moment ago.
    const now = await readCloseState(
      deps,
      { nonceAccount, owner: wallet },
      programAddress
    );
    if (now.token && isClosed(now.token, deps))
      return await closedResult(now.token, undefined, deps);
    if (!holdsNonce(now.nonce, benchPayer, nonce)) throw staleNonce();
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
  // bad signature would be sent forever without landing.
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
  const claimed: ClaimedClose = {
    row: {
      nonceAccount,
      transaction: getBase64EncodedWireTransaction(signed),
    },
    close: {
      transaction: signed,
      signature: getSignatureFromTransaction(signed),
      owner: wallet,
      nonceAccount,
      nonceAuthority: benchPayer,
      nonce,
    },
  };

  // The claim, before the first send: from here on the row carries the close.
  if (!(await deps.pending.claim(claimed.row))) {
    // Lost the race for the nonce account: to this same close relayed twice
    // at once, or to another one.
    const winner = sameClose(await deps.pending.find(nonceAccount));
    if (winner)
      return await sendUntilSettled(winner, token, deps, programAddress);
    const tokenNow = await readOwnToken(deps, wallet, programAddress);
    if (tokenNow && isClosed(tokenNow, deps))
      return await closedResult(tokenNow, undefined, deps);
    throw nonceTaken();
  }
  return await sendUntilSettled(claimed, token, deps, programAddress);
}

// ---------------------------------------------------------------- the settle job

/**
 * Goes through every pending close, for the settle job:
 * - it can still land (its signature isn't confirmed and its nonce is
 *   unused): the stored bytes are sent again and the row stays, counted as
 *   pending. That holds too where another close has closed the sale in the
 *   meantime: sent again, the program refuses this one, which uses up its
 *   nonce, and the next run finds it done;
 * - landed (its signature is confirmed without an error, or the sale is
 *   closed or live and this close can't land anymore): the row goes;
 * - can't land anymore otherwise (it failed on-chain, its nonce moved on
 *   without it, or the row isn't a signed close): the row is dropped.
 * Returns counts only and logs nothing: a row names its owner's wallet.
 */
export async function resendPendingCloses(
  deps: Pick<
    CloseSaleDependencies,
    "accounts" | "rpc" | "pending" | "now" | "programAddress"
  >
): Promise<{ landed: number; pending: number; dropped: number }> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const counts = { landed: 0, pending: 0, dropped: 0 };
  for (const row of await deps.pending.list()) {
    const close = readPendingClose(row);
    const standing: CloseStanding = close
      ? // The chain not answering leaves the row; sending it again is harmless.
        await closeStanding(close, deps, programAddress, true).catch(
          () => STILL_PENDING
        )
      : { outcome: "expired", ours: false, alive: false };
    if (standing.alive) {
      try {
        await deps.rpc.send(row.transaction as Base64EncodedWireTransaction);
      } catch {
        // Sent again by the next run.
      }
      counts.pending += 1;
      continue;
    }
    await deps.pending.release(row);
    if (standing.outcome === "landed") counts.landed += 1;
    else counts.dropped += 1;
  }
  return counts;
}
