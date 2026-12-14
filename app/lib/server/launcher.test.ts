import "./test-env";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, spyOn, test } from "bun:test";
import {
  address,
  decompileTransactionMessage,
  generateKeyPairSigner,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getI128Encoder,
  getI32Encoder,
  getI64Encoder,
  getU128Encoder,
  getU16Encoder,
  getU32Encoder,
  getU64Decoder,
  getU64Encoder,
  none,
  some,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Instruction,
  type Signature,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  AccountState,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getTokenDecoder,
  getTokenEncoder,
  getTokenSize,
} from "@solana-program/token";
import {
  refundWaits,
  tokensWaitingIn,
  tokensWaitingSeal,
} from "../chain/ticket-seal";
import {
  AMM_DLMM_PRO,
  BENCH_ERROR__ALREADY_FILLED,
  BENCH_ERROR__BAD_REVEAL_DATA,
  BENCH_ERROR__CLOSE_LAPSED,
  BENCH_ERROR__FILL_BOOK_FULL,
  BENCH_ERROR__FILL_BOOK_IN_USE,
  BENCH_ERROR__NOT_BENCH_PAYER,
  BENCH_ERROR__NOT_FILLED,
  BENCH_ERROR__NOT_LIVE,
  BENCH_ERROR__NOTHING_REVEALED,
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_ERROR__REFUND_NOT_WAITING,
  BENCH_ERROR__REVEAL_CLOSED,
  BENCH_ERROR__REVEAL_PENDING,
  BENCH_ERROR__SALE_NOT_CLOSED,
  BENCH_ERROR__DESTINATION_NOT_CLEAN,
  BENCH_ERROR__OTHER_ACCOUNT_NEEDS_DEPOSITOR,
  BENCH_ERROR__TOKENS_NOT_WAITING,
  BENCH_ERROR__TOKENS_STILL_WAITING,
  BENCH_ERROR__TOO_MANY_ORDERS,
  BENCH_ERROR__WALLET_NOT_SYSTEM_OWNED,
  BENCH_ERROR__WALLET_BELOW_RENT,
  BENCH_ERROR__WALLET_NOT_PLAIN,
  BENCH_ERROR__WRONG_FILL_ORDERS,
  BENCH_ERROR__WRONG_MINT,
  BENCH_ERROR__WRONG_PAYOUT_TICKET,
  BENCH_ERROR__WRONG_PAYOUT_WALLET,
  BENCH_ERROR__WRONG_SEAL,
  BENCH_PROGRAM_ADDRESS,
  CLAIM_REFUND_DISCRIMINATOR,
  CLAIM_TOKENS_DISCRIMINATOR,
  CLOSE_LAPSE,
  CLOSE_STALE_FILL_BOOK_DISCRIMINATOR,
  CLOSE_TICKET_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_POOL_CREATOR_SEED,
  DLMM_POOL_DISCRIMINATOR,
  DLMM_SETTINGS_DISCRIMINATOR,
  FILL_BOOK_DISCRIMINATOR,
  FILL_BOOK_SEED,
  FILL_ORDERS_DISCRIMINATOR,
  FILL_ORDERS_SEED,
  FillPhase,
  findBenchFeesPda,
  findDlmmSettingsPda,
  findGlobalPda,
  findTokenStatePda,
  getDlmmPoolDecoder,
  getDlmmPoolEncoder,
  getDlmmPoolSize,
  getDlmmSettingsDecoder,
  getDlmmSettingsSize,
  getFillBookDecoder,
  getFillBookEncoder,
  getFillBookSize,
  getFillOrdersInstructionDataDecoder,
  getGlobalDecoder,
  getGlobalEncoder,
  getGlobalSize,
  getLaunchRecordDecoder,
  getLaunchRecordEncoder,
  getLaunchRecordSize,
  getRevealOrdersInstructionDataDecoder,
  getRevealOrdersInstructionDataEncoder,
  getTicketDecoder,
  getTicketEncoder,
  getTicketSize,
  getTokenStateDecoder,
  getTokenStateEncoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  LAUNCH_GUARD_TOKENS,
  LAUNCH_PAYER_SEED,
  LAUNCH_RECORD_DISCRIMINATOR,
  LAUNCH_SEED,
  LAUNCH_WSOL_SEED,
  OPEN_FILL_BOOK_DISCRIMINATOR,
  PAYOUT_DISCRIMINATOR,
  PAYOUT_VAULT_SEED,
  REVEAL_ORDERS_DISCRIMINATOR,
  SALE_VAULT_SEED,
  SalePhase,
  SWEEP_TREASURY_DISCRIMINATOR,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
  TOKEN_VAULT_SEED,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
  type FillBook,
  type LaunchRecord,
  type Ticket,
  type TokenState,
} from "../../generated/bench";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmTickArray,
  type DlmmPool,
  type DlmmPositionArray,
} from "../dlmm/accounts";
import {
  findDlmmLaunchPoolAddress,
  findDlmmOracleAddress,
  findDlmmPoolAddress,
  findDlmmReserveAddress,
  findDlmmTickArrayAddress,
} from "../dlmm/addresses";
import {
  DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
  DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/claim";
import { decodeMarketCapScheduler } from "../dlmm/fee";
import {
  dlmmRangeTemplate,
  dlmmTokensLiquidity,
} from "../dlmm/launch-template";
import { benchPoolOf } from "../dlmm/pool";
import { TOTAL_SUPPLY } from "../launch-template";
import {
  DLMM_ACTION_GROUP,
  dlmmSwitchedOff,
  isDlmmActionSwitchedOff,
  type DlmmBenchAction,
} from "../dlmm/circuit-breaker";
import {
  DLMM_ACTION_DISABLED,
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { groupsOff, meteorasSwitchData } from "../dlmm/test-switch";
import { COLLECT_ACCOUNTS, expectedAccounts } from "../dlmm/test-instructions";
import { tickArrayIndexOf } from "../dlmm/ticks";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  createSpendCap,
  signBenchTransaction,
  type SenderRpc,
  type SpendCap,
} from "./bench-sender";
import { createCloseFollowUp } from "./close-sale-runtime";
import {
  buildDlmmCreatePoolInstruction,
  DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_COST_LAMPORTS,
  DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  DLMM_LAUNCH_MIN_PAYER_LAMPORTS,
  DLMM_LAUNCH_RENT_BUDGET_LAMPORTS,
  DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT,
  type DlmmLaunchCheck,
} from "./dlmm-launch-chain";
import {
  buildClaimTokensInstruction,
  buildPayoutInstruction,
  type EmptyTicket,
  type SaleSummary,
  type UnpaidLaunch,
  type UnpaidTicket,
} from "./launch-chain";
import {
  checkSettlePreflight,
  CLAIM_COMPUTE_UNITS_BASE,
  CLAIM_COMPUTE_UNITS_PER_CLAIM,
  CLAIMS_PER_TRANSACTION,
  CLOSE_FOLLOW_UP_MAX_LAMPORTS,
  cappedForFollowUp,
  DLMM_LAUNCH_RESERVE_LAMPORTS,
  fillLamportsLeft,
  fillPreparationLamports,
  fillTransactions,
  followClose,
  followUpCapLamports,
  formatSol,
  LAUNCH_PRIORITY_FEE,
  launchAndPayOut,
  launchToken,
  MAX_LOADED_ACCOUNTS_DATA_SIZE,
  parseSettleSalesArguments,
  MAX_TRANSACTION_ACCOUNTS,
  REVEAL_ANYWAY_AFTER_SECONDS,
  REVEAL_CONCURRENCY,
  PAYOUT_BATCH_COST_LAMPORTS,
  PAYOUT_BATCH_SIZE,
  PAYOUT_COMPUTE_UNITS_BASE,
  PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
  PAYOUT_CONCURRENCY,
  PAYOUT_FIXED_ACCOUNTS,
  PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  PAYOUT_PRIORITY_FEE,
  PAYOUT_REFUSAL_LIMIT,
  payoutBatchSize,
  payOutToken,
  SEND_TIMEOUT_MS,
  SETTLE_SALES_USAGE,
  FEE_READ_FAILURE_LIMIT,
  TICKET_CLOSE_FAILURE_LIMIT,
  TICKET_DUE_MARGIN_SECONDS,
  settleSales,
  simulateLaunch,
  unclaimableReason,
  verifyLaunch,
  type LauncherDependencies,
  type SettleDependencies,
  type SettleOptions,
  type TokenRef,
} from "./launcher";
import {
  createLauncherDependencies,
  createSettleDependencies,
} from "./launcher-runtime";
import { checkRowOf, createMemoryTrustLevels } from "./trust-levels";
import {
  COLLECT_MIN_LAMPORTS,
  COLLECT_PRIORITY_FEE,
  collectFees,
  readCollectableFees,
  readCollectedFees,
  SWEEP_COMPUTE_UNIT_LIMIT,
  SWEEP_MIN_LAMPORTS,
  sweepTreasury,
} from "./pull-upkeep";
import {
  BENCH_EVENT_AUTHORITY,
  bytes,
  createdByFirstStep,
  dlmmRecordAddress,
  dlmmRecordData,
  dlmmSettingsData,
  RECORDED,
  RECORDED_DLMM_CONFIG,
  recordedDlmmSettings,
  recordedLaunch,
  recordedToken,
  recordedTokenOfMint,
  tokenAccountData as dlmmTokenAccountData,
  type DlmmSettingsFields,
  type RecordedLaunch,
  type RecordedToken,
} from "./test-dlmm-launch";
import { liveDlmmToken, recordedAccounts } from "./test-dlmm-pull";
import { SECRET_RPC_URL } from "./test-env";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  SYSTEM_PROGRAM,
  testBlockhash,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
import {
  LAMPORTS_PER_SIGNATURE,
  type AccountReader,
  type ChainAccount,
} from "./token-chain";
import { findTicketAddress } from "./trusted-sale-relay";
import {
  FILL_COMPUTE_UNITS_BASE,
  FILL_COMPUTE_UNITS_PER_ORDER,
} from "./fill-chain";
import { fillCurveM, fillOrders, tokensOf } from "../trusted-sale/fill";
import { sealOf, toHex } from "../trusted-sale/seal";

/**
 * The launcher against a chain in memory, with no network: the accounts as
 * the program and DLMM Pro write them, and a SenderRpc that runs
 * `dlmm_create_pool`, `dlmm_launch`, `payout`, `close_ticket`,
 * `dlmm_collect_fees`, `sweep_treasury` and the associated token program's
 * idempotent creation the way the programs do, with the limits measured in
 * the program's tests (64 trace entries, 64 accounts, the compute budget).
 */

const SOL = 1_000_000_000n;
const URI = `https://arweave.net/${"L".repeat(43)}`;
/** The cluster's clock when a test starts, and the owner's close a minute before. */
const NOW = 1_800_000_000n;
const CLOSED_AT = NOW - 60n;

const TOKEN_ACCOUNT_RENT = rentFor(165);
const TICKET_RENT = rentFor(121);
const LAUNCH_RECORD_RENT = rentFor(191);
// ---------------------------------------------------------------- accounts as the programs write them

type Ledger = Map<Address, ChainAccount>;

/** A classic SPL token account's 165 bytes; a delegate and a close authority where given. */
function tokenAccountData(fields: {
  mint: Address;
  owner: Address;
  amount: bigint;
  delegate?: Address;
  closeAuthority?: Address;
}): Uint8Array {
  return Uint8Array.from(
    getTokenEncoder().encode({
      mint: fields.mint,
      owner: fields.owner,
      amount: fields.amount,
      delegate: fields.delegate ? some(fields.delegate) : none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: fields.delegate ? (1n << 64n) - 1n : 0n,
      closeAuthority: fields.closeAuthority
        ? some(fields.closeAuthority)
        : none(),
    })
  );
}

const ofProgram = (
  ledger: Ledger,
  at: Address,
  size: number,
  discriminator: ArrayLike<number>
): ChainAccount | null => {
  const account = ledger.get(at);
  return account &&
    account.owner === BENCH_PROGRAM_ADDRESS &&
    account.data.length === size &&
    Array.from(discriminator).every((byte, i) => account.data[i] === byte)
    ? account
    : null;
};

function readState(ledger: Ledger, at: Address): TokenState | null {
  const account = ofProgram(
    ledger,
    at,
    getTokenStateSize(),
    TOKEN_STATE_DISCRIMINATOR
  );
  return account ? getTokenStateDecoder().decode(account.data) : null;
}

function readRecord(ledger: Ledger, at: Address): LaunchRecord | null {
  const account = ofProgram(
    ledger,
    at,
    getLaunchRecordSize(),
    LAUNCH_RECORD_DISCRIMINATOR
  );
  return account ? getLaunchRecordDecoder().decode(account.data) : null;
}

function readTicketAt(ledger: Ledger, at: Address): Ticket | null {
  const account = ofProgram(ledger, at, getTicketSize(), TICKET_DISCRIMINATOR);
  return account ? getTicketDecoder().decode(account.data) : null;
}

/** A classic SPL token account at `at`, decoded; null if there's none. */
function readTokenAt(ledger: Ledger, at: Address) {
  const account = ledger.get(at);
  if (
    !account ||
    account.owner !== TOKEN_PROGRAM_ADDRESS ||
    account.data.length !== getTokenSize()
  )
    return null;
  return getTokenDecoder().decode(account.data);
}

function setData(ledger: Ledger, at: Address, data: Uint8Array) {
  const account = ledger.get(at);
  if (!account) throw new Error("No such account");
  ledger.set(at, { ...account, data });
}

function setTokenAmount(ledger: Ledger, at: Address, amount: bigint) {
  const token = readTokenAt(ledger, at);
  if (!token) throw new Error("Not a token account");
  setData(
    ledger,
    at,
    Uint8Array.from(getTokenEncoder().encode({ ...token, amount }))
  );
}

function credit(ledger: Ledger, at: Address, lamports: bigint) {
  const account = ledger.get(at) ?? {
    address: at,
    owner: SYSTEM_PROGRAM,
    lamports: 0n,
    executable: false,
    data: new Uint8Array(0),
  };
  ledger.set(at, { ...account, lamports: account.lamports + lamports });
}

/** Why a program refused an instruction: the transaction's error, as a node reports it. */
class Refused extends Error {
  constructor(
    readonly reason: unknown,
    message: string
  ) {
    super(message);
  }
}
const custom = (code: number, message: string) =>
  new Refused({ Custom: code }, message);

function debit(ledger: Ledger, at: Address, lamports: bigint) {
  const account = ledger.get(at);
  // The System Program's "insufficient lamports".
  if (!account || account.lamports < lamports)
    throw custom(1, "insufficient lamports");
  ledger.set(at, { ...account, lamports: account.lamports - lamports });
}

// ---------------------------------------------------------------- a transaction, decoded and checked

type Kind =
  | "payout"
  | "close-ticket"
  | "sweep-treasury"
  | "dlmm-create-pool"
  | "dlmm-launch"
  | "dlmm-collect-fees"
  | "open-fill-book"
  | "reveal-orders"
  | "fill-orders"
  | "claim-refund"
  | "claim-tokens"
  | "close-stale-fill-book";

type SentInstruction = {
  kind: Kind;
  program: Address;
  accounts: Address[];
  data: Uint8Array;
};

type Sent = {
  signature: Signature;
  feePayer: Address;
  version: number;
  config: V1TransactionConfig;
  blockhash: string;
  /** How many accounts the message names. */
  accounts: number;
  signers: Address[];
  instructions: SentInstruction[];
};

const startsWith = (data: Uint8Array, prefix: ArrayLike<number>) =>
  Array.from(prefix).every((byte, i) => data[i] === byte);

/** Decodes a transaction of the launcher's and checks every signature over its message. */
async function decodeSent(wire: Base64EncodedWireTransaction): Promise<Sent> {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  const message = decompileTransactionMessage(compiled);
  for (const [signer, signature] of Object.entries(transaction.signatures)) {
    if (
      !signature ||
      !(await verifySignature(
        await getPublicKeyFromAddress(signer as Address),
        signature,
        transaction.messageBytes
      ))
    )
      throw new Error("A signature is missing or invalid");
  }
  const instructions = (message.instructions as readonly Instruction[]).map(
    (instruction): SentInstruction => {
      const data = Uint8Array.from(instruction.data ?? []);
      const program = instruction.programAddress;
      let kind: Kind;
      // Since the second review's H-11 the launcher creates no token account:
      // a depositor's deposit opened theirs.
      if (program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS)
        throw new Error("A token account's creation: the launcher sends none");
      if (program !== BENCH_PROGRAM_ADDRESS)
        throw new Error("An instruction of a program the launcher never calls");
      else if (startsWith(data, PAYOUT_DISCRIMINATOR)) kind = "payout";
      else if (startsWith(data, CLOSE_TICKET_DISCRIMINATOR))
        kind = "close-ticket";
      else if (startsWith(data, SWEEP_TREASURY_DISCRIMINATOR))
        kind = "sweep-treasury";
      else if (startsWith(data, DLMM_CREATE_POOL_DISCRIMINATOR))
        kind = "dlmm-create-pool";
      else if (startsWith(data, DLMM_LAUNCH_DISCRIMINATOR))
        kind = "dlmm-launch";
      else if (startsWith(data, DLMM_COLLECT_FEES_DISCRIMINATOR))
        kind = "dlmm-collect-fees";
      else if (startsWith(data, OPEN_FILL_BOOK_DISCRIMINATOR))
        kind = "open-fill-book";
      else if (startsWith(data, REVEAL_ORDERS_DISCRIMINATOR))
        kind = "reveal-orders";
      else if (startsWith(data, FILL_ORDERS_DISCRIMINATOR))
        kind = "fill-orders";
      else if (startsWith(data, CLAIM_REFUND_DISCRIMINATOR))
        kind = "claim-refund";
      else if (startsWith(data, CLAIM_TOKENS_DISCRIMINATOR))
        kind = "claim-tokens";
      else if (startsWith(data, CLOSE_STALE_FILL_BOOK_DISCRIMINATOR))
        kind = "close-stale-fill-book";
      else throw new Error("A Bench instruction the launcher never sends");
      return {
        kind,
        program,
        accounts: (instruction.accounts ?? []).map((meta) => meta.address),
        data,
      };
    }
  );
  return {
    signature: getSignatureFromTransaction(transaction),
    feePayer: compiled.staticAccounts[0],
    version: compiled.version as number,
    config:
      ("config" in message
        ? (message.config as V1TransactionConfig | undefined)
        : undefined) ?? {},
    blockhash:
      "blockhash" in message.lifetimeConstraint
        ? message.lifetimeConstraint.blockhash
        : "",
    accounts: compiled.staticAccounts.length,
    signers: Object.keys(transaction.signatures) as Address[],
    instructions,
  };
}

/** What makes two signings the same transaction: its instructions, whatever the blockhash and fee. */
const identityOf = (sent: Sent) =>
  sent.instructions
    .map((instruction) =>
      [
        instruction.kind,
        ...instruction.accounts,
        Buffer.from(instruction.data).toString("hex"),
      ].join(" ")
    )
    .join("|");

// ---------------------------------------------------------------- the programs, in memory

type Env = {
  /** The cluster's clock, Unix seconds. */
  now: bigint;
  /** The program refuses every payout (as after a bad upgrade). */
  payoutsRefused: boolean;
  /** Changes what a DLMM Pro launch's second step leaves behind, before it's committed. */
  tamperDlmmLaunch?: (ledger: Ledger, token: RecordedToken) => void;
  /**
   * Calls a DLMM Pro launch's first step makes on top of its 32, as a later
   * build of DLMM Pro or of Bench's program might.
   */
  extraFirstStepCalls: number;
};

/** The limits measured in the program's tests (tests/payout.rs). */
const MAX_TRACE = 64;
const MAX_ACCOUNTS = 64;

type Ran = { trace: number; units: bigint };

async function settingsOf(ledger: Ledger) {
  const [global] = await findGlobalPda();
  const account = ledger.get(global);
  if (!account) throw custom(3012, "AccountNotInitialized");
  return getGlobalDecoder().decode(account.data);
}

/**
 * Whether the token account at `at` takes a payout for `depositor` as the
 * program reads it since the second review's H-04: there, SPL Token's,
 * held by the depositor, with no delegate and no close authority.
 */
function takesPayout(ledger: Ledger, at: Address, depositor: Address) {
  const token = readTokenAt(ledger, at);
  return (
    token !== null &&
    token.owner === depositor &&
    token.delegate.__option === "None" &&
    token.closeAuthority.__option === "None"
  );
}

/** `payout`, as payout.rs does it (since H-04: tokens park where the account can't take them). */
async function runPayout(
  ledger: Ledger,
  accounts: Address[],
  env: Env
): Promise<Ran> {
  if (env.payoutsRefused) throw custom(6000, "refused");
  const [
    ,
    benchPayer,
    stateAddress,
    recordAddress,
    payoutVault,
    tokenVault,
    ,
    bookAddress,
    ordersAddress,
  ] = accounts;
  const threes = accounts.slice(9);
  const global = await settingsOf(ledger);
  if (global.benchPayer !== benchPayer) throw custom(6024, "NotBenchPayer");
  const state = readState(ledger, stateAddress);
  const record = readRecord(ledger, recordAddress);
  const vault = readTokenAt(ledger, payoutVault);
  const book = readBookAt(ledger, bookAddress);
  // Before the launch there is no record; after the last ticket, no vault
  // and no book.
  if (!state || !record || !vault || !book)
    throw custom(3012, "AccountNotInitialized");
  const at = await fillAddressesOf(state.mint, state.closedAt);
  if (bookAddress !== at.book || ordersAddress !== at.orders)
    throw custom(2006, "ConstraintSeeds");
  if (threes.length % 3 !== 0) throw custom(6062, "OddPayoutAccounts");
  if (book.phase !== FillPhase.Launched)
    throw custom(BENCH_ERROR__NOT_FILLED, "NotFilled");
  if (!isOrdersOf(ledger, ordersAddress, book))
    throw custom(BENCH_ERROR__WRONG_FILL_ORDERS, "WrongFillOrders");
  const orders = readOrdersAt(ledger, ordersAddress, book.count);

  let trace = 1;
  let units = 15_000n;
  let unpaid = record.unpaidTickets;
  let parked = record.parkedTokens;
  let left = vault.amount;
  let refunds = book.refunds;
  const paid: Address[] = [];
  const moves: { to: Address; lamports: bigint }[] = [];
  for (let i = 0; i < threes.length; i += 3) {
    const [ticketAddress, wallet, destination] = threes.slice(i, i + 3);
    const held = ledger.get(ticketAddress);
    // Closed (paid before): skipped, so a resent batch is harmless.
    if (!held || (held.owner === SYSTEM_PROGRAM && held.data.length === 0))
      continue;
    const ticket = readTicketAt(ledger, ticketAddress);
    if (!ticket || ticket.mint !== state.mint)
      throw custom(6063, "WrongPayoutTicket");
    // Settled before: its refund waits, or its tokens do.
    if (
      ticket.amount === 0n ||
      refundWaits(ticket.seal) ||
      tokensWaitingIn(ticket.seal) !== null
    )
      continue;
    if (wallet !== ticket.depositor)
      throw custom(BENCH_ERROR__WRONG_PAYOUT_WALLET, "WrongPayoutWallet");
    const order = orders.find((entry) => entry.ticket === ticketAddress);
    const tokens = order
      ? tokensOf(order.weight, record.tokensBought, book.totalWeight)
      : 0n;
    const refund = ticket.amount - (order?.fill ?? 0n);
    // A refund waits where the wallet couldn't take it: one that isn't a
    // plain wallet any more, or that would hold less than its rent minimum.
    const waits =
      refund > 0n &&
      (!plainWallet(ledger, wallet) ||
        (ledger.get(wallet)?.lamports ?? 0n) + refund < WALLET_MINIMUM);
    // Only the depositor's associated token account: another address fails
    // the batch. One that can't take the tokens (missing, held by another
    // wallet, a delegate or a close authority on it) parks them (H-04), and
    // so does a wallet that isn't the System Program's any more (a multisig
    // of SPL Token's acts for it then).
    let parks = false;
    if (tokens > 0n) {
      const [associated] = await findAssociatedTokenPda({
        owner: ticket.depositor,
        mint: state.mint,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      });
      if (destination !== associated)
        throw custom(6064, "WrongPayoutDestination");
      parks =
        !takesPayout(ledger, destination, ticket.depositor) ||
        (ledger.get(wallet)?.owner ?? SYSTEM_PROGRAM) !== SYSTEM_PROGRAM;
      if (parks) parked += tokens;
    }
    // Written first, so the same ticket named again is paid once.
    setData(
      ledger,
      ticketAddress,
      Uint8Array.from(
        getTicketEncoder().encode(
          parks
            ? {
                ...ticket,
                amount: waits ? refund : 0n,
                seal: tokensWaitingSeal(tokens),
              }
            : waits
              ? { ...ticket, amount: refund, seal: REFUND_WAITING_SEAL }
              : { ...ticket, amount: 0n }
        )
      )
    );
    unpaid -= 1;
    if (tokens > 0n && !parks) {
      const to = readTokenAt(ledger, destination)!;
      left -= tokens;
      setTokenAmount(ledger, destination, to.amount + tokens);
      trace += 1;
    }
    if (refund > 0n) {
      moves.push({ to: waits ? ticketAddress : wallet, lamports: refund });
      refunds -= refund;
    }
    units += 4_500n;
    // A ticket whose tokens wait is kept for their claim.
    if (!waits && !parks) paid.push(ticketAddress);
  }
  setData(
    ledger,
    recordAddress,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({
        ...record,
        unpaidTickets: unpaid,
        parkedTokens: parked,
      })
    )
  );
  if (unpaid === 0) {
    // The flooring dust joins the unsold tokens, and the vault closes,
    // unless tokens wait in it (H-04): then it keeps them, open.
    const dust = left - parked;
    if (dust > 0n) {
      const unsold = readTokenAt(ledger, tokenVault);
      setTokenAmount(ledger, tokenVault, (unsold?.amount ?? 0n) + dust);
      trace += 1;
    }
    if (parked === 0n) {
      credit(ledger, benchPayer, ledger.get(payoutVault)?.lamports ?? 0n);
      ledger.delete(payoutVault);
      trace += 1;
    } else setTokenAmount(ledger, payoutVault, parked);
    units += 9_000n;
  } else {
    setTokenAmount(ledger, payoutVault, left);
  }
  // The refunds out of the book, after every call; then the paid tickets close.
  for (const { to, lamports } of moves) {
    debit(ledger, bookAddress, lamports);
    credit(ledger, to, lamports);
  }
  writeBook(ledger, bookAddress, { ...book, refunds });
  for (const ticketAddress of paid) {
    credit(ledger, benchPayer, ledger.get(ticketAddress)?.lamports ?? 0n);
    ledger.delete(ticketAddress);
  }
  // The last payout closes the book and its orders, their rent to Bench's payer.
  if (unpaid === 0) {
    if (refunds !== 0n) throw new Error("refunds left in the book");
    for (const closing of [ordersAddress, bookAddress]) {
      credit(ledger, benchPayer, ledger.get(closing)?.lamports ?? 0n);
      ledger.delete(closing);
    }
  }
  return { trace, units };
}

/** `close_ticket`. */
async function runCloseTicket(
  ledger: Ledger,
  [, benchPayer, ticketAddress]: Address[],
  env: Env
): Promise<Ran> {
  const ticket = readTicketAt(ledger, ticketAddress);
  if (!ticket) throw custom(3012, "AccountNotInitialized");
  if (ticket.amount !== 0n) throw custom(6048, "TicketNotEmpty");
  // Kept for its tokens' claim (H-04).
  if (tokensWaitingIn(ticket.seal) !== null)
    throw custom(BENCH_ERROR__TOKENS_STILL_WAITING, "TokensStillWaiting");
  if (env.now <= ticket.lastApprovalExpiresAt)
    throw custom(6049, "TicketApprovalLive");
  credit(ledger, benchPayer, ledger.get(ticketAddress)?.lamports ?? 0n);
  ledger.delete(ticketAddress);
  return { trace: 1, units: 6_119n };
}

/** An Anchor error as the program logs it: its name and number. */
const anchorError = (code: number, name: string) =>
  custom(
    code,
    `AnchorError occurred. Error Code: ${name}. Error Number: ${code}. Error Message: ${name}.`
  );

/**
 * DLMM Pro 0.2.0's refusal of a call while Meteora's switch over the whole
 * of DLMM Pro has a group off that `action` needs (dlmm/circuit-breaker.ts):
 * `ActionDisabled`, 6053, logged by DLMM Pro under its own name, as the
 * program's tests measured it (dlmm_outsiders.rs). Nothing of the call is
 * written.
 */
function requireSwitchedOn(ledger: Ledger, action: DlmmBenchAction) {
  const switchedOff = dlmmSwitchedOff(
    ledger.get(DLMM_POOL_AUTHORITY_ADDRESS) ?? null
  );
  if (isDlmmActionSwitchedOff(switchedOff, action))
    throw anchorError(DLMM_ACTION_DISABLED, "ActionDisabled");
}

/** Where a DLMM Pro pool keeps the fees it has taken in SOL, per unit of liquidity scaled by 2^64 (dlmm/accounts.ts). */
const POOL_FEE_GROWTH_Y_AT = 392;
/** A DLMM Pro position's header, and each slot's size, checkpoints and pending fees after its start (dlmm/accounts.ts). */
const POSITION_HEADER_SIZE = 144;
const POSITION_SLOT_SIZE = 128;
const SLOT_AT = {
  checkpointX: 64,
  checkpointY: 80,
  pendingX: 96,
  pendingY: 104,
};

/**
 * What a recorded token's position is owed in SOL right now, as DLMM Pro
 * counts it: what is pending in each slot, and what each slot's liquidity
 * earned since its checkpoint, the growth inside the range (the pool's, less
 * what lies below the floor and above the top) times the liquidity, over
 * 2^64. With the growth inside the range, which a claim makes every slot's
 * checkpoint.
 */
function dlmmFeesOwed(ledger: Ledger, token: RecordedToken) {
  const account = (at: string) => ledger.get(address(at))!;
  const pool = benchPoolOf({
    address: address(token.pool),
    mint: address(token.mint),
    pool: account(token.pool),
    floorTickArray: account(token.floorTickArray),
    topTickArray: account(token.topTickArray),
  });
  if (!pool) throw new Error("not a Bench pool on the made-up chain");
  const inside = (global: bigint, floor: bigint, top: bigint) => {
    const below = pool.tickCurrent >= pool.floor.tick ? floor : global - floor;
    const above = pool.tickCurrent < pool.top.tick ? top : global - top;
    return BigInt.asUintN(128, global - below - above);
  };
  const insideX = inside(
    pool.feeGrowthGlobalX,
    pool.floor.feeGrowthOutsideX,
    pool.top.feeGrowthOutsideX
  );
  const insideY = inside(
    pool.feeGrowthGlobalY,
    pool.floor.feeGrowthOutsideY,
    pool.top.feeGrowthOutsideY
  );
  let lamports = 0n;
  for (const slot of decodeDlmmPositionArray(account(token.position).data)
    .slots) {
    const liquidity =
      slot.unlockedLiquidity +
      slot.permanentLockedLiquidity +
      slot.vestingLiquidity;
    lamports +=
      slot.feePendingY +
      ((liquidity * BigInt.asUintN(128, insideY - slot.feeGrowthCheckpointY)) >>
        64n);
  }
  return { lamports, insideX, insideY };
}

/** The position's data with all its fees paid out: each slot's pending fees 0, its checkpoints the growth inside the range now. */
function dlmmPaidOut(ledger: Ledger, token: RecordedToken): Uint8Array {
  const { insideX, insideY } = dlmmFeesOwed(ledger, token);
  const data = Uint8Array.from(ledger.get(address(token.position))!.data);
  for (
    let at = POSITION_HEADER_SIZE;
    at < data.length;
    at += POSITION_SLOT_SIZE
  ) {
    data.set(getU128Encoder().encode(insideX), at + SLOT_AT.checkpointX);
    data.set(getU128Encoder().encode(insideY), at + SLOT_AT.checkpointY);
    data.set(getU64Encoder().encode(0n), at + SLOT_AT.pendingX);
    data.set(getU64Encoder().encode(0n), at + SLOT_AT.pendingY);
  }
  return data;
}

/**
 * `dlmm_collect_fees`, as fees.rs does it for a token of the recorded run
 * (the made-up chain has those pools only): its accounts must be the ones
 * written out by hand in app/lib/dlmm/test-instructions.ts, in their order.
 * DLMM Pro then pays the position everything it is owed (dlmmFeesOwed),
 * Bench's half goes to `["bench_fees"]`, and the owner's half, with the odd
 * lamport, stays in the token's SOL vault. The program's tests measured
 * 63,886 to 68,386 compute units and 11 calls (tests/dlmm_fees.rs).
 */
async function runDlmmCollectFees(
  ledger: Ledger,
  accounts: Address[]
): Promise<Ran> {
  const [payer, stateAddress] = accounts;
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const token = recordedTokenOfMint(state.mint);
  const names = await expectedAccounts(
    token,
    { payer, owner: state.owner },
    BENCH_PROGRAM_ADDRESS
  );
  if (
    !namesExactly(
      accounts,
      COLLECT_ACCOUNTS.map(([name]) => names[name])
    )
  )
    throw custom(2006, "ConstraintSeeds");
  if (state.phase !== SalePhase.Live)
    throw anchorError(BENCH_ERROR__NOT_LIVE, "NotLive");
  requireSwitchedOn(ledger, "collection");

  // The payer lends the wrapped-SOL account's rent, and has it back before
  // the instruction ends.
  debit(ledger, payer, TOKEN_ACCOUNT_RENT);
  credit(ledger, payer, TOKEN_ACCOUNT_RENT);

  const fees = dlmmFeesOwed(ledger, token).lamports;
  const half = fees / 2n;
  // Nothing for Bench: no fees, or its account doesn't exist yet and
  // couldn't take a half this small.
  if (
    half === 0n ||
    (ledger.get(names.benchFees)?.lamports ?? 0n) + half < rentFor(0)
  )
    throw anchorError(BENCH_ERROR__NOTHING_TO_COLLECT, "NothingToCollect");
  setData(ledger, address(token.position), dlmmPaidOut(ledger, token));
  credit(ledger, names.benchFees, half);
  credit(ledger, names.saleVault, fees - half);
  return { trace: 11, units: 68_386n };
}

/** `sweep_treasury`: everything in `["bench_fees"]` above its rent minimum, to the treasury in the settings. */
async function runSweepTreasury(
  ledger: Ledger,
  [globalAddress, benchFees, treasury]: Address[]
): Promise<Ran> {
  const settings = ofProgram(
    ledger,
    globalAddress,
    getGlobalSize(),
    GLOBAL_DISCRIMINATOR
  );
  if (!settings) throw custom(3012, "AccountNotInitialized");
  const global = getGlobalDecoder().decode(settings.data);
  if (global.treasury === SYSTEM_PROGRAM)
    throw anchorError(6066, "TreasuryNotSet");
  if (treasury !== global.treasury) throw anchorError(6067, "WrongTreasury");
  const lamports = (ledger.get(benchFees)?.lamports ?? 0n) - rentFor(0);
  if (lamports <= 0n) throw anchorError(6068, "NothingToSweep");
  if ((ledger.get(treasury)?.lamports ?? 0n) + lamports < rentFor(0))
    throw anchorError(6069, "TreasuryBelowRent");
  debit(ledger, benchFees, lamports);
  credit(ledger, treasury, lamports);
  return { trace: 2, units: 7_978n };
}

// ---------------------------------------------------------------- DLMM Pro's two steps, as the real program made them

/**
 * The rent of DLMM Pro's nine accounts of a pool, made in the launch's first
 * step (the pool, its oracle and two reserves, the position, its NFT's mint
 * and account, the two tick arrays), as the program's tests measured it
 * (docs/dlmm-pro.md, section 2, item 2). The real figure is a byte's rent
 * less for a pool whose address is a character shorter, which DLMM Pro
 * writes into the NFT's name; the made-up chain has the one.
 */
const DLMM_RENT = 25_967_760n;
/** The token's DLMM Pro record, `["dlmm_pool", mint]`. */
const DLMM_RECORD_RENT = rentFor(getDlmmPoolSize());
/**
 * The smallest of those nine is a token account: SOL sent to any of them
 * below this is below its rent.
 */
const DLMM_LEAST_RENT = TOKEN_ACCOUNT_RENT;
/**
 * The calls each step makes when nothing was sent to its addresses
 * beforehand, as the program's tests pin them (tests/dlmm_launch.rs): 56 of
 * a transaction's 64 together, 57 with the fill between them. The first
 * step's five more than before the launch's guard are the guard's way into
 * the pool; the second's one more is its way out.
 */
const DLMM_CREATE_POOL_CALLS = 37;
const DLMM_LAUNCH_CALLS = 19;
/**
 * The compute units the made-up chain charges the first step, and for each
 * call more than the 37: about what the program's tests measured (236,306
 * alone, 263,749 with every address funded above its rent, 285,926 below).
 */
const DLMM_CREATE_POOL_UNITS = 240_000n;
const DLMM_UNITS_PER_EXTRA_CALL = 2_500n;
/** The compute units it charges the second step: about what they measured (153,440 to 160,545). */
const DLMM_LAUNCH_UNITS = 157_000n;

/** Bench's DLMM Pro settings in the ledger; null without them. */
async function dlmmSettingsOf(ledger: Ledger): Promise<DlmmSettings | null> {
  const [at] = await findDlmmSettingsPda();
  const account = ofProgram(
    ledger,
    at,
    getDlmmSettingsSize(),
    DLMM_SETTINGS_DISCRIMINATOR
  );
  return account ? getDlmmSettingsDecoder().decode(account.data) : null;
}

/** A token's DLMM Pro record at `at`; null if there's none. */
function readDlmmRecordAt(ledger: Ledger, at: Address): DlmmPoolRecord | null {
  const account = ofProgram(
    ledger,
    at,
    getDlmmPoolSize(),
    DLMM_POOL_DISCRIMINATOR
  );
  return account ? getDlmmPoolDecoder().decode(account.data) : null;
}

/**
 * Bench's own accounts of a recorded token's DLMM Pro launch, worked out
 * here rather than with the app's helpers: its launch record, its vaults,
 * the launch payer and its wrapped SOL (benchAddressesOf), the settings, the
 * PDA that signs for Bench's config and the token's DLMM Pro record.
 */
async function benchAccountsOf(token: RecordedToken) {
  const mint = address(token.mint);
  const a = await benchAddressesOf(mint);
  const [[dlmmSettings], [poolCreator], dlmmRecord] = await Promise.all([
    findDlmmSettingsPda(),
    getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [DLMM_POOL_CREATOR_SEED],
    }),
    dlmmRecordAddress(mint),
  ]);
  return { ...a, dlmmSettings, poolCreator, dlmmRecord };
}

const namesExactly = (accounts: Address[], expected: Address[]) =>
  accounts.length === expected.length &&
  expected.every((account, i) => accounts[i] === account);

/**
 * Whether the program pays SOL into the wallet at `at`, as wallet.rs's
 * is_plain_wallet decides it (the audit's finding S003, 2026-11-26): an
 * account of the System Program without data, or nothing at all, as an
 * emptied wallet is. Lamports don't come into it.
 */
const plainWallet = (ledger: Ledger, at: Address) => {
  const account = ledger.get(at);
  return (
    account === undefined ||
    (account.owner === SYSTEM_PROGRAM && account.data.length === 0)
  );
};

/** Whether DLMM Pro can't create an account at `at`: one is there that the System Program doesn't own, or that has data. Lamports alone don't stop it. */
const inUse = (ledger: Ledger, at: Address) => {
  const account = ledger.get(at);
  return (
    account !== undefined &&
    (account.owner !== SYSTEM_PROGRAM || account.data.length > 0)
  );
};

/**
 * `dlmm_create_pool`, as create_pool.rs does it, for a token of the
 * recorded run (test-dlmm-launch.ts; the made-up chain has those pools
 * only, made through the recorded run's config): its accounts must be the
 * ones the real program named for that token, with the config the settings
 * name, then the program's refusals come in its order, and DLMM Pro's for a
 * pool that exists already. The payer pays the record's rent and the rent
 * of the launch's wrapped-SOL account, and lends the budget; what DLMM
 * Pro's rent leaves of it comes back. It writes the record, the account
 * that holds the position's NFT and the launch's wrapped-SOL account, empty.
 *
 * SOL sent beforehand to the nine addresses DLMM Pro creates makes it create
 * each in more calls: two more below its rent, and here one more above it.
 * The program's tests measured 55 calls with every one below its rent, as
 * here, and 45 with every one above, one fewer than here: either way the
 * two steps make more than a transaction's 64, and the first alone fits.
 * Four addresses below their rent are enough with the fill between the
 * steps: 37 + 8 + 1 + 19 = 65. SOL on Bench's own addresses of the step
 * adds no call.
 */
async function runDlmmCreatePool(
  ledger: Ledger,
  accounts: Address[],
  data: Uint8Array,
  env: Env
): Promise<Ran> {
  const [payer, , config, stateAddress] = accounts;
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const settings = await dlmmSettingsOf(ledger);
  if (!settings) throw custom(3012, "AccountNotInitialized");
  const token = recordedTokenOfMint(state.mint);
  const a = await benchAccountsOf(token);
  const expected = [
    payer,
    a.dlmmSettings,
    // The config the settings name (ConstraintAddress below).
    accounts[2],
    stateAddress,
    a.dlmmRecord,
    state.mint,
    WSOL_MINT_ADDRESS,
    a.launchPayer,
    a.poolCreator,
    a.tokenVault,
    ...[
      token.positionNftMint,
      token.positionNftAccount,
      token.position,
      token.pool,
      token.oracle,
      token.reserveX,
      token.reserveY,
      token.floorTickArray,
      token.topTickArray,
    ].map((at) => address(at)),
    DLMM_POOL_AUTHORITY_ADDRESS,
    DLMM_EVENT_AUTHORITY_ADDRESS,
    DLMM_PRO_PROGRAM_ADDRESS,
    TOKEN_PROGRAM_ADDRESS,
    TOKEN_2022_PROGRAM_ADDRESS,
    ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
    SYSTEM_PROGRAM,
    // The launch's wrapped-SOL account: the last of the step's own.
    a.launchWsol,
    BENCH_EVENT_AUTHORITY,
    BENCH_PROGRAM_ADDRESS,
  ];
  if (!namesExactly(accounts, expected)) throw custom(2006, "ConstraintSeeds");
  // Bench's config: none while the settings name none, and the one they name.
  if (settings.poolConfig === SYSTEM_PROGRAM)
    throw custom(6118, "DlmmConfigNotSet");
  if (config !== settings.poolConfig) throw custom(2012, "ConstraintAddress");
  // The record is created here: a second first step finds it in use.
  if (readDlmmRecordAt(ledger, a.dlmmRecord)) throw custom(0, "already in use");
  if (state.phase !== SalePhase.Closed) throw custom(6050, "SaleNotClosed");
  if (env.now >= state.closedAt + CLOSE_LAPSE)
    throw custom(6051, "CloseLapsed");
  if (settings.startingMarketCap === 0n || settings.floorSqrtPrice === 0n)
    throw custom(6053, "LaunchSettingsNotSet");
  if (state.presaleTotal === 0n) throw custom(6054, "EmptySale");
  // A pair has one pool through a config. Where someone else's stands, DLMM
  // Pro's creation fails in the System Program, as the record's does above.
  if (inUse(ledger, address(token.pool))) throw custom(0, "already in use");
  requireSwitchedOn(ledger, "launchFirstStep");

  let calls = DLMM_CREATE_POOL_CALLS + env.extraFirstStepCalls;
  for (const at of createdByFirstStep(token)) {
    const held = ledger.get(at)?.lamports ?? 0n;
    if (held > 0n) calls += held < DLMM_LEAST_RENT ? 2 : 1;
  }
  // The payer pays for the record and for what the launch's wrapped-SOL
  // account is short of its rent, and lends the budget. DLMM Pro's rent is
  // paid from the budget; the rest comes back.
  const rentBudget = getU64Decoder().decode(data, 8);
  const wrappedHeld = ledger.get(a.launchWsol)?.lamports ?? 0n;
  const wrappedShort =
    wrappedHeld < TOKEN_ACCOUNT_RENT ? TOKEN_ACCOUNT_RENT - wrappedHeld : 0n;
  debit(ledger, payer, DLMM_RECORD_RENT + wrappedShort + rentBudget);
  if (rentBudget < DLMM_RENT) throw custom(1, "insufficient lamports");
  credit(ledger, payer, rentBudget - DLMM_RENT);
  // The launch's wrapped-SOL account, the launch payer's: what was sent to
  // its address above its rent is wrapped SOL in it from here on.
  ledger.set(a.launchWsol, {
    address: a.launchWsol,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: wrappedHeld + wrappedShort,
    executable: false,
    data: tokenAccountData({
      mint: WSOL_MINT_ADDRESS,
      owner: a.launchPayer,
      amount: wrappedHeld + wrappedShort - TOKEN_ACCOUNT_RENT,
    }),
  });
  ledger.set(a.dlmmRecord, {
    address: a.dlmmRecord,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: DLMM_RECORD_RENT,
    executable: false,
    data: await dlmmRecordData(token, settings, env.now),
  });
  const nft = address(token.positionNftAccount);
  ledger.set(nft, {
    address: nft,
    owner: TOKEN_2022_PROGRAM_ADDRESS,
    lamports: (ledger.get(nft)?.lamports ?? 0n) + rentFor(170),
    executable: false,
    data: dlmmTokenAccountData(
      {
        mint: address(token.positionNftMint),
        owner: stateAddress,
        amount: 1n,
      },
      true
    ),
  });
  return {
    trace: calls,
    units:
      DLMM_CREATE_POOL_UNITS +
      DLMM_UNITS_PER_EXTRA_CALL * BigInt(calls - DLMM_CREATE_POOL_CALLS),
  };
}

/**
 * `dlmm_launch`, as launch.rs does it: every DLMM Pro account the one the
 * token's DLMM Pro record names (WrongDlmmAccount), then the program's
 * refusals in its order. It leaves what the real launch of the recorded
 * token left: the pool, its two tick arrays and the position byte for byte,
 * the launch record on DLMM Pro, the payout vault holding the tokens the
 * sale bought, the pool's SOL account. It takes the recorded sale only: the
 * accounts it writes are the real ones, made with that sale.
 */
async function runDlmmLaunch(
  ledger: Ledger,
  accounts: Address[],
  env: Env
): Promise<Ran> {
  const [payer, stateAddress, recordAddress] = accounts;
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const dlmm = readDlmmRecordAt(ledger, recordAddress);
  if (!dlmm) throw custom(3012, "AccountNotInitialized");
  const token = recordedTokenOfMint(state.mint);
  const a = await benchAccountsOf(token);
  const expected = [
    payer,
    stateAddress,
    a.dlmmRecord,
    a.launchRecord,
    state.mint,
    WSOL_MINT_ADDRESS,
    a.tokenVault,
    a.saleVault,
    a.payoutVault,
    a.launchPayer,
    a.launchWsol,
    dlmm.pool,
    dlmm.oracle,
    dlmm.reserveX,
    dlmm.reserveY,
    dlmm.position,
    dlmm.positionNftAccount,
    dlmm.tickArrayLower,
    dlmm.tickArrayUpper,
    address(token.bitmapExtension),
    DLMM_POOL_AUTHORITY_ADDRESS,
    DLMM_EVENT_AUTHORITY_ADDRESS,
    DLMM_PRO_PROGRAM_ADDRESS,
    MEMO_PROGRAM_ADDRESS,
    TOKEN_PROGRAM_ADDRESS,
    SYSTEM_PROGRAM,
    (await fillAddressesOf(state.mint, state.closedAt)).book,
    BENCH_EVENT_AUTHORITY,
    BENCH_PROGRAM_ADDRESS,
  ];
  if (!namesExactly(accounts, expected)) throw custom(6082, "WrongDlmmAccount");
  // The launch record is created here: a second launch finds it in use.
  if (readRecord(ledger, a.launchRecord)) throw custom(0, "already in use");
  if (state.phase !== SalePhase.Closed) throw custom(6050, "SaleNotClosed");
  if (env.now >= state.closedAt + CLOSE_LAPSE)
    throw custom(6051, "CloseLapsed");
  const presale = state.presaleTotal;
  if (presale === 0n) throw custom(6054, "EmptySale");
  // The close's fill must have run: the launch buys with its total, and
  // the rest of the sale moves into the book for the refunds.
  const bookAddress = accounts[26];
  const book = readBookAt(ledger, bookAddress);
  if (!book) throw custom(3012, "AccountNotInitialized");
  if (book.phase !== FillPhase.Filled)
    throw custom(BENCH_ERROR__NOT_FILLED, "NotFilled");
  const buy = book.total;
  const refunds = presale - buy;
  const launch = recordedLaunch(token.name);
  if (buy !== BigInt(launch.presaleLamports))
    throw new Error("the made-up chain has the recorded sale's accounts only");
  requireSwitchedOn(ledger, "launchSecondStep");

  // The payer pays for the launch record and the payout vault. The launch's
  // wrapped-SOL account is closed: its rent, which the first step's payer
  // paid, and whatever was sent to it go to this step's payer. (A pool from
  // before the launch's guard has none: the step creates and closes it, and
  // the payer is lent its rent in between.)
  debit(ledger, payer, LAUNCH_RECORD_RENT + TOKEN_ACCOUNT_RENT);
  const wrapped = ledger.get(a.launchWsol);
  if (wrapped && wrapped.owner === TOKEN_PROGRAM_ADDRESS) {
    credit(ledger, payer, wrapped.lamports);
    ledger.delete(a.launchWsol);
  }
  debit(ledger, a.saleVault, presale);
  credit(ledger, bookAddress, refunds);
  writeBook(ledger, bookAddress, {
    ...book,
    phase: FillPhase.Launched,
    refunds,
  });
  const put = (at: Address, owner: Address, bytesOf: Uint8Array) => {
    const held = ledger.get(at)?.lamports ?? 0n;
    const rent = rentFor(bytesOf.length);
    ledger.set(at, {
      address: at,
      owner,
      lamports: held > rent ? held : rent,
      executable: false,
      data: bytesOf,
    });
  };
  put(dlmm.pool, DLMM_PRO_PROGRAM_ADDRESS, bytes(launch.pool));
  put(
    dlmm.tickArrayLower,
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(launch.floorTickArray)
  );
  put(
    dlmm.tickArrayUpper,
    DLMM_PRO_PROGRAM_ADDRESS,
    bytes(launch.topTickArray)
  );
  put(dlmm.position, DLMM_PRO_PROGRAM_ADDRESS, bytes(launch.position));
  // The pool's SOL account: what the buy paid in.
  put(
    dlmm.reserveY,
    TOKEN_PROGRAM_ADDRESS,
    tokenAccountData({
      mint: WSOL_MINT_ADDRESS,
      owner: DLMM_POOL_AUTHORITY_ADDRESS,
      amount: buy,
    })
  );
  const bought = BigInt(launch.tokensBought);
  put(
    a.launchRecord,
    BENCH_PROGRAM_ADDRESS,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint: state.mint,
        pool: dlmm.pool,
        position: dlmm.position,
        launchedAt: env.now,
        tokensBought: bought,
        unpaidTickets: state.depositors,
        bump: 255,
        payoutVaultBump: 254,
        positionNftMintBump: dlmm.positionNftMintBump,
        restartPending: false,
        pulls: 0,
        lastPullAt: 0n,
        amm: AMM_DLMM_PRO,
        filledTotal: buy,
        parkedTokens: 0n,
        reserved: new Uint8Array(34),
      })
    )
  );
  put(
    a.payoutVault,
    TOKEN_PROGRAM_ADDRESS,
    tokenAccountData({ mint: state.mint, owner: stateAddress, amount: bought })
  );
  // The supply is in the pool.
  setTokenAmount(ledger, a.tokenVault, 0n);
  setData(
    ledger,
    stateAddress,
    Uint8Array.from(
      getTokenStateEncoder().encode({ ...state, phase: SalePhase.Live })
    )
  );
  env.tamperDlmmLaunch?.(ledger, token);
  // The refunds' move into the book is one call more.
  return {
    trace: DLMM_LAUNCH_CALLS + (refunds > 0n ? 1 : 0),
    units: DLMM_LAUNCH_UNITS,
  };
}

// ---------------------------------------------------------------- the fill, in memory (instructions/fill.rs)

/**
 * The orders account as fill.rs lays it out: a 56-byte header (its
 * discriminator, the mint, the close, the capacity), then 80 bytes an order
 * (the ticket, amount, level, fill, weight as a u128, stopped), then three
 * index arrays of 4 bytes an order, which the launcher never reads and this
 * chain leaves at zero.
 */
const ORDERS_DISCRIMINATOR = [54, 121, 95, 129, 188, 176, 245, 94];
const ORDERS_HEADER = 56;
const ORDER_ENTRY = 80;
/** An account grows by at most this much in one instruction. */
const MAX_DATA_INCREASE = 10_240;
const ordersSizeOf = (capacity: number) =>
  ORDERS_HEADER + capacity * (ORDER_ENTRY + 12);
const REVEAL_DEADLINE = 86_400n;
const NO_LIMIT_LEVEL = (1n << 64n) - 1n;
const FILL_BOOK_RENT = rentFor(getFillBookSize());
/** A wallet without data: the least it may hold. */
const WALLET_MINIMUM = rentFor(0);
const REFUND_WAITING_SEAL = new Uint8Array(32).fill(0xff);

/** What this chain's fill takes for `orders` orders stopped in one call. */
const fillUnits = (orders: number) => 30_000n + 1_800n * BigInt(orders);

type FakeOrder = {
  ticket: Address;
  amount: bigint;
  level: bigint;
  fill: bigint;
  weight: bigint;
};

const closeSeed = (closedAt: bigint) => getI64Encoder().encode(closedAt);

/** A close's fill book and orders, `["fill_book" | "fill_orders", mint, closed_at]`. */
async function fillAddressesOf(mint: Address, closedAt: bigint) {
  const seeds = (seed: ArrayLike<number>) => [
    Uint8Array.from(seed),
    getAddressEncoder().encode(mint),
    closeSeed(closedAt),
  ];
  const [book] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: seeds(FILL_BOOK_SEED),
  });
  const [orders] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: seeds(FILL_ORDERS_SEED),
  });
  return { book, orders };
}

function readBookAt(ledger: Ledger, at: Address): FillBook | null {
  const account = ofProgram(
    ledger,
    at,
    getFillBookSize(),
    FILL_BOOK_DISCRIMINATOR
  );
  return account ? getFillBookDecoder().decode(account.data) : null;
}

function writeBook(ledger: Ledger, at: Address, book: FillBook) {
  setData(ledger, at, Uint8Array.from(getFillBookEncoder().encode(book)));
}

/** The first `count` orders of the orders account at `at`. */
function readOrdersAt(ledger: Ledger, at: Address, count: number): FakeOrder[] {
  const data = ledger.get(at)?.data;
  if (!data) return [];
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const orders: FakeOrder[] = [];
  for (let i = 0; i < count; i++) {
    const entry = ORDERS_HEADER + i * ORDER_ENTRY;
    orders.push({
      ticket: getAddressDecoder().decode(data.subarray(entry, entry + 32)),
      amount: view.getBigUint64(entry + 32, true),
      level: view.getBigUint64(entry + 40, true),
      fill: view.getBigUint64(entry + 48, true),
      weight:
        view.getBigUint64(entry + 56, true) |
        (view.getBigUint64(entry + 64, true) << 64n),
    });
  }
  return orders;
}

/** The orders account's bytes with `orders` as its first entries: a copy, so a transaction that fails leaves the ledger as it was. */
function writeOrders(
  ledger: Ledger,
  at: Address,
  orders: readonly FakeOrder[]
) {
  const data = Uint8Array.from(ledger.get(at)?.data ?? []);
  const view = new DataView(data.buffer);
  orders.forEach((order, i) => {
    const entry = ORDERS_HEADER + i * ORDER_ENTRY;
    data.set(getAddressEncoder().encode(order.ticket), entry);
    view.setBigUint64(entry + 32, order.amount, true);
    view.setBigUint64(entry + 40, order.level, true);
    view.setBigUint64(entry + 48, order.fill, true);
    view.setBigUint64(entry + 56, order.weight & ((1n << 64n) - 1n), true);
    view.setBigUint64(entry + 64, order.weight >> 64n, true);
  });
  setData(ledger, at, data);
}

/** Whether the orders account at `at` is the book's, at its full size (fill.rs: is_orders_of). */
function isOrdersOf(ledger: Ledger, at: Address, book: FillBook): boolean {
  const account = ledger.get(at);
  return (
    !!account &&
    account.owner === BENCH_PROGRAM_ADDRESS &&
    account.data.length === ordersSizeOf(book.capacity) &&
    ORDERS_DISCRIMINATOR.every((byte, i) => account.data[i] === byte)
  );
}

/** A sale that is closed and whose close hasn't lapsed (fill.rs: require_closed). */
function requireClosed(state: TokenState, env: Env) {
  if (state.phase !== SalePhase.Closed)
    throw custom(BENCH_ERROR__SALE_NOT_CLOSED, "SaleNotClosed");
  if (env.now >= state.closedAt + CLOSE_LAPSE)
    throw custom(BENCH_ERROR__CLOSE_LAPSED, "CloseLapsed");
}

/** The state and the close's book and orders the instruction names, the seeds checked. */
async function closeOf(
  ledger: Ledger,
  stateAddress: Address,
  bookAddress: Address,
  ordersAddress: Address
) {
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const at = await fillAddressesOf(state.mint, state.closedAt);
  if (bookAddress !== at.book || ordersAddress !== at.orders)
    throw custom(2006, "ConstraintSeeds");
  return state;
}

/** `open_fill_book`: creates the close's book, or grows its orders by up to 10,240 bytes. */
async function runOpenFillBook(
  ledger: Ledger,
  [payer, stateAddress, bookAddress, ordersAddress]: Address[],
  env: Env
): Promise<Ran> {
  const state = await closeOf(ledger, stateAddress, bookAddress, ordersAddress);
  requireClosed(state, env);
  let trace = 1;
  let book = readBookAt(ledger, bookAddress);
  if (!book) {
    const held = ledger.get(bookAddress)?.lamports ?? 0n;
    if (held < FILL_BOOK_RENT) debit(ledger, payer, FILL_BOOK_RENT - held);
    book = {
      discriminator: FILL_BOOK_DISCRIMINATOR,
      mint: state.mint,
      closedAt: state.closedAt,
      capacity: state.depositors,
      count: 0,
      phase: FillPhase.Revealing,
      curveM: 0n,
      nextByAmount: 0,
      nextByLevel: 0,
      active: 0,
      inGroup: false,
      groupLevel: 0n,
      stoppedTotal: 0n,
      level: 0n,
      pool: 0n,
      weightSum: 0n,
      total: 0n,
      totalWeight: 0n,
      refunds: 0n,
      bump: 255,
      ordersBump: 254,
      reserved: new Uint8Array(32),
    };
    ledger.set(bookAddress, {
      address: bookAddress,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: held < FILL_BOOK_RENT ? FILL_BOOK_RENT : held,
      executable: false,
      data: Uint8Array.from(getFillBookEncoder().encode(book)),
    });
    trace += 1;
  }
  if (book.phase !== FillPhase.Revealing)
    throw custom(BENCH_ERROR__REVEAL_CLOSED, "RevealClosed");
  const full = ordersSizeOf(book.capacity);
  const existing = ledger.get(ordersAddress);
  const ours = existing?.owner === BENCH_PROGRAM_ADDRESS;
  const current = ours ? existing!.data.length : 0;
  if (ours && current >= full)
    throw custom(BENCH_ERROR__FILL_BOOK_FULL, "FillBookFull");
  const target = Math.min(full, current + MAX_DATA_INCREASE);
  const held = existing?.lamports ?? 0n;
  const rent = rentFor(target);
  if (held < rent) {
    debit(ledger, payer, rent - held);
    trace += 1;
  }
  const data = new Uint8Array(target);
  if (ours) data.set(existing!.data);
  else {
    data.set(ORDERS_DISCRIMINATOR, 0);
    data.set(getAddressEncoder().encode(state.mint), 8);
    data.set(closeSeed(state.closedAt), 40);
    new DataView(data.buffer).setUint32(48, book.capacity, true);
    // The System Program's allocate and assign.
    trace += 2;
  }
  ledger.set(ordersAddress, {
    address: ordersAddress,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: held < rent ? rent : held,
    executable: false,
    data,
  });
  return { trace, units: 12_000n };
}

/** `reveal_orders`: each ticket named after the instruction's own accounts, with its level and secret. */
async function runRevealOrders(
  ledger: Ledger,
  accounts: Address[],
  data: Uint8Array,
  env: Env
): Promise<Ran> {
  const [stateAddress, bookAddress, ordersAddress, ...tickets] = accounts;
  const state = await closeOf(ledger, stateAddress, bookAddress, ordersAddress);
  requireClosed(state, env);
  const { levels, secrets } =
    getRevealOrdersInstructionDataDecoder().decode(data);
  if (levels.length !== tickets.length || secrets.length !== tickets.length)
    throw custom(BENCH_ERROR__BAD_REVEAL_DATA, "BadRevealData");
  const book = readBookAt(ledger, bookAddress);
  if (!book) throw custom(3012, "AccountNotInitialized");
  if (book.phase !== FillPhase.Revealing)
    throw custom(BENCH_ERROR__REVEAL_CLOSED, "RevealClosed");
  if (!isOrdersOf(ledger, ordersAddress, book))
    throw custom(BENCH_ERROR__WRONG_FILL_ORDERS, "WrongFillOrders");
  const orders = readOrdersAt(ledger, ordersAddress, book.count);
  for (const [i, ticketAddress] of tickets.entries()) {
    const held = ledger.get(ticketAddress);
    // A closed ticket is no order (ticket.rs: Ticket::read).
    if (!held || (held.owner === SYSTEM_PROGRAM && held.data.length === 0))
      continue;
    const ticket = readTicketAt(ledger, ticketAddress);
    if (!ticket || ticket.mint !== state.mint)
      throw custom(BENCH_ERROR__WRONG_PAYOUT_TICKET, "WrongPayoutTicket");
    if (ticket.amount === 0n) continue;
    const seal = Uint8Array.from(ticket.seal);
    const unsealed = seal.every((byte) => byte === 0);
    if (
      !unsealed &&
      toHex(
        await sealOf(
          state.mint,
          ticket.depositor,
          levels[i],
          Uint8Array.from(secrets[i])
        )
      ) !== toHex(seal)
    )
      throw custom(BENCH_ERROR__WRONG_SEAL, "WrongSeal");
    // Revealed already: not again.
    if (orders.some((order) => order.ticket === ticketAddress)) continue;
    if (orders.length >= book.capacity)
      throw custom(BENCH_ERROR__TOO_MANY_ORDERS, "TooManyOrders");
    orders.push({
      ticket: ticketAddress,
      amount: ticket.amount,
      level: unsealed ? NO_LIMIT_LEVEL : levels[i],
      fill: 0n,
      weight: 0n,
    });
  }
  writeOrders(ledger, ordersAddress, orders);
  writeBook(ledger, bookAddress, { ...book, count: orders.length });
  return { trace: 1, units: 30_000n + 4_000n * BigInt(tickets.length) };
}

/**
 * `fill_orders`: runs once every order is in or the deadline has passed.
 * This chain works out the whole fill at once (fill.ts: fillOrders, the
 * program's model) and stops `max(1, maxOrders)` orders a call, as the
 * program's budget does.
 */
async function runFillOrders(
  ledger: Ledger,
  [stateAddress, dlmmPoolAddress, bookAddress, ordersAddress]: Address[],
  data: Uint8Array,
  env: Env
): Promise<Ran> {
  const state = await closeOf(ledger, stateAddress, bookAddress, ordersAddress);
  const dlmm = readDlmmRecordAt(ledger, dlmmPoolAddress);
  const book = readBookAt(ledger, bookAddress);
  if (!dlmm || !book) throw custom(3012, "AccountNotInitialized");
  if (dlmm.mint !== state.mint) throw custom(2006, "ConstraintSeeds");
  requireClosed(state, env);
  const { maxOrders } = getFillOrdersInstructionDataDecoder().decode(data);
  let active = book.active;
  let curveM = book.curveM;
  if (book.phase === FillPhase.Revealing) {
    if (
      book.count !== book.capacity &&
      env.now < book.closedAt + REVEAL_DEADLINE
    )
      throw custom(BENCH_ERROR__REVEAL_PENDING, "RevealPending");
    if (book.count === 0)
      throw custom(BENCH_ERROR__NOTHING_REVEALED, "NothingRevealed");
    active = book.count;
    curveM = fillCurveM(dlmm.floorSqrtPrice);
  } else if (book.phase !== FillPhase.Filling)
    throw custom(BENCH_ERROR__ALREADY_FILLED, "AlreadyFilled");
  if (!isOrdersOf(ledger, ordersAddress, book))
    throw custom(BENCH_ERROR__WRONG_FILL_ORDERS, "WrongFillOrders");
  const stops = Math.min(active, Math.max(1, maxOrders));
  const units = fillUnits(stops);
  if (active > stops) {
    writeBook(ledger, bookAddress, {
      ...book,
      phase: FillPhase.Filling,
      active: active - stops,
      curveM,
    });
    return { trace: 1, units };
  }
  const orders = readOrdersAt(ledger, ordersAddress, book.count);
  const result = fillOrders(
    orders.map(({ amount, level }) => ({ amount, level })),
    dlmm.floorSqrtPrice
  );
  writeOrders(
    ledger,
    ordersAddress,
    orders.map((order, i) => ({
      ...order,
      fill: result.fills[i],
      weight: result.weights[i],
    }))
  );
  writeBook(ledger, bookAddress, {
    ...book,
    phase: FillPhase.Filled,
    active: 0,
    curveM,
    stoppedTotal: result.total,
    pool: result.total,
    total: result.total,
    totalWeight: result.totalWeight,
  });
  return { trace: 1, units };
}

/** `claim_refund`: a refund that waited in its ticket, to the wallet, once it can take it: never into one that isn't a plain wallet. */
async function runClaimRefund(
  ledger: Ledger,
  [, benchPayer, ticketAddress, wallet]: Address[]
): Promise<Ran> {
  const global = await settingsOf(ledger);
  if (global.benchPayer !== benchPayer)
    throw custom(BENCH_ERROR__NOT_BENCH_PAYER, "NotBenchPayer");
  const ticket = readTicketAt(ledger, ticketAddress);
  if (!ticket) throw custom(3012, "AccountNotInitialized");
  if (wallet !== ticket.depositor)
    throw custom(BENCH_ERROR__WRONG_PAYOUT_WALLET, "WrongPayoutWallet");
  const besideTokens = tokensWaitingIn(ticket.seal) !== null;
  if ((!refundWaits(ticket.seal) && !besideTokens) || ticket.amount === 0n)
    throw custom(BENCH_ERROR__REFUND_NOT_WAITING, "RefundNotWaiting");
  if (!plainWallet(ledger, wallet))
    throw custom(BENCH_ERROR__WALLET_NOT_PLAIN, "WalletNotPlain");
  if ((ledger.get(wallet)?.lamports ?? 0n) + ticket.amount < WALLET_MINIMUM)
    throw custom(BENCH_ERROR__WALLET_BELOW_RENT, "WalletBelowRent");
  debit(ledger, ticketAddress, ticket.amount);
  credit(ledger, wallet, ticket.amount);
  // Beside tokens that wait, the ticket stays for them, empty (H-04).
  if (besideTokens) {
    setData(
      ledger,
      ticketAddress,
      Uint8Array.from(getTicketEncoder().encode({ ...ticket, amount: 0n }))
    );
    return { trace: 1, units: 8_000n };
  }
  credit(ledger, benchPayer, ledger.get(ticketAddress)?.lamports ?? 0n);
  ledger.delete(ticketAddress);
  return { trace: 1, units: 8_000n };
}

/**
 * `claim_tokens`, as payout.rs does it (H-04): the tokens that wait in a
 * ticket, into a clean token account of its depositor's: their associated
 * one by anyone, another only with their signature. The ticket closes, or
 * keeps a refund that waits beside them as REFUND_WAITING; the last claim
 * after the last payout empties the payout vault into the token vault and
 * closes it.
 */
async function runClaimTokens(
  ledger: Ledger,
  [
    ,
    benchPayer,
    stateAddress,
    recordAddress,
    payoutVault,
    tokenVault,
    ticketAddress,
    depositor,
    destination,
  ]: Address[],
  signers: readonly Address[]
): Promise<Ran> {
  const global = await settingsOf(ledger);
  if (global.benchPayer !== benchPayer)
    throw custom(BENCH_ERROR__NOT_BENCH_PAYER, "NotBenchPayer");
  const state = readState(ledger, stateAddress);
  const record = readRecord(ledger, recordAddress);
  const ticket = readTicketAt(ledger, ticketAddress);
  const vault = readTokenAt(ledger, payoutVault);
  if (!state || !record || !ticket || !vault)
    throw custom(3012, "AccountNotInitialized");
  if (state.mint !== ticket.mint)
    throw custom(BENCH_ERROR__WRONG_MINT, "WrongMint");
  // The token's accounts at the addresses their seeds give, as Anchor
  // checks them (the ticket's aren't: tests place tickets where they like,
  // as the fake payout takes them).
  const [stateAt] = await findTokenStatePda({ owner: state.owner });
  const at = await benchAddressesOf(state.mint);
  if (
    stateAddress !== stateAt ||
    recordAddress !== at.launchRecord ||
    payoutVault !== at.payoutVault ||
    tokenVault !== at.tokenVault
  )
    throw custom(2006, "ConstraintSeeds");
  if (depositor !== ticket.depositor)
    throw custom(BENCH_ERROR__WRONG_PAYOUT_WALLET, "WrongPayoutWallet");
  if ((ledger.get(depositor)?.owner ?? SYSTEM_PROGRAM) !== SYSTEM_PROGRAM)
    throw custom(BENCH_ERROR__WALLET_NOT_SYSTEM_OWNED, "WalletNotSystemOwned");
  const to = readTokenAt(ledger, destination);
  if (!to) throw custom(3012, "AccountNotInitialized");
  if (to.mint !== ticket.mint || !takesPayout(ledger, destination, depositor))
    throw custom(BENCH_ERROR__DESTINATION_NOT_CLEAN, "DestinationNotClean");
  const [associated] = await findAssociatedTokenPda({
    owner: depositor,
    mint: ticket.mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  if (destination !== associated && !signers.includes(depositor))
    throw custom(
      BENCH_ERROR__OTHER_ACCOUNT_NEEDS_DEPOSITOR,
      "OtherAccountNeedsDepositor"
    );
  // The handler's own check, after the accounts'.
  const tokens = tokensWaitingIn(ticket.seal);
  if (tokens === null)
    throw custom(BENCH_ERROR__TOKENS_NOT_WAITING, "TokensNotWaiting");
  setTokenAmount(ledger, payoutVault, vault.amount - tokens);
  setTokenAmount(ledger, destination, to.amount + tokens);
  const parked = record.parkedTokens - tokens;
  setData(
    ledger,
    recordAddress,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({ ...record, parkedTokens: parked })
    )
  );
  let trace = 2;
  if (parked === 0n && record.unpaidTickets === 0) {
    const left = vault.amount - tokens;
    if (left > 0n) {
      const unsold = readTokenAt(ledger, tokenVault);
      setTokenAmount(ledger, tokenVault, (unsold?.amount ?? 0n) + left);
      trace += 1;
    }
    credit(ledger, benchPayer, ledger.get(payoutVault)?.lamports ?? 0n);
    ledger.delete(payoutVault);
    trace += 1;
  }
  if (ticket.amount > 0n)
    setData(
      ledger,
      ticketAddress,
      Uint8Array.from(
        getTicketEncoder().encode({ ...ticket, seal: REFUND_WAITING_SEAL })
      )
    );
  else {
    credit(ledger, benchPayer, ledger.get(ticketAddress)?.lamports ?? 0n);
    ledger.delete(ticketAddress);
  }
  return { trace, units: 22_000n };
}

/** `close_stale_fill_book`: the book of a close that lapsed or that a newer close replaced. */
async function runCloseStaleFillBook(
  ledger: Ledger,
  [, benchPayer, stateAddress, bookAddress, ordersAddress]: Address[],
  env: Env
): Promise<Ran> {
  const global = await settingsOf(ledger);
  if (global.benchPayer !== benchPayer)
    throw custom(BENCH_ERROR__NOT_BENCH_PAYER, "NotBenchPayer");
  const state = readState(ledger, stateAddress);
  const book = readBookAt(ledger, bookAddress);
  if (!state || !book) throw custom(3012, "AccountNotInitialized");
  if (state.mint !== book.mint)
    throw custom(BENCH_ERROR__WRONG_MINT, "WrongMint");
  const at = await fillAddressesOf(book.mint, book.closedAt);
  if (bookAddress !== at.book || ordersAddress !== at.orders)
    throw custom(2006, "ConstraintSeeds");
  const lapsed =
    state.phase === SalePhase.Closed && env.now >= state.closedAt + CLOSE_LAPSE;
  if (
    book.phase === FillPhase.Launched ||
    (book.closedAt === state.closedAt && !lapsed)
  )
    throw custom(BENCH_ERROR__FILL_BOOK_IN_USE, "FillBookInUse");
  for (const at of [ordersAddress, bookAddress]) {
    const account = ledger.get(at);
    if (!account || account.owner !== BENCH_PROGRAM_ADDRESS) continue;
    credit(ledger, benchPayer, account.lamports);
    ledger.delete(at);
  }
  return { trace: 1, units: 6_000n };
}

/**
 * Runs `sent` on a copy of `ledger`, as the cluster would: all of it or
 * nothing. The fee is the payer's either way.
 */
async function runTransaction(
  ledger: Ledger,
  sent: Sent,
  env: Env
): Promise<{
  err: unknown;
  logs: string[];
  units: bigint;
  fee: bigint;
  after: Ledger;
}> {
  const fee =
    LAMPORTS_PER_SIGNATURE * BigInt(sent.signers.length) +
    (sent.config.priorityFeeLamports ?? 0n);
  const failed = (err: unknown, log: string, units = 0n) => ({
    err,
    logs: [`Program log: ${log}`],
    units,
    fee,
    after: ledger,
  });
  if (sent.accounts > MAX_ACCOUNTS)
    return failed("SanitizeFailure", "too many accounts");
  if ((ledger.get(sent.feePayer)?.lamports ?? 0n) < fee)
    return failed("InsufficientFundsForFee", "the payer can't pay the fee");
  const work: Ledger = new Map(ledger);
  debit(work, sent.feePayer, fee);
  let trace = 0;
  let units = 0n;
  for (const [index, instruction] of sent.instructions.entries()) {
    try {
      const ran =
        instruction.kind === "payout"
          ? await runPayout(work, instruction.accounts, env)
          : instruction.kind === "sweep-treasury"
            ? await runSweepTreasury(work, instruction.accounts)
            : instruction.kind === "dlmm-create-pool"
              ? await runDlmmCreatePool(
                  work,
                  instruction.accounts,
                  instruction.data,
                  env
                )
              : instruction.kind === "dlmm-launch"
                ? await runDlmmLaunch(work, instruction.accounts, env)
                : instruction.kind === "dlmm-collect-fees"
                  ? await runDlmmCollectFees(work, instruction.accounts)
                  : instruction.kind === "open-fill-book"
                    ? await runOpenFillBook(work, instruction.accounts, env)
                    : instruction.kind === "reveal-orders"
                      ? await runRevealOrders(
                          work,
                          instruction.accounts,
                          instruction.data,
                          env
                        )
                      : instruction.kind === "fill-orders"
                        ? await runFillOrders(
                            work,
                            instruction.accounts,
                            instruction.data,
                            env
                          )
                        : instruction.kind === "claim-refund"
                          ? await runClaimRefund(work, instruction.accounts)
                          : instruction.kind === "claim-tokens"
                            ? await runClaimTokens(
                                work,
                                instruction.accounts,
                                sent.signers
                              )
                            : instruction.kind === "close-stale-fill-book"
                              ? await runCloseStaleFillBook(
                                  work,
                                  instruction.accounts,
                                  env
                                )
                              : await runCloseTicket(
                                  work,
                                  instruction.accounts,
                                  env
                                );
      trace += ran.trace;
      units += ran.units;
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      return failed(
        { InstructionError: [index, error.reason] },
        error.message,
        units
      );
    }
    if (trace > MAX_TRACE)
      return failed(
        { InstructionError: [index, "MaxInstructionTraceLengthExceeded"] },
        "trace",
        units
      );
    if (units > BigInt(sent.config.computeUnitLimit ?? 0))
      return failed(
        { InstructionError: [index, "ComputationalBudgetExceeded"] },
        "compute budget",
        units
      );
  }
  return { err: null, logs: ["Program log: ok"], units, fee, after: work };
}

// ---------------------------------------------------------------- a cluster that runs them

type RpcOptions = {
  /** Which send of each transaction (across re-signs) lands, 1-based; 0: none. Default 1. */
  landOnSend?: number;
  /** Simulations answer this error for the transactions it picks. */
  simulationError?: (sent: Sent) => unknown;
  /** Blocks a blockhash stays valid for: blockHeight() advances one per call. Default 150. */
  blockhashLifetime?: number;
  /** A landing's status never shows (an RPC that lost it). */
  hideStatus?: boolean;
  /** The RPC throws on these calls, naming its own URL. */
  down?: boolean;
  /** Runs right before a transaction is simulated. */
  beforeSimulation?: (sent: Sent) => void | Promise<void>;
  /** Runs right before a transaction that is about to land. */
  beforeLanding?: (sent: Sent) => void | Promise<void>;
};

type FakeRpc = SenderRpc & {
  sends: Sent[];
  simulations: Sent[];
  landed: Sent[];
  blockhashes: number;
  options: RpcOptions;
  /** Starts counting each transaction's sends from one again (for `landOnSend`). */
  forgetSends(): void;
};

function createFakeRpc(chain: FakeChain, env: Env): FakeRpc {
  let height = 1_000n;
  const statuses = new Map<Signature, { confirmed: boolean; err: unknown }>();
  /** Signatures the cluster has processed: one never runs twice. */
  const processed = new Set<Signature>();
  /** The landing under way, which the next one waits for. */
  let landing: Promise<void> = Promise.resolve();
  const sendsOf = new Map<string, number>();
  const down = () => {
    if (rpc.options.down) throw new Error(`${SECRET_RPC_URL} refused`);
  };
  const rpc: FakeRpc = {
    sends: [],
    simulations: [],
    landed: [],
    blockhashes: 0,
    options: {},
    forgetSends: () => sendsOf.clear(),
    async latestBlockhash() {
      down();
      return {
        blockhash: testBlockhash(rpc.blockhashes++),
        lastValidBlockHeight:
          height + BigInt(rpc.options.blockhashLifetime ?? 150),
      };
    },
    async blockHeight() {
      height += 1n;
      return height;
    },
    async simulate(wire) {
      down();
      const sent = await decodeSent(wire);
      rpc.simulations.push(sent);
      await rpc.options.beforeSimulation?.(sent);
      const forced = rpc.options.simulationError?.(sent);
      if (forced)
        return {
          err: forced,
          logs: ["Program log: refused"],
          unitsConsumed: 1_000n,
        };
      const { err, logs, units } = await runTransaction(
        chain.accounts,
        sent,
        env
      );
      return { err, logs, unitsConsumed: units };
    },
    async send(wire) {
      const sent = await decodeSent(wire);
      rpc.sends.push(sent);
      if (processed.has(sent.signature)) return;
      const count = (sendsOf.get(identityOf(sent)) ?? 0) + 1;
      sendsOf.set(identityOf(sent), count);
      const landOn = rpc.options.landOnSend ?? 1;
      if (landOn === 0 || count !== landOn) return;
      processed.add(sent.signature);
      // The same instructions signed again later are a new transaction.
      sendsOf.delete(identityOf(sent));
      await rpc.options.beforeLanding?.(sent);
      // Transactions land one at a time, each on what the one before it
      // left, as a cluster orders them: two that ran on the same state
      // would otherwise undo each other's work.
      const previous = landing;
      let landed!: () => void;
      landing = new Promise<void>((resolve) => (landed = resolve));
      await previous;
      try {
        const ran = await runTransaction(chain.accounts, sent, env);
        if (ran.err) {
          // Landed and failed: nothing but the fee changes.
          if ((chain.accounts.get(sent.feePayer)?.lamports ?? 0n) >= ran.fee)
            debit(chain.accounts, sent.feePayer, ran.fee);
          statuses.set(sent.signature, { confirmed: true, err: ran.err });
          return;
        }
        chain.accounts.clear();
        for (const [at, account] of ran.after) chain.accounts.set(at, account);
        rpc.landed.push(sent);
        if (!rpc.options.hideStatus)
          statuses.set(sent.signature, { confirmed: true, err: null });
      } finally {
        landed();
      }
    },
    async signatureStatus(signature) {
      return statuses.get(signature) ?? null;
    },
  };
  return rpc;
}

// ---------------------------------------------------------------- a world to launch in

/**
 * Bench's own accounts of a token's launch: its launch record, its three
 * vaults, the launch payer and the launch's wrapped SOL. The program derives
 * them from the mint; here they come from their seeds, not from the app's
 * helpers.
 */
type BenchAddresses = {
  launchRecord: Address;
  tokenVault: Address;
  saleVault: Address;
  payoutVault: Address;
  launchPayer: Address;
  launchWsol: Address;
};

async function benchAddressesOf(mint: Address): Promise<BenchAddresses> {
  const key = getAddressEncoder().encode(mint);
  const [
    launchRecord,
    tokenVault,
    saleVault,
    payoutVault,
    launchPayer,
    launchWsol,
  ] = await Promise.all(
    [
      LAUNCH_SEED,
      TOKEN_VAULT_SEED,
      SALE_VAULT_SEED,
      PAYOUT_VAULT_SEED,
      LAUNCH_PAYER_SEED,
      LAUNCH_WSOL_SEED,
    ].map(
      async (seed) =>
        (
          await getProgramDerivedAddress({
            programAddress: BENCH_PROGRAM_ADDRESS,
            seeds: [seed, key],
          })
        )[0]
    )
  );
  return {
    launchRecord,
    tokenVault,
    saleVault,
    payoutVault,
    launchPayer,
    launchWsol,
  };
}

type SaleOf<A extends BenchAddresses> = {
  owner: Address;
  mint: Address;
  /** The token state's address. */
  state: Address;
  depositors: Address[];
  deposits: bigint[];
  /** The tickets, in the depositors' order. */
  tickets: Address[];
  presale: bigint;
  a: A;
};
/** A sale of a DLMM Pro world (`launchWorld`): Bench's own addresses of its launch. */
type BenchSale = SaleOf<BenchAddresses>;

/** Where a world's sales' addresses come from. */
type AddressesOf<A extends BenchAddresses> = (mint: Address) => Promise<A>;

/**
 * `revealed`: each closed sale's book is opened and every order in it
 * revealed straight on the chain, as Bench's own reveals leave them, so a
 * launch sends nothing but its own transactions (the fill runs inside the
 * launch's). Without it a launch opens the book and reveals first.
 */
type WorldOptions = {
  balance?: bigint;
  settings?: boolean;
  revealed?: boolean;
};

async function worldOf<A extends BenchAddresses>(
  addressesOf: AddressesOf<A>,
  options: WorldOptions = {}
) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const [globalAddress, globalBump] = await findGlobalPda();
  /**
   * The global settings with launches open (or without them). The
   * template, with the starting market cap, is in Bench's DLMM Pro
   * settings (`setDlmmSettings`).
   */
  const setSettings = (settings: { benchPayer?: Address } = {}) => {
    setData(
      chain.accounts,
      globalAddress,
      Uint8Array.from(
        getGlobalEncoder().encode({
          admin: SYSTEM_PROGRAM,
          passkeyOriginLen: 0,
          passkeyOrigin: new Uint8Array(64),
          bump: globalBump,
          benchPayer: settings.benchPayer ?? payer.address,
          approvalSigner: SYSTEM_PROGRAM,
          launchesOpen: true,
          templateFrozen: false,
          // Where the previous builds kept settings nothing reads now:
          // zero, as in an account created today.
          retired: new Uint8Array(76),
          // No treasury yet: unset reads as the zero address.
          treasury: SYSTEM_PROGRAM,
          benchFeesBump: 0,
          // No payer waits to confirm: unset reads as the zero address.
          pendingBenchPayer: SYSTEM_PROGRAM,
          // No admin waits to confirm either.
          pendingAdmin: SYSTEM_PROGRAM,
          retiredSwitch: 0,
          reserved: new Uint8Array(16),
        })
      )
    );
  };
  if (options.settings !== false) setSettings();
  /**
   * Bench's DLMM Pro settings as the recorded run had them (the template
   * for 100 SOL at tick spacing 32), with `change`; null removes the
   * account.
   */
  const setDlmmSettings = async (
    change: Partial<DlmmSettingsFields> | null = {}
  ) => {
    const [at] = await findDlmmSettingsPda();
    if (change === null) {
      chain.accounts.delete(at);
      return;
    }
    const data = dlmmSettingsData(await recordedDlmmSettings(change));
    chain.set({
      address: at,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  };
  credit(chain.accounts, payer.address, options.balance ?? 10n * SOL);

  const env: Env = {
    now: NOW,
    payoutsRefused: false,
    extraFirstStepCalls: 0,
  };
  const rpc = createFakeRpc(chain, env);
  let time = 0;
  const clock = {
    sleeps: [] as number[],
    now: () => time,
    sleep: async (ms: number) => {
      clock.sleeps.push(ms);
      time += ms;
    },
  };

  /** The tickets of `mint` that hold a deposit, as the chain has them now, in address order. */
  const unpaidTickets = (mint: Address): UnpaidTicket[] =>
    [...chain.accounts.keys()]
      .map((at) => ({ at, ticket: readTicketAt(chain.accounts, at) }))
      .flatMap(({ at, ticket }) =>
        ticket && ticket.mint === mint && ticket.amount > 0n
          ? [
              {
                address: at,
                depositor: ticket.depositor,
                amount: ticket.amount,
                seal: Uint8Array.from(ticket.seal),
              },
            ]
          : []
      )
      .sort((a, b) => (a.address < b.address ? -1 : 1));

  const deps: LauncherDependencies = {
    accounts: chain.reader,
    sender: { rpc, benchPayer: payer },
    listUnpaidTickets: async (mint) => unpaidTickets(mint),
    now: () => env.now,
    // The fake chain's blockhashes run out within seconds of fake time: a
    // height that passes one that soon is tested in bench-sender.test.ts.
    send: { sleep: clock.sleep, now: clock.now, minBlockhashLifetimeMs: 0 },
  };

  let nextNumber = 100;
  /**
   * A token with a trusted sale of `deposits` (one depositor each), in
   * `phase`: its accounts as create_token and the deposits leave them. A new
   * owner and mint, unless `token` names them.
   */
  async function addSale(
    deposits: bigint[],
    phase: SalePhase = SalePhase.Closed,
    closedAt: bigint = CLOSED_AT,
    token?: { owner: Address; mint: Address },
    more: {
      /** Whether each depositor's deposit opened their token account, as one does since H-11 (default); false: none is there. */
      opened?: boolean;
      /** Where the tickets go, in the deposits' order, instead of at their depositors' addresses: the payout's order goes by these. */
      tickets?: Address[];
    } = {}
  ): Promise<SaleOf<A>> {
    const opened = more.opened ?? true;
    const owner = token?.owner ?? (await generateKeyPairSigner()).address;
    const mint = token?.mint ?? (await generateKeyPairSigner()).address;
    await writeToken(chain, { owner, mint, number: nextNumber++, uri: URI });
    const [state] = await findTokenStatePda({ owner });
    const presale = deposits.reduce((sum, deposit) => sum + deposit, 0n);
    const stored = readState(chain.accounts, state)!;
    setData(
      chain.accounts,
      state,
      Uint8Array.from(
        getTokenStateEncoder().encode({
          ...stored,
          phase,
          presaleTotal: presale,
          depositors: deposits.filter((deposit) => deposit > 0n).length,
          closedAt: phase === SalePhase.Open ? 0n : closedAt,
        })
      )
    );
    const a = await addressesOf(mint);
    credit(chain.accounts, a.saleVault, presale);
    const depositors: Address[] = [];
    const tickets: Address[] = [];
    for (const [index, amount] of deposits.entries()) {
      const depositor = (await generateKeyPairSigner()).address;
      const ticket =
        more.tickets?.[index] ?? (await findTicketAddress(mint, depositor));
      chain.set({
        address: ticket,
        owner: BENCH_PROGRAM_ADDRESS,
        lamports: TICKET_RENT,
        executable: false,
        data: Uint8Array.from(
          getTicketEncoder().encode({
            depositor,
            mint,
            amount,
            lastApprovalExpiresAt: CLOSED_AT - 600n,
            bump: 255,
            seal: new Uint8Array(32),
          })
        ),
      });
      // The deposit opened the depositor's token account, paid by them (H-11).
      if (opened && amount > 0n)
        chain.set({
          address: (
            await findAssociatedTokenPda({
              owner: depositor,
              mint,
              tokenProgram: TOKEN_PROGRAM_ADDRESS,
            })
          )[0],
          owner: TOKEN_PROGRAM_ADDRESS,
          lamports: TOKEN_ACCOUNT_RENT,
          executable: false,
          data: tokenAccountData({ mint, owner: depositor, amount: 0n }),
        });
      depositors.push(depositor);
      tickets.push(ticket);
    }
    const sale = {
      owner,
      mint,
      state,
      depositors,
      deposits,
      tickets,
      presale,
      a,
    };
    if (
      options.revealed &&
      phase === SalePhase.Closed &&
      env.now < closedAt + CLOSE_LAPSE &&
      deposits.some((deposit) => deposit > 0n)
    )
      await revealAll(sale);
    return sale;
  }

  /**
   * The close's book opened and every order of `sale` revealed (each
   * without a limit: the tickets have no seal), straight on the chain, as
   * Bench's own reveals leave them.
   */
  async function revealAll(sale: {
    state: Address;
    mint: Address;
    tickets: Address[];
    deposits: bigint[];
  }) {
    const state = readState(chain.accounts, sale.state)!;
    const at = await fillAddressesOf(sale.mint, state.closedAt);
    const full = ordersSizeOf(state.depositors);
    do
      await runOpenFillBook(
        chain.accounts,
        [payer.address, sale.state, at.book, at.orders],
        env
      );
    while ((chain.accounts.get(at.orders)?.data.length ?? 0) < full);
    const tickets = sale.tickets.filter((_, i) => sale.deposits[i] > 0n);
    await runRevealOrders(
      chain.accounts,
      [sale.state, at.book, at.orders, ...tickets],
      Uint8Array.from(
        getRevealOrdersInstructionDataEncoder().encode({
          levels: tickets.map(() => NO_LIMIT_LEVEL),
          secrets: tickets.map(() => new Uint8Array(32)),
        })
      ),
      env
    );
  }

  /**
   * A token of the real program's recorded run (test-dlmm-launch.ts) with
   * its recorded trusted sale, closed: the owner and the mint it was
   * launched with, the sale split among `depositors`, or into `deposits`
   * (which must add up to the recorded sale).
   */
  async function addRecordedSale(
    name: string,
    options: {
      depositors?: number;
      deposits?: bigint[];
      closedAt?: bigint;
      phase?: SalePhase;
      /** As `addSale`'s. */
      opened?: boolean;
      tickets?: Address[];
    } = {}
  ): Promise<SaleOf<A> & Recorded> {
    const token = recordedToken(name);
    const launch = recordedLaunch(name);
    const presale = BigInt(launch.presaleLamports);
    const count = BigInt(options.depositors ?? 1);
    const deposits =
      options.deposits ??
      Array.from(
        { length: Number(count) },
        (_, i) => presale / count + (i === 0 ? presale % count : 0n)
      );
    if (deposits.reduce((sum, deposit) => sum + deposit, 0n) !== presale)
      throw new Error(`the deposits don't add up to ${name}'s recorded sale`);
    const sale = await addSale(
      deposits,
      options.phase ?? SalePhase.Closed,
      options.closedAt ?? CLOSED_AT,
      { owner: address(token.owner), mint: address(token.mint) },
      { opened: options.opened, tickets: options.tickets }
    );
    return { ...sale, token, launch };
  }

  const balance = () => chain.accounts.get(payer.address)?.lamports ?? 0n;
  /** What a depositor holds in their associated token account; null without one. */
  const held = async (sale: { mint: Address }, depositor: Address) => {
    const [ata] = await findAssociatedTokenPda({
      owner: depositor,
      mint: sale.mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    });
    return readTokenAt(chain.accounts, ata)?.amount ?? null;
  };
  const record = (sale: { a: { launchRecord: Address } }) =>
    readRecord(chain.accounts, sale.a.launchRecord);
  const phaseOf = (sale: { state: Address }) =>
    readState(chain.accounts, sale.state)?.phase;

  return {
    chain,
    payer,
    rpc,
    env,
    clock,
    deps,
    setSettings,
    setDlmmSettings,
    addSale,
    addRecordedSale,
    revealAll,
    balance,
    held,
    record,
    phaseOf,
    unpaidTickets,
  };
}

/** What a token of the recorded run was launched with by the real program. */
type Recorded = { token: RecordedToken; launch: RecordedLaunch };

type WorldOf<A extends BenchAddresses> = Awaited<ReturnType<typeof worldOf<A>>>;
/** Any world: what the helpers below take. */
type AnyWorld = WorldOf<BenchAddresses>;

/**
 * Meteora's switch over the whole of DLMM Pro, as DLMM Pro 0.2.0 writes it
 * at its pool authority, with `off` its bitmask (dlmm/circuit-breaker.ts):
 * 0 switches everything on again. The made-up DLMM Pro refuses what it
 * has off (`requireSwitchedOn`).
 */
function setMeteorasSwitch(w: AnyWorld, off: bigint) {
  const data = meteorasSwitchData(off);
  w.chain.set({
    address: DLMM_POOL_AUTHORITY_ADDRESS,
    owner: DLMM_PRO_PROGRAM_ADDRESS,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
}

/** A sale of a token of the recorded run, in any world. */
type RecordedSale = BenchSale & Recorded;

/**
 * A world whose tokens launch on DLMM Pro: the global settings with launches
 * open, and the recorded run's DLMM Pro settings. Its sales' addresses are
 * Bench's own; a token launches only if it is one of the recorded run's
 * (`addRecordedSale`), whose DLMM Pro accounts the made-up chain has.
 */
async function launchWorld(options: WorldOptions = {}) {
  const w = await worldOf(benchAddressesOf, options);
  await w.setDlmmSettings();
  return w;
}

/** The deposits of a launched test sale: a large one, a middling one and the minimum, as the recorded 1 SOL sale (launch-3) splits. */
const RECORDED_DEPOSITS = [750_000_000n, 249_000_000n, 1_000_000n];
/**
 * Twenty deposits, all different, the smallest the minimum deposit: the
 * recorded 0.5 SOL sale (launch-2) split. A launch leaves the sale's own fee
 * in the position, and Bench's half of a sale this size stays below what a
 * collection waits for (COLLECT_MIN_LAMPORTS): the settle job collects
 * nothing from it.
 */
const RECORDED_TWENTY = Array.from(
  { length: 20 },
  (_, i) => 1_000_000n + BigInt(i) * 2_526_315n + (i === 19 ? 150n : 0n)
);

/** Wallets, mints and signatures are base58 runs of 32 or more characters. */
const NAMES_AN_ADDRESS = /[1-9A-HJ-NP-Za-km-z]{32,}/;

/** An outcome names nothing: `cause` aside, which is for tests and dev tooling only. */
function expectNothingNamed(outcome: object) {
  const visible: Record<string, unknown> = { ...outcome };
  delete visible.cause;
  const text = JSON.stringify(visible, (_, value: unknown) =>
    typeof value === "bigint" ? value.toString() : value
  );
  expect(text).not.toMatch(NAMES_AN_ADDRESS);
  expect(text).not.toContain("api-key");
}

const DEPOSITS = [2n * SOL, 500_000_000n, 1_000_000n];

// ---------------------------------------------------------------- the read-back

/**
 * A DLMM Pro world (`launchWorld`) with one recorded sale that launchToken
 * has launched on DLMM Pro and read back: the 1 SOL sale, from one
 * depositor unless `options` say otherwise.
 */
async function launchedSale(
  name = "launch-3",
  options: {
    deposits?: bigint[];
    depositors?: number;
    balance?: bigint;
    opened?: boolean;
    tickets?: Address[];
  } = {}
) {
  const w = await launchWorld({ balance: options.balance });
  const sale = await w.addRecordedSale(name, options);
  expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  return { w, sale };
}
/** What the close's fill book and orders hold now: their rent (and, after the launch, the refunds), all of it bench_payer's once the last payout closes them. */
async function fillLamportsOf(
  w: AnyWorld,
  sale: { state: Address; mint: Address }
) {
  const state = readState(w.chain.accounts, sale.state)!;
  const at = await fillAddressesOf(sale.mint, state.closedAt);
  return (
    (w.chain.accounts.get(at.book)?.lamports ?? 0n) +
    (w.chain.accounts.get(at.orders)?.lamports ?? 0n)
  );
}

/** The recorded 1 SOL sale among three depositors (RECORDED_DEPOSITS), launched. */
const launchedThree = () =>
  launchedSale("launch-3", { deposits: RECORDED_DEPOSITS });
/** The recorded 0.5 SOL sale among twenty depositors (RECORDED_TWENTY), launched. */
const launchedTwenty = () =>
  launchedSale("launch-2", { deposits: RECORDED_TWENTY });

/**
 * From now on a DLMM Pro launch in `w` leaves its pool under another
 * creator: the token is live, and its read-back fails `pool-creator` alone.
 */
function launchReadsBackWrong(w: AnyWorld) {
  w.env.tamperDlmmLaunch = (ledger, token) => {
    const at = address(token.pool);
    const data = Uint8Array.from(ledger.get(at)!.data);
    data.set(getAddressEncoder().encode(STRANGER), POOL_AT.creator);
    setData(ledger, at, data);
  };
}

const patchRecord = (
  w: AnyWorld,
  sale: BenchSale,
  change: Partial<LaunchRecord>
) =>
  setData(
    w.chain.accounts,
    sale.a.launchRecord,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({ ...w.record(sale)!, ...change })
    )
  );
const patchState = (
  w: AnyWorld,
  sale: BenchSale,
  change: Partial<TokenState>
) =>
  setData(
    w.chain.accounts,
    sale.state,
    Uint8Array.from(
      getTokenStateEncoder().encode({
        ...readState(w.chain.accounts, sale.state)!,
        ...change,
      })
    )
  );
/**
 * `w.deps` through a node that is behind for a sale's close: the readings
 * of its token state that `stale` picks (counted from 1) show the sale as
 * it was before the close, open; every other reading is the chain's.
 */
function behindForClose(
  w: AnyWorld,
  sale: BenchSale,
  stale: (reading: number) => boolean
): LauncherDependencies {
  const now = w.chain.accounts.get(sale.state)!;
  const before = {
    ...now,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...readState(w.chain.accounts, sale.state)!,
        phase: SalePhase.Open,
        closedAt: 0n,
      })
    ),
  };
  let readings = 0;
  return {
    ...w.deps,
    accounts: {
      ...w.chain.reader,
      getAccount: async (at) =>
        at === sale.state && stale(++readings)
          ? before
          : w.chain.reader.getAccount(at),
    },
  };
}
/** Rewrites the first 72 bytes of a token account: its mint, owner and amount. */
function patchTokenAccount(
  w: AnyWorld,
  at: Address,
  change: { mint?: Address; owner?: Address; amount?: bigint }
) {
  const data = Uint8Array.from(w.chain.accounts.get(at)!.data);
  if (change.mint) data.set(getAddressEncoder().encode(change.mint), 0);
  if (change.owner) data.set(getAddressEncoder().encode(change.owner), 32);
  if (change.amount !== undefined)
    data.set(getU64Encoder().encode(change.amount), 64);
  setData(w.chain.accounts, at, data);
}
const STRANGER = getAddressDecoder().decode(new Uint8Array(32).fill(99));

// ---------------------------------------------------------------- the launch

describe("launchToken", () => {
  test("a launch record means live, even where a node still shows the sale as closed: nothing is sent", async () => {
    const { w, sale } = await launchedSale();
    const simulations = w.rpc.simulations.length;
    // A node that is behind for the token state, but not for the record.
    patchState(w, sale, { phase: SalePhase.Closed });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("an open sale has nothing to launch; an unknown wallet or another mint is no token", async () => {
    const w = await launchWorld({ revealed: true });
    const open = await w.addSale(DEPOSITS, SalePhase.Open);
    expect(await launchToken(open, w.deps)).toEqual({
      status: "failed",
      kind: "not-closed",
    });
    expect(
      await launchToken({ owner: STRANGER, mint: open.mint }, w.deps)
    ).toEqual({ status: "failed", kind: "no-token" });
    const closed = await w.addSale([SOL]);
    expect(
      await launchToken({ owner: closed.owner, mint: open.mint }, w.deps)
    ).toEqual({ status: "failed", kind: "no-token" });
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.clock.sleeps).toHaveLength(0);
  });

  test("a node that is behind at the second reading of the sale: not-closed, and nothing sent", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    // The first reading (is a launch due?) shows the close; the second (the
    // close's time and depositors) doesn't yet, and its close time would
    // name another book.
    const deps = behindForClose(w, sale, (reading) => reading === 2);
    expect(await launchToken(sale, deps)).toEqual({
      status: "failed",
      kind: "not-closed",
    });
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
    // Read again, the sale launches.
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  });

  test("a close that lapsed isn't launched: the owner has to close again", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.env.now = CLOSED_AT + CLOSE_LAPSE;
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "close-lapsed",
    });
    expect(w.rpc.simulations).toHaveLength(0);
    // Up to the last second before, it launches.
    w.env.now = CLOSED_AT + CLOSE_LAPSE - 1n;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  });

  test("resent until it lands, the priority fee doubling with each new blockhash", async () => {
    const w = await launchWorld({ revealed: true });
    // Each blockhash lasts two sends; the seventh send (the fourth blockhash) lands.
    w.rpc.options = { landOnSend: 7, blockhashLifetime: 1 };
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(w.rpc.blockhashes).toBe(4);
    expect(
      w.rpc.simulations.map((sent) => sent.config.priorityFeeLamports)
    ).toEqual([10_000n, 20_000n, 40_000n, 80_000n]);
    expect(w.rpc.landed[0].config.priorityFeeLamports).toBe(80_000n);
    // The same launch every time.
    expect(new Set(w.rpc.sends.map(identityOf)).size).toBe(1);
  });

  test("the fee never passes its cap, however long the launch doesn't land", async () => {
    const w = await launchWorld({ revealed: true });
    // Thirty blockhashes in the ten minutes.
    w.rpc.options = { landOnSend: 0, blockhashLifetime: 9 };
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toMatchObject({ status: "failed", kind: "timeout" });
    const fees = w.rpc.simulations.map(
      (sent) => sent.config.priorityFeeLamports ?? 0n
    );
    expect(fees.length).toBeGreaterThan(10);
    expect(fees[0]).toBe(LAUNCH_PRIORITY_FEE.startLamports);
    expect(fees[fees.length - 1]).toBe(LAUNCH_PRIORITY_FEE.maxLamports);
    for (const [i, fee] of fees.entries()) {
      expect(fee <= LAUNCH_PRIORITY_FEE.maxLamports).toBe(true);
      if (i > 0) expect(fee >= fees[i - 1]).toBe(true);
    }
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    expectNothingNamed(outcome);
  });

  test("resent for ten minutes unless the caller sets its own limit: at a minute per blockhash, long enough for the fee to reach its cap", async () => {
    expect(SEND_TIMEOUT_MS).toBe(600_000);
    // A blockhash lasts 31 sends, two seconds apart: about a minute.
    const patient = await launchWorld({ revealed: true });
    patient.rpc.options = { landOnSend: 0, blockhashLifetime: 30 };
    const sale = await patient.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(await launchToken(sale, patient.deps)).toMatchObject({
      status: "failed",
      kind: "timeout",
    });
    expect(patient.clock.now()).toBe(SEND_TIMEOUT_MS);
    expect(
      patient.rpc.simulations.map((sent) => sent.config.priorityFeeLamports)
    ).toEqual([
      10_000n,
      20_000n,
      40_000n,
      80_000n,
      160_000n,
      320_000n,
      640_000n,
      1_000_000n,
      1_000_000n,
      1_000_000n,
    ]);

    // The sender's usual two minutes would end at the second step.
    const hurried = await launchWorld({ revealed: true });
    hurried.rpc.options = { landOnSend: 0, blockhashLifetime: 30 };
    const other = await hurried.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(
      await launchToken(other, {
        ...hurried.deps,
        send: { ...hurried.deps.send, timeoutMs: 120_000 },
      })
    ).toMatchObject({ status: "failed", kind: "timeout" });
    expect(hurried.clock.now()).toBe(120_000);
    expect(
      hurried.rpc.simulations.map((sent) => sent.config.priorityFeeLamports)
    ).toEqual([10_000n, 20_000n]);
  });

  test("landed means the launch record exists: a launch whose confirmation never shows is still read back as launched", async () => {
    const w = await launchWorld({ revealed: true });
    w.rpc.options = { hideStatus: true, blockhashLifetime: 1 };
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    // Not signed again once its effect was on the chain.
    expect(w.rpc.blockhashes).toBe(1);
    expect(w.rpc.landed).toHaveLength(1);
  });

  test("another sender launched it first, before ours was simulated: already live", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const latestBlockhash = w.rpc.latestBlockhash;
    w.rpc.latestBlockhash = async () => {
      // Between our checks and our simulation, a second sender launches it.
      w.rpc.latestBlockhash = latestBlockhash;
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      return latestBlockhash();
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    // Ours was refused in simulation (the launch record exists) and never sent.
    expect(w.rpc.landed).toHaveLength(1);
    expect(w.rpc.sends).toHaveLength(1);
  });

  test("a node that is behind after the confirmation: the read-back waits for it", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    // After the launch, the node shows the token's pool only from the third
    // reading on (the read-back asks for it with the accounts that follow
    // from the token's DLMM Pro record, in one request).
    const pool = address(sale.token.pool);
    let behind = 0;
    w.rpc.options.beforeLanding = () => {
      behind = 2;
    };
    const deps: LauncherDependencies = {
      ...w.deps,
      accounts: {
        ...w.chain.reader,
        getAccounts: async (addresses) => {
          const read = await w.chain.reader.getAccounts(addresses);
          return addresses.includes(pool) && behind-- > 0
            ? read.map((account, i) => (addresses[i] === pool ? null : account))
            : read;
        },
      },
    };
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(w.clock.sleeps.filter((ms) => ms === 1_000)).toHaveLength(2);
  });

  test("an unreadable chain: chain-error, before or after the launch, and the RPC's error stays out", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.chain.failReads = true;
    const before = await launchToken(sale, w.deps);
    expect(before).toMatchObject({ status: "failed", kind: "chain-error" });
    expect(w.rpc.simulations).toHaveLength(0);
    expectNothingNamed(before);

    // The launch lands, and then the chain can't be read anymore.
    w.chain.failReads = false;
    w.rpc.options.beforeLanding = () => {
      w.chain.failReads = true;
    };
    const after = await launchToken(sale, w.deps);
    expect(after).toMatchObject({ status: "failed", kind: "chain-error" });
    expect(w.rpc.landed).toHaveLength(1);
    expectNothingNamed(after);
  });

  test("an RPC that doesn't answer: rpc-error, and its URL isn't in the outcome", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.rpc.options.down = true;
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toMatchObject({ status: "failed", kind: "rpc-error" });
    expect(JSON.stringify(outcome)).not.toContain("api-key");
    expectNothingNamed(outcome);
  });

  test("a payer that can't sign: send-error, nothing simulated or sent", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const deps: LauncherDependencies = {
      ...w.deps,
      sender: {
        ...w.deps.sender,
        benchPayer: {
          address: w.payer.address,
          sign: async () => {
            throw new Error("the key service is down");
          },
        },
      },
    };
    const outcome = await launchToken(sale, deps);
    expect(outcome).toMatchObject({ status: "failed", kind: "send-error" });
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
    expectNothingNamed(outcome);

    // The same for a batch of payouts.
    const { w: v, sale: live } = await launchedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const simulations = v.rpc.simulations.length;
    const paying = await payOutToken(live, {
      ...v.deps,
      sender: {
        ...v.deps.sender,
        benchPayer: {
          address: v.payer.address,
          sign: async () => {
            throw new Error("the key service is down");
          },
        },
      },
    });
    expect(paying).toMatchObject({
      status: "failed",
      kind: "send-error",
      paid: 0,
    });
    expect(v.rpc.simulations).toHaveLength(simulations);
    expectNothingNamed(paying);
  });
});

describe("simulateLaunch", () => {
  test("not ok for a sale that isn't closed, a lapsed close, a refusal or an RPC that's down", async () => {
    const w = await launchWorld({ revealed: true });
    const open = await w.addSale(DEPOSITS, SalePhase.Open);
    expect(await simulateLaunch(open, w.deps)).toEqual({
      ok: false,
      unitsConsumed: null,
    });
    const lapsed = await w.addSale(
      DEPOSITS,
      SalePhase.Closed,
      NOW - CLOSE_LAPSE
    );
    expect((await simulateLaunch(lapsed, w.deps)).ok).toBe(false);
    expect(w.rpc.simulations).toHaveLength(0);

    const closed = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.rpc.options.simulationError = () => "refused";
    expect(await simulateLaunch(closed, w.deps)).toEqual({
      ok: false,
      unitsConsumed: 1_000n,
    });
    w.rpc.options = { down: true };
    expect(await simulateLaunch(closed, w.deps)).toEqual({
      ok: false,
      unitsConsumed: null,
    });
    expect(w.rpc.sends).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- the payouts

const isPayout = (sent: Sent) =>
  sent.instructions.some((instruction) => instruction.kind === "payout");
/** The tickets and token accounts a payout transaction names, in order. */
/** A payout's depositors, in threes after its nine accounts: the ticket, the wallet, the token account. */
function pairsOf(sent: Sent) {
  const payout = sent.instructions.find(
    (instruction) => instruction.kind === "payout"
  )!;
  const named = payout.accounts.slice(9);
  return Array.from({ length: named.length / 3 }, (_, i) => ({
    ticket: named[3 * i],
    wallet: named[3 * i + 1],
    destination: named[3 * i + 2],
  }));
}
const ataOf = async (owner: Address, mint: Address) =>
  (
    await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    })
  )[0];
/** What every depositor of `sale` should hold once paid: their floored share. */
/**
 * Each depositor's tokens of `bought`, as the fill gives them (fill.ts, the
 * program's model): every order here has no limit, so each fills whole, and
 * the sale fills from 0 upward in equal shares among the orders still
 * buying. A smaller order stops sooner, so it buys more of the cheaper
 * stretch at the start than a bigger one does.
 */
async function sharesOf(
  w: AnyWorld,
  sale: BenchSale,
  bought: bigint
): Promise<bigint[]> {
  const record = readDlmmRecordAt(
    w.chain.accounts,
    await dlmmRecordAddress(sale.mint)
  );
  if (!record) throw new Error("No DLMM Pro record: the pool isn't there");
  const fill = fillOrders(
    sale.deposits.map((amount) => ({ amount, level: NO_LIMIT_LEVEL })),
    record.floorSqrtPrice
  );
  return fill.weights.map((weight) =>
    tokensOf(weight, bought, fill.totalWeight)
  );
}
async function holdings(w: AnyWorld, sale: BenchSale) {
  return Promise.all(
    sale.depositors.map((depositor) => w.held(sale, depositor))
  );
}

/**
 * Addresses in the order of their 32 bytes: the payout's fixed public order
 * (the first audit's H023), worked out here apart from the launcher's own.
 */
function inByteOrder(addresses: readonly Address[]): Address[] {
  return [...addresses].sort(byteOrder);
}
/** Two addresses' order by their 32 bytes. */
function byteOrder(a: Address, b: Address): number {
  const [x, y] = [a, b].map((at) => getAddressEncoder().encode(at));
  for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

/**
 * Two addresses whose base58 text sorts the other way round from their
 * bytes: 43 "z"s are 58^43 - 1, the largest 43-character address, and
 * "2" with 43 "1"s is 58^43, the smallest of 44 characters.
 */
const BELOW = address("z".repeat(43));
const ABOVE = address(`2${"1".repeat(43)}`);

/** The payout transactions of `sents`, each as its tickets, ordered by its first ticket's bytes: a batch's place in the payout's order, however they landed. */
function batchesOf(sents: Sent[]): Address[][] {
  const batches = sents
    .filter(isPayout)
    .map((sent) => pairsOf(sent).map((pair) => pair.ticket));
  const firsts = inByteOrder(batches.map((batch) => batch[0]));
  return firsts.map((first) => batches.find((batch) => batch[0] === first)!);
}

/** Makes `at`'s token account one that can't take a payout: gone, held by another wallet, or with a delegate or a close authority on it. */
function spoil(
  w: AnyWorld,
  at: Address,
  how: "missing" | "held" | "delegate" | "close authority",
  depositor: Address,
  mint: Address
) {
  if (how === "missing") {
    w.chain.accounts.delete(at);
    return;
  }
  setData(
    w.chain.accounts,
    at,
    tokenAccountData({
      mint,
      owner: how === "held" ? STRANGER : depositor,
      amount: 0n,
      ...(how === "delegate" ? { delegate: STRANGER } : {}),
      ...(how === "close authority" ? { closeAuthority: STRANGER } : {}),
    })
  );
}

describe("payOutToken", () => {
  test("the payout alone, nothing created in front: each depositor's floored share goes into the token account their deposit opened, and their ticket closes", async () => {
    const { w, sale } = await launchedThree();
    const bought = w.record(sale)!.tokensBought;
    const vaultBefore = readTokenAt(
      w.chain.accounts,
      sale.a.tokenVault
    )!.amount;
    const fill = await fillLamportsOf(w, sale);
    const before = w.balance();
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toEqual({ status: "complete", paid: 3 });

    const sent = w.rpc.landed.filter(isPayout);
    expect(sent).toHaveLength(1);
    const [batch] = sent;
    expect(batch.version).toBe(1);
    expect(batch.feePayer).toBe(w.payer.address);
    expect(batch.signers).toEqual([w.payer.address]);
    // No token account's creation (H-11): the payout alone.
    expect(batch.instructions.map((instruction) => instruction.kind)).toEqual([
      "payout",
    ]);
    expect(batch.config).toEqual({
      computeUnitLimit:
        PAYOUT_COMPUTE_UNITS_BASE + 3 * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
      // The close's orders account is loaded too: 92 bytes an order.
      loadedAccountsDataSizeLimit:
        PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + ordersSizeOf(3),
      priorityFeeLamports: PAYOUT_PRIORITY_FEE.startLamports,
    });
    // The tickets in the byte order of their addresses; each three names the
    // ticket's depositor's own wallet and associated token account.
    const pairs = pairsOf(batch);
    expect(pairs.map((pair) => pair.ticket)).toEqual(inByteOrder(sale.tickets));
    for (const pair of pairs) {
      const depositor = sale.depositors[sale.tickets.indexOf(pair.ticket)];
      expect(pair.wallet).toBe(depositor);
      expect(pair.destination).toBe(await ataOf(depositor, sale.mint));
    }
    // The payout's own accounts, then the threes.
    const [global] = await findGlobalPda();
    const fillAt = await fillAddressesOf(sale.mint, CLOSED_AT);
    expect(batch.instructions[0].accounts.slice(0, 9)).toEqual([
      global,
      w.payer.address,
      sale.state,
      sale.a.launchRecord,
      sale.a.payoutVault,
      sale.a.tokenVault,
      TOKEN_PROGRAM_ADDRESS,
      fillAt.book,
      fillAt.orders,
    ]);

    // Everyone holds their floored share; the tickets and the vault are gone.
    const shares = await sharesOf(w, sale, bought);
    expect(await holdings(w, sale)).toEqual(shares);
    for (const ticket of sale.tickets)
      expect(w.chain.accounts.has(ticket)).toBe(false);
    expect(w.record(sale)?.unpaidTickets).toBe(0);
    expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(false);
    // The flooring dust joined the unsold tokens: less than a base unit each.
    const dust = bought - shares.reduce((sum, share) => sum + share, 0n);
    expect(dust < 3n).toBe(true);
    expect(readTokenAt(w.chain.accounts, sale.a.tokenVault)!.amount).toBe(
      vaultBefore + dust
    );
    // Only the fee went out, and no token account's rent; the tickets', the
    // vault's and the fill book's rent came back.
    expect(before - w.balance()).toBe(
      LAMPORTS_PER_SIGNATURE +
        PAYOUT_PRIORITY_FEE.startLamports -
        3n * TICKET_RENT -
        TOKEN_ACCOUNT_RENT -
        fill
    );
    expect(fill).toBe(FILL_BOOK_RENT + rentFor(ordersSizeOf(3)));
    expect(w.chain.accounts.has(fillAt.book)).toBe(false);
    expect(w.chain.accounts.has(fillAt.orders)).toBe(false);
    expectNothingNamed(outcome);
  });

  test("a batch holds as many depositors as a transaction can name: 18, within the trace, the size and the compute budget", async () => {
    // Ten accounts of the payout's own and three per depositor, of 64.
    expect(MAX_TRANSACTION_ACCOUNTS).toBe(MAX_ACCOUNTS);
    expect(PAYOUT_FIXED_ACCOUNTS).toBe(10);
    expect(PAYOUT_BATCH_SIZE).toBe(18);
    expect(PAYOUT_FIXED_ACCOUNTS + 3 * PAYOUT_BATCH_SIZE).toBe(MAX_ACCOUNTS);
    expect(PAYOUT_FIXED_ACCOUNTS + 3 * (PAYOUT_BATCH_SIZE + 1)).toBeGreaterThan(
      MAX_ACCOUNTS
    );
    // Another payer in the settings than the sender's is an account more.
    expect(payoutBatchSize(true)).toBe(18);
    expect(payoutBatchSize(false)).toBe(17);
    // The payout, a transfer each, the last batch's dust and the vault's close.
    expect(1 + PAYOUT_BATCH_SIZE + 2).toBeLessThanOrEqual(MAX_TRACE);
    // A full batch's budget, and a whole first wave's in one block's 12,000,000
    // for the accounts every batch of a token writes.
    const full =
      PAYOUT_COMPUTE_UNITS_BASE +
      PAYOUT_BATCH_SIZE * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR;
    expect(full).toBe(670_000);
    expect(full).toBeLessThanOrEqual(1_400_000);
    expect(PAYOUT_CONCURRENCY * full).toBeLessThanOrEqual(12_000_000);
    expect(PAYOUT_CONCURRENCY).toBe(16);
    expect(PAYOUT_PRIORITY_FEE).toEqual({
      startLamports: 5_000n,
      maxLamports: 200_000n,
    });
    // A transaction's fee at the most, and no token account's rent.
    expect(PAYOUT_BATCH_COST_LAMPORTS).toBe(5_000n + 200_000n);
    expect(PAYOUT_REFUSAL_LIMIT).toBe(16);

    // A real one, signed: 64 accounts, well within a version 1
    // transaction's 4,096 bytes.
    const payer = await testPayer();
    const entries = await Promise.all(
      Array.from({ length: PAYOUT_BATCH_SIZE }, async () => ({
        ticket: (await generateKeyPairSigner()).address,
        wallet: (await generateKeyPairSigner()).address,
        destination: (await generateKeyPairSigner()).address,
      }))
    );
    const { wire } = await signBenchTransaction(
      {
        instructions: [
          await buildPayoutInstruction({
            benchPayer: payer.address,
            owner: STRANGER,
            mint: (await generateKeyPairSigner()).address,
            closedAt: CLOSED_AT,
            entries,
          }),
        ],
        signers: [],
        computeUnitLimit: full,
        loadedAccountsDataSizeLimit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        priorityFee: PAYOUT_PRIORITY_FEE,
      },
      payer,
      { blockhash: testBlockhash(1), lastValidBlockHeight: 100n },
      8
    );
    const sent = await decodeSent(wire);
    expect(sent.accounts).toBe(MAX_ACCOUNTS);
    const bytes = getBase64Encoder().encode(wire).length;
    expect(bytes).toBeLessThan(2_400);
    expect(bytes).toBeLessThanOrEqual(4_096);
  });

  test("twenty depositors: batches of 18 and 2 in the byte order of the tickets' addresses, each within the accounts and its budget", async () => {
    const { w, sale } = await launchedTwenty();
    const bought = w.record(sale)!.tokensBought;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 20,
    });
    const batches = batchesOf(w.rpc.landed);
    expect(batches.map((batch) => batch.length)).toEqual([18, 2]);
    expect(batches.flat()).toEqual(inByteOrder(sale.tickets));
    const sent = w.rpc.landed.filter(isPayout);
    const sizeOf = (one: Sent) => pairsOf(one).length;
    // Bench's payer, the program and the payout's accounts, then three per
    // depositor: the full batch names all 64 a transaction may.
    expect(
      sent.map((one) => [sizeOf(one), one.accounts]).sort((a, b) => a[0] - b[0])
    ).toEqual([
      [2, 16],
      [18, 64],
    ]);
    for (const one of sent) {
      expect(one.config.computeUnitLimit).toBe(
        PAYOUT_COMPUTE_UNITS_BASE +
          sizeOf(one) * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR
      );
      expect(one.instructions.map((instruction) => instruction.kind)).toEqual([
        "payout",
      ]);
    }
    // Every batch simulated once and sent once: nothing needed a second try.
    expect(w.rpc.simulations.filter(isPayout)).toHaveLength(2);
    expect(w.rpc.sends.filter(isPayout)).toHaveLength(2);
    expect(await holdings(w, sale)).toEqual(await sharesOf(w, sale, bought));
    expect(w.record(sale)?.unpaidTickets).toBe(0);
    expect(w.unpaidTickets(sale.mint)).toEqual([]);
  });

  test("the fixed public order is the tickets' bytes, whatever order the list came in: not their base58 text's", async () => {
    // Two tickets whose base58 sorts the other way round, among eighteen.
    const tickets = [
      ABOVE,
      ...(await Promise.all(
        Array.from(
          { length: 18 },
          async () => (await generateKeyPairSigner()).address
        )
      )),
      BELOW,
    ];
    expect([ABOVE, BELOW].sort()).toEqual([ABOVE, BELOW]);
    expect(inByteOrder([ABOVE, BELOW])).toEqual([BELOW, ABOVE]);
    const { w, sale } = await launchedSale("launch-2", {
      deposits: RECORDED_TWENTY,
      tickets,
    });
    // The node's list, shuffled: reversed, and the halves swapped.
    const listed = [...w.unpaidTickets(sale.mint)].reverse();
    const shuffled = [...listed.slice(10), ...listed.slice(0, 10)];
    expect(
      await payOutToken(sale, {
        ...w.deps,
        listUnpaidTickets: async () => shuffled,
      })
    ).toEqual({ status: "complete", paid: 20 });
    const order = batchesOf(w.rpc.landed).flat();
    expect(order).toEqual(inByteOrder(tickets));
    expect(order.indexOf(BELOW)).toBeLessThan(order.indexOf(ABOVE));
    // Not the text's order.
    expect(order).not.toEqual([...tickets].sort());
  });

  test("every batch is in flight at once, right away: none lands before all of them were sent", async () => {
    const { w, sale } = await launchedSale("launch-2", { depositors: 60 });
    // 60 depositors: batches of 18, 18, 18 and 6.
    let sentAtFirstLanding: number | undefined;
    const distinctSent = () =>
      new Set(w.rpc.sends.filter(isPayout).map(identityOf)).size;
    w.rpc.options.beforeLanding = async (sent) => {
      if (!isPayout(sent) || sentAtFirstLanding !== undefined) return;
      // The first landing waits until all four were sent (at most half a
      // second): sent one after the other, the others would never be.
      for (let waited = 0; distinctSent() < 4 && waited < 100; waited++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      sentAtFirstLanding = distinctSent();
    };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 60,
    });
    expect(sentAtFirstLanding).toBe(4);
    expect(batchesOf(w.rpc.landed).map((batch) => batch.length)).toEqual([
      18, 18, 18, 6,
    ]);
    // Nothing waited on the clock before the batches went out: each was
    // simulated and sent before the sender's first wait.
    expect(w.rpc.simulations.filter(isPayout)).toHaveLength(4);
  });

  test("more batches than may be in flight: never more than PAYOUT_CONCURRENCY at once, and the next starts as one ends", async () => {
    // 17 batches of 18 depositors: one more than may be in flight.
    const { w, sale } = await launchedSale("launch-2", { depositors: 306 });
    const started = new Set<string>();
    const landed = new Set<string>();
    let most = 0;
    const simulate = w.rpc.simulate.bind(w.rpc);
    w.rpc.simulate = async (wire) => {
      const sent = await decodeSent(wire);
      if (isPayout(sent)) {
        started.add(identityOf(sent));
        most = Math.max(most, started.size - landed.size);
      }
      return simulate(wire);
    };
    let first = true;
    w.rpc.options.beforeLanding = async (sent) => {
      if (!isPayout(sent)) return;
      // The first landing waits for every batch that may start beside it.
      if (first) {
        first = false;
        for (
          let waited = 0;
          started.size < PAYOUT_CONCURRENCY && waited < 100;
          waited++
        )
          await new Promise((resolve) => setTimeout(resolve, 5));
        // The seventeenth waits for one to end.
        expect(started.size).toBe(PAYOUT_CONCURRENCY);
      }
      landed.add(identityOf(sent));
    };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 306,
    });
    expect(most).toBe(PAYOUT_CONCURRENCY);
    expect(started.size).toBe(17);
    expect(batchesOf(w.rpc.landed).flat()).toEqual(inByteOrder(sale.tickets));
  }, 60_000);

  test("nothing left to pay: complete, and nothing is sent", async () => {
    const { w, sale } = await launchedThree();
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    const simulations = w.rpc.simulations.length;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 0,
    });
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("a token that isn't live has nothing to pay; an unknown wallet or another mint is no token", async () => {
    const w = await launchWorld();
    const closed = await w.addSale(DEPOSITS);
    expect(await payOutToken(closed, w.deps)).toEqual({
      status: "failed",
      kind: "not-live",
      paid: 0,
    });
    const open = await w.addSale(DEPOSITS, SalePhase.Open);
    expect(await payOutToken(open, w.deps)).toMatchObject({
      kind: "not-live",
    });
    expect(
      await payOutToken({ owner: STRANGER, mint: closed.mint }, w.deps)
    ).toEqual({ status: "failed", kind: "no-token", paid: 0 });
    expect(
      await payOutToken({ owner: closed.owner, mint: open.mint }, w.deps)
    ).toEqual({ status: "failed", kind: "no-token", paid: 0 });
    expect(w.rpc.simulations).toHaveLength(0);
  });

  test("approveBatch is asked before each transaction with what it and those in flight can cost; a no stops the payout there", async () => {
    const { w, sale } = await launchedTwenty();
    const asked: bigint[] = [];
    const outcome = await payOutToken(sale, w.deps, {
      approveBatch: async (cost) => {
        asked.push(cost);
        return asked.length < 2;
      },
    });
    expect(outcome).toEqual({ status: "stopped", paid: 18 });
    // Both batches start at once: the second is asked with the first's cost
    // in flight beside its own.
    expect(asked).toEqual([
      PAYOUT_BATCH_COST_LAMPORTS,
      2n * PAYOUT_BATCH_COST_LAMPORTS,
    ]);
    expect(w.rpc.sends.filter(isPayout)).toHaveLength(1);
    expect(w.record(sale)?.unpaidTickets).toBe(2);

    // The next call goes on where this one stopped.
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 2,
    });
  });

  test("a resent batch pays nobody twice: tickets already paid are skipped by the program", async () => {
    const { w, sale } = await launchedTwenty();
    const bought = w.record(sale)!.tokensBought;
    const all = w.unpaidTickets(sale.mint);
    // The first batch is paid; then a node whose list is behind still names all twenty.
    let batches = 0;
    await payOutToken(sale, w.deps, {
      approveBatch: async () => batches++ < 1,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(2);
    const outcome = await payOutToken(sale, {
      ...w.deps,
      listUnpaidTickets: async () => all,
    });
    // The eighteen paid before are skipped, nothing is left, and nobody was
    // paid twice. Sent at once, the batch of the eighteen lands as a
    // payout of nobody, or after the last batch closed the book, refused:
    // `paid` counts it in the one case only.
    expect(outcome).toMatchObject({ status: "complete" });
    expect([2, 20]).toContain((outcome as { paid: number }).paid);
    expect(await holdings(w, sale)).toEqual(await sharesOf(w, sale, bought));
    expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(false);
  });

  test("a depositor who has tokens in their account keeps them and gets their share on top; Bench's payer pays no account", async () => {
    const { w, sale } = await launchedThree();
    const bought = w.record(sale)!.tokensBought;
    const ata = await ataOf(sale.depositors[1], sale.mint);
    setTokenAmount(w.chain.accounts, ata, 7n);
    const fill = await fillLamportsOf(w, sale);
    const before = w.balance();
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    const shares = await sharesOf(w, sale, bought);
    expect(await holdings(w, sale)).toEqual([
      shares[0],
      shares[1] + 7n,
      shares[2],
    ]);
    expect(before - w.balance()).toBe(
      LAMPORTS_PER_SIGNATURE +
        PAYOUT_PRIORITY_FEE.startLamports -
        3n * TICKET_RENT -
        TOKEN_ACCOUNT_RENT -
        fill
    );
  });

  test("tokens park where the depositor's account can't take them (missing, held by another wallet, a delegate, a close authority): those tickets count as paid, wait sealed with their tokens, and hold up nobody (H-04)", async () => {
    const { w, sale } = await launchedSale("launch-2", {
      deposits: RECORDED_TWENTY,
    });
    const bought = w.record(sale)!.tokensBought;
    const shares = await sharesOf(w, sale, bought);
    const spoiled = ["missing", "held", "delegate", "close authority"] as const;
    for (const [i, how] of spoiled.entries())
      spoil(
        w,
        await ataOf(sale.depositors[i], sale.mint),
        how,
        sale.depositors[i],
        sale.mint
      );
    const before = w.balance();
    const outcome = await payOutToken(sale, w.deps);
    // All twenty paid, as the program counts them, in the two batches.
    expect(outcome).toEqual({ status: "complete", paid: 20 });
    expect(w.record(sale)?.unpaidTickets).toBe(0);
    expect(w.rpc.simulations.filter(isPayout)).toHaveLength(2);
    // Nothing created for anyone.
    for (const sent of w.rpc.sends)
      for (const instruction of sent.instructions)
        expect(instruction.program).not.toBe(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    const held = await holdings(w, sale);
    for (const [i, share] of shares.entries()) {
      const ticket = readTicketAt(w.chain.accounts, sale.tickets[i]);
      if (i < spoiled.length) {
        // Kept, empty (their refund was 0), sealed with the tokens that wait.
        expect(ticket).not.toBeNull();
        expect(ticket!.amount).toBe(0n);
        expect(tokensWaitingIn(ticket!.seal)).toBe(share);
        expect(held[i] ?? 0n).toBe(0n);
      } else {
        expect(ticket).toBeNull();
        expect(held[i]).toBe(share);
      }
    }
    // The parked tokens wait in the payout vault, which stays open for them.
    const parked = shares
      .slice(0, spoiled.length)
      .reduce((sum, share) => sum + share, 0n);
    expect(readTokenAt(w.chain.accounts, sale.a.payoutVault)?.amount).toBe(
      parked
    );
    // A parked ticket isn't unpaid, and isn't listed again.
    expect(w.unpaidTickets(sale.mint)).toEqual([]);
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 0,
    });
    // Bench's payer paid the fees and nothing else; the paid tickets' rent came back.
    expect(before - w.balance()).toBeLessThan(0n);
  });

  test("a listed ticket whose tokens or refund wait already is no ticket to pay: nothing is sent for it", async () => {
    const { w, sale } = await launchedThree();
    const listed = w.unpaidTickets(sale.mint);
    const [first, second] = listed;
    const waits = [
      { ...first, seal: tokensWaitingSeal(5n) },
      { ...second, seal: new Uint8Array(32).fill(0xff) },
    ];
    expect(
      await payOutToken(sale, {
        ...w.deps,
        listUnpaidTickets: async () => [...waits, listed[2]],
      })
    ).toMatchObject({ status: "incomplete", paid: 1 });
    const [batch] = w.rpc.sends.filter(isPayout);
    expect(pairsOf(batch).map((pair) => pair.ticket)).toEqual([
      listed[2].address,
    ]);
  });

  test("a batch whose tickets parked has landed: a confirmation that never shows doesn't make it sign again", async () => {
    const { w, sale } = await launchedThree();
    spoil(
      w,
      await ataOf(sale.depositors[0], sale.mint),
      "missing",
      sale.depositors[0],
      sale.mint
    );
    const blockhashes = w.rpc.blockhashes;
    w.rpc.options = { hideStatus: true, blockhashLifetime: 1 };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    expect(w.rpc.blockhashes - blockhashes).toBe(1);
    expect(w.rpc.landed.filter(isPayout)).toHaveLength(1);
  });

  test("one ticket the program refuses doesn't hold up the others: its batch is paid ticket by ticket, the singles in flight at once", async () => {
    const { w, sale } = await launchedTwenty();
    const bought = w.record(sale)!.tokensBought;
    // The program refuses any payout naming the first ticket in the order.
    const refused = inByteOrder(sale.tickets)[0];
    const refusing = sale.tickets.indexOf(refused);
    w.rpc.options.simulationError = (sent) =>
      isPayout(sent) && pairsOf(sent).some((pair) => pair.ticket === refused)
        ? { InstructionError: [0, { Custom: 6064 }] }
        : undefined;
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toEqual({
      status: "incomplete",
      paid: 19,
      stuck: 1,
      unpaid: 1,
    });
    const shares = await sharesOf(w, sale, bought);
    const held = await holdings(w, sale);
    for (const [i, share] of shares.entries())
      expect(held[i]).toBe(i === refusing ? 0n : share);
    // Its ticket and deposit are untouched, for the next run.
    expect(w.unpaidTickets(sale.mint)).toEqual([
      {
        address: refused,
        depositor: sale.depositors[refusing],
        amount: sale.deposits[refusing],
        seal: new Uint8Array(32),
      },
    ]);
    // Its batch was refused whole in simulation, then each of its eighteen
    // tried alone; the other batch went through as it was. Nothing refused
    // was sent: seventeen alone, and one batch.
    const sizes = (sents: Sent[]) =>
      sents
        .filter(isPayout)
        .map((sent) => pairsOf(sent).length)
        .sort((a, b) => b - a);
    expect(sizes(w.rpc.simulations)).toEqual([18, 2, ...Array(18).fill(1)]);
    expect(sizes(w.rpc.sends)).toEqual([2, ...Array(17).fill(1)]);
    expectNothingNamed(outcome);

    // The next run finds it still refused, alone in its batch.
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "incomplete",
      paid: 0,
      stuck: 1,
      unpaid: 1,
    });
  });

  test("a cluster that refuses every payout: after 16 tickets in a row, each tried alone, nothing more starts", async () => {
    const { w, sale } = await launchedSale("launch-2", { depositors: 60 });
    w.env.payoutsRefused = true;
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toEqual({ status: "failed", kind: "refused", paid: 0 });
    const simulated = w.rpc.simulations.filter(isPayout);
    const batches = simulated.filter((sent) => pairsOf(sent).length > 1);
    const singles = simulated.length - batches.length;
    // The four batches, then singles: never all sixty, at most those in
    // flight when the sixteenth refusal came in.
    expect(batches).toHaveLength(4);
    expect(singles).toBeGreaterThanOrEqual(PAYOUT_REFUSAL_LIMIT);
    expect(singles).toBeLessThan(PAYOUT_REFUSAL_LIMIT + PAYOUT_CONCURRENCY);
    expect(w.rpc.sends.filter(isPayout)).toHaveLength(0);
    expect(w.record(sale)?.unpaidTickets).toBe(60);
  });

  test("someone else finished the payout first: ours is refused because the book is closed, and that is done", async () => {
    const { w, sale } = await launchedThree();
    const latestBlockhash = w.rpc.latestBlockhash;
    w.rpc.latestBlockhash = async () => {
      // Between our listing and our simulation, another sender pays everyone.
      w.rpc.latestBlockhash = latestBlockhash;
      expect(await payOutToken(sale, w.deps)).toEqual({
        status: "complete",
        paid: 3,
      });
      return latestBlockhash();
    };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 0,
    });
    expect(w.rpc.landed.filter(isPayout)).toHaveLength(1);
  });

  test("the same batch landing from someone else just before ours: ours fails on the closed book, harmlessly", async () => {
    const { w, sale } = await launchedThree();
    const bought = w.record(sale)!.tokensBought;
    w.rpc.options.beforeLanding = async (sent) => {
      w.rpc.options.beforeLanding = undefined;
      const theirs = await runTransaction(w.chain.accounts, sent, w.env);
      expect(theirs.err).toBeNull();
      w.chain.accounts.clear();
      for (const [at, account] of theirs.after)
        w.chain.accounts.set(at, account);
    };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 0,
    });
    // Paid once, by theirs.
    expect(await holdings(w, sale)).toEqual(await sharesOf(w, sale, bought));
  });

  test("a batch landed when its tickets are gone: a confirmation that never shows doesn't make it sign again", async () => {
    const { w, sale } = await launchedThree();
    const blockhashes = w.rpc.blockhashes;
    w.rpc.options = { hideStatus: true, blockhashLifetime: 1 };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    expect(w.rpc.blockhashes - blockhashes).toBe(1);
    expect(w.rpc.landed.filter(isPayout)).toHaveLength(1);
  });

  test("a batch that doesn't land is signed again with a fresh blockhash and a higher fee", async () => {
    const { w, sale } = await launchedThree();
    // Each blockhash lasts two sends; the third send lands.
    w.rpc.options = { landOnSend: 3, blockhashLifetime: 1 };
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    expect(
      w.rpc.simulations
        .filter(isPayout)
        .map((sent) => sent.config.priorityFeeLamports)
    ).toEqual([5_000n, 10_000n]);
    expect(new Set(w.rpc.sends.filter(isPayout).map(identityOf)).size).toBe(1);
  });

  test("a batch that never lands: timeout, with what the others paid meanwhile", async () => {
    const { w, sale } = await launchedTwenty();
    // The batch of the last two never reaches the cluster; the other lands.
    const last = inByteOrder(sale.tickets).at(-1)!;
    const send = w.rpc.send.bind(w.rpc);
    w.rpc.send = async (wire) => {
      const sent = await decodeSent(wire);
      if (isPayout(sent) && pairsOf(sent).some((pair) => pair.ticket === last))
        return;
      await send(wire);
    };
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "timeout",
      paid: 18,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(2);
    expectNothingNamed(outcome);
  });

  test("bench_payer must cover the next transaction's fee beside those in flight, or it isn't sent", async () => {
    const { w, sale } = await launchedThree();
    w.chain.set({
      ...w.chain.accounts.get(w.payer.address)!,
      lamports: PAYOUT_BATCH_COST_LAMPORTS - 1n,
    });
    const simulations = w.rpc.simulations.length;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "payer-short",
      paid: 0,
    });
    expect(w.rpc.simulations).toHaveLength(simulations);
    w.chain.set({
      ...w.chain.accounts.get(w.payer.address)!,
      lamports: PAYOUT_BATCH_COST_LAMPORTS,
    });
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });

    // Two batches at once need two fees: the second isn't sent.
    const twenty = await launchedTwenty();
    twenty.w.chain.set({
      ...twenty.w.chain.accounts.get(twenty.w.payer.address)!,
      lamports: 2n * PAYOUT_BATCH_COST_LAMPORTS - 1n,
    });
    expect(await payOutToken(twenty.sale, twenty.w.deps)).toEqual({
      status: "failed",
      kind: "payer-short",
      paid: 18,
    });
    expect(twenty.w.rpc.sends.filter(isPayout)).toHaveLength(1);
  });

  test("a node that lists no ticket though the record counts some: tickets-missing, nothing sent", async () => {
    const { w, sale } = await launchedThree();
    const simulations = w.rpc.simulations.length;
    expect(
      await payOutToken(sale, { ...w.deps, listUnpaidTickets: async () => [] })
    ).toEqual({ status: "failed", kind: "tickets-missing", paid: 0 });
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("a list that is short of the record's count: what it names is paid, the rest waits for the next run", async () => {
    const { w, sale } = await launchedTwenty();
    const some = w.unpaidTickets(sale.mint).slice(0, 5);
    const sleeps = w.clock.sleeps.length;
    expect(
      await payOutToken(sale, {
        ...w.deps,
        listUnpaidTickets: async () => some,
      })
    ).toEqual({ status: "incomplete", paid: 5, stuck: 0, unpaid: 15 });
    // No waiting for a count that can't have reached 0.
    expect(w.clock.sleeps.slice(sleeps).filter((ms) => ms === 1_000)).toEqual(
      []
    );
  });

  test("a node that is behind after the last batch: the final reading waits for the record", async () => {
    const { w, sale } = await launchedThree();
    // The record's count shows as paid only from the third reading after the batch.
    let behind = 0;
    w.rpc.options.beforeLanding = () => {
      behind = 2;
    };
    const stale = w.chain.accounts.get(sale.a.launchRecord)!;
    const deps: LauncherDependencies = {
      ...w.deps,
      accounts: {
        ...w.chain.reader,
        getAccount: async (at) =>
          at === sale.a.launchRecord && behind-- > 0
            ? stale
            : w.chain.reader.getAccount(at),
      },
    };
    expect(await payOutToken(sale, deps)).toEqual({
      status: "complete",
      paid: 3,
    });
  });

  test("the tickets' rent goes to the bench_payer the settings name, whoever sends; that payer is an account more, so a batch holds 17", async () => {
    const { w, sale } = await launchedThree();
    const fill = await fillLamportsOf(w, sale);
    // The settings name another payer than the one this server sends with.
    const registered = (await generateKeyPairSigner()).address;
    w.setSettings({ benchPayer: registered });
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    const [batch] = w.rpc.landed.filter(isPayout);
    expect(batch.feePayer).toBe(w.payer.address);
    // The payout's bench_payer is the registered one.
    expect(batch.instructions[0].accounts[1]).toBe(registered);
    // The tickets', the payout vault's and the fill book's rent.
    expect(w.chain.accounts.get(registered)?.lamports).toBe(
      3n * TICKET_RENT + TOKEN_ACCOUNT_RENT + fill
    );

    const twenty = await launchedTwenty();
    twenty.w.setSettings({
      benchPayer: (await generateKeyPairSigner()).address,
    });
    expect(await payOutToken(twenty.sale, twenty.w.deps)).toEqual({
      status: "complete",
      paid: 20,
    });
    const sent = twenty.w.rpc.landed.filter(isPayout);
    expect(
      sent
        .map((one) => [pairsOf(one).length, one.accounts])
        .sort((a, b) => a[0] - b[0])
    ).toEqual([
      [3, 20],
      [17, 62],
    ]);
  });

  test("a payout asks for no AMM's settings: it goes on without the DLMM Pro settings and with no starting market cap", async () => {
    // A payout names Bench's own accounts only, and takes one thing from
    // the settings: the payer the tickets' rent goes back to.
    const { w, sale } = await launchedThree();
    await w.setDlmmSettings(null);
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
  });

  test("without the global settings: settings-not-set, and nothing is sent", async () => {
    const { w, sale } = await launchedThree();
    const [global] = await findGlobalPda();
    w.chain.accounts.delete(global);
    const sends = w.rpc.sends.length;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
      paid: 0,
    });
    expect(w.rpc.sends).toHaveLength(sends);
  });

  test("an unreadable chain: chain-error, and nothing is sent", async () => {
    const { w, sale } = await launchedThree();
    const simulations = w.rpc.simulations.length;
    w.chain.failReads = true;
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "chain-error",
      paid: 0,
    });
    expect(w.rpc.simulations).toHaveLength(simulations);
    expectNothingNamed(outcome);
  });

  test("an error approveBatch didn't foresee ends what is in flight first, then is thrown", async () => {
    const { w, sale } = await launchedTwenty();
    let asked = 0;
    const error = await payOutToken(sale, w.deps, {
      approveBatch: async () => {
        asked += 1;
        if (asked === 2) throw new Error("the balance can't be read");
        return true;
      },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    // The first batch, approved, landed all the same.
    expect(w.record(sale)?.unpaidTickets).toBe(2);
  });
});

describe("launchAndPayOut: the close's follow-up for one token", () => {
  test("the launch, then the payouts", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(await launchAndPayOut(sale, w.deps)).toEqual({
      launch: { status: "launched" },
      payout: { status: "complete", paid: 3 },
    });
    // The close's book opened, its three orders revealed in one
    // transaction, the launch with the fill in it, then the payout.
    // Nothing created in front of the payout: the deposits opened the
    // depositors' token accounts (H-11).
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
      ["payout"],
    ]);
    // Again: live already, and nothing left to pay.
    expect(await launchAndPayOut(sale, w.deps)).toEqual({
      launch: { status: "already-live" },
      payout: { status: "complete", paid: 0 },
    });
  });

  test("no payout for a token that isn't live: the follow-up reads it ten times, a second apart, and sends nothing", async () => {
    const w = await launchWorld();
    const open = await w.addSale(DEPOSITS, SalePhase.Open);
    expect(await launchAndPayOut(open, w.deps)).toEqual({
      launch: { status: "failed", kind: "not-closed" },
    });
    expect(w.clock.sleeps).toEqual(Array(9).fill(1_000));
    expect(w.rpc.simulations).toHaveLength(0);
  });

  test("a node that is behind for the close: the follow-up reads the sale again a second later, and launches it (2026-12-02)", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    // Its first two readings of the sale (its cap's and its launch's) come
    // from a node that doesn't show the close yet.
    const deps = behindForClose(w, sale, (reading) => reading <= 2);
    const sleeps = w.clock.sleeps.length;
    expect(await launchAndPayOut(sale, deps)).toEqual({
      launch: { status: "launched" },
      payout: { status: "complete", paid: 3 },
    });
    expect(
      w.clock.sleeps.slice(sleeps).filter((ms) => ms === 1_000)
    ).toHaveLength(1);
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
      ["payout"],
    ]);
  });

  test("a node behind for the book's blockhash: its opening is simulated again, as signed, a second later, and the launch goes on in the same run (2026-12-02)", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    // The book's opening: its first two simulations come from a node that
    // doesn't know its blockhash yet. Until now the first ended the launch,
    // and the sale waited for the settle job's next run.
    let unknown = 2;
    w.rpc.options.simulationError = (sent) => {
      if (sent.instructions[0].kind !== "open-fill-book" || unknown === 0)
        return null;
      unknown -= 1;
      return "BlockhashNotFound";
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(unknown).toBe(0);
    expect(w.clock.sleeps.slice(0, 2)).toEqual([1_000, 1_000]);
    const openings = w.rpc.simulations.filter(
      (sent) => sent.instructions[0].kind === "open-fill-book"
    );
    // The same signing, three times.
    expect(openings).toHaveLength(3);
    expect(new Set(openings.map((sent) => sent.signature)).size).toBe(1);
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
  });

  test("the settle job doesn't read again: an open sale is not-closed at once", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const deps = behindForClose(w, sale, (reading) => reading === 1);
    expect(await launchToken(sale, deps)).toEqual({
      status: "failed",
      kind: "not-closed",
    });
    expect(w.clock.sleeps).toHaveLength(0);
  });

  test("a launch that reads back wrong is live all the same: its depositors are paid", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    launchReadsBackWrong(w);
    const result = await launchAndPayOut(sale, w.deps);
    expect(result.launch).toEqual({
      status: "failed",
      kind: "read-back-failed",
      checks: ["pool-creator"],
    });
    expect(result.payout).toEqual({ status: "complete", paid: 3 });
  });

  test("followClose: the launch's outcome first, the payouts behind it", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const { launch, settled } = followClose(sale, w.deps);
    expect(await launch).toEqual({ status: "launched" });
    expect(await settled).toEqual({
      launch: { status: "launched" },
      payout: { status: "complete", paid: 3 },
    });
  });
});

describe("the relay's launch (close-sale-runtime.ts: createCloseFollowUp)", () => {
  /** The relay's launch over a world, and what it handed over to be kept alive and logged. */
  function followUp(w: AnyWorld) {
    const kept: Promise<unknown>[] = [];
    const logged: string[] = [];
    const spy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.join(" "));
      }
    );
    return {
      kept,
      logged,
      launch: createCloseFollowUp(
        (work) => kept.push(work),
        async () => w.deps
      ),
      restore: () => spy.mockRestore(),
    };
  }

  test("answers with the launch alone; the payouts are kept alive behind it", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const f = followUp(w);
    try {
      expect(await f.launch(sale)).toBe("launched");
      // One piece of work for the server to stay at: the whole follow-up.
      expect(f.kept).toHaveLength(1);
      await f.kept[0];
      expect(
        w.rpc.landed.map((sent) => sent.instructions.at(-1)?.kind)
      ).toEqual(["open-fill-book", "reveal-orders", "dlmm-launch", "payout"]);
      // Asked again (the same close relayed twice): live already, nothing sent.
      const sent = w.rpc.landed.length;
      expect(await f.launch(sale)).toBe("launched");
      await f.kept[1];
      expect(w.rpc.landed).toHaveLength(sent);
      expect(f.logged).toEqual([]);
    } finally {
      f.restore();
    }
  });

  test("requests posted at once share their token's one follow-up: one launch and one payout batch, and each is answered with that launch", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const kept: Promise<unknown>[] = [];
    let made = 0;
    const launch = createCloseFollowUp(
      (work) => kept.push(work),
      async () => {
        made += 1;
        return w.deps;
      },
      new Map()
    );
    expect(
      await Promise.all([launch(sale), launch(sale), launch(sale)])
    ).toEqual(["launched", "launched", "launched"]);
    expect(made).toBe(1);
    // Each request keeps the one piece of work alive.
    expect(kept).toHaveLength(3);
    expect(new Set(kept).size).toBe(1);
    await kept[0];
    const kinds = (sent: { instructions: { kind?: string }[] }[]) =>
      sent.map((one) => one.instructions.at(-1)?.kind);
    const once = ["open-fill-book", "reveal-orders", "dlmm-launch", "payout"];
    expect(kinds(w.rpc.sends)).toEqual(once);
    expect(kinds(w.rpc.landed)).toEqual(once);

    // Once it has ended, the next request starts a new one, which finds
    // the token live and sends nothing.
    expect(await launch(sale)).toBe("launched");
    expect(made).toBe(2);
    await kept[3];
    expect(w.rpc.sends).toHaveLength(once.length);
  });

  test("another token's follow-up isn't held up by one that runs", async () => {
    const w = await launchWorld();
    const first = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const second = await w.addRecordedSale("launch-1");
    const kept: Promise<unknown>[] = [];
    let made = 0;
    const launch = createCloseFollowUp(
      (work) => kept.push(work),
      async () => {
        made += 1;
        return w.deps;
      },
      new Map()
    );
    expect(await Promise.all([launch(first), launch(second)])).toEqual([
      "launched",
      "launched",
    ]);
    expect(made).toBe(2);
    await Promise.all(kept);
  });

  test("a follow-up that failed frees its token too: the next request starts anew", async () => {
    const kept: Promise<unknown>[] = [];
    const logged: string[] = [];
    const spy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.join(" "));
      }
    );
    try {
      const w = await launchWorld();
      const sale = await w.addRecordedSale("launch-3", {
        deposits: RECORDED_DEPOSITS,
      });
      let made = 0;
      const launch = createCloseFollowUp(
        (work) => kept.push(work),
        async () => {
          made += 1;
          if (made === 1) throw new Error("no dependencies this time");
          return w.deps;
        },
        new Map()
      );
      await expect(launch(sale)).rejects.toThrow();
      await kept[0];
      expect(await launch(sale)).toBe("launched");
      expect(made).toBe(2);
      await kept[1];
      expect(logged).toEqual(["[close-sale] follow-up failed"]);
    } finally {
      spy.mockRestore();
    }
  });

  test("a read-back that failed is launched for the owner, and logged by check name", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    launchReadsBackWrong(w);
    const f = followUp(w);
    try {
      expect(await f.launch(sale)).toBe("launched");
      await f.kept[0];
      expect(f.logged).toEqual([
        "[close-sale] launch read-back failed: pool-creator",
      ]);
    } finally {
      f.restore();
    }
  });

  test("a launch that failed is failed for now, and logged by kind: no wallet, no mint", async () => {
    // bench_payer short of the launch's floor, not of the fill's needs: the
    // book opens and every order is revealed first, and only the launch
    // waits (the verification round's N-13 (c)).
    const w = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const f = followUp(w);
    try {
      expect(await f.launch(sale)).toBe("failed");
      await f.kept[0];
      expect(f.logged).toEqual(["[close-sale] launch failed: payer-short"]);
      for (const line of f.logged) {
        expect(line).not.toContain(sale.owner);
        expect(line).not.toContain(sale.mint);
      }
      expect(fillStepsOf(w.rpc.landed)).toEqual([
        ["open-fill-book"],
        ["reveal-orders"],
      ]);
    } finally {
      f.restore();
    }
    // Short of the fill's needs too: nothing is sent.
    const empty = await launchWorld({ balance: 1_000_000n });
    const other = await empty.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const g = followUp(empty);
    try {
      expect(await g.launch(other)).toBe("failed");
      await g.kept[0];
      expect(g.logged).toEqual(["[close-sale] launch failed: payer-short"]);
      expect(empty.rpc.landed).toHaveLength(0);
    } finally {
      g.restore();
    }
  });

  test("a close while the settings name no config: failed for now and logged by kind, with the book opened and every order revealed first", async () => {
    // Between this app going live and `set_dlmm_config` (step 57) only the
    // launch waits. A close whose orders stayed hidden would leave the fill
    // anyone can send 24 hours on with the orders revealed by then alone
    // (the verification round's N-13 (c)).
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    await w.setDlmmSettings({ poolConfig: SYSTEM_PROGRAM });
    const f = followUp(w);
    try {
      expect(await f.launch(sale)).toBe("failed");
      await f.kept[0];
      expect(f.logged).toEqual([
        "[close-sale] launch failed: settings-not-set",
      ]);
      expect(fillStepsOf(w.rpc.landed)).toEqual([
        ["open-fill-book"],
        ["reveal-orders"],
      ]);
      expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    } finally {
      f.restore();
    }
  });

  test("a reveal that didn't land holds the launch, and is logged as an alert: no wallet, no mint", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.some(
        (instruction) => instruction.kind === "reveal-orders"
      )
        ? { InstructionError: [0, { Custom: 1 }] }
        : undefined;
    const f = followUp(w);
    try {
      expect(await f.launch(sale)).toBe("failed");
      await f.kept[0];
      expect(f.logged).toEqual([
        "[close-sale] [alert] a reveal didn't land (simulation-failed): the launch waits for it",
      ]);
      for (const line of f.logged) {
        expect(line).not.toContain(sale.owner);
        expect(line).not.toContain(sale.mint);
      }
      // The book opened; no order went in, and nothing of the launch was sent.
      expect(
        w.rpc.landed.map((sent) => sent.instructions.at(-1)?.kind)
      ).toEqual(["open-fill-book"]);
    } finally {
      f.restore();
    }
  });

  test("a launch that can't run on DLMM Pro at all is failed for the owner, and logged by its own kind, for a person to look into", async () => {
    // Someone else's pool where the token's would go, and a pool's creation
    // that makes too many calls by itself.
    const taken = await launchWorld();
    const sale = await taken.addRecordedSale("launch-1");
    takePoolAddress(taken, sale);
    const tooMany = await launchWorld();
    const other = await tooMany.addRecordedSale("launch-1");
    tooMany.env.extraFirstStepCalls = 33;
    for (const [w, token, line, sent] of [
      // Read from the chain before anything is sent.
      [taken, sale, "[close-sale] launch failed: pool-taken", []],
      // Found by simulating the pool's creation alone before any reveal
      // (the verification round's N-08): nothing is sent, so no level is
      // made public for a launch that can't run.
      [tooMany, other, "[close-sale] launch failed: too-many-calls", []],
    ] as const) {
      const f = followUp(w);
      try {
        expect(await f.launch(token)).toBe("failed");
        await f.kept[0];
        expect(f.logged).toEqual([line]);
        expect(fillStepsOf(w.rpc.sends)).toEqual(
          sent.map((kinds) => [...kinds])
        );
      } finally {
        f.restore();
      }
    }
  });

  test("a payout that stops short is logged by kind", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.env.payoutsRefused = true;
    const f = followUp(w);
    try {
      expect(await f.launch(sale)).toBe("launched");
      await f.kept[0];
      expect(f.logged).toHaveLength(1);
      expect(f.logged[0]).toMatch(
        /^\[close-sale\] payout (incomplete|failed: refused)$/
      );
    } finally {
      f.restore();
    }
  });

  test("a host that can't keep work alive: the launch is still answered, and the follow-up still runs", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const logged: string[] = [];
    const spy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.join(" "));
      }
    );
    try {
      // next/server's `after` throws where the host offers no waitUntil.
      const launch = createCloseFollowUp(
        () => {
          throw new Error("`after()` will not work correctly");
        },
        async () => w.deps
      );
      expect(await launch(sale)).toBe("launched");
      expect(logged).toEqual(["[close-sale] follow-up can't be kept alive"]);
      // Nothing keeps the payouts alive, but here nothing stops them either.
      for (let waited = 0; waited < 200 && w.rpc.landed.length < 4; waited++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(
        w.rpc.landed.map((sent) => sent.instructions.at(-1)?.kind)
      ).toEqual(["open-fill-book", "reveal-orders", "dlmm-launch", "payout"]);
    } finally {
      spy.mockRestore();
    }
  });

  test("dependencies that can't be made: the launch rejects for the relay to report, and nothing is left unhandled", async () => {
    const kept: Promise<unknown>[] = [];
    const logged: string[] = [];
    const spy = spyOn(console, "error").mockImplementation(
      (...args: unknown[]) => {
        logged.push(args.join(" "));
      }
    );
    try {
      const launch = createCloseFollowUp(
        (work) => kept.push(work),
        () => Promise.reject(new Error("https://rpc.example/?api-key=secret"))
      );
      const world0 = await launchWorld();
      const sale = await world0.addSale(DEPOSITS);
      // The relay maps a rejection to "failed" (close-sale-relay.ts: launchAfterClose).
      await expect(launch(sale)).rejects.toThrow();
      // The kept work itself never rejects, and logs no error's text.
      await kept[0];
      expect(logged).toEqual(["[close-sale] follow-up failed"]);
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- the catch-up job

/** Every account of the chain that `read` recognizes, with its address. */
function scan<T>(w: AnyWorld, read: (ledger: Ledger, at: Address) => T | null) {
  return [...w.chain.accounts.keys()].flatMap((at) => {
    const value = read(w.chain.accounts, at);
    return value ? [{ at, value }] : [];
  });
}

/**
 * The job over a world: the real launcher on the chain in memory, and the
 * lists as the chain has them at the moment they're asked for. `calls` notes
 * each list, with how many transactions had been sent by then.
 */
function job(w: AnyWorld, overrides: Partial<SettleDependencies> = {}) {
  const lines: string[] = [];
  const calls: string[] = [];
  const note = (what: string) =>
    calls.push(`${what} (after ${w.rpc.sends.length} sends)`);
  const deps: SettleDependencies = {
    ...w.deps,
    listClosedSales: async (): Promise<SaleSummary[]> => {
      note("list closed sales");
      return scan(w, readState)
        .filter(({ value }) => value.phase === SalePhase.Closed)
        .map(({ value }) => ({
          owner: value.owner,
          mint: value.mint,
          number: value.number,
          phase: value.phase,
          closedAt: value.closedAt,
          presaleTotal: value.presaleTotal,
          depositors: value.depositors,
        }))
        .sort((a, b) => (a.closedAt < b.closedAt ? -1 : 1));
    },
    listUnpaidLaunches: async (): Promise<UnpaidLaunch[]> => {
      note("list unpaid launches");
      return scan(w, readRecord)
        .filter(({ value }) => value.unpaidTickets > 0)
        .map(({ value }) => ({
          mint: value.mint,
          unpaidTickets: value.unpaidTickets,
        }))
        .sort((a, b) => (a.mint < b.mint ? -1 : 1));
    },
    listEmptyTickets: async (): Promise<EmptyTicket[]> => {
      note("list empty tickets");
      // A ticket whose tokens wait is kept for their claim (H-04).
      return scan(w, readTicketAt)
        .filter(
          ({ value }) =>
            value.amount === 0n && tokensWaitingIn(value.seal) === null
        )
        .map(({ at, value }) => ({
          address: at,
          mint: value.mint,
          depositor: value.depositor,
          lastApprovalExpiresAt: value.lastApprovalExpiresAt,
        }))
        .sort((a, b) => (a.address < b.address ? -1 : 1));
    },
    listLiveTokens: async (): Promise<TokenRef[]> => {
      note("list live tokens");
      return scan(w, readState)
        .filter(({ value }) => value.phase === SalePhase.Live)
        .map(({ value }) => ({ owner: value.owner, mint: value.mint }))
        .sort((a, b) => (a.mint < b.mint ? -1 : 1));
    },
    listWaitingRefunds: async () => {
      note("list waiting refunds");
      // Beside tokens that were paid, or beside tokens that wait (H-04).
      return scan(w, readTicketAt)
        .filter(
          ({ value }) =>
            value.amount > 0n &&
            (refundWaits(value.seal) || tokensWaitingIn(value.seal) !== null)
        )
        .map(({ at, value }) => ({
          address: at,
          mint: value.mint,
          depositor: value.depositor,
          amount: value.amount,
        }))
        .sort((a, b) => (a.address < b.address ? -1 : 1));
    },
    listWaitingTokens: async () => {
      note("list waiting tokens");
      return scan(w, readTicketAt)
        .flatMap(({ at, value }) => {
          const tokens = tokensWaitingIn(value.seal);
          return tokens === null
            ? []
            : [
                {
                  address: at,
                  mint: value.mint,
                  depositor: value.depositor,
                  tokens,
                  refund: value.amount,
                },
              ];
        })
        .sort((a, b) => byteOrder(a.address, b.address));
    },
    listFillBooks: async () => {
      note("list fill books");
      return scan(w, readBookAt)
        .map(({ at, value }) => ({ address: at, book: value }))
        .sort((a, b) => (a.address < b.address ? -1 : 1));
    },
    print: (line) => lines.push(line),
    ...overrides,
  };
  return {
    deps,
    lines,
    calls,
    run: (options: SettleOptions) => settleSales(deps, options),
  };
}

/** Counts and amounts only: no address (a base58 run of 32 or more), no link, no error text. */
function expectCountsOnly(lines: string[]) {
  expect(lines.length).toBeGreaterThan(0);
  for (const line of lines) {
    expect(line).toStartWith("[settle-sales] ");
    expect(line).not.toMatch(NAMES_AN_ADDRESS);
    // A refused simulation's error by name (bench-sender.ts:
    // simulationErrorName) is a variant's name, "InstructionError", and
    // never a message: on that line alone.
    const text = line.startsWith("[settle-sales] launch simulations refused: ")
      ? line.replace(/\b(?:[A-Z][a-z]+)+Error\b/g, "")
      : line;
    expect(text).not.toMatch(/https?:|api-key|Error/i);
  }
}

const kindsOf = (sents: Sent[]) =>
  sents.map((sent) => sent.instructions[sent.instructions.length - 1].kind);
/** The token state a launch's transaction names: the fourth account of `dlmm_create_pool`, the second of `dlmm_launch`. */
const launchedStateOf = (sent: Sent) => {
  const create = sent.instructions.find(
    (instruction) => instruction.kind === "dlmm-create-pool"
  );
  return create
    ? create.accounts[3]
    : sent.instructions.find(
        (instruction) => instruction.kind === "dlmm-launch"
      )!.accounts[1];
};
/** The transactions among `sents` that carry a launch's step. */
const launchesIn = (sents: Sent[]) =>
  sents.filter((sent) =>
    sent.instructions.some(
      (instruction) =>
        instruction.kind === "dlmm-launch" ||
        instruction.kind === "dlmm-create-pool"
    )
  );
const RUN = { mode: "run", maxLamports: SOL } as const;

/** A ticket of `sale` that holds nothing, whose last approval runs out at `expiresAt`. */
async function addEmptyTicket(w: AnyWorld, sale: BenchSale, expiresAt: bigint) {
  const depositor = (await generateKeyPairSigner()).address;
  const ticket = await findTicketAddress(sale.mint, depositor);
  w.chain.set({
    address: ticket,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: TICKET_RENT,
    executable: false,
    data: Uint8Array.from(
      getTicketEncoder().encode({
        depositor,
        mint: sale.mint,
        amount: 0n,
        lastApprovalExpiresAt: expiresAt,
        bump: 255,
        seal: new Uint8Array(32),
      })
    ),
  });
  return ticket;
}

/**
 * A DLMM Pro world with something of everything: two closed sales of the
 * recorded run (the second closed earlier), a lapsed close, an open sale
 * with an empty ticket that is due and one that isn't, and a live token of
 * the recorded run whose two depositors aren't paid yet.
 */
async function busyWorld() {
  const w = await launchWorld();
  const later = await w.addRecordedSale("launch-3", {
    deposits: RECORDED_DEPOSITS,
  });
  const earlier = await w.addRecordedSale("launch-2", {
    deposits: [300_000_000n, 200_000_000n],
    closedAt: CLOSED_AT - 100n,
  });
  const lapsed = await w.addSale([SOL], SalePhase.Closed, NOW - CLOSE_LAPSE);
  const open = await w.addSale([SOL, 0n], SalePhase.Open);
  const notDue = await addEmptyTicket(w, open, NOW + 300n);
  const live = await w.addRecordedSale("launch-1", {
    deposits: [5_000_000n, 5_000_000n],
  });
  expect(await launchToken(live, w.deps)).toEqual({ status: "launched" });
  // What the job itself sends starts here.
  const sentBefore = w.rpc.sends.length;
  const landedBefore = w.rpc.landed.length;
  const simulatedBefore = w.rpc.simulations.length;
  return {
    w,
    later,
    earlier,
    lapsed,
    open,
    notDue,
    live,
    sent: () => w.rpc.sends.slice(sentBefore),
    landed: () => w.rpc.landed.slice(landedBefore),
    simulated: () => w.rpc.simulations.slice(simulatedBefore),
  };
}

describe("settleSales: run", () => {
  test("the closes first, then the launches (oldest close first), the payouts and the empty tickets; counts only", async () => {
    const b = await busyWorld();
    const { w } = b;
    // The live token's book, opened before the job: its last payout, in the
    // job, closes it.
    const liveFill = await fillLamportsOf(w, b.live);
    expect(liveFill).toBeGreaterThan(0n);
    const start = w.balance();
    const j = job(w);
    const report = await j.run(RUN);

    // The order: each list is read when its turn comes. The live token's
    // launch sent three before the job started: its book's opening, its
    // reveals and the launch. Each launched token is paid right after its
    // own launch, before the next one's: the live token after both.
    expect(j.calls).toEqual([
      "list closed sales (after 3 sends)",
      "list unpaid launches (after 11 sends)",
      "list empty tickets (after 12 sends)",
      "list waiting refunds (after 13 sends)",
      "list waiting tokens (after 13 sends)",
      "list fill books (after 13 sends)",
      "list live tokens (after 13 sends)",
    ]);
    const landed = b.landed();
    expect(kindsOf(landed)).toEqual([
      "open-fill-book",
      "reveal-orders",
      "dlmm-launch",
      "payout",
      "open-fill-book",
      "reveal-orders",
      "dlmm-launch",
      "payout",
      "payout",
      "close-ticket",
    ]);
    // The sale closed earlier launches first; the lapsed one not at all.
    const launches = launchesIn(landed);
    expect(launches).toHaveLength(2);
    expect(launchedStateOf(launches[0])).toBe(b.earlier.state);
    expect(launchedStateOf(launches[1])).toBe(b.later.state);
    expect(w.phaseOf(b.lapsed)).toBe(SalePhase.Closed);
    expect(w.phaseOf(b.open)).toBe(SalePhase.Open);

    // Everyone of the three live tokens is paid.
    for (const sale of [b.live, b.earlier, b.later]) {
      expect(w.record(sale)?.unpaidTickets).toBe(0);
      expect(await holdings(w, sale)).toEqual(
        await sharesOf(w, sale, w.record(sale)!.tokensBought)
      );
    }
    // The due empty ticket is closed; the other one and the deposit stay.
    expect(w.chain.accounts.has(b.open.tickets[1])).toBe(false);
    expect(w.chain.accounts.has(b.notDue)).toBe(true);
    expect(w.chain.accounts.has(b.open.tickets[0])).toBe(true);

    const spent = start - w.balance();
    expect(report).toEqual({
      mode: "run",
      ok: true,
      closedSales: 3,
      lapsedCloses: 1,
      launched: 2,
      alreadyLive: 0,
      launchesPaused: 0,
      launchFailures: {},
      revealsHeld: 0,
      heldOrders: { unlanded: 0, missing: 0, spoiled: 0, unlisted: 0 },
      salesOverCap: 0,
      salesPayerShort: 0,
      payerShortLamports: 0n,
      failedChecks: {},
      unpaidTokens: 3,
      unpaidTickets: 7,
      payoutsComplete: 3,
      payoutsIncomplete: 0,
      payoutFailures: {},
      ticketsPaid: 7,
      ticketsStuck: 0,
      emptyTickets: 2,
      dueTickets: 1,
      ticketsClosed: 1,
      ticketCloseFailures: 0,
      waitingRefunds: 0,
      claimableRefunds: 0,
      notPlainRefunds: 0,
      refundsPaid: 0,
      refundClaimFailures: 0,
      waitingTokens: 0,
      claimableTokens: 0,
      tokensClaimed: 0,
      tokenClaimFailures: 0,
      claimsStuck: 0,
      unclaimableTokens: {},
      staleFillBooks: 0,
      fillBooksClosed: 0,
      fillBookCloseFailures: 0,
      levelsPublic: 0,
      levelsPublicTold: 0,
      collectableTokens: 0,
      collectableLamports: 0n,
      feeReadFailures: 0,
      unrecognizedPools: 0,
      collectionsPaused: 0,
      collections: 0,
      collectionLamports: 0n,
      collectionFailures: {},
      feesCollectedLamports: 0n,
      feesSweptLamports: 0n,
      balanceLamports: start,
      spentLamports: spent,
      // Counted against --max-sol as it was spent: every signature's fee at
      // its highest, and the rent lent (N-15). It never counts back.
      countedLamports: report.countedLamports,
    });
    expect(report.countedLamports! >= spent).toBe(true);
    // Two launches, each with its book's opening and its reveals, and the
    // fees; no token account (H-11: the deposits opened them); the rent of
    // seven tickets, three payout vaults, the three books and the empty
    // ticket came back (the two books the job opened cost it nothing in the
    // end).
    expect(spent).toBe(
      2n * (DLMM_LAUNCH_RENT + 3n * LAUNCH_FEE) -
        liveFill +
        3n * (LAMPORTS_PER_SIGNATURE + PAYOUT_PRIORITY_FEE.startLamports) -
        7n * TICKET_RENT -
        3n * TOKEN_ACCOUNT_RENT +
        LAMPORTS_PER_SIGNATURE -
        TICKET_RENT
    );
    expect(j.lines).toEqual([
      "[settle-sales] run: spending at most 1 SOL",
      "[settle-sales] preflight: ok",
      "[settle-sales] closed sales: 3 (to launch 2, lapsed 1)",
      "[settle-sales] launches: launched 2, already live 0, failed 0",
      "[settle-sales] tokens with unpaid tickets: 3 (7 tickets)",
      "[settle-sales] payouts: complete 3, incomplete 0, failed 0; tickets paid 7, stuck 0",
      "[settle-sales] empty tickets: 2 (due 1)",
      "[settle-sales] ticket closes: closed 1, failed 0",
      "[settle-sales] waiting refunds: 0 (payable now 0, not plain 0)",
      "[settle-sales] waiting tokens: 0 (claimable now 0)",
      "[settle-sales] fill books: 0 (stale 0)",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)",
      "[settle-sales] fees collected: 0 SOL (no treasury is set)",
      `[settle-sales] spent ${formatSol(spent)} SOL`,
      `[settle-sales] counted against --max-sol: ${formatSol(report.countedLamports!)} of 1 SOL`,
    ]);
    expectCountsOnly(j.lines);
  });

  test("a second run finds nothing left to do, and sends nothing", async () => {
    const b = await busyWorld();
    await job(b.w).run(RUN);
    const sends = b.w.rpc.sends.length;
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      closedSales: 1,
      lapsedCloses: 1,
      launched: 0,
      unpaidTokens: 0,
      ticketsPaid: 0,
      emptyTickets: 1,
      dueTickets: 0,
      ticketsClosed: 0,
      spentLamports: 0n,
    });
    expect(b.w.rpc.sends).toHaveLength(sends);
    expect(j.lines).toContain("[settle-sales] spent 0 SOL");
  });

  test("--max-sol: a sale that needs more than is left is passed over, nothing sent for it, said as an alert; the run goes on with what fits (the verification round's N-17)", async () => {
    const b = await busyWorld();
    const j = job(b.w);
    const report = await j.run({
      mode: "run",
      maxLamports: DLMM_LAUNCH_RESERVE_LAMPORTS - 1n,
    });
    expect(report).toMatchObject({
      ok: false,
      launched: 0,
      salesOverCap: 2,
      launchFailures: { "over-cap": 2 },
      // The live token's payout and the due ticket's close fit.
      payoutsComplete: 1,
      ticketsPaid: 2,
      ticketsClosed: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(kindsOf(b.landed())).toEqual(["payout", "close-ticket"]);
    expect(report.countedLamports! <= DLMM_LAUNCH_RESERVE_LAMPORTS - 1n).toBe(
      true
    );
    expect(j.lines).toContain(
      "[settle-sales] [alert] 2 closed sales need more than --max-sol leaves: passed over; launch them with a larger --max-sol"
    );
    expectCountsOnly(j.lines);
  });

  test("a sale whose fill needs more than bench_payer holds is passed over, nothing sent for it, said as an alert with the shortfall; the run goes on with the others (the follow-up round's 03-4)", async () => {
    const b = await busyWorld();
    // The older close's sale counts 5,000 depositors, its book not open
    // yet: its fill takes about 3.3 SOL. bench_payer holds 1 SOL less, more
    // than the other sale and the payouts need.
    patchState(b.w, b.earlier, { depositors: 5_000 });
    const need = await fillPreparationLamports(5_000, b.w.chain.reader);
    expect(need > 2n * SOL).toBe(true);
    debit(b.w.chain.accounts, b.w.payer.address, b.w.balance() - (need - SOL));
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      launched: 1,
      salesPayerShort: 1,
      payerShortLamports: SOL,
      salesOverCap: 0,
      launchFailures: { "payer-short": 1 },
      // The other sale's payout, the live token's, and the due ticket's close.
      payoutsComplete: 2,
      ticketsClosed: 1,
    });
    expect(report.stopped).toBeUndefined();
    // Nothing was sent for the large sale: the other one launched alone.
    const landed = b.landed();
    expect(kindsOf(landed)).toEqual([
      "open-fill-book",
      "reveal-orders",
      "dlmm-launch",
      "payout",
      "payout",
      "close-ticket",
    ]);
    expect(launchedStateOf(landed[2])).toBe(b.later.state);
    expect(b.w.phaseOf(b.earlier)).toBe(SalePhase.Closed);
    expect(b.w.phaseOf(b.later)).toBe(SalePhase.Live);
    expect(j.lines).toContain(
      "[settle-sales] [alert] 1 closed sale needs more than bench_payer holds (short by 1 SOL): passed over; it launches once bench_payer is funded"
    );
    expect(j.lines).toContain("[settle-sales] launch failed: payer-short 1");
    expectCountsOnly(j.lines);
  });

  test("two sales bench_payer can't cover: both passed over, the alert names the largest shortfall (short of the launch's own floor the job stops: the test of a failure the next sale would meet too)", async () => {
    const b = await busyWorld();
    patchState(b.w, b.earlier, { depositors: 5_000 });
    patchState(b.w, b.later, { depositors: 4_000 });
    const need = await fillPreparationLamports(5_000, b.w.chain.reader);
    const less = await fillPreparationLamports(4_000, b.w.chain.reader);
    // Short of both, by 1 SOL of the smaller one's need.
    debit(b.w.chain.accounts, b.w.payer.address, b.w.balance() - (less - SOL));
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      launched: 0,
      salesPayerShort: 2,
      payerShortLamports: need - less + SOL,
      launchFailures: { "payer-short": 2 },
      payoutsComplete: 1,
      ticketsClosed: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      `[settle-sales] [alert] 2 closed sales need more than bench_payer holds (short by up to ${formatSol(need - less + SOL)} SOL): passed over; they launch once bench_payer is funded`
    );
  });

  /** A day's ceiling in memory: `left` lamports of room, what was set aside and given back. */
  function dayCeiling(left: bigint | Error) {
    const asked: Array<[string, bigint]> = [];
    const ceiling = {
      async setAside(lamports: bigint) {
        asked.push(["set aside", lamports]);
        if (left instanceof Error) throw left;
        const granted = left < lamports ? left : lamports;
        left -= granted;
        return { granted, ceiling: 20n * LAMPORTS_PER_SOL, day: "2026-11-28" };
      },
      async giveBack(day: string, lamports: bigint) {
        asked.push([`give back ${day}`, lamports]);
        if (!(left instanceof Error)) left += lamports;
      },
    };
    return { ceiling, asked, left: () => left };
  }
  const LAMPORTS_PER_SOL = 1_000_000_000n;

  test("the day's ceiling (decided 2026-11-28): where it leaves less than --max-sol, a sale that needs more is passed over with an alert naming the day; the run goes on with what fits, and gives back what it didn't count", async () => {
    const b = await busyWorld();
    const day = dayCeiling(DLMM_LAUNCH_RESERVE_LAMPORTS - 1n);
    const j = job(b.w, { dayCeiling: day.ceiling });
    const report = await j.run({
      mode: "run",
      maxLamports: 2n * LAMPORTS_PER_SOL,
    });
    expect(report).toMatchObject({
      launched: 0,
      salesOverCap: 2,
      launchFailures: { "over-cap": 2 },
      // The live token's payout and the due ticket's close fit.
      payoutsComplete: 1,
      ticketsPaid: 2,
      ticketsClosed: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(report.countedLamports! <= DLMM_LAUNCH_RESERVE_LAMPORTS - 1n).toBe(
      true
    );
    expect(j.lines).toContain(
      "[settle-sales] [alert] 2 closed sales need more than the day's ceiling leaves: passed over; they launch on a later day, or with a higher SETTLE_SALES_DAILY_MAX_SOL"
    );
    expect(j.lines[0]).toBe(
      `[settle-sales] run: spending at most ${formatSol(DLMM_LAUNCH_RESERVE_LAMPORTS - 1n)} SOL: what the day's ceiling leaves of --max-sol 2 SOL`
    );
    // Set aside first, the rest given back to that day at the end.
    expect(day.asked).toEqual([
      ["set aside", 2n * LAMPORTS_PER_SOL],
      [
        "give back 2026-11-28",
        DLMM_LAUNCH_RESERVE_LAMPORTS - 1n - report.countedLamports!,
      ],
    ]);
    expect(day.left()).toBe(
      DLMM_LAUNCH_RESERVE_LAMPORTS - 1n - report.countedLamports!
    );
    expectCountsOnly(j.lines);
  });

  test("the day's ceiling: with room for --max-sol it changes nothing, and the run's count is what it set aside less what it gave back", async () => {
    const b = await busyWorld();
    const day = dayCeiling(20n * LAMPORTS_PER_SOL);
    const report = await job(b.w, { dayCeiling: day.ceiling }).run({
      mode: "run",
      maxLamports: 2n * LAMPORTS_PER_SOL,
    });
    expect(report).toMatchObject({ launched: 2, salesOverCap: 0 });
    expect(day.left()).toBe(20n * LAMPORTS_PER_SOL - report.countedLamports!);
  });

  test("the day's ceiling: a day used up sends nothing, said as an alert; one that can't be read sends nothing either; a dry run never asks", async () => {
    for (const left of [0n, new Error("connect ECONNREFUSED")]) {
      const b = await busyWorld();
      const day = dayCeiling(left);
      const j = job(b.w, { dayCeiling: day.ceiling });
      const report = await j.run({
        mode: "run",
        maxLamports: 2n * LAMPORTS_PER_SOL,
      });
      expect(b.sent()).toEqual([]);
      expect(report.ok).toBe(false);
      expect(report.stopped).toBe(
        left === 0n
          ? "the day's ceiling reached"
          : "the day's spending can't be read"
      );
      expect(j.lines[0]).toBe(
        left === 0n
          ? "[settle-sales] [alert] the day's ceiling of 20 SOL is reached: nothing is sent until the day is over (UTC)"
          : "[settle-sales] [alert] the day's spending can't be read: nothing is sent"
      );
      expect(j.calls).toEqual([]);
    }
    const b = await busyWorld();
    const day = dayCeiling(new Error("never asked"));
    await job(b.w, { dayCeiling: day.ceiling }).run({ mode: "dry-run" });
    expect(day.asked).toEqual([]);
  });

  test("the day's ceiling: a payout that runs out of the day's room stops the run as the day's, not --max-sol's", async () => {
    const { w } = await launchedTwenty();
    const day = dayCeiling((3n * PAYOUT_BATCH_COST_LAMPORTS) / 2n);
    const report = await job(w, { dayCeiling: day.ceiling }).run({
      mode: "run",
      maxLamports: 2n * LAMPORTS_PER_SOL,
    });
    expect(report).toMatchObject({
      ok: false,
      stopped: "the day's ceiling reached",
      ticketsPaid: 18,
    });
  });

  test("--max-sol: counted as it is spent, never read back from the balance; the second launch is passed over once the first has used the room, and the payouts that fit go on", async () => {
    const b = await busyWorld();
    const j = job(b.w);
    const report = await j.run({ mode: "run", maxLamports: 50_000_000n });
    // The first launch (the oldest close) fits; what it counted leaves no
    // room for a second. Its payout, and the live token's, fit.
    expect(report).toMatchObject({
      ok: false,
      launched: 1,
      salesOverCap: 1,
      payoutsComplete: 2,
      ticketsPaid: 4,
    });
    expect(report.stopped).toBeUndefined();
    expect(kindsOf(b.landed()).slice(0, 4)).toEqual([
      "open-fill-book",
      "reveal-orders",
      "dlmm-launch",
      "payout",
    ]);
    expect(report.countedLamports! <= 50_000_000n).toBe(true);
    expect(report.spentLamports! <= report.countedLamports!).toBe(true);
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 1, already live 0, failed 1"
    );
  });

  test("--max-sol: an RPC whose balance never falls doesn't lift the cap: what is signed is counted here", async () => {
    const b = await busyWorld();
    const start = b.w.balance();
    // The payer's balance, as this RPC reports it, never moves.
    const accounts: AccountReader = {
      ...b.w.chain.reader,
      getAccount: async (at) => {
        const account = await b.w.chain.reader.getAccount(at);
        return at === b.w.payer.address && account
          ? { ...account, lamports: start }
          : account;
      },
    };
    const report = await job(b.w, { accounts }).run({
      mode: "run",
      maxLamports: 50_000_000n,
    });
    expect(report).toMatchObject({ launched: 1, salesOverCap: 1 });
    expect(report.countedLamports! <= 50_000_000n).toBe(true);
  });

  test("--max-sol: it stops between two batches of a payout, counting what is in flight", async () => {
    const { w, sale } = await launchedTwenty();
    const j = job(w);
    // A batch can take 0.000205 SOL: room for one, not for two at once.
    const report = await j.run({
      mode: "run",
      maxLamports: (3n * PAYOUT_BATCH_COST_LAMPORTS) / 2n,
    });
    expect(report).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      unpaidTokens: 1,
      unpaidTickets: 20,
      payoutsComplete: 0,
      ticketsPaid: 18,
      // The fee went out, and the eighteen tickets' rent came back.
      spentLamports:
        LAMPORTS_PER_SIGNATURE +
        PAYOUT_PRIORITY_FEE.startLamports -
        18n * TICKET_RENT,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(2);
    expect(j.lines).toContain(
      "[settle-sales] payouts: complete 0, incomplete 0, failed 0; tickets paid 18, stuck 0"
    );
    // The next run, with room, finishes it.
    expect(await job(w).run(RUN)).toMatchObject({
      ok: true,
      payoutsComplete: 1,
      ticketsPaid: 2,
    });
  });

  test("one sale's refused launch doesn't hold up the others", async () => {
    const b = await busyWorld();
    b.w.rpc.options.simulationError = (sent) =>
      sent.instructions[0].kind === "dlmm-create-pool" &&
      launchedStateOf(sent) === b.earlier.state
        ? { InstructionError: [0, { Custom: 6053 }] }
        : null;
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      launched: 1,
      launchFailures: { "simulation-failed": 1 },
      payoutsComplete: 2,
      ticketsPaid: 5,
      ticketsClosed: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(b.w.phaseOf(b.earlier)).toBe(SalePhase.Closed);
    expect(b.w.phaseOf(b.later)).toBe(SalePhase.Live);
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 1, already live 0, failed 1"
    );
    expect(j.lines).toContain(
      "[settle-sales] launch failed: simulation-failed 1"
    );
    // The node's error by name, with how often (2026-12-02).
    expect(report.launchErrors).toEqual({
      "InstructionError 0 Custom 6053": 1,
    });
    expect(j.lines).toContain(
      "[settle-sales] launch simulations refused: InstructionError 0 Custom 6053 (1)"
    );
    expectCountsOnly(j.lines);
  });

  test("a reveal that didn't land holds its sale and is said as an alert; the other sales go on", async () => {
    const b = await busyWorld();
    // The job launches the earlier sale first: its reveals are refused,
    // together and each alone; the later sale's land.
    b.w.rpc.options.simulationError = (sent) =>
      sent.instructions.some(
        (instruction) =>
          instruction.kind === "reveal-orders" &&
          instruction.accounts[0] === b.earlier.state
      )
        ? { InstructionError: [0, { Custom: 1 }] }
        : null;
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      launched: 1,
      launchFailures: { "simulation-failed": 1 },
      revealsHeld: 1,
      heldOrders: { unlanded: 2, missing: 0, spoiled: 0, unlisted: 0 },
      launchErrors: { "InstructionError 0 Custom 1": 1 },
    });
    expect(report.stopped).toBeUndefined();
    expect(b.w.phaseOf(b.earlier)).toBe(SalePhase.Closed);
    expect(b.w.phaseOf(b.later)).toBe(SalePhase.Live);
    expect(j.lines).toContain(
      "[settle-sales] [alert] reveals that didn't land hold the fill of 1 closed sale: the next run sends them again"
    );
    expectCountsOnly(j.lines);
  });

  test("a failure the next sale would meet too stops the job: bench_payer too low for a launch", async () => {
    const w = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    await w.addRecordedSale("launch-3", { deposits: RECORDED_DEPOSITS });
    await w.addRecordedSale("launch-1");
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      stopped: "bench_payer's balance is too low",
      closedSales: 2,
      launched: 0,
      launchFailures: { "payer-short": 1 },
    });
    // The first sale's book and reveals went out before its launch's floor
    // (the verification round's N-13 (c)): its orders are all in; the
    // second sale wasn't tried.
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    expect(j.calls.map((call) => call.split(" (")[0])).toEqual([
      "list closed sales",
    ]);
    expect(j.lines.at(-4)).toBe("[settle-sales] launch failed: payer-short 1");
    expect(j.lines.at(-1)).toBe(
      "[settle-sales] stopped: bench_payer's balance is too low"
    );
  });

  test("launches that wait for Bench's config don't stop the job: every closed sale's orders are revealed in that run, and the run after the config is set launches them", async () => {
    const w = await launchWorld();
    const three = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const one = await w.addRecordedSale("launch-1");
    await w.setDlmmSettings({ poolConfig: SYSTEM_PROGRAM });
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      closedSales: 2,
      launched: 0,
      launchFailures: { "settings-not-set": 2 },
    });
    expect(report.stopped).toBeUndefined();
    // Both sales' books, each with every order in (the verification round's
    // N-13 (c)): the second sale was tried although the first one waits.
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    for (const [sale, orders] of [
      [three, 3],
      [one, 1],
    ] as const)
      expect(
        readBookAt(
          w.chain.accounts,
          (await fillAddressesOf(sale.mint, CLOSED_AT)).book
        )
      ).toMatchObject({
        phase: FillPhase.Revealing,
        count: orders,
        capacity: orders,
      });
    expect(launchesIn(w.rpc.sends)).toHaveLength(0);
    expect(j.lines).toContain(
      "[settle-sales] launch failed: settings-not-set 2"
    );
    expectCountsOnly(j.lines);

    // The config set: the next run launches both, and sends no reveal again.
    await w.setDlmmSettings();
    const next = await job(w).run(RUN);
    expect(next).toMatchObject({ launched: 2, launchFailures: {} });
    expect(w.phaseOf(three)).toBe(SalePhase.Live);
    expect(w.phaseOf(one)).toBe(SalePhase.Live);
    expect(
      fillStepsOf(w.rpc.landed).filter(
        (kinds) =>
          kinds.includes("open-fill-book") || kinds.includes("reveal-orders")
      )
    ).toHaveLength(4);
  });

  test("sales whose pool can't be created 12 hours after their close: the job reveals their orders in that run, counts each by its kind as before and goes on to the next sale; the runs after send nothing more for them", async () => {
    const w = await launchWorld();
    // Twelve hours ago to the second, and a little longer ago.
    const taken = await w.addRecordedSale("launch-1", {
      depositors: 2,
      closedAt: NOW - REVEAL_ANYWAY_AFTER_SECONDS,
    });
    const refused = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
      closedAt: NOW - REVEAL_ANYWAY_AFTER_SECONDS - 100n,
    });
    const fine = await w.addRecordedSale("launch-2", { depositors: 3 });
    takePoolAddress(w, taken);
    w.rpc.options.simulationError = (sent) =>
      sent.instructions[0].kind === "dlmm-create-pool" &&
      launchedStateOf(sent) === refused.state
        ? { InstructionError: [0, { Custom: 3007 }] }
        : null;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      closedSales: 3,
      launched: 1,
      launchFailures: { "pool-taken": 1, "simulation-failed": 1 },
      payoutsComplete: 1,
      ticketsPaid: 3,
    });
    expect(report.stopped).toBeUndefined();
    // Every order of both in its close's book: a fill sent by anyone 24
    // hours after the close takes them all, whenever the pool can be
    // created. Nothing of their launches was sent.
    for (const [sale, orders] of [
      [taken, 2],
      [refused, 3],
    ] as const)
      expect(
        readBookAt(
          w.chain.accounts,
          (
            await fillAddressesOf(
              sale.mint,
              readState(w.chain.accounts, sale.state)!.closedAt
            )
          ).book
        )
      ).toMatchObject({
        phase: FillPhase.Revealing,
        count: orders,
        capacity: orders,
      });
    expect(w.phaseOf(taken)).toBe(SalePhase.Closed);
    expect(w.phaseOf(refused)).toBe(SalePhase.Closed);
    expect(w.phaseOf(fine)).toBe(SalePhase.Live);
    expect(stepsOf(w.rpc.sends.filter((sent) => !isPayout(sent)))).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(j.lines).toContain(
      "[settle-sales] launch failed: simulation-failed 1, pool-taken 1"
    );
    expectCountsOnly(j.lines);

    // The next run names both again, and sends nothing.
    const sends = w.rpc.sends.length;
    const again = job(w);
    expect(await again.run(RUN)).toMatchObject({
      ok: false,
      closedSales: 2,
      launched: 0,
      launchFailures: { "pool-taken": 1, "simulation-failed": 1 },
    });
    expect(w.rpc.sends).toHaveLength(sends);
  });

  test("a sale's fill that doesn't land in time is that sale's own: the next sale is tried (the verification round's N-14); a payout that doesn't stops the job; the next run goes on", async () => {
    const b = await busyWorld();
    b.w.rpc.options = { landOnSend: 0, blockhashLifetime: 5 };
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      stopped: "a transaction didn't land in time",
      launched: 0,
      launchFailures: { timeout: 2 },
      payoutFailures: { timeout: 1 },
      ticketsPaid: 0,
    });
    // Each sale's book opening was tried, and the live token's payout.
    expect(new Set(b.sent().map(identityOf)).size).toBe(3);

    b.w.rpc.options = {};
    b.w.rpc.forgetSends();
    expect(await job(b.w).run(RUN)).toMatchObject({
      ok: true,
      launched: 2,
      payoutsComplete: 3,
    });
  });

  test("a listed record whose token can't be found is counted, and the others are still paid", async () => {
    const { w, sale } = await launchedThree();
    const j = job(w);
    const listUnpaidLaunches = j.deps.listUnpaidLaunches;
    j.deps.listUnpaidLaunches = async () => [
      // No token vault names a token state for this mint.
      { mint: STRANGER, unpaidTickets: 4 },
      ...(await listUnpaidLaunches()),
    ];
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      unpaidTokens: 2,
      payoutsComplete: 1,
      payoutFailures: { "no-token": 1 },
      ticketsPaid: 3,
    });
    expect(report.stopped).toBeUndefined();
    expect(w.record(sale)?.unpaidTickets).toBe(0);
    expectCountsOnly(j.lines);
  });

  test("a token launched in this run is paid out even if the node doesn't list its record yet", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const j = job(w, { listUnpaidLaunches: async () => [] });
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      launched: 1,
      unpaidTokens: 1,
      unpaidTickets: 3,
      payoutsComplete: 1,
      ticketsPaid: 3,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(0);
  });

  test("a sale another sender launched meanwhile counts as already live, and its depositors are paid", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const j = job(w);
    // Listed as closed; live by the time the job gets to it.
    const listClosedSales = j.deps.listClosedSales;
    j.deps.listClosedSales = async () => {
      const closed = await listClosedSales();
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      return closed;
    };
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      launched: 0,
      alreadyLive: 1,
      payoutsComplete: 1,
      ticketsPaid: 3,
    });
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 0, already live 1, failed 0"
    );
  });

  test("a launch that reads back wrong is counted by its checks, and its depositors are still paid", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    launchReadsBackWrong(w);
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      launched: 0,
      launchFailures: { "read-back-failed": 1 },
      failedChecks: { "pool-creator": 1 },
      payoutsComplete: 1,
      ticketsPaid: 3,
    });
    expect(report.stopped).toBeUndefined();
    expect(w.record(sale)?.unpaidTickets).toBe(0);
    expect(j.lines).toContain(
      "[settle-sales] launch failed: read-back-failed 1"
    );
    expect(j.lines).toContain(
      "[settle-sales] read-back failed: pool-creator 1"
    );
    expectCountsOnly(j.lines);
  });

  test("a ticket the program refuses is counted as stuck; the other tokens are paid all the same", async () => {
    const b = await busyWorld();
    const { w } = b;
    // The program refuses any payout naming one ticket of the live token.
    const refused = b.live.tickets[0];
    w.rpc.options.simulationError = (sent) =>
      isPayout(sent) && pairsOf(sent).some((pair) => pair.ticket === refused)
        ? { InstructionError: [0, { Custom: 6064 }] }
        : undefined;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      payoutsComplete: 2,
      payoutsIncomplete: 1,
      ticketsPaid: 6,
      ticketsStuck: 1,
      ticketsClosed: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] payouts: complete 2, incomplete 1, failed 0; tickets paid 6, stuck 1"
    );
  });

  test("a depositor whose token account can't take tokens isn't stuck: their tokens park, and the payout completes (H-04)", async () => {
    const b = await busyWorld();
    const { w } = b;
    // One depositor of the live token gave their token account away.
    spoil(
      w,
      await ataOf(b.live.depositors[0], b.live.mint),
      "held",
      b.live.depositors[0],
      b.live.mint
    );
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      payoutsComplete: 3,
      payoutsIncomplete: 0,
      ticketsPaid: 7,
      ticketsStuck: 0,
      // The parked ticket is no empty ticket to close.
      ticketsClosed: 1,
    });
    const parked = readTicketAt(w.chain.accounts, b.live.tickets[0]);
    expect(tokensWaitingIn(parked!.seal)).toBeGreaterThan(0n);
    // A second run leaves it for its claim: nothing is sent for it.
    const sends = w.rpc.sends.length;
    expect(await job(w).run(RUN)).toMatchObject({
      ok: true,
      emptyTickets: 1,
      ticketCloseFailures: 0,
    });
    expect(w.rpc.sends).toHaveLength(sends);
  });

  test("a payout right after its launch that halts the job (the RPC stops answering it): the next sale isn't launched", async () => {
    const b = await busyWorld();
    b.w.rpc.options.beforeSimulation = (sent) => {
      if (isPayout(sent)) throw new Error("down");
    };
    const report = await job(b.w).run(RUN);
    expect(report).toMatchObject({
      ok: false,
      stopped: "the RPC didn't answer",
      launched: 1,
      payoutFailures: { "rpc-error": 1 },
    });
    expect(kindsOf(b.landed())).toEqual([
      "open-fill-book",
      "reveal-orders",
      "dlmm-launch",
    ]);
  });

  test("a token whose payouts the cluster refuses right after its launch in the run: counted once, and not paid again in the same run", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-2", {
      deposits: RECORDED_TWENTY,
    });
    w.rpc.options.simulationError = (sent) =>
      isPayout(sent) ? { InstructionError: [0, { Custom: 6000 }] } : null;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      launched: 1,
      unpaidTokens: 1,
      unpaidTickets: 20,
      payoutFailures: { refused: 1 },
      ticketsPaid: 0,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(20);
    expect(j.lines).toContain(
      "[settle-sales] tokens with unpaid tickets: 1 (20 tickets)"
    );
    expectCountsOnly(j.lines);
  });

  test("a token whose payouts the cluster refuses is counted, and doesn't hold up the others", async () => {
    const w = await launchWorld();
    const refused = await w.addRecordedSale("launch-2", {
      deposits: RECORDED_TWENTY,
    });
    const fine = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    for (const sale of [refused, fine])
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    // Every payout of the first token is refused, whoever's ticket it is.
    w.rpc.options.simulationError = (sent) =>
      isPayout(sent) &&
      sent.instructions[sent.instructions.length - 1].accounts[2] ===
        refused.state
        ? { InstructionError: [0, { Custom: 6000 }] }
        : null;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      unpaidTokens: 2,
      payoutsComplete: 1,
      payoutFailures: { refused: 1 },
      ticketsPaid: 3,
    });
    // One token's trouble: the job isn't stopped by it.
    expect(report.stopped).toBeUndefined();
    expect(w.record(fine)?.unpaidTickets).toBe(0);
    expect(w.record(refused)?.unpaidTickets).toBe(20);
    expect(j.lines).toContain("[settle-sales] payout failed: refused 1");
    expect(j.calls.map((call) => call.split(" (")[0])).toContain(
      "list empty tickets"
    );
    expectCountsOnly(j.lines);
  });

  test("an empty ticket is due a minute after its last approval expired; one that changed since it was listed is left alone", async () => {
    expect(TICKET_DUE_MARGIN_SECONDS).toBe(60n);
    const w = await launchWorld();
    const open = await w.addSale([SOL], SalePhase.Open);
    const expired = await addEmptyTicket(w, open, NOW - 61n);
    // The cluster's clock may trail this machine's: not yet.
    const atTheSecond = await addEmptyTicket(w, open, NOW - 60n);
    const refilled = await addEmptyTicket(w, open, NOW - 61n);
    const j = job(w);
    // Between the listing and its turn, someone deposits into the third again.
    const listEmptyTickets = j.deps.listEmptyTickets;
    j.deps.listEmptyTickets = async () => {
      const empty = await listEmptyTickets();
      setData(
        w.chain.accounts,
        refilled,
        Uint8Array.from(
          getTicketEncoder().encode({
            ...readTicketAt(w.chain.accounts, refilled)!,
            amount: 1_000_000n,
          })
        )
      );
      return empty;
    };
    const start = w.balance();
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      emptyTickets: 3,
      dueTickets: 2,
      ticketsClosed: 1,
      ticketCloseFailures: 0,
    });
    expect(w.chain.accounts.has(expired)).toBe(false);
    expect(w.chain.accounts.has(atTheSecond)).toBe(true);
    expect(w.chain.accounts.has(refilled)).toBe(true);
    // Its rent came back to bench_payer, less the fee.
    expect(w.balance() - start).toBe(TICKET_RENT - LAMPORTS_PER_SIGNATURE);
    expect(j.lines).toContain(
      `[settle-sales] spent nothing: ${formatSol(TICKET_RENT - LAMPORTS_PER_SIGNATURE)} SOL more rent came back than went out`
    );
    expectCountsOnly(j.lines);
  });

  test("a ticket close that fails is counted and the next is tried; three in a row stop the closes, and the run goes on (the verification round's R-H015-V2)", async () => {
    expect(TICKET_CLOSE_FAILURE_LIMIT).toBe(3);
    const five = async (w: AnyWorld) => {
      const open = await w.addSale([SOL], SalePhase.Open);
      const tickets: Address[] = [];
      for (let i = 0; i < 5; i++)
        tickets.push(await addEmptyTicket(w, open, NOW - 600n));
      return tickets.sort();
    };
    const refusal = { InstructionError: [0, { Custom: 6049 }] };

    // The cluster refuses the second ticket's close, and only that one.
    const w = await launchWorld();
    const tickets = await five(w);
    w.rpc.options.simulationError = (sent) =>
      sent.instructions[0].accounts[2] === tickets[1] ? refusal : null;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      dueTickets: 5,
      ticketsClosed: 4,
      ticketCloseFailures: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(tickets.map((ticket) => w.chain.accounts.has(ticket))).toEqual([
      false,
      true,
      false,
      false,
      false,
    ]);
    expect(j.lines).toContain(
      "[settle-sales] ticket closes: closed 4, failed 1"
    );

    // Every close refused: after three, the closes stop; the steps after
    // them run.
    const v = await launchWorld();
    await five(v);
    v.rpc.options.simulationError = () => refusal;
    const k = job(v);
    const stopped = await k.run(RUN);
    expect(stopped).toMatchObject({
      ok: false,
      ticketsClosed: 0,
      ticketCloseFailures: 3,
    });
    expect(stopped.stopped).toBeUndefined();
    expect(v.rpc.simulations).toHaveLength(3);
    expect(k.lines).toContain(
      "[settle-sales] ticket closes: stopped, they keep failing"
    );
    expect(k.lines).toContain("[settle-sales] fill books: 0 (stale 0)");
    expectCountsOnly(k.lines);
  });

  test("the preflight: settings that name another bench_payer, or no program, stop the job before anything", async () => {
    const b = await busyWorld();
    b.w.setSettings({ benchPayer: STRANGER });
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      stopped: "preflight: the global settings name another bench_payer",
      closedSales: 0,
    });
    expect(j.calls).toEqual([]);
    expect(b.sent()).toHaveLength(0);
    expect(j.lines).toEqual([
      "[settle-sales] run: spending at most 1 SOL",
      "[settle-sales] stopped: preflight: the global settings name another bench_payer",
    ]);

    const w = await launchWorld();
    expect(await checkSettlePreflight(w.deps)).toEqual({ ok: true });
    const [global] = await findGlobalPda();
    const settings = w.chain.accounts.get(global)!;
    w.chain.accounts.delete(global);
    expect(await checkSettlePreflight(w.deps)).toEqual({
      ok: false,
      problem: "Bench's global settings don't exist",
    });
    w.chain.set(settings);
    w.chain.accounts.delete(BENCH_PROGRAM_ADDRESS);
    expect(await checkSettlePreflight(w.deps)).toEqual({
      ok: false,
      problem: "Bench's program isn't deployed",
    });
    // The launch settings aren't asked for: before launches open, the job
    // still closes empty tickets.
    const early = await launchWorld({ settings: false });
    expect(await checkSettlePreflight(early.deps)).toEqual({ ok: true });
  });

  test("a list or a balance that can't be read stops the job, and the error's text is never printed", async () => {
    const b = await busyWorld();
    const failing = async (): Promise<never> => {
      throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
    };
    for (const [list, reason] of [
      ["listClosedSales", "listing the closed sales failed"],
      [
        "listUnpaidLaunches",
        "listing the live tokens with unpaid tickets failed",
      ],
      ["listEmptyTickets", "listing the empty tickets failed"],
    ] as const) {
      const broken: Partial<SettleDependencies> = {};
      broken[list] = failing;
      const j = job(b.w, broken);
      const report = await j.run({ mode: "dry-run" });
      expect(report).toMatchObject({ ok: false, stopped: reason });
      expect(j.lines.at(-1)).toBe(`[settle-sales] stopped: ${reason}`);
      expectCountsOnly(j.lines);
    }

    b.w.chain.failReads = true;
    const j = job(b.w);
    expect(await j.run(RUN)).toMatchObject({
      ok: false,
      stopped: "the preflight failed",
    });
    expect(j.calls).toEqual([]);
    expectCountsOnly(j.lines);
  });
});

// ------------------------------------------------- the claims of tokens that wait

/** The tickets and token accounts the claims of a transaction name, in order. */
function claimsOf(sent: Sent) {
  return sent.instructions
    .filter((instruction) => instruction.kind === "claim-tokens")
    .map((instruction) => ({
      ticket: instruction.accounts[6],
      depositor: instruction.accounts[7],
      destination: instruction.accounts[8],
    }));
}
const isClaim = (sent: Sent) =>
  sent.instructions.some((instruction) => instruction.kind === "claim-tokens");

/**
 * Live tokens whose depositors' tokens all parked at their payout: their
 * token accounts were gone. `reopen` opens one again, clean, as their
 * wallet would. The first token has twenty depositors, more than one
 * transaction of claims takes; the second, of another recorded run, three.
 */
async function parkedWorld() {
  const w = await launchWorld();
  const twenty = await w.addRecordedSale("launch-2", {
    deposits: RECORDED_TWENTY,
  });
  const three = await w.addRecordedSale("launch-3", {
    deposits: RECORDED_DEPOSITS,
  });
  const shares = new Map<Address, bigint[]>();
  for (const sale of [twenty, three]) {
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    shares.set(
      sale.mint,
      await sharesOf(w, sale, w.record(sale)!.tokensBought)
    );
    for (const depositor of sale.depositors)
      spoil(
        w,
        await ataOf(depositor, sale.mint),
        "missing",
        depositor,
        sale.mint
      );
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: sale.depositors.length,
    });
  }
  const reopen = async (sale: BenchSale, i: number) =>
    w.chain.set({
      address: await ataOf(sale.depositors[i], sale.mint),
      owner: TOKEN_PROGRAM_ADDRESS,
      lamports: TOKEN_ACCOUNT_RENT,
      executable: false,
      data: tokenAccountData({
        mint: sale.mint,
        owner: sale.depositors[i],
        amount: 0n,
      }),
    });
  return { w, twenty, three, shares, reopen };
}

describe("unclaimableReason: what keeps a claim from paying tokens that wait (H-04)", () => {
  test("only into the depositor's associated account, theirs, with no delegate and no close authority, while their wallet is the System Program's; else the first reason that applies", async () => {
    const depositor = (await generateKeyPairSigner()).address;
    const mint = (await generateKeyPairSigner()).address;
    const plain = { owner: SYSTEM_PROGRAM };
    const account = (
      fields: Partial<Parameters<typeof tokenAccountData>[0]> = {}
    ) => ({
      owner: TOKEN_PROGRAM_ADDRESS,
      data: tokenAccountData({ mint, owner: depositor, amount: 7n, ...fields }),
    });
    const reason = (
      wallet: { owner: Address } | null,
      held: { owner: Address; data: Uint8Array } | null
    ) => unclaimableReason({ wallet, account: held, depositor, mint });

    expect(reason(plain, account())).toBeNull();
    // A wallet that isn't there is the System Program's, as the runtime
    // has it: emptied, it still takes tokens.
    expect(reason(null, account())).toBeNull();
    // Handed to another program, SPL Token's (a multisig) or any other.
    expect(reason({ owner: TOKEN_PROGRAM_ADDRESS }, account())).toBe(
      "wallet-not-system"
    );
    expect(reason({ owner: BENCH_PROGRAM_ADDRESS }, account())).toBe(
      "wallet-not-system"
    );
    expect(reason(plain, null)).toBe("no-account");
    // Something else at the address: no token account of the mint.
    expect(
      reason(plain, { owner: SYSTEM_PROGRAM, data: new Uint8Array(0) })
    ).toBe("no-account");
    expect(
      reason(plain, { owner: TOKEN_PROGRAM_ADDRESS, data: new Uint8Array(82) })
    ).toBe("no-account");
    expect(reason(plain, account({ mint: STRANGER }))).toBe("no-account");
    expect(reason(plain, account({ owner: STRANGER }))).toBe("handed-away");
    expect(reason(plain, account({ delegate: STRANGER }))).toBe("delegate");
    expect(reason(plain, account({ closeAuthority: STRANGER }))).toBe(
      "close-authority"
    );
    // A delegate or close authority of the depositor's own is someone too.
    expect(reason(plain, account({ delegate: depositor }))).toBe("delegate");
    // The first that applies, in this order.
    expect(reason({ owner: TOKEN_PROGRAM_ADDRESS }, null)).toBe(
      "wallet-not-system"
    );
    expect(
      reason(plain, account({ owner: STRANGER, delegate: STRANGER }))
    ).toBe("handed-away");
    expect(
      reason(plain, account({ delegate: STRANGER, closeAuthority: STRANGER }))
    ).toBe("delegate");
  });
});

describe("settleSales: the tokens that wait (H-04)", () => {
  test("claimed where a claim can pay them now: each token's own, 18 to a transaction, in the tickets' byte order, sent by bench_payer alone without a priority fee; each depositor gets their share, the tickets close, and the last claim closes the payout vault", async () => {
    expect(CLAIMS_PER_TRANSACTION).toBe(18);
    const { w, twenty, three, shares, reopen } = await parkedWorld();
    for (const sale of [twenty, three])
      for (const i of sale.depositors.keys()) await reopen(sale, i);
    const before = w.balance();
    const rent = [twenty, three].reduce(
      (sum, sale) =>
        sum +
        BigInt(sale.tickets.length) * TICKET_RENT +
        (w.chain.accounts.get(sale.a.payoutVault)?.lamports ?? 0n),
      0n
    );
    const sends = w.rpc.sends.length;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      waitingTokens: 23,
      claimableTokens: 23,
      tokensClaimed: 23,
      tokenClaimFailures: 0,
      unclaimableTokens: {},
    });
    expect(j.lines).toContain(
      "[settle-sales] waiting tokens: 23 (claimable now 23)"
    );
    expect(j.lines).toContain(
      "[settle-sales] token claims: claimed 23, failed 0"
    );
    expectCountsOnly(j.lines);

    const claims = w.rpc.sends.slice(sends).filter(isClaim);
    // A transaction's claims are of one token (the third account of each
    // names its token state): 18 and 2 of the first one's, 3 of the other's.
    const ofSale = (sale: BenchSale) =>
      claims.filter((sent) =>
        sent.instructions.every(
          (instruction) => instruction.accounts[2] === sale.state
        )
      );
    expect(ofSale(twenty).map((sent) => claimsOf(sent).length)).toEqual([
      18, 2,
    ]);
    expect(ofSale(three).map((sent) => claimsOf(sent).length)).toEqual([3]);
    expect(claims).toHaveLength(3);
    for (const sent of claims) {
      expect(sent.signers).toEqual([w.payer.address]);
      expect(sent.feePayer).toBe(w.payer.address);
      expect(sent.config.priorityFeeLamports).toBeUndefined();
      const n = claimsOf(sent).length;
      expect(sent.config.computeUnitLimit).toBe(
        CLAIM_COMPUTE_UNITS_BASE + CLAIM_COMPUTE_UNITS_PER_CLAIM * n
      );
      expect(sent.config.loadedAccountsDataSizeLimit).toBe(
        PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT
      );
      // Eight accounts all of a token's claims share (bench_payer, the
      // program, the settings, the token state, the record, the two vaults,
      // SPL Token), three of each claim's own.
      expect(sent.accounts).toBe(8 + 3 * n);
      expect(sent.accounts).toBeLessThanOrEqual(MAX_TRANSACTION_ACCOUNTS);
    }
    // Each token's claims apart, in its tickets' byte order; into each
    // depositor's associated account, unsigned by them.
    for (const sale of [twenty, three]) {
      const named = ofSale(sale).flatMap(claimsOf);
      expect(named.map((claim) => claim.ticket)).toEqual(
        inByteOrder(sale.tickets)
      );
      for (const claim of named) {
        const i = sale.tickets.indexOf(claim.ticket);
        expect(claim.depositor).toBe(sale.depositors[i]);
        expect(claim.destination).toBe(
          await ataOf(sale.depositors[i], sale.mint)
        );
      }
      expect(await holdings(w, sale)).toEqual(shares.get(sale.mint)!);
      for (const ticket of sale.tickets)
        expect(w.chain.accounts.has(ticket)).toBe(false);
      expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(false);
      expect(w.record(sale)!.parkedTokens).toBe(0n);
    }
    // The tickets' and the vaults' rent came back, less three fees.
    expect(w.balance() - before).toBe(rent - 3n * LAMPORTS_PER_SIGNATURE);
    // Nothing waits any more.
    const again = w.rpc.sends.length;
    expect(await job(w).run(RUN)).toMatchObject({
      ok: true,
      waitingTokens: 0,
      claimableTokens: 0,
    });
    expect(w.rpc.sends).toHaveLength(again);
  });

  test("the others wait for their depositor, counted by what keeps them, and nothing is sent for them, run after run; once they put it right, the next run claims them", async () => {
    const { w, twenty, shares, reopen } = await parkedWorld();
    const sale = twenty;
    // All but the first opened again; three of those spoiled again.
    const ways = ["missing", "held", "delegate", "close authority"] as const;
    for (const i of sale.depositors.keys()) if (i > 0) await reopen(sale, i);
    for (const [i, how] of ways.entries())
      if (how !== "missing")
        spoil(
          w,
          await ataOf(sale.depositors[i], sale.mint),
          how,
          sale.depositors[i],
          sale.mint
        );
    // A fifth's wallet went to another program; their account is clean.
    w.chain.set({
      address: sale.depositors[4],
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: SOL,
      executable: false,
      data: new Uint8Array(0),
    });
    // The other token's three wait too, all for want of an account.
    const sends = w.rpc.sends.length;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      waitingTokens: 23,
      claimableTokens: 15,
      tokensClaimed: 15,
      tokenClaimFailures: 0,
      unclaimableTokens: {
        "no-account": 4,
        "handed-away": 1,
        delegate: 1,
        "close-authority": 1,
        "wallet-not-system": 1,
      },
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] waiting tokens: 23 (claimable now 15; waiting for their depositor: no-account 4, handed-away 1, delegate 1, close-authority 1, wallet-not-system 1)"
    );
    expectCountsOnly(j.lines);
    const claims = w.rpc.sends.slice(sends).filter(isClaim);
    expect(claims.map((sent) => claimsOf(sent).length)).toEqual([15]);
    const share = shares.get(sale.mint)!;
    const waiting = share.slice(0, 5).reduce((sum, n) => sum + n, 0n);
    // Their tokens wait in the vault, which stays open for them.
    expect(w.record(sale)!.parkedTokens).toBe(waiting);
    expect(readTokenAt(w.chain.accounts, sale.a.payoutVault)?.amount).toBe(
      waiting
    );
    for (const i of [0, 1, 2, 3, 4])
      expect(
        tokensWaitingIn(readTicketAt(w.chain.accounts, sale.tickets[i])!.seal)
      ).toBe(share[i]);

    // Run after run: nothing sent, nothing failed.
    for (let run = 0; run < 2; run++) {
      const before = w.rpc.sends.length;
      expect(await job(w).run(RUN)).toMatchObject({
        ok: true,
        waitingTokens: 8,
        claimableTokens: 0,
        tokenClaimFailures: 0,
      });
      expect(w.rpc.sends.length - before).toBe(0);
    }

    // They put it right: the account opened, handed back, the delegate
    // revoked, the close authority taken off. The wallet stays another
    // program's: its tokens keep waiting.
    for (const i of [0, 1, 2, 3]) await reopen(sale, i);
    const later = await job(w).run(RUN);
    expect(later).toMatchObject({
      ok: true,
      waitingTokens: 8,
      claimableTokens: 4,
      tokensClaimed: 4,
      unclaimableTokens: { "no-account": 3, "wallet-not-system": 1 },
    });
    for (const i of [0, 1, 2, 3])
      expect(await w.held(sale, sale.depositors[i])).toBe(share[i]);
    expect(w.record(sale)!.parkedTokens).toBe(share[4]);
    expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(true);
  });

  test("a dry run counts them and what their claims would cost, and sends nothing", async () => {
    const { w, twenty, three, reopen } = await parkedWorld();
    const sends = w.rpc.sends.length;
    const none = await job(w).run({ mode: "dry-run" });
    expect(none).toMatchObject({
      ok: true,
      waitingTokens: 23,
      claimableTokens: 0,
      tokensClaimed: 0,
      unclaimableTokens: { "no-account": 23 },
    });
    for (const sale of [twenty, three])
      for (const i of sale.depositors.keys()) await reopen(sale, i);
    const j = job(w);
    const all = await j.run({ mode: "dry-run" });
    expect(all).toMatchObject({
      ok: true,
      waitingTokens: 23,
      claimableTokens: 23,
      tokensClaimed: 0,
      unclaimableTokens: {},
    });
    // Three transactions: 18 and 2 of the first token's, 3 of the other's.
    expect(all.estimatedLamports! - none.estimatedLamports!).toBe(
      3n * LAMPORTS_PER_SIGNATURE
    );
    expect(j.lines).toContain(
      "[settle-sales] waiting tokens: 23 (claimable now 23)"
    );
    expect(w.rpc.sends).toHaveLength(sends);
  });

  test("a transaction of claims the cluster refuses is sent again claim by claim, each with the most a transaction may load: the others are claimed, the refused one counts as a failure and an alert; three in a row stop the claims, and the run goes on (the verification round's R-H015-V2)", async () => {
    const { w, three, reopen } = await parkedWorld();
    for (const i of three.depositors.keys()) await reopen(three, i);
    const [refused] = inByteOrder(three.tickets).slice(1);
    w.rpc.options.simulationError = (sent) =>
      claimsOf(sent).some((claim) => claim.ticket === refused)
        ? { InstructionError: [0, { Custom: 6000 }] }
        : null;
    const report = await job(w).run(RUN);
    expect(report).toMatchObject({
      ok: false,
      claimableTokens: 3,
      tokensClaimed: 2,
      tokenClaimFailures: 1,
    });
    expect(report.stopped).toBeUndefined();
    expect(w.chain.accounts.has(refused)).toBe(true);
    for (const ticket of three.tickets)
      if (ticket !== refused) expect(w.chain.accounts.has(ticket)).toBe(false);

    // Every claim refused: the third in a row stops the claims; the fill
    // books, the collections and the sweep still run.
    const second = await parkedWorld();
    const all = second.w;
    for (const i of second.twenty.depositors.keys())
      await second.reopen(second.twenty, i);
    all.rpc.options.simulationError = (sent) =>
      isClaim(sent) ? { InstructionError: [0, { Custom: 6000 }] } : null;
    const j = job(all);
    const halted = await j.run(RUN);
    expect(halted).toMatchObject({
      ok: false,
      tokensClaimed: 0,
      tokenClaimFailures: TICKET_CLOSE_FAILURE_LIMIT,
      claimsStuck: TICKET_CLOSE_FAILURE_LIMIT,
    });
    expect(halted.stopped).toBeUndefined();
    // The transaction of 18, then its first three alone, each with the most
    // a transaction may load.
    const claimSends = all.rpc.simulations.filter(isClaim);
    expect(claimSends.map((sent) => claimsOf(sent).length)).toEqual([
      18, 1, 1, 1,
    ]);
    expect(
      claimSends.map((sent) => sent.config.loadedAccountsDataSizeLimit)
    ).toEqual([
      PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      MAX_LOADED_ACCOUNTS_DATA_SIZE,
      MAX_LOADED_ACCOUNTS_DATA_SIZE,
      MAX_LOADED_ACCOUNTS_DATA_SIZE,
    ]);
    expect(j.lines).toContain(
      "[settle-sales] token claims: claimed 0, failed 3"
    );
    expect(j.lines).toContain(
      "[settle-sales] token claims: stopped, they keep failing"
    );
    expect(j.lines).toContain("[settle-sales] fill books: 0 (stale 0)");
    expect(j.lines).toContain(
      "[settle-sales] [alert] waiting tokens the job can't claim, even alone: 3"
    );
  });

  test("a claim that someone else makes meanwhile fails ours, harmlessly: the others are claimed, and theirs is no failure", async () => {
    const { w, three, shares, reopen } = await parkedWorld();
    for (const i of three.depositors.keys()) await reopen(three, i);
    const [first] = inByteOrder(three.tickets);
    const i = three.tickets.indexOf(first);
    w.rpc.options.beforeSimulation = async (sent) => {
      if (!isClaim(sent)) return;
      w.rpc.options.beforeSimulation = undefined;
      // The depositor claims their own, into their associated account.
      const instruction = await buildClaimTokensInstruction({
        benchPayer: w.payer.address,
        owner: three.owner,
        mint: three.mint,
        ticket: first,
        depositor: three.depositors[i],
        destination: await ataOf(three.depositors[i], three.mint),
      });
      await runClaimTokens(
        w.chain.accounts,
        (instruction.accounts ?? []).map((account) => account.address),
        [three.depositors[i]]
      );
    };
    const report = await job(w).run(RUN);
    expect(report).toMatchObject({
      ok: true,
      claimableTokens: 3,
      tokensClaimed: 2,
      tokenClaimFailures: 0,
    });
    expect(await holdings(w, three)).toEqual(shares.get(three.mint)!);
    expect(w.chain.accounts.has(three.a.payoutVault)).toBe(false);
  });

  test("a claim whose confirmation never shows: that it landed is read from its tickets, and it isn't signed again", async () => {
    const { w, three, shares, reopen } = await parkedWorld();
    for (const i of three.depositors.keys()) await reopen(three, i);
    w.rpc.options = { hideStatus: true, blockhashLifetime: 1 };
    const blockhashes = w.rpc.blockhashes;
    const report = await job(w).run(RUN);
    w.rpc.options = {};
    expect(report).toMatchObject({ ok: true, tokensClaimed: 3 });
    expect(w.rpc.blockhashes - blockhashes).toBe(1);
    expect(await holdings(w, three)).toEqual(shares.get(three.mint)!);
  });
});

describe("settleSales: dry run", () => {
  test("lists what a run would do, simulates each launch, and sends nothing", async () => {
    const b = await busyWorld();
    const { w } = b;
    const balance = w.balance();
    const j = job(w);
    const report = await j.run({ mode: "dry-run" });

    expect(b.sent()).toHaveLength(0);
    expect(w.balance()).toBe(balance);
    // What each launch a run would send can run before the orders are
    // revealed, signed and simulated: the pool's creation, the older close
    // first. The fill and the launch can't be simulated before the reveals,
    // which a dry run doesn't send.
    const simulated = b.simulated();
    expect(fillStepsOf(simulated)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-create-pool"],
    ]);
    expect(launchedStateOf(simulated[0])).toBe(b.earlier.state);

    // Two launches, each with its fill's preparation; a batch for each
    // token's depositors, a transaction's fee each (no token account's rent
    // since H-11); one ticket to close.
    const cost =
      2n * DLMM_LAUNCH_RESERVE_LAMPORTS +
      (await fillPreparationLamports(2, w.chain.reader)) +
      (await fillPreparationLamports(3, w.chain.reader)) +
      3n * PAYOUT_BATCH_COST_LAMPORTS +
      LAMPORTS_PER_SIGNATURE;
    expect(report).toEqual({
      mode: "dry-run",
      ok: true,
      closedSales: 3,
      lapsedCloses: 1,
      launched: 0,
      alreadyLive: 0,
      launchesPaused: 0,
      launchFailures: {},
      revealsHeld: 0,
      heldOrders: { unlanded: 0, missing: 0, spoiled: 0, unlisted: 0 },
      salesOverCap: 0,
      salesPayerShort: 0,
      payerShortLamports: 0n,
      failedChecks: {},
      simulations: { ok: 2, failed: 0, beforeTheFill: 2, paused: 0 },
      unpaidTokens: 1,
      unpaidTickets: 2,
      waitingTokens: 0,
      claimableTokens: 0,
      tokensClaimed: 0,
      tokenClaimFailures: 0,
      claimsStuck: 0,
      unclaimableTokens: {},
      payoutsComplete: 0,
      payoutsIncomplete: 0,
      payoutFailures: {},
      ticketsPaid: 0,
      ticketsStuck: 0,
      emptyTickets: 2,
      dueTickets: 1,
      ticketsClosed: 0,
      ticketCloseFailures: 0,
      waitingRefunds: 0,
      claimableRefunds: 0,
      notPlainRefunds: 0,
      refundsPaid: 0,
      refundClaimFailures: 0,
      staleFillBooks: 0,
      fillBooksClosed: 0,
      fillBookCloseFailures: 0,
      levelsPublic: 0,
      levelsPublicTold: 0,
      collectableTokens: 0,
      collectableLamports: 0n,
      feeReadFailures: 0,
      unrecognizedPools: 0,
      collectionsPaused: 0,
      collections: 0,
      collectionLamports: 0n,
      collectionFailures: {},
      feesCollectedLamports: 0n,
      feesSweptLamports: 0n,
      balanceLamports: balance,
      estimatedLamports: cost,
    });
    expect(j.lines).toEqual([
      "[settle-sales] dry run: nothing is sent",
      "[settle-sales] preflight: ok",
      "[settle-sales] closed sales: 3 (to launch 2, lapsed 1)",
      "[settle-sales] launch simulations: ok 2, failed 0",
      "[settle-sales] launches simulated up to their fill (their orders aren't revealed yet): 2",
      "[settle-sales] tokens with unpaid tickets: 1 (2 tickets)",
      "[settle-sales] empty tickets: 2 (due 1)",
      "[settle-sales] waiting refunds: 0 (payable now 0, not plain 0)",
      "[settle-sales] waiting tokens: 0 (claimable now 0)",
      // The live token's: launched, its payouts not done.
      "[settle-sales] fill books: 1 (stale 0)",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)",
      "[settle-sales] fees collected: 0 SOL (no treasury is set)",
      `[settle-sales] cost: at most about ${formatSol(cost)} SOL; bench_payer holds ${formatSol(balance)} SOL`,
    ]);
    expectCountsOnly(j.lines);
  });

  test("a launch the cluster would refuse, or a balance short of the cost: not ok, still nothing sent", async () => {
    const b = await busyWorld();
    b.w.rpc.options.simulationError = (sent) =>
      launchedStateOf(sent) === b.later.state ? "refused" : null;
    const j = job(b.w);
    const report = await j.run({ mode: "dry-run" });
    expect(report).toMatchObject({
      ok: false,
      simulations: { ok: 1, failed: 1 },
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] launch simulations: ok 1, failed 1"
    );

    // Enough for the launch's cost, but not for the budget it has to lend.
    const poor = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    await poor.addRecordedSale("launch-3", { deposits: RECORDED_DEPOSITS });
    const k = job(poor);
    const short = await k.run({ mode: "dry-run" });
    expect(short).toMatchObject({
      ok: false,
      simulations: { ok: 1, failed: 0 },
    });
    expect(short.estimatedLamports! < DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n).toBe(
      true
    );
    expect(k.lines.at(-1)).toBe(
      "[settle-sales] bench_payer's balance doesn't cover it"
    );
    expect(poor.rpc.sends).toHaveLength(0);
  });

  test("nothing to do: ok, at no cost", async () => {
    const w = await launchWorld();
    const j = job(w);
    expect(await j.run({ mode: "dry-run" })).toMatchObject({
      ok: true,
      closedSales: 0,
      unpaidTokens: 0,
      emptyTickets: 0,
      estimatedLamports: 0n,
    });
    expect(j.lines).toEqual([
      "[settle-sales] dry run: nothing is sent",
      "[settle-sales] preflight: ok",
      "[settle-sales] closed sales: 0 (to launch 0, lapsed 0)",
      "[settle-sales] tokens with unpaid tickets: 0 (0 tickets)",
      "[settle-sales] empty tickets: 0 (due 0)",
      "[settle-sales] waiting refunds: 0 (payable now 0, not plain 0)",
      "[settle-sales] waiting tokens: 0 (claimable now 0)",
      "[settle-sales] fill books: 0 (stale 0)",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)",
      "[settle-sales] fees collected: 0 SOL (no treasury is set)",
      "[settle-sales] cost: at most about 0 SOL; bench_payer holds 10 SOL",
    ]);
  });
});

// ---------------------------------------------------------------- after a pull

/** The settings with a treasury, which holds `lamports` already (a multisig's vault does). */
async function setTreasury(
  w: AnyWorld,
  lamports: bigint = SOL
): Promise<Address> {
  const treasury = (await generateKeyPairSigner()).address;
  const [global] = await findGlobalPda();
  setData(
    w.chain.accounts,
    global,
    Uint8Array.from(
      getGlobalEncoder().encode({
        ...getGlobalDecoder().decode(w.chain.accounts.get(global)!.data),
        treasury,
      })
    )
  );
  if (lamports > 0n) credit(w.chain.accounts, treasury, lamports);
  return treasury;
}

/** Bench's share of the fees as pulls leave it: `lamports` above the account's rent minimum. */
async function fundBenchFees(w: AnyWorld, lamports: bigint): Promise<Address> {
  const [benchFees] = await findBenchFeesPda();
  const held = w.chain.accounts.get(benchFees)?.lamports ?? 0n;
  credit(
    w.chain.accounts,
    benchFees,
    (held === 0n ? rentFor(0) : 0n) + lamports
  );
  return benchFees;
}

const lamportsAt = (w: AnyWorld, at: Address) =>
  w.chain.accounts.get(at)?.lamports ?? 0n;

describe("sweepTreasury: Bench's share of the fees", () => {
  test("without a treasury nothing is forwarded", async () => {
    const w = await launchWorld();
    await fundBenchFees(w, SOL);
    expect(await readCollectedFees(w.deps)).toEqual({
      treasury: null,
      lamports: SOL,
    });
    expect(await sweepTreasury(w.deps)).toEqual({ status: "no-treasury" });
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("below the threshold the fees wait: a sweep costs a fee", async () => {
    const w = await launchWorld();
    await setTreasury(w);
    expect(await sweepTreasury(w.deps)).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
    const benchFees = await fundBenchFees(w, SWEEP_MIN_LAMPORTS - 1n);
    expect(await sweepTreasury(w.deps)).toEqual({
      status: "below-threshold",
      lamports: SWEEP_MIN_LAMPORTS - 1n,
    });
    expect(w.rpc.sends).toHaveLength(0);
    expect(lamportsAt(w, benchFees)).toBe(rentFor(0) + SWEEP_MIN_LAMPORTS - 1n);
  });

  test("from the threshold on: everything above the rent minimum goes to the treasury in the settings", async () => {
    const w = await launchWorld();
    const treasury = await setTreasury(w);
    const benchFees = await fundBenchFees(w, SWEEP_MIN_LAMPORTS + 123n);
    const balance = w.balance();

    expect(await sweepTreasury(w.deps)).toEqual({
      status: "swept",
      lamports: SWEEP_MIN_LAMPORTS + 123n,
    });
    expect(lamportsAt(w, treasury)).toBe(SOL + SWEEP_MIN_LAMPORTS + 123n);
    expect(lamportsAt(w, benchFees)).toBe(rentFor(0));
    // bench_payer paid the fee, and nothing of the fees passed through it.
    expect(balance - w.balance()).toBe(LAMPORTS_PER_SIGNATURE);

    const sent = w.rpc.landed.at(-1)!;
    expect(sent.signers).toEqual([w.payer.address]);
    expect(sent.config).toEqual({
      computeUnitLimit: SWEEP_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: 12 * 1024 * 1024,
    });
    expect(sent.instructions.map((instruction) => instruction.kind)).toEqual([
      "sweep-treasury",
    ]);
    expect(sent.instructions[0].accounts[2]).toBe(treasury);

    // Nothing is left to forward.
    expect(await sweepTreasury(w.deps)).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
  });

  test("the threshold can be set", async () => {
    const w = await launchWorld();
    const treasury = await setTreasury(w);
    await fundBenchFees(w, 10_000n);
    expect(await sweepTreasury(w.deps, { minLamports: 10_001n })).toEqual({
      status: "below-threshold",
      lamports: 10_000n,
    });
    expect(await sweepTreasury(w.deps, { minLamports: 10_000n })).toEqual({
      status: "swept",
      lamports: 10_000n,
    });
    expect(lamportsAt(w, treasury)).toBe(SOL + 10_000n);
  });

  test("an empty treasury isn't sent less than its rent minimum: the program would refuse", async () => {
    const w = await launchWorld();
    const treasury = await setTreasury(w, 0n);
    await fundBenchFees(w, rentFor(0) - 1n);
    expect(await sweepTreasury(w.deps, { minLamports: 1n })).toEqual({
      status: "failed",
      kind: "treasury-below-rent",
    });
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.rpc.simulations).toHaveLength(0);

    // One lamport more, and it goes.
    await fundBenchFees(w, 1n);
    expect(await sweepTreasury(w.deps, { minLamports: 1n })).toEqual({
      status: "swept",
      lamports: rentFor(0),
    });
    expect(lamportsAt(w, treasury)).toBe(rentFor(0));
  });

  test("an RPC that doesn't answer, a chain that can't be read: a kind, nothing else", async () => {
    const w = await launchWorld();
    await setTreasury(w);
    await fundBenchFees(w, SOL);
    w.rpc.options.down = true;
    const down = await sweepTreasury(w.deps);
    expect(down).toEqual({ status: "failed", kind: "rpc-error" });
    w.rpc.options.down = false;
    w.chain.failReads = true;
    const unread = await sweepTreasury(w.deps);
    expect(unread).toEqual({ status: "failed", kind: "chain-error" });
    for (const outcome of [down, unread]) expectNothingNamed(outcome);
  });
});

describe("settleSales: restarts and fees", () => {
  test("fees with no treasury to send them to: said, and the job isn't ok", async () => {
    const w = await launchWorld();
    await fundBenchFees(w, SOL);
    const j = job(w);
    const report = await j.run(RUN);
    expect(report.ok).toBe(false);
    expect(report.sweepFailure).toBe("no-treasury");
    expect(report.feesCollectedLamports).toBe(SOL);
    expect(report.feesSweptLamports).toBe(0n);
    expect(j.lines).toContain(
      "[settle-sales] fees collected: 1 SOL (no treasury is set)"
    );
    expect(w.rpc.sends).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- Bench's half of the fees

/** The mint a `dlmm_collect_fees` names. */
const collectedMint = (sent: Sent) =>
  sent.instructions[0].kind === "dlmm-collect-fees"
    ? sent.instructions[0].accounts[4]
    : undefined;

/** Fees in SOL come into `sale`'s position on DLMM Pro: pending in its first slot, as DLMM Pro counts a slot's fees when it touches them. */
function addDlmmFees(w: AnyWorld, sale: RecordedSale, lamports: bigint) {
  const at = address(sale.token.position);
  const data = Uint8Array.from(w.chain.accounts.get(at)!.data);
  const view = new DataView(data.buffer);
  const pendingAt = POSITION_HEADER_SIZE + SLOT_AT.pendingY;
  view.setBigUint64(
    pendingAt,
    view.getBigUint64(pendingAt, true) + lamports,
    true
  );
  setData(w.chain.accounts, at, data);
}

/** What `sale`'s position on DLMM Pro is owed right now, by the chain's own count. */
const dlmmFeesIn = (w: AnyWorld, sale: RecordedSale) =>
  dlmmFeesOwed(w.chain.accounts, sale.token).lamports;

/**
 * Someone else's claim of `sale`'s fees on DLMM Pro, as each of the
 * program's DLMM Pro instructions makes it: the position is owed nothing,
 * Bench's half is in the program's fee account and the owner's in the
 * token's SOL vault.
 */
async function dlmmClaimedElsewhere(w: AnyWorld, sale: RecordedSale) {
  const fees = dlmmFeesIn(w, sale);
  const [benchFees] = await findBenchFeesPda();
  setData(
    w.chain.accounts,
    address(sale.token.position),
    dlmmPaidOut(w.chain.accounts, sale.token)
  );
  credit(w.chain.accounts, benchFees, fees / 2n);
  credit(w.chain.accounts, sale.a.saleVault, fees - fees / 2n);
}

/**
 * `count` live tokens of the recorded run on DLMM Pro, in mint order (the
 * order the job lists them in), with their depositors paid; a treasury; and
 * the program's fee account at its rent minimum, as `set_treasury` leaves
 * it. A launch leaves its own buy's fee in the position: here it was
 * claimed and swept already, so each position starts owed nothing.
 */
async function dlmmLiveWorld(count = 1) {
  const w = await launchWorld();
  const tokens: RecordedSale[] = [];
  for (let i = 0; i < count; i++) {
    const sale = await w.addRecordedSale(`launch-${i}`);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect((await payOutToken(sale, w.deps)).status).toBe("complete");
    setData(
      w.chain.accounts,
      address(sale.token.position),
      dlmmPaidOut(w.chain.accounts, sale.token)
    );
    tokens.push(sale);
  }
  tokens.sort((a, b) => (a.mint < b.mint ? -1 : 1));
  const treasury = await setTreasury(w);
  const benchFees = await fundBenchFees(w, 0n);
  // What a test itself sends starts here.
  const sentBefore = w.rpc.sends.length;
  const landedBefore = w.rpc.landed.length;
  const simulatedBefore = w.rpc.simulations.length;
  return {
    w,
    tokens,
    treasury,
    benchFees,
    sent: () => w.rpc.sends.slice(sentBefore),
    landed: () => w.rpc.landed.slice(landedBefore),
    simulated: () => w.rpc.simulations.slice(simulatedBefore),
  };
}

describe("collectFees on DLMM Pro: Bench's half of a token's fees", () => {
  test("the made-up chain's fees are written where dlmm/accounts.ts reads them", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, 123_456_789n);
    const position = decodeDlmmPositionArray(
      w.chain.accounts.get(address(sale.token.position))!.data
    );
    expect(position.slots).toHaveLength(1);
    expect(position.slots[0].feePendingY).toBe(123_456_789n);
    expect(position.slots[0].feePendingX).toBe(0n);
    // Paid out, every slot's checkpoints are the growth inside the range.
    const { insideY } = dlmmFeesOwed(w.chain.accounts, sale.token);
    const paid = decodeDlmmPositionArray(
      dlmmPaidOut(w.chain.accounts, sale.token)
    ).slots[0];
    expect(paid.feePendingY).toBe(0n);
    expect(paid.feeGrowthCheckpointY).toBe(insideY);
    // The pool's count of the fees it took in SOL.
    const at = address(sale.token.pool);
    const before = decodeDlmmPool(w.chain.accounts.get(at)!.data);
    writeAt(
      w,
      at,
      POOL_FEE_GROWTH_Y_AT,
      u128Bytes(before.feeGrowthGlobalY + 7n)
    );
    expect(
      decodeDlmmPool(w.chain.accounts.get(at)!.data).feeGrowthGlobalY
    ).toBe(before.feeGrowthGlobalY + 7n);
  });

  test("below the minimum the fees stay in the position: a collection costs a fee", async () => {
    expect(COLLECT_MIN_LAMPORTS).toBe(10_000_000n);
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    // No fees at all.
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
    // One lamport short of the minimum for Bench: the odd lamport is the owner's.
    addDlmmFees(w, sale, 2n * COLLECT_MIN_LAMPORTS - 1n);
    expect(await readCollectableFees(sale, w.deps)).toEqual({
      lamports: COLLECT_MIN_LAMPORTS - 1n,
      paused: false,
    });
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "below-threshold",
      lamports: COLLECT_MIN_LAMPORTS - 1n,
    });
    expect(f.simulated()).toHaveLength(0);
    expect(f.sent()).toHaveLength(0);
    expect(dlmmFeesIn(w, sale)).toBe(2n * COLLECT_MIN_LAMPORTS - 1n);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0));
  });

  test("from the minimum on: one transaction of bench_payer's; Bench's half goes to the program's fee account, the owner's waits in the token's SOL vault", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, 2n * COLLECT_MIN_LAMPORTS + 1n);
    const balance = w.balance();
    const vault = lamportsAt(w, sale.a.saleVault);
    expect(vault).toBe(rentFor(0));

    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "collected",
      lamports: COLLECT_MIN_LAMPORTS,
    });
    // Half, rounded down, for Bench. The rest waits for the owner, whose
    // wallet wasn't asked and got nothing.
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + COLLECT_MIN_LAMPORTS);
    expect(lamportsAt(w, sale.a.saleVault)).toBe(
      vault + COLLECT_MIN_LAMPORTS + 1n
    );
    expect(lamportsAt(w, sale.owner)).toBe(0n);
    expect(dlmmFeesIn(w, sale)).toBe(0n);

    expect(f.landed()).toHaveLength(1);
    const [sent] = f.landed();
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(sent.signers).toEqual([w.payer.address]);
    // DLMM Pro's own budget, and the collection's fee.
    expect(sent.config).toEqual({
      computeUnitLimit: DLMM_COLLECT_FEES_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_FEES_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: COLLECT_PRIORITY_FEE.startLamports,
    });
    expect(sent.instructions.map((instruction) => instruction.kind)).toEqual([
      "dlmm-collect-fees",
    ]);
    expect(collectedMint(sent)).toBe(sale.mint);
    // It cost the fee and its priority fee, nothing else: the rent it lent
    // came back.
    expect(balance - w.balance()).toBe(
      LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.startLamports
    );

    // Again: nothing is left for Bench.
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
    expect(f.landed()).toHaveLength(1);
  });

  test("fees that came in since the position was last touched are collected with the rest", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    // The pool's count is ahead of the position's checkpoint by what brings
    // its liquidity 0.5 SOL; 0.1 SOL and a lamport were pending already.
    const [slot] = decodeDlmmPositionArray(
      w.chain.accounts.get(address(sale.token.position))!.data
    ).slots;
    const liquidity = slot.unlockedLiquidity + slot.permanentLockedLiquidity;
    const growth = ((500_000_000n << 64n) + liquidity - 1n) / liquidity;
    const at = address(sale.token.pool);
    const pool = decodeDlmmPool(w.chain.accounts.get(at)!.data);
    writeAt(
      w,
      at,
      POOL_FEE_GROWTH_Y_AT,
      u128Bytes(pool.feeGrowthGlobalY + growth)
    );
    addDlmmFees(w, sale, 100_000_001n);
    expect(dlmmFeesIn(w, sale)).toBe(600_000_001n);

    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "collected",
      lamports: 300_000_000n,
    });
    // What the program paid is what was read.
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + 300_000_000n);
    expect(lamportsAt(w, sale.a.saleVault)).toBe(rentFor(0) + 300_000_001n);
    expect(dlmmFeesIn(w, sale)).toBe(0n);
  });

  test("the minimum can be set; nothing at all is never collected", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, 20_001n);
    expect(
      await collectFees(sale.mint, w.deps, { minLamports: 10_001n })
    ).toEqual({ status: "below-threshold", lamports: 10_000n });
    expect(
      await collectFees(sale.mint, w.deps, { minLamports: 10_000n })
    ).toEqual({ status: "collected", lamports: 10_000n });
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + 10_000n);

    // With nothing for Bench there is nothing to send, whatever the minimum:
    // the program would refuse it. A single lamport of fees is the owner's.
    const simulations = f.simulated().length;
    for (const fees of [0n, 1n]) {
      addDlmmFees(w, sale, fees);
      expect(await collectFees(sale.mint, w.deps, { minLamports: 0n })).toEqual(
        { status: "below-threshold", lamports: 0n }
      );
    }
    expect(f.simulated()).toHaveLength(simulations);
    expect(f.landed()).toHaveLength(1);
  });

  test("without the program's fee account a half below its rent minimum can't be collected, and isn't tried", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    // No treasury was ever set: nothing lives at the fee account's address.
    w.chain.accounts.delete(f.benchFees);
    addDlmmFees(w, sale, 2n * rentFor(0) - 1n);
    expect(await collectFees(sale.mint, w.deps, { minLamports: 1n })).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
    expect(f.simulated()).toHaveLength(0);
    expect(dlmmFeesIn(w, sale)).toBe(2n * rentFor(0) - 1n);

    // A half worth an account creates it.
    addDlmmFees(w, sale, 1n);
    expect(await collectFees(sale.mint, w.deps, { minLamports: 1n })).toEqual({
      status: "collected",
      lamports: rentFor(0),
    });
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0));
  });

  test("someone else collected in between: the program finds nothing, and nothing is sent", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, SOL);
    const balance = w.balance();
    // Read as due; by the time it is simulated, another sender's collection
    // has landed.
    w.rpc.options.beforeSimulation = () => dlmmClaimedElsewhere(w, sale);
    expect(await collectFees(sale.mint, w.deps)).toEqual({ status: "nothing" });
    expect(f.simulated()).toHaveLength(1);
    expect(f.sent()).toHaveLength(0);
    // The refusal cost nothing.
    expect(w.balance()).toBe(balance);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + SOL / 2n);
  });

  test("a collection that lands late still counts, and the priority fee rises until it does", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, SOL);
    w.rpc.options.blockhashLifetime = 3;
    w.rpc.forgetSends();
    // The first blockhash's sends are all lost; under the second it lands.
    w.rpc.options.landOnSend = 5;
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "collected",
      lamports: SOL / 2n,
    });
    expect(f.landed()).toHaveLength(1);
    const [sent] = f.landed();
    expect(sent.config.priorityFeeLamports).toBeGreaterThan(
      COLLECT_PRIORITY_FEE.startLamports
    );
    expect(sent.config.priorityFeeLamports).toBeLessThanOrEqual(
      COLLECT_PRIORITY_FEE.maxLamports
    );
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + SOL / 2n);
  });

  test("a collection whose confirmation never shows isn't sent again: the position's fees are gone", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, SOL);
    // It lands at once, but the RPC never reports it.
    w.rpc.options = { hideStatus: true, blockhashLifetime: 3 };
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "collected",
      lamports: SOL / 2n,
    });
    // When its blockhash had expired the chain was asked: Bench's half was
    // under the minimum again, so nothing was signed a second time.
    expect(f.landed()).toHaveLength(1);
    expect(new Set(f.sent().map((sent) => sent.blockhash)).size).toBe(1);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + SOL / 2n);
  });

  test("what goes wrong is a kind, and names nothing", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, SOL);

    // The program refuses, and not because there is nothing to collect.
    w.rpc.options.simulationError = () => ({
      InstructionError: [0, { Custom: 3012 }],
    });
    const refused = await collectFees(sale.mint, w.deps);
    expect(refused).toEqual({ status: "failed", kind: "simulation-failed" });
    w.rpc.options.simulationError = undefined;

    // The RPC doesn't answer.
    w.rpc.options.down = true;
    const down = await collectFees(sale.mint, w.deps);
    expect(down).toEqual({ status: "failed", kind: "rpc-error" });
    w.rpc.options.down = false;

    // The chain can't be read.
    w.chain.failReads = true;
    const unread = await collectFees(sale.mint, w.deps);
    expect(unread).toEqual({ status: "failed", kind: "chain-error" });
    w.chain.failReads = false;

    // A token that isn't live has no launch record.
    const closed = await w.addSale([SOL]);
    const notLive = await collectFees(closed.mint, w.deps);
    expect(notLive).toEqual({ status: "failed", kind: "not-live" });
    expect(await readCollectableFees(closed, w.deps)).toEqual({
      lamports: 0n,
      paused: false,
    });

    // A record whose token can't be found.
    const tokenVault = w.chain.accounts.get(sale.a.tokenVault)!;
    w.chain.accounts.delete(sale.a.tokenVault);
    const lost = await collectFees(sale.mint, w.deps);
    expect(lost).toEqual({ status: "failed", kind: "no-token" });
    w.chain.set(tokenVault);

    // Nothing of all that was sent, and the fees are where they were.
    expect(f.sent()).toHaveLength(0);
    expect(dlmmFeesIn(w, sale)).toBe(SOL);

    // Simulated as due, but another sender's collection lands first: this
    // one then fails on the chain, at its fee's cost.
    const balance = w.balance();
    w.rpc.options.beforeLanding = () => dlmmClaimedElsewhere(w, sale);
    const beaten = await collectFees(sale.mint, w.deps);
    expect(beaten).toEqual({ status: "failed", kind: "landed-with-error" });
    expect(balance - w.balance()).toBe(
      LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.startLamports
    );
    // Bench's half arrived all the same, once.
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + SOL / 2n);

    for (const outcome of [refused, down, unread, notLive, lost, beaten])
      expectNothingNamed(outcome);
  });
});

describe("settleSales: collections on DLMM Pro", () => {
  /** Bench's half of what the tests below put into a position that is worth collecting from: above the sweep's 1 SOL (SWEEP_MIN_LAMPORTS) on its own. */
  const HALF = 1_300_000_000n;
  const COLLECT_COST =
    LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.maxLamports;
  /** What a collection that lands at once really costs. */
  const COLLECT_SPENT =
    LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.startLamports;
  /**
   * A token's fees that can't be read: its position is gone from the
   * chain's answer. DLMM Pro never closes a position Bench's program holds,
   * so that is the chain's matter (fee-chain.ts), not a pool that doesn't
   * read as the token's. Returns the account, to put back.
   */
  const unreadable = (w: AnyWorld, sale: RecordedSale) => {
    const at = address(sale.token.position);
    const position = w.chain.accounts.get(at)!;
    w.chain.accounts.delete(at);
    return position;
  };

  test("a run collects where Bench's half has reached the minimum, then forwards it; the owners' halves wait in their tokens' SOL vaults", async () => {
    const f = await dlmmLiveWorld(4);
    const { w } = f;
    const [rich, ready, small, none] = f.tokens;
    addDlmmFees(w, rich, 2n * HALF + 1n);
    // Exactly the minimum for Bench, and one lamport short of it.
    addDlmmFees(w, ready, 2n * COLLECT_MIN_LAMPORTS);
    addDlmmFees(w, small, 2n * COLLECT_MIN_LAMPORTS - 1n);
    const start = w.balance();
    const j = job(w);
    const report = await j.run(RUN);

    // After the restarts, before the fees are forwarded.
    expect(j.calls.map((call) => call.split(" (")[0])).toEqual([
      "list closed sales",
      "list unpaid launches",
      "list empty tickets",
      "list waiting refunds",
      "list waiting tokens",
      "list fill books",
      "list live tokens",
    ]);
    const landed = f.landed();
    expect(kindsOf(landed)).toEqual([
      "dlmm-collect-fees",
      "dlmm-collect-fees",
      "sweep-treasury",
    ]);
    expect(landed.slice(0, 2).map(collectedMint)).toEqual([
      rich.mint,
      ready.mint,
    ]);

    // Bench's halves went through the program's account to the treasury in
    // the same run.
    const collected = HALF + COLLECT_MIN_LAMPORTS;
    expect(lamportsAt(w, f.treasury)).toBe(SOL + collected);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0));
    // Each owner's half, with the odd lamport, waits in their token's SOL vault.
    expect(lamportsAt(w, rich.a.saleVault)).toBe(rentFor(0) + HALF + 1n);
    expect(lamportsAt(w, ready.a.saleVault)).toBe(
      rentFor(0) + COLLECT_MIN_LAMPORTS
    );
    expect(dlmmFeesIn(w, rich)).toBe(0n);
    expect(dlmmFeesIn(w, ready)).toBe(0n);
    // Below the minimum nothing moved.
    expect(dlmmFeesIn(w, small)).toBe(2n * COLLECT_MIN_LAMPORTS - 1n);
    for (const sale of [small, none])
      expect(lamportsAt(w, sale.a.saleVault)).toBe(rentFor(0));

    const spent = start - w.balance();
    expect(spent).toBe(2n * COLLECT_SPENT + LAMPORTS_PER_SIGNATURE);
    expect(report).toMatchObject({
      mode: "run",
      ok: true,
      collectableTokens: 2,
      collectableLamports: collected,
      collections: 2,
      collectionLamports: collected,
      feesCollectedLamports: collected,
      feesSweptLamports: collected,
      spentLamports: spent,
    });
    expect(report.collectionFailures).toEqual({});
    expect(report.stopped).toBeUndefined();
    expect(j.lines.slice(-6)).toEqual([
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 2 (1.31 SOL)",
      "[settle-sales] collections: done 2 (1.31 SOL), failed 0",
      "[settle-sales] fees collected: 1.31 SOL (due to be forwarded)",
      "[settle-sales] fees forwarded: 1.31 SOL",
      `[settle-sales] spent ${formatSol(spent)} SOL`,
      // The collections' and the sweep's fees, counted as they were signed.
      `[settle-sales] counted against --max-sol: ${formatSol(spent)} of 1 SOL`,
    ]);
    expectCountsOnly(j.lines);

    // The next run finds nothing to collect, and sends nothing.
    const sends = w.rpc.sends.length;
    const again = job(w);
    expect(await again.run(RUN)).toMatchObject({
      ok: true,
      collectableTokens: 0,
      collectableLamports: 0n,
      collections: 0,
      collectionLamports: 0n,
      feesSweptLamports: 0n,
    });
    expect(w.rpc.sends).toHaveLength(sends);
    expect(again.lines).toContain(
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)"
    );
    expect(again.lines.some((line) => line.includes("collections:"))).toBe(
      false
    );
  });

  test("a dry run lists them with their sum, adds their cost and the sweep's, and sends nothing", async () => {
    const f = await dlmmLiveWorld(3);
    const { w } = f;
    const [rich, ready, small] = f.tokens;
    addDlmmFees(w, rich, 2n * HALF + 1n);
    addDlmmFees(w, ready, 2n * COLLECT_MIN_LAMPORTS);
    addDlmmFees(w, small, 2n * COLLECT_MIN_LAMPORTS - 1n);
    const balance = w.balance();
    const j = job(w);
    const report = await j.run({ mode: "dry-run" });

    const collected = HALF + COLLECT_MIN_LAMPORTS;
    // Two collections, and the sweep that what they bring would make due.
    const cost = 2n * COLLECT_COST + LAMPORTS_PER_SIGNATURE;
    expect(report).toMatchObject({
      mode: "dry-run",
      ok: true,
      collectableTokens: 2,
      collectableLamports: collected,
      collections: 0,
      collectionLamports: 0n,
      feesCollectedLamports: 0n,
      feesSweptLamports: 0n,
      estimatedLamports: cost,
    });
    expect(report.collectionFailures).toEqual({});
    expect(j.lines.slice(-3)).toEqual([
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 2 (1.31 SOL)",
      "[settle-sales] fees collected: 0 SOL (due to be forwarded with what a run collects)",
      `[settle-sales] cost: at most about ${formatSol(cost)} SOL; bench_payer holds ${formatSol(balance)} SOL`,
    ]);
    expectCountsOnly(j.lines);
    expect(f.sent()).toHaveLength(0);
    expect(f.simulated()).toHaveLength(0);
    expect(w.balance()).toBe(balance);
    expect(dlmmFeesIn(w, rich)).toBe(2n * HALF + 1n);
    expect(lamportsAt(w, f.treasury)).toBe(SOL);

    // What a run would collect can stay under the sweep's own minimum: then
    // no sweep is in the cost.
    const g = await dlmmLiveWorld();
    addDlmmFees(g.w, g.tokens[0], 2n * COLLECT_MIN_LAMPORTS);
    const k = job(g.w);
    expect(await k.run({ mode: "dry-run" })).toMatchObject({
      ok: true,
      collectableTokens: 1,
      collectableLamports: COLLECT_MIN_LAMPORTS,
      estimatedLamports: COLLECT_COST,
    });
    expect(k.lines).toContain(
      "[settle-sales] fees collected: 0 SOL (forwarded from 1 SOL)"
    );
  });

  test("without a treasury what is collected waits in the program's account, and a dry run says so beforehand", async () => {
    // Launches opened before a treasury was required: none is set, and
    // nothing lives at the fee account's address yet.
    const { w, sale } = await launchedSale("launch-0");
    expect((await payOutToken(sale, w.deps)).status).toBe("complete");
    // The launch's own fee was claimed already.
    setData(
      w.chain.accounts,
      address(sale.token.position),
      dlmmPaidOut(w.chain.accounts, sale.token)
    );
    addDlmmFees(w, sale, 2n * HALF);
    const [benchFees] = await findBenchFeesPda();

    const dry = job(w);
    expect(await dry.run({ mode: "dry-run" })).toMatchObject({
      ok: false,
      collectableTokens: 1,
      collectableLamports: HALF,
      feesCollectedLamports: 0n,
      sweepFailure: "no-treasury",
      estimatedLamports: COLLECT_COST,
    });
    expect(dry.lines).toContain(
      "[settle-sales] fees collected: 0 SOL (no treasury is set)"
    );

    // The collection creates the account, whose rent minimum stays in it.
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      collections: 1,
      collectionLamports: HALF,
      feesCollectedLamports: HALF - rentFor(0),
      feesSweptLamports: 0n,
      sweepFailure: "no-treasury",
    });
    expect(report.stopped).toBeUndefined();
    expect(lamportsAt(w, benchFees)).toBe(HALF);
    expect(j.lines).toContain(
      `[settle-sales] fees collected: ${formatSol(HALF - rentFor(0))} SOL (no treasury is set)`
    );
    expectCountsOnly(j.lines);
  });

  test("--max-sol: no collection is sent that could take bench_payer past it", async () => {
    const f = await dlmmLiveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    const j = job(w);
    const report = await j.run({ mode: "run", maxLamports: COLLECT_COST - 1n });
    expect(report).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      collectableTokens: 2,
      collections: 0,
      collectionLamports: 0n,
    });
    expect(f.sent()).toHaveLength(0);
    expect(dlmmFeesIn(w, f.tokens[0])).toBe(2n * HALF);

    // Room for one: once it has cost what it did, a second could go past.
    const k = job(w);
    const second = await k.run({
      mode: "run",
      maxLamports: COLLECT_COST + COLLECT_SPENT - 1n,
    });
    expect(second).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      collectableTokens: 2,
      collections: 1,
      collectionLamports: HALF,
      feesSweptLamports: 0n,
      spentLamports: COLLECT_SPENT,
    });
    expect(kindsOf(f.landed())).toEqual(["dlmm-collect-fees"]);
    expect(k.lines).toContain(
      "[settle-sales] collections: done 1 (1.3 SOL), failed 0"
    );
    // What it brought waits in the program's account for the next run's sweep.
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + HALF);
    expect(dlmmFeesIn(w, f.tokens[1])).toBe(2n * HALF);
  });

  test("one token's failed collection doesn't hold up the next, nor the sweep", async () => {
    const f = await dlmmLiveWorld(2);
    const { w } = f;
    const [first, second] = f.tokens;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    // The first collection listed is refused for a reason of its own.
    w.rpc.options.simulationError = (sent) =>
      collectedMint(sent) === first.mint
        ? { InstructionError: [0, { Custom: 3012 }] }
        : undefined;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      collectableTokens: 2,
      collectableLamports: 2n * HALF,
      collections: 1,
      collectionLamports: HALF,
      collectionFailures: { "simulation-failed": 1 },
      feesCollectedLamports: HALF,
      feesSweptLamports: HALF,
    });
    expect(report.stopped).toBeUndefined();
    expect(kindsOf(f.landed())).toEqual([
      "dlmm-collect-fees",
      "sweep-treasury",
    ]);
    expect(j.lines).toContain(
      "[settle-sales] collections: done 1 (1.3 SOL), failed 1"
    );
    expect(j.lines).toContain(
      "[settle-sales] collection failed: simulation-failed 1"
    );
    // The refused one's fees are still in its position, for the next run.
    expect(dlmmFeesIn(w, first)).toBe(2n * HALF);
    expect(dlmmFeesIn(w, second)).toBe(0n);
    expectCountsOnly(j.lines);
  });

  test("a collection that doesn't land in time stops the job; the next run goes on", async () => {
    const f = await dlmmLiveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    w.rpc.options = { landOnSend: 0, blockhashLifetime: 5 };
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      stopped: "a transaction didn't land in time",
      collectableTokens: 2,
      collections: 0,
      collectionFailures: { timeout: 1 },
      feesSweptLamports: 0n,
    });
    // Only the first collection was tried, and nothing was forwarded.
    expect(new Set(f.sent().map(identityOf)).size).toBe(1);
    expect(report.feesCollectedLamports).toBeUndefined();
    expect(j.lines.slice(-5)).toEqual([
      "[settle-sales] collections: done 0 (0 SOL), failed 1",
      "[settle-sales] collection failed: timeout 1",
      "[settle-sales] spent 0 SOL",
      // Each signing counted, landed or not.
      `[settle-sales] counted against --max-sol: ${formatSol(report.countedLamports!)} of 1 SOL`,
      "[settle-sales] stopped: a transaction didn't land in time",
    ]);
    expect(report.countedLamports! > 0n).toBe(true);
    expectCountsOnly(j.lines);

    w.rpc.options = {};
    w.rpc.forgetSends();
    expect(await job(w).run(RUN)).toMatchObject({
      ok: true,
      collections: 2,
      collectionLamports: 2n * HALF,
      feesSweptLamports: 2n * HALF,
    });
  });

  test("a token someone else collected from since it was listed is left alone, and nothing fails", async () => {
    const f = await dlmmLiveWorld(3);
    const { w } = f;
    const [first, second, third] = f.tokens;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    // While the first collection is on its way, someone else's lands for the
    // second token: by its turn nothing is due there.
    w.rpc.options.beforeLanding = async (sent) => {
      if (collectedMint(sent) === first.mint)
        await dlmmClaimedElsewhere(w, second);
    };
    // The third is still due when its turn comes. By its simulation it isn't,
    // and the program says so.
    w.rpc.options.beforeSimulation = async (sent) => {
      if (collectedMint(sent) === third.mint)
        await dlmmClaimedElsewhere(w, third);
    };
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      collectableTokens: 3,
      collectableLamports: 3n * HALF,
      collections: 1,
      collectionLamports: HALF,
      feesCollectedLamports: 3n * HALF,
      feesSweptLamports: 3n * HALF,
    });
    expect(report.collectionFailures).toEqual({});
    expect(report.stopped).toBeUndefined();
    // The second's was never simulated, the third's never sent.
    expect(f.simulated().map(collectedMint)).toEqual([
      first.mint,
      third.mint,
      undefined,
    ]);
    expect(kindsOf(f.landed())).toEqual([
      "dlmm-collect-fees",
      "sweep-treasury",
    ]);
    expect(j.lines).toContain(
      "[settle-sales] collections: done 1 (1.3 SOL), failed 0"
    );
    // Whoever collected them, Bench's halves are in the treasury.
    expect(lamportsAt(w, f.treasury)).toBe(SOL + 3n * HALF);
    expectCountsOnly(j.lines);
  });

  test("a token listed as live whose launch record the node doesn't show is passed over", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    addDlmmFees(w, f.tokens[0], 2n * HALF);
    const j = job(w);
    const listLiveTokens = j.deps.listLiveTokens;
    j.deps.listLiveTokens = async () => [
      { owner: STRANGER, mint: STRANGER },
      ...(await listLiveTokens()),
    ];
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      collectableTokens: 1,
      collections: 1,
      collectionLamports: HALF,
    });
    expect(report.collectionFailures).toEqual({});
  });

  test("one token's fees that can't be read don't hold up the others' collections, nor the forwarding", async () => {
    const f = await dlmmLiveWorld(3);
    const { w } = f;
    const [first, second, third] = f.tokens;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    unreadable(w, second);

    // A dry run counts it too, and lists the other two.
    const dry = job(w);
    expect(await dry.run({ mode: "dry-run" })).toMatchObject({
      ok: false,
      feeReadFailures: 1,
      collectableTokens: 2,
      collectableLamports: 2n * HALF,
      collections: 0,
    });
    expect(f.sent()).toHaveLength(0);

    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      feeReadFailures: 1,
      collectableTokens: 2,
      collectableLamports: 2n * HALF,
      collections: 2,
      collectionLamports: 2n * HALF,
      feesSweptLamports: 2n * HALF,
    });
    expect(report.stopped).toBeUndefined();
    expect(report.collectionFailures).toEqual({});
    const landed = f.landed();
    expect(kindsOf(landed)).toEqual([
      "dlmm-collect-fees",
      "dlmm-collect-fees",
      "sweep-treasury",
    ]);
    expect(landed.slice(0, 2).map(collectedMint)).toEqual([
      first.mint,
      third.mint,
    ]);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0));
    expect(j.lines).toContain(
      "[settle-sales] tokens whose fees couldn't be read: 1"
    );
    expectCountsOnly(j.lines);
  });

  test("when reading the fees keeps failing, that run collects nothing, and still forwards what had collected", async () => {
    const f = await dlmmLiveWorld(FEE_READ_FAILURE_LIMIT + 1);
    const { w } = f;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    // As many in a row as the job takes for the cluster's problem; the one
    // after them could be read.
    for (const sale of f.tokens.slice(0, FEE_READ_FAILURE_LIMIT))
      unreadable(w, sale);
    await fundBenchFees(w, SWEEP_MIN_LAMPORTS);
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      feeReadFailures: FEE_READ_FAILURE_LIMIT,
      collectableTokens: 0,
      collectableLamports: 0n,
      collections: 0,
      feesSweptLamports: SWEEP_MIN_LAMPORTS,
    });
    expect(report.stopped).toBeUndefined();
    expect(kindsOf(f.landed())).toEqual(["sweep-treasury"]);
    expect(dlmmFeesIn(w, f.tokens[FEE_READ_FAILURE_LIMIT])).toBe(2n * HALF);
    expect(j.lines).toContain(
      `[settle-sales] tokens whose fees couldn't be read: ${FEE_READ_FAILURE_LIMIT}; reading them keeps failing, so nothing is collected`
    );
    expectCountsOnly(j.lines);
  });

  test("failures that aren't in a row don't add up to the cluster's: every readable token is collected from", async () => {
    const f = await dlmmLiveWorld(FEE_READ_FAILURE_LIMIT + 2);
    const { w } = f;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    // Every token but the second can't be read: the row is broken once.
    const readable = f.tokens[1];
    const gone = new Map(
      f.tokens
        .filter((sale) => sale !== readable)
        .map((sale) => [sale, unreadable(w, sale)] as const)
    );
    const j = job(w);
    const report = await j.run(RUN);
    // One, the readable one, then as many as the limit: the last isn't asked.
    expect(report).toMatchObject({
      ok: false,
      feeReadFailures: 1 + FEE_READ_FAILURE_LIMIT,
      collectableTokens: 0,
      collections: 0,
    });
    expect(f.sent()).toHaveLength(0);

    // With the last two readable again the row never reaches the limit.
    for (const sale of f.tokens.slice(-2)) w.chain.set(gone.get(sale)!);
    const again = await job(w).run(RUN);
    expect(again).toMatchObject({
      ok: false,
      feeReadFailures: FEE_READ_FAILURE_LIMIT - 1,
      collectableTokens: 3,
      collections: 3,
      collectionLamports: 3n * HALF,
    });
    expect(again.stopped).toBeUndefined();
  });

  /** Claiming fees off: a collection needs it, as a claim does. */
  const CLAIM_FEE_OFF = groupsOff(DLMM_ACTION_GROUP.claimFee);

  test("while Meteora's switch has collections off, nothing is sent and nothing counts as a problem; once it is on again the fees are collected", async () => {
    const f = await dlmmLiveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    for (const off of [CLAIM_FEE_OFF, 1n << 10n, (1n << 11n) - 1n]) {
      setMeteorasSwitch(w, off);
      expect(await readCollectableFees(f.tokens[0], w.deps)).toEqual({
        lamports: HALF,
        paused: true,
      });
      expect(await collectFees(f.tokens[0].mint, w.deps)).toEqual({
        status: "paused",
        lamports: HALF,
      });
      const j = job(w);
      const report = await j.run(RUN);
      expect(report).toMatchObject({
        ok: true,
        feeReadFailures: 0,
        unrecognizedPools: 0,
        collectionsPaused: 2,
        collectableTokens: 0,
        collections: 0,
        collectionFailures: {},
      });
      expect(j.lines).toContain(
        "[settle-sales] tokens with fees for Bench that Meteora's switch keeps from being collected: 2; they wait"
      );
      expectCountsOnly(j.lines);
    }
    expect(f.simulated()).toHaveLength(0);
    expect(f.sent()).toHaveLength(0);
    for (const sale of f.tokens) expect(dlmmFeesIn(w, sale)).toBe(2n * HALF);

    // Other groups off: a collection needs none of them.
    setMeteorasSwitch(w, ((1n << 11n) - 1n) & ~CLAIM_FEE_OFF & ~(1n << 10n));
    expect(await readCollectableFees(f.tokens[0], w.deps)).toEqual({
      lamports: HALF,
      paused: false,
    });
    // On again: both are collected.
    setMeteorasSwitch(w, 0n);
    const report = await job(w).run(RUN);
    expect(report).toMatchObject({
      ok: true,
      collectionsPaused: 0,
      collectableTokens: 2,
      collections: 2,
      collectionLamports: 2n * HALF,
    });
  });

  test("Meteora's switch going off between the read and the send: DLMM Pro's refusal in simulation is a paused collection, no failure", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addDlmmFees(w, sale, 2n * HALF);
    // The simulation fails as DLMM Pro 0.2.0 fails a call that needs a
    // group the switch has off; Bench's own 6053 reads otherwise.
    const failWith = (name: string) => {
      w.rpc.simulate = async () => ({
        err: { InstructionError: [1, { Custom: 6053 }] },
        logs: [
          `Program log: AnchorError occurred. Error Code: ${name}. Error Number: 6053. Error Message: refused.`,
        ],
        unitsConsumed: 1_000n,
      });
    };
    failWith("ActionDisabled");
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "paused",
      lamports: HALF,
    });
    failWith("LaunchSettingsNotSet");
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(f.sent()).toHaveLength(0);
  });

  test("tokens whose pool doesn't read as their own though the chain answered, as many in a row as stop a run: counted on their own, and every other token is still collected", async () => {
    const f = await dlmmLiveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addDlmmFees(w, sale, 2n * HALF);
    // A recorded pool on the chain, as DLMM Pro left it after a buy.
    const life = RECORDED.tokens.find((token) => token.name === "life")!;
    const claim = RECORDED.claims.find((found) => found.token === "life")!;
    const accounts = await recordedAccounts(life);
    for (const [at, base64] of [
      [accounts.pool, claim.pool],
      [accounts.tickArrayLower, claim.floorTickArray],
      [accounts.tickArrayUpper, claim.topTickArray],
      [accounts.position, claim.position],
    ] as const) {
      const data = bytes(base64);
      w.chain.set({
        address: at,
        owner: DLMM_PRO_PROGRAM_ADDRESS,
        lamports: rentFor(data.length),
        executable: false,
        data,
      });
    }
    // Live tokens whose records name that pool, another token's: the chain
    // answers, and the pool isn't theirs.
    const odd: TokenRef[] = [];
    for (let i = 0; i < FEE_READ_FAILURE_LIMIT; i++) {
      const owner = (await generateKeyPairSigner()).address;
      const mint = (await generateKeyPairSigner()).address;
      await liveDlmmToken(w.chain, owner, mint, {}, life);
      odd.push({ owner, mint });
    }
    const j = job(w);
    // Those first, in a row, then the others.
    const listed = j.deps.listLiveTokens;
    j.deps.listLiveTokens = async () => [
      ...odd,
      ...(await listed()).filter(
        (token) => !odd.some((one) => one.mint === token.mint)
      ),
    ];
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      feeReadFailures: 0,
      unrecognizedPools: FEE_READ_FAILURE_LIMIT,
      collectableTokens: 2,
      collections: 2,
      collectionLamports: 2n * HALF,
      feesSweptLamports: 2n * HALF,
    });
    expect(report.stopped).toBeUndefined();
    expect(report.collectionFailures).toEqual({});
    expect(j.lines).toContain(
      `[settle-sales] tokens whose pool doesn't read as Bench's: ${FEE_READ_FAILURE_LIMIT}; nothing is collected from them`
    );
    expect(j.lines.some((line) => line.includes("couldn't be read"))).toBe(
      false
    );
    expectCountsOnly(j.lines);

    // Among failed reads the chain answered for them, so the row starts
    // again after them: two failures, the odd ones, a third failure are no
    // row of three.
    const unread = f.tokens[0];
    unreadable(w, unread);
    const second = f.tokens[1];
    addDlmmFees(w, second, 2n * HALF);
    const mixed = job(w);
    const failed = { owner: unread.owner, mint: unread.mint };
    mixed.deps.listLiveTokens = async () => [
      failed,
      failed,
      ...odd,
      failed,
      { owner: second.owner, mint: second.mint },
    ];
    expect(FEE_READ_FAILURE_LIMIT).toBe(3);
    expect(await mixed.run(RUN)).toMatchObject({
      ok: false,
      feeReadFailures: 3,
      unrecognizedPools: FEE_READ_FAILURE_LIMIT,
      collections: 1,
      collectionLamports: HALF,
    });
    expect(
      mixed.lines.some((line) => line.includes("reading them keeps failing"))
    ).toBe(false);
  });

  test("a listing of the live tokens that fails leaves the forwarding running, and its error's text is never printed", async () => {
    const f = await dlmmLiveWorld();
    const { w } = f;
    addDlmmFees(w, f.tokens[0], 2n * HALF);
    await fundBenchFees(w, SWEEP_MIN_LAMPORTS);
    const j = job(w, {
      listLiveTokens: async () => {
        throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
      },
    });
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      feeReadFailures: 0,
      collectableTokens: 0,
      collections: 0,
      feesSweptLamports: SWEEP_MIN_LAMPORTS,
    });
    expect(report.stopped).toBeUndefined();
    expect(kindsOf(f.landed())).toEqual(["sweep-treasury"]);
    expect(dlmmFeesIn(w, f.tokens[0])).toBe(2n * HALF);
    expect(j.lines).toContain(
      "[settle-sales] live tokens: listing them failed, so nothing is collected"
    );
    expectCountsOnly(j.lines);
  });
});

describe("log hygiene on DLMM Pro", () => {
  test("nothing is logged, whatever happens: the job prints only through its own print", async () => {
    const logged: string[] = [];
    const methods = ["log", "info", "warn", "error", "debug", "trace"] as const;
    const originals = methods.map((method) => console[method]);
    for (const method of methods) {
      console[method] = (...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      };
    }
    try {
      const b = await busyWorld();
      await job(b.w).run({ mode: "dry-run" });
      await job(b.w).run(RUN);
      const w = await launchWorld();
      const sale = await w.addRecordedSale("launch-3", {
        deposits: RECORDED_DEPOSITS,
      });
      w.rpc.options.simulationError = () => "refused";
      await launchAndPayOut(sale, w.deps);
      w.rpc.options = { down: true };
      await launchToken(sale, w.deps);
      await simulateLaunch(sale, w.deps);
      w.chain.failReads = true;
      await launchToken(sale, w.deps);
      await payOutToken(sale, w.deps);
      await job(w).run(RUN);
      // Collections: listed, sent, refused, and with the RPC and the chain down.
      const f = await dlmmLiveWorld(2);
      for (const token of f.tokens) addDlmmFees(f.w, token, SOL);
      await job(f.w).run({ mode: "dry-run" });
      f.w.rpc.options.simulationError = (sent) =>
        collectedMint(sent) === f.tokens[0].mint ? "refused" : null;
      await job(f.w).run(RUN);
      f.w.rpc.options = { down: true };
      await collectFees(f.tokens[0].mint, f.w.deps);
      await job(f.w).run(RUN);
      f.w.chain.failReads = true;
      await collectFees(f.tokens[0].mint, f.w.deps);
    } finally {
      methods.forEach((method, i) => {
        console[method] = originals[i];
      });
    }
    expect(logged).toEqual([]);
  });
});

describe("the command line", () => {
  test("--dry-run, or --run with --max-sol", () => {
    expect(parseSettleSalesArguments(["--dry-run"])).toEqual({
      help: false,
      options: { mode: "dry-run" },
    });
    expect(parseSettleSalesArguments(["--run", "--max-sol", "0.25"])).toEqual({
      help: false,
      options: { mode: "run", maxLamports: 250_000_000n },
    });
    expect(parseSettleSalesArguments(["--max-sol=1", "--run"])).toEqual({
      help: false,
      options: { mode: "run", maxLamports: SOL },
    });
    expect(parseSettleSalesArguments(["--help"])).toEqual({ help: true });
    expect(parseSettleSalesArguments(["--run", "-h"])).toEqual({ help: true });
    expect(SETTLE_SALES_USAGE).toContain("npm run settle-sales -- --dry-run");
    // The fees: the collection and the sweep, each with the amount it starts from.
    expect(SETTLE_SALES_USAGE).toContain("(dlmm_collect_fees)");
    expect(SETTLE_SALES_USAGE).toContain(
      `${formatSol(COLLECT_MIN_LAMPORTS)} SOL`
    );
    expect(SETTLE_SALES_USAGE).toContain(
      `${formatSol(SWEEP_MIN_LAMPORTS)} SOL`
    );
  });

  test("refuses anything else", () => {
    for (const args of [
      [],
      ["--run"],
      ["--dry-run", "--run"],
      ["--dry-run", "--max-sol", "1"],
      ["--run", "--max-sol"],
      ["--run", "--max-sol", "--dry-run"],
      ["--run", "--max-sol", "0"],
      ["--run", "--max-sol", "-1"],
      ["--run", "--max-sol", "1.0000000001"],
      ["--run", "--max-sol", "1e3"],
      ["--run", "--max-sol", "1", "--concurrency", "2"],
      ["--run", "--max-sol", "1", "--yes"],
    ]) {
      expect(() => parseSettleSalesArguments(args)).toThrow();
    }
    expect(() => parseSettleSalesArguments(["--run"])).toThrow(
      "--run needs --max-sol"
    );
    expect(() => parseSettleSalesArguments(["--yes"])).toThrow(
      "Unknown argument: --yes"
    );
  });

  test("--go-ahead names the tickets whose orders a person lets a fill go on without (the verification round's N-13 (e)): with --run only, addresses only", async () => {
    const a = (await generateKeyPairSigner()).address;
    const b = (await generateKeyPairSigner()).address;
    expect(
      parseSettleSalesArguments([
        "--run",
        "--max-sol",
        "1",
        "--go-ahead",
        a,
        `--go-ahead=${b}`,
        "--go-ahead",
        a,
      ])
    ).toEqual({
      help: false,
      options: { mode: "run", maxLamports: SOL, goAhead: [a, b] },
    });
    expect(() =>
      parseSettleSalesArguments(["--dry-run", "--go-ahead", a])
    ).toThrow("--go-ahead goes with --run");
    expect(() =>
      parseSettleSalesArguments(["--run", "--max-sol", "1", "--go-ahead"])
    ).toThrow("--go-ahead needs a ticket's address");
    expect(() =>
      parseSettleSalesArguments([
        "--run",
        "--max-sol",
        "1",
        "--go-ahead",
        "not-a-ticket",
      ])
    ).toThrow("Not a ticket address: not-a-ticket");
    expect(SETTLE_SALES_USAGE).toContain("--go-ahead <ticket>");
    expect(SETTLE_SALES_USAGE).toContain("[alert]");
  });

  test("SOL amounts print exactly", () => {
    expect(formatSol(19_600_000n)).toBe("0.0196");
    expect(formatSol(2n * SOL)).toBe("2");
    expect(formatSol(1n)).toBe("0.000000001");
    expect(formatSol(0n)).toBe("0");
    expect(formatSol(-5_000n)).toBe("-0.000005");
  });
});

describe("the launcher's dependencies from the settings", () => {
  test("the given payer on the given RPC; nothing is asked of the chain until it's used", async () => {
    const payer = await testPayer();
    const deps = await createLauncherDependencies({
      benchPayer: payer,
      rpcUrl: "http://127.0.0.1:9",
    });
    expect(deps.sender.benchPayer).toBe(payer);
    expect(typeof deps.accounts.getAccount).toBe("function");
    expect(typeof deps.listUnpaidTickets).toBe("function");
    // The sender's verdicts held to their slot (N-17): the height comes with
    // its slot, and the reads after it are held to that.
    expect(typeof deps.sender.rpc.chainHeight).toBe("function");
    expect(typeof deps.accountsAt?.(1n).getAccount).toBe("function");
    // No cap of its own: the job and the close's follow-up each set one.
    expect(deps.sender.spend).toBeUndefined();
    // No clock or program override: the wall clock and Bench's program.
    expect(deps.now).toBeUndefined();
    expect(deps.programAddress).toBeUndefined();
    // The job tells the depositors of a lapsed close (N-08).
    const settle = await createSettleDependencies({
      benchPayer: payer,
      rpcUrl: "http://127.0.0.1:9",
      print: () => {},
    });
    expect(typeof settle.tellLevelsPublic).toBe("function");
    expect(await settle.tellLevelsPublic!([])).toBe(0);
    // No day's ceiling outside production unless it is set (env.ts).
    expect(settle.dayCeiling).toBeUndefined();
  });

  test("the job's lists come from the chain: the sales stored as closed and as live, the close flow's closes as given", async () => {
    // A node with two token states, found by their size and read directly.
    const state = async (phase: SalePhase) => ({
      address: (await generateKeyPairSigner()).address,
      owner: (await generateKeyPairSigner()).address,
      mint: (await generateKeyPairSigner()).address,
      phase,
    });
    const tokens = [await state(SalePhase.Live), await state(SalePhase.Closed)];
    const dataOf = (token: (typeof tokens)[number]) =>
      Buffer.from(
        getTokenStateEncoder().encode({
          owner: token.owner,
          mint: token.mint,
          number: 31,
          phase: token.phase,
          createdAt: NOW - 3_600n,
          bump: 255,
          tokenVaultBump: 254,
          saleVaultBump: 253,
          presaleTotal: 2n * SOL,
          depositors: 3,
          closedAt: CLOSED_AT,
          reopenedAt: 0n,
          reserved: new Uint8Array(36),
        })
      ).toString("base64");
    const account = (data: string) => ({
      data: [data, "base64"],
      executable: false,
      lamports: 1_000_000,
      owner: BENCH_PROGRAM_ADDRESS,
      rentEpoch: 0,
      space: getTokenStateSize(),
    });
    const methods: string[] = [];
    const node = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      request.on("end", () => {
        const call = JSON.parse(body) as {
          id: unknown;
          method: string;
          params: [unknown, { filters?: { dataSize?: number }[] }];
        };
        methods.push(call.method);
        const size = call.params[1].filters?.[0]?.dataSize;
        const result =
          call.method === "getProgramAccounts"
            ? size === getTokenStateSize()
              ? tokens.map((token) => ({
                  pubkey: token.address,
                  account: account(""),
                }))
              : []
            : {
                context: { slot: 1 },
                value: (call.params[0] as Address[]).map((wanted) => {
                  const token = tokens.find((t) => t.address === wanted);
                  return token ? account(dataOf(token)) : null;
                }),
              };
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id: call.id, result }));
      });
    });
    await new Promise<void>((done) => node.listen(0, "127.0.0.1", done));
    try {
      const { port } = node.address() as AddressInfo;
      const lines: string[] = [];
      const deps = await createSettleDependencies({
        benchPayer: await testPayer(),
        rpcUrl: `http://127.0.0.1:${port}`,
        print: (line) => lines.push(line),
      });
      expect(await deps.listClosedSales()).toEqual([
        {
          owner: tokens[1].owner,
          mint: tokens[1].mint,
          number: 31,
          phase: SalePhase.Closed,
          closedAt: CLOSED_AT,
          presaleTotal: 2n * SOL,
          depositors: 3,
        },
      ]);
      // The collections' list: every token stored as live, with its owner.
      expect(
        (await deps.listLiveTokens()).map(({ owner, mint }) => ({
          owner,
          mint,
        }))
      ).toEqual([{ owner: tokens[0].owner, mint: tokens[0].mint }]);
      expect(await deps.listUnpaidLaunches()).toEqual([]);
      expect(await deps.listEmptyTickets()).toEqual([]);
      expect(await deps.listUnpaidTickets(tokens[1].mint)).toEqual([]);
      // Found through the index, then read from the accounts themselves.
      expect(methods.slice(0, 2)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
      ]);
      deps.print("a line");
      expect(lines).toEqual(["a line"]);
    } finally {
      node.close();
    }
  });
});

// ---------------------------------------------------------------- DLMM Pro

/** Each transaction's instructions, by kind. */
/** The fill's own instructions: the book's opening, the reveals and the fill (step 15). */
const FILL_KINDS: readonly Kind[] = [
  "open-fill-book",
  "reveal-orders",
  "fill-orders",
];
const isFillKind = (kind: Kind) => FILL_KINDS.includes(kind);

/**
 * Each transaction's instructions, by kind: the launch's own steps. The
 * fill's transactions before the launch and the fill inside the launch's
 * transaction are left out (`fillStepsOf` has them all), so a launch's way
 * reads as it did before the fill.
 */
const stepsOf = (sents: Sent[]) =>
  sents
    .map((sent) =>
      sent.instructions
        .map((instruction) => instruction.kind)
        .filter((kind) => !isFillKind(kind))
    )
    .filter((kinds) => kinds.length > 0);

/** Each transaction's instructions, by kind, the fill's included. */
const fillStepsOf = (sents: Sent[]) =>
  sents.map((sent) => sent.instructions.map((instruction) => instruction.kind));

/** The token's DLMM Pro record as the chain has it now; null without one. */
const dlmmRecordOf = async (w: AnyWorld, sale: RecordedSale) =>
  readDlmmRecordAt(w.chain.accounts, await dlmmRecordAddress(sale.mint));

/** SOL sent beforehand to each of the nine addresses DLMM Pro creates in the launch's first step, or to the first `count` of them. */
function fundFutureAddresses(
  w: AnyWorld,
  sale: RecordedSale,
  lamports: bigint,
  count = 9
) {
  for (const at of createdByFirstStep(sale.token).slice(0, count))
    credit(w.chain.accounts, at, lamports);
}

/**
 * Someone else's pool where the token's would go: an account of DLMM Pro's
 * at the address of the pair's pool through Bench's config, and no DLMM Pro
 * record of Bench's with it. The real chain can't show this: DLMM Pro
 * creates a pool through the config only for the program's PDA, which signs
 * only inside the first step, and that step writes the record.
 */
function takePoolAddress(w: AnyWorld, sale: RecordedSale) {
  const data = bytes(sale.launch.pool);
  w.chain.set({
    address: address(sale.token.pool),
    owner: DLMM_PRO_PROGRAM_ADDRESS,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
}

/** The node's error for each simulation from now on, in order (null where it passed). */
function recordSimulations(w: AnyWorld): unknown[] {
  const answers: unknown[] = [];
  const simulate = w.rpc.simulate;
  w.rpc.simulate = async (wire) => {
    const answer = await simulate(wire);
    answers.push(answer.err);
    return answer;
  };
  return answers;
}

/** Someone else sends the token's first step and pays for it: anyone may. */
async function strangersFirstStep(w: AnyWorld, sale: RecordedSale) {
  const stranger = (await generateKeyPairSigner()).address;
  credit(w.chain.accounts, stranger, SOL);
  const settings = await dlmmSettingsOf(w.chain.accounts);
  if (!settings) throw new Error("no DLMM Pro settings");
  const instruction = await buildDlmmCreatePoolInstruction({
    payer: stranger,
    owner: sale.owner,
    mint: sale.mint,
    settings,
  });
  const named = (instruction.accounts ?? []).map((meta) => meta.address);
  const ran = await runTransaction(
    w.chain.accounts,
    {
      signature: "1".repeat(64) as Signature,
      feePayer: stranger,
      version: 1,
      config: { computeUnitLimit: DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT },
      blockhash: testBlockhash(1_000),
      accounts: new Set(named).size,
      signers: [stranger],
      instructions: [
        {
          kind: "dlmm-create-pool",
          program: instruction.programAddress,
          accounts: named,
          data: Uint8Array.from(instruction.data ?? []),
        },
      ],
    },
    w.env
  );
  expect(ran.err).toBeNull();
  w.chain.accounts.clear();
  for (const [at, account] of ran.after) w.chain.accounts.set(at, account);
}

/** What one DLMM Pro launch costs bench_payer in rent: DLMM Pro's accounts, the token's DLMM Pro record, its launch record and its payout vault. */
const DLMM_LAUNCH_RENT =
  DLMM_RENT + DLMM_RECORD_RENT + LAUNCH_RECORD_RENT + TOKEN_ACCOUNT_RENT;
/** One transaction's fee at the launch's first priority fee. */
const LAUNCH_FEE = LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.startLamports;
/** The budget the launcher gives the fill of `orders` orders inside a launch's transaction (fill-chain.ts). */
const fillBudget = (orders: number) =>
  FILL_COMPUTE_UNITS_BASE + FILL_COMPUTE_UNITS_PER_ORDER * orders;

describe("launchToken on DLMM Pro", () => {
  test("both steps in one transaction from bench_payer, version 1, with their limits and the launch's fee, simulated once; then the read-back", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", { depositors: 3 });
    const before = w.balance();
    const answers = recordSimulations(w);
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "launched" });

    // The fill of its three orders between the two steps.
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
    const [sent] = w.rpc.landed;
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(sent.signers).toEqual([w.payer.address]);
    expect(sent.config).toEqual({
      computeUnitLimit: DLMM_LAUNCH_COMPUTE_UNIT_LIMIT + fillBudget(3),
      loadedAccountsDataSizeLimit:
        DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + ordersSizeOf(3),
      priorityFeeLamports: LAUNCH_PRIORITY_FEE.startLamports,
    });
    // The first step lends the rent budget; the fill stops at most the
    // book's three orders; the launch takes no argument.
    expect(getU64Decoder().decode(sent.instructions[0].data, 8)).toBe(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS
    );
    expect([...sent.instructions[1].data]).toEqual([
      ...FILL_ORDERS_DISCRIMINATOR,
      3,
      0,
      0,
      0,
    ]);
    expect([...sent.instructions[2].data]).toEqual([
      ...DLMM_LAUNCH_DISCRIMINATOR,
    ]);
    // Simulated before it was sent, once, and it passed.
    expect(w.rpc.simulations.map((s) => s.signature)).toEqual([sent.signature]);
    expect(answers).toEqual([null]);

    // Live on DLMM Pro, in the pool the token's DLMM Pro record names.
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    expect(w.record(sale)).toMatchObject({
      mint: sale.mint,
      amm: AMM_DLMM_PRO,
      pool: address(sale.token.pool),
      position: address(sale.token.position),
      tokensBought: BigInt(sale.launch.tokensBought),
      unpaidTickets: 3,
    });
    expect((await dlmmRecordOf(w, sale))?.pool).toBe(address(sale.token.pool));
    // What it cost: the rent (the budget came back), one signature and the fee.
    expect(before - w.balance()).toBe(DLMM_LAUNCH_RENT + LAUNCH_FEE);
    expect(before - w.balance()).toBeLessThanOrEqual(
      DLMM_LAUNCH_RESERVE_LAMPORTS
    );
    expectNothingNamed(outcome);
  });

  test("what a DLMM Pro launch needs and costs: named, and within the sender's limits", () => {
    expect(DLMM_LAUNCH_RESERVE_LAMPORTS).toBe(
      DLMM_LAUNCH_COST_LAMPORTS +
        3n * (5_000n + LAUNCH_PRIORITY_FEE.maxLamports)
    );
    expect(DLMM_LAUNCH_RESERVE_LAMPORTS).toBe(38_015_000n);
    // The first step's peak: the budget it lends, the record and the fee;
    // after a transaction of both steps that failed on landing, that one's
    // fee too.
    expect(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS +
        DLMM_RECORD_RENT +
        2n * (LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.maxLamports)
    ).toBeLessThan(DLMM_LAUNCH_MIN_PAYER_LAMPORTS);
    expect(DLMM_LAUNCH_RENT).toBeLessThan(DLMM_LAUNCH_COST_LAMPORTS);
  });

  test("every future address funded below its rent: too many calls for one transaction, so the pool's creation goes alone and the launch after it", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2", { depositors: 2 });
    fundFutureAddresses(w, sale, rentFor(0));
    const answers = recordSimulations(w);
    const before = w.balance();
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "launched" });
    // Both together, refused before anything was sent; once more, for the
    // node's error; then each step before it was sent.
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(answers).toEqual([
      { InstructionError: [2, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [2, "MaxInstructionTraceLengthExceeded"] },
      null,
      null,
    ]);
    expect(stepsOf(w.rpc.sends)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(w.rpc.landed.map((sent) => sent.config)).toEqual([
      {
        computeUnitLimit: DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit:
          DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        priorityFeeLamports: LAUNCH_PRIORITY_FEE.startLamports,
      },
      {
        // The fill of the sale's two orders in front of the launch.
        computeUnitLimit: DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT + fillBudget(2),
        loadedAccountsDataSizeLimit:
          DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + ordersSizeOf(2),
        priorityFeeLamports: LAUNCH_PRIORITY_FEE.startLamports,
      },
    ]);
    expect(w.record(sale)).toMatchObject({
      amm: AMM_DLMM_PRO,
      tokensBought: BigInt(sale.launch.tokensBought),
      unpaidTickets: 2,
    });
    // The same rent, and two fees.
    expect(before - w.balance()).toBe(DLMM_LAUNCH_RENT + 2n * LAUNCH_FEE);
    expectNothingNamed(outcome);
  });

  test("every future address funded above its rent: too many calls for one transaction too, since the launch's guard; one after the other the steps land", async () => {
    // 37 + 9 + 1 + 19 calls here (the real program made one fewer, 65 of a
    // transaction's 64). Before the guard, with six calls fewer, the two
    // still fit.
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    fundFutureAddresses(w, sale, SOL);
    const answers = recordSimulations(w);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(answers).toEqual([
      { InstructionError: [2, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [2, "MaxInstructionTraceLengthExceeded"] },
      null,
      null,
    ]);
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
  });

  test("seven calls are all the room one transaction has, the fill in it: three future addresses funded below their rent still fit, a fourth doesn't", async () => {
    // 37 + 1 + 19 calls untouched (the fill's one between the steps), and
    // two more for each address funded below its rent: 63 of 64 with three
    // of them, 65 with four.
    const fits = await launchWorld({ revealed: true });
    const one = await fits.addRecordedSale("launch-1");
    fundFutureAddresses(fits, one, rentFor(0), 3);
    expect(await launchToken(one, fits.deps)).toEqual({ status: "launched" });
    expect(stepsOf(fits.rpc.landed)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(fits.rpc.simulations).toHaveLength(1);

    const w = await launchWorld({ revealed: true });
    const two = await w.addRecordedSale("launch-1");
    fundFutureAddresses(w, two, rentFor(0), 4);
    const answers = recordSimulations(w);
    expect(await launchToken(two, w.deps)).toEqual({ status: "launched" });
    expect(answers[0]).toEqual({
      InstructionError: [2, "MaxInstructionTraceLengthExceeded"],
    });
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
  });

  test("any other refusal: nothing is sent, and the node was asked once more", async () => {
    for (const err of [
      { InstructionError: [1, { Custom: 6057 }] },
      { InstructionError: [1, "ComputationalBudgetExceeded"] },
      { InstructionError: [0, { Custom: 6084 }] },
      "InsufficientFundsForFee",
    ]) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-1");
      w.rpc.options.simulationError = () => err;
      const outcome = await launchToken(sale, w.deps);
      expect(outcome).toMatchObject({
        status: "failed",
        kind: "simulation-failed",
      });
      expect(stepsOf(w.rpc.simulations)).toEqual([
        ["dlmm-create-pool", "dlmm-launch"],
        ["dlmm-create-pool", "dlmm-launch"],
      ]);
      expect(w.rpc.sends).toHaveLength(0);
      expect(await dlmmRecordOf(w, sale)).toBeNull();
      expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
      expectNothingNamed(outcome);
    }
  });

  test("refused, and passing when asked again: the refusal stands, nothing is sent, and the next attempt launches", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    let refusals = 1;
    w.rpc.options.simulationError = () =>
      refusals-- > 0 ? { InstructionError: [1, { Custom: 6057 }] } : null;
    expect(await launchToken(sale, w.deps)).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(w.rpc.sends).toHaveLength(0);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
  });

  test("the pool's creation makes too many calls by itself: too-many-calls, nothing is sent, and it isn't tried alone", async () => {
    // A build of DLMM Pro's or of Bench's whose first step makes more calls
    // than a transaction's 64: on a clean launch, and one where it only
    // does with SOL sent to the pool's future addresses.
    for (const scenario of ["untouched", "addresses funded"]) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-1");
      if (scenario === "untouched") w.env.extraFirstStepCalls = 33;
      else {
        w.env.extraFirstStepCalls = 15;
        fundFutureAddresses(w, sale, rentFor(0));
      }
      const answers = recordSimulations(w);
      const outcome = await launchToken(sale, w.deps);
      expect([scenario, outcome]).toEqual([
        scenario,
        { status: "failed", kind: "too-many-calls" },
      ]);
      // Refused once before anything was sent, and asked once more why:
      // the first instruction's own calls are too many.
      expect(stepsOf(w.rpc.simulations)).toEqual([
        ["dlmm-create-pool", "dlmm-launch"],
        ["dlmm-create-pool", "dlmm-launch"],
      ]);
      expect(answers).toEqual([
        { InstructionError: [0, "MaxInstructionTraceLengthExceeded"] },
        { InstructionError: [0, "MaxInstructionTraceLengthExceeded"] },
      ]);
      expect(w.rpc.sends).toHaveLength(0);
      expect(await dlmmRecordOf(w, sale)).toBeNull();
      expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
      expectNothingNamed(outcome);
      // The next attempt ends the same way, and sends nothing either.
      expect(await launchToken(sale, w.deps)).toEqual(outcome);
      expect(w.rpc.sends).toHaveLength(0);
    }
  });

  test("the pool's creation alone, refused for too many calls: too-many-calls, never sent, and the two together aren't tried again", async () => {
    // The two together make too many calls, the pool's creation alone
    // fits; by the time it is simulated alone it doesn't any more.
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.beforeSimulation = (sent) => {
      if (sent.instructions.length === 1) w.env.extraFirstStepCalls = 15;
    };
    const answers = recordSimulations(w);
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "failed", kind: "too-many-calls" });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
      ["dlmm-create-pool"],
    ]);
    expect(answers).toEqual([
      { InstructionError: [2, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [2, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [0, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [0, "MaxInstructionTraceLengthExceeded"] },
    ]);
    expect(w.rpc.sends).toHaveLength(0);
    expect(await dlmmRecordOf(w, sale)).toBeNull();
    expectNothingNamed(outcome);
  });

  test("the pool's creation alone, failing on landing for too many calls: too-many-calls, and it was sent that once", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.beforeLanding = (sent) => {
      if (sent.instructions.length === 1) w.env.extraFirstStepCalls = 15;
    };
    const before = w.balance();
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "failed", kind: "too-many-calls" });
    expect(stepsOf(w.rpc.sends)).toEqual([["dlmm-create-pool"]]);
    expect(w.rpc.landed).toHaveLength(0);
    // Its fee is all it cost.
    expect(before - w.balance()).toBe(LAUNCH_FEE);
    expect(await dlmmRecordOf(w, sale)).toBeNull();
  });

  test("the pool's creation alone, refused for another reason: the refusal stands as it came, after the node was asked why", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.length === 1
        ? { InstructionError: [0, { Custom: 6085 }] }
        : null;
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
      ["dlmm-create-pool"],
    ]);
    expect(w.rpc.sends).toHaveLength(0);
    expectNothingNamed(outcome);
  });

  test("the pool's creation alone refused, and a node that can't be asked why or a chain that can't be read: rpc-error or chain-error, and nothing is sent", async () => {
    const refusedAlone = (sent: Sent) =>
      sent.instructions.length === 1
        ? { InstructionError: [0, { Custom: 6085 }] }
        : null;
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.simulationError = refusedAlone;
    const simulate = w.rpc.simulate;
    let asked = 0;
    w.rpc.simulate = async (wire) => {
      // The two together twice, the pool's creation once, then why.
      if (++asked === 4) throw new Error(`${SECRET_RPC_URL} refused`);
      return simulate(wire);
    };
    const rpcError = await launchToken(sale, w.deps);
    expect(rpcError).toMatchObject({ status: "failed", kind: "rpc-error" });
    expect(asked).toBe(4);
    expect(w.rpc.sends).toHaveLength(0);
    expectNothingNamed(rpcError);

    const v = await launchWorld({ revealed: true });
    const other = await v.addRecordedSale("launch-2");
    fundFutureAddresses(v, other, rentFor(0));
    v.rpc.options.simulationError = refusedAlone;
    v.rpc.options.beforeSimulation = (sent) => {
      if (sent.instructions.length === 1) v.chain.failReads = true;
    };
    const chainError = await launchToken(other, v.deps);
    expect(chainError).toMatchObject({ status: "failed", kind: "chain-error" });
    // Not asked why: what the chain shows comes first.
    expect(v.rpc.simulations).toHaveLength(3);
    expect(v.rpc.sends).toHaveLength(0);
    expectNothingNamed(chainError);
  });

  test("someone else's pool at the address of the pair's pool through Bench's config, and no record: pool-taken, nothing simulated or sent, now or on the next attempt", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", { depositors: 2 });
    takePoolAddress(w, sale);
    const before = w.balance();
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "failed", kind: "pool-taken" });
    expect(await launchToken(sale, w.deps)).toEqual(outcome);
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
    expect(before - w.balance()).toBe(0n);
    expect(await dlmmRecordOf(w, sale)).toBeNull();
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    expectNothingNamed(outcome);
    // The record and the pool's address came in one request each time, so a
    // first step landing in between is never read as a pool without its
    // record.
    const [recordAt, poolAt] = [
      await dlmmRecordAddress(sale.mint),
      address(sale.token.pool),
    ];
    expect(w.chain.requests).toEqual([
      [recordAt, poolAt],
      [recordAt, poolAt],
    ]);
    // Where the pool would be follows from the config the settings name:
    // without settings the launch waits for them, as any other does.
    await w.setDlmmSettings(null);
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
    });
  });

  test("lamports alone don't take the pool's address, and Bench's own pool with its record isn't someone else's: both launch", async () => {
    const funded = await launchWorld({ revealed: true });
    const sale = await funded.addRecordedSale("launch-3");
    credit(funded.chain.accounts, address(sale.token.pool), 10n * SOL);
    expect(await launchToken(sale, funded.deps)).toEqual({
      status: "launched",
    });
    expect(stepsOf(funded.rpc.landed)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);

    // After a first step, the pool as DLMM Pro left it stands at the
    // address, with the token's record: the launch goes alone.
    const w = await launchWorld({ revealed: true });
    const started = await w.addRecordedSale("launch-3");
    await strangersFirstStep(w, started);
    takePoolAddress(w, started);
    expect(await launchToken(started, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
  });

  test("someone else's pool appears while ours waits to be simulated: refused, pool-taken, and the node isn't asked why", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-5");
    w.rpc.options.beforeSimulation = () => {
      w.rpc.options.beforeSimulation = undefined;
      takePoolAddress(w, sale);
    };
    const answers = recordSimulations(w);
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "failed", kind: "pool-taken" });
    // The System Program's "already in use", as for a record in use: the
    // chain says which of the two it was.
    expect(answers).toEqual([{ InstructionError: [0, { Custom: 0 }] }]);
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("someone else's pool appears between the simulation and the landing, or while the pool's creation goes alone: pool-taken, and nothing more is sent", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-5");
    w.rpc.options.beforeLanding = () => {
      w.rpc.options.beforeLanding = undefined;
      takePoolAddress(w, sale);
    };
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "pool-taken",
    });
    // Landed with its error, once; not asked why, and nothing after it.
    expect(stepsOf(w.rpc.sends)).toEqual([["dlmm-create-pool", "dlmm-launch"]]);
    expect(w.rpc.landed).toHaveLength(0);
    expect(w.rpc.simulations).toHaveLength(1);

    const v = await launchWorld({ revealed: true });
    const other = await v.addRecordedSale("launch-6");
    fundFutureAddresses(v, other, rentFor(0));
    v.rpc.options.beforeSimulation = (sent) => {
      if (sent.instructions.length !== 1) return;
      v.rpc.options.beforeSimulation = undefined;
      takePoolAddress(v, other);
    };
    expect(await launchToken(other, v.deps)).toEqual({
      status: "failed",
      kind: "pool-taken",
    });
    expect(stepsOf(v.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
    ]);
    expect(v.rpc.sends).toHaveLength(0);
  });

  test("a stranger's first step: only the launch is sent, built from the token's DLMM Pro record whatever the settings say now", async () => {
    for (const change of [
      "another template, for another starting market cap",
      "no DLMM Pro settings",
    ]) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-4");
      await strangersFirstStep(w, sale);
      if (change === "no DLMM Pro settings") await w.setDlmmSettings(null);
      else {
        // Other tick arrays than the pool's own: a launch built from these
        // settings would name accounts the record doesn't.
        await w.setDlmmSettings({
          startingMarketCap: 60n * SOL,
          floorArrayIndex: -7,
          topArrayIndex: 54,
        });
      }
      const before = w.balance();
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      expect(stepsOf(w.rpc.simulations)).toEqual([["dlmm-launch"]]);
      expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
      expect(w.rpc.landed[0].config.computeUnitLimit).toBe(
        DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT + fillBudget(1)
      );
      // Bench's payer paid for the second step alone: the launch record,
      // the payout vault and the fee, less the rent of the launch's
      // wrapped-SOL account, which the stranger's first step paid and the
      // second step, which closes it, hands to its own payer.
      expect(before - w.balance()).toBe(
        LAUNCH_RECORD_RENT +
          TOKEN_ACCOUNT_RENT +
          LAUNCH_FEE -
          TOKEN_ACCOUNT_RENT
      );
    }
  });

  test("SOL sent to the pool's future addresses between the simulation and the landing: the transaction fails whole, and the steps go one after the other", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-5");
    w.rpc.options.beforeLanding = (sent) => {
      // The transaction of both steps, the fill between them.
      if (sent.instructions.length !== 3) return;
      w.rpc.options.beforeLanding = undefined;
      fundFutureAddresses(w, sale, rentFor(0));
    };
    const before = w.balance();
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    // The transaction of both landed with its error, sent once and never
    // again; then each step.
    expect(stepsOf(w.rpc.sends)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    // Three fees, the failed transaction's too: within the reserve.
    expect(before - w.balance()).toBe(DLMM_LAUNCH_RENT + 3n * LAUNCH_FEE);
    expect(before - w.balance()).toBeLessThanOrEqual(
      DLMM_LAUNCH_RESERVE_LAMPORTS
    );
  });

  test("a stranger's first step lands while ours waits to be simulated: ours is refused, and the launch goes alone", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-6");
    w.rpc.options.beforeSimulation = async () => {
      w.rpc.options.beforeSimulation = undefined;
      await strangersFirstStep(w, sale);
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    // Refused for the record in use; the chain then showed the stranger's
    // record, so the node wasn't asked why.
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-launch"],
    ]);
    expect(stepsOf(w.rpc.sends)).toEqual([["dlmm-launch"]]);
  });

  test("in two transactions, a stranger's first step lands just before ours: ours is refused, and the launch goes alone", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-6");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.beforeSimulation = async (sent) => {
      if (sent.instructions.length !== 1) return;
      w.rpc.options.beforeSimulation = undefined;
      await strangersFirstStep(w, sale);
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(stepsOf(w.rpc.sends)).toEqual([["dlmm-launch"]]);
  });

  test("the launch refused after the pool's creation landed: the record stays, the sale waits, and the next attempt sends the launch alone", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-7");
    fundFutureAddresses(w, sale, rentFor(0));
    // The second step alone: the fill, then the launch.
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.at(-1)?.kind === "dlmm-launch" &&
      !sent.instructions.some(
        (instruction) => instruction.kind === "dlmm-create-pool"
      )
        ? { InstructionError: [1, { Custom: 6084 }] }
        : null;
    const first = await launchToken(sale, w.deps);
    expect(first).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-create-pool"]]);
    expect(await dlmmRecordOf(w, sale)).not.toBeNull();
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    expectNothingNamed(first);

    w.rpc.options.simulationError = undefined;
    const sends = w.rpc.sends.length;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.sends.slice(sends))).toEqual([["dlmm-launch"]]);
  });

  test("in two transactions, a node that is behind after the pool's creation: the launch waits for its record; one that never shows it is a chain-error", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-8");
    fundFutureAddresses(w, sale, rentFor(0));
    const recordAt = await dlmmRecordAddress(sale.mint);
    let behind = 0;
    w.rpc.options.beforeLanding = (sent) => {
      if (sent.instructions[0].kind === "dlmm-create-pool") behind = 2;
    };
    const deps: LauncherDependencies = {
      ...w.deps,
      accounts: {
        ...w.chain.reader,
        getAccount: async (at) =>
          at === recordAt && behind-- > 0
            ? null
            : w.chain.reader.getAccount(at),
      },
    };
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(w.clock.sleeps.filter((ms) => ms === 1_000)).toHaveLength(2);

    const v = await launchWorld({ revealed: true });
    const other = await v.addRecordedSale("launch-8");
    fundFutureAddresses(v, other, rentFor(0));
    const never: LauncherDependencies = {
      ...v.deps,
      accounts: {
        ...v.chain.reader,
        getAccount: async (at) =>
          at === recordAt ? null : v.chain.reader.getAccount(at),
      },
    };
    const outcome = await launchToken(other, never);
    expect(outcome).toMatchObject({ status: "failed", kind: "chain-error" });
    expect(stepsOf(v.rpc.sends)).toEqual([["dlmm-create-pool"]]);
    expect(v.clock.sleeps.filter((ms) => ms === 1_000)).toHaveLength(9);
  });

  test("without DLMM Pro settings, a template or Bench's config: settings-not-set, and with every order in the book already, nothing sent", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-0");
    const notSet = { status: "failed", kind: "settings-not-set" } as const;
    await w.setDlmmSettings(null);
    expect(await launchToken(sale, w.deps)).toEqual(notSet);
    for (const unset of [
      { startingMarketCap: 0n },
      { floorSqrtPrice: 0n },
      { poolConfig: SYSTEM_PROGRAM },
    ]) {
      await w.setDlmmSettings(unset);
      expect(await launchToken(sale, w.deps)).toEqual(notSet);
    }
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
    // With the template and the config in place, it launches.
    await w.setDlmmSettings();
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  });

  test("a launch that waits for the settings reveals first (the verification round's N-13 (c)): the book opened and every order in, no pool's creation simulated, no launch sent, nothing more at the next try; with the settings set, the launch goes", async () => {
    const notSet = { status: "failed", kind: "settings-not-set" } as const;
    for (const unset of [
      null,
      { startingMarketCap: 0n },
      { floorSqrtPrice: 0n },
      // Mainnet between this app going live and `set_dlmm_config`.
      { poolConfig: SYSTEM_PROGRAM },
    ]) {
      const w = await launchWorld();
      const sale = await w.addRecordedSale("launch-3", {
        deposits: RECORDED_DEPOSITS,
      });
      await w.setDlmmSettings(unset);
      expect(await launchToken(sale, w.deps)).toEqual(notSet);
      // A fill sent by anyone from here, 24 hours after the close too,
      // fills all three orders: none is left to the refund of an order the
      // book doesn't hold.
      expect(fillStepsOf(w.rpc.landed)).toEqual([
        ["open-fill-book"],
        ["reveal-orders"],
      ]);
      expect(
        readBookAt(
          w.chain.accounts,
          (await fillAddressesOf(sale.mint, CLOSED_AT)).book
        )
      ).toMatchObject({ phase: FillPhase.Revealing, count: 3, capacity: 3 });
      expect(launchesIn(w.rpc.simulations)).toHaveLength(0);
      expect(launchesIn(w.rpc.sends)).toHaveLength(0);
      expect(w.phaseOf(sale)).toBe(SalePhase.Closed);

      // The next try: still not set, and nothing more to send or to pay.
      const sends = w.rpc.sends.length;
      const balance = w.balance();
      expect(await launchToken(sale, w.deps)).toEqual(notSet);
      expect(w.rpc.sends).toHaveLength(sends);
      expect(w.balance()).toBe(balance);

      // The template and the config in place: the launch, its fill in it.
      await w.setDlmmSettings();
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      expect(fillStepsOf(w.rpc.landed).slice(2)).toEqual([
        ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
      ]);
    }
  });

  test("what holds the reveals of a launch that waits for the config is said in its place: a payer short of the fill's needs sends nothing; one short of the launch's floor alone reveals, and is told so once the config is set", async () => {
    const noConfig = { poolConfig: SYSTEM_PROGRAM };
    const preparation = await fillPreparationLamports(
      1,
      (await launchWorld()).chain.reader
    );
    // Short of what the book and the reveal take: the sale's own, with the
    // shortfall, as for a launch that is due (the follow-up round's 03-4).
    const poor = await launchWorld({ balance: preparation - 1n });
    const unpaid = await poor.addRecordedSale("launch-1");
    await poor.setDlmmSettings(noConfig);
    expect(await launchToken(unpaid, poor.deps)).toEqual({
      status: "failed",
      kind: "payer-short",
      short: 1n,
    });
    expect(poor.rpc.sends).toHaveLength(0);

    // Enough for the reveals, short of the launch's floor: the orders go
    // in, and what the launch waits for first is the config.
    const short = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    const sale = await short.addRecordedSale("launch-1");
    await short.setDlmmSettings(noConfig);
    expect(await launchToken(sale, short.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
    });
    expect(fillStepsOf(short.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    await short.setDlmmSettings();
    const sends = short.rpc.sends.length;
    expect(await launchToken(sale, short.deps)).toEqual({
      status: "failed",
      kind: "payer-short",
    });
    expect(short.rpc.sends).toHaveLength(sends);
  });

  test("a pool's creation the node refuses keeps the levels hidden for the first 12 hours after the close, and no longer (the verification round's N-08; the user, 2026-12-10): from then on the book is opened and every order in, the launch still ends as the node says, and it goes once the pool can be created, with no reveal sent again", async () => {
    expect(REVEAL_ANYWAY_AFTER_SECONDS).toBe(12n * 3_600n);
    // The program lets anyone fill a book with what was revealed by then
    // from twice as long after the close.
    expect(REVEAL_ANYWAY_AFTER_SECONDS * 2n).toBe(REVEAL_DEADLINE);
    for (const scenario of ["refused", "too many calls"] as const) {
      const w = await launchWorld();
      const sale = await w.addRecordedSale("launch-3", {
        deposits: RECORDED_DEPOSITS,
      });
      // Bench's config closed by Meteora, say; or a build whose first step
      // makes more calls than a transaction's 64.
      if (scenario === "refused")
        w.rpc.options.simulationError = (sent) =>
          sent.instructions.some(
            (instruction) => instruction.kind === "dlmm-create-pool"
          )
            ? { InstructionError: [0, { Custom: 3007 }] }
            : undefined;
      else w.env.extraFirstStepCalls = 33;
      const held = {
        status: "failed",
        kind: scenario === "refused" ? "simulation-failed" : "too-many-calls",
      };
      const book = async () =>
        readBookAt(
          w.chain.accounts,
          (await fillAddressesOf(sale.mint, CLOSED_AT)).book
        );

      // Right after the close, and a second short of 12 hours after it:
      // the pool's creation is simulated alone, refused, and nothing is
      // sent, so no level is public.
      for (const now of [NOW, CLOSED_AT + REVEAL_ANYWAY_AFTER_SECONDS - 1n]) {
        w.env.now = now;
        expect([scenario, await launchToken(sale, w.deps)]).toMatchObject([
          scenario,
          held,
        ]);
      }
      expect(stepsOf(w.rpc.simulations)).toEqual([
        ["dlmm-create-pool"],
        ["dlmm-create-pool"],
      ]);
      expect(w.rpc.sends).toHaveLength(0);
      expect(await book()).toBeNull();

      // Twelve hours after the close the reveals no longer wait for the
      // pool: a fill sent by anyone another 12 hours on, the moment the
      // pool can be created, fills all three orders, none of them alone.
      w.env.now = CLOSED_AT + REVEAL_ANYWAY_AFTER_SECONDS;
      expect(await launchToken(sale, w.deps)).toMatchObject(held);
      expect(fillStepsOf(w.rpc.landed)).toEqual([
        ["open-fill-book"],
        ["reveal-orders"],
      ]);
      expect(await book()).toMatchObject({
        phase: FillPhase.Revealing,
        count: 3,
        capacity: 3,
      });
      // The launch was tried as any launch whose orders are in, and
      // refused before anything of it was sent.
      expect(launchesIn(w.rpc.sends)).toHaveLength(0);
      expect(await dlmmRecordOf(w, sale)).toBeNull();
      expect(w.phaseOf(sale)).toBe(SalePhase.Closed);

      // The next try ends the same way, and sends nothing more.
      const sends = w.rpc.sends.length;
      expect(await launchToken(sale, w.deps)).toMatchObject(held);
      expect(w.rpc.sends).toHaveLength(sends);

      // The pool can be created again: the launch, its fill in it.
      w.rpc.options.simulationError = undefined;
      w.env.extraFirstStepCalls = 0;
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      expect(fillStepsOf(w.rpc.landed).slice(2)).toEqual([
        ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
      ]);
    }
  });

  test("someone else's pool where the token's would go keeps the levels hidden for the first 12 hours after the close as well: from then on every order is revealed, the launch pool-taken before the reveals and after them; it goes once the address is free", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    takePoolAddress(w, sale);
    const taken = { status: "failed", kind: "pool-taken" } as const;
    w.env.now = CLOSED_AT + REVEAL_ANYWAY_AFTER_SECONDS - 1n;
    expect(await launchToken(sale, w.deps)).toEqual(taken);
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);

    w.env.now = CLOSED_AT + REVEAL_ANYWAY_AFTER_SECONDS;
    const before = w.balance();
    expect(await launchToken(sale, w.deps)).toEqual(taken);
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    expect(
      readBookAt(
        w.chain.accounts,
        (await fillAddressesOf(sale.mint, CLOSED_AT)).book
      )
    ).toMatchObject({ phase: FillPhase.Revealing, count: 3, capacity: 3 });
    // No first step can run through that config: none was simulated or sent.
    expect(launchesIn(w.rpc.simulations)).toHaveLength(0);
    expect(launchesIn(w.rpc.sends)).toHaveLength(0);
    expect(w.balance()).toBeLessThan(before);
    expect(await dlmmRecordOf(w, sale)).toBeNull();
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);

    // The next try: taken still, and nothing more to send or to pay.
    const sends = w.rpc.sends.length;
    const balance = w.balance();
    expect(await launchToken(sale, w.deps)).toEqual(taken);
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.balance()).toBe(balance);

    // The address free (in life a config Bench set anew puts the pool
    // elsewhere): the launch, its fill in it.
    w.chain.accounts.delete(address(sale.token.pool));
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(fillStepsOf(w.rpc.landed).slice(2)).toEqual([
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
  });

  test("while Meteora's switch has a group off that the launch needs, nothing is simulated or sent and the levels stay hidden for the first 12 hours after the close; from then on every order is revealed and the launch waits; switched on again, it goes", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const held = { status: "failed", kind: "switched-off" } as const;
    setMeteorasSwitch(w, groupsOff(DLMM_ACTION_GROUP.createPool));
    w.env.now = CLOSED_AT + REVEAL_ANYWAY_AFTER_SECONDS - 1n;
    const before = w.balance();
    expect(await launchToken(sale, w.deps)).toEqual(held);
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.balance()).toBe(before);

    w.env.now = CLOSED_AT + REVEAL_ANYWAY_AFTER_SECONDS;
    expect(await launchToken(sale, w.deps)).toEqual(held);
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    expect(
      readBookAt(
        w.chain.accounts,
        (await fillAddressesOf(sale.mint, CLOSED_AT)).book
      )
    ).toMatchObject({ phase: FillPhase.Revealing, count: 3, capacity: 3 });
    expect(launchesIn(w.rpc.simulations)).toHaveLength(0);
    expect(launchesIn(w.rpc.sends)).toHaveLength(0);
    expect(await dlmmRecordOf(w, sale)).toBeNull();
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);

    // The next try: held still, and nothing more to send or to pay.
    const sends = w.rpc.sends.length;
    const balance = w.balance();
    expect(await launchToken(sale, w.deps)).toEqual(held);
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.balance()).toBe(balance);

    // Switched on again: the launch, its fill in it.
    setMeteorasSwitch(w, 0n);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(fillStepsOf(w.rpc.landed).slice(2)).toEqual([
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
  });

  test("both steps wait for any group either needs, the second alone only for its own: no pool is created whose launch can't follow; groups no launch needs hold nothing", async () => {
    const G = DLMM_ACTION_GROUP;
    const held = { status: "failed", kind: "switched-off" } as const;
    for (const group of [
      G.swap,
      G.addLiquidity,
      G.removeLiquidity,
      G.createPool,
    ]) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-0");
      setMeteorasSwitch(w, groupsOff(group));
      expect(await launchToken(sale, w.deps)).toEqual(held);
      expect(w.rpc.simulations).toHaveLength(0);
      expect(w.rpc.sends).toHaveLength(0);
      expect(await dlmmRecordOf(w, sale)).toBeNull();
    }
    for (const group of [
      G.openLimitOrder,
      G.closeLimitOrder,
      G.claimFee,
      G.claimReward,
      G.positionManagement,
      G.rewardManagement,
      G.maintenance,
    ]) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-0");
      setMeteorasSwitch(w, groupsOff(group));
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    }
    // After a stranger's first step: creating pools off holds nothing; the
    // second step's own groups do.
    for (const [group, outcome] of [
      [G.createPool, { status: "launched" }],
      [G.swap, held],
      [G.removeLiquidity, held],
    ] as const) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-0");
      await strangersFirstStep(w, sale);
      setMeteorasSwitch(w, groupsOff(group));
      expect(await launchToken(sale, w.deps)).toEqual(outcome);
      if (outcome === held) expect(w.rpc.sends).toHaveLength(0);
      else expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
    }
  });

  test("Meteora's switch going off between the read and the send: DLMM Pro's refusal in simulation holds the launch as switched off, nothing sent; Bench's own 6053 is a failure as before", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-0");
    w.rpc.options.beforeSimulation = () =>
      setMeteorasSwitch(w, groupsOff(DLMM_ACTION_GROUP.swap));
    const before = w.balance();
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "switched-off",
    });
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.balance()).toBe(before);
    expect(await dlmmRecordOf(w, sale)).toBeNull();

    // Bench's own LaunchSettingsNotSet carries the same number.
    w.rpc.options.beforeSimulation = undefined;
    setMeteorasSwitch(w, 0n);
    w.rpc.options.simulationError = () => ({
      InstructionError: [0, { Custom: DLMM_ACTION_DISABLED }],
    });
    expect(await launchToken(sale, w.deps)).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(w.rpc.sends).toHaveLength(0);

    // Switched on, nothing refused: it launches.
    w.rpc.options.simulationError = undefined;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  });

  test("a first step that ran, then Meteora's switch off before the second: the pool waits with its guard, and the launch goes once it is on", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    await strangersFirstStep(w, sale);
    w.rpc.options.beforeSimulation = () =>
      setMeteorasSwitch(w, groupsOff(DLMM_ACTION_GROUP.addLiquidity));
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "switched-off",
    });
    expect(w.rpc.sends).toHaveLength(0);
    expect(await dlmmRecordOf(w, sale)).not.toBeNull();
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    w.rpc.options.beforeSimulation = undefined;
    setMeteorasSwitch(w, 0n);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
  });

  test("a first step that ran goes on to the launch whatever the settings name now: no config, or another one", async () => {
    for (const poolConfig of [SYSTEM_PROGRAM, STRANGER]) {
      const w = await launchWorld({ revealed: true });
      const sale = await w.addRecordedSale("launch-0");
      await strangersFirstStep(w, sale);
      await w.setDlmmSettings({ poolConfig });
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
      expect((await dlmmRecordOf(w, sale))?.config).toBe(RECORDED_DLMM_CONFIG);
    }
  });

  test("a launch asks nothing of the global settings: without them it goes through on Bench's DLMM Pro settings alone", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-0");
    const [global] = await findGlobalPda();
    w.chain.accounts.delete(global);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
  });

  test("bench_payer must hold what the fill still takes before anything is sent, and the budget a DLMM Pro launch lends and its cost before the launch: the reveals go first (the verification round's N-13 (c))", async () => {
    const short = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    const sale = await short.addRecordedSale("launch-1");
    const payerShort = { status: "failed", kind: "payer-short" } as const;
    expect(await launchToken(sale, short.deps)).toEqual(payerShort);
    // The book opened and every order in: a fill sent by anyone now fills
    // them all. Nothing of the launch was sent.
    expect(fillStepsOf(short.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    // Its first step run by someone else: the second waits the same way.
    await strangersFirstStep(short, sale);
    const sends = short.rpc.sends.length;
    expect(await launchToken(sale, short.deps)).toEqual(payerShort);
    expect(short.rpc.sends).toHaveLength(sends);

    // Short of what the fill itself takes (the book's rent and its
    // transactions): nothing is sent at all.
    const preparation = await fillPreparationLamports(1, short.chain.reader);
    const almost = await launchWorld({ balance: preparation - 1n });
    // That is the sale's own: said with the shortfall (the follow-up
    // round's 03-4). Short of the launch's floor, above, it isn't.
    expect(
      await launchToken(await almost.addRecordedSale("launch-1"), almost.deps)
    ).toEqual({ ...payerShort, short: 1n });
    expect(almost.rpc.sends).toHaveLength(0);
    const enough = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS + preparation,
    });
    expect(
      await launchToken(await enough.addRecordedSale("launch-1"), enough.deps)
    ).toEqual({ status: "launched" });
    // The book opened and revealed beforehand (its rent paid then): the
    // budget and the launch's cost are all it needs.
    const ready = await launchWorld({
      balance:
        DLMM_LAUNCH_MIN_PAYER_LAMPORTS +
        FILL_BOOK_RENT +
        rentFor(ordersSizeOf(1)),
      revealed: true,
    });
    const revealed = await ready.addRecordedSale("launch-1");
    expect(ready.balance()).toBe(DLMM_LAUNCH_MIN_PAYER_LAMPORTS);
    expect(await launchToken(revealed, ready.deps)).toEqual({
      status: "launched",
    });
  });

  test("a close that lapsed isn't launched, nor its second step after a first that ran; after the owner's next close the launch goes alone", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-0");
    const lapsed = { status: "failed", kind: "close-lapsed" } as const;
    w.env.now = CLOSED_AT + CLOSE_LAPSE;
    expect(await launchToken(sale, w.deps)).toEqual(lapsed);
    w.env.now = NOW;
    await strangersFirstStep(w, sale);
    w.env.now = CLOSED_AT + CLOSE_LAPSE;
    expect(await launchToken(sale, w.deps)).toEqual(lapsed);
    expect(w.rpc.simulations).toHaveLength(0);
    // The owner closes again, the sale as it was.
    patchState(w, sale, { closedAt: w.env.now - 60n });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
  });

  test("already live is a success, and nothing is sent again", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-0");
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    const sends = w.rpc.sends.length;
    const simulations = w.rpc.simulations.length;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("another sender's whole launch landed just before ours: ours fails on landing, harmlessly, and the token is live", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2", { depositors: 2 });
    w.rpc.options.beforeLanding = async (sent) => {
      w.rpc.options.beforeLanding = undefined;
      const theirs = await runTransaction(w.chain.accounts, sent, w.env);
      expect(theirs.err).toBeNull();
      w.chain.accounts.clear();
      for (const [at, account] of theirs.after)
        w.chain.accounts.set(at, account);
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    expect(w.rpc.landed).toHaveLength(0);
    // Not asked why, and nothing more sent.
    expect(w.rpc.simulations).toHaveLength(1);
    expect(w.rpc.sends).toHaveLength(1);
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    expect(w.record(sale)?.unpaidTickets).toBe(2);
  });

  test("a node that can't be asked why, or a chain that can't be read after the refusal: rpc-error or chain-error, and nothing is sent", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    const simulate = w.rpc.simulate;
    let asked = 0;
    w.rpc.simulate = async (wire) => {
      if (++asked === 2) throw new Error(`${SECRET_RPC_URL} refused`);
      return simulate(wire);
    };
    const rpcError = await launchToken(sale, w.deps);
    expect(rpcError).toMatchObject({ status: "failed", kind: "rpc-error" });
    expect(w.rpc.sends).toHaveLength(0);
    expectNothingNamed(rpcError);

    const v = await launchWorld({ revealed: true });
    const other = await v.addRecordedSale("launch-2");
    fundFutureAddresses(v, other, rentFor(0));
    v.rpc.options.beforeSimulation = () => {
      v.chain.failReads = true;
    };
    const chainError = await launchToken(other, v.deps);
    expect(chainError).toMatchObject({ status: "failed", kind: "chain-error" });
    expect(v.rpc.sends).toHaveLength(0);
    expectNothingNamed(chainError);
  });

  test("a launch that reads back wrong: live, read-back-failed, with the checks that didn't hold", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3");
    w.env.tamperDlmmLaunch = (ledger, token) => {
      const at = address(token.pool);
      const data = Uint8Array.from(ledger.get(at)!.data);
      data.set(getAddressEncoder().encode(STRANGER), POOL_AT.creator);
      setData(ledger, at, data);
    };
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({
      status: "failed",
      kind: "read-back-failed",
      checks: ["pool-creator"],
    });
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    expect(w.clock.sleeps.filter((ms) => ms === 1_000)).toHaveLength(9);
    expectNothingNamed(outcome);
  });

  test("the close's follow-up: the launch on DLMM Pro, then the payouts, each depositor's floored share", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-4", { depositors: 3 });
    expect(await launchAndPayOut(sale, w.deps)).toEqual({
      launch: { status: "launched" },
      payout: { status: "complete", paid: 3 },
    });
    expect(await holdings(w, sale)).toEqual(
      await sharesOf(w, sale, BigInt(sale.launch.tokensBought))
    );
  });
});

// ---------------------------------------------------------------- the read-back of a DLMM Pro launch

/** Where dlmm/accounts.ts reads a Bench pool's fields: its header, then its access rule from byte 648. */
const POOL_AT = {
  creator: 136,
  feeStep: 185,
  dynamicFee: 216,
  partner: 280,
  initSqrtPrice: 344,
  sqrtPrice: 360,
  tickSpacing: 564,
  poolStatus: 566,
  partnerFeeBps: 568,
  poolType: 570,
  activationType: 573,
  collectFeeMode: 574,
  swapper: 648,
  adder: 680,
  remover: 712,
  openSlot: 744,
  curveSlot: 760,
  reached: 761,
  target: 768,
};
/** A tick array's one tick, after its 64-byte header. */
const TICK_AT = { sqrtPrice: 64, liquidityNet: 80, liquidityGross: 96 };
/** The recorded run's template. */
const RECORDED_TICK_SPACING = RECORDED.template.tickSpacing;
const RECORDED_TOP_TICK = RECORDED.template.topTick;
const RECORDED_FEE_STEP = RECORDED.template.feeSqrtPriceStepBps;
const RECORDED_FLOOR_SQRT_PRICE = BigInt(RECORDED.template.floorSqrtPrice);
/**
 * The least liquidity a launch leaves at the recorded template: the
 * supply's less the launch's guard, which a stranger can have bought
 * between the two steps.
 */
const LEAST_LAUNCH_LIQUIDITY = dlmmTokensLiquidity(
  dlmmRangeTemplate(RECORDED.template.floorTick, RECORDED.template.tickSpacing),
  TOTAL_SUPPLY - LAUNCH_GUARD_TOKENS
);
/** The fee schedule's step in a pool's 31 fee bytes. */
const decodeMarketCapStep = (data: Uint8Array) =>
  decodeMarketCapScheduler(data).sqrtPriceStepBps;
/** A position's header, then its first range. */
const POSITION_AT = {
  pool: 8,
  nftMint: 40,
  unlocked: 144,
  locked: 160,
  vesting: 176,
  tickUpper: 260,
};

/** Writes `value` into the account at `at`, from byte `offset` on. */
function writeAt(
  w: AnyWorld,
  at: Address,
  offset: number,
  value: ArrayLike<number>
) {
  const data = Uint8Array.from(w.chain.accounts.get(at)!.data);
  data.set(value, offset);
  setData(w.chain.accounts, at, data);
}
const keyBytes = (value: Address) => getAddressEncoder().encode(value);
const u128Bytes = (value: bigint) => getU128Encoder().encode(value);

/** Changes the token's DLMM Pro record. */
async function patchDlmmRecord(
  w: AnyWorld,
  sale: RecordedSale,
  change: Partial<DlmmPoolRecord>
) {
  const at = await dlmmRecordAddress(sale.mint);
  setData(
    w.chain.accounts,
    at,
    Uint8Array.from(
      getDlmmPoolEncoder().encode({
        ...getDlmmPoolDecoder().decode(w.chain.accounts.get(at)!.data),
        ...change,
      })
    )
  );
}

/**
 * Moves a launched token's pool to the address `pool`: the pool's account,
 * its two tick arrays to the addresses that follow from the new one, the
 * position (which names its pool), the token's DLMM Pro record with the
 * accounts that follow from the pool, and the launch record. The launch
 * then holds together as before, around another pool.
 */
async function moveLaunchToPool(
  w: AnyWorld,
  sale: RecordedSale,
  pool: Address
) {
  const { token } = sale;
  const move = (from: Address, to: Address) => {
    const account = w.chain.accounts.get(from)!;
    w.chain.accounts.delete(from);
    w.chain.set({ ...account, address: to });
  };
  const [reserveX, reserveY, oracle, tickArrayLower, tickArrayUpper] =
    await Promise.all([
      findDlmmReserveAddress({ mint: sale.mint, pool }),
      findDlmmReserveAddress({ mint: WSOL_MINT_ADDRESS, pool }),
      findDlmmOracleAddress(pool),
      findDlmmTickArrayAddress(
        pool,
        tickArrayIndexOf(RECORDED.template.floorTick, RECORDED_TICK_SPACING)
      ),
      findDlmmTickArrayAddress(
        pool,
        tickArrayIndexOf(RECORDED_TOP_TICK, RECORDED_TICK_SPACING)
      ),
    ]);
  move(address(token.pool), pool);
  move(address(token.floorTickArray), tickArrayLower);
  move(address(token.topTickArray), tickArrayUpper);
  // A tick array and a position name their pool right after their 8-byte tag.
  for (const at of [tickArrayLower, tickArrayUpper, address(token.position)])
    writeAt(w, at, POSITION_AT.pool, keyBytes(pool));
  await patchDlmmRecord(w, sale, {
    pool,
    reserveX,
    reserveY,
    oracle,
    tickArrayLower,
    tickArrayUpper,
  });
  patchRecord(w, sale, { pool });
}

/** The pool's, the floor tick's and the position's numbers as the real launch left them. */
const poolOf = (w: AnyWorld, sale: RecordedSale): DlmmPool =>
  decodeDlmmPool(w.chain.accounts.get(address(sale.token.pool))!.data);
const positionOf = (w: AnyWorld, sale: RecordedSale): DlmmPositionArray =>
  decodeDlmmPositionArray(
    w.chain.accounts.get(address(sale.token.position))!.data
  );

describe("verifyLaunch: the read-back of a DLMM Pro launch", () => {
  test("the made-up chain's wrong states are written where dlmm/accounts.ts reads them", async () => {
    const { w, sale } = await launchedSale();
    const pool = address(sale.token.pool);
    const lower = address(sale.token.floorTickArray);
    const position = address(sale.token.position);
    writeAt(w, pool, POOL_AT.creator, keyBytes(STRANGER));
    writeAt(w, pool, POOL_AT.partner, keyBytes(STRANGER));
    writeAt(w, pool, POOL_AT.swapper, keyBytes(STRANGER));
    writeAt(w, pool, POOL_AT.adder, keyBytes(STRANGER));
    writeAt(w, pool, POOL_AT.remover, keyBytes(STRANGER));
    writeAt(w, pool, POOL_AT.feeStep, getU32Encoder().encode(7));
    writeAt(w, pool, POOL_AT.initSqrtPrice, u128Bytes(11n));
    writeAt(w, pool, POOL_AT.sqrtPrice, u128Bytes(12n));
    writeAt(w, pool, POOL_AT.tickSpacing, getU16Encoder().encode(64));
    writeAt(w, pool, POOL_AT.poolStatus, getU16Encoder().encode(1));
    writeAt(w, pool, POOL_AT.partnerFeeBps, getU16Encoder().encode(21));
    writeAt(w, pool, POOL_AT.dynamicFee, [1]);
    writeAt(w, pool, POOL_AT.poolType, [2]);
    writeAt(w, pool, POOL_AT.activationType, [0]);
    writeAt(w, pool, POOL_AT.collectFeeMode, [0]);
    writeAt(w, pool, POOL_AT.openSlot, [2, 9]);
    writeAt(w, pool, POOL_AT.reached, [1]);
    writeAt(w, pool, POOL_AT.target, getU64Encoder().encode(13n));
    const read = poolOf(w, sale);
    expect({
      creator: read.creator,
      partner: read.poolPartner.partner,
      swapper: read.activation?.whitelistedSwap,
      adder: read.activation?.whitelistedAddLiquidity,
      remover: read.activation?.whitelistedRemoveLiquidity,
      feeStep: decodeMarketCapStep(read.feeConfig.baseFee.data),
      initSqrtPrice: read.initSqrtPrice,
      sqrtPrice: read.sqrtPrice,
      tickSpacing: read.tickSpacing,
      poolStatus: read.poolStatus,
      partnerFeeBps: read.partnerFeeBps,
      dynamicFee: read.feeConfig.dynamicFee.initialized,
      poolType: read.poolType,
      activationType: read.activationType,
      collectFeeMode: read.collectFeeMode,
      openSlot: [
        read.activation?.activations[0].activationMode,
        read.activation?.activations[0].data[0],
      ],
      // The second slot waits for a price whatever the first's mode.
      curveSlotMode: read.activation?.activations[1].activationMode,
      reached: read.activation?.activations[1].data[0],
      target: getU64Decoder().decode(read.activation!.activations[1].data, 7),
    }).toEqual({
      creator: STRANGER,
      partner: STRANGER,
      swapper: STRANGER,
      adder: STRANGER,
      remover: STRANGER,
      feeStep: 7,
      initSqrtPrice: 11n,
      sqrtPrice: 12n,
      tickSpacing: 64,
      poolStatus: 1,
      partnerFeeBps: 21,
      dynamicFee: 1,
      poolType: 2,
      activationType: 0,
      collectFeeMode: 0,
      openSlot: [2, 9],
      curveSlotMode: 1,
      reached: 1,
      target: 13n,
    });
    expect(POOL_AT.curveSlot).toBe(POOL_AT.openSlot + 16);
    writeAt(w, lower, TICK_AT.sqrtPrice, u128Bytes(14n));
    writeAt(w, lower, TICK_AT.liquidityNet, getI128Encoder().encode(-15n));
    writeAt(w, lower, TICK_AT.liquidityGross, u128Bytes(16n));
    const [tick] = decodeDlmmTickArray(w.chain.accounts.get(lower)!.data).ticks;
    expect([tick.sqrtPrice, tick.liquidityNet, tick.liquidityGross]).toEqual([
      14n,
      -15n,
      16n,
    ]);
    writeAt(w, position, POSITION_AT.pool, keyBytes(STRANGER));
    writeAt(w, position, POSITION_AT.nftMint, keyBytes(STRANGER));
    writeAt(w, position, POSITION_AT.unlocked, u128Bytes(17n));
    writeAt(w, position, POSITION_AT.locked, u128Bytes(18n));
    writeAt(w, position, POSITION_AT.vesting, u128Bytes(20n));
    writeAt(w, position, POSITION_AT.tickUpper, getI32Encoder().encode(19));
    const held = positionOf(w, sale);
    expect([
      held.pool,
      held.nftMint,
      held.slots[0].unlockedLiquidity,
      held.slots[0].permanentLockedLiquidity,
      held.slots[0].vestingLiquidity,
      held.slots[0].tickUpperId,
    ]).toEqual([STRANGER, STRANGER, 17n, 18n, 20n, 19]);
  });

  test("a DLMM Pro launch as the program and the real DLMM Pro leave it passes every check", async () => {
    for (const launch of ["launch-0", "launch-5", "launch-8"]) {
      const { w, sale } = await launchedSale(launch);
      expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
    }
  });

  /** One thing wrong, and the checks that must name it: exactly those. */
  const wrong: Array<
    [
      what: string,
      failed: DlmmLaunchCheck[],
      tamper: (w: AnyWorld, sale: RecordedSale) => void | Promise<void>,
    ]
  > = [
    [
      "the token state isn't live: what the presale was can't be told either",
      ["token-live", "tokens-bought", "pool-presale"],
      (w, sale) => patchState(w, sale, { phase: SalePhase.Closed }),
    ],
    [
      "the launch record names another pool",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { pool: STRANGER }),
    ],
    [
      "the launch record names another position",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { position: STRANGER }),
    ],
    [
      "the launch record names another mint",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { mint: STRANGER }),
    ],
    [
      "the launch record keeps another position NFT",
      ["launch-record"],
      (w, sale) =>
        patchRecord(w, sale, {
          positionNftMintBump: (w.record(sale)!.positionNftMintBump + 1) % 256,
        }),
    ],
    [
      "the launch record owes a restart",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { restartPending: true }),
    ],
    [
      "the token's DLMM Pro record names another oracle",
      ["dlmm-record"],
      (w, sale) => patchDlmmRecord(w, sale, { oracle: STRANGER }),
    ],
    [
      "the token's DLMM Pro record names another token account of the pool",
      ["dlmm-record"],
      (w, sale) => patchDlmmRecord(w, sale, { reserveX: STRANGER }),
    ],
    [
      "the token's DLMM Pro record keeps another price for its floor",
      ["dlmm-record"],
      async (w, sale) =>
        patchDlmmRecord(w, sale, {
          floorSqrtPrice: (await dlmmRecordOf(w, sale))!.floorSqrtPrice + 1n,
        }),
    ],
    [
      "the token's DLMM Pro record ends its range below the highest tick",
      ["dlmm-record"],
      (w, sale) =>
        patchDlmmRecord(w, sale, {
          topTick: RECORDED_TOP_TICK - RECORDED_TICK_SPACING,
        }),
    ],
    [
      "the token's DLMM Pro record names another account for the NFT",
      ["dlmm-record", "position-nft"],
      (w, sale) => patchDlmmRecord(w, sale, { positionNftAccount: STRANGER }),
    ],
    [
      "the token's DLMM Pro record names another tick array for the floor",
      ["dlmm-record", "pool", "pool-range", "pool-liquidity"],
      (w, sale) => patchDlmmRecord(w, sale, { tickArrayLower: STRANGER }),
    ],
    [
      "the token's DLMM Pro record names another position",
      [
        "launch-record",
        "dlmm-record",
        "pool",
        "position",
        "position-liquidity",
      ],
      (w, sale) => patchDlmmRecord(w, sale, { position: STRANGER }),
    ],
    [
      "there is no DLMM Pro record: nothing to compare with",
      [
        "launch-record",
        "dlmm-record",
        "pool",
        "pool-creator",
        "pool-closed",
        "pool-fee",
        "pool-range",
        "pool-liquidity",
        "position",
        "position-liquidity",
        "position-nft",
        "tokens-bought",
        "pool-presale",
      ],
      async (w, sale) =>
        void w.chain.accounts.delete(await dlmmRecordAddress(sale.mint)),
    ],
    [
      "nothing lives at the pool's address",
      [
        "pool",
        "pool-creator",
        "pool-closed",
        "pool-fee",
        "pool-range",
        "pool-presale",
      ],
      (w, sale) => void w.chain.accounts.delete(address(sale.token.pool)),
    ],
    [
      "the pool's account isn't DLMM Pro's",
      [
        "pool",
        "pool-creator",
        "pool-closed",
        "pool-fee",
        "pool-range",
        "pool-presale",
      ],
      (w, sale) =>
        w.chain.set({
          ...w.chain.accounts.get(address(sale.token.pool))!,
          owner: BENCH_PROGRAM_ADDRESS,
        }),
    ],
    [
      "someone else created the pool",
      ["pool-creator"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.creator,
          keyBytes(STRANGER)
        ),
    ],
    [
      "the pool names another partner than the program's PDA: not a pool through Bench's config",
      ["pool-creator"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.partner,
          keyBytes(STRANGER)
        ),
    ],
    [
      "the pool names no partner",
      ["pool-creator"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.partner,
          new Uint8Array(32)
        ),
    ],
    [
      "a partner's share of Meteora's cut is set, which Bench's config sets none of",
      ["pool-creator"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.partnerFeeBps,
          getU16Encoder().encode(1)
        ),
    ],
    [
      "a launch pool, where Meteora's cut is a fifth: not a pool through a config",
      ["pool-creator"],
      (w, sale) => writeAt(w, address(sale.token.pool), POOL_AT.poolType, [2]),
    ],
    [
      "a pool through a static config: not through Bench's dynamic config",
      ["pool-creator"],
      (w, sale) => writeAt(w, address(sale.token.pool), POOL_AT.poolType, [0]),
    ],
    [
      "the whole launch in another pool of the pair, through another config: not the pool through the config its record names, though everything follows from it",
      ["dlmm-record"],
      async (w, sale) =>
        moveLaunchToPool(
          w,
          sale,
          await findDlmmPoolAddress({
            config: STRANGER,
            mintA: sale.mint,
            mintB: WSOL_MINT_ADDRESS,
          })
        ),
    ],
    [
      "the whole launch in the pair's launch pool: not the pool through the config its record names",
      ["dlmm-record"],
      async (w, sale) =>
        moveLaunchToPool(
          w,
          sale,
          await findDlmmLaunchPoolAddress({
            mintA: sale.mint,
            mintB: WSOL_MINT_ADDRESS,
          })
        ),
    ],
    [
      "someone is named for swaps",
      ["pool-closed"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.swapper,
          keyBytes(STRANGER)
        ),
    ],
    [
      "someone else may add liquidity",
      ["pool-closed"],
      (w, sale) =>
        writeAt(w, address(sale.token.pool), POOL_AT.adder, keyBytes(STRANGER)),
    ],
    [
      "someone else may withdraw",
      ["pool-closed"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.remover,
          keyBytes(STRANGER)
        ),
    ],
    [
      "the target was reached: the pool is open to everyone",
      ["pool-closed"],
      (w, sale) => writeAt(w, address(sale.token.pool), POOL_AT.reached, [1]),
    ],
    [
      "another target",
      ["pool-closed"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.target,
          getU64Encoder().encode(
            poolOf(w, sale).activation!.target!.increaseBps - 1n
          )
        ),
    ],
    [
      "the slot that opens swaps carries something",
      ["pool-closed"],
      (w, sale) =>
        writeAt(w, address(sale.token.pool), POOL_AT.openSlot + 1, [9]),
    ],
    [
      "swaps open only from a time on",
      ["pool", "pool-closed"],
      (w, sale) => writeAt(w, address(sale.token.pool), POOL_AT.openSlot, [2]),
    ],
    [
      "the fee's step isn't the template's",
      ["pool", "pool-fee"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.feeStep,
          getU32Encoder().encode(RECORDED_FEE_STEP + 1)
        ),
    ],
    [
      "fees are taken in both tokens",
      ["pool", "pool-fee"],
      (w, sale) =>
        writeAt(w, address(sale.token.pool), POOL_AT.collectFeeMode, [0]),
    ],
    [
      "a fee for volatility on top",
      ["pool", "pool-fee"],
      (w, sale) =>
        writeAt(w, address(sale.token.pool), POOL_AT.dynamicFee, [1]),
    ],
    [
      "times counted in slots, not seconds",
      ["pool", "pool-fee"],
      (w, sale) =>
        writeAt(w, address(sale.token.pool), POOL_AT.activationType, [0]),
    ],
    [
      "the pool starts above the floor's price",
      ["pool", "pool-range"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.initSqrtPrice,
          u128Bytes(RECORDED_FLOOR_SQRT_PRICE + 1n)
        ),
    ],
    [
      "another tick spacing",
      ["pool", "pool-range"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.tickSpacing,
          getU16Encoder().encode(64)
        ),
    ],
    [
      "the floor's price in its tick array isn't DLMM Pro's",
      ["pool", "pool-range"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.floorTickArray),
          TICK_AT.sqrtPrice,
          u128Bytes(RECORDED_FLOOR_SQRT_PRICE + 1n)
        ),
    ],
    [
      // One unit less is a launch's too: the launch's guard can cost it
      // (dlmm/launch-template.ts: isDlmmLaunchLiquidity).
      "the range holds less than any launch leaves",
      ["pool", "pool-liquidity"],
      (w, sale) => {
        const less = LEAST_LAUNCH_LIQUIDITY - 1n;
        const lower = address(sale.token.floorTickArray);
        const upper = address(sale.token.topTickArray);
        writeAt(w, lower, TICK_AT.liquidityGross, u128Bytes(less));
        writeAt(w, lower, TICK_AT.liquidityNet, getI128Encoder().encode(less));
        writeAt(w, upper, TICK_AT.liquidityGross, u128Bytes(less));
        writeAt(w, upper, TICK_AT.liquidityNet, getI128Encoder().encode(-less));
      },
    ],
    [
      "swaps are switched off",
      ["pool"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.poolStatus,
          getU16Encoder().encode(1)
        ),
    ],
    [
      "the price below the floor",
      ["pool", "pool-presale"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.sqrtPrice,
          u128Bytes(RECORDED_FLOOR_SQRT_PRICE - 1n)
        ),
    ],
    [
      "the price on the floor, as before the sale's buy",
      ["pool-presale"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.pool),
          POOL_AT.sqrtPrice,
          u128Bytes(RECORDED_FLOOR_SQRT_PRICE)
        ),
    ],
    [
      "nothing lives at the position's address",
      ["pool", "position", "position-liquidity"],
      (w, sale) => void w.chain.accounts.delete(address(sale.token.position)),
    ],
    [
      "the position is another pool's",
      ["pool", "position"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.position),
          POSITION_AT.pool,
          keyBytes(STRANGER)
        ),
    ],
    [
      "the position hangs on another NFT",
      ["position"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.position),
          POSITION_AT.nftMint,
          keyBytes(STRANGER)
        ),
    ],
    [
      "the position's liquidity is locked",
      ["position-liquidity"],
      (w, sale) => {
        const at = address(sale.token.position);
        const held = positionOf(w, sale).slots[0].unlockedLiquidity;
        writeAt(w, at, POSITION_AT.unlocked, u128Bytes(0n));
        writeAt(w, at, POSITION_AT.locked, u128Bytes(held));
      },
    ],
    [
      "a base unit of liquidity locked in the position besides: the pull reads unlocked liquidity only",
      ["pool", "position-liquidity"],
      (w, sale) =>
        writeAt(w, address(sale.token.position), POSITION_AT.locked, [1]),
    ],
    [
      "a base unit of liquidity vesting in the position besides",
      ["pool", "position-liquidity"],
      (w, sale) =>
        writeAt(w, address(sale.token.position), POSITION_AT.vesting, [1]),
    ],
    [
      "the position holds less than any launch leaves",
      ["pool", "position-liquidity"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.position),
          POSITION_AT.unlocked,
          u128Bytes(LEAST_LAUNCH_LIQUIDITY - 1n)
        ),
    ],
    [
      // A launch's liquidity, the guard's unit short of the whole supply's,
      // that isn't the range's own; at this sale's size its curve gives the
      // same tokens.
      "the position holds a unit less than the range",
      ["pool"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.position),
          POSITION_AT.unlocked,
          u128Bytes(positionOf(w, sale).slots[0].unlockedLiquidity - 1n)
        ),
    ],
    [
      "the position's range ends below the top",
      ["pool", "position-liquidity"],
      (w, sale) =>
        writeAt(
          w,
          address(sale.token.position),
          POSITION_AT.tickUpper,
          getI32Encoder().encode(RECORDED_TOP_TICK - RECORDED_TICK_SPACING)
        ),
    ],
    [
      "a second range of the position holds liquidity",
      ["pool", "position-liquidity"],
      (w, sale) => {
        const at = address(sale.token.position);
        const data = w.chain.accounts.get(at)!.data;
        const second = new Uint8Array(128);
        second.set(u128Bytes(1n), 0);
        const longer = new Uint8Array(data.length + 128);
        longer.set(data);
        longer.set(second, data.length);
        setData(w.chain.accounts, at, longer);
      },
    ],
    [
      "the position's NFT belongs to someone else",
      ["position-nft"],
      (w, sale) =>
        patchTokenAccount(w, address(sale.token.positionNftAccount), {
          owner: STRANGER,
        }),
    ],
    [
      "the NFT account is empty",
      ["position-nft"],
      (w, sale) =>
        patchTokenAccount(w, address(sale.token.positionNftAccount), {
          amount: 0n,
        }),
    ],
    [
      "the NFT account holds another mint",
      ["position-nft"],
      (w, sale) =>
        patchTokenAccount(w, address(sale.token.positionNftAccount), {
          mint: STRANGER,
        }),
    ],
    [
      "the NFT account isn't Token-2022's",
      ["position-nft"],
      (w, sale) =>
        w.chain.set({
          ...w.chain.accounts.get(address(sale.token.positionNftAccount))!,
          owner: TOKEN_PROGRAM_ADDRESS,
        }),
    ],
    [
      "there is no NFT account",
      ["position-nft"],
      (w, sale) => {
        w.chain.accounts.delete(address(sale.token.positionNftAccount));
      },
    ],
    [
      "the presale bought a base unit more than the curve gives",
      ["tokens-bought"],
      (w, sale) =>
        patchRecord(w, sale, {
          tokensBought: BigInt(sale.launch.tokensBought) + 1n,
        }),
    ],
    [
      "the presale bought a base unit less than the curve gives",
      ["tokens-bought"],
      (w, sale) =>
        patchRecord(w, sale, {
          tokensBought: BigInt(sale.launch.tokensBought) - 1n,
        }),
    ],
  ];
  for (const [what, failed, tamper] of wrong) {
    test(`${what}: ${failed.join(", ")}`, async () => {
      const { w, sale } = await launchedSale();
      await tamper(w, sale);
      expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
        ok: false,
        failed,
      });
    });
  }

  test("every DLMM Pro check has a case above that fails it alone or with the checks that read the same account", () => {
    const named = new Set(wrong.flatMap(([, failed]) => failed));
    const all: DlmmLaunchCheck[] = [
      "token-live",
      "launch-record",
      "dlmm-record",
      "pool",
      "pool-creator",
      "pool-closed",
      "pool-fee",
      "pool-range",
      "pool-liquidity",
      "position",
      "position-liquidity",
      "position-nft",
      "tokens-bought",
      "pool-presale",
    ];
    expect([...named].sort()).toEqual([...all].sort());
  });

  test("a buy right after the launch, and SOL sent to the pool's SOL account, don't fail it: the price isn't compared, and the SOL comes from the curve", async () => {
    const { w, sale } = await launchedSale();
    const pool = poolOf(w, sale);
    writeAt(
      w,
      address(sale.token.pool),
      POOL_AT.sqrtPrice,
      u128Bytes(pool.sqrtPrice + (pool.sqrtPrice - RECORDED_FLOOR_SQRT_PRICE))
    );
    patchTokenAccount(w, address(sale.token.reserveY), {
      amount: 1_000n * SOL,
    });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
  });

  test("the owner and the mint must be this token's", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3");
    const other = await w.addRecordedSale("launch-1");
    for (const launched of [sale, other])
      expect(await launchToken(launched, w.deps)).toEqual({
        status: "launched",
      });
    // Another live token's mint under this owner: that token's launch, under
    // another owner's token state.
    const mixed = await verifyLaunch(w.chain.reader, {
      owner: sale.owner,
      mint: other.mint,
    });
    expect(mixed.ok).toBe(false);
    if (!mixed.ok) expect(mixed.failed).toContain("token-live");
    // A wallet without a token.
    const none = await verifyLaunch(w.chain.reader, {
      owner: STRANGER,
      mint: sale.mint,
    });
    expect(none.ok).toBe(false);
    // Every check that reads the owner's token state: the pool's creator,
    // its access rule and the position's NFT are the token state's, and the
    // DLMM Pro record names accounts that follow from it.
    if (!none.ok)
      expect(none.failed).toEqual([
        "token-live",
        "dlmm-record",
        "pool-creator",
        "pool-closed",
        "position-nft",
        "tokens-bought",
        "pool-presale",
      ]);
  });

  test("a launch record that names an AMM this app has no code for fails launch-record alone", async () => {
    const { w, sale } = await launchedSale();
    patchRecord(w, sale, { amm: 7 });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
      ok: false,
      failed: ["launch-record"],
    });
  });

  test("the result names checks, never an address; an unreadable chain throws", async () => {
    const { w, sale } = await launchedSale();
    w.chain.accounts.delete(address(sale.token.pool));
    patchRecord(w, sale, { position: STRANGER });
    expectNothingNamed(await verifyLaunch(w.chain.reader, sale));
    w.chain.failReads = true;
    await expect(verifyLaunch(w.chain.reader, sale)).rejects.toThrow(
      "RPC is down"
    );
  });
});

describe("simulateLaunch on DLMM Pro", () => {
  test("both steps together, signed and simulated, never sent", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    // The fill of its one order between the steps.
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: DLMM_CREATE_POOL_UNITS + DLMM_LAUNCH_UNITS + fillUnits(1),
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
  });

  test("too many calls together: ok in two transactions when the pool's creation passes alone (the launch can't be simulated before it has landed)", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    fundFutureAddresses(w, sale, rentFor(0));
    // The pool's creation alone, its nine addresses funded below their
    // rent: two calls more for each.
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: DLMM_CREATE_POOL_UNITS + 18n * DLMM_UNITS_PER_EXTRA_CALL,
      transactions: 2,
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
    ]);
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("after a first step that ran: the launch alone", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    await strangersFirstStep(w, sale);
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: DLMM_LAUNCH_UNITS + fillUnits(1),
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([["dlmm-launch"]]);
  });

  test("not ok: refused for another reason, its first step refused alone, or settings not ready", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    w.rpc.options.simulationError = () => ({
      InstructionError: [1, { Custom: 6057 }],
    });
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: false,
      unitsConsumed: 1_000n,
    });
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.length === 1
        ? { InstructionError: [0, "refused"] }
        : null;
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: false,
      unitsConsumed: 1_000n,
    });
    w.rpc.options.simulationError = undefined;
    await w.setDlmmSettings(null);
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: false,
      unitsConsumed: null,
    });
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("held by Meteora's switch: paused, not simulated; switched on again, simulated as any other", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-1");
    setMeteorasSwitch(w, groupsOff(DLMM_ACTION_GROUP.swap));
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: false,
      unitsConsumed: null,
      paused: true,
    });
    expect(w.rpc.simulations).toHaveLength(0);
    setMeteorasSwitch(w, 0n);
    expect(await simulateLaunch(sale, w.deps)).toMatchObject({ ok: true });
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("not ok either: someone else's pool at the token's address, which isn't simulated at all, and a pool's creation that makes too many calls by itself", async () => {
    const w = await launchWorld({ revealed: true });
    const taken = await w.addRecordedSale("launch-1");
    takePoolAddress(w, taken);
    expect(await simulateLaunch(taken, w.deps)).toEqual({
      ok: false,
      unitsConsumed: null,
    });
    expect(w.rpc.simulations).toHaveLength(0);

    // Too many together, and the pool's creation alone as well: not a
    // launch in two transactions.
    const v = await launchWorld({ revealed: true });
    const sale = await v.addRecordedSale("launch-2");
    v.env.extraFirstStepCalls = 33;
    expect(await simulateLaunch(sale, v.deps)).toMatchObject({ ok: false });
    expect(stepsOf(v.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    fundFutureAddresses(v, sale, rentFor(0));
    v.env.extraFirstStepCalls = 0;
    v.rpc.options.beforeSimulation = (sent) => {
      if (sent.instructions.length === 1) v.env.extraFirstStepCalls = 15;
    };
    expect(await simulateLaunch(sale, v.deps)).toMatchObject({ ok: false });
    expect(v.rpc.sends).toHaveLength(0);
  });
});

describe("settleSales on DLMM Pro", () => {
  test("a run launches on DLMM Pro, the older close first, finishes a launch whose first step ran alone, and pays everyone out", async () => {
    const w = await launchWorld();
    const fresh = await w.addRecordedSale("launch-1", { depositors: 2 });
    const started = await w.addRecordedSale("launch-2", {
      depositors: 3,
      closedAt: CLOSED_AT - 100n,
    });
    await strangersFirstStep(w, started);
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      closedSales: 2,
      launched: 2,
      launchFailures: {},
      payoutsComplete: 2,
      ticketsPaid: 5,
    });
    expect(stepsOf(w.rpc.landed.filter((sent) => !isPayout(sent)))).toEqual([
      ["dlmm-launch"],
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    for (const sale of [fresh, started])
      expect(await holdings(w, sale)).toEqual(
        await sharesOf(w, sale, BigInt(sale.launch.tokensBought))
      );
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 2, already live 0, failed 0"
    );
    expectCountsOnly(j.lines);
  });

  test("sales Meteora's switch holds wait in every run: counted apart, nothing sent for them, no problem; a dry run counts them as paused; switched on again, they launch and are paid", async () => {
    const w = await launchWorld();
    const first = await w.addRecordedSale("launch-1", { depositors: 2 });
    const second = await w.addRecordedSale("launch-2", { depositors: 3 });
    setMeteorasSwitch(w, groupsOff(DLMM_ACTION_GROUP.swap));
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: true,
      closedSales: 2,
      launched: 0,
      launchesPaused: 2,
      launchFailures: {},
    });
    expect(report.stopped).toBeUndefined();
    expect(launchesIn(w.rpc.sends)).toHaveLength(0);
    expect(launchesIn(w.rpc.simulations)).toHaveLength(0);
    expect(w.phaseOf(first)).toBe(SalePhase.Closed);
    expect(w.phaseOf(second)).toBe(SalePhase.Closed);
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 0, already live 0, failed 0"
    );
    expect(j.lines).toContain(
      "[settle-sales] launches Meteora's switch holds: 2; they wait"
    );
    expectCountsOnly(j.lines);

    const dry = job(w);
    expect(await dry.run({ mode: "dry-run" })).toMatchObject({
      ok: true,
      simulations: { ok: 0, failed: 0, beforeTheFill: 0, paused: 2 },
    });
    expect(dry.lines).toContain(
      "[settle-sales] launches Meteora's switch holds, not simulated: 2; they wait"
    );

    setMeteorasSwitch(w, 0n);
    const again = job(w);
    expect(await again.run(RUN)).toMatchObject({
      ok: true,
      launched: 2,
      launchesPaused: 0,
      payoutsComplete: 2,
      ticketsPaid: 5,
    });
    expect(w.phaseOf(first)).toBe(SalePhase.Live);
    expect(w.phaseOf(second)).toBe(SalePhase.Live);
  });

  test("a sale whose pool someone else took is counted as pool-taken in every run, with nothing sent for it; the others launch and are paid", async () => {
    const w = await launchWorld();
    const taken = await w.addRecordedSale("launch-1", {
      depositors: 2,
      closedAt: CLOSED_AT - 100n,
    });
    const fine = await w.addRecordedSale("launch-2", { depositors: 3 });
    takePoolAddress(w, taken);
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      closedSales: 2,
      launched: 1,
      launchFailures: { "pool-taken": 1 },
      payoutsComplete: 1,
      ticketsPaid: 3,
    });
    // Its own matter: the job went on to the next sale, and to its end.
    expect(report.stopped).toBeUndefined();
    expect(w.phaseOf(taken)).toBe(SalePhase.Closed);
    expect(w.phaseOf(fine)).toBe(SalePhase.Live);
    expect(stepsOf(w.rpc.sends.filter((sent) => !isPayout(sent)))).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 1, already live 0, failed 1"
    );
    expect(j.lines).toContain("[settle-sales] launch failed: pool-taken 1");
    expectCountsOnly(j.lines);

    // The next run names it again, and neither simulates nor sends anything.
    const [sends, simulations] = [w.rpc.sends.length, w.rpc.simulations.length];
    const again = job(w);
    expect(await again.run(RUN)).toMatchObject({
      ok: false,
      closedSales: 1,
      launched: 0,
      launchFailures: { "pool-taken": 1 },
      spentLamports: 0n,
    });
    expect(again.lines).toContain("[settle-sales] launch failed: pool-taken 1");
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.rpc.simulations).toHaveLength(simulations);

    // A dry run counts it as a launch that wouldn't go through, and isn't ok.
    const dry = job(w);
    expect(await dry.run({ mode: "dry-run" })).toMatchObject({
      ok: false,
      simulations: { ok: 0, failed: 1 },
    });
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("a pool's creation that makes too many calls is counted as too-many-calls for each sale it stops, with nothing sent; a sale it doesn't stop launches", async () => {
    // A first step that makes fifteen calls more: 65 of 64 where SOL was
    // sent to the pool's future addresses, 47 where none was.
    const w = await launchWorld();
    w.env.extraFirstStepCalls = 15;
    const funded = await w.addRecordedSale("launch-1", {
      closedAt: CLOSED_AT - 100n,
    });
    fundFutureAddresses(w, funded, rentFor(0));
    const untouched = await w.addRecordedSale("launch-2");
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      closedSales: 2,
      launched: 1,
      launchFailures: { "too-many-calls": 1 },
    });
    expect(report.stopped).toBeUndefined();
    expect(w.phaseOf(funded)).toBe(SalePhase.Closed);
    expect(w.phaseOf(untouched)).toBe(SalePhase.Live);
    // 47 and 18 are 65 as well: the untouched sale's steps went one after
    // the other. Of the funded sale's nothing was sent, its fill's
    // preparation neither (which `stepsOf` would leave out): in the first
    // 12 hours after a close the pool's creation is simulated before any
    // reveal (the verification round's N-08).
    expect(stepsOf(w.rpc.sends.filter((sent) => !isPayout(sent)))).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(
      readBookAt(
        w.chain.accounts,
        (await fillAddressesOf(funded.mint, CLOSED_AT - 100n)).book
      )
    ).toBeNull();
    expect(j.lines).toContain("[settle-sales] launch failed: too-many-calls 1");
    expectCountsOnly(j.lines);

    // A dry run: the one doesn't go through, the other takes two
    // transactions. Their books are revealed already: before that a dry run
    // simulates only the pool's creation.
    const v = await launchWorld({ revealed: true });
    v.env.extraFirstStepCalls = 15;
    fundFutureAddresses(
      v,
      await v.addRecordedSale("launch-1", { closedAt: CLOSED_AT - 100n }),
      rentFor(0)
    );
    await v.addRecordedSale("launch-2");
    const dry = job(v);
    expect(await dry.run({ mode: "dry-run" })).toMatchObject({
      ok: false,
      simulations: { ok: 1, failed: 1 },
    });
    expect(dry.lines).toContain(
      "[settle-sales] launches that take two transactions (the pool first, then the launch): 1"
    );
    expect(v.rpc.sends).toHaveLength(0);
  });

  test("a dry run: DLMM Pro's reserve in the cost, which launches take two transactions, and what bench_payer must hold for one", async () => {
    const w = await launchWorld({ revealed: true });
    await w.addRecordedSale("launch-1");
    const inTwo = await w.addRecordedSale("launch-2", {
      closedAt: CLOSED_AT - 100n,
    });
    fundFutureAddresses(w, inTwo, rentFor(0));
    const j = job(w);
    const report = await j.run({ mode: "dry-run" });
    expect(w.rpc.sends).toHaveLength(0);
    expect(report).toMatchObject({
      ok: true,
      simulations: { ok: 2, failed: 0, beforeTheFill: 0, paused: 0 },
      // Each fill's preparation counted in full, though the books are open.
      estimatedLamports:
        2n * DLMM_LAUNCH_RESERVE_LAMPORTS +
        2n * (await fillPreparationLamports(1, w.chain.reader)) +
        2n * PAYOUT_BATCH_COST_LAMPORTS,
    });
    expect(j.lines).toContain(
      "[settle-sales] launch simulations: ok 2, failed 0"
    );
    expect(j.lines).toContain(
      "[settle-sales] launches that take two transactions (the pool first, then the launch): 1"
    );
    expectCountsOnly(j.lines);

    // A lamport short of what a launch must have.
    const poor = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    await poor.addRecordedSale("launch-1");
    const k = job(poor);
    const short = await k.run({ mode: "dry-run" });
    expect(short).toMatchObject({
      ok: false,
      simulations: { ok: 1, failed: 0 },
    });
    expect(short.estimatedLamports! < DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(
      true
    );
    expect(k.lines.at(-1)).toBe(
      "[settle-sales] bench_payer's balance doesn't cover it"
    );
  });
});

// ---------------------------------------------------------------- the fill (step 15)

/** A recorded token's sale split into `deposits`, which needn't add up to its recorded sale (the fill's total must). */
async function recordedTokenSale(
  w: AnyWorld,
  name: string,
  deposits: bigint[],
  closedAt: bigint = CLOSED_AT
): Promise<RecordedSale> {
  const token = recordedToken(name);
  const sale = await w.addSale(deposits, SalePhase.Closed, closedAt, {
    owner: address(token.owner),
    mint: address(token.mint),
  });
  return { ...sale, token, launch: recordedLaunch(name) };
}

/** Seals ticket `index` of `sale` with `level` and `secret`, as a deposit with a level leaves it; the seal. */
async function sealTicket(
  w: AnyWorld,
  sale: BenchSale,
  index: number,
  level: bigint,
  secret: Uint8Array
): Promise<Uint8Array> {
  const at = sale.tickets[index];
  const ticket = readTicketAt(w.chain.accounts, at)!;
  const seal = await sealOf(sale.mint, ticket.depositor, level, secret);
  setData(
    w.chain.accounts,
    at,
    Uint8Array.from(getTicketEncoder().encode({ ...ticket, seal }))
  );
  return seal;
}

/** The levels Bench keeps, as trust-levels.ts gives them, with what was asked and what was forgotten. */
function keptLevels(
  kept: { seal: Uint8Array; level: bigint; secret: Uint8Array }[]
) {
  const asked: string[][] = [];
  const forgotten: Address[] = [];
  return {
    asked,
    forgotten,
    deps: {
      levels: async (_mint: Address, seals: readonly string[]) => {
        asked.push([...seals]);
        return new Map(
          kept
            .filter((entry) => seals.includes(toHex(entry.seal)))
            .map((entry) => [
              toHex(entry.seal),
              { level: entry.level, secret: entry.secret },
            ])
        );
      },
      forgetLevels: async (mint: Address) => {
        forgotten.push(mint);
      },
    },
  };
}

/** Each of `orders`' tokens of `bought`, as the fill gives them at the token's floor price. */
function fillShares(
  w: AnyWorld,
  floorSqrtPrice: bigint,
  orders: { amount: bigint; level: bigint }[],
  bought: bigint
) {
  const fill = fillOrders(orders, floorSqrtPrice);
  return {
    fill,
    tokens: fill.weights.map((weight) =>
      tokensOf(weight, bought, fill.totalWeight)
    ),
  };
}

const lamportsOf = (w: AnyWorld, at: Address) =>
  w.chain.accounts.get(at)?.lamports ?? 0n;

/**
 * Three orders of the recorded run (launch-3): one without a limit, and two
 * that stop at the same level, each with a refund: 1,000 lamports for an
 * emptied wallet (it can't take them), 0.1 SOL for a wallet with SOL.
 * Neither of the two can take tokens: one's account is gone, the other's
 * has a delegate. After the launch and the payout, the emptied wallet's
 * refund waits beside its tokens (`small`); the other's was paid, and only
 * its tokens wait (`large`).
 */
async function besideARefund() {
  const w = await launchWorld();
  const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
  const level = (presale / 15n) * 3n;
  // Two orders that stop at `level`, a third of it each beside the order
  // without a limit, with a refund each: 1,000 lamports for an emptied
  // wallet (it can't take them), 0.1 SOL for a wallet with SOL. The fill
  // buys the recorded sale.
  const sale = await recordedTokenSale(w, "launch-3", [
    presale - (2n * level) / 3n,
    level / 3n + 1_000n,
    level / 3n + SOL / 10n,
  ]);
  const sealed = [];
  for (const [index, secret] of [
    [1, new Uint8Array(32).fill(5)],
    [2, new Uint8Array(32).fill(6)],
  ] as const)
    sealed.push({
      seal: await sealTicket(w, sale, index, level, secret),
      level,
      secret,
    });
  const deps = { ...w.deps, ...keptLevels(sealed).deps };
  credit(w.chain.accounts, sale.depositors[2], SOL);
  // Neither of the two can take tokens: one's account is gone, the
  // other's has a delegate.
  spoil(
    w,
    await ataOf(sale.depositors[1], sale.mint),
    "missing",
    sale.depositors[1],
    sale.mint
  );
  spoil(
    w,
    await ataOf(sale.depositors[2], sale.mint),
    "delegate",
    sale.depositors[2],
    sale.mint
  );
  expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
  expect(await payOutToken(sale, deps)).toEqual({
    status: "complete",
    paid: 3,
  });
  const [, small, large] = sale.tickets.map((at) =>
    readTicketAt(w.chain.accounts, at)
  );
  // The emptied wallet's refund waits beside its tokens; the other was paid.
  expect(small!.amount).toBe(1_000n);
  expect(tokensWaitingIn(small!.seal)! > 0n).toBe(true);
  expect(large!.amount).toBe(0n);
  expect(tokensWaitingIn(large!.seal)! > 0n).toBe(true);
  expect(lamportsOf(w, sale.depositors[1])).toBe(0n);
  expect(lamportsOf(w, sale.depositors[2])).toBe(SOL + SOL / 10n);
  expect(w.record(sale)!.unpaidTickets).toBe(0);
  return { w, sale, deps, small: small!, large: large! };
}

describe("the fill before the launch (step 15)", () => {
  test("what preparing a fill takes: the book's opening in steps of 10,240 bytes, four a transaction, the reveals 40 a transaction, and the fills of a book too large for the launch's", async () => {
    expect(fillTransactions(1)).toBe(2);
    expect(fillTransactions(40)).toBe(2);
    expect(fillTransactions(41)).toBe(3);
    // 27,656 bytes: three steps, one transaction; eight of reveals.
    expect(fillTransactions(300)).toBe(9);
    // One more: filled apart, 400 a transaction.
    expect(fillTransactions(301)).toBe(10);
    // 920,056 bytes: 90 steps in 23 transactions; 250 of reveals, 25 fills.
    expect(fillTransactions(10_000)).toBe(298);
    const w = await launchWorld();
    expect(await fillPreparationLamports(3, w.chain.reader)).toBe(
      FILL_BOOK_RENT +
        rentFor(ordersSizeOf(3)) +
        2n * (LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.maxLamports)
    );
  });

  test("the levels Bench kept: each order revealed with its own; one whose level the sale reaches stops there, gets its tokens and the rest back in SOL", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    // Two orders share the sale's first 0.2 SOL; then the small one's level
    // is reached and it stops with 0.1 SOL, and the big one buys the rest
    // alone: the fill's total is the recorded sale.
    const level = presale / 5n;
    const sale = await recordedTokenSale(w, "launch-3", [
      presale - level / 2n,
      (3n * level) / 2n,
    ]);
    const secret = new Uint8Array(32).fill(7);
    const seal = await sealTicket(w, sale, 1, level, secret);
    const kept = keptLevels([{ seal, level, secret }]);
    const deps = { ...w.deps, ...kept.deps };

    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
    // Bench was asked for the sealed order's level only: the other has no
    // seal (from before levels), and goes in without a limit.
    expect(kept.asked).toEqual([[toHex(seal)]]);
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    const book = readBookAt(w.chain.accounts, at.book)!;
    expect(book).toMatchObject({
      phase: FillPhase.Launched,
      count: 2,
      total: presale,
      refunds: level,
    });
    // The launch bought with the fill's total; the rest waits in the book.
    expect(w.record(sale)!.filledTotal).toBe(presale);
    expect(readState(w.chain.accounts, sale.state)!.presaleTotal).toBe(
      presale + level
    );
    expect(lamportsOf(w, at.book)).toBe(FILL_BOOK_RENT + level);

    const small = sale.depositors[1];
    expect(await payOutToken(sale, deps)).toEqual({
      status: "complete",
      paid: 2,
    });
    const floor = (await dlmmRecordOf(w, sale))!.floorSqrtPrice;
    const { fill, tokens } = fillShares(
      w,
      floor,
      [
        { amount: presale - level / 2n, level: NO_LIMIT_LEVEL },
        { amount: (3n * level) / 2n, level },
      ],
      w.record(sale)!.tokensBought
    );
    expect(fill.fills).toEqual([presale - level / 2n, level / 2n]);
    expect(await holdings(w, sale)).toEqual(tokens);
    // The small order bought early, at the curve's lower prices.
    expect(
      (tokens[1] * (presale - level / 2n)) / (level / 2n) > tokens[0]
    ).toBe(true);
    // Its refund in its wallet; the book and its orders closed; the levels
    // Bench kept for the token forgotten.
    expect(lamportsOf(w, small)).toBe(level);
    expect(w.chain.accounts.has(at.book)).toBe(false);
    expect(w.chain.accounts.has(at.orders)).toBe(false);
    expect(kept.forgotten).toEqual([sale.mint]);
  });

  test("an order whose level Bench doesn't hold holds the fill, before the deadline and after it (the verification round's N-13 and N-14): only a person naming its ticket lets the fill go on without it, and the order gets its SOL back whole", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const sale = await recordedTokenSale(w, "launch-3", [presale, SOL / 4n]);
    await sealTicket(w, sale, 1, SOL, new Uint8Array(32).fill(9));
    const kept = keptLevels([]);
    const deps = { ...w.deps, ...kept.deps };
    const held = {
      status: "failed",
      kind: "levels-missing",
      revealHeld: true,
      fill: true,
      held: { unlanded: 0, missing: 1, spoiled: 0, unlisted: 0 },
    } as const;

    expect(await launchToken(sale, deps)).toEqual(held);
    // The other order went in; nothing of the launch.
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    // Asked again before the deadline: held, nothing more sent.
    const sends = w.rpc.sends.length;
    w.env.now = CLOSED_AT + REVEAL_DEADLINE - 1n;
    expect(await launchToken(sale, deps)).toEqual(held);
    expect(w.rpc.sends).toHaveLength(sends);
    expectNothingNamed(await launchToken(sale, deps));

    // From the deadline: still held, every run.
    w.env.now = CLOSED_AT + REVEAL_DEADLINE;
    expect(await launchToken(sale, deps)).toEqual(held);
    // A person names another ticket: held. Its own ticket: it fills without it.
    expect(
      await launchToken(sale, { ...deps, goAhead: new Set([sale.tickets[0]]) })
    ).toEqual(held);
    expect(
      await launchToken(sale, { ...deps, goAhead: new Set([sale.tickets[1]]) })
    ).toEqual({ status: "launched" });
    expect(fillStepsOf(w.rpc.landed.slice(2))).toEqual([
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
    expect(w.record(sale)!.filledTotal).toBe(presale);

    expect(await payOutToken(sale, deps)).toEqual({
      status: "complete",
      paid: 2,
    });
    const [payout] = w.rpc.landed.filter(isPayout);
    // The payout alone; the order nobody revealed gets no tokens, and its
    // token account (opened by its deposit) stays empty.
    expect(payout.instructions.map((instruction) => instruction.kind)).toEqual([
      "payout",
    ]);
    const holding = await holdings(w, sale);
    const bought = w.record(sale)!.tokensBought;
    expect(holding[1]).toBe(0n);
    expect(bought - holding[0]! < 1n).toBe(true);
    expect(lamportsOf(w, sale.depositors[1])).toBe(SOL / 4n);
  });

  test("an order its buyer revealed themselves: the launch goes on without waiting for the deadline", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const level = presale / 5n;
    const sale = await recordedTokenSale(w, "launch-3", [
      presale - level / 2n,
      level,
    ]);
    const secret = new Uint8Array(32).fill(3);
    await sealTicket(w, sale, 1, level, secret);
    const deps = { ...w.deps, ...keptLevels([]).deps };
    expect(await launchToken(sale, deps)).toMatchObject({
      status: "failed",
      kind: "levels-missing",
      revealHeld: true,
    });
    // The buyer sends their own reveal.
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    await runRevealOrders(
      w.chain.accounts,
      [sale.state, at.book, at.orders, sale.tickets[1]],
      Uint8Array.from(
        getRevealOrdersInstructionDataEncoder().encode({
          levels: [level],
          secrets: [secret],
        })
      ),
      w.env
    );
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(w.record(sale)!.filledTotal).toBe(presale);
  });

  /**
   * A sale of two orders, the second sealed, with Bench's level store in
   * memory (trust-levels.ts) holding its check value and the order's level,
   * unless a test says otherwise.
   */
  async function storedSale(
    options: { check?: boolean; level?: boolean } = {}
  ) {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const level = presale / 5n;
    const sale = await recordedTokenSale(w, "launch-3", [
      presale - level / 2n,
      (3n * level) / 2n,
    ]);
    const secret = new Uint8Array(32).fill(7);
    const seal = await sealTicket(w, sale, 1, level, secret);
    const store = createMemoryTrustLevels();
    const payer = w.deps.sender.benchPayer.address;
    if (options.check ?? true) await store.writeCheck(payer);
    if (options.level ?? true)
      await store.store({ mint: sale.mint, seal, level, secret, typed: null });
    const deps: LauncherDependencies = {
      ...w.deps,
      levels: (mint, seals) => store.forSeals(mint, seals),
      checkLevels: () => store.readCheck(payer),
    };
    /** Puts another row's sealed value in `seal`'s row: as a server with another key reads it, it doesn't open. */
    const spoil = async (at: string) => {
      const other = createMemoryTrustLevels();
      await other.store({
        mint: sale.mint,
        seal: new Uint8Array(32).fill(1),
        level,
        secret,
        typed: null,
      });
      store.rows.get(at)!.levelCiphertext = [
        ...other.rows.values(),
      ][0].levelCiphertext;
    };
    return { w, sale, seal, store, deps, spoil, payer };
  }

  const unreadable = { status: "failed", kind: "levels-unreadable" } as const;

  test("T5 (the second review's H-18), and the verification round's N-14: a stored level that doesn't open is no level \"not held\": its order isn't revealed, and its sale's fill is held before the deadline and after it; the check value opens, so it is that sale's own, and the job goes on", async () => {
    const { w, sale, seal, deps, spoil } = await storedSale();
    await spoil(toHex(seal));
    const spoiled = {
      status: "failed",
      kind: "levels-spoiled",
      revealHeld: true,
      fill: true,
      held: { unlanded: 0, missing: 0, spoiled: 1, unlisted: 0 },
    } as const;
    expect(await launchToken(sale, deps)).toEqual(spoiled);
    w.env.now = CLOSED_AT + REVEAL_DEADLINE;
    expect(await launchToken(sale, deps)).toEqual(spoiled);
    // The book was opened and the other order revealed; no fill, no launch.
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    expect(readBookAt(w.chain.accounts, at.book)).toMatchObject({
      phase: FillPhase.Revealing,
      count: 1,
    });
    // The job holds that sale, says it as an alert, and goes on.
    const j = job(w, {
      levels: deps.levels,
      checkLevels: deps.checkLevels,
    });
    const report = await j.run(RUN);
    expect(report.launchFailures).toEqual({ "levels-spoiled": 1 });
    expect(report.ok).toBe(false);
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] [alert] stored levels that don't open to their order: 1, holding the fill of 1 closed sale"
    );
    expectCountsOnly(j.lines);
  });

  test("T5: a check value that doesn't open (another key): nothing is revealed, and the job's preflight stops it", async () => {
    const { sale, store, deps, spoil, payer, w } = await storedSale();
    await spoil(checkRowOf(payer).seal);
    expect(await store.readCheck(payer)).toBe("unreadable");
    expect(await launchToken(sale, deps)).toEqual(unreadable);
    expect(fillStepsOf(w.rpc.landed)).toEqual([["open-fill-book"]]);
    expect(await checkSettlePreflight(deps)).toEqual({
      ok: false,
      problem:
        "the stored trust levels' check value doesn't open with this WALLET_ENCRYPTION_KEY",
    });
  });

  test("T5: no check value and none of the sale's levels (another database): nothing is revealed; with its levels, or with the check value, it goes on as before", async () => {
    const none = await storedSale({ check: false, level: false });
    expect(await launchToken(none.sale, none.deps)).toEqual(unreadable);
    expect(fillStepsOf(none.w.rpc.landed)).toEqual([["open-fill-book"]]);
    // The levels without the check value (a database from before it): Bench's.
    const levels = await storedSale({ check: false });
    expect(await launchToken(levels.sale, levels.deps)).toEqual({
      status: "launched",
    });
    // The check value without this order's level: a level Bench lost,
    // which holds the fill with an alert (the verification round's N-13).
    const check = await storedSale({ level: false });
    expect(await launchToken(check.sale, check.deps)).toMatchObject({
      status: "failed",
      kind: "levels-missing",
      revealHeld: true,
    });
    // A store that can't be read: nothing is revealed either.
    const down = await storedSale();
    expect(
      await launchToken(down.sale, {
        ...down.deps,
        levels: () => Promise.reject(new Error("the database is down")),
      })
    ).toEqual(unreadable);
  });

  test("T5: a batch that doesn't land in the first run after the deadline holds the fill; the next run sends it again and fills with its order", async () => {
    const { w, sale, seal, store, payer } = await storedSale();
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    // Before the deadline Bench doesn't find the sealed order's level (a
    // store without it): the other order goes in alone, and the fill holds.
    const without = createMemoryTrustLevels();
    await without.writeCheck(payer);
    expect(
      await launchToken(sale, {
        ...w.deps,
        levels: (mint, seals) => without.forSeals(mint, seals),
        checkLevels: () => without.readCheck(payer),
      })
    ).toMatchObject({ status: "failed", kind: "levels-missing" });
    expect(readBookAt(w.chain.accounts, at.book)!.count).toBe(1);
    // The first run after the deadline holds it, and its reveal fails.
    w.env.now = CLOSED_AT + REVEAL_DEADLINE;
    const deps: LauncherDependencies = {
      ...w.deps,
      levels: (mint, seals) => store.forSeals(mint, seals),
      checkLevels: () => store.readCheck(payer),
    };
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.some(
        (instruction) => instruction.kind === "reveal-orders"
      )
        ? { InstructionError: [0, { Custom: 1 }] }
        : undefined;
    expect(await launchToken(sale, deps)).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
      revealHeld: true,
    });
    // Not filled without it.
    expect(readBookAt(w.chain.accounts, at.book)).toMatchObject({
      phase: FillPhase.Revealing,
      count: 1,
    });
    // The next run: it lands, and the fill has both orders.
    w.rpc.options.simulationError = undefined;
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(readBookAt(w.chain.accounts, at.book)).toMatchObject({ count: 2 });
    expect((await store.forSeals(sale.mint, [seal])).size).toBe(1);
  });

  /**
   * A sale of two orders whose second reveal of Bench's is refused every
   * time: the first (from before levels) is in the book alone, as Bench
   * didn't hold the second's level yet. The first order alone buys what the
   * recorded launch bought, so the fill can go on without the second.
   */
  async function neverLandingReveal() {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const sale = await recordedTokenSale(w, "launch-3", [presale, SOL / 4n]);
    const secret = new Uint8Array(32).fill(9);
    const seal = await sealTicket(w, sale, 1, SOL, secret);
    const payer = w.deps.sender.benchPayer.address;
    const store = createMemoryTrustLevels();
    await store.writeCheck(payer);
    await store.store({
      mint: sale.mint,
      seal,
      level: SOL,
      secret,
      typed: null,
    });
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    const without = createMemoryTrustLevels();
    await without.writeCheck(payer);
    expect(
      await launchToken(sale, {
        ...w.deps,
        levels: (mint, seals) => without.forSeals(mint, seals),
        checkLevels: () => without.readCheck(payer),
      })
    ).toMatchObject({ status: "failed", kind: "levels-missing" });
    expect(readBookAt(w.chain.accounts, at.book)!.count).toBe(1);
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.some(
        (instruction) => instruction.kind === "reveal-orders"
      )
        ? { InstructionError: [0, { Custom: 1 }] }
        : undefined;
    const levels = {
      levels: (mint: Address, seals: readonly string[]) =>
        store.forSeals(mint, seals),
      checkLevels: () => store.readCheck(payer),
    };
    return { w, sale, at, presale, levels };
  }

  test("a reveal that can never land: --go-ahead lets the fill go on without it, only once the deadline has passed and only where it names that order's ticket (the verification round's N-13 (e))", async () => {
    const { w, sale, at, presale, levels } = await neverLandingReveal();
    const named: LauncherDependencies = {
      ...w.deps,
      ...levels,
      goAhead: new Set([sale.tickets[1]]),
    };
    const held = {
      status: "failed",
      kind: "simulation-failed",
      revealHeld: true,
    };
    // Before the deadline: held, the token named or not.
    expect(await launchToken(sale, named)).toMatchObject(held);
    // After it: held while nobody named the token...
    w.env.now = CLOSED_AT + REVEAL_DEADLINE;
    expect(
      await launchToken(sale, { ...named, goAhead: undefined })
    ).toMatchObject(held);
    // Naming the token, or another ticket, isn't naming that order.
    for (const other of [sale.mint, sale.tickets[0], sale.owner])
      expect(
        await launchToken(sale, { ...named, goAhead: new Set([other]) })
      ).toMatchObject(held);
    expect(readBookAt(w.chain.accounts, at.book)).toMatchObject({
      phase: FillPhase.Revealing,
      count: 1,
    });
    // ...and filled without it once a person names it: that order gets its
    // SOL back whole at the payout.
    expect(await launchToken(sale, named)).toEqual({ status: "launched" });
    expect(readBookAt(w.chain.accounts, at.book)).toMatchObject({ count: 1 });
    expect(w.record(sale)!.filledTotal).toBe(presale);
  });

  test("the job holds that sale and says it as an alert, run after run; with a person's --go-ahead it launches and pays out", async () => {
    const { w, sale, levels } = await neverLandingReveal();
    w.env.now = CLOSED_AT + REVEAL_DEADLINE;
    const held = job(w, levels);
    expect(await held.run(RUN)).toMatchObject({
      ok: false,
      launched: 0,
      launchFailures: { "simulation-failed": 1 },
      revealsHeld: 1,
    });
    expect(held.lines).toContain(
      "[settle-sales] [alert] reveals that didn't land hold the fill of 1 closed sale: the next run sends them again"
    );
    expectCountsOnly(held.lines);
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    const ahead = job(w, levels);
    expect(
      await ahead.run({ ...RUN, goAhead: [sale.tickets[1]] })
    ).toMatchObject({
      launched: 1,
      revealsHeld: 0,
      payoutsComplete: 1,
    });
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    // The order whose reveal never landed: its SOL back whole, no tokens.
    expect(lamportsOf(w, sale.depositors[1])).toBe(SOL / 4n);
    expect((await holdings(w, sale))[1]).toBe(0n);
  });

  test("a stored level and secret that don't make the ticket's seal (the verification round's N-13): that order isn't sent, so its batch-mates aren't refused with it (WrongSeal); held as levels-spoiled", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const sale = await recordedTokenSale(w, "launch-3", [presale, SOL]);
    const seal = await sealTicket(w, sale, 1, SOL, new Uint8Array(32).fill(1));
    // Bench holds another level for the seal than the one it was made from.
    const deps = {
      ...w.deps,
      ...keptLevels([
        { seal, level: SOL / 2n, secret: new Uint8Array(32).fill(1) },
      ]).deps,
    };
    const outcome = await launchToken(sale, deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "levels-spoiled",
      revealHeld: true,
      held: { unlanded: 0, missing: 0, spoiled: 1, unlisted: 0 },
    });
    // The other order went in; no reveal of the spoiled one was sent.
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    expect(readBookAt(w.chain.accounts, at.book)!.count).toBe(1);
    expect(
      w.rpc.simulations.filter((sent) =>
        sent.instructions.some(
          (instruction) =>
            instruction.kind === "reveal-orders" &&
            instruction.accounts.includes(sale.tickets[1])
        )
      )
    ).toHaveLength(0);
    expectNothingNamed(outcome);
  });

  test("a launch that stopped after its reveals goes on where it left off: nothing that landed is sent again", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.some(
        (instruction) => instruction.kind === "dlmm-launch"
      )
        ? { InstructionError: [2, { Custom: 6084 }] }
        : null;
    expect(await launchToken(sale, w.deps)).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(fillStepsOf(w.rpc.landed)).toEqual([
      ["open-fill-book"],
      ["reveal-orders"],
    ]);
    w.rpc.options.simulationError = undefined;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(fillStepsOf(w.rpc.landed.slice(2))).toEqual([
      ["dlmm-create-pool", "fill-orders", "dlmm-launch"],
    ]);
  });

  test("a sale too large to fill in the launch's transaction: the book opened four steps a transaction, the reveals 40 a transaction, the fill alone after the pool's creation, then the launch", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", { depositors: 350 });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    const steps = fillStepsOf(w.rpc.landed);
    expect(steps[0]).toEqual([
      "open-fill-book",
      "open-fill-book",
      "open-fill-book",
      "open-fill-book",
    ]);
    // 350 orders: eight reveals of 40 and one of 30, sent side by side.
    const reveals = w.rpc.landed.filter((sent) =>
      sent.instructions.some(
        (instruction) => instruction.kind === "reveal-orders"
      )
    );
    expect(
      reveals
        .map((sent) => sent.instructions[0].accounts.length - 3)
        .sort((a, b) => a - b)
    ).toEqual([30, 40, 40, 40, 40, 40, 40, 40, 40]);
    expect(steps.slice(10)).toEqual([
      ["dlmm-create-pool"],
      ["fill-orders"],
      ["dlmm-launch"],
    ]);
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    expect(readBookAt(w.chain.accounts, at.book)).toMatchObject({
      phase: FillPhase.Launched,
      count: 350,
    });
  });

  test("a refund an emptied wallet can't take waits in its ticket; the settle job pays it once the wallet can take it", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const level = presale / 5n;
    // The small order's refund, 1,000 lamports, is less than an empty
    // wallet may hold.
    const sale = await recordedTokenSale(w, "launch-3", [
      presale - level / 2n,
      level / 2n + 1_000n,
    ]);
    const secret = new Uint8Array(32).fill(5);
    const seal = await sealTicket(w, sale, 1, level, secret);
    const deps = { ...w.deps, ...keptLevels([{ seal, level, secret }]).deps };
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(await payOutToken(sale, deps)).toEqual({
      status: "complete",
      paid: 2,
    });
    const waiting = readTicketAt(w.chain.accounts, sale.tickets[1])!;
    expect(waiting.amount).toBe(1_000n);
    expect(toHex(Uint8Array.from(waiting.seal))).toBe(
      toHex(REFUND_WAITING_SEAL)
    );
    expect(lamportsOf(w, sale.depositors[1])).toBe(0n);
    // Its tokens were paid all the same, and the payout counts it paid.
    expect((await holdings(w, sale))[1]! > 0n).toBe(true);
    expect(w.record(sale)!.unpaidTickets).toBe(0);
    // A payout again finds nothing to pay.
    expect(await payOutToken(sale, deps)).toEqual({
      status: "complete",
      paid: 0,
    });

    // The settle job sees it, and pays nothing while the wallet is empty.
    const quiet = job(w, kept(deps));
    const first = await quiet.run(RUN);
    expect(first).toMatchObject({
      ok: true,
      waitingRefunds: 1,
      claimableRefunds: 0,
      refundsPaid: 0,
    });
    // Once the wallet holds SOL, it pays.
    credit(w.chain.accounts, sale.depositors[1], SOL);
    const payer = w.balance();
    const second = await job(w, kept(deps)).run(RUN);
    expect(second).toMatchObject({
      ok: true,
      waitingRefunds: 1,
      claimableRefunds: 1,
      refundsPaid: 1,
    });
    expect(lamportsOf(w, sale.depositors[1])).toBe(SOL + 1_000n);
    expect(w.chain.accounts.has(sale.tickets[1])).toBe(false);
    // The ticket's rent back, less the claim's fee.
    expect(w.balance() - payer).toBe(TICKET_RENT - LAMPORTS_PER_SIGNATURE);
  });

  test("tokens that park beside a refund (H-04): the refund is paid at once where the wallet can take it, else it waits with them; the settle job pays it and keeps the ticket for the tokens", async () => {
    const { w, sale, deps, small } = await besideARefund();
    // The settle job lists the waiting one, pays it once the wallet can
    // take it, and keeps the ticket, emptied, for the tokens' claim; no
    // ticket of the two is closed as empty. The claim's confirmation never
    // shows: that it landed is read from the ticket, which stays.
    credit(w.chain.accounts, sale.depositors[1], SOL);
    w.rpc.options = { hideStatus: true, blockhashLifetime: 1 };
    const blockhashes = w.rpc.blockhashes;
    const report = await job(w, kept(deps)).run(RUN);
    expect(w.rpc.blockhashes - blockhashes).toBe(1);
    w.rpc.options = {};
    expect(report).toMatchObject({
      ok: true,
      waitingRefunds: 1,
      claimableRefunds: 1,
      refundsPaid: 1,
      emptyTickets: 0,
      ticketCloseFailures: 0,
      // Their tokens wait on: one account is gone, one has a delegate.
      waitingTokens: 2,
      claimableTokens: 0,
      unclaimableTokens: { "no-account": 1, delegate: 1 },
    });
    expect(lamportsOf(w, sale.depositors[1])).toBe(SOL + 1_000n);
    const after = readTicketAt(w.chain.accounts, sale.tickets[1]);
    expect(after!.amount).toBe(0n);
    expect(tokensWaitingIn(after!.seal)).toBe(tokensWaitingIn(small!.seal));
    // A second run finds nothing to pay and nothing to close.
    const sends = w.rpc.sends.length;
    expect(await job(w, kept(deps)).run(RUN)).toMatchObject({
      ok: true,
      waitingRefunds: 0,
      emptyTickets: 0,
      waitingTokens: 2,
      claimableTokens: 0,
    });
    expect(w.rpc.sends).toHaveLength(sends);
  });

  test("tokens and a refund that wait together (H-04): the job pays the refund first, then claims the tokens, which closes the ticket; the last claim closes the payout vault", async () => {
    const { w, sale, deps, small, large } = await besideARefund();
    // The emptied wallet gets SOL and opens its account again; the other
    // revokes its delegate.
    credit(w.chain.accounts, sale.depositors[1], SOL);
    for (const i of [1, 2])
      w.chain.set({
        address: await ataOf(sale.depositors[i], sale.mint),
        owner: TOKEN_PROGRAM_ADDRESS,
        lamports: TOKEN_ACCOUNT_RENT,
        executable: false,
        data: tokenAccountData({
          mint: sale.mint,
          owner: sale.depositors[i],
          amount: 0n,
        }),
      });
    const landed = w.rpc.landed.length;
    const report = await job(w, kept(deps)).run(RUN);
    expect(report).toMatchObject({
      ok: true,
      refundsPaid: 1,
      waitingTokens: 2,
      claimableTokens: 2,
      tokensClaimed: 2,
    });
    // The refund first, then one transaction with both claims.
    expect(kindsOf(w.rpc.landed.slice(landed))).toEqual([
      "claim-refund",
      "claim-tokens",
    ]);
    expect(lamportsOf(w, sale.depositors[1])).toBe(SOL + 1_000n);
    for (const [i, ticket] of [
      [1, small],
      [2, large],
    ] as const) {
      expect(w.chain.accounts.has(sale.tickets[i])).toBe(false);
      expect(await w.held(sale, sale.depositors[i])).toBe(
        tokensWaitingIn(ticket.seal)
      );
    }
    expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(false);
  });

  test("tokens a claim can pay beside a refund the wallet can't take yet (H-04): the claim pays the tokens and leaves the ticket with the refund alone, REFUND_WAITING; a later run pays that", async () => {
    const { w, sale, deps, small } = await besideARefund();
    // Someone opens the emptied wallet's account for it: anyone may.
    w.chain.set({
      address: await ataOf(sale.depositors[1], sale.mint),
      owner: TOKEN_PROGRAM_ADDRESS,
      lamports: TOKEN_ACCOUNT_RENT,
      executable: false,
      data: tokenAccountData({
        mint: sale.mint,
        owner: sale.depositors[1],
        amount: 0n,
      }),
    });
    expect(w.chain.accounts.has(sale.depositors[1])).toBe(false);
    const report = await job(w, kept(deps)).run(RUN);
    expect(report).toMatchObject({
      ok: true,
      waitingRefunds: 1,
      claimableRefunds: 0,
      refundsPaid: 0,
      waitingTokens: 2,
      claimableTokens: 1,
      tokensClaimed: 1,
      unclaimableTokens: { delegate: 1 },
    });
    expect(await w.held(sale, sale.depositors[1])).toBe(
      tokensWaitingIn(small.seal)
    );
    const left = readTicketAt(w.chain.accounts, sale.tickets[1])!;
    expect(left.amount).toBe(1_000n);
    expect(toHex(Uint8Array.from(left.seal))).toBe(toHex(REFUND_WAITING_SEAL));
    // The other's tokens still wait: the vault stays open for them.
    expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(true);

    // The wallet gets SOL: the next run pays the refund, and the ticket closes.
    credit(w.chain.accounts, sale.depositors[1], SOL);
    expect(await job(w, kept(deps)).run(RUN)).toMatchObject({
      ok: true,
      waitingRefunds: 1,
      refundsPaid: 1,
      waitingTokens: 1,
      tokensClaimed: 0,
    });
    expect(lamportsOf(w, sale.depositors[1])).toBe(SOL + 1_000n);
    expect(w.chain.accounts.has(sale.tickets[1])).toBe(false);
  });

  test("a refund to a wallet that isn't a plain wallet any more waits in its ticket, whatever the wallet holds; the settle job leaves each such one, run after run, sends nothing for it and doesn't halt, and pays the payable one beside them", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const level = presale / 5n;
    // Five orders: one without a limit, and four that stop together at
    // `level`, each with a fifth of it, getting back what they put in above
    // that: 0.1 SOL each for three, 1,000 lamports for the fourth, less
    // than an emptied wallet may hold.
    const share = level / 5n;
    const back = SOL / 10n;
    const sale = await recordedTokenSale(w, "launch-3", [
      presale - 4n * share,
      share + back,
      share + back,
      share + back,
      share + 1_000n,
    ]);
    const levels = [];
    for (const index of [1, 2, 3, 4]) {
      const secret = new Uint8Array(32).fill(20 + index);
      levels.push({
        seal: await sealTicket(w, sale, index, level, secret),
        level,
        secret,
      });
    }
    const deps = { ...w.deps, ...keptLevels(levels).deps };
    // A signature of each of the first three wallets' keys changed it, and
    // each holds 1 SOL: handed to another program, given data, made a nonce
    // account.
    const ways = [
      { owner: BENCH_PROGRAM_ADDRESS, size: 0 },
      { owner: SYSTEM_PROGRAM, size: 10 },
      { owner: SYSTEM_PROGRAM, size: 80 },
    ];
    ways.forEach(({ owner, size }, i) =>
      w.chain.set({
        address: sale.depositors[i + 1],
        owner,
        lamports: SOL,
        executable: false,
        data: new Uint8Array(size),
      })
    );
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(await payOutToken(sale, deps)).toMatchObject({
      status: "complete",
    });
    expect(w.record(sale)!.unpaidTickets).toBe(0);
    for (const [index, refund] of [
      [1, back],
      [2, back],
      [3, back],
      [4, 1_000n],
    ] as const) {
      const waiting = readTicketAt(w.chain.accounts, sale.tickets[index])!;
      expect(waiting.amount).toBe(refund);
      // A wallet handed to another program isn't the System Program's: its
      // tokens wait too, beside the refund (a multisig of SPL Token's could
      // act for it). The other two got their tokens.
      if (index === 1) expect(tokensWaitingIn(waiting.seal)! > 0n).toBe(true);
      else
        expect(toHex(Uint8Array.from(waiting.seal))).toBe(
          toHex(REFUND_WAITING_SEAL)
        );
    }
    for (const index of [1, 2, 3])
      expect(lamportsOf(w, sale.depositors[index])).toBe(SOL);
    // The program pays none of them into such a wallet, whatever it holds.
    const [global] = await findGlobalPda();
    for (const index of [1, 2, 3])
      await expect(
        runClaimRefund(w.chain.accounts, [
          global,
          w.payer.address,
          sale.tickets[index],
          sale.depositors[index],
        ])
      ).rejects.toMatchObject({
        reason: { Custom: BENCH_ERROR__WALLET_NOT_PLAIN },
      });

    // The emptied wallet gets SOL. A dry run counts what a run would do.
    credit(w.chain.accounts, sale.depositors[4], SOL);
    const sendsBefore = w.rpc.sends.length;
    expect(await job(w, kept(deps)).run({ mode: "dry-run" })).toMatchObject({
      waitingRefunds: 4,
      claimableRefunds: 1,
      notPlainRefunds: 3,
    });
    expect(w.rpc.sends).toHaveLength(sendsBefore);
    // Three runs: the first pays the emptied wallet's refund, and none sends
    // anything for the three others, so no claim fails, none in a row, and
    // each run goes on to its last step.
    for (const run of [0, 1, 2]) {
      const sends = w.rpc.sends.length;
      const j = job(w, kept(deps));
      const report = await j.run(RUN);
      const waiting = run === 0 ? 4 : 3;
      const payable = run === 0 ? 1 : 0;
      expect(report).toMatchObject({
        ok: true,
        waitingRefunds: waiting,
        claimableRefunds: payable,
        notPlainRefunds: 3,
        refundsPaid: payable,
        refundClaimFailures: 0,
        // The tokens of the wallet handed to another program: no claim
        // pays them, and nothing is sent for them.
        waitingTokens: 1,
        claimableTokens: 0,
        unclaimableTokens: { "wallet-not-system": 1 },
      });
      expect(report.stopped).toBeUndefined();
      expect(j.lines).toContain(
        `[settle-sales] waiting refunds: ${waiting} (payable now ${payable}, not plain 3)`
      );
      expect(j.lines).toContain(
        "[settle-sales] waiting tokens: 1 (claimable now 0; waiting for their depositor: wallet-not-system 1)"
      );
      expect(j.lines).toContain("[settle-sales] fill books: 0 (stale 0)");
      expect(w.rpc.sends.length - sends).toBe(payable);
      expectCountsOnly(j.lines);
    }
    expect(lamportsOf(w, sale.depositors[4])).toBe(SOL + 1_000n);
    expect(w.chain.accounts.has(sale.tickets[4])).toBe(false);
    for (const index of [1, 2, 3]) {
      expect(lamportsOf(w, sale.depositors[index])).toBe(SOL);
      expect(readTicketAt(w.chain.accounts, sale.tickets[index])!.amount).toBe(
        back
      );
    }
  });

  test("the book of a close that lapsed: the settle job closes it, its rent back to bench_payer", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const sale = await recordedTokenSale(w, "launch-3", [presale, SOL]);
    await sealTicket(w, sale, 1, SOL, new Uint8Array(32).fill(2));
    const deps = { ...w.deps, ...keptLevels([]).deps };
    expect(await launchToken(sale, deps)).toMatchObject({
      status: "failed",
      kind: "levels-missing",
    });
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    const rent = lamportsOf(w, at.book) + lamportsOf(w, at.orders);
    expect(rent).toBe(FILL_BOOK_RENT + rentFor(ordersSizeOf(2)));

    // Before the lapse the book is in use: the job leaves it.
    expect(await job(w, kept(deps)).run(RUN)).toMatchObject({
      staleFillBooks: 0,
      launchFailures: { "levels-missing": 1 },
      ok: false,
    });
    w.env.now = CLOSED_AT + CLOSE_LAPSE;
    const payer = w.balance();
    const j = job(w, kept(deps));
    expect(await j.run(RUN)).toMatchObject({
      ok: true,
      lapsedCloses: 1,
      staleFillBooks: 1,
      fillBooksClosed: 1,
    });
    expect(w.chain.accounts.has(at.book)).toBe(false);
    expect(w.chain.accounts.has(at.orders)).toBe(false);
    expect(w.balance() - payer).toBe(rent - LAMPORTS_PER_SIGNATURE);
    expect(j.lines).toContain("[settle-sales] fill books: 1 (stale 1)");
    expect(j.lines).toContain(
      "[settle-sales] fill book closes: closed 1, failed 0"
    );
    expectCountsOnly(j.lines);
  });
});

/** The settle job's overrides that keep the launcher's levels. */
const kept = (
  deps: Partial<LauncherDependencies>
): Partial<SettleDependencies> => ({
  levels: deps.levels,
  forgetLevels: deps.forgetLevels,
});

// ---------------------------------------------------------------- the verification round

/**
 * A sale of the recorded launch-3 whose first order (from before levels)
 * alone buys the recorded sale, beside a second of SOL/4 that the tests
 * hold back: the fill can go on without the second.
 */
async function twoOrderSale(w: AnyWorld) {
  const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
  const sale = await recordedTokenSale(w, "launch-3", [presale, SOL / 4n]);
  return { sale, presale };
}

/** Whether `sent` reveals `ticket`. */
const reveals = (sent: Sent, ticket: Address) =>
  sent.instructions.some(
    (instruction) =>
      instruction.kind === "reveal-orders" &&
      instruction.accounts.slice(3).includes(ticket)
  );

describe("the verification round: every order Bench holds is filled (N-13, N-14)", () => {
  test("N-13 (a), section 8 item 13: a listing that leaves a ticket out holds the fill before and after the deadline, said as an alert; only a person naming that ticket lets it go on", async () => {
    const w = await launchWorld();
    const { sale, presale } = await twoOrderSale(w);
    const left = sale.tickets[1];
    const short: Partial<LauncherDependencies> = {
      listUnpaidTickets: async (mint) =>
        (await w.deps.listUnpaidTickets(mint)).filter(
          (ticket) => ticket.address !== left
        ),
    };
    const deps = { ...w.deps, ...short };
    const held = {
      status: "failed",
      kind: "listing-mismatch",
      revealHeld: true,
      fill: true,
      held: { unlanded: 0, missing: 0, spoiled: 0, unlisted: 1 },
    } as const;
    expect(await launchToken(sale, deps)).toEqual(held);
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    // What was listed went in.
    expect(readBookAt(w.chain.accounts, at.book)!.count).toBe(1);
    w.env.now = CLOSED_AT + REVEAL_DEADLINE;
    expect(await launchToken(sale, deps)).toEqual(held);
    // The job says so, and goes on.
    const j = job(w, short);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      revealsHeld: 1,
      heldOrders: { unlanded: 0, missing: 0, spoiled: 0, unlisted: 1 },
      launchFailures: { "listing-mismatch": 1 },
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] [alert] tickets listed and orders in the book don't add up to the depositors of 1 closed sale: their fill waits"
    );
    expectCountsOnly(j.lines);
    // Naming another address isn't naming it; naming it is.
    expect(
      await launchToken(sale, { ...deps, goAhead: new Set([sale.mint]) })
    ).toEqual(held);
    expect(
      await launchToken(sale, { ...deps, goAhead: new Set([left]) })
    ).toEqual({ status: "launched" });
    expect(w.record(sale)!.filledTotal).toBe(presale);
  });

  test("N-13 (a), N-15: a listing with more tickets than the sale's depositors can't be right: nothing is revealed from it", async () => {
    const w = await launchWorld();
    const { sale } = await twoOrderSale(w);
    const listUnpaidTickets = async (mint: Address) => [
      ...(await w.deps.listUnpaidTickets(mint)),
      // A ticket nobody holds, at an address nothing is at.
      {
        address: STRANGER,
        depositor: STRANGER,
        amount: SOL,
        seal: new Uint8Array(32),
      },
    ];
    expect(
      await launchToken(sale, { ...w.deps, listUnpaidTickets })
    ).toMatchObject({
      status: "failed",
      kind: "listing-mismatch",
      revealHeld: true,
    });
    expect(fillStepsOf(w.rpc.landed)).toEqual([["open-fill-book"]]);
    expect(
      w.rpc.simulations.filter((sent) =>
        sent.instructions.some(
          (instruction) => instruction.kind === "reveal-orders"
        )
      )
    ).toHaveLength(0);
  });

  test("N-13 (c), section 8 item 13: a book already grown whose reveal didn't land, and a payer short of the launch's floor: only what is still to send is asked, so the reveal goes out, every order is in, and only the launch waits", async () => {
    const w = await launchWorld();
    const { sale } = await twoOrderSale(w);
    const secret = new Uint8Array(32).fill(4);
    const seal = await sealTicket(w, sale, 1, SOL, secret);
    const deps = {
      ...w.deps,
      ...keptLevels([{ seal, level: SOL, secret }]).deps,
    };
    // The first run: the book grows to full size, the sealed order's reveal
    // is refused.
    w.rpc.options.simulationError = (sent) =>
      reveals(sent, sale.tickets[1])
        ? { InstructionError: [0, { Custom: 1 }] }
        : null;
    expect(await launchToken(sale, deps)).toMatchObject({
      status: "failed",
      revealHeld: true,
      held: { unlanded: 1, missing: 0, spoiled: 0, unlisted: 0 },
    });
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    expect(readBookAt(w.chain.accounts, at.book)!.count).toBe(1);
    // bench_payer now holds less than the launch's floor, and less than the
    // whole preparation of a fill (the book's rent again, every transaction),
    // but more than the one reveal still to send.
    w.rpc.options.simulationError = undefined;
    const balance = w.balance();
    const keep = (await fillPreparationLamports(2, w.chain.reader)) - 1n;
    debit(w.chain.accounts, w.payer.address, balance - keep);
    expect(keep < DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(true);
    expect(await launchToken(sale, deps)).toEqual({
      status: "failed",
      kind: "payer-short",
    });
    // The reveal went out: every order Bench holds is in the book.
    expect(readBookAt(w.chain.accounts, at.book)!.count).toBe(2);
    // And what the fill still takes counts what isn't lent yet only.
    const book = readBookAt(w.chain.accounts, at.book)!;
    expect(
      await fillLamportsLeft(
        { capacity: 2, book, ordersBytes: ordersSizeOf(2) },
        w.chain.reader
      )
    ).toBe(0n);
  });

  test("N-17: a reveal whose sending ended on the RPC is sent once more in the same run, and the fill goes on", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    let failed = 0;
    w.rpc.options.beforeSimulation = (sent) => {
      if (
        failed === 0 &&
        sent.instructions.some(
          (instruction) => instruction.kind === "reveal-orders"
        )
      ) {
        failed += 1;
        throw new Error(`${SECRET_RPC_URL} refused`);
      }
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(failed).toBe(1);
  });

  test("N-17: at most 16 reveals in flight at once, as the payouts", async () => {
    expect(REVEAL_CONCURRENCY).toBe(16);
    const w = await launchWorld();
    // 20 batches of 40 orders.
    const sale = await w.addRecordedSale("launch-3", { depositors: 800 });
    const inFlight = new Set<string>();
    let most = 0;
    w.rpc.options.beforeSimulation = (sent) => {
      if (!sent.instructions.some((i) => i.kind === "reveal-orders")) return;
      inFlight.add(identityOf(sent));
      most = Math.max(most, inFlight.size);
    };
    w.rpc.options.beforeLanding = (sent) => {
      inFlight.delete(identityOf(sent));
    };
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(REVEAL_CONCURRENCY);
  });

  test("N-13 (e) and the first review's H073: a refused batch is sent again ticket by ticket, so one order that can't go in doesn't hold its batch-mates; a ticket the book has by then isn't sent again", async () => {
    const w = await launchWorld();
    const presale = BigInt(recordedLaunch("launch-3").presaleLamports);
    const sale = await recordedTokenSale(w, "launch-3", [
      presale,
      SOL / 4n,
      SOL / 4n,
      SOL / 4n,
    ]);
    const [, bad, buyer, plain] = sale.tickets;
    const secret = new Uint8Array(32).fill(6);
    const sealed = [];
    for (const index of [1, 2])
      sealed.push({
        seal: await sealTicket(w, sale, index, SOL, secret),
        level: SOL,
        secret,
      });
    const deps = { ...w.deps, ...keptLevels(sealed).deps };
    const at = await fillAddressesOf(sale.mint, CLOSED_AT);
    let buyerRevealed = false;
    w.rpc.options.simulationError = (sent) =>
      reveals(sent, bad) ? { InstructionError: [0, { Custom: 1 }] } : null;
    // As the whole batch is refused, the buyer of `buyer` reveals their own.
    w.rpc.options.beforeLanding = undefined;
    w.rpc.options.beforeSimulation = async (sent) => {
      if (buyerRevealed || !reveals(sent, bad) || !reveals(sent, buyer)) return;
      buyerRevealed = true;
      await runRevealOrders(
        w.chain.accounts,
        [sale.state, at.book, at.orders, buyer],
        Uint8Array.from(
          getRevealOrdersInstructionDataEncoder().encode({
            levels: [SOL],
            secrets: [secret],
          })
        ),
        w.env
      );
    };
    const outcome = await launchToken(sale, deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
      revealHeld: true,
      held: { unlanded: 1, missing: 0, spoiled: 0, unlisted: 0 },
    });
    // Every order but the refused one is in: the plain one from its single.
    const book = readBookAt(w.chain.accounts, at.book)!;
    expect(book.count).toBe(3);
    // No single was sent for the order the buyer revealed meanwhile.
    const singles = w.rpc.simulations.filter(
      (sent) =>
        sent.instructions.some((i) => i.kind === "reveal-orders") &&
        sent.instructions[0].accounts.length === 4
    );
    expect(singles.some((sent) => reveals(sent, buyer))).toBe(false);
    expect(singles.some((sent) => reveals(sent, plain))).toBe(true);
    expect(singles.filter((sent) => reveals(sent, bad)).length).toBe(1);
  });

  test("N-14: an error while preparing one sale's fill is that sale's own: the job goes on with the next sale", async () => {
    const b = await busyWorld();
    const listUnpaidTickets = async (mint: Address) => {
      if (mint === b.earlier.mint) throw new Error(`${SECRET_RPC_URL} refused`);
      return await b.w.deps.listUnpaidTickets(mint);
    };
    const j = job(b.w, { listUnpaidTickets });
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      launched: 1,
      launchFailures: { "chain-error": 1 },
    });
    expect(report.stopped).toBeUndefined();
    expect(b.w.phaseOf(b.later)).toBe(SalePhase.Live);
    for (const line of j.lines) {
      expect(line).not.toMatch(NAMES_AN_ADDRESS);
      expect(line).not.toMatch(/https?:|api-key/i);
    }
    expect(j.lines).toContain("[settle-sales] launch failed: chain-error 1");
  });
});

describe("the verification round: what the job pays and claims (R-H015-V2, N-14)", () => {
  test("R-H015-V2: a payout batch refused for a depositor's wallet with megabytes of data is paid ticket by ticket, each alone with the most a transaction may load; one refused even so is stuck, said as an alert, and the run goes on", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    const heavy = sale.depositors[1];
    // A wallet given about 3 MB: any payout naming it under the batch's own
    // limit goes over it.
    w.rpc.options.simulationError = (sent) =>
      isPayout(sent) &&
      pairsOf(sent).some((pair) => pair.wallet === heavy) &&
      sent.config.loadedAccountsDataSizeLimit! < MAX_LOADED_ACCOUNTS_DATA_SIZE
        ? { InstructionError: [0, "MaxLoadedAccountsDataSizeExceeded"] }
        : null;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    const limits = w.rpc.simulations
      .filter(isPayout)
      .map((sent) => sent.config.loadedAccountsDataSizeLimit);
    expect(limits.at(-1)).toBe(MAX_LOADED_ACCOUNTS_DATA_SIZE);

    // Refused whatever the limit: stuck, said as an alert.
    const v = await launchWorld();
    const other = await v.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    expect(await launchToken(other, v.deps)).toEqual({ status: "launched" });
    const stuck = other.depositors[1];
    v.rpc.options.simulationError = (sent) =>
      isPayout(sent) && pairsOf(sent).some((pair) => pair.wallet === stuck)
        ? { InstructionError: [0, { Custom: 1 }] }
        : null;
    const j = job(v);
    const report = await j.run(RUN);
    expect(report).toMatchObject({ ticketsStuck: 1, ticketsPaid: 2 });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] [alert] tickets the job can't pay, even alone: 1"
    );
  });

  test("N-14: a refund refused because its depositor emptied their wallet meanwhile isn't this run's failure: read again, it doesn't count", async () => {
    const { w, sale, deps } = await besideARefund();
    credit(w.chain.accounts, sale.depositors[1], SOL);
    // Between the job's read and its claim, the depositor empties the wallet.
    w.rpc.options.beforeSimulation = (sent) => {
      if (!sent.instructions.some((i) => i.kind === "claim-refund")) return;
      const wallet = sale.depositors[1];
      debit(w.chain.accounts, wallet, lamportsOf(w, wallet));
    };
    const report = await job(w, kept(deps)).run(RUN);
    expect(report).toMatchObject({
      claimableRefunds: 1,
      refundsPaid: 0,
      refundClaimFailures: 0,
    });
  });

  test("N-14: claims refused because their depositors changed their accounts meanwhile (a delegate) aren't this run's failures: read again, they don't count toward three in a row", async () => {
    const { w, twenty, reopen } = await parkedWorld();
    for (const i of twenty.depositors.keys()) await reopen(twenty, i);
    // Each claim's depositor adds a delegate to their account just before
    // the claim is checked, so every claim is refused.
    w.rpc.options.beforeSimulation = async (sent) => {
      if (!isClaim(sent)) return;
      for (const claim of claimsOf(sent))
        spoil(
          w,
          await ataOf(claim.depositor, twenty.mint),
          "delegate",
          claim.depositor,
          twenty.mint
        );
    };
    const j = job(w);
    const report = await j.run(RUN);
    expect(report.tokensClaimed).toBe(0);
    // Read again after each failure: their own change, never counted.
    expect(report.tokenClaimFailures).toBe(0);
    expect(report.claimsStuck).toBe(0);
    expect(j.lines).not.toContain(
      "[settle-sales] token claims: stopped, they keep failing"
    );
  });
});

describe("the verification round: the notice of a lapse, and the follow-up's cap (N-08, N-15)", () => {
  test("N-08: once a close that revealed orders has lapsed, the job closes its book and tells the depositors still in the sale that their level is public, once; a close that a newer one replaced tells nobody", async () => {
    const w = await launchWorld({ revealed: true });
    const lapsed = await w.addSale([SOL, SOL / 2n]);
    // Revealed, and replaced since by a newer close of the owner's, which
    // launched.
    const replaced = await w.addSale([SOL]);
    patchState(w, replaced, {
      closedAt: CLOSED_AT + 1n,
      phase: SalePhase.Live,
    });
    // The second depositor of the lapsed close took their deposit back.
    const ticket = readTicketAt(w.chain.accounts, lapsed.tickets[1])!;
    setData(
      w.chain.accounts,
      lapsed.tickets[1],
      Uint8Array.from(getTicketEncoder().encode({ ...ticket, amount: 0n }))
    );
    w.env.now = CLOSED_AT + CLOSE_LAPSE;
    const told: Address[][] = [];
    const tellLevelsPublic = async (depositors: readonly Address[]) => {
      told.push([...depositors]);
      return depositors.length;
    };
    const j = job(w, { tellLevelsPublic });
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      staleFillBooks: 2,
      fillBooksClosed: 2,
      levelsPublic: 1,
      levelsPublicTold: 1,
    });
    expect(told).toEqual([[lapsed.depositors[0]]]);
    expect(j.lines).toContain(
      "[settle-sales] depositors told their level is public: 1 of 1"
    );
    expectCountsOnly(j.lines);
    // The books are gone: nobody is told again.
    expect(await job(w, { tellLevelsPublic }).run(RUN)).toMatchObject({
      staleFillBooks: 0,
      levelsPublic: 0,
    });
    expect(told).toHaveLength(1);
  });

  test("N-15: the close's follow-up spends under a cap of its own, what a sale its size can take and at most CLOSE_FOLLOW_UP_MAX_LAMPORTS; a cap it is given is kept, and a sale over it is passed to the settle job with nothing sent", async () => {
    const w = await launchWorld();
    expect(await followUpCapLamports(3, w.chain.reader)).toBe(
      (await fillPreparationLamports(3, w.chain.reader)) +
        DLMM_LAUNCH_RESERVE_LAMPORTS +
        2n * PAYOUT_BATCH_COST_LAMPORTS
    );
    expect(await followUpCapLamports(100_000, w.chain.reader)).toBe(
      CLOSE_FOLLOW_UP_MAX_LAMPORTS
    );
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const follow = followClose(sale, w.deps);
    expect(await follow.launch).toEqual({ status: "launched" });
    expect((await follow.settled).payout).toEqual({
      status: "complete",
      paid: 3,
    });
    // The cap is the sale's own, from its depositors on the chain.
    const under = await cappedForFollowUp(sale, w.deps);
    expect(under.sender.spend?.maxLamports).toBe(
      await followUpCapLamports(3, w.chain.reader)
    );
    const v = await launchWorld();
    const other = await v.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    const capped = followClose(other, {
      ...v.deps,
      sender: { ...v.deps.sender, spend: createSpendCap(1n) },
    });
    expect(await capped.launch).toEqual({
      status: "failed",
      kind: "over-cap",
    });
    expect(v.rpc.sends).toHaveLength(0);
  });
});

describe("the verification round: the sender's verdicts read at their slot (N-17)", () => {
  test("a launch whose confirmation never shows: what landed is read from a node at the slot the expiry was read at", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-3", {
      deposits: RECORDED_DEPOSITS,
    });
    // The RPC gives the height with its slot; statuses never show.
    let slot = 7_000n;
    const rpc: SenderRpc = {
      ...w.rpc,
      chainHeight: async () => ({
        blockHeight: await w.rpc.blockHeight(),
        slot: ++slot,
      }),
    };
    w.rpc.options = { hideStatus: true, blockhashLifetime: 1 };
    const heldTo: bigint[] = [];
    const deps: LauncherDependencies = {
      ...w.deps,
      sender: { ...w.deps.sender, rpc },
      accountsAt: (minContextSlot) => {
        heldTo.push(minContextSlot);
        return w.chain.reader;
      },
    };
    expect(await launchToken(sale, deps)).toEqual({ status: "launched" });
    expect(heldTo.length).toBeGreaterThan(0);
    expect(heldTo.every((at) => at > 7_000n)).toBe(true);
  });
});

describe("the verification round: the review's own case (section 8, item 14)", () => {
  test("N-17: settleSales with one due sale of 700 depositors and --max-sol 0.5: the sale is passed over with an alert, and a live token's payout still runs; nothing stops the job", async () => {
    const w = await launchWorld();
    // The live token: launched, its depositors not paid yet.
    const live = await w.addRecordedSale("launch-1", {
      deposits: [5_000_000n, 5_000_000n],
    });
    expect(await launchToken(live, w.deps)).toEqual({ status: "launched" });
    // The large sale, closed: on mainnet its book alone lends about 0.45 SOL.
    await w.addRecordedSale("launch-3", { depositors: 700 });
    const j = job(w);
    // The review's 0.5 SOL at mainnet's rent (6,960 lamports a byte), at
    // this chain's (rentFor: 5,080).
    const report = await j.run({
      mode: "run",
      maxLamports: ((SOL / 2n) * 5_080n) / 6_960n,
    });
    expect(report).toMatchObject({
      launched: 0,
      salesOverCap: 1,
      launchFailures: { "over-cap": 1 },
      payoutsComplete: 1,
      ticketsPaid: 2,
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] [alert] 1 closed sale need more than --max-sol leaves: passed over; launch them with a larger --max-sol"
    );
  });
});

describe("the verification round: the cap inside a launch (N-15)", () => {
  test("a cap that runs out at the simulation asking the node why a launch was refused ends the launch as cap-reached, not as an RPC that didn't answer", async () => {
    const w = await launchWorld({ revealed: true });
    const sale = await w.addRecordedSale("launch-2", { depositors: 2 });
    fundFutureAddresses(w, sale, rentFor(0));
    // The launch's rent for good, the two steps' signing, then the
    // simulation that asks why: refused there.
    let takes = 0;
    const spend: SpendCap = {
      maxLamports: 10n * SOL,
      take: () => ++takes < 3,
      fits: () => true,
      spent: () => 0n,
    };
    expect(
      await launchToken(sale, {
        ...w.deps,
        sender: { ...w.deps.sender, spend },
      })
    ).toEqual({ status: "failed", kind: "cap-reached" });
    expect(takes).toBe(3);
    expect(w.rpc.sends).toHaveLength(0);
  });
});
