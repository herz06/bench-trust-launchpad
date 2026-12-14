import "server-only";
import { findFillBookAddress } from "./fill-chain";
import {
  createNoopSigner,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU64Decoder,
  type Address,
  type Instruction,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  getDlmmCreatePoolInstructionAsync,
  getDlmmLaunchInstruction,
  LAUNCH_PAYER_SEED,
  LAUNCH_SEED,
  LAUNCH_WSOL_SEED,
  PAYOUT_VAULT_SEED,
  PRESALE_DUST_LAMPORTS,
  SALE_VAULT_SEED,
  SalePhase,
  TOKEN_VAULT_SEED,
  type DlmmPool as DlmmPoolRecord,
  type DlmmSettings,
} from "../../generated/bench";
import { SEVERAL_PROGRAMS_LOADED_DATA_LIMIT } from "../chain/loaded-data";
import {
  decodeDlmmPool,
  decodeDlmmPositionArray,
  decodeDlmmTickArray,
  isDlmmConfigPoolOf,
  isDlmmPartnerlessLaunchPool,
  type DlmmPool,
  type DlmmTick,
  type DlmmTickArray,
} from "../dlmm/accounts";
import {
  findDlmmLaunchPoolAddress,
  findDlmmNftAccountAddress,
  findDlmmOracleAddress,
  findDlmmPoolAddress,
  findDlmmPositionAddress,
  findDlmmReserveAddress,
  findDlmmTickArrayAddress,
} from "../dlmm/addresses";
import {
  findBenchEventAuthorityAddress,
  findDlmmLaunchAddresses,
  findDlmmPoolCreatorAddress,
  findDlmmPoolRecordAddress,
  findDlmmPositionNftMintAddress,
  type DlmmPoolAccounts,
} from "../dlmm/bench-addresses";
import {
  BENCH_FEE_CLIFF_NUMERATOR,
  BENCH_FEE_EXPIRATION,
  BENCH_FEE_NUMBER_OF_PERIOD,
  BENCH_FEE_REDUCTION_FACTOR,
  decodeMarketCapScheduler,
} from "../dlmm/fee";
import {
  dlmmPresaleTokens,
  dlmmRangeTemplate,
  isDlmmLaunchLiquidity,
  type DlmmRangeTemplate,
} from "../dlmm/launch-template";
import { inspectBenchPool, slotLiquidity } from "../dlmm/pool";
import {
  ACTIVATION_MODE_BONDING_CURVE,
  ACTIVATION_MODE_OPEN,
  ACTIVATION_TYPE_TIMESTAMP,
  BASE_FEE_MARKET_CAP_LINEAR,
  COLLECT_FEE_ONLY_Y,
  DLMM_PRO_PROGRAM_ADDRESS,
} from "../dlmm/program";
import {
  isUsableTick,
  sqrtPriceAtTick,
  tickArrayIndexOf,
  topUsableTick,
} from "../dlmm/ticks";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { presaleFee } from "../launch-template";
import {
  readDlmmPoolRecord,
  readLaunchRecord,
  readTokenState,
} from "./launch-chain";
import type { AccountReader, ChainAccount } from "./token-chain";

/**
 * A launch on Meteora DLMM Pro, as Bench's server sends and reads it back
 * (docs/dlmm-pro.md, section 2, item 2; docs/creator-withdrawal-model.md,
 * Presale and launch 3 and Launch reliability). The launcher (launcher.ts)
 * sends it.
 *
 * A DLMM Pro launch is two instructions, both permissionless and both for a
 * sale the owner has closed:
 * - `dlmm_create_pool` creates the pool of the token and wrapped SOL through
 *   Bench's config, closed to everyone but the token state, opens the
 *   program's position from the floor to the top, puts the launch's guard
 *   into it (LAUNCH_GUARD_TOKENS of the supply: since DLMM Pro 0.2.0 a swap
 *   moves an empty pool's price for nothing, up to the top, where DLMM Pro
 *   opens the pool to everyone for good), and writes the token's DLMM Pro
 *   record (`["dlmm_pool", mint]`), which names every account of the pool
 *   from then on, and the config. It also creates the launch's wrapped-SOL
 *   account, which DLMM Pro's add names and the second step closes. The
 *   pool's address follows from the config and the two mints, and DLMM Pro
 *   creates a pool through the config only for its pool creator authority,
 *   the program's PDA, which nobody but the program signs for. (Before
 *   Bench had a config, its pools were launch pools: a token launched then
 *   keeps its launch pool, and its record names no config.)
 * - `dlmm_launch` takes the guard out again, puts the price back on the
 *   floor where a stranger's swap moved it since, puts the whole supply
 *   into the position (less what a stranger bought of the guard) and buys
 *   with the trusted sale, then sets the token live. What a stranger paid
 *   for tokens of the guard goes to the token's SOL vault, the owner's.
 * Bench sends both in one transaction where they fit in its 64 calls, and
 * one after the other where they don't. Untouched, the two make 57 calls
 * with a fill in front of the launch (37 and 19, and the fill). SOL sent
 * beforehand to the addresses DLMM Pro creates in the first step costs that
 * step a call more for each, or two where it is less than the account's
 * rent (DLMM Pro then creates the account in three calls): 45 calls with
 * every one of them funded above its rent, 55 below it. Either way the two
 * no longer fit one transaction, and go one after the other. SOL on the
 * addresses Bench's own program creates costs none: it creates an account
 * that already holds lamports in one call all the same. So the first step
 * alone makes 55 calls at the most, and fits. The second makes 19, and 25
 * at the most where a stranger traded in the pool between the two (the
 * guard out, two moves of the price, the supply in, the buy).
 *
 * Here: the two instructions with their budgets, how to tell the node's
 * "too many calls" from any other refusal, whether someone else has taken a
 * token's pool, and the read-back of a launched token. Nothing here sends or
 * signs.
 */

// ---------------------------------------------------------------- what a launch costs

/**
 * The budgets, stated in each version 1 message's config (on v1 an unset
 * limit means zero). Measured in LiteSVM with Bench's program against
 * mainnet's DLMM Pro build (docs/dlmm-pro.md, section 2, item 2): over 50
 * tokens and trusted sales from 0.001 to 10,000 SOL on 2026-11-24, in launch
 * pools; again on 2026-12-10 through Bench's config, where the pool's
 * creation makes ten calls fewer (tests/dlmm_launch.rs):
 * - both steps in one transaction: 324,341 to 374,418 compute units in a
 *   launch pool; 327,299 to 360,019 through the config, 348,072 with every
 *   address the launch creates funded above its rent;
 * - the pool's creation alone: 205,868 to 246,368 in a launch pool, and up
 *   to 281,299 with every address funded below its rent; 193,697 through the
 *   config, 207,770 with each funded above its rent and 220,740 below it;
 * - the launch alone: 122,062 to 143,973, whatever was sent beforehand
 *   (128,396 to 132,887 on 2026-12-10).
 * And on 2026-12-11 with the launch's guard, against DLMM Pro 0.2.0
 * (tests/dlmm_launch.rs, tests/dlmm_outsiders.rs):
 * - both steps in one transaction: 389,819 to 429,605;
 * - the pool's creation alone: 236,306, 263,749 with every address the
 *   launch creates funded above its rent and 285,926 below it;
 * - the launch alone: 153,440 to 160,545, and 214,682 at the most on a pool
 *   a stranger traded in between the two steps.
 * The figures move with each token's addresses, by 1,500 for each address
 * search that takes one try more.
 */
export const DLMM_LAUNCH_COMPUTE_UNIT_LIMIT = 600_000;
export const DLMM_CREATE_POOL_COMPUTE_UNIT_LIMIT = 400_000;
export const DLMM_SECOND_STEP_COMPUTE_UNIT_LIMIT = 300_000;
/**
 * Either step loads DLMM Pro, Bench's program, Token-2022, SPL Token and the
 * Memo program (../chain/loaded-data.ts).
 */
export const DLMM_LAUNCH_LOADED_ACCOUNTS_DATA_SIZE_LIMIT =
  SEVERAL_PROGRAMS_LOADED_DATA_LIMIT;
/**
 * What the payer lends the first step for DLMM Pro's nine new accounts:
 * about 0.026 SOL of rent, a byte's rent more or less with the length of the
 * pool's address, which DLMM Pro writes into the name of the position's NFT.
 * The instruction gives back whatever isn't used, whatever its size. (The
 * rent of the launch's wrapped-SOL account, 0.00204 SOL, isn't part of it:
 * the first step's payer pays it, and the second step's gets it back.)
 */
export const DLMM_LAUNCH_RENT_BUDGET_LAMPORTS = 50_000_000n;

/**
 * What a DLMM Pro launch costs its payer once the unused budget is back: the
 * rent of DLMM Pro's accounts, the token's DLMM Pro record, the launch record
 * and the payout vault. 0.0340 SOL in the program's tests; the payout
 * vault's rent comes back when the payouts complete. Rounded up.
 */
export const DLMM_LAUNCH_COST_LAMPORTS = 35_000_000n;

/**
 * What bench_payer must hold before a DLMM Pro launch is sent: what it costs,
 * and the 0.05 SOL it lends for DLMM Pro's rent, which the same instruction
 * gives back. Beside its fee the first step needs 0.0558 SOL at its peak:
 * the budget, the token's record (0.0038 SOL) and the launch's wrapped-SOL
 * account (0.0020 SOL). With the highest priority fee on both
 * transactions a launch can have sent by then, that stays under 0.06 SOL, so
 * this also covers the fees and leaves the payer's own account rent-exempt.
 * The close relay asks for it too (close-sale-relay.ts).
 */
export const DLMM_LAUNCH_MIN_PAYER_LAMPORTS =
  DLMM_LAUNCH_RENT_BUDGET_LAMPORTS + DLMM_LAUNCH_COST_LAMPORTS;

// ---------------------------------------------------------------- the two instructions

const key = (value: Address): ReadonlyUint8Array =>
  getAddressEncoder().encode(value);

/** One of Bench's own accounts of a token, `[seed, mint]`. */
async function ofMint(
  seed: ReadonlyUint8Array,
  mint: Address,
  programAddress: Address
): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress,
    seeds: [seed, key(mint)],
  });
  return found;
}

/**
 * `dlmm_create_pool` for `owner`'s token `mint`, paid by `payer` (any fee
 * payer: the step is permissionless). The pool is the pool of the token and
 * wrapped SOL through Bench's config, as the settings name it
 * (`poolConfig`; the program refuses the step while none is set), and its
 * tick arrays are the template's: every account follows from the mint and
 * the settings. The program builds every parameter of the pool itself;
 * `rentBudget` is all it takes, lent for DLMM Pro's new accounts and given
 * back.
 */
export async function buildDlmmCreatePoolInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    settings: Pick<
      DlmmSettings,
      "floorArrayIndex" | "topArrayIndex" | "poolConfig"
    >;
    rentBudget?: bigint;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const a = await findDlmmLaunchAddresses(
    {
      mint: input.mint,
      owner: input.owner,
      floorArrayIndex: input.settings.floorArrayIndex,
      topArrayIndex: input.settings.topArrayIndex,
      config: input.settings.poolConfig,
    },
    programAddress
  );
  return await getDlmmCreatePoolInstructionAsync(
    {
      payer: createNoopSigner(input.payer),
      dlmmConfig: a.dlmmConfig,
      tokenState: a.tokenState,
      dlmmPool: a.dlmmPoolRecord,
      mint: input.mint,
      launchPayer: a.launchPayer,
      poolCreator: a.poolCreator,
      tokenVault: a.tokenVault,
      positionNftMint: a.positionNftMint,
      positionNftAccount: a.positionNftAccount,
      position: a.position,
      pool: a.pool,
      oracle: a.oracle,
      reserveX: a.reserveX,
      reserveY: a.reserveY,
      tickArrayLower: a.tickArrayLower,
      tickArrayUpper: a.tickArrayUpper,
      // The launch's wrapped-SOL account: the step creates it, empty, for
      // the guard it leaves in the pool, and the second step closes it.
      launchWsol: a.launchWsol,
      // The program writes its event by calling itself (emit_cpi!).
      eventAuthority: a.eventAuthority,
      program: programAddress,
      rentBudget: input.rentBudget ?? DLMM_LAUNCH_RENT_BUDGET_LAMPORTS,
    },
    { programAddress }
  );
}

/**
 * `dlmm_launch` for `owner`'s token `mint`, paid by `payer`. `pool` names the
 * pool's accounts: once the first step has run, the ones the token's DLMM
 * Pro record names (`dlmmPoolAccountsOf`), because a pool keeps the template
 * it was created with, whatever the settings say today; sent together with
 * the first step, the ones that step will create
 * (`findDlmmLaunchAddresses`). The pool's bitmap extension is named always:
 * the program passes it on to DLMM Pro only where the pool says it exists.
 * The instruction takes no argument.
 */
export async function buildDlmmLaunchInstruction(
  input: {
    payer: Address;
    owner: Address;
    mint: Address;
    /** The close the sale is in: its fill book holds the total the launch buys with. */
    closedAt: bigint;
    pool: DlmmPoolAccounts;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Instruction> {
  const [
    [tokenState],
    dlmmPool,
    launchRecord,
    tokenVault,
    saleVault,
    payoutVault,
    launchPayer,
    launchWsol,
    eventAuthority,
    fillBook,
  ] = await Promise.all([
    findTokenStatePda({ owner: input.owner }, { programAddress }),
    findDlmmPoolRecordAddress(input.mint, programAddress),
    ofMint(LAUNCH_SEED, input.mint, programAddress),
    ofMint(TOKEN_VAULT_SEED, input.mint, programAddress),
    ofMint(SALE_VAULT_SEED, input.mint, programAddress),
    ofMint(PAYOUT_VAULT_SEED, input.mint, programAddress),
    ofMint(LAUNCH_PAYER_SEED, input.mint, programAddress),
    ofMint(LAUNCH_WSOL_SEED, input.mint, programAddress),
    findBenchEventAuthorityAddress(programAddress),
    findFillBookAddress(input.mint, input.closedAt, programAddress),
  ]);
  const { pool } = input;
  return getDlmmLaunchInstruction(
    {
      payer: createNoopSigner(input.payer),
      tokenState,
      dlmmPool,
      launchRecord,
      mint: input.mint,
      tokenVault,
      saleVault,
      payoutVault,
      launchPayer,
      launchWsol,
      pool: pool.pool,
      oracle: pool.oracle,
      reserveX: pool.reserveX,
      reserveY: pool.reserveY,
      position: pool.position,
      positionNftAccount: pool.positionNftAccount,
      tickArrayLower: pool.tickArrayLower,
      tickArrayUpper: pool.tickArrayUpper,
      bitmapExtension: pool.bitmapExtension,
      fillBook,
      eventAuthority,
      program: programAddress,
    },
    { programAddress }
  );
}

/**
 * Whether a node's error is "this transaction made more than its 64 calls"
 * at the instruction `index`: `{ InstructionError: [index,
 * "MaxInstructionTraceLengthExceeded"] }`. When both steps go in one
 * transaction (version 1: no compute-budget instructions in front), index 1
 * is the launch: the pool's creation fitted, and the launch alone will fit
 * after it. Index 0 is the pool's creation, there and where it is sent
 * alone: it makes too many calls by itself, and no way of sending it helps.
 * Any other error, at any index, means something else is wrong. The index
 * is compared as a number: a client may decode it as a bigint.
 */
export function isTraceLimitAt(err: unknown, index: number): boolean {
  if (typeof err !== "object" || err === null || !("InstructionError" in err))
    return false;
  const failure = (err as { InstructionError: unknown }).InstructionError;
  return (
    Array.isArray(failure) &&
    failure.length === 2 &&
    (typeof failure[0] === "number" || typeof failure[0] === "bigint") &&
    Number(failure[0]) === index &&
    failure[1] === "MaxInstructionTraceLengthExceeded"
  );
}

// ---------------------------------------------------------------- what has become of the first step

/** The System Program, which owns an address that holds lamports and nothing else. */
const SYSTEM_PROGRAM_ADDRESS = "11111111111111111111111111111111" as Address;

/**
 * What has become of the first step of a token's launch:
 * - `ran`: the token has its DLMM Pro record, written by the first step,
 *   sent by Bench or by anyone;
 * - `pool-taken`: it has none, and the address of its pool through Bench's
 *   config is taken all the same: an account lives there that DLMM Pro
 *   can't create a pool in, because the System Program doesn't own it or it
 *   has data (DLMM Pro's own account, once a pool is created there).
 *   Lamports alone don't take an address: DLMM Pro creates its accounts
 *   whatever they already hold;
 * - `due`: neither.
 */
export type DlmmFirstStep =
  | { status: "ran"; record: DlmmPoolRecord }
  | { status: "pool-taken" }
  | { status: "due" };

/**
 * Reads what has become of the first step of `mint`'s launch
 * (DlmmFirstStep), at "confirmed". `config` is Bench's config as its DLMM
 * Pro settings name it, which says where the token's pool goes; null while
 * none is set, and then only the record is read: no first step can run, and
 * none has run unless the record says so.
 *
 * A token whose pool's address is taken can't launch through that config:
 * its first step fails every time, with the System Program's "already in
 * use". DLMM Pro creates a pool through Bench's config only for the
 * program's PDA, which signs only in a first step that writes the record
 * too, so nobody else can take a token's pool unless Meteora ever drops
 * that rule.
 *
 * The record and the pool's address come from one request. The first step
 * writes the record in the transaction that creates the pool, and anyone
 * may send it: two requests could show the pool of a first step that landed
 * between them without its record. RPC errors throw.
 */
export async function readDlmmFirstStep(
  reader: Pick<AccountReader, "getAccounts">,
  mint: Address,
  config: Address | null,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmFirstStep> {
  const [recordAccount = null, poolAccount = null] = await reader.getAccounts([
    await findDlmmPoolRecordAddress(mint, programAddress),
    ...(config
      ? [
          await findDlmmPoolAddress({
            config,
            mintA: mint,
            mintB: WSOL_MINT_ADDRESS,
          }),
        ]
      : []),
  ]);
  // The record as every reader takes it (launch-chain.ts), from the account
  // this request brought.
  const record = await readDlmmPoolRecord(
    { getAccount: async () => recordAccount },
    mint,
    programAddress
  );
  if (record) return { status: "ran", record };
  return poolAccount !== null &&
    (poolAccount.owner !== SYSTEM_PROGRAM_ADDRESS ||
      poolAccount.data.length > 0)
    ? { status: "pool-taken" }
    : { status: "due" };
}

// ---------------------------------------------------------------- the read-back

/** An address of all zeroes: how DLMM Pro writes "nobody". */
const NOBODY = "11111111111111111111111111111111" as Address;

/**
 * The read-back's checks of a DLMM Pro launch, by name. The template is the
 * one the token's pool was created with, worked out from its DLMM Pro record
 * (its floor tick and tick spacing), never from today's settings.
 * - `token-live`: the owner's token state is this mint's, and live;
 * - `launch-record`: the record names the mint, DLMM Pro, and the pool and
 *   position of the token's DLMM Pro record, with the same position NFT; no
 *   restart owed;
 * - `dlmm-record`: the token's DLMM Pro record is the program's, for this
 *   mint, and names the pool of the token and wrapped SOL through the config
 *   it names (the pair's launch pool where it names none: a token launched
 *   before Bench had a config), the accounts that follow from that pool and
 *   the NFT (the reserves, the oracle, the position and the NFT's account,
 *   the tick arrays of its floor and its top), a floor the pool can use, the
 *   highest usable tick as its top, and DLMM Pro's own price for the floor;
 * - `pool`: the pool reads as a Bench pool, with both tick arrays and the
 *   position, in the app's own reader (dlmm/pool.ts), the one every page uses;
 * - `pool-creator`: the token state created it, through a config that names
 *   the program's PDA as its partner with no share (so Meteora's part of
 *   each fee is a tenth, none of it a partner's); where the record names no
 *   config, as a launch pool with no partner (a fifth);
 * - `pool-closed`: closed to everyone but the token state, nobody named for
 *   swaps, swaps open from the start, the rest only at the template's target,
 *   not reached;
 * - `pool-fee`: Bench's fee schedule with the template's step, in SOL only,
 *   counted in seconds, no fee for volatility;
 * - `pool-range`: from the floor's price, in the template's tick spacing,
 *   from the floor tick to the top tick;
 * - `pool-liquidity`: the range holds a launch's liquidity
 *   (`isDlmmLaunchLiquidity`: the template's, or as much less as the
 *   launch's guard can cost), the same at its two ticks;
 * - `position`: DLMM Pro's position, this pool's, under the program's NFT
 *   mint `["dlmm_position_nft_mint", mint]`;
 * - `position-liquidity`: its first range is the floor to the top and holds
 *   a launch's liquidity, none of it locked or vesting, and no other range
 *   holds any (the pull and the claims read the first);
 * - `position-nft`: its NFT is held for the token state;
 * - `tokens-bought`: the presale bought exactly what the curve gives at the
 *   liquidity the launch left in the position (the template's where the
 *   position holds no launch's);
 * - `pool-presale`: the position holds the presale, less the pool's fee on
 *   it and the 10 lamports the program tolerates, worked out from the curve
 *   at the pool's price and that liquidity.
 */
export type DlmmLaunchCheck =
  | "token-live"
  | "launch-record"
  | "dlmm-record"
  | "pool"
  | "pool-creator"
  | "pool-closed"
  | "pool-fee"
  | "pool-range"
  | "pool-liquidity"
  | "position"
  | "position-liquidity"
  | "position-nft"
  | "tokens-bought"
  | "pool-presale";

/** Which checks failed; names of checks only, no address. */
export type VerifyDlmmLaunchResult =
  { ok: true } | { ok: false; failed: DlmmLaunchCheck[] };

/** `account`'s data decoded, if DLMM Pro owns it and it decodes; else null. */
function dlmmDecoded<T>(
  account: ChainAccount | null,
  decode: (data: Uint8Array) => T
): T | null {
  if (!account || account.owner !== DLMM_PRO_PROGRAM_ADDRESS) return null;
  try {
    return decode(account.data);
  } catch {
    return null;
  }
}

/** A token account's program, mint, owner and amount: the same first 72 bytes in SPL Token and Token-2022. */
function tokenAccountOf(account: ChainAccount | null) {
  if (!account || account.data.length < 72) return null;
  const at = (offset: number) =>
    getAddressDecoder().decode(account.data.subarray(offset, offset + 32));
  return {
    program: account.owner,
    mint: at(0),
    owner: at(32),
    amount: getU64Decoder().decode(account.data, 64),
  };
}

/** The tick `tickId` in `array`, if that is the tick array `index` of `pool`; else null. */
function tickOf(
  array: DlmmTickArray | null,
  pool: Address,
  index: number,
  tickId: number
): DlmmTick | null {
  if (!array || array.pool !== pool || array.tickIndex !== index) return null;
  return array.ticks.find((tick) => tick.tickId === tickId) ?? null;
}

/** The template a token's pool was created with, from its DLMM Pro record; null for a record no pool could have. */
function templateOf(record: DlmmPoolRecord | null): DlmmRangeTemplate | null {
  if (!record) return null;
  try {
    return dlmmRangeTemplate(record.floorTick, record.tickSpacing);
  } catch {
    return null;
  }
}

/**
 * The record names a floor a pool can use, the highest usable tick and DLMM
 * Pro's price of the floor, the pool of the token and wrapped SOL through
 * the config it names (the one pool the program creates for a token: its
 * address follows from the config and the mint; the pair's launch pool
 * where the record names no config), and the accounts that follow from that
 * pool and the NFT.
 */
async function recordHoldsTogether(
  record: DlmmPoolRecord,
  mint: Address,
  tokenState: Address,
  positionNftMint: Address
): Promise<boolean> {
  try {
    if (
      !isUsableTick(record.floorTick, record.tickSpacing) ||
      record.topTick !== topUsableTick(record.tickSpacing) ||
      record.floorTick >= record.topTick ||
      record.floorSqrtPrice !== sqrtPriceAtTick(record.floorTick) ||
      record.pool !==
        (record.config === NOBODY
          ? await findDlmmLaunchPoolAddress({
              mintA: mint,
              mintB: WSOL_MINT_ADDRESS,
            })
          : await findDlmmPoolAddress({
              config: record.config,
              mintA: mint,
              mintB: WSOL_MINT_ADDRESS,
            }))
    )
      return false;
    const [reserveX, reserveY, oracle, position, nftAccount, lower, upper] =
      await Promise.all([
        findDlmmReserveAddress({ mint, pool: record.pool }),
        findDlmmReserveAddress({ mint: WSOL_MINT_ADDRESS, pool: record.pool }),
        findDlmmOracleAddress(record.pool),
        findDlmmPositionAddress(positionNftMint),
        findDlmmNftAccountAddress({
          nftMint: positionNftMint,
          owner: tokenState,
        }),
        findDlmmTickArrayAddress(
          record.pool,
          tickArrayIndexOf(record.floorTick, record.tickSpacing)
        ),
        findDlmmTickArrayAddress(
          record.pool,
          tickArrayIndexOf(record.topTick, record.tickSpacing)
        ),
      ]);
    return (
      record.reserveX === reserveX &&
      record.reserveY === reserveY &&
      record.oracle === oracle &&
      record.position === position &&
      record.positionNftAccount === nftAccount &&
      record.tickArrayLower === lower &&
      record.tickArrayUpper === upper
    );
  } catch {
    // A tick or a spacing outside DLMM Pro's grid.
    return false;
  }
}

/** Bench's fee schedule with the template's step, in SOL, counted in seconds, without a fee for volatility. */
function hasBenchFee(pool: DlmmPool, step: number): boolean {
  const { baseFee, dynamicFee } = pool.feeConfig;
  if (
    baseFee.baseFeeMode !== BASE_FEE_MARKET_CAP_LINEAR ||
    dynamicFee.initialized !== 0 ||
    pool.collectFeeMode !== COLLECT_FEE_ONLY_Y ||
    pool.activationType !== ACTIVATION_TYPE_TIMESTAMP ||
    // The bytes after the schedule's fields.
    baseFee.data.subarray(26).some((byte) => byte !== 0)
  )
    return false;
  const fee = decodeMarketCapScheduler(baseFee.data);
  return (
    fee.cliffFeeNumerator === BENCH_FEE_CLIFF_NUMERATOR &&
    fee.reductionFactor === BENCH_FEE_REDUCTION_FACTOR &&
    fee.numberOfPeriod === BENCH_FEE_NUMBER_OF_PERIOD &&
    fee.schedulerExpirationDuration === BENCH_FEE_EXPIRATION &&
    fee.sqrtPriceStepBps === step
  );
}

/** Closed to everyone but the token state until the template's target, which no swap has reached. */
function isClosedTo(
  pool: DlmmPool,
  tokenState: Address,
  target: bigint
): boolean {
  const access = pool.activation;
  if (!access) return false;
  const [first, second] = access.activations;
  return (
    access.whitelistedSwap === NOBODY &&
    access.whitelistedAddLiquidity === tokenState &&
    access.whitelistedRemoveLiquidity === tokenState &&
    first.activationMode === ACTIVATION_MODE_OPEN &&
    first.data.every((byte) => byte === 0) &&
    second.activationMode === ACTIVATION_MODE_BONDING_CURVE &&
    // The first slot is open, so the target is the second's.
    access.target !== null &&
    !access.target.reached &&
    access.target.increaseBps === target
  );
}

/**
 * The SOL a range of `liquidity` holds at `sqrtPrice`, in lamports:
 * `liquidity * (price - floor) / 2^64`, rounded down, nothing at or below
 * the floor and the whole range at or above the top. It is
 * dlmm/numbers.ts's `positionLamports`, worked out from the template, the
 * launch's liquidity and the pool's price alone, so that it holds whatever
 * else is wrong with the pool. The pool's own SOL account isn't used: SOL
 * sent to it beforehand sits there, counted by nobody.
 */
function rangeLamports(
  template: DlmmRangeTemplate,
  liquidity: bigint,
  sqrtPrice: bigint
): bigint {
  if (sqrtPrice <= template.floorSqrtPrice) return 0n;
  const price =
    sqrtPrice < template.topSqrtPrice ? sqrtPrice : template.topSqrtPrice;
  return (liquidity * (price - template.floorSqrtPrice)) >> 64n;
}

/**
 * The read-back of a DLMM Pro launch, from the chain's state at "confirmed":
 * the token state, the launch record, the token's DLMM Pro record, and the
 * pool, its two tick arrays, the position and its NFT's account as that
 * record names them (one request for the five). Every check is made, each
 * from what it reads alone; the result names those that failed (see
 * DlmmLaunchCheck). An account that's missing fails each check that reads
 * it, and without the token's DLMM Pro record there is no template, and no
 * pool, to compare anything with.
 *
 * It's the launch that is checked, so it belongs right after one. Trades
 * don't disturb it: the price isn't compared (a buy may land first), and a
 * buy only adds to the position's SOL, while nobody holds tokens to sell
 * before the payouts. The SOL is worked out from the curve at the pool's
 * price, never read from the pool's SOL account.
 *
 * RPC errors throw.
 */
export async function verifyDlmmLaunch(
  reader: AccountReader,
  expected: { owner: Address; mint: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<VerifyDlmmLaunchResult> {
  const [tokenState] = await findTokenStatePda(
    { owner: expected.owner },
    { programAddress }
  );
  const positionNftMint = await findDlmmPositionNftMintAddress(
    expected.mint,
    programAddress
  );
  const poolCreator = await findDlmmPoolCreatorAddress(programAddress);

  const state = await readTokenState(reader, expected.owner, programAddress);
  const record = await readLaunchRecord(reader, expected.mint, programAddress);
  const dlmm = await readDlmmPoolRecord(reader, expected.mint, programAddress);
  const read: (ChainAccount | null)[] = dlmm
    ? await reader.getAccounts([
        dlmm.pool,
        dlmm.tickArrayLower,
        dlmm.tickArrayUpper,
        dlmm.position,
        dlmm.positionNftAccount,
      ])
    : [];
  const [
    poolAccount = null,
    lowerAccount = null,
    upperAccount = null,
    positionAccount = null,
    nftAccount = null,
  ] = read;

  const template = templateOf(dlmm);
  const pool = dlmmDecoded(poolAccount, decodeDlmmPool);
  const lower = dlmmDecoded(lowerAccount, decodeDlmmTickArray);
  const upper = dlmmDecoded(upperAccount, decodeDlmmTickArray);
  const position = dlmmDecoded(positionAccount, decodeDlmmPositionArray);
  const nft = tokenAccountOf(nftAccount);
  const floorTick =
    dlmm && template
      ? tickOf(
          lower,
          dlmm.pool,
          template.floorTickArrayIndex,
          template.floorTick
        )
      : null;
  const topTick =
    dlmm && template
      ? tickOf(upper, dlmm.pool, template.topTickArrayIndex, template.topTick)
      : null;

  const live =
    state !== null &&
    state.owner === expected.owner &&
    state.mint === expected.mint &&
    state.phase === SalePhase.Live;
  // What the launch bought with: the fill's total, which the launch record
  // keeps (step 15); a record from before it holds 0, and its launch bought
  // with the whole sale, which the close froze.
  const presale = live
    ? record && record.filledTotal > 0n
      ? record.filledTotal
      : state.presaleTotal
    : null;
  // The pull and the claims read the position's first range.
  const [first, ...others] = position?.slots ?? [];
  // The liquidity the launch left: the position's, where it holds a
  // launch's; else the template's, so that what the record and the pool's
  // price say is still compared with something.
  const launched =
    template === null
      ? null
      : first !== undefined &&
          isDlmmLaunchLiquidity(template, first.unlockedLiquidity)
        ? first.unlockedLiquidity
        : template.launchLiquidity;

  const checks: Record<DlmmLaunchCheck, boolean> = {
    "token-live": live,
    "launch-record":
      record !== null &&
      dlmm !== null &&
      record.mint === expected.mint &&
      record.amm === AMM_DLMM_PRO &&
      record.pool === dlmm.pool &&
      record.position === dlmm.position &&
      record.positionNftMintBump === dlmm.positionNftMintBump &&
      !record.restartPending,
    "dlmm-record":
      dlmm !== null &&
      (await recordHoldsTogether(
        dlmm,
        expected.mint,
        tokenState,
        positionNftMint
      )),
    pool:
      dlmm !== null &&
      inspectBenchPool({
        address: dlmm.pool,
        mint: expected.mint,
        pool: poolAccount,
        floorTickArray: lowerAccount,
        topTickArray: upperAccount,
        position: positionAccount,
      }).pool !== null,
    "pool-creator":
      pool !== null &&
      dlmm !== null &&
      pool.creator === tokenState &&
      (dlmm.config === NOBODY
        ? isDlmmPartnerlessLaunchPool(pool)
        : isDlmmConfigPoolOf(pool, poolCreator)),
    "pool-closed":
      pool !== null &&
      template !== null &&
      isClosedTo(pool, tokenState, template.targetIncreaseBps),
    "pool-fee":
      pool !== null &&
      template !== null &&
      hasBenchFee(pool, template.feeSqrtPriceStepBps),
    "pool-range":
      pool !== null &&
      template !== null &&
      pool.initSqrtPrice === template.floorSqrtPrice &&
      pool.tickSpacing === template.tickSpacing &&
      floorTick?.sqrtPrice === template.floorSqrtPrice &&
      topTick?.sqrtPrice === template.topSqrtPrice,
    "pool-liquidity":
      template !== null &&
      floorTick !== null &&
      topTick !== null &&
      isDlmmLaunchLiquidity(template, floorTick.liquidityGross) &&
      floorTick.liquidityNet === floorTick.liquidityGross &&
      topTick.liquidityGross === floorTick.liquidityGross &&
      topTick.liquidityNet === -floorTick.liquidityGross,
    position:
      dlmm !== null &&
      position !== null &&
      position.pool === dlmm.pool &&
      position.nftMint === positionNftMint,
    "position-liquidity":
      template !== null &&
      first !== undefined &&
      first.tickLowerId === template.floorTick &&
      first.tickUpperId === template.topTick &&
      isDlmmLaunchLiquidity(template, first.unlockedLiquidity) &&
      first.permanentLockedLiquidity === 0n &&
      first.vestingLiquidity === 0n &&
      others.every((slot) => slotLiquidity(slot) === 0n),
    "position-nft":
      nft !== null &&
      nft.program === TOKEN_2022_PROGRAM_ADDRESS &&
      nft.mint === positionNftMint &&
      nft.owner === tokenState &&
      nft.amount === 1n,
    "tokens-bought":
      record !== null &&
      template !== null &&
      launched !== null &&
      presale !== null &&
      record.tokensBought ===
        dlmmPresaleTokens(
          {
            floorSqrtPrice: template.floorSqrtPrice,
            launchLiquidity: launched,
          },
          presale
        ),
    "pool-presale":
      pool !== null &&
      template !== null &&
      launched !== null &&
      presale !== null &&
      presale > 0n &&
      rangeLamports(template, launched, pool.sqrtPrice) +
        1n +
        PRESALE_DUST_LAMPORTS >=
        presale - presaleFee(presale),
  };
  const failed = (Object.keys(checks) as DlmmLaunchCheck[]).filter(
    (name) => !checks[name]
  );
  return failed.length === 0 ? { ok: true } : { ok: false, failed };
}
