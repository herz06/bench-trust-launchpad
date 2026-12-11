/**
 * Meteora DLMM Pro as Bench's app names it: the program, the tags of the
 * accounts, the instruction and the event the app reads or sends, its
 * constants and its errors.
 *
 * Everything here is copied from DLMM Pro's interface file
 * (anchor/idls/dlmm_pro.json, the one inside
 * @meteora-ag/dlmm-pro-sdk 0.2.0-rc.0) or from that SDK's own constants, and
 * program.test.ts holds every value against the file and against what the
 * SDK said (sdk-parity.vectors.json). Nothing is from memory.
 *
 * Written by hand, where Bench's own program has a generated client
 * (app/generated/bench): Codama can't generate one from this interface file.
 * - `initialize_reward` derives its reward vault from an argument it calls
 *   `reward_index`, and the instruction's argument is named `index`.
 * - With that put right, the renderer writes the u128 constant
 *   `MAX_SQRT_PRICE` through a floating-point number, which isn't code.
 * So only what the app needs is here and in accounts.ts and swap.ts: the
 * one instruction it sends, four accounts and one event. Of the instruction
 * that creates a token's pool, which Bench's program sends, there is its
 * tag and the first seed of the pool's address.
 *
 * No server-only code: it runs in a browser.
 */
import { address, type Address, type ReadonlyUint8Array } from "@solana/kit";

/** Meteora DLMM Pro: the same address on mainnet and devnet. */
export const DLMM_PRO_PROGRAM_ADDRESS = address(
  "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n"
);
/** DLMM Pro's pool authority, `["pool_auth"]`: the same for every pool. */
export const DLMM_POOL_AUTHORITY_ADDRESS = address(
  "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru"
);
/**
 * DLMM Pro's event authority, Anchor's `["__event_authority"]`: every
 * instruction that reports an event names it. The interface file doesn't
 * say it; addresses.ts derives it, and its test holds this to that and to
 * the account the SDK's own swap names.
 */
export const DLMM_EVENT_AUTHORITY_ADDRESS = address(
  "6D8NF9HL6eTrheURXz9fLvrL1L7Uzfy5JAA2bCAUEN13"
);
/** The Memo program, which DLMM Pro's swap names. */
export const MEMO_PROGRAM_ADDRESS = address(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);

const tag = (...bytes: number[]): ReadonlyUint8Array => new Uint8Array(bytes);

/** The first 8 bytes of each account the app reads. */
export const POOL_DISCRIMINATOR = tag(241, 154, 109, 4, 17, 177, 109, 188);
export const POSITION_ARRAY_DISCRIMINATOR = tag(
  191,
  127,
  182,
  83,
  240,
  21,
  253,
  160
);
export const TICK_ARRAY_DISCRIMINATOR = tag(69, 97, 189, 190, 110, 7, 66, 187);
export const DYNAMIC_CONFIG_DISCRIMINATOR = tag(
  27,
  6,
  225,
  85,
  179,
  188,
  16,
  62
);
/** The first 8 bytes of `swap`'s data. */
export const SWAP_DISCRIMINATOR = tag(248, 198, 158, 145, 225, 117, 135, 200);
/**
 * The first 8 bytes of `swap_partial_fill`'s data (DLMM Pro 0.2.0): a swap
 * that takes what the pool can fill, up to a tick the caller may name, and
 * hands back the rest. It names the same accounts as `swap`. With no limit
 * it refuses one that fills nothing (`NothingFilled`); with a limit it can
 * fill nothing and still move the price to the limit, where no liquidity
 * lies on the way (a free move, reported as `EvtPoolUpdate`).
 */
export const SWAP_PARTIAL_FILL_DISCRIMINATOR = tag(
  139,
  73,
  134,
  66,
  95,
  129,
  56,
  200
);
/**
 * The first 8 bytes of `initialize_launch_pool`'s data: the instruction
 * that creates a pair's launch pool. Bench's program sent it for each token
 * until it had a config of its own (the tokens launched before 2026-12-10);
 * the app doesn't send it.
 */
export const INITIALIZE_LAUNCH_POOL_DISCRIMINATOR = tag(
  93,
  7,
  113,
  208,
  205,
  146,
  140,
  86
);
/**
 * The first 8 bytes of `initialize_pool_with_dynamic_config`'s data: the
 * instruction that creates a pool through a dynamic config. Bench's program
 * sends it for each token through Bench's config, inside its own
 * `dlmm_create_pool`; the app doesn't send it.
 */
export const INITIALIZE_POOL_WITH_DYNAMIC_CONFIG_DISCRIMINATOR = tag(
  149,
  82,
  72,
  197,
  253,
  252,
  68,
  15
);
/**
 * The first seed of a launch pool's address, before the pair's two mints
 * (addresses.ts: findDlmmLaunchPoolAddress). The SDK has it as
 * `LAUNCH_POOL_PREFIX` and doesn't export it, so the vectors' script holds
 * this text to the SDK's own `deriveLaunchPool` and writes it down.
 */
export const DLMM_LAUNCH_POOL_SEED = "l_pool";
/** The 8 bytes that mark a swap's event, `EvtSwap`. */
export const EVT_SWAP_DISCRIMINATOR = tag(27, 60, 21, 213, 138, 170, 187, 147);
/**
 * The 8 bytes that mark `EvtPoolUpdate` (DLMM Pro 0.2.0): a partial-fill
 * swap that moved a pool's price without trading, where no liquidity lay
 * between the price and the swap's limit.
 */
export const EVT_POOL_UPDATE_DISCRIMINATOR = tag(
  19,
  121,
  132,
  0,
  53,
  43,
  8,
  53
);
/**
 * The 8 bytes that begin Meteora's switch over the whole of DLMM Pro, its
 * `CircuitBreaker` account at the pool authority (DLMM Pro 0.2.0;
 * circuit-breaker.ts).
 */
export const CIRCUIT_BREAKER_DISCRIMINATOR = tag(
  123,
  141,
  226,
  182,
  3,
  205,
  19,
  253
);
/**
 * Anchor's tag in front of an event that a program reports by calling
 * itself (anchor-lang's `EVENT_IX_TAG_LE`): the first 8 bytes of
 * sha256("anchor:event"), last byte first.
 */
export const EVENT_TAG = tag(228, 69, 165, 46, 81, 203, 154, 29);

/** A fee is written as parts in 10^9: 15,000,000 is 1.5%. */
export const FEE_DENOMINATOR = 1_000_000_000n;
/** No pool charges more, whatever its schedule says: 99%. */
export const MAX_FEE_NUMERATOR = 990_000_000n;
export const MAX_BASIS_POINT = 10_000n;
/** Meteora's cut of a trading fee: 10%, and 20% in a launch pool. */
export const MM_PROTOCOL_FEE_BPS = 1_000n;
export const MM_LAUNCH_POOL_PROTOCOL_FEE_BPS = 2_000n;
/** The referral account's part of Meteora's cut: 20%. */
export const HOST_FEE_BPS = 2_000n;
/** Meteora's cut of the fee on what a limit order fills for: half. */
export const LIMIT_ORDER_PROTOCOL_FEE_BPS = 5_000n;

/** The price grid's ends: no tick is lower or higher. */
export const MIN_TICK = -443_636;
export const MAX_TICK = 443_636;
/** The sqrt prices of those two ticks (Q64.64). */
export const MIN_SQRT_PRICE = 4_295_048_016n;
export const MAX_SQRT_PRICE = 79_226_673_515_401_279_992_447_579_055n;
/** A pool's ticks are multiples of its tick spacing, which is at most this. */
export const MAX_TICK_SPACING = 256;
/** A tick array covers this many usable ticks. */
export const TICKS_PER_ARRAY = 128;
/** A pool's own bitmap covers tick arrays -512 to 511. */
export const BITMAP_SIZE = 512;

/**
 * `pool_type`: how the pool was created (the SDK's `PoolType`): through a
 * static config, through a dynamic config, or as the pair's launch pool,
 * which needs no config.
 */
export const POOL_TYPE_STATIC = 0;
export const POOL_TYPE_DYNAMIC = 1;
export const POOL_TYPE_LAUNCH = 2;
/** `collect_fee_mode`: the fee in the token a trade pays out, or always in token Y. */
export const COLLECT_FEE_OUTPUT_TOKEN = 0;
export const COLLECT_FEE_ONLY_Y = 1;
/** `base_fee_mode`: Bench's is the linear market-cap schedule. */
export const BASE_FEE_MARKET_CAP_LINEAR = 3;
/** `activation_type`: what a pool counts its times in. */
export const ACTIVATION_TYPE_SLOT = 0;
export const ACTIVATION_TYPE_TIMESTAMP = 1;
/** An activation slot's mode. */
export const ACTIVATION_MODE_OPEN = 0;
export const ACTIVATION_MODE_BONDING_CURVE = 1;
export const ACTIVATION_MODE_TIME_BASED = 2;
/** `extensions` is a set of bits: rewards (bit 0) and the access rule (bit 1). */
export const EXTENSION_LIQUIDITY_MINING = 1 << 0;
export const EXTENSION_ACTIVATION_ACCESS = 1 << 1;
/**
 * `pool_status` is a set of bits, each of which switches something off:
 * swaps (bit 0) and adding liquidity (bit 1).
 */
export const POOL_STATUS_SWAPS_OFF = 1 << 0;
export const POOL_STATUS_ADDING_OFF = 1 << 1;
/** `token_x_flag` and `token_y_flag`: the classic Token program, or Token-2022. */
export const TOKEN_FLAG_SPL_TOKEN = 0;
export const TOKEN_FLAG_TOKEN_2022 = 1;

/** DLMM Pro's errors, from 6000 on, in the interface file's order. */
const ERRORS = [
  ["MathOverflow", "Math operation overflow"],
  ["TypeCastFailed", "Type cast error"],
  ["InvalidAdmin", "Invalid admin"],
  ["InvalidPermission", "Invalid permission"],
  ["UnsupportNativeMintToken2022", "Unsupported native mint token2022"],
  ["InvalidTokenBadge", "Invalid token badge"],
  ["UnsupportedMint", "Unsupported mint"],
  ["InvalidTokenOwnerProof", "Invalid token owner proof"],
  ["UnmatchedTickIndex", "Tick index is unmatched"],
  [
    "ReallocExceedMaxLengthPerInstruction",
    "Realloc exceed max length per instruction",
  ],
  ["TickIdIsOutOfBound", "Tick id is out of bound"],
  ["InsufficientRemainingAccounts", "Insufficient remaining accounts"],
  ["InvalidRemainingAccountSlice", "Invalid remaining account slice"],
  ["DuplicatedRemainingAccountTypes", "Duplicated remaining account types"],
  ["InvalidRewardIndex", "Invalid reward index"],
  ["InvalidTickArray", "Invalid tick array"],
  ["CannotFindTickFromId", "Cannot find tick from id"],
  [
    "MissingRemainingAccountForTransferHook",
    "Missing remaining account for transfer hook",
  ],
  [
    "NoTransferHookProgram",
    "Remaining account was passed for transfer hook but there's no hook program",
  ],
  ["ExceededSlippage", "Exceeded slippage tolerance"],
  ["NotConsumingFullAmountIn", "Not consuming full amount in"],
  [
    "TickArrayBitmapExtensionAccountIsNotProvided",
    "TickArray bitmap extension account is not provided",
  ],
  ["LiquidityIsTooHigh", "Liquidity is too high"],
  ["LiquidityIsZero", "Liquidity is zero"],
  ["UndeterminedError", "Undetermined error"],
  ["CannotFindLimitOrderByTickId", "Cannot find limit order by tick id"],
  ["CancelNonEmptyLimitOrder", "Cancel on empty limit order"],
  ["InvalidPoolType", "Invalid pool type"],
  ["MissingOperatorAccount", "Missing operator account"],
  ["RewardUninitialized", "Reward not initialized"],
  ["InvalidRewardMint", "Invalid reward mint"],
  ["InvalidRewardVault", "Invalid reward vault"],
  ["IdenticalFunder", "Identical funder"],
  ["PositionIsNotEmpty", "Position is not empty"],
  ["LimitOrderIsNotEmpty", "Limit order is not empty"],
  ["InvalidActivationType", "Invalid activation type"],
  ["InvalidBaseFeeMode", "Invalid base fee mode"],
  ["InvalidParameters", "Invalid parameters"],
  ["InvalidAccount", "Invalid account in instruction"],
  ["AmountIsZero", "Amount is zero"],
  ["InvalidActivationAccess", "Invalid activation access"],
  ["InvalidRewardState", "Invalid reward state"],
  ["PositionAlreadyHadVesting", "Position already had vesting"],
  ["InsufficientLiquidity", "Liquidity is insufficient"],
  [
    "BitmapExtensionAccountIsNotProvided",
    "Bitmap extension account is not provided",
  ],
  ["CannotModifyAccount", "Cannot modify account"],
  ["InvalidPoolCreatorAuthority", "Invalid pool creator authority"],
  ["InvalidAuthority", "Invalid authority"],
  ["DelegatedAmountNonZero", "Delegated amount is not zero"],
  ["IncorrectATA", "Incorrect ATA"],
  ["InvalidLayoutVersion", "Position layout version mismatch"],
  // Since DLMM Pro 0.2.0.
  ["NothingFilled", "Swap partial fill without tick id limit filled nothing"],
  ["InvalidRentReceiver", "Rent receiver must be the admin"],
  ["ActionDisabled", "Action is disabled by the circuit breaker"],
  ["PoolAuthorityMustBeReadOnly", "Pool authority must be read-only"],
  [
    "UnexpectedCircuitBreakerState",
    "Circuit breaker changed since the transaction was built",
  ],
] as const;

export type DlmmProErrorName = (typeof ERRORS)[number][0];

/** The first of DLMM Pro's error codes: Anchor's first custom error. */
const FIRST_ERROR_CODE = 6000;

/** Every error of DLMM Pro: its code, its name and the program's own words. */
export const DLMM_PRO_ERRORS: readonly {
  code: number;
  name: DlmmProErrorName;
  message: string;
}[] = ERRORS.map(([name, message], i) => ({
  code: FIRST_ERROR_CODE + i,
  name,
  message,
}));

/**
 * The errors a trade can meet. Other programs use some of the same
 * numbers for other things (Bench's own count from 6000 too), so a page
 * has to know which program refused before it reads one.
 */
/** The trade would bring less than its minimum: the price moved. */
export const DLMM_EXCEEDED_SLIPPAGE = 6019;
/** The pool can't take the whole amount with the tick arrays the trade names. */
export const DLMM_NOT_CONSUMING_FULL_AMOUNT_IN = 6020;
/** Nothing in the pool is on the trade's way. */
export const DLMM_LIQUIDITY_IS_ZERO = 6023;
/** An amount of zero. */
export const DLMM_AMOUNT_IS_ZERO = 6039;
/** The pool's swaps are switched off, or not open yet. */
export const DLMM_INVALID_ACTIVATION_ACCESS = 6040;
/** A partial-fill swap without a limit that would fill nothing (0.2.0). */
export const DLMM_NOTHING_FILLED = 6051;
/**
 * Meteora's switch over the whole of DLMM Pro has a group of actions the
 * instruction needs off (0.2.0; circuit-breaker.ts). Every instruction of
 * DLMM Pro's can meet it, a trade and each of Bench's own.
 */
export const DLMM_ACTION_DISABLED = 6053;

/** DLMM Pro's name for one of its error codes; null for a code it doesn't have. */
export function dlmmProErrorName(code: number): DlmmProErrorName | null {
  return DLMM_PRO_ERRORS[code - FIRST_ERROR_CODE]?.name ?? null;
}

/** `data` begins with `discriminator`. */
export function hasDiscriminator(
  data: Uint8Array,
  discriminator: ReadonlyUint8Array
): boolean {
  return (
    data.length >= discriminator.length &&
    discriminator.every((byte, i) => data[i] === byte)
  );
}

/** An account as the chain has it, as far as this folder reads one. */
export type DlmmAccount = { owner: Address; data: Uint8Array };
