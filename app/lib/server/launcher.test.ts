import "./test-env";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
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
  getU128Encoder,
  getU16Encoder,
  getU32Encoder,
  getU64Decoder,
  getU64Encoder,
  isSignerRole,
  none,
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
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  BENCH_ERROR__NOT_LIVE,
  BENCH_ERROR__NOTHING_TO_COLLECT,
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  CLOSE_TICKET_DISCRIMINATOR,
  COLLECT_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_POOL_DISCRIMINATOR,
  DLMM_SETTINGS_DISCRIMINATOR,
  findBenchFeesPda,
  findDlmmSettingsPda,
  findGlobalPda,
  findTokenStatePda,
  getDlmmPoolDecoder,
  getDlmmPoolEncoder,
  getDlmmPoolSize,
  getDlmmSettingsDecoder,
  getDlmmSettingsSize,
  getGlobalDecoder,
  getGlobalEncoder,
  getGlobalSize,
  getLaunchRecordDecoder,
  getLaunchRecordEncoder,
  getLaunchRecordSize,
  getTicketDecoder,
  getTicketEncoder,
  getTicketSize,
  getTokenStateDecoder,
  getTokenStateEncoder,
  getTokenStateSize,
  GLOBAL_DISCRIMINATOR,
  LAUNCH_DISCRIMINATOR,
  LAUNCH_PAYER_SEED,
  LAUNCH_RECORD_DISCRIMINATOR,
  LAUNCH_SEED,
  LAUNCH_TOKENS_SEED,
  LAUNCH_WSOL_SEED,
  PAYOUT_DISCRIMINATOR,
  PAYOUT_VAULT_SEED,
  PULL_WSOL_SEED,
  RESEED_DISCRIMINATOR,
  SALE_VAULT_SEED,
  SalePhase,
  SWEEP_TREASURY_DISCRIMINATOR,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
  TOKEN_VAULT_SEED,
  TOTAL_SUPPLY,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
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
import { benchPoolOf } from "../dlmm/pool";
import {
  DLMM_EVENT_AUTHORITY_ADDRESS,
  DLMM_POOL_AUTHORITY_ADDRESS,
  DLMM_PRO_PROGRAM_ADDRESS,
  MEMO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import { COLLECT_ACCOUNTS, expectedAccounts } from "../dlmm/test-instructions";
import { tickArrayIndexOf } from "../dlmm/ticks";
import {
  DAMM_POOL_SIZE,
  DAMM_POSITION_SIZE,
  decodeDammPool,
  decodeDammPosition,
  type DammPool,
  type DammPosition,
} from "../damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
  type LaunchAddresses,
} from "../launch-addresses";
import {
  DAMM_MAX_SQRT_PRICE,
  launchTemplate,
  openingSqrtPrice,
  presaleTokens,
} from "../launch-template";
import type { SenderRpc } from "./bench-sender";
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
  LAUNCH_COMPUTE_UNIT_LIMIT,
  LAUNCH_COST_LAMPORTS,
  LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  LAUNCH_MIN_PAYER_LAMPORTS,
  LAUNCH_RENT_BUDGET_LAMPORTS,
  type EmptyTicket,
  type PendingRestart,
  type SaleSummary,
  type UnpaidLaunch,
  type UnpaidTicket,
} from "./launch-chain";
import {
  checkSettlePreflight,
  DLMM_LAUNCH_RESERVE_LAMPORTS,
  followClose,
  formatSol,
  LAUNCH_PRIORITY_FEE,
  LAUNCH_RESERVE_LAMPORTS,
  launchAndPayOut,
  launchToken,
  parseSettleSalesArguments,
  PAYOUT_BATCH_SIZE,
  PAYOUT_COMPUTE_UNITS_BASE,
  PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
  PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  PAYOUT_PRIORITY_FEE,
  PAYOUT_REFUSAL_LIMIT,
  payoutBatchCostLamports,
  payOutToken,
  SEND_TIMEOUT_MS,
  SETTLE_SALES_USAGE,
  FEE_READ_FAILURE_LIMIT,
  TICKET_CLOSE_FAILURE_LIMIT,
  TICKET_DUE_MARGIN_SECONDS,
  settleSales,
  simulateLaunch,
  verifyLaunch,
  type LaunchCheck,
  type LauncherDependencies,
  type SettleDependencies,
  type SettleOptions,
  type TokenRef,
} from "./launcher";
import {
  createLauncherDependencies,
  createSettleDependencies,
} from "./launcher-runtime";
import {
  buildCollectFeesInstruction,
  COLLECT_COMPUTE_UNIT_LIMIT,
  COLLECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  COLLECT_MIN_LAMPORTS,
  COLLECT_PRIORITY_FEE,
  collectFees,
  readCollectableFees,
  readCollectedFees,
  RESEED_COMPUTE_UNIT_LIMIT,
  RESEED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  RESEED_PRIORITY_FEE,
  reseedToken,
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
  RECORDED_M0,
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
import { LAMPORTS_PER_SIGNATURE, type ChainAccount } from "./token-chain";
import { findTicketAddress } from "./trusted-sale-relay";

/**
 * The launcher against a chain in memory, with no network: the accounts as
 * the program and DAMM v2 write them, and a SenderRpc that runs `launch`,
 * `payout`, `close_ticket` and the associated token program's idempotent
 * creation the way the programs do, with the limits measured in the program's
 * tests (64 trace entries, 64 accounts, the compute budget).
 */

const SOL = 1_000_000_000n;
const M0 = 50n * SOL;
const TEMPLATE = launchTemplate(M0);
/** Bench's devnet DAMM v2 config. */
const CONFIG = address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu");
const URI = `https://arweave.net/${"L".repeat(43)}`;
/** The cluster's clock when a test starts, and the owner's close a minute before. */
const NOW = 1_800_000_000n;
const CLOSED_AT = NOW - 60n;

const TOKEN_ACCOUNT_RENT = rentFor(165);
const TICKET_RENT = rentFor(121);
const LAUNCH_RECORD_RENT = rentFor(191);
/** DAMM v2's six accounts, as the devnet launches paid for them: 0.0196 SOL with Bench's two. */
const DAMM_RENT = 16_500_000n;

// ---------------------------------------------------------------- accounts as the programs write them

type Ledger = Map<Address, ChainAccount>;

const POOL_DISCRIMINATOR = [241, 154, 109, 4, 17, 177, 109, 188];
const POSITION_DISCRIMINATOR = [170, 188, 143, 228, 122, 64, 247, 208];

/** A DAMM v2 pool account with `pool`'s fields where damm-pool.ts reads them. */
function encodePool(pool: DammPool): Uint8Array {
  const data = new Uint8Array(DAMM_POOL_SIZE);
  data.set(POOL_DISCRIMINATOR);
  const key = (at: number, value: Address) =>
    data.set(getAddressEncoder().encode(value), at);
  const u64 = (at: number, value: bigint) =>
    data.set(getU64Encoder().encode(value), at);
  const u128 = (at: number, value: bigint) =>
    data.set(getU128Encoder().encode(value), at);
  // A 256-bit number, little-endian: its low 128 bits, then its high 128.
  const u256 = (at: number, value: bigint) => {
    u128(at, BigInt.asUintN(128, value));
    u128(at + 16, value >> 128n);
  };
  u64(8, pool.fee.cliffFeeNumerator);
  data[16] = pool.fee.baseFeeMode;
  data.set(getU16Encoder().encode(pool.fee.numberOfPeriod), 22);
  data.set(getU32Encoder().encode(pool.fee.sqrtPriceStepBps), 24);
  data.set(getU32Encoder().encode(pool.fee.schedulerExpirationDuration), 28);
  u64(32, pool.fee.reductionFactor);
  data[48] = pool.protocolFeePercent;
  data[50] = pool.referralFeePercent;
  data[56] = pool.dynamicFee ? 1 : 0;
  u128(152, pool.initSqrtPrice);
  key(168, pool.tokenAMint);
  key(200, pool.tokenBMint);
  key(232, pool.tokenAVault);
  key(264, pool.tokenBVault);
  u128(360, pool.liquidity);
  u128(424, pool.sqrtMinPrice);
  u128(440, pool.sqrtMaxPrice);
  u128(456, pool.sqrtPrice);
  u64(472, pool.activationPoint);
  data[480] = pool.activationType;
  data[481] = pool.poolStatus;
  data[484] = pool.collectFeeMode;
  u256(488, pool.feeAPerLiquidity);
  u256(520, pool.feeBPerLiquidity);
  u128(552, pool.permanentLockLiquidity);
  key(648, pool.creator);
  return data;
}

/** A DAMM v2 position account with `position`'s fields where damm-pool.ts reads them. */
function encodePosition(position: DammPosition): Uint8Array {
  const data = new Uint8Array(DAMM_POSITION_SIZE);
  data.set(POSITION_DISCRIMINATOR);
  // A 256-bit number, little-endian: its low 128 bits, then its high 128.
  const u256 = (at: number, value: bigint) => {
    data.set(getU128Encoder().encode(BigInt.asUintN(128, value)), at);
    data.set(getU128Encoder().encode(value >> 128n), at + 16);
  };
  data.set(getAddressEncoder().encode(position.pool), 8);
  data.set(getAddressEncoder().encode(position.nftMint), 40);
  u256(72, position.feeAPerTokenCheckpoint);
  u256(104, position.feeBPerTokenCheckpoint);
  data.set(getU64Encoder().encode(position.feeAPending), 136);
  data.set(getU64Encoder().encode(position.feeBPending), 144);
  data.set(getU128Encoder().encode(position.unlockedLiquidity), 152);
  data.set(getU128Encoder().encode(position.vestedLiquidity), 168);
  data.set(getU128Encoder().encode(position.permanentLockedLiquidity), 184);
  return data;
}

/** A classic SPL token account's 165 bytes. */
function tokenAccountData(fields: {
  mint: Address;
  owner: Address;
  amount: bigint;
}): Uint8Array {
  return Uint8Array.from(
    getTokenEncoder().encode({
      mint: fields.mint,
      owner: fields.owner,
      amount: fields.amount,
      delegate: none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: 0n,
      closeAuthority: none(),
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
    tokenAccountData({ mint: token.mint, owner: token.owner, amount })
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
  | "create-token-account"
  | "launch"
  | "payout"
  | "close-ticket"
  | "reseed"
  | "collect-fees"
  | "sweep-treasury"
  | "dlmm-create-pool"
  | "dlmm-launch"
  | "dlmm-collect-fees";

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
      if (program === ASSOCIATED_TOKEN_PROGRAM_ADDRESS && data[0] === 1)
        kind = "create-token-account";
      else if (program !== BENCH_PROGRAM_ADDRESS)
        throw new Error("An instruction of a program the launcher never calls");
      else if (startsWith(data, LAUNCH_DISCRIMINATOR)) kind = "launch";
      else if (startsWith(data, PAYOUT_DISCRIMINATOR)) kind = "payout";
      else if (startsWith(data, CLOSE_TICKET_DISCRIMINATOR))
        kind = "close-ticket";
      else if (startsWith(data, RESEED_DISCRIMINATOR)) kind = "reseed";
      else if (startsWith(data, COLLECT_FEES_DISCRIMINATOR))
        kind = "collect-fees";
      else if (startsWith(data, SWEEP_TREASURY_DISCRIMINATOR))
        kind = "sweep-treasury";
      else if (startsWith(data, DLMM_CREATE_POOL_DISCRIMINATOR))
        kind = "dlmm-create-pool";
      else if (startsWith(data, DLMM_LAUNCH_DISCRIMINATOR))
        kind = "dlmm-launch";
      else if (startsWith(data, DLMM_COLLECT_FEES_DISCRIMINATOR))
        kind = "dlmm-collect-fees";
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
  /** Added to what the presale buys, as DAMM v2's rounding may. */
  boughtOffset: bigint;
  /** Changes what a launch leaves behind, before it's committed. */
  tamperLaunch?: (ledger: Ledger, a: LaunchAddresses) => void;
  /** The program refuses every payout (as after a bad upgrade). */
  payoutsRefused: boolean;
  /** The tokens whose price a finishing sell can bring to the pool's minimum: `reseed` runs for these. */
  priceAtMinimum: Set<Address>;
  /** Changes what a DLMM Pro launch's second step leaves behind, before it's committed. */
  tamperDlmmLaunch?: (ledger: Ledger, token: RecordedToken) => void;
  /**
   * Calls a DLMM Pro launch's first step makes on top of its 42, as a later
   * build of DLMM Pro or of Bench's program might.
   */
  extraFirstStepCalls: number;
};

/** The limits measured in the program's tests (tests/payout.rs). */
const MAX_TRACE = 64;
const MAX_ACCOUNTS = 64;

type Ran = { trace: number; units: bigint };

/** The associated token program's CreateIdempotent. */
async function runCreateTokenAccount(
  ledger: Ledger,
  [payer, ata, owner, mint]: Address[]
): Promise<Ran> {
  const [expected] = await findAssociatedTokenPda({
    owner,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  if (ata !== expected)
    throw new Refused("InvalidSeeds", "not the associated address");
  const existing = readTokenAt(ledger, ata);
  if (existing) {
    // InvalidOwner: the account is there, but no longer its wallet's.
    if (existing.owner !== owner) throw custom(0, "InvalidOwner");
    if (existing.mint !== mint)
      throw new Refused("InvalidAccountData", "another mint");
    return { trace: 1, units: 3_000n };
  }
  // Lamports someone sent there beforehand count towards the rent.
  const held = ledger.get(ata)?.lamports ?? 0n;
  if (held < TOKEN_ACCOUNT_RENT)
    debit(ledger, payer, TOKEN_ACCOUNT_RENT - held);
  ledger.set(ata, {
    address: ata,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: held < TOKEN_ACCOUNT_RENT ? TOKEN_ACCOUNT_RENT : held,
    executable: false,
    data: tokenAccountData({ mint, owner, amount: 0n }),
  });
  // The instruction and its four CPIs.
  return { trace: 5, units: 18_000n };
}

async function settingsOf(ledger: Ledger) {
  const [global] = await findGlobalPda();
  const account = ledger.get(global);
  if (!account) throw custom(3012, "AccountNotInitialized");
  return getGlobalDecoder().decode(account.data);
}

/** `launch`, as launch.rs does it. */
async function runLaunch(
  ledger: Ledger,
  accounts: Address[],
  data: Uint8Array,
  env: Env
): Promise<Ran> {
  const [payer, , stateAddress] = accounts;
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const global = await settingsOf(ledger);
  const a = await findLaunchAddresses({
    mint: state.mint,
    dammConfig: global.dammConfig,
  });
  const [globalAddress] = await findGlobalPda();
  const expected = [
    payer,
    globalAddress,
    stateAddress,
    a.launchRecord,
    state.mint,
    WSOL_MINT_ADDRESS,
    a.tokenVault,
    a.saleVault,
    a.payoutVault,
    a.launchPayer,
    a.launchWsol,
    a.poolCreator,
    a.positionNftMint,
    a.positionNftAccount,
    global.dammConfig,
    a.poolAuthority,
    a.pool,
    a.position,
    a.dammTokenAVault,
    a.dammTokenBVault,
    TOKEN_PROGRAM_ADDRESS,
    TOKEN_2022_PROGRAM_ADDRESS,
    SYSTEM_PROGRAM,
    a.dammEventAuthority,
    DAMM_V2_PROGRAM_ADDRESS,
  ];
  if (
    accounts.length !== expected.length ||
    expected.some((account, i) => accounts[i] !== account)
  )
    throw custom(2006, "ConstraintSeeds");
  // The launch record is created here: a second launch finds it in use.
  if (readRecord(ledger, a.launchRecord)) throw custom(0, "already in use");
  if (state.phase !== SalePhase.Closed) throw custom(6050, "SaleNotClosed");
  if (env.now >= state.closedAt + CLOSE_LAPSE)
    throw custom(6051, "CloseLapsed");
  if (global.dammConfig === SYSTEM_PROGRAM || global.startingMarketCap === 0n)
    throw custom(6052, "LaunchSettingsNotSet");
  // The switch says where launches go: this one runs only on DAMM v2.
  if (global.launchAmm !== AMM_DAMM_V2) throw custom(6096, "WrongLaunchAmm");
  if (state.presaleTotal === 0n) throw custom(6053, "EmptySale");

  const rentBudget = getU64Decoder().decode(data, 8);
  const template = launchTemplate(global.startingMarketCap);
  const presale = state.presaleTotal;
  const bought = presaleTokens(template, presale) + env.boughtOffset;

  // The payer lends the budget and pays for Bench's three accounts; the
  // budget's rest and the wrapped-SOL account's rent come back.
  debit(
    ledger,
    payer,
    rentBudget + LAUNCH_RECORD_RENT + 2n * TOKEN_ACCOUNT_RENT
  );
  if (rentBudget < DAMM_RENT) throw custom(1, "insufficient lamports");
  credit(ledger, payer, rentBudget - DAMM_RENT + TOKEN_ACCOUNT_RENT);
  debit(ledger, a.saleVault, presale);

  const put = (
    at: Address,
    owner: Address,
    lamports: bigint,
    bytes: Uint8Array
  ) =>
    ledger.set(at, {
      address: at,
      owner,
      lamports,
      executable: false,
      data: bytes,
    });
  put(
    a.launchRecord,
    BENCH_PROGRAM_ADDRESS,
    LAUNCH_RECORD_RENT,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint: state.mint,
        pool: a.pool,
        position: a.position,
        launchedAt: env.now,
        tokensBought: bought,
        unpaidTickets: state.depositors,
        bump: 255,
        payoutVaultBump: 254,
        positionNftMintBump: 253,
        restartPending: false,
        pulls: 0,
        lastPullAt: 0n,
        amm: 0,
        reserved: new Uint8Array(50),
      })
    )
  );
  put(
    a.payoutVault,
    TOKEN_PROGRAM_ADDRESS,
    TOKEN_ACCOUNT_RENT,
    tokenAccountData({ mint: state.mint, owner: stateAddress, amount: bought })
  );
  put(
    a.pool,
    DAMM_V2_PROGRAM_ADDRESS,
    rentFor(DAMM_POOL_SIZE),
    encodePool({
      fee: {
        cliffFeeNumerator: 15_000_000n,
        baseFeeMode: 3,
        numberOfPeriod: 19,
        sqrtPriceStepBps: template.feeSqrtPriceStepBps,
        schedulerExpirationDuration: 0xffff_ffff,
        reductionFactor: 600_000n,
      },
      protocolFeePercent: 20,
      referralFeePercent: 20,
      dynamicFee: false,
      initSqrtPrice: template.sqrtMinPrice,
      tokenAMint: state.mint,
      tokenBMint: WSOL_MINT_ADDRESS,
      tokenAVault: a.dammTokenAVault,
      tokenBVault: a.dammTokenBVault,
      liquidity: template.launchLiquidity,
      sqrtMinPrice: template.sqrtMinPrice,
      sqrtMaxPrice: DAMM_MAX_SQRT_PRICE,
      sqrtPrice: openingSqrtPrice(template, presale),
      activationPoint: env.now,
      activationType: 1,
      poolStatus: 0,
      collectFeeMode: 1,
      feeAPerLiquidity: 0n,
      feeBPerLiquidity: 0n,
      permanentLockLiquidity: template.anchorLiquidity,
      creator: stateAddress,
    })
  );
  put(
    a.position,
    DAMM_V2_PROGRAM_ADDRESS,
    rentFor(DAMM_POSITION_SIZE),
    encodePosition({
      pool: a.pool,
      nftMint: a.positionNftMint,
      feeAPerTokenCheckpoint: 0n,
      feeBPerTokenCheckpoint: 0n,
      feeAPending: 0n,
      feeBPending: 0n,
      unlockedLiquidity: template.launchLiquidity - template.anchorLiquidity,
      vestedLiquidity: 0n,
      permanentLockedLiquidity: template.anchorLiquidity,
    })
  );
  // A Token-2022 account: the same first 165 bytes, then its extensions.
  const nft = new Uint8Array(170);
  nft.set(
    tokenAccountData({
      mint: a.positionNftMint,
      owner: stateAddress,
      amount: 1n,
    })
  );
  nft[165] = 2;
  put(a.positionNftAccount, TOKEN_2022_PROGRAM_ADDRESS, rentFor(170), nft);
  put(
    a.dammTokenAVault,
    TOKEN_PROGRAM_ADDRESS,
    TOKEN_ACCOUNT_RENT,
    tokenAccountData({
      mint: state.mint,
      owner: a.poolAuthority,
      amount: TOTAL_SUPPLY - 3n - bought,
    })
  );
  put(
    a.dammTokenBVault,
    TOKEN_PROGRAM_ADDRESS,
    TOKEN_ACCOUNT_RENT,
    tokenAccountData({
      mint: WSOL_MINT_ADDRESS,
      owner: a.poolAuthority,
      amount: presale,
    })
  );
  // The supply is in the pool, dust aside.
  setTokenAmount(ledger, a.tokenVault, 3n);
  setData(
    ledger,
    stateAddress,
    Uint8Array.from(
      getTokenStateEncoder().encode({ ...state, phase: SalePhase.Live })
    )
  );
  env.tamperLaunch?.(ledger, a);
  return { trace: 41, units: 201_000n };
}

/** `payout`, as payout.rs does it. */
async function runPayout(
  ledger: Ledger,
  accounts: Address[],
  env: Env
): Promise<Ran> {
  if (env.payoutsRefused) throw custom(6000, "refused");
  const [, benchPayer, stateAddress, recordAddress, payoutVault, tokenVault] =
    accounts;
  const pairs = accounts.slice(7);
  const global = await settingsOf(ledger);
  if (global.benchPayer !== benchPayer) throw custom(6024, "NotBenchPayer");
  const state = readState(ledger, stateAddress);
  const record = readRecord(ledger, recordAddress);
  const vault = readTokenAt(ledger, payoutVault);
  // Before the launch there is no record; after the last ticket, no vault.
  if (!state || !record || !vault) throw custom(3012, "AccountNotInitialized");
  if (pairs.length % 2 !== 0) throw custom(6066, "OddPayoutAccounts");

  let trace = 1;
  let units = 15_000n;
  let unpaid = record.unpaidTickets;
  let left = vault.amount;
  const paid: Address[] = [];
  for (let i = 0; i < pairs.length; i += 2) {
    const [ticketAddress, destination] = [pairs[i], pairs[i + 1]];
    const held = ledger.get(ticketAddress);
    // Closed (paid before): skipped, so a resent batch is harmless.
    if (!held || (held.owner === SYSTEM_PROGRAM && held.data.length === 0))
      continue;
    const ticket = readTicketAt(ledger, ticketAddress);
    if (!ticket || ticket.mint !== state.mint)
      throw custom(6067, "WrongPayoutTicket");
    if (ticket.amount === 0n) continue;
    const to = readTokenAt(ledger, destination);
    if (!to || to.mint !== state.mint || to.owner !== ticket.depositor)
      throw custom(6068, "WrongPayoutDestination");
    const tokens = (ticket.amount * record.tokensBought) / state.presaleTotal;
    // Zeroed first, so the same ticket named again is paid once.
    setData(
      ledger,
      ticketAddress,
      Uint8Array.from(getTicketEncoder().encode({ ...ticket, amount: 0n }))
    );
    unpaid -= 1;
    if (tokens > 0n) {
      left -= tokens;
      setTokenAmount(ledger, destination, to.amount + tokens);
      trace += 1;
    }
    units += 4_500n;
    paid.push(ticketAddress);
  }
  setData(
    ledger,
    recordAddress,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({ ...record, unpaidTickets: unpaid })
    )
  );
  if (unpaid === 0) {
    // The flooring dust joins the unsold tokens, and the vault closes.
    if (left > 0n) {
      const unsold = readTokenAt(ledger, tokenVault);
      setTokenAmount(ledger, tokenVault, (unsold?.amount ?? 0n) + left);
      trace += 1;
    }
    credit(ledger, benchPayer, ledger.get(payoutVault)?.lamports ?? 0n);
    ledger.delete(payoutVault);
    trace += 1;
    units += 9_000n;
  } else {
    setTokenAmount(ledger, payoutVault, left);
  }
  for (const ticketAddress of paid) {
    credit(ledger, benchPayer, ledger.get(ticketAddress)?.lamports ?? 0n);
    ledger.delete(ticketAddress);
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

/** `reseed`: refused until the token's price is within a finishing sell of the minimum. */
async function runReseed(
  ledger: Ledger,
  [, , recordAddress]: Address[],
  env: Env
): Promise<Ran> {
  const record = readRecord(ledger, recordAddress);
  if (!record) throw custom(3012, "AccountNotInitialized");
  if (!record.restartPending) throw anchorError(6078, "NoRestartPending");
  if (!env.priceAtMinimum.has(record.mint))
    throw anchorError(6079, "PriceNotAtMinimum");
  setData(
    ledger,
    recordAddress,
    Uint8Array.from(
      getLaunchRecordEncoder().encode({ ...record, restartPending: false })
    )
  );
  // The wrapped-SOL account's rent is lent and returned within the instruction.
  return { trace: 9, units: 86_806n };
}

/**
 * What a position is owed in SOL, as DAMM v2 counts it: what is pending, and
 * what its liquidity has earned since its checkpoint (the pool's counter is
 * scaled by 2^128).
 */
function feesOwed(pool: DammPool, position: DammPosition): bigint {
  const liquidity =
    position.unlockedLiquidity +
    position.vestedLiquidity +
    position.permanentLockedLiquidity;
  const growth = BigInt.asUintN(
    256,
    pool.feeBPerLiquidity - position.feeBPerTokenCheckpoint
  );
  return position.feeBPending + ((liquidity * growth) >> 128n);
}

/**
 * `collect_fees`, as fees.rs does it: DAMM v2 pays the position's fees out,
 * Bench's half goes to `["bench_fees"]`, and the owner's half, with the odd
 * lamport, stays in the token's SOL vault.
 */
async function runCollectFees(
  ledger: Ledger,
  accounts: Address[]
): Promise<Ran> {
  const [payer, stateAddress, recordAddress] = accounts;
  const state = readState(ledger, stateAddress);
  const record = readRecord(ledger, recordAddress);
  if (!state || !record) throw custom(3012, "AccountNotInitialized");
  const global = await settingsOf(ledger);
  const a = await findLaunchAddresses({
    mint: state.mint,
    dammConfig: global.dammConfig,
  });
  const [tokenState] = await findTokenStatePda({ owner: state.owner });
  const [pullWsol] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [PULL_WSOL_SEED, getAddressEncoder().encode(state.mint)],
  });
  const [benchFees] = await findBenchFeesPda();
  // The pool and the position are the record's; the owner's wallet isn't named.
  const expected = [
    payer,
    tokenState,
    a.launchRecord,
    state.mint,
    WSOL_MINT_ADDRESS,
    a.tokenVault,
    a.saleVault,
    pullWsol,
    benchFees,
    a.poolAuthority,
    record.pool,
    record.position,
    a.positionNftAccount,
    a.dammTokenAVault,
    a.dammTokenBVault,
    TOKEN_PROGRAM_ADDRESS,
    SYSTEM_PROGRAM,
    a.dammEventAuthority,
    DAMM_V2_PROGRAM_ADDRESS,
  ];
  if (
    accounts.length !== expected.length ||
    expected.some((account, i) => accounts[i] !== account)
  )
    throw custom(2006, "ConstraintSeeds");
  if (state.phase !== SalePhase.Live) throw anchorError(6074, "NotLive");

  // The payer lends the wrapped-SOL account's rent, and has it back before
  // the instruction ends.
  debit(ledger, payer, TOKEN_ACCOUNT_RENT);
  credit(ledger, payer, TOKEN_ACCOUNT_RENT);

  const pool = decodeDammPool(ledger.get(record.pool)!.data);
  const position = decodeDammPosition(ledger.get(record.position)!.data);
  const fees = feesOwed(pool, position);
  const half = fees / 2n;
  // Nothing for Bench: no fees, or its account doesn't exist yet and
  // couldn't take a half this small.
  if (
    half === 0n ||
    (ledger.get(benchFees)?.lamports ?? 0n) + half < rentFor(0)
  )
    throw anchorError(6083, "NothingToCollect");
  // DAMM v2 pays everything the position is owed and moves its checkpoint.
  setData(
    ledger,
    record.position,
    encodePosition({
      ...position,
      feeBPerTokenCheckpoint: pool.feeBPerLiquidity,
      feeBPending: 0n,
    })
  );
  credit(ledger, benchFees, half);
  credit(ledger, a.saleVault, fees - half);
  return { trace: 9, units: 56_900n };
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
    throw anchorError(6070, "TreasuryNotSet");
  if (treasury !== global.treasury) throw anchorError(6071, "WrongTreasury");
  const lamports = (ledger.get(benchFees)?.lamports ?? 0n) - rentFor(0);
  if (lamports <= 0n) throw anchorError(6072, "NothingToSweep");
  if ((ledger.get(treasury)?.lamports ?? 0n) + lamports < rentFor(0))
    throw anchorError(6073, "TreasuryBelowRent");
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
 * beforehand, as the program's tests pin them (tests/dlmm_launch.rs): 60 of
 * a transaction's 64 together.
 */
const DLMM_CREATE_POOL_CALLS = 42;
const DLMM_LAUNCH_CALLS = 18;
/**
 * The compute units the made-up chain charges the first step, and for each
 * call more than the 42: within what the program's tests measured (205,868
 * to 246,368 alone, up to 281,299 with every address funded below its rent).
 */
const DLMM_CREATE_POOL_UNITS = 226_000n;
const DLMM_UNITS_PER_EXTRA_CALL = 1_500n;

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
 * the launch payer and its wrapped SOL (benchAddressesOf), the account that
 * shows DLMM Pro a base unit of the token, the settings and the token's
 * DLMM Pro record.
 */
async function benchAccountsOf(token: RecordedToken) {
  const mint = address(token.mint);
  const a = await benchAddressesOf(mint);
  const [[global], [dlmmSettings], [launchTokens], dlmmRecord] =
    await Promise.all([
      findGlobalPda(),
      findDlmmSettingsPda(),
      getProgramDerivedAddress({
        programAddress: BENCH_PROGRAM_ADDRESS,
        seeds: [LAUNCH_TOKENS_SEED, getAddressEncoder().encode(mint)],
      }),
      dlmmRecordAddress(mint),
    ]);
  return { ...a, global, dlmmSettings, launchTokens, dlmmRecord };
}

const namesExactly = (accounts: Address[], expected: Address[]) =>
  accounts.length === expected.length &&
  expected.every((account, i) => accounts[i] === account);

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
 * only): its accounts must be the ones the real program named for that
 * token, then the program's refusals come in its order, and DLMM Pro's for
 * a pool that exists already. The payer pays the record's rent and that of
 * the two token accounts DLMM Pro is shown, and lends the budget; what DLMM
 * Pro's rent leaves of the budget comes back, with those two accounts'
 * rent, which the step closes again. It writes the record and the account
 * that holds the position's NFT.
 *
 * SOL sent beforehand to the nine addresses DLMM Pro creates makes it create
 * each in more calls: two more below its rent, and here one more above it.
 * The program's tests measured 60 calls with every one below its rent, as
 * here, and 50 with every one above, one fewer than here: either way the
 * two steps make more than a transaction's 64, and the first alone doesn't.
 * Three addresses below their rent are enough: 42 + 6 + 18 = 66. SOL on
 * Bench's own three addresses of the step adds no call.
 */
async function runDlmmCreatePool(
  ledger: Ledger,
  accounts: Address[],
  data: Uint8Array,
  env: Env
): Promise<Ran> {
  const [payer, , , stateAddress] = accounts;
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const global = await settingsOf(ledger);
  const settings = await dlmmSettingsOf(ledger);
  if (!settings) throw custom(3012, "AccountNotInitialized");
  const token = recordedTokenOfMint(state.mint);
  const a = await benchAccountsOf(token);
  const expected = [
    payer,
    a.global,
    a.dlmmSettings,
    stateAddress,
    a.dlmmRecord,
    state.mint,
    WSOL_MINT_ADDRESS,
    a.launchPayer,
    a.tokenVault,
    a.launchTokens,
    a.launchWsol,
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
    BENCH_EVENT_AUTHORITY,
    BENCH_PROGRAM_ADDRESS,
  ];
  if (!namesExactly(accounts, expected)) throw custom(2006, "ConstraintSeeds");
  // The record is created here: a second first step finds it in use.
  if (readDlmmRecordAt(ledger, a.dlmmRecord)) throw custom(0, "already in use");
  if (global.launchAmm !== AMM_DLMM_PRO) throw custom(6096, "WrongLaunchAmm");
  if (state.phase !== SalePhase.Closed) throw custom(6050, "SaleNotClosed");
  if (env.now >= state.closedAt + CLOSE_LAPSE)
    throw custom(6051, "CloseLapsed");
  if (settings.startingMarketCap === 0n || settings.floorSqrtPrice === 0n)
    throw custom(6102, "DlmmSettingsNotSet");
  if (settings.startingMarketCap !== global.startingMarketCap)
    throw custom(6103, "DlmmTemplateStale");
  if (state.presaleTotal === 0n) throw custom(6053, "EmptySale");
  // A pair has one launch pool. Where someone else's stands, DLMM Pro's
  // creation fails in the System Program, as the record's does above.
  if (inUse(ledger, address(token.pool))) throw custom(0, "already in use");

  let calls = DLMM_CREATE_POOL_CALLS + env.extraFirstStepCalls;
  for (const at of createdByFirstStep(token)) {
    const held = ledger.get(at)?.lamports ?? 0n;
    if (held > 0n) calls += held < DLMM_LEAST_RENT ? 2 : 1;
  }
  // The payer pays for the record and for the two token accounts DLMM Pro
  // is shown, and lends the budget. DLMM Pro's rent is paid from the budget
  // and, once those two are closed, from their rent; the rest comes back.
  const rentBudget = getU64Decoder().decode(data, 8);
  debit(ledger, payer, DLMM_RECORD_RENT + 2n * TOKEN_ACCOUNT_RENT + rentBudget);
  if (rentBudget + 2n * TOKEN_ACCOUNT_RENT < DLMM_RENT)
    throw custom(1, "insufficient lamports");
  credit(ledger, payer, rentBudget + 2n * TOKEN_ACCOUNT_RENT - DLMM_RENT);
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
  const [payer, , stateAddress, recordAddress] = accounts;
  const state = readState(ledger, stateAddress);
  if (!state) throw custom(3012, "AccountNotInitialized");
  const dlmm = readDlmmRecordAt(ledger, recordAddress);
  if (!dlmm) throw custom(3012, "AccountNotInitialized");
  const global = await settingsOf(ledger);
  const token = recordedTokenOfMint(state.mint);
  const a = await benchAccountsOf(token);
  const expected = [
    payer,
    a.global,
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
    BENCH_EVENT_AUTHORITY,
    BENCH_PROGRAM_ADDRESS,
  ];
  if (!namesExactly(accounts, expected)) throw custom(6105, "WrongDlmmAccount");
  // The launch record is created here: a second launch finds it in use.
  if (readRecord(ledger, a.launchRecord)) throw custom(0, "already in use");
  if (global.launchAmm !== AMM_DLMM_PRO) throw custom(6096, "WrongLaunchAmm");
  if (state.phase !== SalePhase.Closed) throw custom(6050, "SaleNotClosed");
  if (env.now >= state.closedAt + CLOSE_LAPSE)
    throw custom(6051, "CloseLapsed");
  const presale = state.presaleTotal;
  if (presale === 0n) throw custom(6053, "EmptySale");
  const launch = recordedLaunch(token.name);
  if (presale !== BigInt(launch.presaleLamports))
    throw new Error("the made-up chain has the recorded sale's accounts only");

  // The payer pays for the launch record and the payout vault; the launch's
  // wrapped-SOL account is lent its rent, which comes back.
  debit(ledger, payer, LAUNCH_RECORD_RENT + 2n * TOKEN_ACCOUNT_RENT);
  credit(ledger, payer, TOKEN_ACCOUNT_RENT);
  debit(ledger, a.saleVault, presale);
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
      amount: presale,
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
        reserved: new Uint8Array(50),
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
  return { trace: DLMM_LAUNCH_CALLS, units: 127_000n };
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
        instruction.kind === "create-token-account"
          ? await runCreateTokenAccount(work, instruction.accounts)
          : instruction.kind === "launch"
            ? await runLaunch(work, instruction.accounts, instruction.data, env)
            : instruction.kind === "payout"
              ? await runPayout(work, instruction.accounts, env)
              : instruction.kind === "reseed"
                ? await runReseed(work, instruction.accounts, env)
                : instruction.kind === "collect-fees"
                  ? await runCollectFees(work, instruction.accounts)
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
 * them from the mint whichever AMM the token launches on; here they come
 * from their seeds, not from the app's helpers.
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
/** A sale of a DAMM v2 world (`world`): its addresses are those of a DAMM v2 launch. */
type Sale = SaleOf<LaunchAddresses>;
/** A sale of a DLMM Pro world (`launchWorld`): Bench's own addresses of its launch. */
type BenchSale = SaleOf<BenchAddresses>;

/**
 * What sets a world's AMM apart: where its sales' addresses come from, and
 * what its global settings hold unless a test says otherwise.
 */
type WorldAmm<A extends BenchAddresses> = {
  addressesOf: (mint: Address) => Promise<A>;
  startingMarketCap: bigint;
  launchAmm: number;
  dammConfig: Address;
  /** The DAMM v2 template fields the global settings hold for `m0`; null for zeros. */
  template: (m0: bigint) => {
    sqrtMinPrice: bigint;
    launchLiquidity: bigint;
    feeSqrtPriceStepBps: number;
  } | null;
};

/** DAMM v2's: its launch's addresses, Bench's devnet config and its template for 50 SOL. */
const DAMM_V2_WORLD: WorldAmm<LaunchAddresses> = {
  addressesOf: (mint) => findLaunchAddresses({ mint, dammConfig: CONFIG }),
  startingMarketCap: M0,
  launchAmm: AMM_DAMM_V2,
  dammConfig: CONFIG,
  template: (m0) => (m0 > 0n ? launchTemplate(m0) : null),
};

/**
 * DLMM Pro's, as the program reads the global settings for a DLMM Pro
 * launch: the starting market cap the recorded run launched at and the
 * switch on DLMM Pro. A DLMM Pro launch reads nothing else of them (its
 * template is in the DLMM Pro settings, `setDlmmSettings`), so the DAMM v2
 * template's fields are zeros and no DAMM v2 config is named.
 */
const DLMM_PRO_WORLD: WorldAmm<BenchAddresses> = {
  addressesOf: benchAddressesOf,
  startingMarketCap: RECORDED_M0,
  launchAmm: AMM_DLMM_PRO,
  dammConfig: SYSTEM_PROGRAM,
  template: () => null,
};

async function worldOf<A extends BenchAddresses>(
  amm: WorldAmm<A>,
  options: { balance?: bigint; settings?: boolean } = {}
) {
  const chain = createFakeChain();
  const payer = await testPayer();
  await deployPrograms(chain, { benchPayer: payer.address });
  const [globalAddress, globalBump] = await findGlobalPda();
  /** The global settings with the launch settings in place (or without). */
  const setSettings = (
    settings: {
      benchPayer?: Address;
      dammConfig?: Address;
      startingMarketCap?: bigint;
      /** Where new launches go: the world's AMM unless set. */
      launchAmm?: number;
    } = {}
  ) => {
    const m0 = settings.startingMarketCap ?? amm.startingMarketCap;
    const template = amm.template(m0);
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
          dammConfig: settings.dammConfig ?? amm.dammConfig,
          startingMarketCap: m0,
          sqrtMinPrice: template?.sqrtMinPrice ?? 0n,
          launchLiquidity: template?.launchLiquidity ?? 0n,
          feeSqrtPriceStepBps: template?.feeSqrtPriceStepBps ?? 0,
          // No treasury yet: unset reads as the zero address.
          treasury: SYSTEM_PROGRAM,
          benchFeesBump: 0,
          // No payer waits to confirm: unset reads as the zero address.
          pendingBenchPayer: SYSTEM_PROGRAM,
          // No admin waits to confirm either.
          pendingAdmin: SYSTEM_PROGRAM,
          launchAmm: settings.launchAmm ?? amm.launchAmm,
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
    boughtOffset: 0n,
    payoutsRefused: false,
    priceAtMinimum: new Set(),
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
    send: { sleep: clock.sleep, now: clock.now },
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
    token?: { owner: Address; mint: Address }
  ): Promise<SaleOf<A>> {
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
    const a = await amm.addressesOf(mint);
    credit(chain.accounts, a.saleVault, presale);
    const depositors: Address[] = [];
    const tickets: Address[] = [];
    for (const amount of deposits) {
      const depositor = (await generateKeyPairSigner()).address;
      const ticket = await findTicketAddress(mint, depositor);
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
            reserved: new Uint8Array(32),
          })
        ),
      });
      depositors.push(depositor);
      tickets.push(ticket);
    }
    return { owner, mint, state, depositors, deposits, tickets, presale, a };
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
      { owner: address(token.owner), mint: address(token.mint) }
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
/** Any world: what the helpers below take, whichever AMM its sales launch on. */
type AnyWorld = WorldOf<BenchAddresses>;
/** A DAMM v2 world (`world`). */
type World = WorldOf<LaunchAddresses>;

/** A world whose sales launch on DAMM v2, with its template for 50 SOL. */
const world = (options: { balance?: bigint; settings?: boolean } = {}) =>
  worldOf(DAMM_V2_WORLD, options);
/** A sale of a token of the recorded run, in any world. */
type RecordedSale = BenchSale & Recorded;

/**
 * A DAMM v2 world whose settings send new launches to DLMM Pro, with the
 * recorded run's DLMM Pro settings and its starting market cap of 100 SOL:
 * where a token can go either way.
 */
async function dlmmWorld(options: { balance?: bigint } = {}) {
  const w = await world(options);
  w.setSettings({ startingMarketCap: RECORDED_M0, launchAmm: AMM_DLMM_PRO });
  await w.setDlmmSettings();
  return w;
}

/**
 * A world whose tokens launch on DLMM Pro, and in which nothing of DAMM v2
 * runs: the global settings as a DLMM Pro launch reads them (DLMM_PRO_WORLD)
 * and the recorded run's DLMM Pro settings. Its sales' addresses are
 * Bench's own; a token launches only if it is one of the recorded run's
 * (`addRecordedSale`), whose DLMM Pro accounts the made-up chain has.
 */
async function launchWorld(
  options: { balance?: bigint; settings?: boolean } = {}
) {
  const w = await worldOf(DLMM_PRO_WORLD, options);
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

// ---------------------------------------------------------------- the fakes themselves

describe("the test's own stand-ins", () => {
  test("the pool and position are written where damm-pool.ts reads them", () => {
    const pool: DammPool = {
      fee: {
        cliffFeeNumerator: 15_000_000n,
        baseFeeMode: 3,
        numberOfPeriod: 19,
        sqrtPriceStepBps: 22_803,
        schedulerExpirationDuration: 0xffff_ffff,
        reductionFactor: 600_000n,
      },
      protocolFeePercent: 20,
      referralFeePercent: 21,
      dynamicFee: false,
      initSqrtPrice: TEMPLATE.sqrtMinPrice,
      tokenAMint: CONFIG,
      tokenBMint: WSOL_MINT_ADDRESS,
      tokenAVault: TOKEN_PROGRAM_ADDRESS,
      tokenBVault: TOKEN_2022_PROGRAM_ADDRESS,
      liquidity: TEMPLATE.launchLiquidity,
      sqrtMinPrice: TEMPLATE.sqrtMinPrice,
      sqrtMaxPrice: DAMM_MAX_SQRT_PRICE,
      sqrtPrice: 3n * TEMPLATE.sqrtMinPrice,
      activationPoint: NOW,
      activationType: 1,
      poolStatus: 0,
      collectFeeMode: 1,
      feeAPerLiquidity: (4n << 128n) + 5n,
      feeBPerLiquidity: (6n << 128n) + 7n,
      permanentLockLiquidity: TEMPLATE.anchorLiquidity,
      creator: DAMM_V2_PROGRAM_ADDRESS,
    };
    expect(decodeDammPool(encodePool(pool))).toEqual(pool);
    const position: DammPosition = {
      pool: CONFIG,
      nftMint: WSOL_MINT_ADDRESS,
      feeAPerTokenCheckpoint: (8n << 128n) + 9n,
      feeBPerTokenCheckpoint: (10n << 128n) + 11n,
      feeAPending: 1n,
      feeBPending: 2n,
      unlockedLiquidity: TEMPLATE.launchLiquidity - TEMPLATE.anchorLiquidity,
      vestedLiquidity: 3n,
      permanentLockedLiquidity: TEMPLATE.anchorLiquidity,
    };
    expect(decodeDammPosition(encodePosition(position))).toEqual(position);
  });
});

// ---------------------------------------------------------------- the read-back

/** A world with one sale that launchToken has launched and read back. */
async function launched(deposits: bigint[] = DEPOSITS) {
  const w = await world();
  const sale = await w.addSale(deposits);
  expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  return { w, sale };
}

/**
 * A DLMM Pro world (`launchWorld`) with one recorded sale that launchToken
 * has launched on DLMM Pro and read back: the 1 SOL sale, from one
 * depositor unless `options` say otherwise.
 */
async function launchedSale(
  name = "launch-3",
  options: { deposits?: bigint[]; depositors?: number; balance?: bigint } = {}
) {
  const w = await launchWorld({ balance: options.balance });
  const sale = await w.addRecordedSale(name, options);
  expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  return { w, sale };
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

const patchPool = (w: World, sale: Sale, change: Partial<DammPool>) =>
  setData(
    w.chain.accounts,
    sale.a.pool,
    encodePool({
      ...decodeDammPool(w.chain.accounts.get(sale.a.pool)!.data),
      ...change,
    })
  );
const patchFee = (w: World, sale: Sale, change: Partial<DammPool["fee"]>) =>
  patchPool(w, sale, {
    fee: {
      ...decodeDammPool(w.chain.accounts.get(sale.a.pool)!.data).fee,
      ...change,
    },
  });
const patchPosition = (w: World, sale: Sale, change: Partial<DammPosition>) =>
  setData(
    w.chain.accounts,
    sale.a.position,
    encodePosition({
      ...decodeDammPosition(w.chain.accounts.get(sale.a.position)!.data),
      ...change,
    })
  );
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

describe("verifyLaunch: the read-back of a launch", () => {
  test("a launch as the program and DAMM v2 leave it passes every check", async () => {
    const { w, sale } = await launched();
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
  });

  /** One thing wrong, and the checks that must name it: exactly those. */
  const wrong: Array<
    [
      what: string,
      failed: LaunchCheck[],
      tamper: (w: World, sale: Sale) => void,
    ]
  > = [
    [
      "the token state isn't live: what the presale was can't be told either",
      ["token-live", "tokens-bought", "pool-presale"],
      (w, sale) => patchState(w, sale, { phase: SalePhase.Closed }),
    ],
    [
      "the record names another pool",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { pool: STRANGER }),
    ],
    [
      "the record names another position",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { position: STRANGER }),
    ],
    [
      "the record names another mint",
      ["launch-record"],
      (w, sale) => patchRecord(w, sale, { mint: STRANGER }),
    ],
    [
      "there is no launch record",
      ["launch-record", "tokens-bought"],
      (w, sale) => w.chain.accounts.delete(sale.a.launchRecord),
    ],
    [
      "nothing lives at the pool's address",
      [
        "pool",
        "pool-range",
        "pool-liquidity",
        "pool-anchor",
        "pool-fee",
        "pool-fee-in-sol",
        "pool-creator",
      ],
      (w, sale) => w.chain.accounts.delete(sale.a.pool),
    ],
    [
      "the pool's account isn't DAMM v2's",
      [
        "pool",
        "pool-range",
        "pool-liquidity",
        "pool-anchor",
        "pool-fee",
        "pool-fee-in-sol",
        "pool-creator",
      ],
      (w, sale) =>
        w.chain.set({
          ...w.chain.accounts.get(sale.a.pool)!,
          owner: BENCH_PROGRAM_ADDRESS,
        }),
    ],
    [
      "the pool pairs the token with something else than wrapped SOL",
      ["pool"],
      (w, sale) => patchPool(w, sale, { tokenBMint: STRANGER }),
    ],
    [
      "the pool is another token's",
      ["pool"],
      (w, sale) => patchPool(w, sale, { tokenAMint: STRANGER }),
    ],
    [
      "the pool keeps its SOL in another vault",
      ["pool"],
      (w, sale) => patchPool(w, sale, { tokenBVault: STRANGER }),
    ],
    [
      "the range starts above the template's price",
      ["pool-range"],
      (w, sale) =>
        patchPool(w, sale, { sqrtMinPrice: TEMPLATE.sqrtMinPrice + 1n }),
    ],
    [
      "the range ends below DAMM v2's maximum",
      ["pool-range"],
      (w, sale) =>
        patchPool(w, sale, { sqrtMaxPrice: DAMM_MAX_SQRT_PRICE - 1n }),
    ],
    [
      "the pool holds less than the template's liquidity",
      ["pool-liquidity"],
      (w, sale) =>
        patchPool(w, sale, { liquidity: TEMPLATE.launchLiquidity - 1n }),
    ],
    [
      "nothing is locked for good",
      ["pool-anchor"],
      (w, sale) => patchPool(w, sale, { permanentLockLiquidity: 0n }),
    ],
    [
      "the fee starts at another rate",
      ["pool-fee"],
      (w, sale) => patchFee(w, sale, { cliffFeeNumerator: 10_000_000n }),
    ],
    [
      "the fee isn't the market-cap scheduler",
      ["pool-fee"],
      (w, sale) => patchFee(w, sale, { baseFeeMode: 0 }),
    ],
    [
      "the fee falls in fewer steps",
      ["pool-fee"],
      (w, sale) => patchFee(w, sale, { numberOfPeriod: 18 }),
    ],
    [
      "the fee's step isn't the template's",
      ["pool-fee"],
      (w, sale) => patchFee(w, sale, { sqrtPriceStepBps: 22_802 }),
    ],
    [
      "the fee schedule expires",
      ["pool-fee"],
      (w, sale) => patchFee(w, sale, { schedulerExpirationDuration: 86_400 }),
    ],
    [
      "the fee falls by another amount per step",
      ["pool-fee"],
      (w, sale) => patchFee(w, sale, { reductionFactor: 500_000n }),
    ],
    [
      "the fee schedule starts from another price",
      ["pool-fee"],
      (w, sale) =>
        patchPool(w, sale, { initSqrtPrice: TEMPLATE.sqrtMinPrice + 1n }),
    ],
    [
      "fees are collected in both tokens",
      ["pool-fee-in-sol"],
      (w, sale) => patchPool(w, sale, { collectFeeMode: 0 }),
    ],
    [
      "someone else created the pool",
      ["pool-creator"],
      (w, sale) => patchPool(w, sale, { creator: STRANGER }),
    ],
    [
      "nothing lives at the position's address",
      ["position", "position-liquidity"],
      (w, sale) => w.chain.accounts.delete(sale.a.position),
    ],
    [
      "the position is another pool's",
      ["position"],
      (w, sale) => patchPosition(w, sale, { pool: STRANGER }),
    ],
    [
      "the position hangs on another NFT",
      ["position"],
      (w, sale) => patchPosition(w, sale, { nftMint: STRANGER }),
    ],
    [
      "the anchor isn't locked in the position",
      ["position-liquidity"],
      (w, sale) =>
        patchPosition(w, sale, {
          unlockedLiquidity: TEMPLATE.launchLiquidity,
          permanentLockedLiquidity: 0n,
        }),
    ],
    [
      "the position holds less than all the liquidity",
      ["position-liquidity"],
      (w, sale) =>
        patchPosition(w, sale, {
          unlockedLiquidity:
            TEMPLATE.launchLiquidity - TEMPLATE.anchorLiquidity - 1n,
        }),
    ],
    [
      "part of the position is vesting",
      ["position-liquidity"],
      (w, sale) => patchPosition(w, sale, { vestedLiquidity: 1n }),
    ],
    [
      "the position's NFT belongs to someone else",
      ["position-nft"],
      (w, sale) =>
        patchTokenAccount(w, sale.a.positionNftAccount, { owner: STRANGER }),
    ],
    [
      "the NFT account is empty",
      ["position-nft"],
      (w, sale) =>
        patchTokenAccount(w, sale.a.positionNftAccount, { amount: 0n }),
    ],
    [
      "the NFT account holds another mint",
      ["position-nft"],
      (w, sale) =>
        patchTokenAccount(w, sale.a.positionNftAccount, { mint: STRANGER }),
    ],
    [
      "the NFT account isn't Token-2022's",
      ["position-nft"],
      (w, sale) =>
        w.chain.set({
          ...w.chain.accounts.get(sale.a.positionNftAccount)!,
          owner: TOKEN_PROGRAM_ADDRESS,
        }),
    ],
    [
      "there is no NFT account",
      ["position-nft"],
      (w, sale) => w.chain.accounts.delete(sale.a.positionNftAccount),
    ],
    [
      "the presale bought 3 base units more than the curve gives",
      ["tokens-bought"],
      (w, sale) =>
        patchRecord(w, sale, {
          tokensBought: presaleTokens(TEMPLATE, sale.presale) + 3n,
        }),
    ],
    [
      "the presale bought 3 base units less than the curve gives",
      ["tokens-bought"],
      (w, sale) =>
        patchRecord(w, sale, {
          tokensBought: presaleTokens(TEMPLATE, sale.presale) - 3n,
        }),
    ],
    [
      "the pool's SOL vault is short of the presale by more than the program's dust",
      ["pool-presale"],
      (w, sale) =>
        patchTokenAccount(w, sale.a.dammTokenBVault, {
          amount: sale.presale - 11n,
        }),
    ],
    [
      "the pool's SOL vault isn't wrapped SOL",
      ["pool-presale"],
      (w, sale) =>
        patchTokenAccount(w, sale.a.dammTokenBVault, { mint: sale.mint }),
    ],
    [
      "the pool's SOL vault isn't the pool authority's",
      ["pool-presale"],
      (w, sale) =>
        patchTokenAccount(w, sale.a.dammTokenBVault, { owner: STRANGER }),
    ],
    [
      "there is no SOL vault",
      ["pool-presale"],
      (w, sale) => w.chain.accounts.delete(sale.a.dammTokenBVault),
    ],
  ];
  for (const [what, failed, tamper] of wrong) {
    test(`${what}: ${failed.join(", ")}`, async () => {
      const { w, sale } = await launched();
      tamper(w, sale);
      expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
        ok: false,
        failed,
      });
    });
  }

  test("every check has a case above that fails it alone or with the checks that read the same account", () => {
    const named = new Set(wrong.flatMap(([, failed]) => failed));
    const all: LaunchCheck[] = [
      "token-live",
      "launch-record",
      "pool",
      "pool-range",
      "pool-liquidity",
      "pool-anchor",
      "pool-fee",
      "pool-fee-in-sol",
      "pool-creator",
      "position",
      "position-liquidity",
      "position-nft",
      "tokens-bought",
      "pool-presale",
    ];
    expect([...named].sort()).toEqual([...all].sort());
  });

  test("what DAMM v2's rounding and the program's dust allow still passes", async () => {
    const { w, sale } = await launched();
    const curve = presaleTokens(TEMPLATE, sale.presale);
    for (const off of [-2n, -1n, 1n, 2n]) {
      patchRecord(w, sale, { tokensBought: curve + off });
      expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
    }
    patchRecord(w, sale, { tokensBought: curve });
    // The program lets the swap leave 10 lamports unused.
    patchTokenAccount(w, sale.a.dammTokenBVault, {
      amount: sale.presale - 10n,
    });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
  });

  test("a buy right after the launch doesn't fail it: the pool's SOL only grows and the price isn't compared", async () => {
    const { w, sale } = await launched();
    patchTokenAccount(w, sale.a.dammTokenBVault, {
      amount: sale.presale + 5n * SOL,
    });
    patchPool(w, sale, {
      sqrtPrice: 2n * openingSqrtPrice(TEMPLATE, sale.presale),
    });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
  });

  test("without the settings nothing can be compared: `settings` alone", async () => {
    const { w, sale } = await launched();
    w.setSettings({ startingMarketCap: 0n });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
      ok: false,
      failed: ["settings"],
    });
    w.setSettings({ dammConfig: SYSTEM_PROGRAM });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
      ok: false,
      failed: ["settings"],
    });
    w.chain.accounts.delete((await findGlobalPda())[0]);
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
      ok: false,
      failed: ["settings"],
    });
  });

  test("a template the settings changed to no longer matches the launch", async () => {
    const { w, sale } = await launched();
    w.setSettings({ startingMarketCap: 60n * SOL });
    const result = await verifyLaunch(w.chain.reader, sale);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failed).toEqual([
      "pool-range",
      "pool-liquidity",
      "pool-anchor",
      "pool-fee",
      "position-liquidity",
      "tokens-bought",
    ]);
  });

  test("the owner and the mint must be this token's", async () => {
    const { w, sale } = await launched();
    const other = await w.addSale([SOL]);
    // Another token's mint under this owner: nothing of it is at the derived addresses.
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
    if (!none.ok)
      expect(none.failed).toEqual([
        "token-live",
        "pool-creator",
        "position-nft",
        "tokens-bought",
        "pool-presale",
      ]);
  });

  test("the result names checks, never an address; an unreadable chain throws", async () => {
    const { w, sale } = await launched();
    w.chain.accounts.delete(sale.a.pool);
    patchRecord(w, sale, { position: STRANGER });
    expectNothingNamed(await verifyLaunch(w.chain.reader, sale));
    w.chain.failReads = true;
    await expect(verifyLaunch(w.chain.reader, sale)).rejects.toThrow(
      "RPC is down"
    );
  });
});

// ---------------------------------------------------------------- the launch

describe("launchToken", () => {
  test("a closed sale: one launch instruction from bench_payer, version 1, with the launch's limits and a priority fee; then the read-back", async () => {
    const w = await world();
    const sale = await w.addSale(DEPOSITS);
    const before = w.balance();
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "launched" });

    expect(w.rpc.landed).toHaveLength(1);
    const [sent] = w.rpc.landed;
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(sent.signers).toEqual([w.payer.address]);
    expect(sent.config).toEqual({
      computeUnitLimit: LAUNCH_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: LAUNCH_PRIORITY_FEE.startLamports,
    });
    expect(sent.instructions.map((instruction) => instruction.kind)).toEqual([
      "launch",
    ]);
    // The payer lends the rent budget, and nothing else is an argument.
    expect(getU64Decoder().decode(sent.instructions[0].data, 8)).toBe(
      LAUNCH_RENT_BUDGET_LAMPORTS
    );
    // Simulated before it was sent, once.
    expect(w.rpc.simulations.map((s) => s.signature)).toEqual([sent.signature]);

    // Live, with the record and the depositors' tokens waiting.
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    expect(w.record(sale)).toMatchObject({
      mint: sale.mint,
      pool: sale.a.pool,
      position: sale.a.position,
      tokensBought: presaleTokens(TEMPLATE, sale.presale),
      unpaidTickets: 3,
    });
    // What it cost: the rent (the budget came back), one signature and the fee.
    expect(before - w.balance()).toBe(
      DAMM_RENT +
        LAUNCH_RECORD_RENT +
        TOKEN_ACCOUNT_RENT +
        LAMPORTS_PER_SIGNATURE +
        LAUNCH_PRIORITY_FEE.startLamports
    );
    expect(before - w.balance()).toBeLessThanOrEqual(LAUNCH_RESERVE_LAMPORTS);
    expectNothingNamed(outcome);
  });

  test("what a launch needs and costs: named, and within the sender's limits", () => {
    expect(LAUNCH_COST_LAMPORTS).toBe(20_000_000n);
    expect(LAUNCH_RENT_BUDGET_LAMPORTS).toBe(50_000_000n);
    expect(LAUNCH_MIN_PAYER_LAMPORTS).toBe(70_000_000n);
    expect(LAUNCH_RESERVE_LAMPORTS).toBe(
      LAUNCH_COST_LAMPORTS + 5_000n + LAUNCH_PRIORITY_FEE.maxLamports
    );
    // The budget, Bench's three accounts and the fees fit under the minimum.
    expect(
      LAUNCH_RENT_BUDGET_LAMPORTS +
        LAUNCH_RECORD_RENT +
        2n * TOKEN_ACCOUNT_RENT +
        LAMPORTS_PER_SIGNATURE +
        LAUNCH_PRIORITY_FEE.maxLamports
    ).toBeLessThan(LAUNCH_MIN_PAYER_LAMPORTS);
    expect(LAUNCH_PRIORITY_FEE).toEqual({
      startLamports: 10_000n,
      maxLamports: 1_000_000n,
    });
  });

  test("already live is a success, and nothing is sent again", async () => {
    const { w, sale } = await launched();
    const sends = w.rpc.sends.length;
    const simulations = w.rpc.simulations.length;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("a launch record means live, even where a node still shows the sale as closed: nothing is sent", async () => {
    const { w, sale } = await launchedSale();
    const simulations = w.rpc.simulations.length;
    // A node that is behind for the token state, but not for the record.
    patchState(w, sale, { phase: SalePhase.Closed });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("an open sale has nothing to launch; an unknown wallet or another mint is no token", async () => {
    const w = await launchWorld();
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
  });

  test("a close that lapsed isn't launched: the owner has to close again", async () => {
    const w = await launchWorld();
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

  test("without the DAMM v2 config or the template nothing is sent", async () => {
    const w = await world({ settings: false });
    const sale = await w.addSale(DEPOSITS);
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
    });
    w.setSettings({ dammConfig: SYSTEM_PROGRAM });
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
    });
    expect(w.rpc.simulations).toHaveLength(0);
  });

  test("bench_payer must hold the budget it lends and the launch's cost, or nothing is sent", async () => {
    const short = await world({ balance: LAUNCH_MIN_PAYER_LAMPORTS - 1n });
    const sale = await short.addSale(DEPOSITS);
    expect(await launchToken(sale, short.deps)).toEqual({
      status: "failed",
      kind: "payer-short",
    });
    expect(short.rpc.simulations).toHaveLength(0);
    expect(short.rpc.sends).toHaveLength(0);

    const enough = await world({ balance: LAUNCH_MIN_PAYER_LAMPORTS });
    expect(
      await launchToken(await enough.addSale(DEPOSITS), enough.deps)
    ).toEqual({ status: "launched" });
  });

  test("resent until it lands, the priority fee doubling with each new blockhash", async () => {
    const w = await launchWorld();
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
    const w = await launchWorld();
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
    const patient = await launchWorld();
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
    const hurried = await launchWorld();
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
    const w = await launchWorld();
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
    const w = await launchWorld();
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

  test("another sender's launch landed just before ours: ours fails on the record, harmlessly, and the token is live", async () => {
    const w = await world();
    const sale = await w.addSale(DEPOSITS);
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
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    expect(w.record(sale)?.unpaidTickets).toBe(3);
  });

  test("a launch the cluster refuses: simulation-failed, nothing sent, the sale still closed", async () => {
    const w = await world();
    w.rpc.options.simulationError = () => ({
      InstructionError: [0, { Custom: 6052 }],
    });
    const sale = await w.addSale(DEPOSITS);
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
    });
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
    expectNothingNamed(outcome);
  });

  test("a launch that reads back wrong: live, read-back-failed, with the checks that didn't hold", async () => {
    const w = await world();
    const sale = await w.addSale(DEPOSITS);
    // The pool comes out with nothing locked, and under another creator.
    w.env.tamperLaunch = (ledger, a) =>
      setData(
        ledger,
        a.pool,
        encodePool({
          ...decodeDammPool(ledger.get(a.pool)!.data),
          permanentLockLiquidity: 0n,
          creator: STRANGER,
        })
      );
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({
      status: "failed",
      kind: "read-back-failed",
      checks: ["pool-anchor", "pool-creator"],
    });
    expect(w.phaseOf(sale)).toBe(SalePhase.Live);
    // It kept reading for a while, in case a node was only behind.
    expect(w.clock.sleeps.filter((ms) => ms === 1_000)).toHaveLength(9);
    expectNothingNamed(outcome);
  });

  test("what DAMM v2's rounding moves the presale by doesn't fail the read-back; more does", async () => {
    const w = await world();
    w.env.boughtOffset = 2n;
    expect(await launchToken(await w.addSale(DEPOSITS), w.deps)).toEqual({
      status: "launched",
    });
    w.env.boughtOffset = -3n;
    expect(await launchToken(await w.addSale(DEPOSITS), w.deps)).toEqual({
      status: "failed",
      kind: "read-back-failed",
      checks: ["tokens-bought"],
    });
  });

  test("a node that is behind after the confirmation: the read-back waits for it", async () => {
    const w = await launchWorld();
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
    const w = await launchWorld();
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
    const w = await launchWorld();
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
    const w = await launchWorld();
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
  test("a closed sale's launch, signed and simulated, never sent", async () => {
    const w = await world();
    const sale = await w.addSale(DEPOSITS);
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: 201_000n,
    });
    expect(w.rpc.simulations).toHaveLength(1);
    expect(w.rpc.simulations[0].instructions[0].kind).toBe("launch");
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
  });

  test("not ok for a sale that isn't closed, a lapsed close, a refusal or an RPC that's down", async () => {
    const w = await launchWorld();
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
function pairsOf(sent: Sent) {
  const payout = sent.instructions.find(
    (instruction) => instruction.kind === "payout"
  )!;
  const named = payout.accounts.slice(7);
  return Array.from({ length: named.length / 2 }, (_, i) => ({
    ticket: named[2 * i],
    destination: named[2 * i + 1],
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
const sharesOf = (sale: BenchSale, bought: bigint) =>
  sale.deposits.map((deposit) => (deposit * bought) / sale.presale);
async function holdings(w: AnyWorld, sale: BenchSale) {
  return Promise.all(
    sale.depositors.map((depositor) => w.held(sale, depositor))
  );
}

describe("payOutToken", () => {
  test("each depositor's token account is created in front of the payout, by bench_payer; each gets their floored share and their ticket closes", async () => {
    const { w, sale } = await launchedThree();
    const bought = w.record(sale)!.tokensBought;
    const vaultBefore = readTokenAt(
      w.chain.accounts,
      sale.a.tokenVault
    )!.amount;
    const before = w.balance();
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toEqual({ status: "complete", paid: 3 });

    const sent = w.rpc.landed.filter(isPayout);
    expect(sent).toHaveLength(1);
    const [batch] = sent;
    expect(batch.version).toBe(1);
    expect(batch.feePayer).toBe(w.payer.address);
    expect(batch.signers).toEqual([w.payer.address]);
    expect(batch.instructions.map((instruction) => instruction.kind)).toEqual([
      "create-token-account",
      "create-token-account",
      "create-token-account",
      "payout",
    ]);
    expect(batch.config).toEqual({
      computeUnitLimit:
        PAYOUT_COMPUTE_UNITS_BASE + 3 * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
      loadedAccountsDataSizeLimit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: PAYOUT_PRIORITY_FEE.startLamports,
    });
    // The tickets in address order; each creation is that ticket's depositor's.
    const pairs = pairsOf(batch);
    expect(pairs.map((pair) => pair.ticket)).toEqual([...sale.tickets].sort());
    for (const [i, pair] of pairs.entries()) {
      const depositor = sale.depositors[sale.tickets.indexOf(pair.ticket)];
      expect(pair.destination).toBe(await ataOf(depositor, sale.mint));
      // payer, the associated account, its wallet, the mint.
      expect(batch.instructions[i].program).toBe(
        ASSOCIATED_TOKEN_PROGRAM_ADDRESS
      );
      expect(batch.instructions[i].accounts.slice(0, 4)).toEqual([
        w.payer.address,
        pair.destination,
        depositor,
        sale.mint,
      ]);
    }
    // The payout's own accounts, then the pairs.
    const [global] = await findGlobalPda();
    expect(batch.instructions[3].accounts.slice(0, 7)).toEqual([
      global,
      w.payer.address,
      sale.state,
      sale.a.launchRecord,
      sale.a.payoutVault,
      sale.a.tokenVault,
      TOKEN_PROGRAM_ADDRESS,
    ]);

    // Everyone holds their floored share; the tickets and the vault are gone.
    const shares = sharesOf(sale, bought);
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
    // Three token accounts and the fees went out; the tickets' and the vault's rent came back.
    expect(before - w.balance()).toBe(
      3n * TOKEN_ACCOUNT_RENT +
        LAMPORTS_PER_SIGNATURE +
        PAYOUT_PRIORITY_FEE.startLamports -
        3n * TICKET_RENT -
        TOKEN_ACCOUNT_RENT
    );
    expectNothingNamed(outcome);
  });

  test("the batch's size and budget follow the limits measured in the program's tests", () => {
    expect(PAYOUT_BATCH_SIZE).toBe(8);
    // A creation takes 5 trace entries and the transfer a sixth; the payout itself one.
    expect(6 * PAYOUT_BATCH_SIZE + 1).toBeLessThanOrEqual(MAX_TRACE);
    // 11 fixed accounts and three per depositor.
    expect(11 + 3 * PAYOUT_BATCH_SIZE).toBeLessThanOrEqual(MAX_ACCOUNTS);
    // About 23,000 compute units per depositor with a creation: 232,435 for
    // ten (step 10, part 6), and half as much again for the address search.
    expect(
      PAYOUT_COMPUTE_UNITS_BASE + 10 * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR
    ).toBeGreaterThan((232_435 * 3) / 2);
    expect(PAYOUT_PRIORITY_FEE).toEqual({
      startLamports: 5_000n,
      maxLamports: 200_000n,
    });
    expect(payoutBatchCostLamports(8, TOKEN_ACCOUNT_RENT)).toBe(
      8n * TOKEN_ACCOUNT_RENT + 5_000n + 200_000n
    );
    expect(PAYOUT_REFUSAL_LIMIT).toBe(16);
  });

  test("twenty depositors: batches of 8, 8 and 4 in the tickets' address order, each within the trace and its budget", async () => {
    const { w, sale } = await launchedTwenty();
    const bought = w.record(sale)!.tokensBought;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 20,
    });
    const batches = w.rpc.landed.filter(isPayout);
    expect(batches.map((batch) => pairsOf(batch).length)).toEqual([8, 8, 4]);
    expect(
      batches.flatMap((batch) => pairsOf(batch)).map((p) => p.ticket)
    ).toEqual([...sale.tickets].sort());
    expect(batches.map((batch) => batch.config.computeUnitLimit)).toEqual([
      PAYOUT_COMPUTE_UNITS_BASE + 8 * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
      PAYOUT_COMPUTE_UNITS_BASE + 8 * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
      PAYOUT_COMPUTE_UNITS_BASE + 4 * PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR,
    ]);
    // Bench's payer, the programs and the payout's accounts, then three per depositor.
    expect(batches.map((batch) => batch.accounts)).toEqual([35, 35, 23]);
    // One creation per depositor, in front of the one payout.
    for (const batch of batches) {
      const kinds = batch.instructions.map((instruction) => instruction.kind);
      expect(
        kinds.slice(0, -1).every((kind) => kind === "create-token-account")
      ).toBe(true);
      expect(kinds[kinds.length - 1]).toBe("payout");
      expect(kinds).toHaveLength(pairsOf(batch).length + 1);
    }
    // Every batch simulated once and sent once: nothing needed a second try.
    expect(w.rpc.simulations.filter(isPayout)).toHaveLength(3);
    expect(w.rpc.sends.filter(isPayout)).toHaveLength(3);
    expect(await holdings(w, sale)).toEqual(sharesOf(sale, bought));
    expect(w.record(sale)?.unpaidTickets).toBe(0);
    expect(w.unpaidTickets(sale.mint)).toEqual([]);
  });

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

  test("approveBatch is asked before each batch with the most it can cost; a no stops the payout there", async () => {
    const { w, sale } = await launchedTwenty();
    const asked: bigint[] = [];
    const outcome = await payOutToken(sale, w.deps, {
      approveBatch: async (cost) => {
        asked.push(cost);
        return asked.length < 3;
      },
    });
    expect(outcome).toEqual({ status: "stopped", paid: 16 });
    expect(asked).toEqual([
      payoutBatchCostLamports(8, TOKEN_ACCOUNT_RENT),
      payoutBatchCostLamports(8, TOKEN_ACCOUNT_RENT),
      payoutBatchCostLamports(4, TOKEN_ACCOUNT_RENT),
    ]);
    expect(w.rpc.sends.filter(isPayout)).toHaveLength(2);
    expect(w.record(sale)?.unpaidTickets).toBe(4);

    // The next call goes on where this one stopped.
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 4,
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
    expect(w.record(sale)?.unpaidTickets).toBe(12);
    const outcome = await payOutToken(sale, {
      ...w.deps,
      listUnpaidTickets: async () => all,
    });
    // The eight paid before count as settled; nothing is left.
    expect(outcome).toEqual({ status: "complete", paid: 20 });
    expect(await holdings(w, sale)).toEqual(sharesOf(sale, bought));
    expect(w.chain.accounts.has(sale.a.payoutVault)).toBe(false);
  });

  test("a depositor who already has their token account keeps what's in it and gets their share on top", async () => {
    const { w, sale } = await launchedThree();
    const bought = w.record(sale)!.tokensBought;
    const ata = await ataOf(sale.depositors[1], sale.mint);
    w.chain.set({
      address: ata,
      owner: TOKEN_PROGRAM_ADDRESS,
      lamports: TOKEN_ACCOUNT_RENT,
      executable: false,
      data: tokenAccountData({
        mint: sale.mint,
        owner: sale.depositors[1],
        amount: 7n,
      }),
    });
    const before = w.balance();
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    const shares = sharesOf(sale, bought);
    expect(await holdings(w, sale)).toEqual([
      shares[0],
      shares[1] + 7n,
      shares[2],
    ]);
    // Only two accounts had to be paid for.
    expect(before - w.balance()).toBe(
      2n * TOKEN_ACCOUNT_RENT +
        LAMPORTS_PER_SIGNATURE +
        PAYOUT_PRIORITY_FEE.startLamports -
        3n * TICKET_RENT -
        TOKEN_ACCOUNT_RENT
    );
  });

  test("one depositor whose token account refuses the payout doesn't hold up the others: the batch is paid ticket by ticket", async () => {
    const { w, sale } = await launchedTwenty();
    const bought = w.record(sale)!.tokensBought;
    // The depositor whose ticket comes first: their associated token account
    // exists, but they gave it to another wallet.
    const refusing = sale.tickets.indexOf([...sale.tickets].sort()[0]);
    w.chain.set({
      address: await ataOf(sale.depositors[refusing], sale.mint),
      owner: TOKEN_PROGRAM_ADDRESS,
      lamports: TOKEN_ACCOUNT_RENT,
      executable: false,
      data: tokenAccountData({
        mint: sale.mint,
        owner: STRANGER,
        amount: 0n,
      }),
    });
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toEqual({
      status: "incomplete",
      paid: 19,
      stuck: 1,
      unpaid: 1,
    });
    const shares = sharesOf(sale, bought);
    const held = await holdings(w, sale);
    for (const [i, share] of shares.entries())
      expect(held[i]).toBe(i === refusing ? 0n : share);
    // Their ticket and deposit are untouched, for when their account takes tokens again.
    expect(w.unpaidTickets(sale.mint)).toEqual([
      {
        address: sale.tickets[refusing],
        depositor: sale.depositors[refusing],
        amount: sale.deposits[refusing],
      },
    ]);
    // Their batch is refused whole in simulation, then each of its eight is
    // tried alone; the other two batches go through as they are.
    expect(
      w.rpc.simulations.filter(isPayout).map((sent) => pairsOf(sent).length)
    ).toEqual([8, 1, 1, 1, 1, 1, 1, 1, 1, 8, 4]);
    // Nothing that was refused was sent: seven alone, and two batches.
    expect(
      w.rpc.sends.filter(isPayout).map((sent) => pairsOf(sent).length)
    ).toEqual([1, 1, 1, 1, 1, 1, 1, 8, 4]);
    expectNothingNamed(outcome);

    // The next run finds it still stuck, alone in its batch.
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "incomplete",
      paid: 0,
      stuck: 1,
      unpaid: 1,
    });
  });

  test("a cluster that refuses every payout: after 16 tickets in a row, each tried alone, the payout stops", async () => {
    const { w, sale } = await launchedTwenty();
    w.env.payoutsRefused = true;
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toEqual({ status: "failed", kind: "refused", paid: 0 });
    // Two batches of eight, each whole and then ticket by ticket.
    expect(
      w.rpc.simulations.filter(isPayout).map((sent) => pairsOf(sent).length)
    ).toEqual([8, ...Array(8).fill(1), 8, ...Array(8).fill(1)]);
    expect(w.rpc.sends.filter(isPayout)).toHaveLength(0);
    expect(w.record(sale)?.unpaidTickets).toBe(20);
  });

  test("someone else finished the payout first: ours is refused because the vault is closed, and that is done", async () => {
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

  test("the same batch landing from someone else just before ours: ours fails on the closed vault, harmlessly", async () => {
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
    expect(await holdings(w, sale)).toEqual(sharesOf(sale, bought));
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

  test("a batch that never lands: timeout, with what was paid before it", async () => {
    const { w, sale } = await launchedTwenty();
    // The first batch lands; after it nothing does.
    w.rpc.options.beforeLanding = () => {
      w.rpc.options = { landOnSend: 0, blockhashLifetime: 5 };
    };
    const outcome = await payOutToken(sale, w.deps);
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "timeout",
      paid: 8,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(12);
    expectNothingNamed(outcome);
  });

  test("bench_payer must cover the next batch's token accounts, or nothing is sent", async () => {
    const { w, sale } = await launchedThree();
    const cost = payoutBatchCostLamports(3, TOKEN_ACCOUNT_RENT);
    w.chain.set({
      ...w.chain.accounts.get(w.payer.address)!,
      lamports: cost - 1n,
    });
    const simulations = w.rpc.simulations.length;
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "payer-short",
      paid: 0,
    });
    expect(w.rpc.simulations).toHaveLength(simulations);
    w.chain.set({ ...w.chain.accounts.get(w.payer.address)!, lamports: cost });
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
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

  test("the tickets' rent goes to the bench_payer the settings name, whoever sends", async () => {
    const { w, sale } = await launchedThree();
    // The settings name another payer than the one this server sends with.
    const registered = (await generateKeyPairSigner()).address;
    w.setSettings({ benchPayer: registered });
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
    const [batch] = w.rpc.landed.filter(isPayout);
    expect(batch.feePayer).toBe(w.payer.address);
    // The creations are paid by the sender; the payout's bench_payer is the registered one.
    expect(batch.instructions[0].accounts[0]).toBe(w.payer.address);
    expect(batch.instructions[3].accounts[1]).toBe(registered);
    expect(w.chain.accounts.get(registered)?.lamports).toBe(
      3n * TICKET_RENT + TOKEN_ACCOUNT_RENT
    );
  });

  test("a payout asks for no AMM's config: it goes on though the settings name no DAMM v2 config", async () => {
    // A payout names Bench's own accounts only, and takes one thing from
    // the settings: the payer the tickets' rent goes back to.
    const { w, sale } = await launched();
    w.setSettings({ dammConfig: SYSTEM_PROGRAM, startingMarketCap: 0n });
    expect(await payOutToken(sale, w.deps)).toEqual({
      status: "complete",
      paid: 3,
    });
  });

  test("a payout asks for no AMM's settings: it goes on without the DLMM Pro settings and with no starting market cap", async () => {
    // A payout names Bench's own accounts only, and takes one thing from
    // the settings: the payer the tickets' rent goes back to.
    const { w, sale } = await launchedThree();
    w.setSettings({ startingMarketCap: 0n });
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
    expect(w.rpc.landed.map((sent) => sent.instructions.at(-1)?.kind)).toEqual([
      "dlmm-launch",
      "payout",
    ]);
    // Again: live already, and nothing left to pay.
    expect(await launchAndPayOut(sale, w.deps)).toEqual({
      launch: { status: "already-live" },
      payout: { status: "complete", paid: 0 },
    });
  });

  test("no payout for a token that isn't live", async () => {
    const w = await launchWorld();
    const open = await w.addSale(DEPOSITS, SalePhase.Open);
    expect(await launchAndPayOut(open, w.deps)).toEqual({
      launch: { status: "failed", kind: "not-closed" },
    });
    expect(w.rpc.simulations).toHaveLength(0);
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
      ).toEqual(["dlmm-launch", "payout"]);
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
    expect(kinds(w.rpc.sends)).toEqual(["dlmm-launch", "payout"]);
    expect(kinds(w.rpc.landed)).toEqual(["dlmm-launch", "payout"]);

    // Once it has ended, the next request starts a new one, which finds
    // the token live and sends nothing.
    expect(await launch(sale)).toBe("launched");
    expect(made).toBe(2);
    await kept[3];
    expect(w.rpc.sends).toHaveLength(2);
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
      expect(w.rpc.landed).toHaveLength(0);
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
    tooMany.env.extraFirstStepCalls = 23;
    for (const [w, token, line] of [
      [taken, sale, "[close-sale] launch failed: pool-taken"],
      [tooMany, other, "[close-sale] launch failed: too-many-calls"],
    ] as const) {
      const f = followUp(w);
      try {
        expect(await f.launch(token)).toBe("failed");
        await f.kept[0];
        expect(f.logged).toEqual([line]);
        expect(w.rpc.sends).toHaveLength(0);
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
      for (let waited = 0; waited < 200 && w.rpc.landed.length < 2; waited++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(
        w.rpc.landed.map((sent) => sent.instructions.at(-1)?.kind)
      ).toEqual(["dlmm-launch", "payout"]);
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
      return scan(w, readTicketAt)
        .filter(({ value }) => value.amount === 0n)
        .map(({ at, value }) => ({
          address: at,
          mint: value.mint,
          depositor: value.depositor,
          lastApprovalExpiresAt: value.lastApprovalExpiresAt,
        }))
        .sort((a, b) => (a.address < b.address ? -1 : 1));
    },
    listPendingRestarts: async (): Promise<PendingRestart[]> => {
      note("list pending restarts");
      return scan(w, readRecord)
        .filter(({ value }) => value.restartPending)
        .map(({ value }) => ({ mint: value.mint, pool: value.pool }))
        .sort((a, b) => (a.mint < b.mint ? -1 : 1));
    },
    listLiveTokens: async (): Promise<TokenRef[]> => {
      note("list live tokens");
      return scan(w, readState)
        .filter(({ value }) => value.phase === SalePhase.Live)
        .map(({ value }) => ({ owner: value.owner, mint: value.mint }))
        .sort((a, b) => (a.mint < b.mint ? -1 : 1));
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
    expect(line).not.toMatch(/https?:|api-key|Error/i);
  }
}

const kindsOf = (sents: Sent[]) =>
  sents.map((sent) => sent.instructions[sent.instructions.length - 1].kind);
/** The token state a launch's transaction names: the fourth account of `dlmm_create_pool`, the third of `dlmm_launch`. */
const launchedStateOf = (sent: Sent) =>
  sent.instructions[0].kind === "dlmm-create-pool"
    ? sent.instructions[0].accounts[3]
    : sent.instructions[0].accounts[2];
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
        reserved: new Uint8Array(32),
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
    const start = w.balance();
    const j = job(w);
    const report = await j.run(RUN);

    // The order: each list is read when its turn comes.
    expect(j.calls).toEqual([
      "list closed sales (after 1 sends)",
      "list unpaid launches (after 3 sends)",
      "list empty tickets (after 6 sends)",
      "list pending restarts (after 7 sends)",
      "list live tokens (after 7 sends)",
    ]);
    const landed = b.landed();
    expect(kindsOf(landed)).toEqual([
      "dlmm-launch",
      "dlmm-launch",
      "payout",
      "payout",
      "payout",
      "close-ticket",
    ]);
    // The sale closed earlier launches first; the lapsed one not at all.
    expect(launchedStateOf(landed[0])).toBe(b.earlier.state);
    expect(launchedStateOf(landed[1])).toBe(b.later.state);
    expect(w.phaseOf(b.lapsed)).toBe(SalePhase.Closed);
    expect(w.phaseOf(b.open)).toBe(SalePhase.Open);

    // Everyone of the three live tokens is paid.
    for (const sale of [b.live, b.earlier, b.later]) {
      expect(w.record(sale)?.unpaidTickets).toBe(0);
      expect(await holdings(w, sale)).toEqual(
        sharesOf(sale, w.record(sale)!.tokensBought)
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
      launchFailures: {},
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
      pendingRestarts: 0,
      reseeded: 0,
      restartsWaiting: 0,
      reseedFailures: {},
      collectableTokens: 0,
      collectableLamports: 0n,
      feeReadFailures: 0,
      unrecognizedPools: 0,
      collections: 0,
      collectionLamports: 0n,
      collectionFailures: {},
      feesCollectedLamports: 0n,
      feesSweptLamports: 0n,
      balanceLamports: start,
      spentLamports: spent,
    });
    // Two launches, seven token accounts and the fees; the rent of seven
    // tickets, three payout vaults and the empty ticket came back.
    expect(spent).toBe(
      2n * (DLMM_LAUNCH_RENT + LAUNCH_FEE) +
        7n * TOKEN_ACCOUNT_RENT +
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
      "[settle-sales] pending restarts: 0",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)",
      "[settle-sales] fees collected: 0 SOL (no treasury is set)",
      `[settle-sales] spent ${formatSol(spent)} SOL`,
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

  test("--max-sol: no launch is sent that could take bench_payer past it", async () => {
    const b = await busyWorld();
    const j = job(b.w);
    const report = await j.run({
      mode: "run",
      maxLamports: DLMM_LAUNCH_RESERVE_LAMPORTS - 1n,
    });
    expect(report).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      launched: 0,
      ticketsPaid: 0,
      spentLamports: 0n,
    });
    expect(b.sent()).toHaveLength(0);
    expect(j.lines.at(-1)).toBe("[settle-sales] stopped: --max-sol reached");
    expectCountsOnly(j.lines);
  });

  test("--max-sol: it stops between two launches, by what bench_payer's balance went down", async () => {
    const b = await busyWorld();
    const j = job(b.w);
    const report = await j.run({ mode: "run", maxLamports: 50_000_000n });
    // One launch cost 0.034 SOL; a second could take it to 0.072.
    expect(report).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      launched: 1,
      unpaidTokens: 0,
      ticketsPaid: 0,
    });
    expect(kindsOf(b.landed())).toEqual(["dlmm-launch"]);
    expect(report.spentLamports! <= 50_000_000n).toBe(true);
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 1, already live 0, failed 0"
    );
  });

  test("--max-sol: it stops between two batches of a payout", async () => {
    const { w, sale } = await launchedTwenty();
    const j = job(w);
    // A batch of eight can take 0.0121 SOL; the first really took 0.0018
    // (the tickets' rent came back).
    const report = await j.run({ mode: "run", maxLamports: 13_000_000n });
    expect(report).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      unpaidTokens: 1,
      unpaidTickets: 20,
      payoutsComplete: 0,
      ticketsPaid: 8,
      spentLamports:
        8n * (TOKEN_ACCOUNT_RENT - TICKET_RENT) +
        LAMPORTS_PER_SIGNATURE +
        PAYOUT_PRIORITY_FEE.startLamports,
    });
    expect(w.record(sale)?.unpaidTickets).toBe(12);
    expect(j.lines).toContain(
      "[settle-sales] payouts: complete 0, incomplete 0, failed 0; tickets paid 8, stuck 0"
    );
    // The next run, with room, finishes it.
    expect(await job(w).run(RUN)).toMatchObject({
      ok: true,
      payoutsComplete: 1,
      ticketsPaid: 12,
    });
  });

  test("one sale's refused launch doesn't hold up the others", async () => {
    const b = await busyWorld();
    b.w.rpc.options.simulationError = (sent) =>
      sent.instructions[0].kind === "dlmm-create-pool" &&
      launchedStateOf(sent) === b.earlier.state
        ? { InstructionError: [0, { Custom: 6052 }] }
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
    // Nothing was simulated, and the second sale wasn't tried.
    expect(w.rpc.simulations).toHaveLength(0);
    expect(j.calls.map((call) => call.split(" (")[0])).toEqual([
      "list closed sales",
    ]);
    expect(j.lines.slice(-3)).toEqual([
      "[settle-sales] launch failed: payer-short 1",
      "[settle-sales] spent 0 SOL",
      "[settle-sales] stopped: bench_payer's balance is too low",
    ]);
  });

  test("a launch that doesn't land in time stops the job; the next run goes on", async () => {
    const b = await busyWorld();
    b.w.rpc.options = { landOnSend: 0, blockhashLifetime: 5 };
    const j = job(b.w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      stopped: "a transaction didn't land in time",
      launched: 0,
      launchFailures: { timeout: 1 },
      ticketsPaid: 0,
    });
    // Only the first launch was tried.
    expect(new Set(b.sent().map(identityOf)).size).toBe(1);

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

  test("a ticket that can't be paid is counted as stuck; the other tokens are paid all the same", async () => {
    const b = await busyWorld();
    const { w } = b;
    // One depositor of the live token gave their token account away.
    w.chain.set({
      address: await ataOf(b.live.depositors[0], b.live.mint),
      owner: TOKEN_PROGRAM_ADDRESS,
      lamports: TOKEN_ACCOUNT_RENT,
      executable: false,
      data: tokenAccountData({
        mint: b.live.mint,
        owner: STRANGER,
        amount: 0n,
      }),
    });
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

  test("a ticket close that fails is counted and the next is tried; three in a row stop the job", async () => {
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

    // Every close refused: after three, the job stops.
    const v = await launchWorld();
    await five(v);
    v.rpc.options.simulationError = () => refusal;
    const k = job(v);
    expect(await k.run(RUN)).toMatchObject({
      ok: false,
      stopped: "closing empty tickets keeps failing",
      ticketsClosed: 0,
      ticketCloseFailures: 3,
    });
    expect(v.rpc.simulations).toHaveLength(3);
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

describe("settleSales: dry run", () => {
  test("lists what a run would do, simulates each launch, and sends nothing", async () => {
    const b = await busyWorld();
    const { w } = b;
    const balance = w.balance();
    const j = job(w);
    const report = await j.run({ mode: "dry-run" });

    expect(b.sent()).toHaveLength(0);
    expect(w.balance()).toBe(balance);
    // Each launch a run would send, signed and simulated: the older close first.
    const simulated = b.simulated();
    expect(kindsOf(simulated)).toEqual(["dlmm-launch", "dlmm-launch"]);
    expect(launchedStateOf(simulated[0])).toBe(b.earlier.state);

    // Two launches; payouts for their five depositors and the two waiting;
    // one ticket to close.
    const cost =
      2n * DLMM_LAUNCH_RESERVE_LAMPORTS +
      payoutBatchCostLamports(2, TOKEN_ACCOUNT_RENT) +
      payoutBatchCostLamports(3, TOKEN_ACCOUNT_RENT) +
      payoutBatchCostLamports(2, TOKEN_ACCOUNT_RENT) +
      LAMPORTS_PER_SIGNATURE;
    expect(report).toEqual({
      mode: "dry-run",
      ok: true,
      closedSales: 3,
      lapsedCloses: 1,
      launched: 0,
      alreadyLive: 0,
      launchFailures: {},
      failedChecks: {},
      simulations: { ok: 2, failed: 0 },
      unpaidTokens: 1,
      unpaidTickets: 2,
      payoutsComplete: 0,
      payoutsIncomplete: 0,
      payoutFailures: {},
      ticketsPaid: 0,
      ticketsStuck: 0,
      emptyTickets: 2,
      dueTickets: 1,
      ticketsClosed: 0,
      ticketCloseFailures: 0,
      pendingRestarts: 0,
      reseeded: 0,
      restartsWaiting: 0,
      reseedFailures: {},
      collectableTokens: 0,
      collectableLamports: 0n,
      feeReadFailures: 0,
      unrecognizedPools: 0,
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
      "[settle-sales] tokens with unpaid tickets: 1 (2 tickets)",
      "[settle-sales] empty tickets: 2 (due 1)",
      "[settle-sales] pending restarts: 0",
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
      "[settle-sales] pending restarts: 0",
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

describe("reseedToken: the restart a pull left behind", () => {
  test("nothing owed: nothing is simulated or sent", async () => {
    const { w, sale } = await launched();
    const sends = w.rpc.sends.length;
    const simulations = w.rpc.simulations.length;
    expect(await reseedToken(sale.mint, w.deps)).toEqual({
      status: "not-pending",
    });
    // A token that isn't live has no launch record at all.
    const closed = await w.addSale([SOL]);
    expect(await reseedToken(closed.mint, w.deps)).toEqual({
      status: "not-pending",
    });
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("while the price isn't back at the minimum the program refuses: not yet, at no cost", async () => {
    const { w, sale } = await launched();
    patchRecord(w, sale, { restartPending: true });
    const balance = w.balance();
    const sends = w.rpc.sends.length;
    const simulations = w.rpc.simulations.length;

    expect(await reseedToken(sale.mint, w.deps)).toEqual({ status: "not-yet" });
    // Simulated once, never sent: the refusal costs nothing.
    expect(w.rpc.simulations).toHaveLength(simulations + 1);
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.balance()).toBe(balance);
    expect(w.record(sale)?.restartPending).toBe(true);
  });

  test("once the price is there: one transaction of bench_payer's, and the restart isn't owed anymore", async () => {
    const { w, sale } = await launched();
    patchRecord(w, sale, { restartPending: true });
    w.env.priceAtMinimum.add(sale.mint);
    const balance = w.balance();
    const landedBefore = w.rpc.landed.length;

    expect(await reseedToken(sale.mint, w.deps)).toEqual({
      status: "reseeded",
    });
    expect(w.record(sale)?.restartPending).toBe(false);

    const [sent] = w.rpc.landed.slice(landedBefore);
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(sent.signers).toEqual([w.payer.address]);
    expect(sent.config).toEqual({
      computeUnitLimit: RESEED_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: RESEED_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: RESEED_PRIORITY_FEE.startLamports,
    });
    expect(sent.instructions).toHaveLength(1);
    const [reseed] = sent.instructions;
    expect(reseed.kind).toBe("reseed");
    // The payer, the token's state and record, its mint; the pool and the position of the record.
    expect(reseed.accounts.slice(0, 4)).toEqual([
      w.payer.address,
      sale.state,
      sale.a.launchRecord,
      sale.mint,
    ]);
    expect(reseed.accounts[9]).toBe(sale.a.pool);
    expect(reseed.accounts[10]).toBe(sale.a.position);
    // It cost the fee and its priority fee, nothing else.
    expect(balance - w.balance()).toBe(
      LAMPORTS_PER_SIGNATURE + RESEED_PRIORITY_FEE.startLamports
    );

    // Again: nothing is owed.
    expect(await reseedToken(sale.mint, w.deps)).toEqual({
      status: "not-pending",
    });
  });

  test("a restart that lands late still counts, and the priority fee rises until it does", async () => {
    const { w, sale } = await launched();
    patchRecord(w, sale, { restartPending: true });
    w.env.priceAtMinimum.add(sale.mint);
    w.rpc.options.blockhashLifetime = 3;
    w.rpc.forgetSends();
    // The first blockhash's sends are all lost; under the second it lands.
    w.rpc.options.landOnSend = 5;
    const landedBefore = w.rpc.landed.length;
    expect(await reseedToken(sale.mint, w.deps)).toEqual({
      status: "reseeded",
    });
    const [sent] = w.rpc.landed.slice(landedBefore);
    expect(sent.config.priorityFeeLamports).toBeGreaterThan(
      RESEED_PRIORITY_FEE.startLamports
    );
    expect(sent.config.priorityFeeLamports).toBeLessThanOrEqual(
      RESEED_PRIORITY_FEE.maxLamports
    );
  });

  test("what goes wrong is a kind, and names nothing", async () => {
    const { w, sale } = await launched();
    patchRecord(w, sale, { restartPending: true });
    w.env.priceAtMinimum.add(sale.mint);

    // Another refusal than "not yet".
    w.rpc.options.simulationError = () => ({
      InstructionError: [0, { Custom: 3012 }],
    });
    const refused = await reseedToken(sale.mint, w.deps);
    expect(refused).toEqual({ status: "failed", kind: "simulation-failed" });
    w.rpc.options.simulationError = undefined;

    // The RPC doesn't answer.
    w.rpc.options.down = true;
    const down = await reseedToken(sale.mint, w.deps);
    expect(down).toEqual({ status: "failed", kind: "rpc-error" });
    w.rpc.options.down = false;

    // The chain can't be read.
    w.chain.failReads = true;
    const unread = await reseedToken(sale.mint, w.deps);
    expect(unread).toEqual({ status: "failed", kind: "chain-error" });
    w.chain.failReads = false;

    // A record whose token can't be found.
    w.chain.accounts.delete(sale.a.tokenVault);
    const lost = await reseedToken(sale.mint, w.deps);
    expect(lost).toEqual({ status: "failed", kind: "no-token" });

    for (const outcome of [refused, down, unread, lost])
      expectNothingNamed(outcome);
    expect(w.record(sale)?.restartPending).toBe(true);
  });
});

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
      loadedAccountsDataSizeLimit: 2 * 1024 * 1024,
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
  /** Two live tokens whose pulls left a restart: one whose price is back at the minimum, one not; and fees to forward. */
  async function afterPulls() {
    const w = await world();
    const ready = await w.addSale([SOL]);
    const waiting = await w.addSale([SOL]);
    const fine = await w.addSale([SOL]);
    for (const sale of [ready, waiting, fine]) {
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      expect((await payOutToken(sale, w.deps)).status).toBe("complete");
    }
    patchRecord(w, ready, { restartPending: true });
    patchRecord(w, waiting, { restartPending: true });
    w.env.priceAtMinimum.add(ready.mint);
    const treasury = await setTreasury(w);
    const benchFees = await fundBenchFees(w, 2n * SOL);
    const sentBefore = w.rpc.landed.length;
    return {
      w,
      ready,
      waiting,
      fine,
      treasury,
      benchFees,
      landed: () => w.rpc.landed.slice(sentBefore),
    };
  }

  test("a run restarts what the program allows and forwards the fees, after everything else", async () => {
    const a = await afterPulls();
    const { w } = a;
    const start = w.balance();
    const j = job(w);
    const report = await j.run(RUN);

    expect(j.calls.map((call) => call.split(" (")[0])).toEqual([
      "list closed sales",
      "list unpaid launches",
      "list empty tickets",
      "list pending restarts",
      "list live tokens",
    ]);
    expect(kindsOf(a.landed())).toEqual(["reseed", "sweep-treasury"]);
    expect(w.record(a.ready)?.restartPending).toBe(false);
    // The program said "not yet" for the other; the next run asks again.
    expect(w.record(a.waiting)?.restartPending).toBe(true);
    expect(lamportsAt(w, a.treasury)).toBe(3n * SOL);
    expect(lamportsAt(w, a.benchFees)).toBe(rentFor(0));

    const spent = start - w.balance();
    expect(spent).toBe(
      LAMPORTS_PER_SIGNATURE +
        RESEED_PRIORITY_FEE.startLamports +
        LAMPORTS_PER_SIGNATURE
    );
    expect(report).toMatchObject({
      mode: "run",
      ok: true,
      pendingRestarts: 2,
      reseeded: 1,
      restartsWaiting: 1,
      reseedFailures: {},
      feesCollectedLamports: 2n * SOL,
      feesSweptLamports: 2n * SOL,
      spentLamports: spent,
    });
    expect(report.sweepFailure).toBeUndefined();
    expect(j.lines.slice(-6)).toEqual([
      "[settle-sales] pending restarts: 2",
      "[settle-sales] restarts: done 1, waiting for the price 1, failed 0",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)",
      "[settle-sales] fees collected: 2 SOL (due to be forwarded)",
      "[settle-sales] fees forwarded: 2 SOL",
      `[settle-sales] spent ${formatSol(spent)} SOL`,
    ]);
    expectCountsOnly(j.lines);

    // The next run: one restart still waits, and there is nothing to forward.
    const again = job(w);
    const second = await again.run(RUN);
    expect(second).toMatchObject({
      ok: true,
      pendingRestarts: 1,
      reseeded: 0,
      restartsWaiting: 1,
      feesCollectedLamports: 0n,
      feesSweptLamports: 0n,
    });
    expect(again.lines).toContain(
      "[settle-sales] fees collected: 0 SOL (forwarded from 0.05 SOL)"
    );
  });

  test("a dry run counts them, adds their cost, and sends nothing", async () => {
    const a = await afterPulls();
    const { w } = a;
    const balance = w.balance();
    const j = job(w);
    const report = await j.run({ mode: "dry-run" });

    const cost =
      2n * (LAMPORTS_PER_SIGNATURE + RESEED_PRIORITY_FEE.maxLamports) +
      LAMPORTS_PER_SIGNATURE;
    expect(report).toMatchObject({
      mode: "dry-run",
      ok: true,
      pendingRestarts: 2,
      reseeded: 0,
      restartsWaiting: 0,
      feesCollectedLamports: 2n * SOL,
      feesSweptLamports: 0n,
      estimatedLamports: cost,
    });
    expect(j.lines.slice(-4)).toEqual([
      "[settle-sales] pending restarts: 2",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 0 (0 SOL)",
      "[settle-sales] fees collected: 2 SOL (due to be forwarded)",
      `[settle-sales] cost: at most about ${formatSol(cost)} SOL; bench_payer holds ${formatSol(balance)} SOL`,
    ]);
    expect(a.landed()).toHaveLength(0);
    expect(w.balance()).toBe(balance);
    expect(w.record(a.ready)?.restartPending).toBe(true);
    expect(lamportsAt(w, a.treasury)).toBe(SOL);
  });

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

  test("one token's failed restart doesn't hold up the next, nor the fees", async () => {
    const a = await afterPulls();
    const { w } = a;
    w.env.priceAtMinimum.add(a.waiting.mint);
    // The first restart listed (by mint) is refused for a reason of its own.
    const [first] = [a.ready, a.waiting].sort((x, y) =>
      x.mint < y.mint ? -1 : 1
    );
    w.rpc.options.simulationError = (sent) =>
      sent.instructions[0].kind === "reseed" &&
      sent.instructions[0].accounts[3] === first.mint
        ? { InstructionError: [0, { Custom: 3012 }] }
        : undefined;
    const j = job(w);
    const report = await j.run(RUN);
    expect(report).toMatchObject({
      ok: false,
      pendingRestarts: 2,
      reseeded: 1,
      restartsWaiting: 0,
      reseedFailures: { "simulation-failed": 1 },
      feesSweptLamports: 2n * SOL,
    });
    expect(report.stopped).toBeUndefined();
    expect(j.lines).toContain(
      "[settle-sales] restart failed: simulation-failed 1"
    );
    expect(w.record(first)?.restartPending).toBe(true);
    expectCountsOnly(j.lines);
  });

  test("--max-sol: no restart is sent that could take bench_payer past it", async () => {
    const a = await afterPulls();
    const { w } = a;
    const j = job(w);
    const report = await j.run({
      mode: "run",
      maxLamports:
        LAMPORTS_PER_SIGNATURE + RESEED_PRIORITY_FEE.maxLamports - 1n,
    });
    expect(report.stopped).toBe("--max-sol reached");
    expect(report.reseeded).toBe(0);
    expect(a.landed()).toHaveLength(0);
    expect(w.record(a.ready)?.restartPending).toBe(true);
  });
});

// ---------------------------------------------------------------- Bench's half of the fees

/** Trading since the position's fees were last claimed: `lamports` more are pending in it. */
function addFees(w: World, sale: Sale, lamports: bigint) {
  const position = decodeDammPosition(
    w.chain.accounts.get(sale.a.position)!.data
  );
  patchPosition(w, sale, { feeBPending: position.feeBPending + lamports });
}

/** What `sale`'s position is owed right now, by the chain's own count. */
const feesIn = (w: World, sale: Sale) =>
  feesOwed(
    decodeDammPool(w.chain.accounts.get(sale.a.pool)!.data),
    decodeDammPosition(w.chain.accounts.get(sale.a.position)!.data)
  );

/**
 * Someone else's claim of `sale`'s fees, as each of the program's three makes
 * it: the position is owed nothing, Bench's half is in the program's fee
 * account and the owner's in the token's SOL vault.
 */
async function claimedElsewhere(w: World, sale: Sale) {
  const fees = feesIn(w, sale);
  const [benchFees] = await findBenchFeesPda();
  patchPosition(w, sale, {
    feeBPerTokenCheckpoint: decodeDammPool(
      w.chain.accounts.get(sale.a.pool)!.data
    ).feeBPerLiquidity,
    feeBPending: 0n,
  });
  credit(w.chain.accounts, benchFees, fees / 2n);
  credit(w.chain.accounts, sale.a.saleVault, fees - fees / 2n);
}

/**
 * `count` live tokens, in mint order (the order the job lists them in), with
 * their depositors paid; a treasury; and the program's fee account at its
 * rent minimum, as `set_treasury` leaves it.
 */
async function liveWorld(count = 1) {
  const w = await world();
  const tokens: Sale[] = [];
  for (let i = 0; i < count; i++) {
    const sale = await w.addSale([SOL]);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect((await payOutToken(sale, w.deps)).status).toBe("complete");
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

/** The mint a `collect_fees` names, or a `dlmm_collect_fees`. */
const collectedMint = (sent: Sent) =>
  sent.instructions[0].kind === "collect-fees"
    ? sent.instructions[0].accounts[3]
    : sent.instructions[0].kind === "dlmm-collect-fees"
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

describe("collectFees: Bench's half of a token's fees", () => {
  test("below the minimum the fees stay in the position: a collection costs a fee", async () => {
    expect(COLLECT_MIN_LAMPORTS).toBe(10_000_000n);
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    // No fees at all.
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
    // One lamport short of the minimum for Bench: the odd lamport is the owner's.
    addFees(w, sale, 2n * COLLECT_MIN_LAMPORTS - 1n);
    expect(await readCollectableFees(sale, w.deps)).toBe(
      COLLECT_MIN_LAMPORTS - 1n
    );
    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "below-threshold",
      lamports: COLLECT_MIN_LAMPORTS - 1n,
    });
    expect(f.simulated()).toHaveLength(0);
    expect(f.sent()).toHaveLength(0);
    expect(feesIn(w, sale)).toBe(2n * COLLECT_MIN_LAMPORTS - 1n);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0));
  });

  test("from the minimum on: one transaction of bench_payer's; Bench's half goes to the program's fee account, the owner's waits in the token's SOL vault", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addFees(w, sale, 2n * COLLECT_MIN_LAMPORTS + 1n);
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
    expect(feesIn(w, sale)).toBe(0n);

    expect(f.landed()).toHaveLength(1);
    const [sent] = f.landed();
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(sent.signers).toEqual([w.payer.address]);
    expect(sent.config).toEqual({
      computeUnitLimit: COLLECT_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: COLLECT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: COLLECT_PRIORITY_FEE.startLamports,
    });
    expect(sent.instructions.map((instruction) => instruction.kind)).toEqual([
      "collect-fees",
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

  test("the instruction names the token's accounts and the record's pool; only the payer signs, and the owner's wallet isn't named", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    const instruction = await buildCollectFeesInstruction({
      payer: w.payer.address,
      owner: sale.owner,
      mint: sale.mint,
      pool: sale.a.pool,
    });
    expect(instruction.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect([...(instruction.data ?? [])]).toEqual([
      ...COLLECT_FEES_DISCRIMINATOR,
    ]);
    const accounts = instruction.accounts ?? [];
    const addresses = accounts.map((meta) => meta.address);
    expect(addresses).toHaveLength(19);
    expect(addresses.slice(0, 4)).toEqual([
      w.payer.address,
      sale.state,
      sale.a.launchRecord,
      sale.mint,
    ]);
    expect(addresses.slice(5, 7)).toEqual([
      sale.a.tokenVault,
      sale.a.saleVault,
    ]);
    expect(addresses[8]).toBe(f.benchFees);
    expect(addresses.slice(10, 15)).toEqual([
      sale.a.pool,
      sale.a.position,
      sale.a.positionNftAccount,
      sale.a.dammTokenAVault,
      sale.a.dammTokenBVault,
    ]);
    // Anyone may send it: whoever pays is its one signer.
    expect(
      accounts
        .filter((meta) => isSignerRole(meta.role))
        .map((meta) => meta.address)
    ).toEqual([w.payer.address]);
    expect(addresses).not.toContain(sale.owner);
    // A fee claim doesn't write the pool.
    expect(accounts[10].role).toBe(AccountRole.READONLY);
  });

  test("fees that came in since the position was last touched are collected with the rest", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    // The pool's counter is ahead of the position's checkpoint by what brings
    // its liquidity 0.5 SOL; 0.1 SOL and a lamport were pending already.
    const liquidity = TEMPLATE.launchLiquidity;
    patchPool(w, sale, {
      feeBPerLiquidity: ((500_000_000n << 128n) + liquidity - 1n) / liquidity,
    });
    addFees(w, sale, 100_000_001n);
    expect(feesIn(w, sale)).toBe(600_000_001n);

    expect(await collectFees(sale.mint, w.deps)).toEqual({
      status: "collected",
      lamports: 300_000_000n,
    });
    // What the program paid is what was read.
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + 300_000_000n);
    expect(lamportsAt(w, sale.a.saleVault)).toBe(rentFor(0) + 300_000_001n);
    expect(feesIn(w, sale)).toBe(0n);
  });

  test("the minimum can be set; nothing at all is never collected", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addFees(w, sale, 20_001n);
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
      addFees(w, sale, fees);
      expect(await collectFees(sale.mint, w.deps, { minLamports: 0n })).toEqual(
        { status: "below-threshold", lamports: 0n }
      );
    }
    expect(f.simulated()).toHaveLength(simulations);
    expect(f.landed()).toHaveLength(1);
  });

  test("without the program's fee account a half below its rent minimum can't be collected, and isn't tried", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    // No treasury was ever set: nothing lives at the fee account's address.
    w.chain.accounts.delete(f.benchFees);
    addFees(w, sale, 2n * rentFor(0) - 1n);
    expect(await collectFees(sale.mint, w.deps, { minLamports: 1n })).toEqual({
      status: "below-threshold",
      lamports: 0n,
    });
    expect(f.simulated()).toHaveLength(0);
    expect(feesIn(w, sale)).toBe(2n * rentFor(0) - 1n);

    // A half worth an account creates it.
    addFees(w, sale, 1n);
    expect(await collectFees(sale.mint, w.deps, { minLamports: 1n })).toEqual({
      status: "collected",
      lamports: rentFor(0),
    });
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0));
  });

  test("someone else collected in between: the program finds nothing, and nothing is sent", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addFees(w, sale, SOL);
    const balance = w.balance();
    // Read as due; by the time it is simulated, another sender's collection
    // has landed.
    w.rpc.options.beforeSimulation = () => claimedElsewhere(w, sale);
    expect(await collectFees(sale.mint, w.deps)).toEqual({ status: "nothing" });
    expect(f.simulated()).toHaveLength(1);
    expect(f.sent()).toHaveLength(0);
    // The refusal cost nothing.
    expect(w.balance()).toBe(balance);
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + SOL / 2n);
  });

  test("a collection that lands late still counts, and the priority fee rises until it does", async () => {
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addFees(w, sale, SOL);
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
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addFees(w, sale, SOL);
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
    const f = await liveWorld();
    const { w } = f;
    const [sale] = f.tokens;
    addFees(w, sale, SOL);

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
    expect(await readCollectableFees(closed, w.deps)).toBe(0n);

    // A record whose token can't be found.
    const tokenVault = w.chain.accounts.get(sale.a.tokenVault)!;
    w.chain.accounts.delete(sale.a.tokenVault);
    const lost = await collectFees(sale.mint, w.deps);
    expect(lost).toEqual({ status: "failed", kind: "no-token" });
    w.chain.set(tokenVault);

    // Nothing of all that was sent, and the fees are where they were.
    expect(f.sent()).toHaveLength(0);
    expect(feesIn(w, sale)).toBe(SOL);

    // Simulated as due, but another sender's collection lands first: this
    // one then fails on the chain, at its fee's cost.
    const balance = w.balance();
    w.rpc.options.beforeLanding = () => claimedElsewhere(w, sale);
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
    expect(await readCollectableFees(sale, w.deps)).toBe(
      COLLECT_MIN_LAMPORTS - 1n
    );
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
    expect(await readCollectableFees(closed, w.deps)).toBe(0n);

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

describe("settleSales: collections", () => {
  /** Bench's half of what the tests below put into a position that is worth collecting from. */
  const HALF = 300_000_000n;
  const COLLECT_COST =
    LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.maxLamports;
  /** What a collection that lands at once really costs. */
  const COLLECT_SPENT =
    LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.startLamports;

  test("a run collects where Bench's half has reached the minimum, then forwards it; the owners' halves wait in their tokens' SOL vaults", async () => {
    const f = await liveWorld(4);
    const { w } = f;
    const [rich, ready, small, none] = f.tokens;
    addFees(w, rich, 2n * HALF + 1n);
    // Exactly the minimum for Bench, and one lamport short of it.
    addFees(w, ready, 2n * COLLECT_MIN_LAMPORTS);
    addFees(w, small, 2n * COLLECT_MIN_LAMPORTS - 1n);
    const start = w.balance();
    const j = job(w);
    const report = await j.run(RUN);

    // After the restarts, before the fees are forwarded.
    expect(j.calls.map((call) => call.split(" (")[0])).toEqual([
      "list closed sales",
      "list unpaid launches",
      "list empty tickets",
      "list pending restarts",
      "list live tokens",
    ]);
    const landed = f.landed();
    expect(kindsOf(landed)).toEqual([
      "collect-fees",
      "collect-fees",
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
    expect(feesIn(w, rich)).toBe(0n);
    expect(feesIn(w, ready)).toBe(0n);
    // Below the minimum nothing moved.
    expect(feesIn(w, small)).toBe(2n * COLLECT_MIN_LAMPORTS - 1n);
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
      "[settle-sales] pending restarts: 0",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 2 (0.31 SOL)",
      "[settle-sales] collections: done 2 (0.31 SOL), failed 0",
      "[settle-sales] fees collected: 0.31 SOL (due to be forwarded)",
      "[settle-sales] fees forwarded: 0.31 SOL",
      `[settle-sales] spent ${formatSol(spent)} SOL`,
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
    const f = await liveWorld(3);
    const { w } = f;
    const [rich, ready, small] = f.tokens;
    addFees(w, rich, 2n * HALF + 1n);
    addFees(w, ready, 2n * COLLECT_MIN_LAMPORTS);
    addFees(w, small, 2n * COLLECT_MIN_LAMPORTS - 1n);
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
    expect(j.lines.slice(-4)).toEqual([
      "[settle-sales] pending restarts: 0",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 2 (0.31 SOL)",
      "[settle-sales] fees collected: 0 SOL (due to be forwarded with what a run collects)",
      `[settle-sales] cost: at most about ${formatSol(cost)} SOL; bench_payer holds ${formatSol(balance)} SOL`,
    ]);
    expectCountsOnly(j.lines);
    expect(f.sent()).toHaveLength(0);
    expect(f.simulated()).toHaveLength(0);
    expect(w.balance()).toBe(balance);
    expect(feesIn(w, rich)).toBe(2n * HALF + 1n);
    expect(lamportsAt(w, f.treasury)).toBe(SOL);

    // What a run would collect can stay under the sweep's own minimum: then
    // no sweep is in the cost.
    const g = await liveWorld();
    addFees(g.w, g.tokens[0], 2n * COLLECT_MIN_LAMPORTS);
    const k = job(g.w);
    expect(await k.run({ mode: "dry-run" })).toMatchObject({
      ok: true,
      collectableTokens: 1,
      collectableLamports: COLLECT_MIN_LAMPORTS,
      estimatedLamports: COLLECT_COST,
    });
    expect(k.lines).toContain(
      "[settle-sales] fees collected: 0 SOL (forwarded from 0.05 SOL)"
    );
  });

  test("without a treasury what is collected waits in the program's account, and a dry run says so beforehand", async () => {
    // Launches opened before a treasury was required: none is set, and
    // nothing lives at the fee account's address yet.
    const { w, sale } = await launched([SOL]);
    expect((await payOutToken(sale, w.deps)).status).toBe("complete");
    addFees(w, sale, 2n * HALF);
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
    const f = await liveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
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
    expect(feesIn(w, f.tokens[0])).toBe(2n * HALF);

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
    expect(kindsOf(f.landed())).toEqual(["collect-fees"]);
    expect(k.lines).toContain(
      "[settle-sales] collections: done 1 (0.3 SOL), failed 0"
    );
    // What it brought waits in the program's account for the next run's sweep.
    expect(lamportsAt(w, f.benchFees)).toBe(rentFor(0) + HALF);
    expect(feesIn(w, f.tokens[1])).toBe(2n * HALF);
  });

  test("one token's failed collection doesn't hold up the next, nor the sweep", async () => {
    const f = await liveWorld(2);
    const { w } = f;
    const [first, second] = f.tokens;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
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
    expect(kindsOf(f.landed())).toEqual(["collect-fees", "sweep-treasury"]);
    expect(j.lines).toContain(
      "[settle-sales] collections: done 1 (0.3 SOL), failed 1"
    );
    expect(j.lines).toContain(
      "[settle-sales] collection failed: simulation-failed 1"
    );
    // The refused one's fees are still in its position, for the next run.
    expect(feesIn(w, first)).toBe(2n * HALF);
    expect(feesIn(w, second)).toBe(0n);
    expectCountsOnly(j.lines);
  });

  test("a collection that doesn't land in time stops the job; the next run goes on", async () => {
    const f = await liveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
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
    expect(j.lines.slice(-4)).toEqual([
      "[settle-sales] collections: done 0 (0 SOL), failed 1",
      "[settle-sales] collection failed: timeout 1",
      "[settle-sales] spent 0 SOL",
      "[settle-sales] stopped: a transaction didn't land in time",
    ]);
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
    const f = await liveWorld(3);
    const { w } = f;
    const [first, second, third] = f.tokens;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
    // While the first collection is on its way, someone else's lands for the
    // second token: by its turn nothing is due there.
    w.rpc.options.beforeLanding = async (sent) => {
      if (collectedMint(sent) === first.mint) await claimedElsewhere(w, second);
    };
    // The third is still due when its turn comes. By its simulation it isn't,
    // and the program says so.
    w.rpc.options.beforeSimulation = async (sent) => {
      if (collectedMint(sent) === third.mint) await claimedElsewhere(w, third);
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
    expect(kindsOf(f.landed())).toEqual(["collect-fees", "sweep-treasury"]);
    expect(j.lines).toContain(
      "[settle-sales] collections: done 1 (0.3 SOL), failed 0"
    );
    // Whoever collected them, Bench's halves are in the treasury.
    expect(lamportsAt(w, f.treasury)).toBe(SOL + 3n * HALF);
    expectCountsOnly(j.lines);
  });

  test("a token listed as live whose launch record the node doesn't show is passed over", async () => {
    const f = await liveWorld();
    const { w } = f;
    addFees(w, f.tokens[0], 2n * HALF);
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
    const f = await liveWorld(3);
    const { w } = f;
    const [first, second, third] = f.tokens;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
    // The second token's position isn't DAMM v2's.
    w.chain.set({
      ...w.chain.accounts.get(second.a.position)!,
      owner: SYSTEM_PROGRAM,
    });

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
      "collect-fees",
      "collect-fees",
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
    const f = await liveWorld(FEE_READ_FAILURE_LIMIT + 1);
    const { w } = f;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
    // As many in a row as the job takes for the cluster's problem; the one
    // after them could be read.
    for (const sale of f.tokens.slice(0, FEE_READ_FAILURE_LIMIT))
      w.chain.set({
        ...w.chain.accounts.get(sale.a.position)!,
        owner: SYSTEM_PROGRAM,
      });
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
    expect(feesIn(w, f.tokens[FEE_READ_FAILURE_LIMIT])).toBe(2n * HALF);
    expect(j.lines).toContain(
      `[settle-sales] tokens whose fees couldn't be read: ${FEE_READ_FAILURE_LIMIT}; reading them keeps failing, so nothing is collected`
    );
    expectCountsOnly(j.lines);
  });

  test("failures that aren't in a row don't add up to the cluster's: every readable token is collected from", async () => {
    const f = await liveWorld(FEE_READ_FAILURE_LIMIT + 2);
    const { w } = f;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
    // Every token but the second can't be read: the row is broken once.
    const readable = f.tokens[1];
    for (const sale of f.tokens)
      if (sale !== readable)
        w.chain.set({
          ...w.chain.accounts.get(sale.a.position)!,
          owner: SYSTEM_PROGRAM,
        });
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
    for (const sale of f.tokens.slice(-2))
      w.chain.set({
        ...w.chain.accounts.get(sale.a.position)!,
        owner: DAMM_V2_PROGRAM_ADDRESS,
      });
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

  test("DLMM Pro tokens whose pool doesn't read as their own though the chain answered, as many in a row as stop a run: counted on their own, and every other token is still collected", async () => {
    const f = await liveWorld(2);
    const { w } = f;
    for (const sale of f.tokens) addFees(w, sale, 2n * HALF);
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
    w.chain.set({
      ...w.chain.accounts.get(unread.a.position)!,
      owner: SYSTEM_PROGRAM,
    });
    const second = f.tokens[1];
    addFees(w, second, 2n * HALF);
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
    const f = await liveWorld();
    const { w } = f;
    addFees(w, f.tokens[0], 2n * HALF);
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
    expect(feesIn(w, f.tokens[0])).toBe(2n * HALF);
    expect(j.lines).toContain(
      "[settle-sales] live tokens: listing them failed, so nothing is collected"
    );
    expectCountsOnly(j.lines);
  });
});

describe("settleSales: collections on DLMM Pro", () => {
  /** Bench's half of what the tests below put into a position that is worth collecting from. */
  const HALF = 300_000_000n;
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
      "list pending restarts",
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
      "[settle-sales] pending restarts: 0",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 2 (0.31 SOL)",
      "[settle-sales] collections: done 2 (0.31 SOL), failed 0",
      "[settle-sales] fees collected: 0.31 SOL (due to be forwarded)",
      "[settle-sales] fees forwarded: 0.31 SOL",
      `[settle-sales] spent ${formatSol(spent)} SOL`,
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
    expect(j.lines.slice(-4)).toEqual([
      "[settle-sales] pending restarts: 0",
      "[settle-sales] tokens with 0.01 SOL or more of fees for Bench: 2 (0.31 SOL)",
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
      "[settle-sales] fees collected: 0 SOL (forwarded from 0.05 SOL)"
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
      "[settle-sales] collections: done 1 (0.3 SOL), failed 0"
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
      "[settle-sales] collections: done 1 (0.3 SOL), failed 1"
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
    expect(j.lines.slice(-4)).toEqual([
      "[settle-sales] collections: done 0 (0 SOL), failed 1",
      "[settle-sales] collection failed: timeout 1",
      "[settle-sales] spent 0 SOL",
      "[settle-sales] stopped: a transaction didn't land in time",
    ]);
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
      "[settle-sales] collections: done 1 (0.3 SOL), failed 0"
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

describe("log hygiene", () => {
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
      const w = await world();
      const sale = await w.addSale(DEPOSITS);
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
      const f = await liveWorld(2);
      for (const token of f.tokens) addFees(f.w, token, SOL);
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
    expect(SETTLE_SALES_USAGE).toContain("collect_fees");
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
    // No clock or program override: the wall clock and Bench's program.
    expect(deps.now).toBeUndefined();
    expect(deps.programAddress).toBeUndefined();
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
const stepsOf = (sents: Sent[]) =>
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
 * Someone else's pool where the token's launch pool would go: an account of
 * DLMM Pro's at the pair's one launch pool address, and no DLMM Pro record
 * of Bench's with it. DLMM Pro's rule keeps the real chain from showing
 * this before a launch (only a holder of the token can create the pool).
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

describe("launchToken on DLMM Pro", () => {
  test("both steps in one transaction from bench_payer, version 1, with their limits and the launch's fee, simulated once; then the read-back", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-3", { depositors: 3 });
    const before = w.balance();
    const answers = recordSimulations(w);
    const outcome = await launchToken(sale, w.deps);
    expect(outcome).toEqual({ status: "launched" });

    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    const [sent] = w.rpc.landed;
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(w.payer.address);
    expect(sent.signers).toEqual([w.payer.address]);
    expect(sent.config).toEqual({
      computeUnitLimit: DLMM_LAUNCH_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      priorityFeeLamports: LAUNCH_PRIORITY_FEE.startLamports,
    });
    // The first step lends the rent budget; the launch takes no argument.
    expect(getU64Decoder().decode(sent.instructions[0].data, 8)).toBe(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS
    );
    expect([...sent.instructions[1].data]).toEqual([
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
    // More than DAMM v2's: a --max-sol between the two lets one through.
    expect(LAUNCH_RESERVE_LAMPORTS < DLMM_LAUNCH_RESERVE_LAMPORTS).toBe(true);
    expect(LAUNCH_MIN_PAYER_LAMPORTS < DLMM_LAUNCH_MIN_PAYER_LAMPORTS).toBe(
      true
    );
    // The first step's peak: the budget it lends, the record, the two token
    // accounts it shows DLMM Pro, and the fee; after a transaction of both
    // steps that failed on landing, that one's fee too.
    expect(
      DLMM_LAUNCH_RENT_BUDGET_LAMPORTS +
        DLMM_RECORD_RENT +
        2n * TOKEN_ACCOUNT_RENT +
        2n * (LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.maxLamports)
    ).toBeLessThan(DLMM_LAUNCH_MIN_PAYER_LAMPORTS);
    expect(DLMM_LAUNCH_RENT).toBeLessThan(DLMM_LAUNCH_COST_LAMPORTS);
  });

  test("every future address funded below its rent: too many calls for one transaction, so the pool's creation goes alone and the launch after it", async () => {
    const w = await launchWorld();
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
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded"] },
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
        computeUnitLimit: DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit:
          DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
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

  test("every future address funded above its rent: too many calls for one transaction as well, and the steps go one after the other", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-1");
    fundFutureAddresses(w, sale, SOL);
    const answers = recordSimulations(w);
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(answers).toEqual([
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded"] },
      null,
      null,
    ]);
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
  });

  test("four calls are all the room one transaction has: two future addresses funded below their rent still fit, a third doesn't", async () => {
    // 42 + 18 calls untouched, and two more for each address funded below
    // its rent: 64 of 64 with two of them, 66 with three.
    const fits = await launchWorld();
    const two = await fits.addRecordedSale("launch-1");
    fundFutureAddresses(fits, two, rentFor(0), 2);
    expect(await launchToken(two, fits.deps)).toEqual({ status: "launched" });
    expect(stepsOf(fits.rpc.landed)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(fits.rpc.simulations).toHaveLength(1);

    const w = await launchWorld();
    const three = await w.addRecordedSale("launch-1");
    fundFutureAddresses(w, three, rentFor(0), 3);
    const answers = recordSimulations(w);
    expect(await launchToken(three, w.deps)).toEqual({ status: "launched" });
    expect(answers[0]).toEqual({
      InstructionError: [1, "MaxInstructionTraceLengthExceeded"],
    });
    expect(stepsOf(w.rpc.landed)).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
  });

  test("any other refusal: nothing is sent, and the node was asked once more", async () => {
    for (const err of [
      { InstructionError: [1, { Custom: 6059 }] },
      { InstructionError: [1, "ComputationalBudgetExceeded"] },
      { InstructionError: [0, { Custom: 6106 }] },
      "InsufficientFundsForFee",
    ]) {
      const w = await launchWorld();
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
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-1");
    let refusals = 1;
    w.rpc.options.simulationError = () =>
      refusals-- > 0 ? { InstructionError: [1, { Custom: 6059 }] } : null;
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
      const w = await launchWorld();
      const sale = await w.addRecordedSale("launch-1");
      if (scenario === "untouched") w.env.extraFirstStepCalls = 23;
      else {
        w.env.extraFirstStepCalls = 5;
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
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.beforeSimulation = (sent) => {
      if (sent.instructions.length === 1) w.env.extraFirstStepCalls = 5;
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
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [1, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [0, "MaxInstructionTraceLengthExceeded"] },
      { InstructionError: [0, "MaxInstructionTraceLengthExceeded"] },
    ]);
    expect(w.rpc.sends).toHaveLength(0);
    expect(await dlmmRecordOf(w, sale)).toBeNull();
    expectNothingNamed(outcome);
  });

  test("the pool's creation alone, failing on landing for too many calls: too-many-calls, and it was sent that once", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.beforeLanding = (sent) => {
      if (sent.instructions.length === 1) w.env.extraFirstStepCalls = 5;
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
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-2");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.length === 1
        ? { InstructionError: [0, { Custom: 6107 }] }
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
        ? { InstructionError: [0, { Custom: 6107 }] }
        : null;
    const w = await launchWorld();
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

    const v = await launchWorld();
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

  test("someone else's pool at the pair's one launch pool address, and no record: pool-taken, nothing simulated or sent, now or on the next attempt", async () => {
    const w = await launchWorld();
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
    // It says nothing about the settings: with none it is the same answer.
    await w.setDlmmSettings(null);
    expect(await launchToken(sale, w.deps)).toEqual(outcome);
  });

  test("lamports alone don't take the pool's address, and Bench's own pool with its record isn't someone else's: both launch", async () => {
    const funded = await launchWorld();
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
    const w = await launchWorld();
    const started = await w.addRecordedSale("launch-3");
    await strangersFirstStep(w, started);
    takePoolAddress(w, started);
    expect(await launchToken(started, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
  });

  test("someone else's pool appears while ours waits to be simulated: refused, pool-taken, and the node isn't asked why", async () => {
    const w = await launchWorld();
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
    const w = await launchWorld();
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

    const v = await launchWorld();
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
      const w = await launchWorld();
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
        w.setSettings({
          startingMarketCap: 60n * SOL,
          launchAmm: AMM_DLMM_PRO,
        });
      }
      const before = w.balance();
      expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
      expect(stepsOf(w.rpc.simulations)).toEqual([["dlmm-launch"]]);
      expect(stepsOf(w.rpc.landed)).toEqual([["dlmm-launch"]]);
      expect(w.rpc.landed[0].config.computeUnitLimit).toBe(
        DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT
      );
      // Bench's payer paid for the second step alone.
      expect(before - w.balance()).toBe(
        LAUNCH_RECORD_RENT + TOKEN_ACCOUNT_RENT + LAUNCH_FEE
      );
    }
  });

  test("SOL sent to the pool's future addresses between the simulation and the landing: the transaction fails whole, and the steps go one after the other", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-5");
    w.rpc.options.beforeLanding = (sent) => {
      if (sent.instructions.length !== 2) return;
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
    const w = await launchWorld();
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
    const w = await launchWorld();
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
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-7");
    fundFutureAddresses(w, sale, rentFor(0));
    w.rpc.options.simulationError = (sent) =>
      sent.instructions.length === 1 &&
      sent.instructions[0].kind === "dlmm-launch"
        ? { InstructionError: [0, { Custom: 6106 }] }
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
    const w = await launchWorld();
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

    const v = await launchWorld();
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

  test("without DLMM Pro settings or a template, with a template for another starting market cap, or a switch this app doesn't know: settings-not-set, nothing sent", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-0");
    const notSet = { status: "failed", kind: "settings-not-set" } as const;
    await w.setDlmmSettings(null);
    expect(await launchToken(sale, w.deps)).toEqual(notSet);
    await w.setDlmmSettings({ startingMarketCap: 0n, floorSqrtPrice: 0n });
    expect(await launchToken(sale, w.deps)).toEqual(notSet);
    await w.setDlmmSettings({ startingMarketCap: 60n * SOL });
    expect(await launchToken(sale, w.deps)).toEqual(notSet);
    await w.setDlmmSettings();
    w.setSettings({ startingMarketCap: RECORDED_M0, launchAmm: 2 });
    expect(await launchToken(sale, w.deps)).toEqual(notSet);
    expect(w.rpc.simulations).toHaveLength(0);
    // With all of it in place, it launches.
    w.setSettings({ startingMarketCap: RECORDED_M0, launchAmm: AMM_DLMM_PRO });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  });

  test("without the global settings, or with no starting market cap in them, nothing is sent", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-0");
    const [global] = await findGlobalPda();
    const settings = w.chain.accounts.get(global)!;
    w.chain.accounts.delete(global);
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
    });
    // The DLMM Pro settings are for 100 SOL: no template for 0.
    w.chain.set(settings);
    w.setSettings({ startingMarketCap: 0n });
    expect(await launchToken(sale, w.deps)).toEqual({
      status: "failed",
      kind: "settings-not-set",
    });
    expect(w.rpc.simulations).toHaveLength(0);
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("bench_payer must hold the budget a DLMM Pro launch lends and its cost, its first step run or not, or nothing is sent", async () => {
    const short = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS - 1n,
    });
    const sale = await short.addRecordedSale("launch-1");
    const payerShort = { status: "failed", kind: "payer-short" } as const;
    expect(await launchToken(sale, short.deps)).toEqual(payerShort);
    await strangersFirstStep(short, sale);
    expect(await launchToken(sale, short.deps)).toEqual(payerShort);
    expect(short.rpc.simulations).toHaveLength(0);
    expect(short.rpc.sends).toHaveLength(0);

    const enough = await launchWorld({
      balance: DLMM_LAUNCH_MIN_PAYER_LAMPORTS,
    });
    expect(
      await launchToken(await enough.addRecordedSale("launch-1"), enough.deps)
    ).toEqual({ status: "launched" });
  });

  test("a close that lapsed isn't launched, nor its second step after a first that ran; after the owner's next close the launch goes alone", async () => {
    const w = await launchWorld();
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

  test("the switch moved back to DAMM v2: a token whose first step ran launches on DAMM v2, and its DLMM Pro pool stays empty", async () => {
    const w = await dlmmWorld();
    const sale = await w.addRecordedSale("launch-6");
    await strangersFirstStep(w, sale);
    w.setSettings({ startingMarketCap: RECORDED_M0, launchAmm: AMM_DAMM_V2 });
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    expect(stepsOf(w.rpc.landed)).toEqual([["launch"]]);
    expect(w.record(sale)).toMatchObject({
      amm: AMM_DAMM_V2,
      pool: sale.a.pool,
      position: sale.a.position,
    });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({ ok: true });
    // The DLMM Pro record stays, and nothing went into that pool.
    expect(await dlmmRecordOf(w, sale)).not.toBeNull();
    expect(w.chain.accounts.has(address(sale.token.pool))).toBe(false);
  });

  test("already live is a success, and nothing is sent again", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-0");
    expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
    const sends = w.rpc.sends.length;
    const simulations = w.rpc.simulations.length;
    expect(await launchToken(sale, w.deps)).toEqual({ status: "already-live" });
    expect(w.rpc.sends).toHaveLength(sends);
    expect(w.rpc.simulations).toHaveLength(simulations);
  });

  test("another sender's whole launch landed just before ours: ours fails on landing, harmlessly, and the token is live", async () => {
    const w = await launchWorld();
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
    const w = await launchWorld();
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

    const v = await launchWorld();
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
    const w = await launchWorld();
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
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-4", { depositors: 3 });
    expect(await launchAndPayOut(sale, w.deps)).toEqual({
      launch: { status: "launched" },
      payout: { status: "complete", paid: 3 },
    });
    expect(await holdings(w, sale)).toEqual(
      sharesOf(sale, BigInt(sale.launch.tokensBought))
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

/** A world with one recorded sale that launchToken launched on DLMM Pro and read back. */
async function dlmmLaunched(name = "launch-3") {
  const w = await dlmmWorld();
  const sale = await w.addRecordedSale(name);
  expect(await launchToken(sale, w.deps)).toEqual({ status: "launched" });
  return { w, sale };
}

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
    writeAt(w, pool, POOL_AT.poolType, [1]);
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
      poolType: 1,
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
      "the pool names a partner, who could be given a part of Meteora's cut",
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
      "a partner's share of Meteora's cut is set, though no partner is named",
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
      "a pool through a dynamic config, where Meteora's cut is a tenth: not a launch pool",
      ["pool-creator"],
      (w, sale) => writeAt(w, address(sale.token.pool), POOL_AT.poolType, [1]),
    ],
    [
      "a pool through a static config: not a launch pool",
      ["pool-creator"],
      (w, sale) => writeAt(w, address(sale.token.pool), POOL_AT.poolType, [0]),
    ],
    [
      "the whole launch in another pool of the pair, one through a config: not the pair's launch pool, though everything follows from it",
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
      "the range holds less than the launch's liquidity",
      ["pool", "pool-liquidity"],
      (w, sale) => {
        const less = poolOf(w, sale).liquidity - 1n;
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
      "the position holds less than the launch's liquidity",
      ["pool", "position-liquidity"],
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

  test("the launch record's AMM decides whose checks run: DAMM v2's byte reads it as a DAMM v2 launch, an unknown one fails launch-record alone", async () => {
    const { w, sale } = await dlmmLaunched();
    patchRecord(w, sale, { amm: AMM_DAMM_V2 });
    const asDamm = await verifyLaunch(w.chain.reader, sale);
    expect(asDamm.ok).toBe(false);
    if (!asDamm.ok) expect(asDamm.failed).toContain("pool-anchor");
    patchRecord(w, sale, { amm: 7 });
    expect(await verifyLaunch(w.chain.reader, sale)).toEqual({
      ok: false,
      failed: ["launch-record"],
    });
  });

  test("the owner and the mint must be this token's", async () => {
    const w = await launchWorld();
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
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-1");
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: 353_000n,
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    expect(w.rpc.sends).toHaveLength(0);
    expect(w.phaseOf(sale)).toBe(SalePhase.Closed);
  });

  test("too many calls together: ok in two transactions when the pool's creation passes alone (the launch can't be simulated before it has landed)", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-1");
    fundFutureAddresses(w, sale, rentFor(0));
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: 253_000n,
      transactions: 2,
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
      ["dlmm-create-pool"],
    ]);
    expect(w.rpc.sends).toHaveLength(0);
  });

  test("after a first step that ran: the launch alone", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-1");
    await strangersFirstStep(w, sale);
    expect(await simulateLaunch(sale, w.deps)).toEqual({
      ok: true,
      unitsConsumed: 127_000n,
    });
    expect(stepsOf(w.rpc.simulations)).toEqual([["dlmm-launch"]]);
  });

  test("not ok: refused for another reason, its first step refused alone, or settings not ready", async () => {
    const w = await launchWorld();
    const sale = await w.addRecordedSale("launch-1");
    w.rpc.options.simulationError = () => ({
      InstructionError: [1, { Custom: 6059 }],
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

  test("not ok either: someone else's pool at the token's address, which isn't simulated at all, and a pool's creation that makes too many calls by itself", async () => {
    const w = await launchWorld();
    const taken = await w.addRecordedSale("launch-1");
    takePoolAddress(w, taken);
    expect(await simulateLaunch(taken, w.deps)).toEqual({
      ok: false,
      unitsConsumed: null,
    });
    expect(w.rpc.simulations).toHaveLength(0);

    // Too many together, and the pool's creation alone as well: not a
    // launch in two transactions.
    const v = await launchWorld();
    const sale = await v.addRecordedSale("launch-2");
    v.env.extraFirstStepCalls = 23;
    expect(await simulateLaunch(sale, v.deps)).toMatchObject({ ok: false });
    expect(stepsOf(v.rpc.simulations)).toEqual([
      ["dlmm-create-pool", "dlmm-launch"],
    ]);
    fundFutureAddresses(v, sale, rentFor(0));
    v.env.extraFirstStepCalls = 0;
    v.rpc.options.beforeSimulation = (sent) => {
      if (sent.instructions.length === 1) v.env.extraFirstStepCalls = 5;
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
        sharesOf(sale, BigInt(sale.launch.tokensBought))
      );
    expect(j.lines).toContain(
      "[settle-sales] launches: launched 2, already live 0, failed 0"
    );
    expectCountsOnly(j.lines);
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
    // A first step that makes five calls more: 65 of 64 where SOL was sent
    // to the pool's future addresses, 47 where none was.
    const w = await launchWorld();
    w.env.extraFirstStepCalls = 5;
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
    // the other. Nothing of the funded sale's was sent.
    expect(stepsOf(w.rpc.sends.filter((sent) => !isPayout(sent)))).toEqual([
      ["dlmm-create-pool"],
      ["dlmm-launch"],
    ]);
    expect(j.lines).toContain("[settle-sales] launch failed: too-many-calls 1");
    expectCountsOnly(j.lines);

    // A dry run: the one doesn't go through, the other takes two transactions.
    const v = await launchWorld();
    v.env.extraFirstStepCalls = 5;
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

  test("--max-sol between the two AMMs' reserves: a DAMM v2 launch goes, a DLMM Pro launch doesn't", async () => {
    const between = LAUNCH_RESERVE_LAMPORTS;
    expect(between < DLMM_LAUNCH_RESERVE_LAMPORTS).toBe(true);
    const damm = await world();
    await damm.addSale(DEPOSITS);
    expect(
      await job(damm).run({ mode: "run", maxLamports: between })
    ).toMatchObject({ launched: 1 });

    const dlmm = await dlmmWorld();
    await dlmm.addRecordedSale("launch-1");
    const j = job(dlmm);
    expect(await j.run({ mode: "run", maxLamports: between })).toMatchObject({
      ok: false,
      stopped: "--max-sol reached",
      launched: 0,
      spentLamports: 0n,
    });
    expect(dlmm.rpc.sends).toHaveLength(0);
    // With room for a DLMM Pro launch, it goes.
    expect(
      await job(dlmm).run({
        mode: "run",
        maxLamports: DLMM_LAUNCH_RESERVE_LAMPORTS,
      })
    ).toMatchObject({ launched: 1 });
  });

  test("a dry run: DLMM Pro's reserve in the cost, which launches take two transactions, and what bench_payer must hold for one", async () => {
    const w = await launchWorld();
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
      simulations: { ok: 2, failed: 0 },
      estimatedLamports:
        2n * DLMM_LAUNCH_RESERVE_LAMPORTS +
        2n * payoutBatchCostLamports(1, TOKEN_ACCOUNT_RENT),
    });
    expect(j.lines).toContain(
      "[settle-sales] launch simulations: ok 2, failed 0"
    );
    expect(j.lines).toContain(
      "[settle-sales] launches that take two transactions (the pool first, then the launch): 1"
    );
    expectCountsOnly(j.lines);

    // Enough for what a DAMM v2 launch must have, not a DLMM Pro one.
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
