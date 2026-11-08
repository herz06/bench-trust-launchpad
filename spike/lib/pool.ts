import BN from "bn.js";
import { Keypair, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import {
  ActivationType,
  CollectFeeMode,
  PodAlignedFeeMarketCapScheduler,
  PoolFeesParams,
  PoolState,
  Quote2Result,
  DepositQuote,
  Swap2Params,
  WithdrawQuote,
  SwapMode,
  decodePodAlignedFeeMarketCapScheduler,
  derivePositionNftAccount,
  getFeeMarketCapBaseFeeNumerator,
  getTokenProgram,
} from "@meteora-ag/cp-amm-sdk";
import { Ctx, Sent, findEvent, sendTx, sleep } from "./tx";
import { SOL_DECIMALS, TOKEN_DECIMALS, Template, bn } from "./template";

export interface TestPool {
  pool: PublicKey;
  position: PublicKey;
  positionNftMint: PublicKey;
  positionNftAccount: PublicKey;
  mint: PublicKey;
  liquidityDelta: BN;
  created: Sent;
}

/**
 * Creates a customizable pool like Bench's launch: token A = our mint, token B =
 * WSOL, range [P_min, global max], token-only position at P_min, OnlyB fees,
 * timestamp activation starting now.
 */
export async function createTestPool(
  ctx: Ctx,
  args: {
    template: Template;
    mint: PublicKey;
    /** Supplies token A and pays the rent (DAMM v2 takes the tokens from the payer). */
    poolPayer: Keypair;
    /** Position owner: becomes the position NFT's authority. */
    creator: PublicKey;
    tokenAAmount: bigint;
    poolFees: PoolFeesParams;
    label: string;
    /** Position NFT mint keypair; random if not given. */
    positionNft?: Keypair;
  }
): Promise<TestPool> {
  const nft = args.positionNft ?? Keypair.generate();
  const sqrtMinPrice = bn(args.template.sqrtMinPrice);
  const sqrtMaxPrice = bn(args.template.sqrtMaxPrice);
  const tokenAAmount = bn(args.tokenAAmount);
  const liquidityDelta = ctx.cpAmm.preparePoolCreationSingleSide({
    tokenAAmount,
    minSqrtPrice: sqrtMinPrice,
    maxSqrtPrice: sqrtMaxPrice,
    initSqrtPrice: sqrtMinPrice,
    collectFeeMode: CollectFeeMode.OnlyB,
  });
  const { tx, pool, position } = await ctx.cpAmm.createCustomPool({
    payer: args.poolPayer.publicKey,
    creator: args.creator,
    positionNft: nft.publicKey,
    tokenAMint: args.mint,
    tokenBMint: NATIVE_MINT,
    tokenAAmount,
    tokenBAmount: new BN(0),
    sqrtMinPrice,
    sqrtMaxPrice,
    liquidityDelta,
    initSqrtPrice: sqrtMinPrice,
    poolFees: args.poolFees,
    hasAlphaVault: false,
    activationType: ActivationType.Timestamp,
    collectFeeMode: CollectFeeMode.OnlyB,
    activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID,
    tokenBProgram: TOKEN_PROGRAM_ID,
  });
  const created = await sendTx(
    ctx,
    tx,
    [ctx.payer, args.poolPayer, nft],
    args.label
  );
  return {
    pool,
    position,
    positionNftMint: nft.publicKey,
    positionNftAccount: derivePositionNftAccount(nft.publicKey),
    mint: args.mint,
    liquidityDelta,
    created,
  };
}

/** Decodes the pool's stored base fee (pod-aligned market-cap scheduler layout). */
export function storedBaseFee(
  state: PoolState
): PodAlignedFeeMarketCapScheduler {
  return decodePodAlignedFeeMarketCapScheduler(
    Buffer.from(state.poolFees.baseFee.baseFeeInfo.data)
  );
}

/** The chain's clock (unix seconds) at the latest confirmed slot. */
export async function chainTime(ctx: Ctx): Promise<number> {
  for (let i = 0; i < 10; i++) {
    const slot = await ctx.connection.getSlot("confirmed");
    const time = await ctx.connection.getBlockTime(slot).catch(() => null);
    if (time !== null) return time;
    await sleep(1000);
  }
  throw new Error("No block time from the RPC");
}

/** Waits until the chain's clock reaches `target` (unix seconds). */
export async function waitForChainTime(
  ctx: Ctx,
  target: number
): Promise<number> {
  for (;;) {
    const now = await chainTime(ctx);
    if (now >= target) return now;
    console.log(`  waiting for the chain clock: ${target - now} s to go`);
    await sleep(Math.min(15, target - now) * 1000);
  }
}

/** Timestamp (or slot) the fee and activation checks will see, never before activation. */
export async function currentPoint(ctx: Ctx, state: PoolState): Promise<BN> {
  const slot = await ctx.connection.getSlot("confirmed");
  let point: number;
  if (state.activationType === ActivationType.Slot) {
    point = slot;
  } else {
    const time = await ctx.connection.getBlockTime(slot).catch(() => null);
    point = time ?? Math.floor(Date.now() / 1000);
  }
  return BN.max(new BN(point), state.activationPoint);
}

export interface SwapResultData {
  includedFeeInputAmount: BN;
  excludedFeeInputAmount: BN;
  amountLeft: BN;
  outputAmount: BN;
  nextSqrtPrice: BN;
  claimingFee: BN;
  protocolFee: BN;
  compoundingFee: BN;
  referralFee: BN;
}

export interface SwapEvent {
  pool: PublicKey;
  tradeDirection: number;
  collectFeeMode: number;
  hasReferral: boolean;
  params: { amount0: BN; amount1: BN; swapMode: number };
  swapResult: SwapResultData;
  reserveAAmount: BN;
  reserveBAmount: BN;
  currentTimestamp: BN;
}

/** Total trading fee of a swap: LP share + protocol + referral (+ compounding, 0 here). */
export function totalFee(r: SwapResultData): BN {
  return r.claimingFee
    .add(r.protocolFee)
    .add(r.referralFee)
    .add(r.compoundingFee);
}

export async function quoteSwap(
  ctx: Ctx,
  state: PoolState,
  args: {
    inputMint: PublicKey;
    amountIn: BN;
    swapMode?: SwapMode.ExactIn | SwapMode.PartialFill;
    slippageBps?: number;
    hasReferral?: boolean;
  }
): Promise<Quote2Result> {
  return ctx.cpAmm.getQuote2({
    inputTokenMint: args.inputMint,
    slippage: args.slippageBps ?? 100,
    currentPoint: await currentPoint(ctx, state),
    poolState: state,
    tokenADecimal: TOKEN_DECIMALS,
    tokenBDecimal: SOL_DECIMALS,
    hasReferral: args.hasReferral ?? false,
    swapMode: args.swapMode ?? SwapMode.ExactIn,
    amountIn: args.amountIn,
  });
}

/** Quotes, swaps and returns the quote next to the on-chain EvtSwap2 for comparison. */
export async function swap(
  ctx: Ctx,
  args: {
    pool: PublicKey;
    trader: Keypair;
    inputMint: PublicKey;
    amountIn: BN;
    swapMode?: SwapMode.ExactIn | SwapMode.PartialFill;
    /** Defaults to the quote's minimum with `slippageBps`. */
    minimumAmountOut?: BN;
    slippageBps?: number;
    referralTokenAccount?: PublicKey | null;
    label: string;
  }
): Promise<{
  before: PoolState;
  quote: Quote2Result;
  sent: Sent;
  event: SwapEvent;
}> {
  const before = await ctx.cpAmm.fetchPoolState(args.pool);
  const swapMode = args.swapMode ?? SwapMode.ExactIn;
  const quote = await quoteSwap(ctx, before, {
    inputMint: args.inputMint,
    amountIn: args.amountIn,
    swapMode,
    slippageBps: args.slippageBps,
    hasReferral: Boolean(args.referralTokenAccount),
  });
  const outputMint = args.inputMint.equals(before.tokenAMint)
    ? before.tokenBMint
    : before.tokenAMint;
  const params = {
    payer: args.trader.publicKey,
    pool: args.pool,
    inputTokenMint: args.inputMint,
    outputTokenMint: outputMint,
    tokenAMint: before.tokenAMint,
    tokenBMint: before.tokenBMint,
    tokenAVault: before.tokenAVault,
    tokenBVault: before.tokenBVault,
    tokenAProgram: getTokenProgram(before.tokenAFlag),
    tokenBProgram: getTokenProgram(before.tokenBFlag),
    referralTokenAccount: args.referralTokenAccount ?? null,
    poolState: before,
    swapMode,
    amountIn: args.amountIn,
    minimumAmountOut:
      args.minimumAmountOut ?? quote.minimumAmountOut ?? new BN(0),
  } as Swap2Params;
  const tx = await ctx.cpAmm.swap2(params);
  const sent = await sendTx(ctx, tx, [ctx.payer, args.trader], args.label);
  return {
    before,
    quote,
    sent,
    event: findEvent(sent, "EvtSwap2") as SwapEvent,
  };
}

export interface LiquidityChangeEvent {
  pool: PublicKey;
  position: PublicKey;
  owner: PublicKey;
  tokenAAmount: BN;
  tokenBAmount: BN;
  reserveAAmount: BN;
  reserveBAmount: BN;
  liquidityDelta: BN;
  changeType: number;
}

/** permanent_lock_position: locks `liquidity` of the position forever (it keeps trading and earning). */
export async function lockPermanently(
  ctx: Ctx,
  args: { pool: TestPool; owner: Keypair; liquidity: BN; label: string }
): Promise<{
  sent: Sent;
  event: { lockLiquidityAmount: BN; totalPermanentLockedLiquidity: BN };
}> {
  const tx = await ctx.cpAmm.permanentLockPosition({
    owner: args.owner.publicKey,
    position: args.pool.position,
    positionNftAccount: args.pool.positionNftAccount,
    pool: args.pool.pool,
    unlockedLiquidity: args.liquidity,
  });
  const sent = await sendTx(ctx, tx, [ctx.payer, args.owner], args.label);
  return { sent, event: findEvent(sent, "EvtPermanentLockPosition") };
}

/** Builds remove_all_liquidity for the owner (SOL arrives unwrapped). Thresholds are minimum amounts out. */
export async function buildRemoveAll(
  ctx: Ctx,
  args: { pool: TestPool; owner: Keypair; state: PoolState; minA: BN; minB: BN }
) {
  return ctx.cpAmm.removeAllLiquidity({
    owner: args.owner.publicKey,
    pool: args.pool.pool,
    position: args.pool.position,
    positionNftAccount: args.pool.positionNftAccount,
    tokenAAmountThreshold: args.minA,
    tokenBAmountThreshold: args.minB,
    tokenAMint: args.state.tokenAMint,
    tokenBMint: args.state.tokenBMint,
    tokenAVault: args.state.tokenAVault,
    tokenBVault: args.state.tokenBVault,
    tokenAProgram: getTokenProgram(args.state.tokenAFlag),
    tokenBProgram: getTokenProgram(args.state.tokenBFlag),
    vestings: [],
    currentPoint: await currentPoint(ctx, args.state),
  });
}

/** remove_all_liquidity with the SDK's withdraw quote as the expectation (minimums at -1%). */
export async function removeAll(
  ctx: Ctx,
  args: { pool: TestPool; owner: Keypair; label: string }
): Promise<{
  before: PoolState;
  quote: WithdrawQuote;
  sent: Sent;
  event: LiquidityChangeEvent;
}> {
  const before = await ctx.cpAmm.fetchPoolState(args.pool.pool);
  const position = await ctx.cpAmm.fetchPositionState(args.pool.position);
  const quote = ctx.cpAmm.getWithdrawQuote({
    liquidityDelta: position.unlockedLiquidity,
    minSqrtPrice: before.sqrtMinPrice,
    maxSqrtPrice: before.sqrtMaxPrice,
    sqrtPrice: before.sqrtPrice,
    collectFeeMode: before.collectFeeMode,
    tokenAAmount: before.tokenAAmount,
    tokenBAmount: before.tokenBAmount,
    liquidity: before.liquidity,
  });
  const tx = await buildRemoveAll(ctx, {
    pool: args.pool,
    owner: args.owner,
    state: before,
    minA: quote.outAmountA.muln(99).divn(100),
    minB: quote.outAmountB.muln(99).divn(100),
  });
  const sent = await sendTx(ctx, tx, [ctx.payer, args.owner], args.label);
  return { before, quote, sent, event: findEvent(sent, "EvtLiquidityChange") };
}

/** Base fee numerator the scheduler charges at the pool's current price and `point` (SDK mirror of the program). */
export function baseFeeNumeratorAt(state: PoolState, point: BN): BN {
  const f = storedBaseFee(state);
  return getFeeMarketCapBaseFeeNumerator(
    f.cliffFeeNumerator,
    f.numberOfPeriod,
    f.sqrtPriceStepBps,
    f.schedulerExpirationDuration,
    f.reductionFactor,
    f.baseFeeMode,
    point,
    state.activationPoint,
    state.poolFees.initSqrtPrice,
    state.sqrtPrice
  );
}

/** Builds swap2 without the SDK's quote, the way Bench's program will build it. */
export async function buildSwapNoQuote(
  ctx: Ctx,
  args: {
    state: PoolState;
    pool: PublicKey;
    trader: PublicKey;
    inputMint: PublicKey;
    swapMode: SwapMode.ExactIn | SwapMode.PartialFill;
    amountIn: BN;
    minimumAmountOut: BN;
    referralTokenAccount?: PublicKey | null;
  }
) {
  const s = args.state;
  return ctx.cpAmm.swap2({
    payer: args.trader,
    pool: args.pool,
    inputTokenMint: args.inputMint,
    outputTokenMint: args.inputMint.equals(s.tokenAMint)
      ? s.tokenBMint
      : s.tokenAMint,
    tokenAMint: s.tokenAMint,
    tokenBMint: s.tokenBMint,
    tokenAVault: s.tokenAVault,
    tokenBVault: s.tokenBVault,
    tokenAProgram: getTokenProgram(s.tokenAFlag),
    tokenBProgram: getTokenProgram(s.tokenBFlag),
    referralTokenAccount: args.referralTokenAccount ?? null,
    poolState: s,
    swapMode: args.swapMode,
    amountIn: args.amountIn,
    minimumAmountOut: args.minimumAmountOut,
  } as Swap2Params);
}

/** Deposit quote for adding `tokens` of token A at the pool's current price: liquidity and SOL needed (rounded up). */
export function depositQuoteForTokens(
  ctx: Ctx,
  state: PoolState,
  tokens: BN
): DepositQuote {
  return ctx.cpAmm.getDepositQuote({
    inAmount: tokens,
    isTokenA: true,
    minSqrtPrice: state.sqrtMinPrice,
    maxSqrtPrice: state.sqrtMaxPrice,
    sqrtPrice: state.sqrtPrice,
    collectFeeMode: state.collectFeeMode,
    tokenAAmount: state.tokenAAmount,
    tokenBAmount: state.tokenBAmount,
    liquidity: state.liquidity,
  });
}

/** add_liquidity to the owner's existing position; maxA/maxB are the on-chain maximums (SOL is wrapped for B). */
export async function buildAddLiquidity(
  ctx: Ctx,
  args: {
    pool: TestPool;
    owner: Keypair;
    state: PoolState;
    liquidityDelta: BN;
    maxA: BN;
    maxB: BN;
  }
) {
  const s = args.state;
  return ctx.cpAmm.addLiquidity({
    owner: args.owner.publicKey,
    position: args.pool.position,
    pool: args.pool.pool,
    positionNftAccount: args.pool.positionNftAccount,
    liquidityDelta: args.liquidityDelta,
    maxAmountTokenA: args.maxA,
    maxAmountTokenB: args.maxB,
    tokenAAmountThreshold: args.maxA,
    tokenBAmountThreshold: args.maxB,
    tokenAMint: s.tokenAMint,
    tokenBMint: s.tokenBMint,
    tokenAVault: s.tokenAVault,
    tokenBVault: s.tokenBVault,
    tokenAProgram: getTokenProgram(s.tokenAFlag),
    tokenBProgram: getTokenProgram(s.tokenBFlag),
  });
}

/**
 * claim_position_fee to the owner (the program stand-in). The owner also pays the
 * temporary WSOL account's rent, which the unwrap returns, so its SOL rises by
 * exactly the claimed fee.
 */
export async function claimFees(
  ctx: Ctx,
  args: { pool: TestPool; owner: Keypair; state: PoolState; label: string }
): Promise<{ sent: Sent; event: { feeAClaimed: BN; feeBClaimed: BN } }> {
  const s = args.state;
  const tx = await ctx.cpAmm.claimPositionFee({
    owner: args.owner.publicKey,
    pool: args.pool.pool,
    position: args.pool.position,
    positionNftAccount: args.pool.positionNftAccount,
    tokenAVault: s.tokenAVault,
    tokenBVault: s.tokenBVault,
    tokenAMint: s.tokenAMint,
    tokenBMint: s.tokenBMint,
    tokenAProgram: getTokenProgram(s.tokenAFlag),
    tokenBProgram: getTokenProgram(s.tokenBFlag),
    feePayer: args.owner.publicKey,
  });
  const sent = await sendTx(ctx, tx, [ctx.payer, args.owner], args.label);
  return { sent, event: findEvent(sent, "EvtClaimPositionFee") };
}
