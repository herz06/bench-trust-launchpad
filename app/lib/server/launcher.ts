import "server-only";
import {
  createNoopSigner,
  getAddressDecoder,
  getU64Decoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTokenSize,
} from "@solana-program/token";
import {
  AMM_DAMM_V2,
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  PRESALE_DUST_LAMPORTS,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
  type LaunchRecord,
} from "../../generated/bench";
import { UnknownAmmError, venueOf } from "../amm/venue";
import { decodeDammPool, decodeDammPosition } from "../damm-pool";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
} from "../dlmm/bench-addresses";
import { dlmmSettingsReadiness } from "../dlmm/bench-settings";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  findLaunchAddresses,
  TOKEN_2022_PROGRAM_ADDRESS,
  TOKEN_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import {
  DAMM_MAX_SQRT_PRICE,
  FEE_CLIFF_NUMERATOR,
  FEE_NUMBER_OF_PERIODS,
  launchTemplate,
  presaleTokens,
  solToLamports,
  type LaunchTemplate,
} from "../launch-template";
import {
  sendBenchTransaction,
  simulateBenchTransaction,
  type BenchTransaction,
  type PriorityFee,
  type SendDependencies,
  type SendOptions,
  type SendOutcome,
} from "./bench-sender";
import {
  buildDlmmCreatePoolInstruction,
  buildDlmmLaunchInstruction,
  DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_COMPUTE_UNIT_LIMIT,
  DLMM_LAUNCH_COST_LAMPORTS,
  DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  DLMM_LAUNCH_MIN_PAYER_LAMPORTS,
  DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT,
  isTraceLimitAt,
  readDlmmFirstStep,
  verifyDlmmLaunch,
  type DlmmFirstStep,
  type DlmmLaunchCheck,
} from "./dlmm-launch-chain";
import { UnrecognizedPoolError } from "./fee-chain";
import {
  buildLaunchInstruction,
  buildPayoutInstruction,
  effectivePhase,
  LAUNCH_COMPUTE_UNIT_LIMIT,
  LAUNCH_COST_LAMPORTS,
  LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  LAUNCH_MIN_PAYER_LAMPORTS,
  readDlmmPoolRecord,
  readDlmmSettings,
  readLaunchConfiguration,
  readLaunchRecord,
  readLaunchSettings,
  readTokenState,
  type EmptyTicket,
  type LaunchSettings,
  type SaleSummary,
  type UnpaidLaunch,
  type PendingRestart,
  type UnpaidTicket,
} from "./launch-chain";
import {
  COLLECT_MIN_LAMPORTS,
  COLLECT_PRIORITY_FEE,
  collectFees,
  readCollectableFees,
  readCollectedFees,
  reseedToken,
  RESEED_PRIORITY_FEE,
  SWEEP_MIN_LAMPORTS,
  sweepTreasury,
  type CollectOutcome,
  type ReseedOutcome,
  type SweepOutcome,
} from "./pull-upkeep";
import { LAMPORTS_PER_SIGNATURE, type AccountReader } from "./token-chain";
import { findBenchToken } from "./trusted-sale-access";
import { readTicket } from "./trusted-sale-relay";
import { closeExpiredTicket } from "./trusted-sale-tickets";

/**
 * After the owner's `close_sale` lands: the launch, its read-back and the
 * depositors' payouts (docs/creator-withdrawal-model.md, Closing the trusted
 * sale and Launch reliability; Presale and launch 3–4), and the catch-up job
 * that settles whatever an earlier run left unfinished
 * (scripts/settle-sales.ts).
 *
 * - The launch (`launch` on DAMM v2; `dlmm_create_pool` and `dlmm_launch` on
 *   DLMM Pro, dlmm-launch-chain.ts) and `payout` are permissionless and no
 *   member is there: Bench's payer sends them and pays (bench-sender.ts:
 *   version 1, simulated first, resent until confirmed, the priority fee
 *   rising with each new blockhash). The global settings say which AMM new
 *   launches go to.
 * - Everything is idempotent: a token that's already live, a batch that's
 *   already paid and a payout after the last ticket all count as done. The
 *   close's own follow-up and the catch-up job can run at the same time.
 * - The chain's state decides, read at "confirmed": never a transaction's
 *   logs or events (a node keeps 10,000 bytes of logs, fewer than a full
 *   batch writes).
 * - Nothing here logs. Outcomes and the job's output are counts and kinds,
 *   never a wallet, a mint, a member or a signature, and never an RPC error's
 *   text (the server's RPC URL may carry an API key). `cause` is for tests
 *   and local dev tooling only: never logged, stored or sent.
 */

// ---------------------------------------------------------------- what things cost

/**
 * The launch's priority fee, a total per transaction: 10,000 lamports under
 * the first blockhash, doubled under each new one, at most 0.001 SOL. A
 * launch has to land (Launch reliability 3) and happens once per token.
 */
export const LAUNCH_PRIORITY_FEE: PriorityFee = {
  startLamports: 10_000n,
  maxLamports: 1_000_000n,
};

/** A payout batch's priority fee: smaller, since one token can need many batches. */
export const PAYOUT_PRIORITY_FEE: PriorityFee = {
  startLamports: 5_000n,
  maxLamports: 200_000n,
};

/** The most a launch can take from bench_payer for good: its cost, its signature and the highest priority fee. */
export const LAUNCH_RESERVE_LAMPORTS =
  LAUNCH_COST_LAMPORTS +
  LAMPORTS_PER_SIGNATURE +
  LAUNCH_PRIORITY_FEE.maxLamports;

/**
 * The same for a launch on DLMM Pro: its cost, and three transactions at the
 * highest priority fee. That many are the most one launch sends: both steps
 * together, refused on landing (SOL sent to the pool's future addresses in
 * between), then each step alone (dlmm-launch-chain.ts).
 */
export const DLMM_LAUNCH_RESERVE_LAMPORTS =
  DLMM_LAUNCH_COST_LAMPORTS +
  3n * (LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.maxLamports);

/**
 * Depositors per payout transaction. Each one's associated token account is
 * created in front of the payout, and a transaction's instruction trace holds
 * 64 entries, CPIs included: a creation takes 5, the payout's transfer a
 * sixth, the payout itself one. So 10 depositors would fit (61 entries); 8
 * leaves room (49). Measured in the program's tests (tests/payout.rs).
 */
export const PAYOUT_BATCH_SIZE = 8;

/**
 * A batch's compute budget. Measured in the program's tests (step 10, part 6,
 * since the payout derives each depositor's associated token account itself):
 * 39,530 compute units for one depositor with a creation and 232,435 for ten,
 * so about 23,000 each; the last batch also moves the dust and closes the
 * payout vault. The address search varies, so each depositor gets half as
 * much again. A version 1 transaction's priority fee doesn't grow with the
 * limit.
 */
export const PAYOUT_COMPUTE_UNITS_BASE = 40_000;
export const PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR = 35_000;
/** Bench's program, SPL Token, the associated token program and a batch's small accounts. */
export const PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4 * 1024 * 1024;

/**
 * After this many tickets in a row that can't be paid even alone, a token's
 * payout stops: by then the problem isn't one depositor's token account.
 */
export const PAYOUT_REFUSAL_LIMIT = 2 * PAYOUT_BATCH_SIZE;

/** The most a batch of `depositors` can take from bench_payer: a token account each, the signature and the highest priority fee. */
export function payoutBatchCostLamports(
  depositors: number,
  tokenAccountRent: bigint
): bigint {
  return (
    BigInt(depositors) * tokenAccountRent +
    LAMPORTS_PER_SIGNATURE +
    PAYOUT_PRIORITY_FEE.maxLamports
  );
}

/**
 * How long a launch or a payout batch is resent before this attempt gives up
 * and leaves it to the next run of the catch-up job. The priority fee only
 * rises with each new blockhash, about a minute apart, so the sender's usual
 * two minutes would end at the second step: ten let it climb most of the way
 * to its cap. A caller that can't wait that long sets `send.timeoutMs`.
 */
export const SEND_TIMEOUT_MS = 10 * 60_000;

/** After a confirmation, how long the chain may take to show it (an RPC node behind by a few slots). */
const READ_BACK_ATTEMPTS = 10;
const READ_BACK_INTERVAL_MS = 1_000;

// ---------------------------------------------------------------- dependencies

/** A token by its owner's wallet and its mint. Both are public on the chain; neither goes into an outcome. */
export type TokenRef = { owner: Address; mint: Address };

export type LauncherDependencies = {
  /** Reads the chain at "confirmed" (token-chain.ts: createAccountReader). */
  accounts: AccountReader;
  /** bench_payer and the RPC it sends through (bench-sender.ts). */
  sender: SendDependencies;
  /** A mint's tickets that still hold a deposit, in address order (launch-chain.ts: listUnpaidTickets). */
  listUnpaidTickets(mint: Address): Promise<UnpaidTicket[]>;
  programAddress?: Address;
  /** Unix seconds, for a close's 7-day lapse; tests inject. */
  now?: () => bigint;
  /** The sender's timing; tests inject a clock. */
  send?: SendOptions;
};

const nowSeconds = (deps: { now?: () => bigint }) =>
  deps.now?.() ?? BigInt(Math.floor(Date.now() / 1000));

const sleeper = (deps: LauncherDependencies) =>
  deps.send?.sleep ??
  ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

/** The sender's options for a launch or a batch: the caller's, with this module's longer timeout unless it set one. */
const sendOptions = (deps: LauncherDependencies): SendOptions => ({
  ...deps.send,
  timeoutMs: deps.send?.timeoutMs ?? SEND_TIMEOUT_MS,
});

/** The template for the settings' starting market cap; null while the config or the template isn't set. */
function templateOf(
  settings: LaunchSettings | null
): { dammConfig: Address; template: LaunchTemplate } | null {
  if (!settings?.dammConfig || settings.startingMarketCap === 0n) return null;
  try {
    return {
      dammConfig: settings.dammConfig,
      template: launchTemplate(settings.startingMarketCap),
    };
  } catch {
    // A starting market cap the template's math refuses: the program wouldn't have stored it.
    return null;
  }
}

// ---------------------------------------------------------------- the read-back

/**
 * The fee schedule every Bench pool is created with (docs/fee-schedule.md;
 * launch.rs): 1.5% falling in 19 steps of 0.06% with the market cap, never
 * expiring, and collected in SOL only.
 */
const FEE_MODE_MARKET_CAP_LINEAR = 3;
const FEE_REDUCTION_FACTOR = 600_000n;
const FEE_SCHEDULER_EXPIRATION = 0xffff_ffff;
const COLLECT_FEE_ONLY_SOL = 1;
/** DAMM v2's own rounding can move what the presale buys by a base unit (launch-template.ts). */
const TOKENS_BOUGHT_TOLERANCE = 2n;

/**
 * The read-back's checks of a DAMM v2 launch, by name:
 * - `settings`: the global settings hold the DAMM v2 config and the template;
 * - `token-live`: the owner's token state is this mint's, and live;
 * - `launch-record`: the record names the mint, and the pool and position at
 *   their derived addresses;
 * - `pool`: a DAMM v2 pool lives there, pairing the token with wrapped SOL in
 *   the derived vaults;
 * - `pool-range`: from the template's starting price to DAMM v2's maximum;
 * - `pool-liquidity`: the template's launch liquidity;
 * - `pool-anchor`: exactly the anchor slice is locked for good;
 * - `pool-fee`: the fee schedule, starting from the template's price;
 * - `pool-fee-in-sol`: fees are collected in SOL only;
 * - `pool-creator`: the token state created the pool;
 * - `position`: a DAMM v2 position lives there, this pool's, under the
 *   derived NFT mint;
 * - `position-liquidity`: it holds all the liquidity, the anchor locked, none
 *   vesting;
 * - `position-nft`: its NFT is held for the token state;
 * - `tokens-bought`: the presale bought what the curve gives (within 2 base
 *   units);
 * - `pool-presale`: the pool's SOL vault got the whole presale.
 */
export type DammLaunchCheck =
  | "settings"
  | "token-live"
  | "launch-record"
  | "pool"
  | "pool-range"
  | "pool-liquidity"
  | "pool-anchor"
  | "pool-fee"
  | "pool-fee-in-sol"
  | "pool-creator"
  | "position"
  | "position-liquidity"
  | "position-nft"
  | "tokens-bought"
  | "pool-presale";

/**
 * A read-back's checks on either AMM: DAMM v2's above, DLMM Pro's
 * (dlmm-launch-chain.ts: DlmmLaunchCheck), which add `dlmm-record` and
 * `pool-closed` and share the other names.
 */
export type LaunchCheck = DammLaunchCheck | DlmmLaunchCheck;

/** Which checks failed; names of checks only, no address. */
export type VerifyLaunchResult =
  { ok: true } | { ok: false; failed: LaunchCheck[] };

/** A DAMM v2 account's decoded data; null if nothing of DAMM v2's lives at `address`. */
async function readDammAccount<T>(
  reader: AccountReader,
  address: Address,
  decode: (data: Uint8Array) => T
): Promise<T | null> {
  const account = await reader.getAccount(address);
  if (!account || account.owner !== DAMM_V2_PROGRAM_ADDRESS) return null;
  try {
    return decode(account.data);
  } catch {
    return null;
  }
}

/** A token account's program, mint, owner and amount: the same first 72 bytes in SPL Token and Token-2022. */
async function readTokenAccount(
  reader: AccountReader,
  address: Address
): Promise<{
  program: Address;
  mint: Address;
  owner: Address;
  amount: bigint;
} | null> {
  const account = await reader.getAccount(address);
  if (!account || account.data.length < 72) return null;
  const key = (at: number) =>
    getAddressDecoder().decode(account.data.subarray(at, at + 32));
  return {
    program: account.owner,
    mint: key(0),
    owner: key(32),
    amount: getU64Decoder().decode(account.data, 64),
  };
}

/**
 * The read-back of a launch, on the AMM its launch record names
 * (../amm/venue.ts): a DLMM Pro launch's is `verifyDlmmLaunch`
 * (dlmm-launch-chain.ts); a DAMM v2 launch's, and a token without a launch
 * record, `verifyDammLaunch` below, as before DLMM Pro. A record that names
 * an AMM this app has no code for is never read as another AMM's:
 * `launch-record` fails, and nothing else can be compared.
 *
 * RPC errors throw.
 */
export async function verifyLaunch(
  reader: AccountReader,
  expected: TokenRef,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<VerifyLaunchResult> {
  const record = await readLaunchRecord(reader, expected.mint, programAddress);
  if (record) {
    let amm: string;
    try {
      amm = venueOf(record).amm;
    } catch (error) {
      if (error instanceof UnknownAmmError)
        return { ok: false, failed: ["launch-record"] };
      throw error;
    }
    if (amm === "dlmm")
      return await verifyDlmmLaunch(reader, expected, programAddress);
  }
  return await verifyDammLaunch(reader, expected, record, programAddress);
}

/**
 * The read-back of a DAMM v2 launch, from the chain's state at "confirmed":
 * the token state, the launch record (`record`, as `verifyLaunch` read it),
 * the pool, the position and its NFT, and the pool's SOL, against the
 * template the global settings hold. Every check is made; the result names
 * those that failed (see DammLaunchCheck). An account that's missing fails
 * each check that reads it. Without the settings nothing can be compared,
 * and `settings` is the only name.
 *
 * It's the launch that is checked, so it belongs right after one. Two
 * amounts move later: liquidity someone else adds raises the pool's
 * (`pool-liquidity`), and the owner's pull empties the position. Trades don't
 * disturb it: a buy only adds to the pool's SOL, and nobody holds tokens to
 * sell before the payouts, so `pool-presale` asks for at least the presale
 * (less the 10 lamports the program tolerates), not for exactly it.
 *
 * RPC errors throw.
 */
async function verifyDammLaunch(
  reader: AccountReader,
  expected: TokenRef,
  record: LaunchRecord | null,
  programAddress: Address
): Promise<VerifyLaunchResult> {
  const settings = templateOf(await readLaunchSettings(reader, programAddress));
  if (!settings) return { ok: false, failed: ["settings"] };
  const { template } = settings;
  const a = await findLaunchAddresses(
    { mint: expected.mint, dammConfig: settings.dammConfig },
    { programAddress }
  );
  const [tokenState] = await findTokenStatePda(
    { owner: expected.owner },
    { programAddress }
  );

  const state = await readTokenState(reader, expected.owner, programAddress);
  const pool = await readDammAccount(reader, a.pool, decodeDammPool);
  const position = await readDammAccount(
    reader,
    a.position,
    decodeDammPosition
  );
  const nft = await readTokenAccount(reader, a.positionNftAccount);
  const solVault = await readTokenAccount(reader, a.dammTokenBVault);

  const live =
    state !== null &&
    state.owner === expected.owner &&
    state.mint === expected.mint &&
    state.phase === SalePhase.Live;
  // The close froze it, and the launch doesn't change it.
  const presale = live ? state.presaleTotal : null;
  const bought = presale === null ? null : presaleTokens(template, presale);

  const checks: Record<Exclude<DammLaunchCheck, "settings">, boolean> = {
    "token-live": live,
    "launch-record":
      record !== null &&
      record.mint === expected.mint &&
      record.pool === a.pool &&
      record.position === a.position,
    pool:
      pool !== null &&
      pool.tokenAMint === expected.mint &&
      pool.tokenBMint === WSOL_MINT_ADDRESS &&
      pool.tokenAVault === a.dammTokenAVault &&
      pool.tokenBVault === a.dammTokenBVault,
    "pool-range":
      pool !== null &&
      pool.sqrtMinPrice === template.sqrtMinPrice &&
      pool.sqrtMaxPrice === DAMM_MAX_SQRT_PRICE,
    "pool-liquidity":
      pool !== null && pool.liquidity === template.launchLiquidity,
    "pool-anchor":
      pool !== null && pool.permanentLockLiquidity === template.anchorLiquidity,
    "pool-fee":
      pool !== null &&
      pool.fee.cliffFeeNumerator === FEE_CLIFF_NUMERATOR &&
      pool.fee.baseFeeMode === FEE_MODE_MARKET_CAP_LINEAR &&
      BigInt(pool.fee.numberOfPeriod) === FEE_NUMBER_OF_PERIODS &&
      pool.fee.sqrtPriceStepBps === template.feeSqrtPriceStepBps &&
      pool.fee.schedulerExpirationDuration === FEE_SCHEDULER_EXPIRATION &&
      pool.fee.reductionFactor === FEE_REDUCTION_FACTOR &&
      pool.initSqrtPrice === template.sqrtMinPrice,
    "pool-fee-in-sol":
      pool !== null && pool.collectFeeMode === COLLECT_FEE_ONLY_SOL,
    "pool-creator": pool !== null && pool.creator === tokenState,
    position:
      position !== null &&
      position.pool === a.pool &&
      position.nftMint === a.positionNftMint,
    "position-liquidity":
      position !== null &&
      position.permanentLockedLiquidity === template.anchorLiquidity &&
      position.unlockedLiquidity ===
        template.launchLiquidity - template.anchorLiquidity &&
      position.vestedLiquidity === 0n,
    "position-nft":
      nft !== null &&
      nft.program === TOKEN_2022_PROGRAM_ADDRESS &&
      nft.mint === a.positionNftMint &&
      nft.owner === tokenState &&
      nft.amount === 1n,
    "tokens-bought":
      record !== null &&
      bought !== null &&
      record.tokensBought >= bought - TOKENS_BOUGHT_TOLERANCE &&
      record.tokensBought <= bought + TOKENS_BOUGHT_TOLERANCE,
    "pool-presale":
      solVault !== null &&
      presale !== null &&
      presale > 0n &&
      solVault.program === TOKEN_PROGRAM_ADDRESS &&
      solVault.mint === WSOL_MINT_ADDRESS &&
      solVault.owner === a.poolAuthority &&
      solVault.amount >= presale - PRESALE_DUST_LAMPORTS,
  };
  const failed = (
    Object.keys(checks) as Exclude<DammLaunchCheck, "settings">[]
  ).filter((name) => !checks[name]);
  return failed.length === 0 ? { ok: true } : { ok: false, failed };
}

// ---------------------------------------------------------------- the launch

/**
 * Why a token wasn't launched, or didn't read back:
 * - `no-token`: the wallet has no token state, or it's another mint's;
 * - `not-closed`: the trusted sale is open, so there's nothing to launch;
 * - `close-lapsed`: the close is 7 days old; the sale is open again and the
 *   owner has to close it again;
 * - `settings-not-set`: the global settings have no DAMM v2 config or template;
 *   while new launches go to DLMM Pro, the DLMM Pro settings have no
 *   template, or a template for another starting market cap (stale), unless
 *   the token's pool was created already; or the settings name an AMM this
 *   app doesn't know;
 * - `pool-taken`: on DLMM Pro, the token has no DLMM Pro record, and the one
 *   launch pool its pair has exists all the same: someone else created it
 *   (dlmm-launch-chain.ts: readDlmmFirstStep). The first step can't run, now
 *   or later, so none is sent, and the token can't launch on DLMM Pro. DLMM
 *   Pro's own rule keeps this from happening, so it is for a person to look
 *   into;
 * - `too-many-calls`: on DLMM Pro, the pool's creation alone makes more
 *   calls than a transaction may. Sending the two steps apart doesn't help,
 *   so nothing more is sent. Bench's program and DLMM Pro, as built, stay
 *   within the limit whatever was sent to the pool's future addresses (60
 *   of 64 calls at the most), so this means one of the two has changed: for
 *   a person to look into as well;
 * - `payer-short`: bench_payer holds less than LAUNCH_MIN_PAYER_LAMPORTS, or
 *   DLMM_LAUNCH_MIN_PAYER_LAMPORTS for a launch on DLMM Pro;
 * - `simulation-failed`, `landed-with-error`, `timeout`, `rpc-error`: how the
 *   sender's attempt ended (bench-sender.ts), with the token still not live;
 * - `send-error`: the transaction couldn't be built or signed;
 * - `read-back-failed`: the token is live, but `checks` didn't hold;
 * - `chain-error`: the chain couldn't be read.
 */
export type LaunchFailureKind =
  | "no-token"
  | "not-closed"
  | "close-lapsed"
  | "settings-not-set"
  | "pool-taken"
  | "too-many-calls"
  | "payer-short"
  | "simulation-failed"
  | "landed-with-error"
  | "timeout"
  | "rpc-error"
  | "send-error"
  | "read-back-failed"
  | "chain-error";

export type LaunchFailure = {
  status: "failed";
  kind: LaunchFailureKind;
  /** With `read-back-failed`: the checks that didn't hold. */
  checks?: LaunchCheck[];
  /** Tests and local dev tooling only: never logged, stored or sent. */
  cause?: unknown;
};

export type LaunchOutcome =
  | { status: "launched" } // this call's launch, read back
  | { status: "already-live" } // launched before, or by someone else meanwhile
  | LaunchFailure;

const launchFailed = (
  kind: LaunchFailureKind,
  cause?: unknown
): LaunchFailure =>
  cause === undefined
    ? { status: "failed", kind }
    : { status: "failed", kind, cause };

/**
 * The launch a closed sale is due, by where the settings say new launches
 * go (`set_launch_amm`; anyone can send a launch, so it is never the
 * sender's choice):
 * - on DAMM v2, the one `launch`;
 * - on DLMM Pro, both steps (`dlmm_create_pool`, then `dlmm_launch`) from
 *   Bench's DLMM Pro settings, or the second alone where the token's DLMM
 *   Pro record says the first has run, sent by anyone. Its pool keeps the
 *   template it was created with, so that second step needs nothing of
 *   today's settings, and a template gone stale doesn't stop it.
 */
type DueLaunch =
  | { status: "due"; amm: "damm"; dammConfig: Address }
  | { status: "due"; amm: "dlmm"; step: "both"; settings: DlmmSettings }
  | { status: "due"; amm: "dlmm"; step: "second"; record: DlmmPoolRecord };

type DlmmDueLaunch = Extract<DueLaunch, { amm: "dlmm" }>;

/** The launch a sale is due (DueLaunch), or why there's nothing to launch. */
async function readDueLaunch(
  token: TokenRef,
  deps: LauncherDependencies,
  programAddress: Address
): Promise<DueLaunch | { status: "already-live" } | LaunchFailure> {
  const state = await readTokenState(
    deps.accounts,
    token.owner,
    programAddress
  );
  if (!state || state.mint !== token.mint) return launchFailed("no-token");
  if (state.phase === SalePhase.Live) return { status: "already-live" };
  if (state.phase !== SalePhase.Closed) return launchFailed("not-closed");
  // The launch record is written by the launch alone: with one, the token is
  // live, whatever a node that is behind still shows for its state.
  if (await readLaunchRecord(deps.accounts, token.mint, programAddress))
    return { status: "already-live" };
  // The program refuses a lapsed close (CloseLapsed): the owner closes again.
  if (effectivePhase(state, nowSeconds(deps)) !== SalePhase.Closed)
    return launchFailed("close-lapsed");
  const configuration = await readLaunchConfiguration(
    deps.accounts,
    programAddress
  );
  if (!configuration) return launchFailed("settings-not-set");
  if (configuration.launchAmm === AMM_DAMM_V2) {
    const settings = templateOf(configuration.settings);
    if (!settings) return launchFailed("settings-not-set");
    return { status: "due", amm: "damm", dammConfig: settings.dammConfig };
  }
  if (configuration.launchAmm !== AMM_DLMM_PRO)
    return launchFailed("settings-not-set");
  const first = await readDlmmFirstStep(
    deps.accounts,
    token.mint,
    programAddress
  );
  // The first step ran, by Bench or by anyone: the second goes alone.
  if (first.status === "ran")
    return { status: "due", amm: "dlmm", step: "second", record: first.record };
  // Someone else's pool where this token's would go: no first step can run.
  if (first.status === "pool-taken") return launchFailed("pool-taken");
  // The program refuses the first step on settings that aren't ready for
  // today's starting market cap (DlmmSettingsNotSet, DlmmTemplateStale).
  const settings = await readDlmmSettings(deps.accounts, programAddress);
  if (
    !settings ||
    dlmmSettingsReadiness(
      settings,
      configuration.settings.startingMarketCap
    ) !== "ready"
  )
    return launchFailed("settings-not-set");
  return { status: "due", amm: "dlmm", step: "both", settings };
}

/** The launch as a Bench transaction: one instruction, the limits measured for it, a fee that rises. */
async function launchTransaction(
  token: TokenRef,
  dammConfig: Address,
  deps: LauncherDependencies,
  programAddress: Address
) {
  return {
    instructions: [
      await buildLaunchInstruction(
        {
          payer: deps.sender.benchPayer.address,
          owner: token.owner,
          mint: token.mint,
          dammConfig,
        },
        programAddress
      ),
    ],
    signers: [],
    computeUnitLimit: LAUNCH_COMPUTE_UNIT_LIMIT,
    loadedAccountsDataSizeLimit: LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    priorityFee: LAUNCH_PRIORITY_FEE,
  };
}

/** A DLMM Pro launch's transaction: its instructions, the budget measured for them, the launch's fee that rises. */
function dlmmTransaction(
  instructions: Instruction[],
  computeUnitLimit: number
): Omit<BenchTransaction, "landed"> {
  return {
    instructions,
    signers: [],
    computeUnitLimit,
    loadedAccountsDataSizeLimit: DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    priorityFee: LAUNCH_PRIORITY_FEE,
  };
}

/**
 * A DLMM Pro launch from Bench's DLMM Pro settings: both steps in one
 * transaction (`both`), and the pool's creation alone (`first`) for where
 * the two don't fit. The launch names the accounts the pool's creation is
 * about to make.
 */
async function dlmmFirstStepTransactions(
  token: TokenRef,
  settings: DlmmSettings,
  deps: LauncherDependencies,
  programAddress: Address
) {
  const payer = deps.sender.benchPayer.address;
  const create = await buildDlmmCreatePoolInstruction(
    { payer, owner: token.owner, mint: token.mint, settings },
    programAddress
  );
  const pool = await findDlmmLaunchAddresses(
    {
      mint: token.mint,
      owner: token.owner,
      floorArrayIndex: settings.floorArrayIndex,
      topArrayIndex: settings.topArrayIndex,
    },
    programAddress
  );
  const launch = await buildDlmmLaunchInstruction(
    { payer, owner: token.owner, mint: token.mint, pool },
    programAddress
  );
  return {
    both: dlmmTransaction([create, launch], DLMM_LAUNCH_COMPUTE_UNIT_LIMIT),
    first: dlmmTransaction([create], DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT),
  };
}

/** The second step of a DLMM Pro launch alone, from the token's DLMM Pro record: its pool exists. */
async function dlmmSecondStepTransaction(
  token: TokenRef,
  record: DlmmPoolRecord,
  deps: LauncherDependencies,
  programAddress: Address
) {
  return dlmmTransaction(
    [
      await buildDlmmLaunchInstruction(
        {
          payer: deps.sender.benchPayer.address,
          owner: token.owner,
          mint: token.mint,
          pool: await dlmmPoolAccountsOf(record),
        },
        programAddress
      ),
    ],
    DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT
  );
}

/** How the sender's attempt at a transaction ended, or what kept it from being built or signed. */
type SendResult = SendOutcome | { status: "error"; cause: unknown };

/**
 * Sends a DLMM Pro launch (docs/dlmm-pro.md, section 2, item 2) and says how
 * the last transaction it sent ended (`sent`), or the launch's outcome
 * where the chain settled it on the way (`outcome`).
 *
 * - The second step alone where the first has run: it landed when the
 *   launch record exists.
 * - Otherwise both steps in one transaction, simulated once, as DAMM v2's
 *   launch is. A refused or failed transaction changed nothing, but the
 *   chain may have moved since it was read, so it is read again:
 *   - live (another sender's launch) is done;
 *   - the token's DLMM Pro record (a stranger's first step, landed before
 *     ours) leaves the second step alone;
 *   - the pair's launch pool without that record (someone else's pool,
 *     created since the launch was read as due) ends the launch as
 *     `pool-taken`;
 *   - otherwise the same transaction is simulated once more, for the node's
 *     own error (`isTraceLimitAt`). "Too many calls" at the second
 *     instruction means the two don't fit one transaction, because SOL sent
 *     beforehand to the pool's future addresses makes DLMM Pro create its
 *     accounts in more calls: then the pool's creation goes alone, and the
 *     launch after it. "Too many calls" at the first means the pool's
 *     creation doesn't fit a transaction by itself: the launch ends as
 *     `too-many-calls`, and the pool's creation isn't tried alone. Any other
 *     refusal is the outcome as it came, with nothing sent: no pool is
 *     created for a launch that would fail anyway.
 * - A pool's creation that went alone and didn't land is settled the same
 *   way, and never sent a second time: a stranger's record leaves the second
 *   step alone, a pool without one is `pool-taken`, and where the node
 *   refused it, it is asked once more why: "too many calls" is
 *   `too-many-calls`, anything else the outcome as it came.
 * - Nothing that landed is sent again: each step's `landed()` is the account
 *   it creates, and the second step is built from the record the first wrote.
 */
async function sendDlmmLaunch(
  token: TokenRef,
  due: DlmmDueLaunch,
  deps: LauncherDependencies,
  programAddress: Address
): Promise<{ sent: SendResult } | { outcome: LaunchOutcome }> {
  const send = async (
    build: () => Promise<Omit<BenchTransaction, "landed">>,
    landed: () => Promise<boolean>
  ): Promise<SendResult> => {
    try {
      return await sendBenchTransaction(
        { ...(await build()), landed },
        deps.sender,
        sendOptions(deps)
      );
    } catch (cause) {
      return { status: "error", cause };
    }
  };
  /** Refused in simulation, or failed on landing: the node can say why. */
  const refused = (sent: SendResult) =>
    sent.status === "failed" &&
    (sent.kind === "simulation-failed" || sent.kind === "landed-with-error");
  const launchRecordExists = async () =>
    (await readLaunchRecord(deps.accounts, token.mint, programAddress)) !==
    null;
  const second = async (record: DlmmPoolRecord) => ({
    sent: await send(
      () => dlmmSecondStepTransaction(token, record, deps, programAddress),
      launchRecordExists
    ),
  });

  if (due.step === "second") return await second(due.record);

  // 1. Both steps in one transaction.
  let transactions: Awaited<ReturnType<typeof dlmmFirstStepTransactions>>;
  try {
    transactions = await dlmmFirstStepTransactions(
      token,
      due.settings,
      deps,
      programAddress
    );
  } catch (cause) {
    return { sent: { status: "error", cause } };
  }
  const together = await send(
    async () => transactions.both,
    launchRecordExists
  );
  if (!refused(together)) return { sent: together };

  // 2. Refused whole: what the chain shows now.
  let first: DlmmFirstStep;
  try {
    const state = await readTokenState(
      deps.accounts,
      token.owner,
      programAddress
    );
    if (
      (state?.mint === token.mint && state.phase === SalePhase.Live) ||
      (await launchRecordExists())
    )
      return { outcome: { status: "already-live" } };
    first = await readDlmmFirstStep(deps.accounts, token.mint, programAddress);
  } catch (cause) {
    return { outcome: launchFailed("chain-error", cause) };
  }
  if (first.status === "ran") return await second(first.record);
  if (first.status === "pool-taken")
    return { outcome: launchFailed("pool-taken") };

  // 3. Why: the node's own error, from one more simulation.
  let simulation: Awaited<ReturnType<typeof simulateBenchTransaction>>;
  try {
    simulation = await simulateBenchTransaction(transactions.both, deps.sender);
  } catch (cause) {
    return { outcome: launchFailed("rpc-error", cause) };
  }
  // The pool's creation makes too many calls by itself: alone it would too.
  if (isTraceLimitAt(simulation.err, 0))
    return { outcome: launchFailed("too-many-calls") };
  if (!isTraceLimitAt(simulation.err, 1)) return { sent: together };

  // 4. Too many calls for one transaction: the pool's creation alone. It
  //    landed when the token's DLMM Pro record exists.
  const created = await send(
    async () => transactions.first,
    async () =>
      (await readDlmmPoolRecord(deps.accounts, token.mint, programAddress)) !==
      null
  );
  if (created.status === "confirmed" || created.status === "landed") {
    // The second step is built from the record, which a node that is behind
    // may not show yet.
    const sleep = sleeper(deps);
    let chainError: unknown;
    for (let attempt = 0; attempt < READ_BACK_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(READ_BACK_INTERVAL_MS);
      let record: DlmmPoolRecord | null;
      try {
        record = await readDlmmPoolRecord(
          deps.accounts,
          token.mint,
          programAddress
        );
      } catch (cause) {
        chainError = cause;
        continue;
      }
      if (record) return await second(record);
    }
    return { outcome: launchFailed("chain-error", chainError) };
  }

  // 5. It didn't land. A stranger's may have, just before it, or someone
  //    else's pool may stand at its address by now.
  try {
    first = await readDlmmFirstStep(deps.accounts, token.mint, programAddress);
  } catch {
    // How the sender's attempt ended stands.
    return { sent: created };
  }
  if (first.status === "ran") return await second(first.record);
  if (first.status === "pool-taken")
    return { outcome: launchFailed("pool-taken") };
  if (!refused(created)) return { sent: created };
  // Refused alone: the node's own error, as for the two together. Too many
  // calls in the one instruction there is leaves no way of sending it.
  try {
    simulation = await simulateBenchTransaction(
      transactions.first,
      deps.sender
    );
  } catch (cause) {
    return { outcome: launchFailed("rpc-error", cause) };
  }
  return isTraceLimitAt(simulation.err, 0)
    ? { outcome: launchFailed("too-many-calls") }
    : { sent: created };
}

/**
 * Launches `token` if its sale is closed and the close hasn't lapsed: checks
 * that bench_payer can pay, sends the launch due (simulated first, resent
 * until it lands; on DLMM Pro one or two transactions, `sendDlmmLaunch`),
 * then reads the launch back (`verifyLaunch`). A token that is live already
 * is a success: a second launch, by this call or another sender, fails
 * harmlessly on the launch record. Nothing is sent for a sale that's open,
 * lapsed or unknown.
 */
export async function launchToken(
  token: TokenRef,
  deps: LauncherDependencies
): Promise<LaunchOutcome> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;

  // 1. A closed sale, the settings, and a payer that can pay: before anything is sent.
  let due: Awaited<ReturnType<typeof readDueLaunch>>;
  let balance: bigint;
  try {
    due = await readDueLaunch(token, deps, programAddress);
    if (due.status !== "due") return due;
    balance =
      (await deps.accounts.getAccount(deps.sender.benchPayer.address))
        ?.lamports ?? 0n;
  } catch (cause) {
    return launchFailed("chain-error", cause);
  }
  if (
    balance <
    (due.amm === "damm"
      ? LAUNCH_MIN_PAYER_LAMPORTS
      : DLMM_LAUNCH_MIN_PAYER_LAMPORTS)
  )
    return launchFailed("payer-short");

  // 2. The launch. It landed if the launch record exists.
  let sent: SendResult;
  if (due.amm === "damm") {
    try {
      sent = await sendBenchTransaction(
        {
          ...(await launchTransaction(
            token,
            due.dammConfig,
            deps,
            programAddress
          )),
          landed: async () =>
            (await readLaunchRecord(
              deps.accounts,
              token.mint,
              programAddress
            )) !== null,
        },
        deps.sender,
        sendOptions(deps)
      );
    } catch (cause) {
      sent = { status: "error", cause };
    }
  } else {
    const dlmm = await sendDlmmLaunch(token, due, deps, programAddress);
    if ("outcome" in dlmm) return dlmm.outcome;
    sent = dlmm.sent;
  }

  // 3. Whatever the sender says, the chain decides.
  if (sent.status === "confirmed" || sent.status === "landed") {
    const sleep = sleeper(deps);
    let verified: VerifyLaunchResult | undefined;
    let chainError: unknown;
    // The launch landed; a lagging RPC node may not show all of it yet.
    for (let attempt = 0; attempt < READ_BACK_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(READ_BACK_INTERVAL_MS);
      try {
        verified = await verifyLaunch(deps.accounts, token, programAddress);
      } catch (cause) {
        chainError = cause;
        continue;
      }
      if (verified.ok) return { status: "launched" };
    }
    // What the last reading that worked found; chain-error only if none did.
    if (!verified) return launchFailed("chain-error", chainError);
    return verified.ok
      ? { status: "launched" }
      : { status: "failed", kind: "read-back-failed", checks: verified.failed };
  }

  // The sender didn't see it land. Live anyway: another sender's launch, or a late landing.
  try {
    const state = await readTokenState(
      deps.accounts,
      token.owner,
      programAddress
    );
    if (state?.mint === token.mint && state.phase === SalePhase.Live)
      return { status: "already-live" };
  } catch (cause) {
    return launchFailed("chain-error", cause);
  }
  return sent.status === "error"
    ? launchFailed("send-error", sent.cause)
    : launchFailed(sent.kind, sent);
}

/**
 * One simulated launch of `token`, for the dry run: signed by bench_payer and
 * simulated with signature checks, never sent. Not ok for a sale that isn't
 * closed or whose launch the cluster would refuse.
 *
 * On DLMM Pro it simulates the step that is due: the second alone where the
 * first has run, else both together. Where the node refuses the two only
 * for making too many calls together (`isTraceLimitAt`), the launch takes
 * two transactions: it is ok if the pool's creation passes alone, and
 * `transactions` says 2. The second step can't be simulated before the first
 * has landed. Not ok, as any launch that wouldn't go through, where
 * `launchToken` would end as `pool-taken` (nothing is simulated then) or as
 * `too-many-calls`.
 */
export async function simulateLaunch(
  token: TokenRef,
  deps: LauncherDependencies
): Promise<{ ok: boolean; unitsConsumed: bigint | null; transactions?: 2 }> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  try {
    const due = await readDueLaunch(token, deps, programAddress);
    if (due.status !== "due") return { ok: false, unitsConsumed: null };
    if (due.amm === "damm") {
      const { ok, unitsConsumed } = await simulateBenchTransaction(
        await launchTransaction(token, due.dammConfig, deps, programAddress),
        deps.sender
      );
      return { ok, unitsConsumed };
    }
    if (due.step === "second") {
      const { ok, unitsConsumed } = await simulateBenchTransaction(
        await dlmmSecondStepTransaction(
          token,
          due.record,
          deps,
          programAddress
        ),
        deps.sender
      );
      return { ok, unitsConsumed };
    }
    const { both, first } = await dlmmFirstStepTransactions(
      token,
      due.settings,
      deps,
      programAddress
    );
    const together = await simulateBenchTransaction(both, deps.sender);
    if (together.ok || !isTraceLimitAt(together.err, 1))
      return { ok: together.ok, unitsConsumed: together.unitsConsumed };
    const alone = await simulateBenchTransaction(first, deps.sender);
    return alone.ok
      ? { ok: true, unitsConsumed: alone.unitsConsumed, transactions: 2 }
      : { ok: false, unitsConsumed: alone.unitsConsumed };
  } catch {
    return { ok: false, unitsConsumed: null };
  }
}

// ---------------------------------------------------------------- the payouts

/**
 * Why a token's payout stopped:
 * - `no-token`: the wallet has no token state, or it's another mint's;
 * - `not-live`: the token hasn't launched, so there's no launch record;
 * - `settings-not-set`: the global settings aren't there to read. A payout
 *   takes one thing from them, the payer the tickets' rent goes back to;
 *   which AMM the token is on, and whether that AMM's config is set, is
 *   nothing to it;
 * - `tickets-missing`: the record counts unpaid tickets, but the node lists
 *   none (its index is behind, or it doesn't serve the list);
 * - `payer-short`: bench_payer can't pay the next batch's token accounts;
 * - `refused`: PAYOUT_REFUSAL_LIMIT tickets in a row couldn't be paid, each
 *   alone: that isn't one depositor's doing, so the payout stops rather than
 *   try every ticket;
 * - `timeout`, `rpc-error`: how the sender's attempt at a batch ended;
 * - `send-error`: a batch couldn't be built or signed;
 * - `chain-error`: the chain couldn't be read.
 */
export type PayoutFailureKind =
  | "no-token"
  | "not-live"
  | "settings-not-set"
  | "tickets-missing"
  | "payer-short"
  | "refused"
  | "timeout"
  | "rpc-error"
  | "send-error"
  | "chain-error";

/**
 * How a token's payout ended. `paid` counts the tickets this call's
 * transactions settled (a ticket someone else paid in the meantime included).
 * - `complete`: the launch record shows no unpaid ticket;
 * - `incomplete`: every ticket that can be paid was, but `stuck` of them
 *   can't be (their owner's token account refuses the payout), or the record
 *   still counts `unpaid` for another reason: the next run goes on;
 * - `stopped`: `approveBatch` said no before a batch (the job's --max-sol);
 * - `failed`: see PayoutFailureKind.
 */
export type PayoutOutcome =
  | { status: "complete"; paid: number }
  | { status: "incomplete"; paid: number; stuck: number; unpaid: number }
  | { status: "stopped"; paid: number }
  | {
      status: "failed";
      kind: PayoutFailureKind;
      paid: number;
      /** Tests and local dev tooling only: never logged, stored or sent. */
      cause?: unknown;
    };

export type PayoutOptions = {
  /**
   * Asked before each batch with the most it can cost bench_payer
   * (`payoutBatchCostLamports`); false stops the payout before that batch is
   * sent.
   */
  approveBatch?(maxCostLamports: bigint): Promise<boolean>;
};

type BatchResult =
  | { kind: "paid" }
  /** Refused in simulation, or failed on landing: nothing in it was paid. */
  | { kind: "refused" }
  /** The record shows no unpaid ticket: someone else finished the payout. */
  | { kind: "complete" }
  | { kind: "stopped" }
  | { kind: "failed"; failure: PayoutFailureKind; cause?: unknown };

/**
 * Pays out `token`'s depositors: every ticket that still holds a deposit, in
 * address order, PAYOUT_BATCH_SIZE to a transaction. In front of the payout
 * instruction, each depositor's associated token account is created if it
 * isn't there (the associated token program's idempotent creation), paid by
 * bench_payer; the program then pays each ticket's floored share into it and
 * closes the ticket, whose rent goes back to Bench's payer.
 *
 * - A batch landed when its tickets are gone. A resent batch is harmless: the
 *   program skips a ticket that's closed or empty.
 * - A payout sent after the last ticket fails (the payout vault is closed),
 *   so after any failure the launch record is read: no unpaid ticket means
 *   done.
 * - One depositor can make their own token account refuse a payout, and with
 *   it the whole batch. A refused batch is paid ticket by ticket, so only
 *   that depositor's ticket stays behind (`stuck`).
 * - Done when the launch record's `unpaidTickets` is 0.
 */
export async function payOutToken(
  token: TokenRef,
  deps: LauncherDependencies,
  options: PayoutOptions = {}
): Promise<PayoutOutcome> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const payer = deps.sender.benchPayer.address;
  let paid = 0;
  let stuck = 0;
  const failed = (kind: PayoutFailureKind, cause?: unknown): PayoutOutcome =>
    cause === undefined
      ? { status: "failed", kind, paid }
      : { status: "failed", kind, paid, cause };
  const unpaidTickets = async () =>
    (await readLaunchRecord(deps.accounts, token.mint, programAddress))
      ?.unpaidTickets;

  // 1. A live token whose record still counts unpaid tickets, and its tickets.
  let settings: LaunchSettings;
  let tickets: UnpaidTicket[];
  let tokenAccountRent: bigint;
  let unpaidAtStart: number;
  try {
    const state = await readTokenState(
      deps.accounts,
      token.owner,
      programAddress
    );
    if (!state || state.mint !== token.mint) return failed("no-token");
    const counted =
      state.phase === SalePhase.Live ? await unpaidTickets() : undefined;
    if (counted === undefined) return failed("not-live");
    if (counted === 0) return { status: "complete", paid };
    unpaidAtStart = counted;
    const read = await readLaunchSettings(deps.accounts, programAddress);
    if (!read) return failed("settings-not-set");
    settings = read;
    tickets = await deps.listUnpaidTickets(token.mint);
    tokenAccountRent = await deps.accounts.minimumBalance(getTokenSize());
  } catch (cause) {
    return failed("chain-error", cause);
  }
  if (tickets.length === 0) return failed("tickets-missing");

  /** Sends one transaction for `batch` and says how it ended. */
  async function payBatch(
    batch: readonly UnpaidTicket[]
  ): Promise<BatchResult> {
    const cost = payoutBatchCostLamports(batch.length, tokenAccountRent);
    if (options.approveBatch && !(await options.approveBatch(cost)))
      return { kind: "stopped" };
    let outcome: SendOutcome;
    try {
      const balance = (await deps.accounts.getAccount(payer))?.lamports ?? 0n;
      if (balance < cost) return { kind: "failed", failure: "payer-short" };
    } catch (cause) {
      return { kind: "failed", failure: "chain-error", cause };
    }
    try {
      const pairs = await Promise.all(
        batch.map(async (ticket) => {
          const [destination] = await findAssociatedTokenPda({
            owner: ticket.depositor,
            mint: token.mint,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          });
          return { ticket: ticket.address, destination };
        })
      );
      const instructions: Instruction[] = [
        // Each depositor's token account, if it isn't there yet.
        ...batch.map((ticket, index) =>
          getCreateAssociatedTokenIdempotentInstruction({
            payer: createNoopSigner(payer),
            ata: pairs[index].destination,
            owner: ticket.depositor,
            mint: token.mint,
          })
        ),
        await buildPayoutInstruction(
          {
            // The settings' own bench_payer gets the tickets' rent, as the program requires.
            benchPayer: settings.benchPayer,
            owner: token.owner,
            mint: token.mint,
            pairs,
          },
          programAddress
        ),
      ];
      outcome = await sendBenchTransaction(
        {
          instructions,
          signers: [],
          computeUnitLimit:
            PAYOUT_COMPUTE_UNITS_BASE +
            PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR * batch.length,
          loadedAccountsDataSizeLimit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          priorityFee: PAYOUT_PRIORITY_FEE,
          // Landed when these tickets are gone: paid and closed.
          landed: async () => {
            for (const ticket of batch) {
              const current = await readTicket(
                deps.accounts,
                ticket.address,
                programAddress
              );
              if (current && current.amount > 0n) return false;
            }
            return true;
          },
        },
        deps.sender,
        sendOptions(deps)
      );
    } catch (cause) {
      return { kind: "failed", failure: "send-error", cause };
    }
    if (outcome.status !== "failed") return { kind: "paid" };
    // A payout after the last ticket fails, because the payout vault is closed: that's done.
    try {
      if ((await unpaidTickets()) === 0) return { kind: "complete" };
    } catch (cause) {
      return { kind: "failed", failure: "chain-error", cause };
    }
    return outcome.kind === "timeout" || outcome.kind === "rpc-error"
      ? { kind: "failed", failure: outcome.kind, cause: outcome }
      : { kind: "refused" };
  }

  // 2. The batches, in order.
  let refusedInARow = 0;
  /** Counts one transaction's result; the outcome, if it ends the payout. */
  const settle = (
    count: number,
    result: BatchResult
  ): PayoutOutcome | undefined => {
    switch (result.kind) {
      case "paid":
        paid += count;
        refusedInARow = 0;
        return undefined;
      case "refused":
        stuck += count;
        refusedInARow += count;
        return refusedInARow >= PAYOUT_REFUSAL_LIMIT
          ? failed("refused")
          : undefined;
      case "complete":
        return { status: "complete", paid };
      case "stopped":
        return { status: "stopped", paid };
      case "failed":
        return failed(result.failure, result.cause);
    }
  };
  for (let i = 0; i < tickets.length; i += PAYOUT_BATCH_SIZE) {
    const batch = tickets.slice(i, i + PAYOUT_BATCH_SIZE);
    const whole = await payBatch(batch);
    if (whole.kind !== "refused" || batch.length === 1) {
      const end = settle(batch.length, whole);
      if (end) return end;
      continue;
    }
    // One ticket's token account can refuse the whole batch: each alone.
    for (const ticket of batch) {
      const end = settle(1, await payBatch([ticket]));
      if (end) return end;
    }
  }

  // 3. The launch record decides. If everything it counted was paid here, a
  //    lagging node may still show the old count for a moment.
  const sleep = sleeper(deps);
  let unpaid: number | undefined;
  try {
    const attempts =
      stuck === 0 && paid >= unpaidAtStart ? READ_BACK_ATTEMPTS : 1;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) await sleep(READ_BACK_INTERVAL_MS);
      unpaid = await unpaidTickets();
      if (unpaid === 0) return { status: "complete", paid };
    }
  } catch (cause) {
    return failed("chain-error", cause);
  }
  return { status: "incomplete", paid, stuck, unpaid: unpaid ?? 0 };
}

/** Whether the token is live after this launch: launched now or before, or launched with a read-back that failed. */
export const isLive = (launch: LaunchOutcome) =>
  launch.status !== "failed" || launch.kind === "read-back-failed";

/**
 * The close's follow-up for one token, started at once: the launch, then,
 * once the token is live, the payouts. A launch whose read-back failed is
 * live all the same, and the tokens are the depositors': they're paid out
 * either way.
 *
 * `launch` settles when the launch has ended, so whoever tells the owner
 * doesn't wait for the payouts; `settled` when the payouts have ended too.
 * Either rejects only for an error neither `launchToken` nor `payOutToken`
 * foresaw: the caller handles both.
 */
export function followClose(
  token: TokenRef,
  deps: LauncherDependencies
): {
  launch: Promise<LaunchOutcome>;
  settled: Promise<{ launch: LaunchOutcome; payout?: PayoutOutcome }>;
} {
  const launch = launchToken(token, deps);
  const settled = launch.then(async (outcome) =>
    isLive(outcome)
      ? { launch: outcome, payout: await payOutToken(token, deps) }
      : { launch: outcome }
  );
  return { launch, settled };
}

/** The close's follow-up for one token (`followClose`), awaited to its end. */
export async function launchAndPayOut(
  token: TokenRef,
  deps: LauncherDependencies
): Promise<{ launch: LaunchOutcome; payout?: PayoutOutcome }> {
  return await followClose(token, deps).settled;
}

// ---------------------------------------------------------------- the catch-up job

export type SettleDependencies = LauncherDependencies & {
  /** Every token whose sale is stored as closed (launch-chain.ts: listSalesInPhase). */
  listClosedSales(): Promise<SaleSummary[]>;
  /** The live tokens with tickets left to pay (launch-chain.ts: listUnpaidLaunches). */
  listUnpaidLaunches(): Promise<UnpaidLaunch[]>;
  /** Every empty ticket (launch-chain.ts: listEmptyTickets). */
  listEmptyTickets(): Promise<EmptyTicket[]>;
  /** The live tokens whose last pull left its restart to `reseed` (launch-chain.ts: listPendingRestarts). */
  listPendingRestarts(): Promise<PendingRestart[]>;
  /** Every token whose sale is stored as live (launch-chain.ts: listSalesInPhase). */
  listLiveTokens(): Promise<TokenRef[]>;
  /** One line of output. */
  print(line: string): void;
};

export type SettleOptions =
  { mode: "dry-run" } | { mode: "run"; maxLamports: bigint };

type Counts<Kind extends string> = Partial<Record<Kind, number>>;

/** What the job found and did: counts and amounts only. */
export type SettleReport = {
  mode: "dry-run" | "run";
  /**
   * Dry run: everything could be listed, every launch simulated ok and
   * bench_payer covers the cost. Run: nothing failed, and no ticket that can
   * be paid was left unpaid.
   */
  ok: boolean;
  /** Why the job stopped before the end. Names no token. */
  stopped?: string;
  /** Sales stored as closed, and how many of those closes have lapsed. */
  closedSales: number;
  lapsedCloses: number;
  launched: number;
  alreadyLive: number;
  launchFailures: Counts<LaunchFailureKind | "unexpected-error">;
  /** The read-back's checks that failed, over every launch. */
  failedChecks: Counts<LaunchCheck>;
  /** Dry run: one simulated launch per closed sale. */
  simulations?: { ok: number; failed: number };
  /** Live tokens with tickets left to pay, and those tickets. */
  unpaidTokens: number;
  unpaidTickets: number;
  payoutsComplete: number;
  payoutsIncomplete: number;
  payoutFailures: Counts<PayoutFailureKind | "unexpected-error">;
  ticketsPaid: number;
  ticketsStuck: number;
  /** Empty tickets, and those whose last approval has expired. */
  emptyTickets: number;
  dueTickets: number;
  ticketsClosed: number;
  ticketCloseFailures: number;
  /** Live tokens whose last pull left its restart to `reseed`. */
  pendingRestarts: number;
  reseeded: number;
  /** Restarts the program refused for now: the price isn't back at the pool's minimum. */
  restartsWaiting: number;
  reseedFailures: Counts<ReseedFailureKind | "unexpected-error">;
  /**
   * Live tokens whose position holds enough fees for Bench to collect
   * (pull-upkeep.ts: COLLECT_MIN_LAMPORTS), and Bench's half of those fees.
   */
  collectableTokens: number;
  collectableLamports: bigint;
  /** Live tokens whose fees couldn't be read: nothing is collected from them in this run. */
  feeReadFailures: number;
  /**
   * Live tokens whose DLMM Pro pool doesn't read as Bench's, though the
   * chain answered (fee-chain.ts: UnrecognizedPoolError): nothing is
   * collected from them, and they never count toward the reads that fail
   * in a row. A pool Meteora paused isn't one: its fees are collected.
   */
  unrecognizedPools: number;
  /** Run: the collections that went through, and what they brought into the program's account. */
  collections: number;
  collectionLamports: bigint;
  collectionFailures: Counts<CollectFailureKind | "unexpected-error">;
  /** Bench's share of the fees waiting in the program's account, read after the collections and before the sweep. */
  feesCollectedLamports?: bigint;
  /** Run: what went to the treasury. */
  feesSweptLamports: bigint;
  /** Why the fees weren't forwarded, if they were due and weren't. */
  sweepFailure?: SweepFailureKind | "unexpected-error";
  balanceLamports?: bigint;
  /** Dry run: the most a run could take from bench_payer. */
  estimatedLamports?: bigint;
  /** Run: what bench_payer's balance went down by (negative: more rent came back than was spent). */
  spentLamports?: bigint;
};

type ReseedFailureKind = Extract<ReseedOutcome, { status: "failed" }>["kind"];
type CollectFailureKind = Extract<CollectOutcome, { status: "failed" }>["kind"];
type SweepFailureKind =
  Extract<SweepOutcome, { status: "failed" }>["kind"] | "no-treasury";

const LAMPORTS_PER_SOL = 1_000_000_000n;

/** Lamports as SOL, exactly ("0.0196"). */
export function formatSol(lamports: bigint): string {
  const sign = lamports < 0n ? "-" : "";
  const value = lamports < 0n ? -lamports : lamports;
  const fraction = (value % LAMPORTS_PER_SOL)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${sign}${value / LAMPORTS_PER_SOL}${fraction ? `.${fraction}` : ""}`;
}

/**
 * Failures the next token would meet too: the job stops rather than repeat
 * them. Anything else is one token's own (a launch or payouts the cluster
 * refuses, a read-back that fails, a pool someone else took): counted, and
 * the job goes on, so one token that can't be settled never holds up the
 * others. A pool's creation that makes too many calls is counted per token
 * as well: whether the next token's would fit depends on what was sent to
 * its addresses, and finding out sends nothing.
 */
const STOP_REASONS: Partial<
  Record<
    | LaunchFailureKind
    | PayoutFailureKind
    | ReseedFailureKind
    | CollectFailureKind
    | SweepFailureKind,
    string
  >
> = {
  "payer-short": "bench_payer's balance is too low",
  timeout: "a transaction didn't land in time",
  "rpc-error": "the RPC didn't answer",
  "chain-error": "the chain couldn't be read",
};

/**
 * An empty ticket counts as due this long after its last approval expired:
 * the program goes by the cluster's clock, which can trail this machine's.
 */
export const TICKET_DUE_MARGIN_SECONDS = 60n;
/** One ticket's close failing is its own matter; this many in a row are the cluster's, and the job stops. */
export const TICKET_CLOSE_FAILURE_LIMIT = 3;
/**
 * One token's fees that can't be read are its own matter; this many in a row
 * are the cluster's, and that run collects nothing. It still forwards what
 * has collected.
 */
export const FEE_READ_FAILURE_LIMIT = 3;

function count<Kind extends string>(counts: Counts<Kind>, kind: Kind) {
  counts[kind] = (counts[kind] ?? 0) + 1;
}

const total = (counts: Counts<string>) =>
  Object.values(counts).reduce((sum: number, n) => sum + (n ?? 0), 0);

/** "kind 2, other 1": kinds and how often, nothing else. */
const listed = (counts: Counts<string>) =>
  Object.entries(counts)
    .map(([kind, n]) => `${kind} ${n}`)
    .join(", ");

/** The job's preflight: Bench's program is deployed, and its global settings name our bench_payer. */
export async function checkSettlePreflight(
  deps: LauncherDependencies
): Promise<{ ok: true } | { ok: false; problem: string }> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const problem = (text: string) => ({ ok: false as const, problem: text });
  if (!(await deps.accounts.getAccount(programAddress))?.executable)
    return problem("Bench's program isn't deployed");
  const settings = await readLaunchSettings(deps.accounts, programAddress);
  if (!settings) return problem("Bench's global settings don't exist");
  if (settings.benchPayer !== deps.sender.benchPayer.address)
    return problem("the global settings name another bench_payer");
  return { ok: true };
}

/**
 * The catch-up job (scripts/settle-sales.ts): whatever a close's own
 * follow-up left unfinished, in this order.
 *
 *   a. Launches every sale that is closed and whose close hasn't lapsed, the
 *      oldest close first, on the AMM the settings send new launches to. On
 *      DLMM Pro that includes the second step of a launch whose first step
 *      landed alone, by anyone. A sale that can't launch there at all
 *      (`pool-taken`, `too-many-calls`: LaunchFailureKind) is counted under
 *      that name in every run while its close stands: the job has no
 *      memory, and the name is what tells a person to look. Nothing is sent
 *      for it: a taken pool is read from the chain, and too many calls are
 *      the node's answer to a simulation.
 *   b. Pays out every live token whose launch record still counts unpaid
 *      tickets (those launched in a. included).
 *   c. Closes the empty tickets whose last approval expired at least a minute
 *      ago; their rent goes back to bench_payer.
 *   d. Restarts the position of every live token whose last pull left that
 *      to `reseed`, where the program allows it: where the price isn't back
 *      at the pool's minimum yet, it refuses, and the next run tries again.
 *   e. Collects Bench's half of the trading fees of every live token where
 *      that half has reached 0.01 SOL (`collect_fees`). The owner's half
 *      then waits in the token's SOL vault for their next claim or pull. A
 *      token whose fees can't be read is counted and passed over; f. doesn't
 *      depend on any of them.
 *   f. Forwards Bench's share of the fees to the treasury, once at least
 *      0.05 SOL has collected: what e. just brought in included.
 *
 * The owners' closes themselves are no step of it: a close runs on a recent
 * blockhash, so one that didn't land can't land later, and there is nothing
 * to send again (until 2026-11-15 a close ran on a durable nonce, and this
 * job resent the ones that hadn't landed).
 *
 * - **Dry run:** sends nothing. It lists what a run would do, simulates each
 *   launch (and says how many take two transactions on DLMM Pro), and
 *   compares the most a run could cost with bench_payer's balance.
 * - **Run:** stops before bench_payer would have spent more than
 *   `maxLamports`, by how far its balance has gone down since the start.
 * - One token's failure doesn't hold up the others. A failure the next token
 *   would meet too (bench_payer short, a transaction that doesn't land, an
 *   RPC that doesn't answer) stops the job; the next run goes on from there.
 *
 * Output is counts and amounts: never a wallet, a mint, a member or a
 * signature, and never an error's text.
 */
export async function settleSales(
  deps: SettleDependencies,
  options: SettleOptions
): Promise<SettleReport> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const payer = deps.sender.benchPayer.address;
  const dryRun = options.mode === "dry-run";
  const maxLamports = options.mode === "run" ? options.maxLamports : 0n;
  const report: SettleReport = {
    mode: options.mode,
    ok: false,
    closedSales: 0,
    lapsedCloses: 0,
    launched: 0,
    alreadyLive: 0,
    launchFailures: {},
    failedChecks: {},
    unpaidTokens: 0,
    unpaidTickets: 0,
    payoutsComplete: 0,
    payoutsIncomplete: 0,
    payoutFailures: {},
    ticketsPaid: 0,
    ticketsStuck: 0,
    emptyTickets: 0,
    dueTickets: 0,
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
    feesSweptLamports: 0n,
  };
  const say = (line: string) => deps.print(`[settle-sales] ${line}`);
  /** Whatever keeps the job from being ok without stopping it. */
  let problems = 0;
  /** Why the job goes no further: the first reason given. Said last, after what was done. */
  let reasonToStop: string | undefined;
  const halt = (reason: string) => {
    reasonToStop ??= reason;
  };
  const halted = () => reasonToStop;
  const stop = (reason: string) => {
    report.stopped = reason;
    say(`stopped: ${reason}`);
    return report;
  };
  /** A step that names no token; its error's text is never printed (it could name the RPC). */
  async function step<T>(
    what: string,
    run: () => Promise<T>
  ): Promise<T | undefined> {
    try {
      return await run();
    } catch {
      halt(`${what} failed`);
      return undefined;
    }
  }
  const balance = async () =>
    (await deps.accounts.getAccount(payer))?.lamports ?? 0n;

  say(
    dryRun
      ? "dry run: nothing is sent"
      : `run: spending at most ${formatSol(maxLamports)} SOL`
  );

  const preflight = await step("the preflight", () =>
    checkSettlePreflight(deps)
  );
  if (!preflight) return stop(halted() ?? "the preflight failed");
  if (!preflight.ok) return stop(`preflight: ${preflight.problem}`);
  say("preflight: ok");
  const read = await step("reading bench_payer's balance", balance);
  if (read === undefined)
    return stop(halted() ?? "reading bench_payer's balance failed");
  const startBalance: bigint = read;
  report.balanceLamports = startBalance;

  /**
   * Whether `cost` more still fits under --max-sol, by how far bench_payer's
   * balance has gone down since the start. If not, or if the balance can't be
   * read, the job halts.
   */
  async function affords(cost: bigint): Promise<boolean> {
    const current = await step("reading bench_payer's balance", balance);
    if (current === undefined) return false;
    if (startBalance - current + cost <= maxLamports) return true;
    halt("--max-sol reached");
    return false;
  }

  /** The sales to launch, the oldest close first. */
  let due: SaleSummary[] = [];
  /**
   * The most one launch can take from bench_payer, and what bench_payer must
   * hold before one is sent: on the AMM the settings send new launches to.
   * Every launch due goes there: each AMM's launch refuses while the switch
   * names the other (WrongLaunchAmm).
   */
  let launchReserve = LAUNCH_RESERVE_LAMPORTS;
  let launchMinPayer = LAUNCH_MIN_PAYER_LAMPORTS;
  /** Tokens found live in this run: paid out below even if the node doesn't list their record yet. */
  const nowLive: SaleSummary[] = [];
  /** The unpaid tickets of each token to pay out. */
  let unpaidPerToken: number[] = [];
  let dueTickets: EmptyTicket[] = [];
  let pendingRestarts: PendingRestart[] = [];
  /** The live tokens to collect Bench's half of the fees from. */
  let collectable: Address[] = [];
  /** Whether the fees are due to be forwarded. */
  let sweepDue = false;
  const upkeep = () => ({
    accounts: deps.accounts,
    sender: deps.sender,
    programAddress: deps.programAddress,
    send: deps.send,
  });
  /** What one restart can cost: its fee, at the most its priority fee rises to. */
  const RESEED_COST = LAMPORTS_PER_SIGNATURE + RESEED_PRIORITY_FEE.maxLamports;
  /** What one collection can cost: the same, with its own priority fee. */
  const COLLECT_COST =
    LAMPORTS_PER_SIGNATURE + COLLECT_PRIORITY_FEE.maxLamports;

  // a. Every sale that is closed, and whose close hasn't lapsed.
  async function launches() {
    const closed = await step("listing the closed sales", () =>
      deps.listClosedSales()
    );
    if (!closed) return;
    const now = nowSeconds(deps);
    const stored = closed.filter((sale) => sale.phase === SalePhase.Closed);
    due = stored.filter(
      (sale) => effectivePhase(sale, now) === SalePhase.Closed
    );
    report.closedSales = stored.length;
    report.lapsedCloses = stored.length - due.length;
    say(
      `closed sales: ${stored.length} (to launch ${due.length}, lapsed ${report.lapsedCloses})`
    );
    if (due.length > 0) {
      const configuration = await step("reading the launch settings", () =>
        readLaunchConfiguration(deps.accounts, programAddress)
      );
      if (configuration === undefined) return;
      if (configuration?.launchAmm === AMM_DLMM_PRO) {
        launchReserve = DLMM_LAUNCH_RESERVE_LAMPORTS;
        launchMinPayer = DLMM_LAUNCH_MIN_PAYER_LAMPORTS;
      }
    }

    if (dryRun) {
      const simulations = { ok: 0, failed: 0 };
      /** Launches on DLMM Pro whose two steps don't fit one transaction. */
      let inTwo = 0;
      for (const sale of due) {
        const simulation = await simulateLaunch(sale, deps);
        if (simulation.ok) simulations.ok++;
        else simulations.failed++;
        if (simulation.ok && simulation.transactions === 2) inTwo++;
      }
      report.simulations = simulations;
      problems += simulations.failed;
      if (due.length > 0)
        say(
          `launch simulations: ok ${simulations.ok}, failed ${simulations.failed}`
        );
      if (inTwo > 0)
        say(
          `launches that take two transactions (the pool first, then the launch): ${inTwo}`
        );
      return;
    }

    for (const sale of due) {
      if (!(await affords(launchReserve))) break;
      let outcome: LaunchOutcome;
      try {
        outcome = await launchToken(sale, deps);
      } catch {
        problems++;
        count(report.launchFailures, "unexpected-error");
        halt("a launch failed unexpectedly");
        break;
      }
      if (outcome.status === "launched") {
        report.launched++;
        nowLive.push(sale);
        continue;
      }
      if (outcome.status === "already-live") {
        report.alreadyLive++;
        nowLive.push(sale);
        continue;
      }
      problems++;
      count(report.launchFailures, outcome.kind);
      if (outcome.kind === "read-back-failed") {
        for (const check of outcome.checks ?? [])
          count(report.failedChecks, check);
        // Live all the same: its depositors are paid out below.
        nowLive.push(sale);
      }
      const reason = STOP_REASONS[outcome.kind];
      if (reason) {
        halt(reason);
        break;
      }
    }
    say(
      `launches: launched ${report.launched}, already live ${report.alreadyLive}, failed ${total(report.launchFailures)}`
    );
    if (total(report.launchFailures) > 0)
      say(`launch failed: ${listed(report.launchFailures)}`);
    if (total(report.failedChecks) > 0)
      say(`read-back failed: ${listed(report.failedChecks)}`);
  }

  // b. Every live token whose launch record still counts unpaid tickets.
  async function payouts() {
    const unpaid = await step(
      "listing the live tokens with unpaid tickets",
      () => deps.listUnpaidLaunches()
    );
    if (!unpaid) return;
    const owners = new Map(nowLive.map((sale) => [sale.mint, sale.owner]));
    const known = new Set(unpaid.map((launch) => launch.mint));
    const toPay: UnpaidLaunch[] = [...unpaid];
    // A token that went live in this run may not be listed yet: its record says.
    for (const sale of nowLive) {
      if (known.has(sale.mint)) continue;
      const record = await step("reading a launch record", () =>
        readLaunchRecord(deps.accounts, sale.mint, programAddress)
      );
      if (record === undefined) return;
      if (record && record.unpaidTickets > 0)
        toPay.push({ mint: sale.mint, unpaidTickets: record.unpaidTickets });
    }
    unpaidPerToken = toPay.map((launch) => launch.unpaidTickets);
    report.unpaidTokens = toPay.length;
    report.unpaidTickets = unpaidPerToken.reduce((sum, n) => sum + n, 0);
    say(
      `tokens with unpaid tickets: ${toPay.length} (${report.unpaidTickets} tickets)`
    );
    if (dryRun) return;

    for (const launch of toPay) {
      let owner = owners.get(launch.mint);
      if (!owner) {
        // The token's vault names its token state, and that names the owner.
        const token = await step("reading a live token", () =>
          findBenchToken(deps.accounts, launch.mint, programAddress)
        );
        if (token === undefined) break;
        if (token === null) {
          problems++;
          count(report.payoutFailures, "no-token");
          continue;
        }
        owner = token.owner;
      }
      let outcome: PayoutOutcome;
      try {
        outcome = await payOutToken({ owner, mint: launch.mint }, deps, {
          approveBatch: affords,
        });
      } catch {
        problems++;
        count(report.payoutFailures, "unexpected-error");
        halt("a payout failed unexpectedly");
        break;
      }
      report.ticketsPaid += outcome.paid;
      if (outcome.status === "complete") report.payoutsComplete++;
      else if (outcome.status === "incomplete") {
        problems++;
        report.payoutsIncomplete++;
        report.ticketsStuck += outcome.stuck;
      } else if (outcome.status === "failed") {
        problems++;
        count(report.payoutFailures, outcome.kind);
        const reason = STOP_REASONS[outcome.kind];
        if (reason) halt(reason);
      }
      // "stopped": `affords` said no, and said why.
      if (halted()) break;
    }
    say(
      `payouts: complete ${report.payoutsComplete}, incomplete ${report.payoutsIncomplete}, failed ${total(report.payoutFailures)}; tickets paid ${report.ticketsPaid}, stuck ${report.ticketsStuck}`
    );
    if (total(report.payoutFailures) > 0)
      say(`payout failed: ${listed(report.payoutFailures)}`);
  }

  // c. The empty tickets whose last approval has expired.
  async function tickets() {
    const empty = await step("listing the empty tickets", () =>
      deps.listEmptyTickets()
    );
    if (!empty) return;
    const now = nowSeconds(deps);
    // The program closes one only once its clock is past the last approval.
    dueTickets = empty.filter(
      (ticket) => now > ticket.lastApprovalExpiresAt + TICKET_DUE_MARGIN_SECONDS
    );
    report.emptyTickets = empty.length;
    report.dueTickets = dueTickets.length;
    say(`empty tickets: ${empty.length} (due ${dueTickets.length})`);
    if (dryRun) return;

    let failedInARow = 0;
    for (const ticket of dueTickets) {
      if (!(await affords(LAMPORTS_PER_SIGNATURE))) break;
      try {
        const result = await closeExpiredTicket(
          { mint: ticket.mint, depositor: ticket.depositor },
          {
            accounts: deps.accounts,
            sender: deps.sender,
            now: deps.now,
            programAddress: deps.programAddress,
            send: deps.send,
          }
        );
        // Not due or gone: it changed since it was listed, and there's nothing to do.
        if (result === "closed") report.ticketsClosed++;
        failedInARow = 0;
      } catch {
        problems++;
        report.ticketCloseFailures++;
        if (++failedInARow >= TICKET_CLOSE_FAILURE_LIMIT) {
          halt("closing empty tickets keeps failing");
          break;
        }
      }
    }
    say(
      `ticket closes: closed ${report.ticketsClosed}, failed ${report.ticketCloseFailures}`
    );
  }

  // d. The live tokens whose last pull left its restart to `reseed`.
  async function restarts() {
    const pending = await step("listing the pending restarts", () =>
      deps.listPendingRestarts()
    );
    if (!pending) return;
    pendingRestarts = pending;
    report.pendingRestarts = pending.length;
    say(`pending restarts: ${pending.length}`);
    if (dryRun || pending.length === 0) return;

    for (const restart of pending) {
      if (!(await affords(RESEED_COST))) break;
      let outcome: ReseedOutcome;
      try {
        outcome = await reseedToken(restart.mint, upkeep());
      } catch {
        problems++;
        count(report.reseedFailures, "unexpected-error");
        halt("a restart failed unexpectedly");
        break;
      }
      if (outcome.status === "reseeded") report.reseeded++;
      // The program's own answer while holders haven't sold the price down.
      else if (outcome.status === "not-yet") report.restartsWaiting++;
      else if (outcome.status === "failed") {
        problems++;
        count(report.reseedFailures, outcome.kind);
        const reason = STOP_REASONS[outcome.kind];
        if (reason) {
          halt(reason);
          break;
        }
      }
      // "not-pending": restarted since it was listed; nothing to do.
    }
    say(
      `restarts: done ${report.reseeded}, waiting for the price ${report.restartsWaiting}, failed ${total(report.reseedFailures)}`
    );
    if (total(report.reseedFailures) > 0)
      say(`restart failed: ${listed(report.reseedFailures)}`);
  }

  // e. Bench's half of the fees of every live token, where it is worth a collection.
  async function collections() {
    // Forwarding what has collected (f.) needs none of these reads. So what
    // can't be listed or read here is this step's own problem, counted, and
    // the job goes on. No error's text is printed: it could name the RPC.
    let live: TokenRef[];
    try {
      live = await deps.listLiveTokens();
    } catch {
      problems++;
      say("live tokens: listing them failed, so nothing is collected");
      return;
    }
    const mints: Address[] = [];
    let sum = 0n;
    let unreadInARow = 0;
    for (const token of live) {
      let lamports: bigint;
      try {
        lamports = await readCollectableFees(token, upkeep());
      } catch (error) {
        problems++;
        // A pool that doesn't read as Bench's, though the chain answered:
        // that token's own matter, and no sign of the cluster's. The row of
        // reads that failed starts again.
        if (error instanceof UnrecognizedPoolError) {
          report.unrecognizedPools++;
          unreadInARow = 0;
          continue;
        }
        // One token's fees that can't be read are its own matter, and the
        // others are still collected. Several in a row are the cluster's.
        report.feeReadFailures++;
        if (++unreadInARow >= FEE_READ_FAILURE_LIMIT) break;
        continue;
      }
      unreadInARow = 0;
      if (lamports < COLLECT_MIN_LAMPORTS) continue;
      mints.push(token.mint);
      sum += lamports;
    }
    if (report.unrecognizedPools > 0)
      say(
        `tokens whose pool doesn't read as Bench's: ${report.unrecognizedPools}; nothing is collected from them`
      );
    if (unreadInARow >= FEE_READ_FAILURE_LIMIT) {
      say(
        `tokens whose fees couldn't be read: ${report.feeReadFailures}; reading them keeps failing, so nothing is collected`
      );
      return;
    }
    collectable = mints;
    report.collectableTokens = mints.length;
    report.collectableLamports = sum;
    say(
      `tokens with ${formatSol(COLLECT_MIN_LAMPORTS)} SOL or more of fees for Bench: ${mints.length} (${formatSol(sum)} SOL)`
    );
    if (report.feeReadFailures > 0)
      say(`tokens whose fees couldn't be read: ${report.feeReadFailures}`);
    if (dryRun || mints.length === 0) return;

    for (const mint of mints) {
      if (!(await affords(COLLECT_COST))) break;
      let outcome: CollectOutcome;
      try {
        outcome = await collectFees(mint, upkeep());
      } catch {
        problems++;
        count(report.collectionFailures, "unexpected-error");
        halt("a collection failed unexpectedly");
        break;
      }
      if (outcome.status === "collected") {
        report.collections++;
        report.collectionLamports += outcome.lamports;
      } else if (outcome.status === "failed") {
        problems++;
        count(report.collectionFailures, outcome.kind);
        const reason = STOP_REASONS[outcome.kind];
        if (reason) {
          halt(reason);
          break;
        }
      }
      // "below-threshold" or "nothing": someone else collected since it was listed; nothing to do.
    }
    say(
      `collections: done ${report.collections} (${formatSol(report.collectionLamports)} SOL), failed ${total(report.collectionFailures)}`
    );
    if (total(report.collectionFailures) > 0)
      say(`collection failed: ${listed(report.collectionFailures)}`);
  }

  // f. Bench's share of the fees, to the treasury.
  async function fees() {
    const collected = await step("reading the collected fees", () =>
      readCollectedFees(upkeep())
    );
    if (!collected) return;
    report.feesCollectedLamports = collected.lamports;
    // A dry run has collected nothing: what a run would collect first counts
    // towards the sweep, which that run would then send.
    const toForward =
      collected.lamports + (dryRun ? report.collectableLamports : 0n);
    sweepDue = collected.treasury !== null && toForward >= SWEEP_MIN_LAMPORTS;
    say(
      `fees collected: ${formatSol(collected.lamports)} SOL (${
        collected.treasury === null
          ? "no treasury is set"
          : !sweepDue
            ? `forwarded from ${formatSol(SWEEP_MIN_LAMPORTS)} SOL`
            : collected.lamports >= SWEEP_MIN_LAMPORTS
              ? "due to be forwarded"
              : "due to be forwarded with what a run collects"
      })`
    );
    if (collected.treasury === null && toForward >= SWEEP_MIN_LAMPORTS) {
      // Nothing is lost: the fees wait in the program's account.
      problems++;
      report.sweepFailure = "no-treasury";
    }
    if (dryRun || !sweepDue) return;
    if (!(await affords(LAMPORTS_PER_SIGNATURE))) return;
    let outcome: SweepOutcome;
    try {
      outcome = await sweepTreasury(upkeep());
    } catch {
      problems++;
      report.sweepFailure = "unexpected-error";
      halt("forwarding the fees failed unexpectedly");
      return;
    }
    if (outcome.status === "swept") {
      report.feesSweptLamports = outcome.lamports;
      say(`fees forwarded: ${formatSol(outcome.lamports)} SOL`);
      return;
    }
    // "below-threshold" or "no-treasury": changed since it was read; nothing to do.
    if (outcome.status !== "failed") return;
    problems++;
    report.sweepFailure = outcome.kind;
    say(`forwarding the fees failed: ${outcome.kind}`);
    const reason = STOP_REASONS[outcome.kind];
    if (reason) halt(reason);
  }

  /** The dry run's last line: the most a run could cost, against the balance. */
  async function estimate() {
    const rent = await step("reading the rent", () =>
      deps.accounts.minimumBalance(getTokenSize())
    );
    if (rent === undefined) return;
    // The sales a run would launch have depositors to pay as well.
    const ticketsPerToken = [
      ...due.map((sale) => sale.depositors),
      ...unpaidPerToken,
    ];
    let cost =
      BigInt(due.length) * launchReserve +
      BigInt(dueTickets.length) * LAMPORTS_PER_SIGNATURE +
      BigInt(pendingRestarts.length) * RESEED_COST +
      BigInt(collectable.length) * COLLECT_COST +
      (sweepDue ? LAMPORTS_PER_SIGNATURE : 0n);
    for (const depositors of ticketsPerToken) {
      for (let left = depositors; left > 0; left -= PAYOUT_BATCH_SIZE)
        cost += payoutBatchCostLamports(
          Math.min(left, PAYOUT_BATCH_SIZE),
          rent
        );
    }
    report.estimatedLamports = cost;
    say(
      `cost: at most about ${formatSol(cost)} SOL; bench_payer holds ${formatSol(startBalance)} SOL`
    );
    const covered =
      startBalance >= cost &&
      (due.length === 0 || startBalance >= launchMinPayer);
    if (!covered) {
      problems++;
      say("bench_payer's balance doesn't cover it");
    }
  }

  await launches();
  if (!halted()) await payouts();
  if (!halted()) await tickets();
  if (!halted()) await restarts();
  if (!halted()) await collections();
  if (!halted()) await fees();
  if (dryRun) {
    if (!halted()) await estimate();
  } else {
    try {
      const spent = startBalance - (await balance());
      report.spentLamports = spent;
      say(
        spent >= 0n
          ? `spent ${formatSol(spent)} SOL`
          : `spent nothing: ${formatSol(-spent)} SOL more rent came back than went out`
      );
    } catch {
      // The counts above still hold.
    }
  }
  const reason = halted();
  if (reason) return stop(reason);
  report.ok = problems === 0;
  return report;
}

// ---------------------------------------------------------------- the command line

export const SETTLE_SALES_USAGE = `Settles what the closes left unfinished: launches every closed sale, pays out
the depositors of every live token, and closes the empty tickets whose approval
has expired. Then what pulls leave:
it restarts the positions the program lets it restart (reseed). Then the fees:
it collects Bench's half from every live token where that half has reached
0.01 SOL (collect_fees), and forwards Bench's share to the treasury once
0.05 SOL has collected.

  npm run settle-sales -- --dry-run
  npm run settle-sales -- --run --max-sol <SOL>

  --dry-run        lists what a run would do and simulates each launch; sends nothing
  --run            does it, in that order
  --max-sol <SOL>  the most bench_payer may spend (required with --run)

Output is counts only: no wallet, mint, member or signature.`;

export class SettleUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettleUsageError";
  }
}

/** The command line's options; throws SettleUsageError for anything else. */
export function parseSettleSalesArguments(
  args: readonly string[]
): { help: true } | { help: false; options: SettleOptions } {
  let mode: "dry-run" | "run" | undefined;
  let maxSol: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2) as [string, string?];
    switch (flag) {
      case "--help":
      case "-h":
        return { help: true };
      case "--dry-run":
      case "--run": {
        const chosen = flag === "--dry-run" ? "dry-run" : "run";
        if (mode && mode !== chosen)
          throw new SettleUsageError("Choose --dry-run or --run, not both");
        mode = chosen;
        break;
      }
      case "--max-sol": {
        const given = inline ?? args[++i];
        if (given === undefined || given.startsWith("--"))
          throw new SettleUsageError("--max-sol needs a value");
        maxSol = given;
        break;
      }
      default:
        throw new SettleUsageError(`Unknown argument: ${args[i]}`);
    }
  }
  if (!mode) throw new SettleUsageError("Choose --dry-run or --run");
  if (mode === "dry-run") {
    if (maxSol !== undefined)
      throw new SettleUsageError("--max-sol goes with --run");
    return { help: false, options: { mode } };
  }
  if (maxSol === undefined) throw new SettleUsageError("--run needs --max-sol");
  let maxLamports: bigint;
  try {
    maxLamports = solToLamports(maxSol);
  } catch {
    throw new SettleUsageError(`Not an amount of SOL: ${maxSol}`);
  }
  if (maxLamports <= 0n)
    throw new SettleUsageError("--max-sol must be more than 0");
  return { help: false, options: { mode, maxLamports } };
}
