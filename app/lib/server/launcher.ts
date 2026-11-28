import "server-only";
import { type Address, type Instruction, isAddress } from "@solana/kit";
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  FillPhase,
  getFillBookSize,
  SalePhase,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
  type FillBook,
} from "../../generated/bench";
import { RetiredTokenError, venueOf } from "../amm/venue";
import { isPlainWallet } from "../chain/plain-wallet";
import { refundWaits, tokensWaitingIn } from "../chain/ticket-seal";
import { decodeTokenAccount } from "../chain/token-account";
import {
  dlmmPoolAccountsOf,
  findDlmmLaunchAddresses,
} from "../dlmm/bench-addresses";
import { dlmmSettingsReadiness } from "../dlmm/bench-settings";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import { solToLamports } from "../launch-template";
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
  buildClaimRefundInstruction,
  buildCloseStaleFillBookInstruction,
  buildFillOrdersInstruction,
  buildOpenFillBookInstruction,
  buildRevealOrdersInstruction,
  FILL_COMPUTE_UNITS_BASE,
  FILL_COMPUTE_UNITS_PER_ORDER,
  FILL_IN_THE_LAUNCH_MAX_ORDERS,
  FILL_ORDERS_PER_CALL,
  findFillOrdersAddress,
  isFilled,
  isUnsealed,
  MAX_GROWTH_PER_INSTRUCTION,
  OPENS_PER_TRANSACTION,
  ordersSize,
  readFillBook,
  readFillOrders,
  REVEAL_COMPUTE_UNITS_BASE,
  REVEAL_COMPUTE_UNITS_PER_ORDER,
  REVEAL_DEADLINE_SECONDS,
  REVEALS_PER_TRANSACTION,
  unsealedReveal,
  type Reveal,
} from "./fill-chain";
import {
  buildClaimTokensInstruction,
  buildPayoutInstruction,
  effectivePhase,
  inAddressOrder,
  readDlmmPoolRecord,
  readDlmmSettings,
  readLaunchRecord,
  readLaunchSettings,
  readTokenState,
  type EmptyTicket,
  type LaunchSettings,
  type SaleSummary,
  type UnpaidLaunch,
  type UnpaidTicket,
  type WaitingRefund,
  type WaitingTokens,
} from "./launch-chain";
import {
  COLLECT_MIN_LAMPORTS,
  COLLECT_PRIORITY_FEE,
  collectFees,
  readCollectableFees,
  readCollectedFees,
  SWEEP_MIN_LAMPORTS,
  sweepTreasury,
  type CollectOutcome,
  type SweepOutcome,
} from "./pull-upkeep";
import { LAMPORTS_PER_SIGNATURE, type AccountReader } from "./token-chain";
import { findBenchToken } from "./trusted-sale-access";
import { readTicket } from "./trusted-sale-relay";
import { closeExpiredTicket } from "./trusted-sale-tickets";
import { toHex } from "../trusted-sale/seal";
import type { LevelCheck, RevealableLevel } from "./trust-levels";

/**
 * After the owner's `close_sale` lands: the launch, its read-back and the
 * depositors' payouts (docs/creator-withdrawal-model.md, Closing the trusted
 * sale and Launch reliability; Presale and launch 3–4), and the catch-up job
 * that settles whatever an earlier run left unfinished
 * (scripts/settle-sales.ts).
 *
 * - The launch (`dlmm_create_pool` and `dlmm_launch` on DLMM Pro,
 *   dlmm-launch-chain.ts) and `payout` are permissionless and no member is
 *   there: Bench's payer sends them and pays (bench-sender.ts: version 1,
 *   simulated first, resent until confirmed, the priority fee rising with
 *   each new blockhash).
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

/**
 * The most a launch can take from bench_payer for good: its cost, and three
 * transactions at the highest priority fee. That many are the most one
 * launch sends: both steps together, refused on landing (SOL sent to the
 * pool's future addresses in between), then each step alone
 * (dlmm-launch-chain.ts).
 */
export const DLMM_LAUNCH_RESERVE_LAMPORTS =
  DLMM_LAUNCH_COST_LAMPORTS +
  3n * (LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.maxLamports);

/**
 * The transactions that prepare a launch's fill for `orders` orders (step 15):
 * the book's opening, one per four steps of 10,240 bytes, the reveals, 40
 * orders each, and the fills beyond the launch's own, 400 orders each.
 */
export function fillTransactions(orders: number): number {
  const opens = Math.max(
    1,
    Math.ceil(
      Math.ceil(ordersSize(orders) / MAX_GROWTH_PER_INSTRUCTION) /
        OPENS_PER_TRANSACTION
    )
  );
  const reveals = Math.ceil(orders / REVEALS_PER_TRANSACTION);
  const fills =
    orders > FILL_IN_THE_LAUNCH_MAX_ORDERS
      ? Math.ceil(orders / FILL_ORDERS_PER_CALL)
      : 0;
  return opens + reveals + fills;
}

/**
 * What preparing a launch's fill can take from bench_payer for `orders`
 * orders: the book's rent (it comes back with the last payout, and with
 * the book of a close that lapsed) and its transactions at the highest
 * priority fee.
 */
export async function fillPreparationLamports(
  orders: number,
  accounts: Pick<AccountReader, "minimumBalance">
): Promise<bigint> {
  const rent =
    (await accounts.minimumBalance(getFillBookSize())) +
    (await accounts.minimumBalance(ordersSize(orders)));
  return (
    rent +
    BigInt(fillTransactions(orders)) *
      (LAMPORTS_PER_SIGNATURE + LAUNCH_PRIORITY_FEE.maxLamports)
  );
}

/**
 * The fill's transactions load Bench's program and a few small accounts
 * (2 MiB, as for a deposit), and the close's orders account, which grows
 * with the sale: 92 bytes an order (fill-chain.ts: ordersSize). So does each
 * transaction that names the orders account: the launch's with the fill in
 * it, and each payout's.
 */
export const FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE = 2 * 1024 * 1024;

/**
 * The most accounts a transaction may name (a version 1 message's static
 * accounts, as a legacy one's account locks).
 */
export const MAX_TRANSACTION_ACCOUNTS = 64;

/**
 * The accounts a payout names besides its depositors': the fee payer (the
 * settings' bench_payer, which the payout names too), Bench's program, and
 * the payout's own eight others (the global settings, the token state, the
 * launch record, the payout vault, the token vault, SPL Token, the close's
 * fill book and its orders).
 */
export const PAYOUT_FIXED_ACCOUNTS = 10;

/**
 * Depositors per payout transaction: as many as fit. Since the second
 * review's H-11 nothing is created in front of the payout (the deposit
 * opened each depositor's token account, paid by them; a missing one makes
 * the program park the tokens), so what limits a batch is the accounts it
 * names: three per depositor (the ticket, the wallet, the associated token
 * account), 10 + 3 × 18 = 64. The rest fits with room:
 * - the instruction trace: the payout, a transfer per depositor, and the
 *   last batch's dust and the vault's close: 21 of 64 entries;
 * - the message: 64 addresses of 32 bytes, 63 account indices, the
 *   signature and the config, 2,245 of the 4,096 bytes a version 1
 *   transaction may have (40 reveals of a level and a secret each make
 *   3,217: fill-chain.ts);
 * - the compute budget: 40,000 + 18 × 35,000 = 670,000 of the 1,400,000 a
 *   transaction may ask for.
 * Where the settings name another payer than the sender's, that is an
 * account more, and a batch holds 17 (`payoutBatchSize`).
 */
export const PAYOUT_BATCH_SIZE = Math.floor(
  (MAX_TRANSACTION_ACCOUNTS - PAYOUT_FIXED_ACCOUNTS) / 3
);

/** Depositors per payout transaction, where the sender's payer is the one the settings name (`PAYOUT_BATCH_SIZE`) or another (one fewer). */
export function payoutBatchSize(senderIsSettingsPayer: boolean): number {
  return senderIsSettingsPayer ? PAYOUT_BATCH_SIZE : PAYOUT_BATCH_SIZE - 1;
}

/**
 * A batch's compute budget. Measured in the program's tests (step 10, part 6,
 * since the payout derives each depositor's associated token account itself):
 * 39,530 compute units for one depositor with a creation and 232,435 for ten,
 * so about 23,000 each; the last batch also moves the dust and closes the
 * payout vault. Since H-11 no creation is in front, and each depositor costs
 * the payout's own work only (the address search, the transfer, the ticket);
 * the budget isn't lowered: the address search varies, the parking reads
 * (H-04) are new, and a version 1 transaction's priority fee doesn't grow
 * with the limit. A full batch asks for 670,000: 16 of them ask 10,720,000
 * of the 12,000,000 a block gives the accounts every batch of a token
 * writes, so one block can hold a whole first wave (`PAYOUT_CONCURRENCY`).
 */
export const PAYOUT_COMPUTE_UNITS_BASE = 40_000;
export const PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR = 35_000;
/**
 * Bench's program (1,371,728 bytes in devnet's program account), SPL Token
 * and a batch's small accounts; the close's orders account comes on top
 * (`ordersSize`). The associated token program isn't loaded any more:
 * nothing calls it.
 */
export const PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT = 4 * 1024 * 1024;

/**
 * Payout transactions of one token in flight at once. Every batch is sent at
 * once, right after the launch lands (the first audit's H023: the opening
 * shouldn't wait on a slow payout, so Bench pays as fast as it can and in a
 * fixed public order), but no more than this many at a time; the next
 * starts as soon as one ends. Why a bound, and why 16:
 * - each transaction in flight asks the RPC about 1.5 times a second (its
 *   status and the block height every two seconds, resent until it lands),
 *   and its start three times at once (a blockhash, the simulation, the
 *   send): 16 make about 50 requests at the start and 24 a second after,
 *   which a paid RPC plan takes, where hundreds at once could be refused;
 * - every batch of a token writes its launch record, payout vault, fill
 *   book and orders, and a block takes at most 12,000,000 compute units for
 *   an account written: 16 full batches ask for 10,720,000, so a leader can
 *   put all of them in one block;
 * - 16 batches pay 288 depositors at once, all of most sales.
 */
export const PAYOUT_CONCURRENCY = 16;

/**
 * After this many tickets in a row that can't be paid even alone, a token's
 * payout stops starting transactions: by then the problem isn't one
 * depositor's. With the payout in flight at once, "in a row" counts the
 * single tickets' refusals as they come in, and a ticket paid starts the
 * count again. Since H-04 a token account that can't take tokens parks them
 * instead of refusing the payout, so a refusal is rare and the count small.
 */
export const PAYOUT_REFUSAL_LIMIT = 16;

/**
 * The most a payout transaction can take from bench_payer: the signature
 * and the highest priority fee. Nothing else since H-11: the depositors pay
 * their own token accounts, and the tickets' rent comes back.
 */
export const PAYOUT_BATCH_COST_LAMPORTS =
  LAMPORTS_PER_SIGNATURE + PAYOUT_PRIORITY_FEE.maxLamports;

/**
 * Claims of tokens that wait per transaction (`claim_tokens`, the second
 * review's H-04, sent by the settle job). Claims of one token share seven
 * accounts (the global settings, bench_payer, the token state, the launch
 * record, the payout vault, the token vault and SPL Token) and name three of
 * their own (the ticket, the depositor, their associated token account).
 * With the fee payer (bench_payer, which the claims name too) and Bench's
 * program, 8 + 3 × 18 = 62 of the 64 accounts a transaction may name (63
 * where the settings name another payer than the sender's). A claim makes
 * one transfer, and the last after the last payout two calls more (the rest
 * to the token vault, the vault's close): 38 of the trace's 64 entries.
 */
export const CLAIMS_PER_TRANSACTION = 18;
/**
 * A claim transaction's budget: a claim does a payout's work for one ticket
 * (the address check, the transfer, the ticket), so as a payout's, and the
 * vault's close at the end.
 */
export const CLAIM_COMPUTE_UNITS_BASE = PAYOUT_COMPUTE_UNITS_BASE;
export const CLAIM_COMPUTE_UNITS_PER_CLAIM = PAYOUT_COMPUTE_UNITS_PER_DEPOSITOR;

/**
 * Why no claim can pay a ticket's tokens that wait yet (H-04); what the
 * depositor's own actions put right (the pages offer them):
 * - `no-account`: their associated token account of the mint isn't there;
 * - `handed-away`: it is held by another wallet;
 * - `delegate`: someone else may move tokens out of it (Revoke takes that
 *   back);
 * - `close-authority`: someone else can close it;
 * - `wallet-not-system`: their wallet isn't the System Program's any more:
 *   the program pays such a wallet's tokens nowhere (WalletNotSystemOwned).
 */
export type UnclaimableReason =
  | "no-account"
  | "handed-away"
  | "delegate"
  | "close-authority"
  | "wallet-not-system";
/** The reasons in the order the job lists them. */
const UNCLAIMABLE_REASONS: readonly UnclaimableReason[] = [
  "no-account",
  "handed-away",
  "delegate",
  "close-authority",
  "wallet-not-system",
];

const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111" as Address;

/**
 * Why a claim nobody but Bench's payer signs can't pay tokens that wait for
 * `depositor` into their associated token account of `mint` (`account`, as
 * read; `wallet`, their wallet), or null where it can: payout.rs's
 * claim_tokens rules. The wallet must still be the System Program's (one
 * that isn't there counts as one: the runtime gives it to the System
 * Program); the account must be there, the depositor's, with no delegate
 * and no close authority.
 */
export function unclaimableReason(input: {
  wallet: { owner: Address } | null;
  account: { owner: Address; data: Uint8Array } | null;
  depositor: Address;
  mint: Address;
}): UnclaimableReason | null {
  const { wallet, account, depositor, mint } = input;
  if (wallet && wallet.owner !== SYSTEM_PROGRAM_ADDRESS)
    return "wallet-not-system";
  if (!account || account.owner !== TOKEN_PROGRAM_ADDRESS) return "no-account";
  const held = decodeTokenAccount(account.data);
  if (!held || held.mint !== mint) return "no-account";
  if (held.owner !== depositor) return "handed-away";
  if (held.delegate !== null) return "delegate";
  if (held.closeAuthority !== null) return "close-authority";
  return null;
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
  /**
   * The levels Bench keeps for these seals of `mint`'s orders, keyed by the
   * seal's hex (trust-levels.ts: levelsForSeals). A seal Bench doesn't hold
   * is missing from the map. Without it, nothing sealed is revealed, and a
   * launch waits for the reveal deadline.
   */
  levels?(
    mint: Address,
    seals: readonly string[]
  ): Promise<Map<string, RevealableLevel>>;
  /**
   * The level store's check value for bench_payer's chain (trust-levels.ts:
   * readCheck; the second review's H-18), read before anything sealed is
   * revealed and by the job's preflight. Without it (tests), no check is
   * made.
   */
  checkLevels?(): Promise<LevelCheck>;
  /** After a token's last payout: the levels Bench kept for it are deleted (trust-levels.ts: deleteLevelsOfMint). */
  forgetLevels?(mint: Address): Promise<void>;
  /** bench_payer and the RPC it sends through (bench-sender.ts). */
  sender: SendDependencies;
  /** A mint's tickets that still hold a deposit, in address order (launch-chain.ts: listUnpaidTickets). */
  listUnpaidTickets(mint: Address): Promise<UnpaidTicket[]>;
  programAddress?: Address;
  /** Unix seconds, for a close's 7-day lapse; tests inject. */
  now?: () => bigint;
  /** The sender's timing; tests inject a clock. */
  send?: SendOptions;
  /**
   * Mints whose fill may go on without a reveal of Bench's that didn't land,
   * once the reveal deadline has passed: those orders are refunded in full.
   * Set by a person only (the settle job's `--go-ahead`), for a reveal that
   * can never land; nothing sets it on its own.
   */
  goAhead?: ReadonlySet<string>;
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

// ---------------------------------------------------------------- the read-back

/**
 * A read-back's checks, by name (dlmm-launch-chain.ts: DlmmLaunchCheck).
 */
export type LaunchCheck = DlmmLaunchCheck;

/** Which checks failed; names of checks only, no address. */
export type VerifyLaunchResult =
  { ok: true } | { ok: false; failed: LaunchCheck[] };

/**
 * The read-back of a launch (dlmm-launch-chain.ts: verifyDlmmLaunch). A
 * launch record that doesn't name DLMM Pro, a retired token's
 * (../amm/venue.ts), is never read as a DLMM Pro launch: `launch-record`
 * fails, and nothing else can be compared.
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
    try {
      venueOf(record);
    } catch (error) {
      if (error instanceof RetiredTokenError)
        return { ok: false, failed: ["launch-record"] };
      throw error;
    }
  }
  return await verifyDlmmLaunch(reader, expected, programAddress);
}

// ---------------------------------------------------------------- the launch

/**
 * Why a token wasn't launched, or didn't read back:
 * - `no-token`: the wallet has no token state, or it's another mint's;
 * - `not-closed`: the trusted sale is open, so there's nothing to launch;
 * - `close-lapsed`: the close is 7 days old; the sale is open again and the
 *   owner has to close it again;
 * - `settings-not-set`: Bench's DLMM Pro settings hold no template (the
 *   program refuses the first step: `LaunchSettingsNotSet`), unless the
 *   token's pool was created already;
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
 * - `reveal-pending`: not every order is revealed (Bench doesn't hold some
 *   orders' levels), and the reveal deadline, 24 hours after the close,
 *   hasn't passed: the fill waits for those buyers' own reveals until then,
 *   and the next run after it fills with what was revealed. Nothing of the
 *   launch is sent;
 * - `levels-unreadable`: the level store can't be trusted for this sale's
 *   orders (the second review's H-18): its check value doesn't open with
 *   this server's key, a stored level doesn't open, the store couldn't be
 *   read, or it has no check value and holds none of the sale's levels
 *   (another database). Nothing is revealed or filled: revealing without
 *   those levels would refund the orders in full. For a person to look
 *   into: the server's key and database;
 * - `payer-short`: bench_payer holds less than DLMM_LAUNCH_MIN_PAYER_LAMPORTS
 *   and what the fill's preparation takes (`fillPreparationLamports`);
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
  | "reveal-pending"
  | "levels-unreadable"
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
  /**
   * A reveal of Bench's didn't land (`kind` says how its sending ended), so
   * the fill waits for it, after the reveal deadline too: the next run sends
   * it again, since every order Bench holds is filled (the owner,
   * 2026-11-28). For a person to look at at once: callers log it as an
   * alert. Only `goAhead` lets the fill go on without it.
   */
  revealHeld?: true;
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
 * The launch a closed sale is due (anyone can send a launch, so it is never
 * the sender's choice): both steps (`dlmm_create_pool`, then `dlmm_launch`)
 * from Bench's DLMM Pro settings, or the second alone where the token's
 * DLMM Pro record says the first has run, sent by anyone. Its pool keeps
 * the template it was created with, so that second step needs nothing of
 * today's settings, and a template set anew since doesn't stop it.
 */
type DueLaunch =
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
  // The program refuses the first step without a template
  // (LaunchSettingsNotSet).
  const settings = await readDlmmSettings(deps.accounts, programAddress);
  if (!settings || dlmmSettingsReadiness(settings) !== "ready")
    return launchFailed("settings-not-set");
  return { status: "due", amm: "dlmm", step: "both", settings };
}

/**
 * A DLMM Pro launch's transaction: its instructions, the budget measured for
 * them, the launch's fee that rises. `ordersBytes`: the close's orders
 * account, where the fill runs in it.
 */
function dlmmTransaction(
  instructions: Instruction[],
  computeUnitLimit: number,
  ordersBytes = 0
): Omit<BenchTransaction, "landed"> {
  return {
    instructions,
    signers: [],
    computeUnitLimit,
    loadedAccountsDataSizeLimit:
      DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + ordersBytes,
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
  fill: LaunchFill,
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
    {
      payer,
      owner: token.owner,
      mint: token.mint,
      closedAt: fill.closedAt,
      pool,
    },
    programAddress
  );
  const between = fill.instruction ? [fill.instruction] : [];
  return {
    // The pool's creation, the fill where it is due, and the launch.
    both: dlmmTransaction(
      [create, ...between, launch],
      DLMM_LAUNCH_COMPUTE_UNIT_LIMIT + fill.computeUnits,
      fill.ordersBytes
    ),
    first: dlmmTransaction([create], DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT),
    /** Where the launch is in `both`: after the fill, where there is one. */
    launchIndex: 1 + between.length,
  };
}

/** The second step of a DLMM Pro launch, from the token's DLMM Pro record (its pool exists), with the fill in front where it is due. */
async function dlmmSecondStepTransaction(
  token: TokenRef,
  record: DlmmPoolRecord,
  fill: LaunchFill,
  deps: LauncherDependencies,
  programAddress: Address
) {
  return dlmmTransaction(
    [
      ...(fill.instruction ? [fill.instruction] : []),
      await buildDlmmLaunchInstruction(
        {
          payer: deps.sender.benchPayer.address,
          owner: token.owner,
          mint: token.mint,
          closedAt: fill.closedAt,
          pool: await dlmmPoolAccountsOf(record),
        },
        programAddress
      ),
    ],
    DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT + fill.computeUnits,
    fill.ordersBytes
  );
}

// ---------------------------------------------------------------- the fill

/**
 * The fill a launch's transaction carries in front of its second step
 * (step 15): none where the book is filled already, or where its orders are
 * too many to fill in the launch's transaction (`fillApart` then fills
 * them first, in transactions of their own).
 */
type LaunchFill = {
  closedAt: bigint;
  instruction: Instruction | null;
  computeUnits: number;
  /** The orders account's size, where the fill is in the transaction. */
  ordersBytes: number;
};

/** The close's book, and whether its fill goes into the launch's transaction or apart. */
async function launchFillOf(
  token: TokenRef,
  book: FillBook,
  programAddress: Address
): Promise<LaunchFill & { apart: boolean }> {
  const none = {
    closedAt: book.closedAt,
    instruction: null,
    computeUnits: 0,
    ordersBytes: 0,
  };
  if (isFilled(book)) return { ...none, apart: false };
  if (book.count > FILL_IN_THE_LAUNCH_MAX_ORDERS)
    return { ...none, apart: true };
  return {
    closedAt: book.closedAt,
    instruction: await buildFillOrdersInstruction(
      {
        owner: token.owner,
        mint: token.mint,
        closedAt: book.closedAt,
        maxOrders: book.count,
      },
      programAddress
    ),
    computeUnits:
      FILL_COMPUTE_UNITS_BASE + FILL_COMPUTE_UNITS_PER_ORDER * book.count,
    ordersBytes: ordersSize(book.capacity),
    apart: false,
  };
}

const hasLanded = (sent: SendResult) =>
  sent.status === "confirmed" || sent.status === "landed";

/** A transaction of the fill's that didn't land, as a launch's failure. */
const sentFailure = (sent: SendResult): LaunchFailure =>
  sent.status === "error"
    ? launchFailed("send-error", sent.cause)
    : launchFailed(sent.status === "failed" ? sent.kind : "send-error", sent);

/** Sends one of the fill's transactions (bench-sender.ts), never throwing. */
async function sendFillTransaction(
  instructions: Instruction[],
  computeUnitLimit: number,
  ordersBytes: number,
  landed: () => Promise<boolean>,
  deps: LauncherDependencies
): Promise<SendResult> {
  try {
    return await sendBenchTransaction(
      {
        instructions,
        signers: [],
        computeUnitLimit,
        loadedAccountsDataSizeLimit:
          FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE + ordersBytes,
        priorityFee: LAUNCH_PRIORITY_FEE,
        landed,
      },
      deps.sender,
      sendOptions(deps)
    );
  } catch (cause) {
    return { status: "error", cause };
  }
}

/**
 * The levels Bench holds for `sealed` tickets of `token`'s sale, by seal
 * (lower-case hex), or null where the store can't be trusted for them (the
 * second review's H-18): its check value doesn't open with this server's
 * key, a level doesn't open (trust-levels.ts: TrustLevelUnreadableError),
 * the store can't be read, or it has no check value and holds none of
 * them. Every sealed order's level was stored before its approval was
 * signed, so a store of this chain holds them: one that holds none and no
 * check value is another database. A store with its check value may hold
 * some and not others (an order whose buyer revealed it, or a level lost):
 * those wait for the deadline as before.
 */
async function keptLevelsOf(
  token: TokenRef,
  sealed: readonly UnpaidTicket[],
  deps: LauncherDependencies
): Promise<Map<string, RevealableLevel> | null> {
  if (sealed.length === 0 || !deps.levels)
    return new Map<string, RevealableLevel>();
  try {
    const check = deps.checkLevels ? await deps.checkLevels() : "ok";
    if (check === "unreadable") return null;
    const kept = await deps.levels(
      token.mint,
      sealed.map((ticket) => toHex(ticket.seal))
    );
    if (check === "missing" && kept.size === 0) return null;
    return kept;
  } catch {
    // The store's own error: its text may carry what was asked.
    return null;
  }
}

/**
 * Opens the close's fill book and reveals every order Bench can (docs,
 * Closing the trusted sale; step 15). The book is grown to its full size,
 * four steps of 10,240 bytes a transaction. Then each ticket that holds a
 * deposit and isn't in the book yet is revealed: with the level and the
 * secret Bench kept for its seal, or, for a ticket from before levels,
 * without a limit; 40 to a transaction, the transactions sent side by side.
 * Ready once every order is in, or once the reveal deadline has passed with
 * any and every batch sent landed; `reveal-pending` before that, where Bench
 * doesn't hold some levels; `levels-unreadable` where its level store can't
 * be trusted (`keptLevelsOf`). A batch that didn't land holds the fill,
 * before the deadline and after it (`revealHeld`), unless a person named the
 * token in `goAhead` and the deadline has passed.
 * Nothing that landed is sent again: the book and each batch's tickets are
 * read back.
 */
async function prepareFill(
  token: TokenRef,
  close: { closedAt: bigint; capacity: number },
  deps: LauncherDependencies,
  programAddress: Address
): Promise<{ status: "ready"; book: FillBook } | LaunchFailure> {
  const payer = deps.sender.benchPayer.address;
  const ref = {
    owner: token.owner,
    mint: token.mint,
    closedAt: close.closedAt,
  };
  const readBook = () =>
    readFillBook(deps.accounts, token.mint, close.closedAt, programAddress);
  try {
    // 1. The book, at its full size.
    const ordersAddress = await findFillOrdersAddress(
      token.mint,
      close.closedAt,
      programAddress
    );
    const ordersSizeNow = async () => {
      const account = await deps.accounts.getAccount(ordersAddress);
      return account && account.owner === programAddress
        ? account.data.length
        : 0;
    };
    const full = ordersSize(close.capacity);
    for (let round = 0; ; round++) {
      const size = await ordersSizeNow();
      const book = await readBook();
      if (
        (book && size >= full) ||
        (book && book.phase !== FillPhase.Revealing)
      )
        break;
      if (round > Math.ceil(full / MAX_GROWTH_PER_INSTRUCTION) + 2)
        return launchFailed("chain-error");
      const steps = Math.max(
        1,
        Math.min(
          OPENS_PER_TRANSACTION,
          Math.ceil((full - size) / MAX_GROWTH_PER_INSTRUCTION)
        )
      );
      const target = Math.min(full, size + steps * MAX_GROWTH_PER_INSTRUCTION);
      const open = await buildOpenFillBookInstruction(
        { ...ref, payer },
        programAddress
      );
      const sent = await sendFillTransaction(
        Array.from({ length: steps }, () => open),
        40_000 * steps,
        full,
        async () =>
          (await readBook()) !== null && (await ordersSizeNow()) >= target,
        deps
      );
      if (!hasLanded(sent)) return sentFailure(sent);
    }

    // 2. The reveals.
    let failed: SendResult | undefined;
    let book = await readBook();
    if (!book) return launchFailed("chain-error");
    if (book.phase === FillPhase.Revealing) {
      const revealedTickets = async () => {
        const now = await readBook();
        if (!now) return null;
        const orders = await readFillOrders(
          deps.accounts,
          token.mint,
          close.closedAt,
          now.count,
          programAddress
        );
        return {
          book: now,
          tickets: new Set(orders?.orders.map((order) => order.ticket)),
        };
      };
      const present = (await revealedTickets())?.tickets ?? new Set<Address>();
      const tickets = (await deps.listUnpaidTickets(token.mint)).filter(
        (ticket) => !present.has(ticket.address)
      );
      const sealed = tickets.filter((ticket) => !isUnsealed(ticket.seal));
      const kept = await keptLevelsOf(token, sealed, deps);
      if (!kept) return launchFailed("levels-unreadable");
      const reveals: Reveal[] = [];
      for (const ticket of tickets) {
        if (isUnsealed(ticket.seal))
          reveals.push(unsealedReveal(ticket.address));
        else {
          const level = kept.get(toHex(ticket.seal));
          if (level) reveals.push({ ticket: ticket.address, ...level });
        }
      }
      const batches: Reveal[][] = [];
      for (let i = 0; i < reveals.length; i += REVEALS_PER_TRANSACTION)
        batches.push(reveals.slice(i, i + REVEALS_PER_TRANSACTION));
      const results = await Promise.all(
        batches.map(async (batch) =>
          sendFillTransaction(
            [
              await buildRevealOrdersInstruction(
                { ...ref, reveals: batch },
                programAddress
              ),
            ],
            REVEAL_COMPUTE_UNITS_BASE +
              REVEAL_COMPUTE_UNITS_PER_ORDER * batch.length,
            full,
            async () => {
              const now = await revealedTickets();
              // Once the fill has started, nothing more goes in.
              if (!now || now.book.phase !== FillPhase.Revealing)
                return now !== null;
              return batch.every((reveal) => now.tickets.has(reveal.ticket));
            },
            deps
          )
        )
      );
      failed = results.find((sent) => !hasLanded(sent));
      book = await readBook();
      if (!book) return launchFailed("chain-error");
    }

    // 3. Ready, or waiting. A batch that didn't land holds the fill, after
    // the deadline too (the second review's H-18; the owner, 2026-11-28:
    // every order Bench holds is filled): its levels are held, and the next
    // run sends it again; filling without it would refund its orders in
    // full. Only a person lets the fill go on without it, once the deadline
    // has passed (`goAhead`, for a reveal that can never land).
    if (book.phase !== FillPhase.Revealing || book.count === book.capacity)
      return { status: "ready", book };
    const pastDeadline =
      nowSeconds(deps) >= close.closedAt + REVEAL_DEADLINE_SECONDS;
    if (failed && !(pastDeadline && deps.goAhead?.has(token.mint)))
      return { ...sentFailure(failed), revealHeld: true };
    if (book.count > 0 && pastDeadline) return { status: "ready", book };
    return launchFailed("reveal-pending");
  } catch (cause) {
    return launchFailed("chain-error", cause);
  }
}

/**
 * Fills a book too large for the launch's transaction, 400 orders a
 * transaction, until it is filled; the launch's second step then goes alone.
 */
async function fillApart(
  token: TokenRef,
  closedAt: bigint,
  deps: LauncherDependencies,
  programAddress: Address
): Promise<{ status: "filled" } | LaunchFailure> {
  const readBook = () =>
    readFillBook(deps.accounts, token.mint, closedAt, programAddress);
  try {
    for (let round = 0; ; round++) {
      const book = await readBook();
      if (!book) return launchFailed("chain-error");
      if (isFilled(book)) return { status: "filled" };
      if (round > Math.ceil(book.count / FILL_ORDERS_PER_CALL) + 2)
        return launchFailed("chain-error");
      const active =
        book.phase === FillPhase.Filling ? book.active : book.count;
      const fill = await buildFillOrdersInstruction(
        {
          owner: token.owner,
          mint: token.mint,
          closedAt,
          maxOrders: FILL_ORDERS_PER_CALL,
        },
        programAddress
      );
      const sent = await sendFillTransaction(
        [fill],
        FILL_COMPUTE_UNITS_BASE +
          FILL_COMPUTE_UNITS_PER_ORDER * FILL_ORDERS_PER_CALL,
        ordersSize(book.capacity),
        async () => {
          const now = await readBook();
          return (
            now !== null &&
            (isFilled(now) ||
              (now.phase === FillPhase.Filling && now.active < active))
          );
        },
        deps
      );
      if (!hasLanded(sent)) return sentFailure(sent);
    }
  } catch (cause) {
    return launchFailed("chain-error", cause);
  }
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
 * - Otherwise both steps in one transaction, simulated once. A refused or
 *   failed transaction changed nothing, but the chain may have moved since
 *   it was read, so it is read again:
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
  closedAt: bigint,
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
  /** The close's book as it stands, and how its fill goes with the launch. */
  const fillNow = async () => {
    const book = await readFillBook(
      deps.accounts,
      token.mint,
      closedAt,
      programAddress
    );
    if (!book) throw new Error("The close's fill book is gone");
    return await launchFillOf(token, book, programAddress);
  };
  const second = async (
    record: DlmmPoolRecord
  ): Promise<{ sent: SendResult } | { outcome: LaunchOutcome }> => {
    let fill: Awaited<ReturnType<typeof fillNow>>;
    try {
      fill = await fillNow();
    } catch (cause) {
      return { outcome: launchFailed("chain-error", cause) };
    }
    // A book too large for the launch's transaction is filled first.
    if (fill.apart) {
      const filled = await fillApart(token, closedAt, deps, programAddress);
      if (filled.status !== "filled") return { outcome: filled };
      fill = {
        closedAt,
        instruction: null,
        computeUnits: 0,
        ordersBytes: 0,
        apart: false,
      };
    }
    return {
      sent: await send(
        () =>
          dlmmSecondStepTransaction(token, record, fill, deps, programAddress),
        launchRecordExists
      ),
    };
  };

  if (due.step === "second") return await second(due.record);

  // 1. Both steps in one transaction, with the fill between them; a book too
  //    large for that goes the way of a pool's creation alone (4.), and is
  //    filled before the second step.
  let transactions: Awaited<ReturnType<typeof dlmmFirstStepTransactions>>;
  let apart: boolean;
  try {
    const fill = await fillNow();
    apart = fill.apart;
    transactions = await dlmmFirstStepTransactions(
      token,
      due.settings,
      fill,
      deps,
      programAddress
    );
  } catch (cause) {
    return { sent: { status: "error", cause } };
  }
  const together: SendResult = apart
    ? { status: "failed", kind: "simulation-failed" }
    : await send(async () => transactions.both, launchRecordExists);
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

  // 3. Why: the node's own error, from one more simulation. A book too large
  //    for the launch's transaction needs no reason.
  let simulation: Awaited<ReturnType<typeof simulateBenchTransaction>>;
  if (!apart) {
    try {
      simulation = await simulateBenchTransaction(
        transactions.both,
        deps.sender
      );
    } catch (cause) {
      return { outcome: launchFailed("rpc-error", cause) };
    }
    // The pool's creation makes too many calls by itself: alone it would too.
    if (isTraceLimitAt(simulation.err, 0))
      return { outcome: launchFailed("too-many-calls") };
    if (!isTraceLimitAt(simulation.err, transactions.launchIndex))
      return { sent: together };
  }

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
 * until it lands, in one or two transactions: `sendDlmmLaunch`),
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
  let close: { closedAt: bigint; capacity: number };
  let preparation: bigint;
  try {
    due = await readDueLaunch(token, deps, programAddress);
    if (due.status !== "due") return due;
    const state = await readTokenState(
      deps.accounts,
      token.owner,
      programAddress
    );
    if (!state) return launchFailed("no-token");
    close = { closedAt: state.closedAt, capacity: state.depositors };
    // Nothing more to prepare where the book is ready already.
    const book = await readFillBook(
      deps.accounts,
      token.mint,
      state.closedAt,
      programAddress
    );
    preparation =
      book &&
      (book.phase !== FillPhase.Revealing || book.count === book.capacity) &&
      ((
        await deps.accounts.getAccount(
          await findFillOrdersAddress(
            token.mint,
            state.closedAt,
            programAddress
          )
        )
      )?.data.length ?? 0) >= ordersSize(book.capacity)
        ? 0n
        : await fillPreparationLamports(state.depositors, deps.accounts);
    balance =
      (await deps.accounts.getAccount(deps.sender.benchPayer.address))
        ?.lamports ?? 0n;
  } catch (cause) {
    return launchFailed("chain-error", cause);
  }
  if (balance < DLMM_LAUNCH_MIN_PAYER_LAMPORTS + preparation)
    return launchFailed("payer-short");

  // 2. The fill's book, every order Bench can reveal, and whether the fill
  //    can run: every order in, or the deadline passed.
  const ready = await prepareFill(token, close, deps, programAddress);
  if (ready.status !== "ready") {
    // Refused because another sender launched it meanwhile: live anyway.
    if (
      ready.kind !== "reveal-pending" &&
      (await isLiveNow(token, deps, programAddress))
    )
      return { status: "already-live" };
    return ready;
  }

  // 3. The launch, the fill between its steps. It landed if the launch record exists.
  const dlmm = await sendDlmmLaunch(
    token,
    due,
    close.closedAt,
    deps,
    programAddress
  );
  if ("outcome" in dlmm) return dlmm.outcome;
  const sent: SendResult = dlmm.sent;

  // 4. Whatever the sender says, the chain decides.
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

/** Whether the token's sale is live now; false where the chain can't be read (the failure in hand then stands). */
async function isLiveNow(
  token: TokenRef,
  deps: LauncherDependencies,
  programAddress: Address
): Promise<boolean> {
  try {
    const state = await readTokenState(
      deps.accounts,
      token.owner,
      programAddress
    );
    return state?.mint === token.mint && state.phase === SalePhase.Live;
  } catch {
    return false;
  }
}

/**
 * One simulated launch of `token`, for the dry run: signed by bench_payer and
 * simulated with signature checks, never sent. Not ok for a sale that isn't
 * closed or whose launch the cluster would refuse.
 *
 * It simulates the step that is due: the second alone where the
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
): Promise<{
  ok: boolean;
  unitsConsumed: bigint | null;
  transactions?: 2;
  /** The orders aren't all revealed yet: only what can run before the reveals was simulated (the pool's creation, if it is due). */
  beforeTheFill?: true;
}> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  try {
    const due = await readDueLaunch(token, deps, programAddress);
    if (due.status !== "due") return { ok: false, unitsConsumed: null };
    // The fill runs on the orders revealed after the close, which a dry run
    // doesn't send: with the book not ready, the launch can't be simulated
    // whole.
    const state = await readTokenState(
      deps.accounts,
      token.owner,
      programAddress
    );
    if (!state) return { ok: false, unitsConsumed: null };
    const book = await readFillBook(
      deps.accounts,
      token.mint,
      state.closedAt,
      programAddress
    );
    const ready =
      book !== null &&
      (book.phase !== FillPhase.Revealing || book.count === book.capacity);
    const fill: LaunchFill & { apart?: boolean } = ready
      ? await launchFillOf(token, book, programAddress)
      : {
          closedAt: state.closedAt,
          instruction: null,
          computeUnits: 0,
          ordersBytes: 0,
        };
    if (due.step === "second") {
      if (!ready || fill.apart)
        return { ok: true, unitsConsumed: null, beforeTheFill: true };
      const { ok, unitsConsumed } = await simulateBenchTransaction(
        await dlmmSecondStepTransaction(
          token,
          due.record,
          fill,
          deps,
          programAddress
        ),
        deps.sender
      );
      return { ok, unitsConsumed };
    }
    const { both, first, launchIndex } = await dlmmFirstStepTransactions(
      token,
      due.settings,
      fill,
      deps,
      programAddress
    );
    if (!ready || fill.apart) {
      const alone = await simulateBenchTransaction(first, deps.sender);
      return {
        ok: alone.ok,
        unitsConsumed: alone.unitsConsumed,
        beforeTheFill: true,
      };
    }
    const together = await simulateBenchTransaction(both, deps.sender);
    if (together.ok || !isTraceLimitAt(together.err, launchIndex))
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
 *   whether the launch settings are set is nothing to it;
 * - `tickets-missing`: the record counts unpaid tickets, but the node lists
 *   none (its index is behind, or it doesn't serve the list);
 * - `payer-short`: bench_payer can't pay the next transaction's fee beside
 *   those still in flight;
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
 * transactions settled (a ticket someone else paid in the meantime
 * included). A ticket whose tokens the program parked (its depositor's
 * token account isn't there, is held by another wallet, or has a delegate
 * or a close authority: H-04) is paid as the program counts it: its tokens
 * wait in the payout vault for `claim_tokens`.
 * - `complete`: the launch record shows no unpaid ticket;
 * - `incomplete`: every ticket that can be paid was, but `stuck` of them
 *   can't be (the program refused each alone), or the record still counts
 *   `unpaid` for another reason: the next run goes on;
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
   * Asked before each transaction is sent with the most it can cost
   * bench_payer together with this payout's transactions still in flight
   * (`PAYOUT_BATCH_COST_LAMPORTS` each), whose cost the payer's balance
   * doesn't show yet; false stops the payout there: nothing more is
   * started, and what is in flight ends.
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
 * Whether the payout has settled `ticket` as it reads now: gone (paid and
 * closed), empty, or holding a state a payout leaves (app/lib/chain/
 * ticket-seal.ts): a refund that waits, or tokens that wait (H-04), with or
 * without a refund beside them. The program counts each of them paid.
 */
function settledByPayout(
  ticket: { amount: bigint; seal: ArrayLike<number> } | null
): boolean {
  return (
    ticket === null ||
    ticket.amount === 0n ||
    refundWaits(ticket.seal) ||
    tokensWaitingIn(ticket.seal) !== null
  );
}

/**
 * Pays out `token`'s depositors: every ticket that still holds a deposit,
 * in the byte order of the tickets' addresses, the fixed public order (the
 * first audit's H023, decided 2026-11-27: Bench sorts them itself, whatever
 * order its list came in), PAYOUT_BATCH_SIZE to a transaction (one fewer
 * where the settings name another payer than the sender's), and every batch
 * sent at once, PAYOUT_CONCURRENCY in flight at a time. The program pays
 * each ticket's floored share into its depositor's associated token account,
 * which the depositor opened with their deposit (H-11: nothing is created
 * here), and its refund into their wallet, and closes the ticket, whose rent
 * goes back to Bench's payer. Where that token account isn't there, is held
 * by another wallet, or has a delegate or a close authority, the program
 * parks the tokens instead (H-04): the ticket stays, sealed as their state,
 * and counts as paid.
 *
 * - A batch landed when its tickets are settled (`settledByPayout`). A
 *   resent batch is harmless: the program skips a ticket it settled.
 * - A payout sent after the last ticket fails (the close's fill book is
 *   closed), so after any failure the launch record is read: no unpaid
 *   ticket means done.
 * - A batch the cluster refuses is paid ticket by ticket, the singles in
 *   flight like the batches, so only a ticket the program refuses alone
 *   stays behind (`stuck`). PAYOUT_REFUSAL_LIMIT of those in a row stop the
 *   payout: no transaction starts after that, and those in flight end.
 * - Before each transaction `approveBatch` is asked with what it and those
 *   in flight can cost, and bench_payer must hold that much; a no, or a
 *   payer that can't, stops the payout the same way.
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

  // 1. A live token whose record still counts unpaid tickets, and its
  //    tickets the payout hasn't settled, in the byte order of their
  //    addresses.
  let settings: LaunchSettings;
  let tickets: UnpaidTicket[];
  let unpaidAtStart: number;
  let closedAt: bigint;
  let ordersBytes = 0;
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
    if (counted === 0) {
      await forget(token, deps);
      return { status: "complete", paid };
    }
    unpaidAtStart = counted;
    closedAt = state.closedAt;
    const read = await readLaunchSettings(deps.accounts, programAddress);
    if (!read) return failed("settings-not-set");
    settings = read;
    // A ticket whose refund or tokens wait counts as paid: nothing to send.
    tickets = inAddressOrder(
      (await deps.listUnpaidTickets(token.mint)).filter(
        (ticket) => !settledByPayout(ticket)
      ),
      (ticket) => ticket.address
    );
    const book = await readFillBook(
      deps.accounts,
      token.mint,
      closedAt,
      programAddress
    );
    const orders =
      book &&
      (await readFillOrders(
        deps.accounts,
        token.mint,
        closedAt,
        book.count,
        programAddress
      ));
    ordersBytes = orders?.size ?? 0;
  } catch (cause) {
    return failed("chain-error", cause);
  }
  if (tickets.length === 0) return failed("tickets-missing");

  /** What the transactions still in flight can cost: the payer's balance doesn't show it yet. */
  let inFlightCost = 0n;

  /** Sends one transaction for `batch` and says how it ended. */
  async function payBatch(
    batch: readonly UnpaidTicket[]
  ): Promise<BatchResult> {
    // This one's cost counts from now, with the others in flight.
    inFlightCost += PAYOUT_BATCH_COST_LAMPORTS;
    try {
      const cost = inFlightCost;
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
        const entries = await Promise.all(
          batch.map(async (ticket) => {
            const [destination] = await findAssociatedTokenPda({
              owner: ticket.depositor,
              mint: token.mint,
              tokenProgram: TOKEN_PROGRAM_ADDRESS,
            });
            return {
              ticket: ticket.address,
              wallet: ticket.depositor,
              destination,
            };
          })
        );
        // The payout alone: each depositor's token account is theirs to
        // open (H-11), and one that can't take tokens parks them (H-04).
        const instructions: Instruction[] = [
          await buildPayoutInstruction(
            {
              // The settings' own bench_payer gets the tickets' rent, as the program requires.
              benchPayer: settings.benchPayer,
              owner: token.owner,
              mint: token.mint,
              closedAt,
              entries,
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
            loadedAccountsDataSizeLimit:
              PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + ordersBytes,
            priorityFee: PAYOUT_PRIORITY_FEE,
            // Landed when these tickets are settled: paid and closed, or
            // holding a refund or tokens that wait.
            landed: async () => {
              for (const ticket of batch) {
                const current = await readTicket(
                  deps.accounts,
                  ticket.address,
                  programAddress
                );
                if (!settledByPayout(current)) return false;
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
      // A payout after the last ticket fails, because the fill book is closed: that's done.
      try {
        if ((await unpaidTickets()) === 0) return { kind: "complete" };
      } catch (cause) {
        return { kind: "failed", failure: "chain-error", cause };
      }
      return outcome.kind === "timeout" || outcome.kind === "rpc-error"
        ? { kind: "failed", failure: outcome.kind, cause: outcome }
        : { kind: "refused" };
    } finally {
      inFlightCost -= PAYOUT_BATCH_COST_LAMPORTS;
    }
  }

  // 2. The batches, all at once: PAYOUT_CONCURRENCY in flight, the next
  //    starting as one ends, in the tickets' order. A refused batch comes
  //    back as its tickets alone, behind the batches not started yet.
  const batchSize = payoutBatchSize(settings.benchPayer === payer);
  const queue: UnpaidTicket[][] = [];
  for (let i = 0; i < tickets.length; i += batchSize)
    queue.push(tickets.slice(i, i + batchSize));
  let refusedInARow = 0;
  /** Why the payout ends early, the first reason that came in; no transaction starts after it. */
  let ended: PayoutOutcome | undefined;
  /** An error payBatch didn't foresee (approveBatch's own): thrown once the rest has ended. */
  let thrown: { error: unknown } | undefined;
  const settle = (batch: readonly UnpaidTicket[], result: BatchResult) => {
    switch (result.kind) {
      case "paid":
        paid += batch.length;
        refusedInARow = 0;
        return;
      case "refused":
        // One ticket can make a whole batch fail: each alone.
        if (batch.length > 1) {
          queue.push(...batch.map((ticket) => [ticket]));
          return;
        }
        stuck += 1;
        refusedInARow += 1;
        if (refusedInARow >= PAYOUT_REFUSAL_LIMIT) ended ??= failed("refused");
        return;
      case "complete":
        ended ??= { status: "complete", paid };
        return;
      case "stopped":
        ended ??= { status: "stopped", paid };
        return;
      case "failed":
        ended ??= failed(result.failure, result.cause);
        return;
    }
  };
  await new Promise<void>((done) => {
    let running = 0;
    const next = () => {
      while (!ended && !thrown && running < PAYOUT_CONCURRENCY) {
        const batch = queue.shift();
        if (!batch) break;
        running += 1;
        void payBatch(batch)
          .then(
            (result) => settle(batch, result),
            (error: unknown) => {
              thrown ??= { error };
            }
          )
          .finally(() => {
            running -= 1;
            next();
          });
      }
      if (running === 0) done();
    };
    next();
  });
  if (thrown) throw thrown.error;
  if (ended) {
    // With every ticket paid counted, those in flight when it ended too.
    if (ended.status !== "complete") return { ...ended, paid };
    await forget(token, deps);
    return { status: "complete", paid };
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
      if (unpaid === 0) {
        await forget(token, deps);
        return { status: "complete", paid };
      }
    }
  } catch (cause) {
    return failed("chain-error", cause);
  }
  return { status: "incomplete", paid, stuck, unpaid: unpaid ?? 0 };
}

/**
 * After a token's last payout: the levels Bench kept for its orders are
 * deleted (they are on the chain since the reveal, and nothing needs them
 * any more). A failure leaves them for the next completed payout's run.
 */
async function forget(token: TokenRef, deps: LauncherDependencies) {
  try {
    await deps.forgetLevels?.(token.mint);
  } catch {
    // Kept until the next run: nothing depends on their going.
  }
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
  /** Every token whose sale is stored as live (launch-chain.ts: listSalesInPhase). */
  listLiveTokens(): Promise<TokenRef[]>;
  /** Every ticket whose refund waits in it (launch-chain.ts: listWaitingRefunds). */
  listWaitingRefunds(): Promise<WaitingRefund[]>;
  /** Every ticket whose tokens wait in it (launch-chain.ts: listWaitingTokens). */
  listWaitingTokens(): Promise<WaitingTokens[]>;
  /** Every close's fill book (launch-chain.ts: listFillBooks). */
  listFillBooks(): Promise<{ address: Address; book: FillBook }[]>;
  /** One line of output. */
  print(line: string): void;
};

export type SettleOptions =
  | { mode: "dry-run" }
  | {
      mode: "run";
      maxLamports: bigint;
      /**
       * `--go-ahead`: the mints whose fill may go on without a reveal of
       * Bench's that didn't land, once the deadline has passed
       * (LauncherDependencies.goAhead). A person's choice, by hand.
       */
      goAhead?: readonly Address[];
    };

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
  /**
   * Closed sales whose fill waits on a reveal of Bench's that didn't land
   * (LaunchFailure.revealHeld): each is in `launchFailures` too, by how its
   * sending ended. Said as an alert, for a person to look at at once.
   */
  revealsHeld: number;
  /** The read-back's checks that failed, over every launch. */
  failedChecks: Counts<LaunchCheck>;
  /**
   * Dry run: one simulated launch per closed sale. `beforeTheFill`: those
   * whose orders aren't all revealed yet, so only what can run before the
   * fill was simulated (the pool's creation, where it is due): a dry run
   * sends no reveal.
   */
  simulations?: { ok: number; failed: number; beforeTheFill: number };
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
  /**
   * Refunds that wait in their tickets (the wallet couldn't take them at the
   * payout), those whose wallet can take them now, and the ones paid.
   */
  waitingRefunds: number;
  claimableRefunds: number;
  /**
   * Waiting refunds whose wallet isn't a plain wallet any more
   * (app/lib/chain/plain-wallet.ts): the program pays none of them
   * (`WalletNotPlain`), so the job leaves them, and sends nothing for them.
   * In practice they wait for good; they never make the run fail.
   */
  notPlainRefunds: number;
  refundsPaid: number;
  refundClaimFailures: number;
  /**
   * Tickets whose tokens wait (H-04), those a claim can pay now (into the
   * depositor's associated token account, theirs and clean, while their
   * wallet is the System Program's), the ones claimed, and the claim
   * transactions that failed.
   */
  waitingTokens: number;
  claimableTokens: number;
  tokensClaimed: number;
  tokenClaimFailures: number;
  /**
   * The waiting tokens no claim can pay yet, by what keeps them
   * (`UnclaimableReason`): the depositor's own actions put that right, so
   * the job sends nothing for them, and they never make the run fail.
   */
  unclaimableTokens: Counts<UnclaimableReason>;
  /** Fill books of closes that lapsed or were replaced, and those closed (their rent back to bench_payer). */
  staleFillBooks: number;
  fillBooksClosed: number;
  fillBookCloseFailures: number;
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
    | CollectFailureKind
    | SweepFailureKind,
    string
  >
> = {
  "payer-short": "bench_payer's balance is too low",
  timeout: "a transaction didn't land in time",
  "rpc-error": "the RPC didn't answer",
  "chain-error": "the chain couldn't be read",
  // Every sale's levels are in the same store (H-18).
  "levels-unreadable":
    "the stored trust levels can't be trusted: check the job's database and WALLET_ENCRYPTION_KEY",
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
  // The level store's check value (H-18): one that doesn't open means
  // another key than the one the levels were stored with. One that isn't
  // kept, or a store that can't be read now, is left to each launch's own
  // check (keptLevelsOf): the job's other work doesn't need the store.
  const check = await deps.checkLevels?.().catch(() => undefined);
  if (check === "unreadable")
    return problem(
      "the stored trust levels' check value doesn't open with this WALLET_ENCRYPTION_KEY"
    );
  return { ok: true };
}

/**
 * The catch-up job (scripts/settle-sales.ts): whatever a close's own
 * follow-up left unfinished, in this order.
 *
 *   a. Launches every sale that is closed and whose close hasn't lapsed, the
 *      oldest close first, and pays out each one's depositors right after
 *      its own launch, before the next sale's (a token's payout waits on
 *      nothing but its launch: the owner's note on H023). That includes the
 *      second step of a launch whose first step landed alone, by anyone. A
 *      sale that can't launch at all (`pool-taken`, `too-many-calls`:
 *      LaunchFailureKind) is counted under that name in every run while its
 *      close stands: the job has no memory, and the name is what tells a
 *      person to look. Nothing is sent for it: a taken pool is read from the
 *      chain, and too many calls are the node's answer to a simulation.
 *   b. Pays out every other live token whose launch record still counts
 *      unpaid tickets.
 *   c. Closes the empty tickets whose last approval expired at least a minute
 *      ago; their rent goes back to bench_payer. Then pays the refunds that
 *      wait in tickets where the wallet can take them now, and the tokens
 *      that wait (H-04) where a claim can pay them now: into the
 *      depositor's associated token account, theirs and clean, while their
 *      wallet is the System Program's. The others wait for their depositor
 *      and are counted by what keeps them.
 *   d. Collects Bench's half of the trading fees of every live token where
 *      that half has reached 0.01 SOL (`dlmm_collect_fees`). The owner's
 *      half then waits in the token's SOL vault for their next claim or
 *      pull. A token whose fees can't be read is counted and passed over;
 *      e. doesn't depend on any of them.
 *   e. Forwards Bench's share of the fees to the treasury, once at least
 *      0.05 SOL has collected: what d. just brought in included.
 *
 * The owners' closes themselves are no step of it: a close runs on a recent
 * blockhash, so one that didn't land can't land later, and there is nothing
 * to send again (until 2026-11-15 a close ran on a durable nonce, and this
 * job resent the ones that hadn't landed).
 *
 * - **Dry run:** sends nothing. It lists what a run would do, simulates each
 *   launch (and says how many take two transactions), and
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
  // The launches alone take a person's --go-ahead; nothing else reads it.
  const goAhead =
    options.mode === "run" && options.goAhead?.length
      ? new Set<string>(options.goAhead)
      : undefined;
  const launchDeps: LauncherDependencies = goAhead
    ? { ...deps, goAhead }
    : deps;
  const report: SettleReport = {
    mode: options.mode,
    ok: false,
    closedSales: 0,
    lapsedCloses: 0,
    launched: 0,
    alreadyLive: 0,
    launchFailures: {},
    revealsHeld: 0,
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
    waitingRefunds: 0,
    claimableRefunds: 0,
    notPlainRefunds: 0,
    refundsPaid: 0,
    refundClaimFailures: 0,
    waitingTokens: 0,
    claimableTokens: 0,
    tokensClaimed: 0,
    tokenClaimFailures: 0,
    unclaimableTokens: {},
    staleFillBooks: 0,
    fillBooksClosed: 0,
    fillBookCloseFailures: 0,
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
  /** Tokens found live in this run: paid out below even if the node doesn't list their record yet. */
  const nowLive: SaleSummary[] = [];
  /** The unpaid tickets of each token to pay out. */
  let unpaidPerToken: number[] = [];
  let dueTickets: EmptyTicket[] = [];
  /** The waiting refunds a run would pay, and the stale books it would close. */
  let claimable: WaitingRefund[] = [];
  /** The waiting tokens a run would claim, with the account each goes into. */
  let claimableTokens: (WaitingTokens & { destination: Address })[] = [];
  let stale: { owner: Address; book: FillBook }[] = [];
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
  /** What one collection can cost: its fee, at the most its priority fee rises to. */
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

    if (dryRun) {
      const simulations = { ok: 0, failed: 0, beforeTheFill: 0 };
      /** Launches on DLMM Pro whose two steps don't fit one transaction. */
      let inTwo = 0;
      for (const sale of due) {
        const simulation = await simulateLaunch(sale, deps);
        if (simulation.ok) simulations.ok++;
        else simulations.failed++;
        if (simulation.beforeTheFill) simulations.beforeTheFill++;
        if (simulation.ok && simulation.transactions === 2) inTwo++;
      }
      report.simulations = simulations;
      problems += simulations.failed;
      if (due.length > 0)
        say(
          `launch simulations: ok ${simulations.ok}, failed ${simulations.failed}`
        );
      if (simulations.beforeTheFill > 0)
        say(
          `launches simulated up to their fill (their orders aren't revealed yet): ${simulations.beforeTheFill}`
        );
      if (inTwo > 0)
        say(
          `launches that take two transactions (the pool first, then the launch): ${inTwo}`
        );
      return;
    }

    for (const sale of due) {
      const preparation = await step("reading the rent", () =>
        fillPreparationLamports(sale.depositors, deps.accounts)
      );
      if (preparation === undefined) break;
      if (!(await affords(DLMM_LAUNCH_RESERVE_LAMPORTS + preparation))) break;
      let outcome: LaunchOutcome;
      try {
        outcome = await launchToken(sale, launchDeps);
      } catch {
        problems++;
        count(report.launchFailures, "unexpected-error");
        halt("a launch failed unexpectedly");
        break;
      }
      if (outcome.status === "launched") report.launched++;
      else if (outcome.status === "already-live") report.alreadyLive++;
      else {
        // Waiting for the buyers' own reveals is no problem: the next run
        // after the deadline fills with what was revealed.
        if (outcome.kind !== "reveal-pending") problems++;
        count(report.launchFailures, outcome.kind);
        if (outcome.revealHeld) report.revealsHeld++;
        // Live all the same where only the read-back failed: its
        // depositors are paid out as any other's.
        if (outcome.kind === "read-back-failed")
          for (const check of outcome.checks ?? [])
            count(report.failedChecks, check);
      }
      if (outcome.status === "failed" && outcome.kind !== "read-back-failed") {
        const reason = STOP_REASONS[outcome.kind];
        if (reason) {
          halt(reason);
          break;
        }
        continue;
      }
      nowLive.push(sale);
      // Its depositors are paid right away, before the next sale's launch:
      // a token's payout waits on nothing but its own launch (the owner's
      // note on H023: as fast as possible). A record a lagging node doesn't
      // show yet is left for b., which reads it again.
      const record = await step("reading a launch record", () =>
        readLaunchRecord(deps.accounts, sale.mint, programAddress)
      );
      if (record === undefined) break;
      if (record) readInLaunches.add(sale.mint);
      if (record && record.unpaidTickets > 0) {
        report.unpaidTokens++;
        report.unpaidTickets += record.unpaidTickets;
        await payToken(sale);
      }
      if (halted()) break;
    }
    say(
      `launches: launched ${report.launched}, already live ${report.alreadyLive}, failed ${total(report.launchFailures)}`
    );
    if (total(report.launchFailures) > 0)
      say(`launch failed: ${listed(report.launchFailures)}`);
    if (total(report.failedChecks) > 0)
      say(`read-back failed: ${listed(report.failedChecks)}`);
    // Every order Bench holds is filled, so a reveal that didn't land holds
    // its sale: a person looks at once (the go-live monitoring pages on
    // lines marked "[alert]").
    if (report.revealsHeld > 0)
      say(
        `[alert] reveals that didn't land hold the fill of ${report.revealsHeld} closed ${report.revealsHeld === 1 ? "sale" : "sales"}: the next run sends them again`
      );
  }

  /**
   * The tokens whose launch record a. read right after their launch, and
   * paid out where it counted unpaid tickets: b. leaves them.
   */
  const readInLaunches = new Set<Address>();

  /**
   * One token's payouts, counted in the report, each batch asked of
   * `affords`. A failure the next token would meet too halts the job.
   */
  async function payToken(token: TokenRef): Promise<void> {
    let outcome: PayoutOutcome;
    try {
      outcome = await payOutToken(token, deps, { approveBatch: affords });
    } catch {
      problems++;
      count(report.payoutFailures, "unexpected-error");
      halt("a payout failed unexpectedly");
      return;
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
  }

  // b. Every other live token whose launch record still counts unpaid
  //    tickets: those a. didn't launch, or launched while the node didn't
  //    show their record yet.
  async function payouts() {
    const unpaid = await step(
      "listing the live tokens with unpaid tickets",
      () => deps.listUnpaidLaunches()
    );
    if (!unpaid) return;
    const owners = new Map(nowLive.map((sale) => [sale.mint, sale.owner]));
    const known = new Set(unpaid.map((launch) => launch.mint));
    const toPay: UnpaidLaunch[] = unpaid.filter(
      (launch) => !readInLaunches.has(launch.mint)
    );
    // A token that went live in this run may not be listed yet: its record says.
    for (const sale of nowLive) {
      if (known.has(sale.mint) || readInLaunches.has(sale.mint)) continue;
      const record = await step("reading a launch record", () =>
        readLaunchRecord(deps.accounts, sale.mint, programAddress)
      );
      if (record === undefined) return;
      if (record && record.unpaidTickets > 0)
        toPay.push({ mint: sale.mint, unpaidTickets: record.unpaidTickets });
    }
    unpaidPerToken = toPay.map((launch) => launch.unpaidTickets);
    // With those a. paid right after their launch.
    report.unpaidTokens += toPay.length;
    report.unpaidTickets += unpaidPerToken.reduce((sum, n) => sum + n, 0);
    say(
      `tokens with unpaid tickets: ${report.unpaidTokens} (${report.unpaidTickets} tickets)`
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
      await payToken({ owner, mint: launch.mint });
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

  // c2. The refunds that wait in their tickets, where the wallet can take
  //     them now: beside tokens that were paid (`REFUND_WAITING`), or beside
  //     tokens that wait too (H-04), whose ticket `claim_refund` keeps.
  async function refunds() {
    const waiting = await step("listing the waiting refunds", () =>
      deps.listWaitingRefunds()
    );
    if (!waiting) return;
    const wallet = await step("reading the rent", () =>
      deps.accounts.minimumBalance(0)
    );
    if (wallet === undefined) return;
    claimable = [];
    let notPlain = 0;
    for (const refund of waiting) {
      const account = await step("reading a wallet", () =>
        deps.accounts.getAccount(refund.depositor)
      );
      if (account === undefined) return;
      // The program pays it only into a plain wallet (app/lib/chain/plain-
      // wallet.ts; the audit's finding S003, 2026-11-26), and only if the
      // wallet then holds its rent minimum. One that isn't plain any more
      // can't take it whatever it holds: it is counted and left, and nothing
      // is sent for it, so it never makes the claims fail in a row.
      if (!isPlainWallet(account)) notPlain++;
      else if ((account?.lamports ?? 0n) + refund.amount >= wallet)
        claimable.push(refund);
    }
    report.waitingRefunds = waiting.length;
    report.claimableRefunds = claimable.length;
    report.notPlainRefunds = notPlain;
    say(
      `waiting refunds: ${waiting.length} (payable now ${claimable.length}, not plain ${notPlain})`
    );
    if (dryRun) return;

    let failedInARow = 0;
    for (const refund of claimable) {
      if (!(await affords(LAMPORTS_PER_SIGNATURE))) break;
      const outcome = await sendSettleInstruction(
        () =>
          buildClaimRefundInstruction(
            {
              benchPayer: payer,
              ticket: refund.address,
              depositor: refund.depositor,
            },
            programAddress
          ),
        // Paid once the ticket is gone, or holds nothing: beside tokens that
        // wait, the claim keeps the ticket for them and empties it.
        async () => {
          const ticket = await readTicket(
            deps.accounts,
            refund.address,
            programAddress
          );
          return ticket === null || ticket.amount === 0n;
        }
      );
      if (outcome === "landed") {
        report.refundsPaid++;
        failedInARow = 0;
        continue;
      }
      problems++;
      report.refundClaimFailures++;
      if (++failedInARow >= TICKET_CLOSE_FAILURE_LIMIT) {
        halt("paying waiting refunds keeps failing");
        break;
      }
    }
    if (claimable.length > 0)
      say(
        `refunds paid: ${report.refundsPaid}, failed ${report.refundClaimFailures}`
      );
  }

  // c2b. The tokens that wait in their tickets (H-04), where a claim can
  //      pay them now: into the depositor's associated token account, which
  //      is theirs and clean, while their wallet is the System Program's.
  //      After the refunds: a refund beside them is paid first, so the
  //      claim closes the ticket.
  async function claims() {
    const waiting = await step("listing the waiting tokens", () =>
      deps.listWaitingTokens()
    );
    if (!waiting) return;
    claimableTokens = [];
    const unclaimable: Counts<UnclaimableReason> = {};
    // Each depositor's wallet and associated account, 50 tickets to a read.
    for (let i = 0; i < waiting.length; i += 50) {
      const some = waiting.slice(i, i + 50);
      const destinations = await Promise.all(
        some.map(async ({ depositor, mint }) => {
          const [found] = await findAssociatedTokenPda({
            owner: depositor,
            mint,
            tokenProgram: TOKEN_PROGRAM_ADDRESS,
          });
          return found;
        })
      );
      const read = await step("reading the depositors' accounts", () =>
        deps.accounts.getAccounts(
          some.flatMap(({ depositor }, k) => [depositor, destinations[k]])
        )
      );
      if (read === undefined) return;
      for (const [k, entry] of some.entries()) {
        const reason = unclaimableReason({
          wallet: read[2 * k],
          account: read[2 * k + 1],
          depositor: entry.depositor,
          mint: entry.mint,
        });
        if (reason) count(unclaimable, reason);
        else claimableTokens.push({ ...entry, destination: destinations[k] });
      }
    }
    report.waitingTokens = waiting.length;
    report.claimableTokens = claimableTokens.length;
    for (const reason of UNCLAIMABLE_REASONS)
      if (unclaimable[reason])
        report.unclaimableTokens[reason] = unclaimable[reason];
    const waitingForThem = total(report.unclaimableTokens);
    say(
      `waiting tokens: ${waiting.length} (claimable now ${claimableTokens.length}${waitingForThem > 0 ? `; waiting for their depositor: ${listed(report.unclaimableTokens)}` : ""})`
    );
    if (dryRun || claimableTokens.length === 0) return;
    await claimAll(claimableTokens);
    say(
      `token claims: claimed ${report.tokensClaimed}, failed ${report.tokenClaimFailures}`
    );
  }

  /**
   * The claims, CLAIMS_PER_TRANSACTION of one token to a transaction. One
   * that fails (a ticket claimed by its depositor meanwhile, say, or an
   * account they changed) is sent again claim by claim; a claim whose
   * tokens don't wait any more by then was made by someone else, and isn't
   * this run's failure. TICKET_CLOSE_FAILURE_LIMIT failures in a row halt
   * the job.
   */
  async function claimAll(
    claimable: readonly (WaitingTokens & { destination: Address })[]
  ): Promise<void> {
    let failedInARow = 0;
    /** Counts a failure; true where the job halts on it. */
    const failedOnce = () => {
      problems++;
      report.tokenClaimFailures++;
      if (++failedInARow < TICKET_CLOSE_FAILURE_LIMIT) return false;
      halt("claiming waiting tokens keeps failing");
      return true;
    };
    for (const [mint, ofMint] of byMint(claimable)) {
      // The token's vault names its token state, and that names the owner.
      const token = await step("reading a live token", () =>
        findBenchToken(deps.accounts, mint, programAddress)
      );
      if (token === undefined) return;
      if (token === null) {
        if (failedOnce()) return;
        continue;
      }
      for (let i = 0; i < ofMint.length; i += CLAIMS_PER_TRANSACTION) {
        const some = ofMint.slice(i, i + CLAIMS_PER_TRANSACTION);
        if (!(await affords(LAMPORTS_PER_SIGNATURE))) return;
        if ((await sendClaims(token.owner, some)) === "landed") {
          report.tokensClaimed += some.length;
          failedInARow = 0;
          continue;
        }
        // Each claim alone, unless it was alone already.
        for (const one of some) {
          if (some.length > 1) {
            if (!(await affords(LAMPORTS_PER_SIGNATURE))) return;
            if ((await sendClaims(token.owner, [one])) === "landed") {
              report.tokensClaimed++;
              failedInARow = 0;
              continue;
            }
          }
          // Not this run's failure where someone else claimed them meanwhile.
          if ((await stillWaits(one)) && failedOnce()) return;
        }
      }
    }
  }

  /** Whether tokens still wait in `waiting`'s ticket; a ticket that can't be read counts as waiting. */
  async function stillWaits(waiting: WaitingTokens): Promise<boolean> {
    try {
      const ticket = await readTicket(
        deps.accounts,
        waiting.address,
        programAddress
      );
      return ticket !== null && tokensWaitingIn(ticket.seal) !== null;
    } catch {
      return true;
    }
  }

  /** Waiting tokens by their mint, in the order they came (the tickets' byte order). */
  function byMint<T extends { mint: Address }>(items: readonly T[]) {
    const groups = new Map<Address, T[]>();
    for (const item of items) {
      const group = groups.get(item.mint);
      if (group) group.push(item);
      else groups.set(item.mint, [item]);
    }
    return groups;
  }

  /**
   * One transaction of claims of one token's waiting tokens, sent by
   * bench_payer without a priority fee; "landed" once none of their tickets
   * holds tokens that wait any more (closed, or keeping a refund that waits).
   */
  async function sendClaims(
    owner: Address,
    some: readonly (WaitingTokens & { destination: Address })[]
  ): Promise<"landed" | "failed"> {
    return sendUpkeep({
      build: () =>
        Promise.all(
          some.map((waiting) =>
            buildClaimTokensInstruction(
              {
                benchPayer: payer,
                owner,
                mint: waiting.mint,
                ticket: waiting.address,
                depositor: waiting.depositor,
                destination: waiting.destination,
              },
              programAddress
            )
          )
        ),
      computeUnitLimit:
        CLAIM_COMPUTE_UNITS_BASE + CLAIM_COMPUTE_UNITS_PER_CLAIM * some.length,
      loadedAccountsDataSizeLimit: PAYOUT_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      // The claims land together or not at all.
      landed: async () => {
        for (const waiting of some) if (await stillWaits(waiting)) return false;
        return true;
      },
    });
  }

  // c3. The fill books of closes that lapsed or were replaced.
  async function fillBooks() {
    const books = await step("listing the fill books", () =>
      deps.listFillBooks()
    );
    if (!books) return;
    const now = nowSeconds(deps);
    stale = [];
    for (const { book } of books) {
      // A launched book holds the refunds: the last payout closes it.
      if (book.phase === FillPhase.Launched) continue;
      const token = await step("reading a token", () =>
        findBenchToken(deps.accounts, book.mint, programAddress)
      );
      if (token === undefined) return;
      if (!token) continue;
      const state = await step("reading a token", () =>
        readTokenState(deps.accounts, token.owner, programAddress)
      );
      if (state === undefined) return;
      if (!state) continue;
      if (
        book.closedAt !== state.closedAt ||
        (state.phase === SalePhase.Closed &&
          now >= state.closedAt + CLOSE_LAPSE)
      )
        stale.push({ owner: token.owner, book });
    }
    report.staleFillBooks = stale.length;
    say(`fill books: ${books.length} (stale ${stale.length})`);
    if (dryRun) return;

    let failedInARow = 0;
    for (const { owner, book } of stale) {
      if (!(await affords(LAMPORTS_PER_SIGNATURE))) break;
      const outcome = await sendSettleInstruction(
        () =>
          buildCloseStaleFillBookInstruction(
            {
              owner,
              mint: book.mint,
              closedAt: book.closedAt,
              benchPayer: payer,
            },
            programAddress
          ),
        async () =>
          (await readFillBook(
            deps.accounts,
            book.mint,
            book.closedAt,
            programAddress
          )) === null,
        ordersSize(book.capacity)
      );
      if (outcome === "landed") {
        report.fillBooksClosed++;
        failedInARow = 0;
        continue;
      }
      problems++;
      report.fillBookCloseFailures++;
      if (++failedInARow >= TICKET_CLOSE_FAILURE_LIMIT) {
        halt("closing stale fill books keeps failing");
        break;
      }
    }
    if (stale.length > 0)
      say(
        `fill book closes: closed ${report.fillBooksClosed}, failed ${report.fillBookCloseFailures}`
      );
  }

  /**
   * One small instruction of the job's own, sent by bench_payer without a
   * priority fee; "landed" once `landed` says so. `ordersBytes`: a stale
   * book's orders account, which its close loads.
   */
  async function sendSettleInstruction(
    build: () => Promise<Instruction>,
    landed: () => Promise<boolean>,
    ordersBytes = 0
  ): Promise<"landed" | "failed"> {
    return sendUpkeep({
      build: async () => [await build()],
      computeUnitLimit: 60_000,
      loadedAccountsDataSizeLimit:
        FILL_LOADED_ACCOUNTS_DATA_SIZE_BASE + ordersBytes,
      landed,
    });
  }

  /** One transaction of upkeep, bench_payer's alone, without a priority fee. */
  async function sendUpkeep(
    transaction: Omit<BenchTransaction, "instructions" | "signers"> & {
      build(): Promise<Instruction[]>;
    }
  ): Promise<"landed" | "failed"> {
    const { build, ...rest } = transaction;
    try {
      const sent = await sendBenchTransaction(
        { ...rest, instructions: await build(), signers: [] },
        deps.sender,
        sendOptions(deps)
      );
      return hasLanded(sent) ? "landed" : "failed";
    } catch {
      return "failed";
    }
  }

  // d. Bench's half of the fees of every live token, where it is worth a collection.
  async function collections() {
    // Forwarding what has collected (e.) needs none of these reads. So what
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

  // e. Bench's share of the fees, to the treasury.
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
    // The sales a run would launch have depositors to pay as well.
    const ticketsPerToken = [
      ...due.map((sale) => sale.depositors),
      ...unpaidPerToken,
    ];
    // Each launch's fill: its book's rent and its transactions, counted in
    // full even where the book is open already ("at most").
    let preparation = 0n;
    let largestPreparation = 0n;
    for (const sale of due) {
      const lamports = await step("reading the rent", () =>
        fillPreparationLamports(sale.depositors, deps.accounts)
      );
      if (lamports === undefined) return;
      preparation += lamports;
      if (lamports > largestPreparation) largestPreparation = lamports;
    }
    // The claims of waiting tokens, CLAIMS_PER_TRANSACTION of one token to
    // a transaction.
    let claimTransactions = 0;
    for (const ofMint of byMint(claimableTokens).values())
      claimTransactions += Math.ceil(ofMint.length / CLAIMS_PER_TRANSACTION);
    let cost =
      BigInt(due.length) * DLMM_LAUNCH_RESERVE_LAMPORTS +
      preparation +
      BigInt(
        dueTickets.length + claimable.length + stale.length + claimTransactions
      ) *
        LAMPORTS_PER_SIGNATURE +
      BigInt(collectable.length) * COLLECT_COST +
      (sweepDue ? LAMPORTS_PER_SIGNATURE : 0n);
    // A transaction's fee per batch: no token account's rent since H-11.
    for (const depositors of ticketsPerToken)
      cost +=
        BigInt(Math.ceil(depositors / PAYOUT_BATCH_SIZE)) *
        PAYOUT_BATCH_COST_LAMPORTS;
    report.estimatedLamports = cost;
    say(
      `cost: at most about ${formatSol(cost)} SOL; bench_payer holds ${formatSol(startBalance)} SOL`
    );
    // A launch also needs what it lends and its fill's preparation at hand.
    const covered =
      startBalance >= cost &&
      (due.length === 0 ||
        startBalance >= DLMM_LAUNCH_MIN_PAYER_LAMPORTS + largestPreparation);
    if (!covered) {
      problems++;
      say("bench_payer's balance doesn't cover it");
    }
  }

  await launches();
  if (!halted()) await payouts();
  if (!halted()) await tickets();
  if (!halted()) await refunds();
  if (!halted()) await claims();
  if (!halted()) await fillBooks();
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

export const SETTLE_SALES_USAGE = `Settles what the closes left unfinished: launches every closed sale and pays
out its depositors right after, pays out the depositors of every other live
token, closes the empty tickets whose approval has expired, and pays the
refunds and the tokens that wait where their depositor can take them now. Then
the fees: it collects Bench's half from every live token where that half has
reached 0.01 SOL (dlmm_collect_fees), and forwards Bench's share to the
treasury once 0.05 SOL has collected.

  npm run settle-sales -- --dry-run
  npm run settle-sales -- --run --max-sol <SOL>

  npm run settle-sales -- --run --max-sol <SOL> --go-ahead <mint>

  --dry-run          lists what a run would do and simulates each launch; sends nothing
  --run              does it, in that order
  --max-sol <SOL>    the most bench_payer may spend (required with --run)
  --go-ahead <mint>  with --run: once the reveal deadline has passed, that sale is
                     filled without the reveals of Bench's that didn't land, and
                     their orders are refunded in full. For a reveal that can
                     never land; may be given more than once

A reveal of Bench's that didn't land holds its sale's fill, after the deadline
too, and is said in a line marked [alert]: the next run sends it again.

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
  const goAhead: Address[] = [];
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
      case "--go-ahead": {
        const given = inline ?? args[++i];
        if (given === undefined || given.startsWith("--"))
          throw new SettleUsageError("--go-ahead needs a token's mint");
        if (!isAddress(given))
          throw new SettleUsageError(`Not a mint address: ${given}`);
        if (!goAhead.includes(given)) goAhead.push(given);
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
    if (goAhead.length > 0)
      throw new SettleUsageError("--go-ahead goes with --run");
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
  return {
    help: false,
    options:
      goAhead.length > 0
        ? { mode, maxLamports, goAhead }
        : { mode, maxLamports },
  };
}
