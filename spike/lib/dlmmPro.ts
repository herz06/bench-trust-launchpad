/**
 * Meteora DLMM Pro through its own SDK (`@meteora-ag/dlmm-pro-sdk`), for the
 * check whether Bench's pull could be built on it
 * (scripts/20-dlmm-pro-pull.ts). Every DLMM Pro instruction here comes from
 * the SDK's builders; nothing is put together by hand. The SDK needs
 * web3.js v1, so like Meteora's DAMM v2 SDK it lives in `spike/` only.
 *
 * How DLMM Pro differs from DAMM v2 in what this file has to do:
 * - Prices move in ticks of 0.01%. A pool has a tick spacing, and liquidity
 *   and orders sit on multiples of it, so a Bench launch's floor is the
 *   usable tick nearest the template's starting price.
 * - A position is an NFT with up to 45 ranges ("slots"). Bench's would hold
 *   the whole supply in one range from the floor to the highest usable tick.
 * - The only swap takes an input amount and a minimum output. It can't stop
 *   at a price, and an input the pool can't take in full is refused whole.
 *   So the pull's sale has to be the right size beforehand (`countSale`), and
 *   something has to stand at the floor to stop it: the temporary floor bid.
 */
import crypto from "crypto";
import { utils } from "@coral-xyz/anchor";
import BN from "bn.js";
import {
  ACCOUNT_SIZE,
  NATIVE_MINT,
  TOKEN_PROGRAM_ID,
  createInitializeAccount3Instruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ActivationMode,
  ActivationType,
  BaseFeeMode,
  CollectFeeMode,
  DLMM_PRO_PROGRAM_ID,
  DlmmProClient,
  MAX_TICK_ID,
  PoolExtension,
  bondingCurveActivationParameters,
  derivePosition,
  deriveReserve,
  deriveTickArrayBitmapExtension,
  encodePoolExtensions,
  getAmountsFromLiquidity,
  getSqrtPriceFromTickId,
  liquidityBitmap,
  marketCapSchedulerBaseFeeParameters,
  openActivationParameters,
  quoteExactIn,
  readClock,
  tickArraysForSwap,
  tickArraysForTickIds,
  tickIdFromSqrtPrice,
  type DecodedPosition,
  type InitializePoolWithDynamicParameters,
  type Pool,
  type QuoteExactInResult,
  type QuoteTickArray,
  type TickRange,
} from "@meteora-ag/dlmm-pro-sdk";
import { createTestToken } from "./mint";
import { exactSqrtPriceQ64 } from "./template";
import { Ctx, Sent, SendOptions, buildTx, sendIxs } from "./tx";

export interface Dlmm {
  ctx: Ctx;
  client: DlmmProClient;
}

/** A token is 10^6 base units, as every Bench token's mint says. */
const TOKEN_UNIT = 1_000_000n;

const bn = (value: bigint): BN => new BN(value.toString());
const big = (value: BN): bigint => BigInt(value.toString());

// ---------------------------------------------------------------- template

export interface DlmmTemplate {
  /** The supply in base units. */
  supply: bigint;
  /** The starting market cap the template asks for, in lamports. */
  m0Lamports: bigint;
  tickSpacing: number;
  /** The tick of the template's exact starting price. */
  exactTick: number;
  /** The usable tick nearest to it: the floor. */
  floorTick: number;
  /** The highest usable tick: the top of Bench's range. */
  topTick: number;
  floorSqrtPrice: BN;
  /** The starting market cap at the floor tick, in lamports. */
  snappedM0Lamports: bigint;
}

/**
 * Bench's launch template on DLMM Pro's tick grid: the starting price
 * `m0 / supply` moved to the nearest tick the pool's spacing allows.
 */
export function dlmmTemplate(args: {
  supplyTokens: bigint;
  m0Lamports: bigint;
  tickSpacing: number;
}): DlmmTemplate {
  const supply = args.supplyTokens * TOKEN_UNIT;
  const exact = exactSqrtPriceQ64(args.m0Lamports, supply);
  const exactTick = tickIdFromSqrtPrice(bn(exact));
  const s = args.tickSpacing;
  const down = Math.floor(exactTick / s) * s;
  const floorTick = exactTick - down <= down + s - exactTick ? down : down + s;
  const floorSqrtPrice = getSqrtPriceFromTickId(floorTick);
  const sqrt = big(floorSqrtPrice);
  return {
    supply,
    m0Lamports: args.m0Lamports,
    tickSpacing: s,
    exactTick,
    floorTick,
    topTick: Math.floor(MAX_TICK_ID / s) * s,
    floorSqrtPrice,
    snappedM0Lamports: (sqrt * sqrt * supply) >> 128n,
  };
}

/** The market cap in lamports at a pool price, for a supply in base units. */
export function marketCapLamports(sqrtPrice: BN, supply: bigint): bigint {
  const sqrt = big(sqrtPrice);
  return (sqrt * sqrt * supply) >> 128n;
}

/** A price as a multiple of the floor's, from two sqrt prices. */
export function timesFloor(sqrtPrice: BN, floorSqrtPrice: BN): number {
  const ratio =
    Number((big(sqrtPrice) * 1_000_000_000_000n) / big(floorSqrtPrice)) / 1e12;
  return ratio * ratio;
}

/**
 * The highest target a closed pool can have: the top of Bench's range, as
 * basis points of the starting sqrt price. The program wants a target no
 * higher than the highest usable tick's price, and a pool opens to everyone
 * once a swap takes the price there, so this is the one that never comes:
 * reaching it means buying the range empty.
 */
export function closedPoolTarget(t: DlmmTemplate): BN {
  return getSqrtPriceFromTickId(t.topTick).muln(10_000).div(t.floorSqrtPrice);
}

/**
 * What buying a range from the floor to the top empty would cost, in
 * lamports: `tokens * sqrt(floor) * sqrt(top)`. Worked out here because the
 * SDK's own amount math stops at a u64, which this doesn't fit for any
 * amount of tokens worth naming.
 */
export function costToReachTheTop(
  t: DlmmTemplate,
  tokenAmount: bigint
): bigint {
  const top = big(getSqrtPriceFromTickId(t.topTick));
  return (tokenAmount * big(t.floorSqrtPrice) * top) >> 128n;
}

/**
 * A launch pool's parameters for a Bench token:
 * - Bench's fee schedule (docs/fee-schedule.md) as DLMM Pro's market-cap
 *   scheduler: 1.5% at the start, 19 steps down to 0.36% where the price is
 *   982.4 times the starting price (98,240 SOL of market cap on a 100 SOL
 *   template), for as long as the program lets a schedule run;
 * - fees in SOL only, the floor as the starting price;
 * - with `closedTo`, the pool's access rule: only that wallet may add
 *   liquidity, place orders and withdraw until the price reaches
 *   `closedPoolTarget`, which it never does. Swaps stay open to everyone.
 */
export function benchLikePoolParameters(
  t: DlmmTemplate,
  options: { closedTo?: PublicKey } = {}
): InitializePoolWithDynamicParameters {
  return {
    poolFees: {
      baseFeeParameter: marketCapSchedulerBaseFeeParameters({
        baseFeeMode: BaseFeeMode.MarketCapSchedulerLinear,
        startingBaseFeeBps: 150,
        endingBaseFeeBps: 36,
        numberOfPeriod: 19,
        priceMultiple: 982.4,
        schedulerExpirationDuration: 0xffff_ffff,
      }),
      dynamicFeeParameter: null,
    },
    tickSpacing: t.tickSpacing,
    collectFeeMode: CollectFeeMode.OnlyY,
    initialSqrtPrice: t.floorSqrtPrice,
    activationType: ActivationType.Timestamp,
    activationPoint: null,
    ...(options.closedTo
      ? {
          extensions: encodePoolExtensions([PoolExtension.ActivationAccess]),
          poolActivation: {
            whitelistedSwap: PublicKey.default,
            whitelistedAddLiquidity: options.closedTo,
            whitelistedRemoveLiquidity: options.closedTo,
            activations: [
              openActivationParameters(),
              bondingCurveActivationParameters({
                targetIncreaseBps: closedPoolTarget(t),
              }),
            ],
          },
        }
      : { extensions: 0, poolActivation: null }),
  };
}

// ------------------------------------------------------------------- pool

export interface BenchPool {
  /** The launched token: the pool's token X. Token Y is wrapped SOL. */
  mint: PublicKey;
  address: PublicKey;
  template: DlmmTemplate;
  /** The position's NFT mint. The stand-in for Bench's program owns it. */
  nft: PublicKey;
  /** Slot 0: the whole supply, from the floor to the highest usable tick. */
  mainRange: TickRange;
  /** Slot 1, empty outside a pull: one step just below the floor. */
  floorRange: TickRange;
  /** The stand-in's token account (the vault). */
  ownerTokenX: PublicKey;
  /**
   * The stand-in's wrapped-SOL account. Not its associated account, so the
   * SDK's builders add no wrap and unwrap instructions around it: it plays
   * the wrapped-SOL account Bench's program keeps inside a pull.
   */
  ownerWsol: PublicKey;
}

/**
 * A wrapped-SOL token account of `owner` at a fresh address, holding
 * `lamports`. The SDK wraps and unwraps SOL only around an associated token
 * account, so passing this one to a builder leaves the instruction alone.
 */
export async function createWsolAccount(
  dl: Dlmm,
  owner: Keypair,
  lamports: bigint,
  label: string
): Promise<PublicKey> {
  const account = Keypair.generate();
  const rent =
    await dl.ctx.connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE);
  await sendIxs(
    dl.ctx,
    [
      SystemProgram.createAccount({
        fromPubkey: dl.ctx.payer.publicKey,
        newAccountPubkey: account.publicKey,
        lamports: rent + Number(lamports),
        space: ACCOUNT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeAccount3Instruction(
        account.publicKey,
        NATIVE_MINT,
        owner.publicKey
      ),
    ],
    [dl.ctx.payer, account],
    label
  );
  return account.publicKey;
}

/**
 * Launches a token the way Bench would on DLMM Pro: a launch pool against
 * wrapped SOL at the floor price, fees in SOL only, and one position of the
 * stand-in holding the whole supply, tokens only, from the floor up.
 */
export async function launchPool(
  dl: Dlmm,
  owner: Keypair,
  t: DlmmTemplate,
  label: string,
  options: { closed?: boolean } = {}
): Promise<{ pool: BenchPool; sent: Record<string, Sent> }> {
  const { ctx, client } = dl;
  const mint = Keypair.generate();
  const token = await createTestToken(ctx, {
    mint,
    recipient: owner.publicKey,
    supply: t.supply,
    label: `${label}: create token`,
  });
  // A launch pool's creator proves it holds both tokens; nothing is taken.
  const ownerWsol = await createWsolAccount(
    dl,
    owner,
    1_000n,
    `${label}: stand-in's wrapped-SOL account`
  );

  const created = await client.pool.initializeLaunchPool({
    tokenXMint: mint.publicKey,
    tokenYMint: NATIVE_MINT,
    creator: owner.publicKey,
    payer: owner.publicKey,
    parameters: benchLikePoolParameters(t, {
      closedTo: options.closed ? owner.publicKey : undefined,
    }),
    userTokenX: token.recipientAta,
    userTokenY: ownerWsol,
  });
  const createdSent = await sendIxs(
    ctx,
    created.tx.instructions,
    [ctx.payer, owner],
    `${label}: create launch pool`
  );

  const mainRange: TickRange = {
    tickLowerId: t.floorTick,
    tickUpperId: t.topTick,
  };
  const floorRange: TickRange = {
    tickLowerId: t.floorTick - t.tickSpacing,
    tickUpperId: t.floorTick,
  };
  const nft = Keypair.generate();
  const opened = await client.position.openPosition({
    pool: created.pool,
    owner: owner.publicKey,
    payer: ctx.payer.publicKey,
    nftMint: nft.publicKey,
    tickRanges: [mainRange, floorRange],
  });
  const openedSent = await sendIxs(
    ctx,
    opened.tx.instructions,
    [ctx.payer, nft],
    `${label}: open position`
  );

  const pool: BenchPool = {
    mint: mint.publicKey,
    address: created.pool,
    template: t,
    nft: nft.publicKey,
    mainRange,
    floorRange,
    ownerTokenX: token.recipientAta,
    ownerWsol,
  };
  const added = await addTokensOnly(dl, pool, owner, 0, mainRange);
  const addedSent = await sendIxs(
    ctx,
    added,
    [ctx.payer, owner],
    `${label}: add the supply, tokens only`
  );
  return {
    pool,
    sent: { created: createdSent, opened: openedSent, added: addedSent },
  };
}

/** The accounts every position instruction of the stand-in shares. */
function standInAccounts(pool: BenchPool, owner: PublicKey) {
  return {
    pool: pool.address,
    nftMint: pool.nft,
    owner,
    signer: owner,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: pool.ownerTokenX,
    userTokenY: pool.ownerWsol,
  };
}

/**
 * Puts every token the stand-in holds into one slot, tokens only. The
 * program takes what the token account holds at that moment, so no amount
 * has to be known beforehand; it refuses if the slot needs SOL as well.
 */
export async function addTokensOnly(
  dl: Dlmm,
  pool: BenchPool,
  owner: Keypair,
  index: number,
  range: TickRange
): Promise<TransactionInstruction[]> {
  const { tx } = await dl.client.position.addLiquidityImbalance({
    ...standInAccounts(pool, owner.publicKey),
    tickRanges: [range],
    parameters: {
      maxAmountX: bn(pool.template.supply),
      maxAmountY: null,
      slippage: { sqrtPriceSlippage: null, minLiquidity: null },
      expectedLayoutVersion: null,
      index,
    },
  });
  return tx.instructions;
}

export function fetchPool(dl: Dlmm, pool: BenchPool): Promise<Pool> {
  return dl.client.state.fetchPool(pool.address);
}

export interface AccessRule {
  /** Who may add liquidity and place orders before the target; null if nobody is named. */
  mayAdd: PublicKey | null;
  /** Who may withdraw before the target. */
  mayRemove: PublicKey | null;
  /** Who may swap before swaps open; with this rule they are open from the start. */
  maySwap: PublicKey | null;
  /** The target, as basis points of the starting sqrt price. */
  targetIncreaseBps: bigint;
  /** Whether a swap has taken the price to the target: anyone may then add liquidity and withdraw. */
  reached: boolean;
}

/** A pool's access rule as the pool stores it, or null if anyone may add liquidity. */
export async function accessRule(
  dl: Dlmm,
  pool: BenchPool
): Promise<AccessRule | null> {
  const { extensions } = await dl.client.state.fetchPoolWithExtensions(
    pool.address
  );
  const curve = extensions.activation?.activations.find(
    (slot) => slot.activationMode === ActivationMode.BondingCurve
  );
  if (!extensions.activation || !curve) return null;
  // The SDK keeps this slot's decoder to itself
  // (activation/activation_bonding_curve.ts): one byte "reached", six of
  // padding, then the target as a u64.
  const data = Buffer.from(curve.data);
  const named = (key: PublicKey) =>
    key.equals(PublicKey.default) ? null : key;
  return {
    mayAdd: named(extensions.activation.whitelistedAddLiquidity),
    mayRemove: named(extensions.activation.whitelistedRemoveLiquidity),
    maySwap: named(extensions.activation.whitelistedSwap),
    targetIncreaseBps: data.readBigUInt64LE(7),
    reached: data.readUInt8(0) === 1,
  };
}

/** The slots of a position, by its NFT mint. */
export async function positionSlots(
  dl: Dlmm,
  nft: PublicKey
): Promise<{ layoutVersion: number; slots: DecodedPosition[] }> {
  const { positionArray, positions } =
    await dl.client.state.fetchPositionArrayWithPositions(derivePosition(nft), {
      withReward: false,
    });
  return {
    layoutVersion: positionArray.layoutVersion,
    slots: positions,
  };
}

/** What the pool's two reserves hold: tokens in base units, SOL in lamports. */
export async function reserves(
  dl: Dlmm,
  pool: BenchPool
): Promise<{ tokens: bigint; lamports: bigint }> {
  const { connection } = dl.ctx;
  const [x, y] = await Promise.all([
    connection.getTokenAccountBalance(
      deriveReserve(pool.mint, pool.address),
      "confirmed"
    ),
    connection.getTokenAccountBalance(
      deriveReserve(NATIVE_MINT, pool.address),
      "confirmed"
    ),
  ]);
  return { tokens: BigInt(x.value.amount), lamports: BigInt(y.value.amount) };
}

/** A token account's amount in base units; 0 if the account doesn't exist. */
export async function tokenAmount(
  dl: Dlmm,
  account: PublicKey
): Promise<bigint> {
  try {
    const balance = await dl.ctx.connection.getTokenAccountBalance(
      account,
      "confirmed"
    );
    return BigInt(balance.value.amount);
  } catch {
    return 0n;
  }
}

// ----------------------------------------------------------------- trades

/** How many tick arrays a quote may load: enough for every scenario here. */
export const MAX_TICK_ARRAYS = 10;

/**
 * A member's trade through the SDK: quote, then swap for exactly the quote.
 * The SDK wraps the SOL of a buy and unwraps the SOL of a sale around the
 * trader's associated accounts.
 */
export async function trade(
  dl: Dlmm,
  pool: BenchPool,
  trader: Keypair,
  side: "buy" | "sell",
  amount: bigint,
  label: string
): Promise<{ sent: Sent; quote: QuoteExactInResult }> {
  const swapForY = side === "sell";
  const { quote, tickArrays, tickArrayBitmapExtension } =
    await dl.client.pool.quoteExactIn({
      pool: pool.address,
      inputAmount: bn(amount),
      swapForY,
      swapper: trader.publicKey,
      maxTickArrays: MAX_TICK_ARRAYS,
    });
  if (!quote.amountLeft.isZero()) {
    throw new Error(
      `${label}: the pool takes only ${quote.consumedInAmount.toString()} of ${amount}`
    );
  }
  const { tx } = await dl.client.pool.swap({
    pool: pool.address,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    user: trader.publicKey,
    swapForY,
    tickArrays,
    tickArrayBitmapExtension,
    parameters: {
      inputAmount: bn(amount),
      minimumOutputAmount: quote.transferFeeExcludedOutAmount,
    },
  });
  const sent = await sendIxs(
    dl.ctx,
    tx.instructions,
    [dl.ctx.payer, trader],
    label
  );
  return { sent, quote };
}

/** A trader's associated token account of the pool's token. */
export function traderTokens(pool: BenchPool, trader: PublicKey): PublicKey {
  return getAssociatedTokenAddressSync(pool.mint, trader, true);
}

// ------------------------------------------------------- outsiders' bids

/**
 * The instructions of a bid as liquidity: a position with one range, SOL
 * only, below the price. `open` creates it in `owner`'s name, which takes
 * no signature of the owner's; `add` pays the SOL in from `signer`.
 */
export async function rangeBidInstructions(
  dl: Dlmm,
  pool: BenchPool,
  parties: {
    owner: PublicKey;
    signer: PublicKey;
    payer: PublicKey;
    nft: PublicKey;
  },
  range: TickRange,
  lamports: bigint
): Promise<{ open: TransactionInstruction[]; add: TransactionInstruction[] }> {
  const opened = await dl.client.position.openPosition({
    pool: pool.address,
    owner: parties.owner,
    payer: parties.payer,
    nftMint: parties.nft,
    tickRanges: [range],
  });
  const added = await dl.client.position.addLiquidityImbalance({
    pool: pool.address,
    nftMint: parties.nft,
    owner: parties.owner,
    signer: parties.signer,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    tickRanges: [range],
    parameters: {
      maxAmountX: null,
      maxAmountY: bn(lamports),
      slippage: { sqrtPriceSlippage: null, minLiquidity: null },
      expectedLayoutVersion: null,
      index: 0,
    },
  });
  return { open: opened.tx.instructions, add: added.tx.instructions };
}

/**
 * An outsider's bid as liquidity: SOL only, in a range below the price. It
 * buys tokens as the price falls through the range.
 */
export async function openRangeBid(
  dl: Dlmm,
  pool: BenchPool,
  who: Keypair,
  range: TickRange,
  lamports: bigint,
  label: string
): Promise<{ nft: PublicKey; range: TickRange; sent: Sent }> {
  const nft = Keypair.generate();
  const { open, add } = await rangeBidInstructions(
    dl,
    pool,
    {
      owner: who.publicKey,
      signer: who.publicKey,
      payer: who.publicKey,
      nft: nft.publicKey,
    },
    range,
    lamports
  );
  const sent = await sendIxs(
    dl.ctx,
    [...open, ...add],
    [dl.ctx.payer, who, nft],
    label
  );
  return { nft: nft.publicKey, range, sent };
}

/** An outsider takes a range bid back: everything in it, tokens and SOL. */
export async function closeRangeBid(
  dl: Dlmm,
  pool: BenchPool,
  who: Keypair,
  bid: { nft: PublicKey; range: TickRange },
  label: string
): Promise<Sent> {
  const { tx } = await dl.client.position.removeLiquidityByBps({
    pool: pool.address,
    nftMint: bid.nft,
    owner: who.publicKey,
    signer: who.publicKey,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    tickRanges: [bid.range],
    parameters: {
      minAmountX: new BN(0),
      minAmountY: new BN(0),
      expectedLayoutVersion: null,
      bps: 10_000,
      bitmap: null,
    },
  });
  return sendIxs(dl.ctx, tx.instructions, [dl.ctx.payer, who], label);
}

/** The SOL fees a position could claim right now, in lamports. */
export async function claimableSol(dl: Dlmm, pool: BenchPool): Promise<bigint> {
  const claimable = await dl.client.position.getClaimableFees({
    pool: pool.address,
    nftMint: pool.nft,
  });
  return big(claimable.feeY);
}

/** An outsider's bid as limit orders: SOL waiting at one or more ticks. */
export async function openLimitBid(
  dl: Dlmm,
  pool: BenchPool,
  who: Keypair,
  ticks: { id: number; lamports: bigint }[],
  label: string
): Promise<{ nft: PublicKey; sent: Sent }> {
  const nft = Keypair.generate();
  const total = ticks.reduce((sum, tick) => sum + tick.lamports, 0n);
  const opened = await dl.client.limitOrder.openLimitOrder({
    pool: pool.address,
    nftMint: nft.publicKey,
    owner: who.publicKey,
    payer: who.publicKey,
    tokenMint: NATIVE_MINT,
    parameters: {
      isAskSide: false,
      maxAmount: bn(total),
      relativeTick: null,
      ticks: ticks.map((tick) => ({ id: tick.id, amount: bn(tick.lamports) })),
    },
  });
  const sent = await sendIxs(
    dl.ctx,
    opened.tx.instructions,
    [dl.ctx.payer, who, nft],
    label
  );
  return { nft: nft.publicKey, sent };
}

// ---------------------------------------------------- the sale's amount

/** The pool as one moment's read, for any number of local quotes. */
export interface Snapshot {
  pool: Pool;
  /** The tick arrays a swap in that direction passes, in its order. */
  tickArrays: PublicKey[];
  bitmapExtension: PublicKey | null;
  /** The SDK's own `quoteExactIn` on this read; null for an input of 0. */
  quote(inputAmount: bigint): QuoteExactInResult | null;
}

/**
 * Reads what a quote needs once, as the SDK's `client.pool.quoteExactIn`
 * does, and hands back a function that quotes on it without asking the RPC
 * again. That is what a page would do: keep the pool loaded and count
 * locally.
 */
export async function takeSnapshot(
  dl: Dlmm,
  pool: BenchPool,
  swapForY: boolean,
  maxTickArrays = MAX_TICK_ARRAYS
): Promise<Snapshot> {
  const { client } = dl;
  const { pool: state, extensions } =
    await client.state.fetchPoolWithExtensions(pool.address);
  const extensionAddress = deriveTickArrayBitmapExtension(pool.address);
  const extensionState =
    state.isBitmapExtensionInitialized === 1
      ? await client.state.fetchTickArrayBitmapExtension(extensionAddress)
      : null;
  const selection = tickArraysForSwap({
    pool: pool.address,
    poolState: state,
    extensionState,
    swapForY,
    maxTickArrays,
  });
  const [arrays, clock] = await Promise.all([
    selection.tickArrays.length === 0
      ? Promise.resolve([])
      : client.state.fetchTickArraysWithTicks(selection.tickArrays, {
          withReward: extensions.rewards !== undefined,
        }),
    readClock(dl.ctx.connection, "confirmed"),
  ]);
  const tickArrays: QuoteTickArray[] = arrays.map(({ tickArray, ticks }) => ({
    pool: tickArray.pool,
    tickIndex: tickArray.tickIndex,
    ticks,
  }));
  return {
    pool: state,
    tickArrays: selection.tickArrays,
    bitmapExtension: selection.requiresBitmapExtension
      ? extensionAddress
      : null,
    quote: (inputAmount) =>
      inputAmount <= 0n
        ? null
        : quoteExactIn({
            poolAddress: pool.address,
            pool: state,
            poolActivation: extensions.activation ?? null,
            tickArrays,
            bitmapExtension: extensionState,
            inputAmount: bn(inputAmount),
            swapForY,
            hasReferral: false,
            swapper: null,
            currentSlot: clock.slot,
            currentTimestamp: clock.timestamp,
            epoch: clock.epoch,
            inputMint: null,
            outputMint: null,
          }),
  };
}

/** The largest `x` in `0..=hi` for which `holds(x)`, where it holds up to some point and not after. */
function largest(hi: bigint, holds: (x: bigint) => boolean): bigint {
  let lo = 0n;
  let top = hi;
  while (lo < top) {
    const mid = (lo + top + 1n) / 2n;
    if (holds(mid)) lo = mid;
    else top = mid - 1n;
  }
  return lo;
}

export interface SaleCount {
  /** The tokens the removal returns: what is unsold. */
  vaultTokens: bigint;
  /** Half of them, rounded down: the most the pull may sell. */
  cap: bigint;
  /** What the whole pool takes on the way down to the floor, Bench's own position included. */
  wholePoolToFloor: bigint;
  /** What Bench's own position takes of that. */
  ownShare: bigint;
  /** What is left: what other people's bids take down to the floor. */
  othersToFloor: bigint;
  reachesFloor: boolean;
  /** The sale's input. */
  saleInput: bigint;
  /** The part of it meant to end in the floor bid; 0 if the floor isn't reached. */
  floorFill: bigint;
  /** Where the price is expected to end if the floor isn't reached. */
  stop: { sqrtPrice: BN; tickId: number } | null;
  /** The tick arrays the sale passes, in its order. */
  swapTickArrays: PublicKey[];
}

/**
 * Works out the pull's sale from one read of the pool, before anything is
 * sent ("the browser counts"). Two steps, both local:
 *
 * 1. The SDK's quote on the pool as it is gives what the whole pool takes
 *    on the way down to the floor.
 * 2. Bench's own position is one range, so what it takes of that is plain
 *    arithmetic (the SDK's `getAmountsFromLiquidity`, at the floor and at
 *    the price now). The rest is what other people's bids take.
 *
 * The sale is that rest plus a part of the floor bid, so it ends inside the
 * floor bid; or half the unsold tokens if the rest is more than that, and
 * then it ends in other people's bids, at a price found the same way.
 */
export function countSale(args: {
  snapshot: Snapshot;
  pool: BenchPool;
  /** The liquidity of Bench's range (slot 0). */
  liquidity: BN;
  /** How many tokens the floor bid can take. */
  floorBidCapacity: bigint;
}): SaleCount {
  const { snapshot, pool, liquidity } = args;
  const t = pool.template;
  const now = snapshot.pool;
  const ownTokensAt = (tickCurrentId: number, currentSqrtPrice: BN, l: BN) =>
    big(
      getAmountsFromLiquidity({
        tickCurrentId,
        tickLowerId: pool.mainRange.tickLowerId,
        tickUpperId: pool.mainRange.tickUpperId,
        currentSqrtPrice,
        liquidity: l,
      }).amountX
    );
  // A removal rounds down; the SDK does so for a negative liquidity.
  const vaultTokens = ownTokensAt(
    now.tickCurrentId,
    now.sqrtPrice,
    liquidity.neg()
  );
  const cap = vaultTokens / 2n;
  const ownNow = ownTokensAt(now.tickCurrentId, now.sqrtPrice, liquidity);
  const ownBelow = (q: QuoteExactInResult) =>
    q.nextSqrtPrice.lte(t.floorSqrtPrice)
      ? ownTokensAt(t.floorTick - 1, t.floorSqrtPrice, liquidity)
      : ownTokensAt(q.nextTickId, q.nextSqrtPrice, liquidity);

  const wholePoolToFloor = largest(t.supply, (x) => {
    const q = snapshot.quote(x);
    return (
      q === null ||
      (q.amountLeft.isZero() && q.nextSqrtPrice.gte(t.floorSqrtPrice))
    );
  });
  const atFloor = snapshot.quote(wholePoolToFloor);
  const ownShare = atFloor === null ? 0n : ownBelow(atFloor) - ownNow;
  const othersToFloor =
    wholePoolToFloor > ownShare ? wholePoolToFloor - ownShare : 0n;

  if (othersToFloor < cap) {
    const half = args.floorBidCapacity / 2n;
    const room = cap - othersToFloor;
    const floorFill = half < room ? half : room;
    return {
      vaultTokens,
      cap,
      wholePoolToFloor,
      ownShare,
      othersToFloor,
      reachesFloor: true,
      saleInput: othersToFloor + floorFill,
      floorFill,
      stop: null,
      swapTickArrays: snapshot.tickArrays,
    };
  }
  // Other people's bids take the half: find where they have taken it.
  const whole = largest(wholePoolToFloor, (x) => {
    const q = snapshot.quote(x);
    return q === null || x - (ownBelow(q) - ownNow) <= cap;
  });
  const stopped = snapshot.quote(whole);
  return {
    vaultTokens,
    cap,
    wholePoolToFloor,
    ownShare,
    othersToFloor,
    reachesFloor: false,
    saleInput: cap,
    floorFill: 0n,
    stop:
      stopped === null
        ? { sqrtPrice: now.sqrtPrice, tickId: now.tickCurrentId }
        : { sqrtPrice: stopped.nextSqrtPrice, tickId: stopped.nextTickId },
    swapTickArrays: snapshot.tickArrays,
  };
}

/** The tokens a buy order of `lamports` at a tick takes before it is full. */
export function orderCapacity(lamports: bigint, sqrtPrice: BN): bigint {
  const sqrt = big(sqrtPrice);
  return (lamports << 128n) / (sqrt * sqrt);
}

/** The first usable tick strictly above a tick: where a tokens-only range can start. */
export function firstUsableTickAbove(tickId: number, spacing: number): number {
  return Math.floor(tickId / spacing) * spacing + spacing;
}

// ----------------------------------------------------------------- the pull

export type FloorBid = "order" | "range";

export interface PullPlan {
  /** The temporary floor bid: a buy order at the floor tick, or SOL-only liquidity one step below it. */
  floorBid: FloorBid;
  /** The SOL the floor bid holds while the pull runs. */
  bidLamports: bigint;
  saleInput: bigint;
  swapTickArrays: PublicKey[];
  /**
   * Where the leftover tokens go back: the main range (the price ended at or
   * below the floor), or a new slot appended in the same transaction (it
   * ended above).
   */
  restart: { slot: "main" } | { slot: "new"; index: number; range: TickRange };
  /** Claim the position's fees first, as Bench's pull does. */
  claimFees: boolean;
}

export interface BuiltPull {
  instructions: TransactionInstruction[];
  /** The fee payer first, then the stand-in, then the buy order's NFT mint if there is one. */
  signers: Keypair[];
  /** The buy order's NFT mint, for floor bid "order". */
  orderNft: PublicKey | null;
}

/**
 * The whole pull as one list of instructions, each from the SDK:
 * claim the fees, remove everything, place the floor bid, sell, take the
 * floor bid back, put the leftover tokens back. A wallet's transaction
 * can't decide anything while it runs, so the list is built for the outcome
 * `countSale` predicts.
 */
export async function buildPull(
  dl: Dlmm,
  pool: BenchPool,
  owner: Keypair,
  plan: PullPlan,
  /** The buy order's NFT mint, if it has to be known before (a lookup table that names it). */
  orderNftKeypair?: Keypair
): Promise<BuiltPull> {
  const { client, ctx } = dl;
  const t = pool.template;
  const accounts = standInAccounts(pool, owner.publicKey);
  const instructions: TransactionInstruction[] = [];
  const signers: Keypair[] = [ctx.payer, owner];

  if (plan.claimFees) {
    const { tx } = await client.position.claimFee({
      ...accounts,
      tickRanges: [pool.mainRange],
      bitmap: liquidityBitmap([0]),
    });
    instructions.push(...tx.instructions);
  }

  const removed = await client.position.removeLiquidityByBps({
    ...accounts,
    tickRanges: [pool.mainRange],
    parameters: {
      minAmountX: new BN(0),
      minAmountY: new BN(0),
      expectedLayoutVersion: null,
      bps: 10_000,
      bitmap: liquidityBitmap([0]),
    },
  });
  instructions.push(...removed.tx.instructions);

  let orderNft: Keypair | null = null;
  if (plan.floorBid === "order") {
    orderNft = orderNftKeypair ?? Keypair.generate();
    signers.push(orderNft);
    const opened = await client.limitOrder.openLimitOrder({
      pool: pool.address,
      nftMint: orderNft.publicKey,
      owner: owner.publicKey,
      payer: ctx.payer.publicKey,
      tokenMint: NATIVE_MINT,
      userToken: pool.ownerWsol,
      parameters: {
        isAskSide: false,
        maxAmount: bn(plan.bidLamports),
        relativeTick: null,
        ticks: [{ id: t.floorTick, amount: bn(plan.bidLamports) }],
      },
    });
    instructions.push(...opened.tx.instructions);
  } else {
    const funded = await client.position.addLiquidityImbalance({
      ...accounts,
      tickRanges: [pool.floorRange],
      parameters: {
        maxAmountX: null,
        maxAmountY: bn(plan.bidLamports),
        slippage: { sqrtPriceSlippage: null, minLiquidity: null },
        expectedLayoutVersion: null,
        index: 1,
      },
    });
    instructions.push(...funded.tx.instructions);
  }

  const sale = await client.pool.swap({
    pool: pool.address,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    user: owner.publicKey,
    userTokenIn: pool.ownerTokenX,
    userTokenOut: pool.ownerWsol,
    swapForY: true,
    tickArrays: plan.swapTickArrays,
    parameters: {
      inputAmount: bn(plan.saleInput),
      minimumOutputAmount: new BN(0),
    },
  });
  instructions.push(...sale.tx.instructions);

  if (orderNft) {
    // Named explicitly: the builders would otherwise read the order, which
    // doesn't exist yet when this is built.
    const floorTickArrays = tickArraysForTickIds(
      pool.address,
      [t.floorTick],
      t.tickSpacing
    );
    const cancelled = await client.limitOrder.cancelLimitOrder({
      pool: pool.address,
      nftMint: orderNft.publicKey,
      owner: owner.publicKey,
      signer: owner.publicKey,
      tokenXMint: pool.mint,
      tokenYMint: NATIVE_MINT,
      userTokenX: pool.ownerTokenX,
      userTokenY: pool.ownerWsol,
      tickIds: [t.floorTick],
      tickArrays: floorTickArrays,
    });
    const closed = await client.limitOrder.closeLimitOrder({
      pool: pool.address,
      nftMint: orderNft.publicKey,
      owner: owner.publicKey,
      rentReceiver: ctx.payer.publicKey,
      tickArrays: floorTickArrays,
    });
    instructions.push(...cancelled.tx.instructions, ...closed.tx.instructions);
  } else {
    const emptied = await client.position.removeLiquidityByBps({
      ...accounts,
      tickRanges: [pool.floorRange],
      parameters: {
        minAmountX: new BN(0),
        minAmountY: new BN(0),
        expectedLayoutVersion: null,
        bps: 10_000,
        bitmap: liquidityBitmap([1]),
      },
    });
    instructions.push(...emptied.tx.instructions);
  }

  if (plan.restart.slot === "main") {
    instructions.push(
      ...(await addTokensOnly(dl, pool, owner, 0, pool.mainRange))
    );
  } else {
    const expanded = await client.position.expandPosition({
      pool: pool.address,
      signer: owner.publicKey,
      payer: ctx.payer.publicKey,
      nftMint: pool.nft,
      owner: owner.publicKey,
      tickRanges: [plan.restart.range],
    });
    instructions.push(
      ...expanded.tx.instructions,
      ...(await addTokensOnly(
        dl,
        pool,
        owner,
        plan.restart.index,
        plan.restart.range
      ))
    );
  }
  return { instructions, signers, orderNft: orderNft?.publicKey ?? null };
}

/** Every account of a list of instructions that isn't one of the signers: what a lookup table can hold. */
export function tableAddresses(
  instructions: TransactionInstruction[],
  signers: Keypair[]
): PublicKey[] {
  const skip = new Set(signers.map((s) => s.publicKey.toBase58()));
  const seen = new Map<string, PublicKey>();
  for (const ix of instructions) {
    for (const key of [ix.programId, ...ix.keys.map((k) => k.pubkey)]) {
      const id = key.toBase58();
      if (!skip.has(id)) seen.set(id, key);
    }
  }
  return [...seen.values()];
}

/**
 * Simulates instructions and reads accounts as they would be afterwards.
 * Never throws on a program error: returns it with the logs.
 */
export async function simulateWithAccounts(
  connection: Connection,
  instructions: TransactionInstruction[],
  signers: Keypair[],
  addresses: PublicKey[],
  options: SendOptions = {}
): Promise<{
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  accounts: (Buffer | null)[];
}> {
  const { tx } = await buildTx(connection, instructions, signers, options);
  const sim = await connection.simulateTransaction(tx, {
    sigVerify: true,
    commitment: "confirmed",
    accounts: {
      encoding: "base64",
      addresses: addresses.map((a) => a.toBase58()),
    },
  });
  return {
    err: sim.value.err,
    logs: sim.value.logs ?? [],
    unitsConsumed: sim.value.unitsConsumed ?? 0,
    accounts: (sim.value.accounts ?? []).map((account) =>
      account ? Buffer.from(account.data[0], "base64") : null
    ),
  };
}

/** A pool account's bytes as the SDK's `Pool`. */
export function decodePool(dl: Dlmm, data: Buffer): Pool {
  return dl.client.program.coder.accounts.decode("pool", data) as Pool;
}

/** The program's name for a failed simulation or transaction, from its custom error code. */
export function programErrorCode(err: unknown): number | null {
  const text = JSON.stringify(err ?? null);
  const match = /"Custom":(\d+)/.exec(text);
  return match ? Number(match[1]) : null;
}

/**
 * Top-level instructions and the calls made inside them (CPIs), of a landed
 * transaction, and how deep the deepest call sits: 1 for a top-level
 * instruction, 2 for a call it makes, and so on.
 */
export function instructionCounts(sent: Sent): {
  topLevel: number;
  inner: number;
  total: number;
  depth: number;
} {
  const topLevel =
    sent.response.transaction.message.compiledInstructions.length;
  const groups = sent.response.meta?.innerInstructions ?? [];
  const inner = groups.reduce(
    (sum, group) => sum + group.instructions.length,
    0
  );
  let depth = 1;
  for (const group of groups) {
    for (const ix of group.instructions) {
      // The RPC reports it; web3.js's type doesn't name it.
      const height = (ix as { stackHeight?: number | null }).stackHeight;
      if (typeof height === "number" && height > depth) depth = height;
    }
  }
  return { topLevel, inner, total: topLevel + inner, depth };
}

/** Anchor's tag in front of an event that a program emits by calling itself. */
const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");

export interface DlmmEvent {
  name: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

/** DLMM Pro's events of a landed transaction (evtSwap, evtRemoveLiquidity, ...), in order. */
export function dlmmEvents(dl: Dlmm, sent: Sent): DlmmEvent[] {
  const { response } = sent;
  const keys = response.transaction.message.getAccountKeys({
    accountKeysFromLookups: response.meta?.loadedAddresses,
  });
  const events: DlmmEvent[] = [];
  for (const inner of response.meta?.innerInstructions ?? []) {
    for (const ix of inner.instructions) {
      if (!keys.get(ix.programIdIndex)?.equals(DLMM_PRO_PROGRAM_ID)) continue;
      const data = Buffer.from(utils.bytes.bs58.decode(ix.data));
      if (data.length < 16 || !data.subarray(0, 8).equals(EVENT_IX_TAG))
        continue;
      const event = dl.client.program.coder.events.decode(
        data.subarray(8).toString("base64")
      );
      if (event) events.push(event as DlmmEvent);
    }
  }
  return events;
}

/** Every event of one name, whichever way Anchor cased it. */
export function eventsNamed(events: DlmmEvent[], name: string): DlmmEvent[] {
  return events.filter((e) => e.name.toLowerCase() === name.toLowerCase());
}

// ------------------------------------------------------------- deployment

export interface Deployment {
  executable: boolean;
  lastDeploySlot: number;
  upgradeAuthority: string | null;
  elfBytes: number;
  elfSha256: string;
}

/** An upgradeable program's build: its ELF (program data without header and padding) hashed. */
export async function readDeployment(
  connection: Connection,
  programId: PublicKey
): Promise<Deployment | null> {
  const account = await connection.getAccountInfo(programId, "confirmed");
  if (!account || account.data.length < 36) return null;
  const programData = new PublicKey(account.data.subarray(4, 36));
  const data = await connection.getAccountInfo(programData, "confirmed");
  if (!data) return null;
  let end = data.data.length;
  while (end > 45 && data.data[end - 1] === 0) end--;
  const elf = data.data.subarray(45, end);
  return {
    executable: account.executable,
    lastDeploySlot: Number(data.data.readBigUInt64LE(4)),
    upgradeAuthority:
      data.data[12] === 1
        ? new PublicKey(data.data.subarray(13, 45)).toBase58()
        : null,
    elfBytes: elf.length,
    elfSha256: crypto.createHash("sha256").update(elf).digest("hex"),
  };
}
