/**
 * 01-concentrated-pool
 *
 * docs/damm-v2.md §4 item 1: concentrated pool from the template start to the
 * global maximum, quote amount 0, position NFT held by a PDA, math precise at
 * that bound.
 * docs/fee-schedule.md §5 items 2 and 3: the market-cap scheduler works on this
 * pool type (custom range, OnlyB) and accepts 19 periods / step 22,803.
 * docs/token-order-requirement.md: how DAMM v2 assigns A and B.
 * docs/creator-withdrawal-model.md, Template: sqrt_min_price [VERIFY].
 *
 * Run: npx ts-node scripts/01-concentrated-pool.ts
 */
import BN from "bn.js";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  getAccount,
  getMint,
} from "@solana/spl-token";
import {
  CURRENT_POOL_VERSION,
  CpAmm,
  PoolState,
  SwapMode,
  decodeFeeMarketCapSchedulerParams,
  getFeeMarketCapBaseFeeNumeratorByPeriod,
  getFeeMarketCapSchedulerParams,
  getSqrtPriceFromPrice,
  validateFeeMarketCapScheduler,
} from "@meteora-ag/cp-amm-sdk";
import {
  connectDevnet,
  loadWallets,
  solscanAccount,
  solscanTx,
} from "../lib/env";
import {
  createTestToken,
  grindMint,
  mintSortingAfterWsol,
  sortsBeforeWsol,
} from "../lib/mint";
import {
  createTestPool,
  currentPoint,
  storedBaseFee,
  swap,
  totalFee,
  TestPool,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  DOC_FEE,
  DOC_SQRT_MIN_PRICE,
  DOC_TIERS,
  Decimal,
  SOL_DECIMALS,
  TOKEN_DECIMALS,
  Template,
  U32_MAX,
  U64_MAX,
  big,
  bn,
  curveMarketCapSol,
  curveSqrtPrice,
  curveTokensOut,
  docBaseFee,
  fmtSol,
  fmtTokens,
  marketCapSol,
  poolFeesFor,
  relErr,
  templateFor,
} from "../lib/template";
import { Ctx, errorSummary, findEvent, topUp } from "../lib/tx";

/** The repo's sample program id; stands in for Bench's program when deriving a PDA. */
const PLACEHOLDER_PROGRAM_ID = new PublicKey(
  "FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2"
);
/** Buys quoted against the doc's curve (SOL), plus u64::MAX lamports. */
const QUOTE_AMOUNTS_SOL = [
  0.001, 0.01, 0.1, 1, 10, 50, 1_000, 1_000_000, 1_000_000_000,
];
const QUOTE_TOLERANCE = 1e-8;
const REAL_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
const MAX_DUST_BASE_UNITS = 10n;

run(async () => {
  const report = new Report("01-concentrated-pool");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  const saved: Record<string, unknown> = { template: t };

  // ---------------------------------------------------------------- template
  const priceSolPerToken = new Decimal(t.m0Sol).div(t.supplyTokens).toFixed(40);
  const sdkSqrt = big(
    getSqrtPriceFromPrice(priceSolPerToken, TOKEN_DECIMALS, SOL_DECIMALS)
  );
  report.check(
    "template",
    "sqrt_min_price = doc value",
    t.sqrtMinPrice === DOC_SQRT_MIN_PRICE,
    `exact integer sqrt ${t.sqrtMinPrice}, doc ${DOC_SQRT_MIN_PRICE}`
  );
  if (sdkSqrt === t.sqrtMinPrice) {
    report.check(
      "template",
      "SDK getSqrtPriceFromPrice",
      true,
      `${sdkSqrt}, same as the exact value`
    );
  } else {
    report.measure(
      "template",
      "SDK getSqrtPriceFromPrice",
      `${sdkSqrt}: ${sdkSqrt - t.sqrtMinPrice} units from exact (relative ${relErr(sdkSqrt, t.sqrtMinPrice).toExponential(1)}, Decimal precision); pools use the exact value`
    );
  }

  // ---------------------------------------------------------- fee parameters
  const sdkBaseFee = getFeeMarketCapSchedulerParams(
    DOC_FEE.startingFeeBps,
    DOC_FEE.endingFeeBps,
    DOC_FEE.baseFeeMode,
    DOC_FEE.numberOfPeriod,
    DOC_FEE.finalMarketCapSol / DOC_FEE.m0Sol,
    U32_MAX
  );
  const d = decodeFeeMarketCapSchedulerParams(Buffer.from(sdkBaseFee.data));
  const fromSdk = {
    cliffFeeNumerator: d.cliffFeeNumerator.toNumber(),
    numberOfPeriod: d.numberOfPeriod,
    sqrtPriceStepBps: d.sqrtPriceStepBps,
    reductionFactor: d.reductionFactor.toNumber(),
    baseFeeMode: d.baseFeeMode,
  };
  const fromDoc = {
    cliffFeeNumerator: DOC_FEE.cliffFeeNumerator,
    numberOfPeriod: DOC_FEE.numberOfPeriod,
    sqrtPriceStepBps: DOC_FEE.sqrtPriceStepBps,
    reductionFactor: DOC_FEE.reductionFactor,
    baseFeeMode: DOC_FEE.baseFeeMode,
  };
  report.check(
    "fee 3",
    "SDK helper reproduces the doc's parameters",
    JSON.stringify(fromSdk) === JSON.stringify(fromDoc),
    `cliff ${fromSdk.cliffFeeNumerator}, periods ${fromSdk.numberOfPeriod}, step ${fromSdk.sqrtPriceStepBps} bps, reduction ${fromSdk.reductionFactor}, mode ${fromSdk.baseFeeMode} (priceMultiple ${DOC_FEE.finalMarketCapSol / DOC_FEE.m0Sol})`
  );
  const docFee = docBaseFee(U32_MAX);
  report.check(
    "fee 3",
    "explicit encoding = SDK helper output",
    Buffer.from(docFee.data).equals(Buffer.from(sdkBaseFee.data)),
    `${docFee.data.length}-byte struct, expiration u32::MAX = ${U32_MAX} s`
  );
  let sdkValid = false;
  let sdkValidError = "";
  try {
    sdkValid = validateFeeMarketCapScheduler(
      new BN(DOC_FEE.cliffFeeNumerator),
      DOC_FEE.numberOfPeriod,
      new BN(DOC_FEE.sqrtPriceStepBps),
      new BN(DOC_FEE.reductionFactor),
      new BN(U32_MAX),
      DOC_FEE.baseFeeMode,
      CURRENT_POOL_VERSION
    );
  } catch (e) {
    sdkValidError = errorSummary(e);
  }
  report.check(
    "fee 3",
    "SDK validation (mirrors the program's checks)",
    sdkValid,
    sdkValid ? "accepted" : sdkValidError
  );

  const tiers = DOC_TIERS.map((row) => {
    const ratio = 1 + (row.tier * DOC_FEE.sqrtPriceStepBps) / 10_000;
    const marketCap = DOC_FEE.m0Sol * ratio * ratio;
    const feeNumerator = getFeeMarketCapBaseFeeNumeratorByPeriod(
      new BN(DOC_FEE.cliffFeeNumerator),
      DOC_FEE.numberOfPeriod,
      new BN(row.tier),
      new BN(DOC_FEE.reductionFactor),
      DOC_FEE.baseFeeMode
    ).toNumber();
    const feePct = feeNumerator / 1e7;
    return {
      ...row,
      marketCap,
      feePct: feePct,
      docFeePct: row.feePct,
      ok:
        Math.abs(marketCap - row.fromMarketCapSol) <= 1 &&
        Math.abs(feePct - row.feePct) < 1e-9,
    };
  });
  report.check(
    "fee 3",
    "tier table from the parameters = doc table",
    tiers.every((r) => r.ok),
    tiers.every((r) => r.ok)
      ? "all 20 tiers: boundaries within 1 SOL, fees exact (1.50% … 0.36%)"
      : `mismatch at tiers ${tiers
          .filter((r) => !r.ok)
          .map((r) => r.tier)
          .join(", ")}`
  );
  saved.tiers = tiers;

  // ------------------------------------------------------------------ pool A
  await topUp(ctx, w.owner.publicKey, 0.3 * LAMPORTS_PER_SOL, "fund owner");
  const groundA = grindMint();
  report.check(
    "token order",
    "ground mint sorts before WSOL (raw bytes)",
    sortsBeforeWsol(groundA.keypair.publicKey),
    `${groundA.keypair.publicKey.toBase58()} after ${groundA.attempts} attempts`
  );
  const tokenA = await createTestToken(ctx, {
    mint: groundA.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "create mint A",
  });
  const mintA = await getMint(connection, tokenA.mint, "confirmed");
  report.check(
    "template",
    "mint: full supply, 6 decimals, no mint or freeze authority",
    mintA.supply === t.supply &&
      mintA.decimals === 6 &&
      mintA.mintAuthority === null &&
      mintA.freezeAuthority === null,
    `${fmtTokens(mintA.supply)}, decimals ${mintA.decimals}, mint authority ${mintA.mintAuthority?.toBase58() ?? "none"}, freeze ${mintA.freezeAuthority?.toBase58() ?? "none"}`
  );

  const ownerBefore = await connection.getBalance(w.owner.publicKey);
  const poolA = await createTestPool(ctx, {
    template: t,
    mint: tokenA.mint,
    poolPayer: w.owner,
    creator: w.owner.publicKey,
    tokenAAmount: t.supply,
    poolFees: poolFeesFor(docFee),
    label: "create pool A",
  });
  const ownerAfter = await connection.getBalance(w.owner.publicKey);
  report.info(
    "damm 1",
    "pool A created",
    `${poolA.pool.toBase58()}: ${solscanTx(poolA.created.signature)} (${poolA.created.computeUnits} CU, ${poolA.created.sizeBytes} bytes)`
  );
  const a = await ctx.cpAmm.fetchPoolState(poolA.pool);
  await checkPoolA(
    report,
    ctx,
    t,
    poolA,
    a,
    tokenA.recipientAta,
    ownerBefore - ownerAfter,
    saved
  );

  // ------------------------------------------------- precision at the bound
  await checkQuotes(report, ctx, t, a, saved);

  // ---------------------------------------------- real swaps vs SDK quotes
  await topUp(ctx, w.holder.publicKey, 0.05 * LAMPORTS_PER_SOL, "fund holder");
  const buy = await swap(ctx, {
    pool: poolA.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(REAL_BUY_LAMPORTS),
    label: "buy 0.01 SOL",
  });
  const b = buy.event.swapResult;
  const buyMatches =
    b.outputAmount.eq(buy.quote.outputAmount) &&
    b.excludedFeeInputAmount.eq(buy.quote.excludedFeeInputAmount) &&
    b.claimingFee.eq(buy.quote.claimingFee) &&
    b.protocolFee.eq(buy.quote.protocolFee) &&
    b.nextSqrtPrice.eq(buy.quote.nextSqrtPrice);
  report.check(
    "damm 1",
    "on-chain buy = SDK quote",
    buyMatches,
    `${fmtSol(b.includedFeeInputAmount)} in → ${fmtTokens(b.outputAmount)} (quote ${fmtTokens(buy.quote.outputAmount)}): ${solscanTx(buy.sent.signature)}`
  );
  const buyFee = big(totalFee(b));
  const closedTokens = curveTokensOut(t, big(b.excludedFeeInputAmount));
  report.check(
    "damm 1",
    "on-chain buy follows the doc's curve",
    relErr(big(b.outputAmount), closedTokens) < QUOTE_TOLERANCE,
    `${fmtTokens(b.outputAmount)} vs supply·S/(M0+S) = ${fmtTokens(closedTokens)}`
  );
  report.check(
    "fee 2",
    "buy at the start pays 1.50%",
    buyFee * 10_000n === big(b.includedFeeInputAmount) * 150n,
    `fee ${fmtSol(buyFee)} on ${fmtSol(b.includedFeeInputAmount)}, taken from the SOL input`
  );
  report.check(
    "fee split",
    "protocol share 20%, LP share 80%",
    big(b.protocolFee) * 5n === buyFee &&
      big(b.claimingFee) * 5n === buyFee * 4n,
    `protocol ${fmtSol(b.protocolFee)}, LP ${fmtSol(b.claimingFee)}, referral ${fmtSol(b.referralFee)}`
  );

  const sell = await swap(ctx, {
    pool: poolA.pool,
    trader: w.holder,
    inputMint: tokenA.mint,
    amountIn: b.outputAmount,
    label: "sell back",
  });
  const s = sell.event.swapResult;
  const sellFee = big(totalFee(s));
  report.check(
    "damm 1",
    "on-chain sell = SDK quote",
    s.outputAmount.eq(sell.quote.outputAmount) &&
      s.claimingFee.eq(sell.quote.claimingFee) &&
      s.nextSqrtPrice.eq(sell.quote.nextSqrtPrice),
    `${fmtTokens(s.includedFeeInputAmount)} in → ${fmtSol(s.outputAmount)} (quote ${fmtSol(sell.quote.outputAmount)}): ${solscanTx(sell.sent.signature)}`
  );
  const sellRate = new Decimal(sellFee.toString()).div(
    (big(s.outputAmount) + sellFee).toString()
  );
  report.check(
    "fee 2",
    "sell pays 1.50%, in SOL",
    sellRate.sub(0.015).abs().lt(1e-6),
    `fee ${fmtSol(sellFee)} = ${sellRate.mul(100).toFixed(4)}% of the gross SOL out`
  );
  const afterTrip = await ctx.cpAmm.fetchPoolState(poolA.pool);
  report.info(
    "damm 1",
    "price after buy and sell back",
    `sqrt price ${big(afterTrip.sqrtPrice) - t.sqrtMinPrice} units above sqrt_min_price (fees are kept outside the reserves)`
  );
  saved.swaps = {
    buy: { quote: buy.quote, event: buy.event, signature: buy.sent.signature },
    sell: {
      quote: sell.quote,
      event: sell.event,
      signature: sell.sent.signature,
    },
  };

  // ------------------------------------------- pool B: creator is a PDA
  const [pda] = PublicKey.findProgramAddressSync(
    [Buffer.from("position_owner")],
    PLACEHOLDER_PROGRAM_ID
  );
  report.check(
    "damm 1",
    "PDA creator is off-curve",
    !PublicKey.isOnCurve(pda.toBytes()),
    `${pda.toBase58()} (PDA of a placeholder program id)`
  );
  const groundB = grindMint();
  const tokenB = await createTestToken(ctx, {
    mint: groundB.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "create mint B",
  });
  try {
    const poolB = await createTestPool(ctx, {
      template: t,
      mint: tokenB.mint,
      poolPayer: w.owner,
      creator: pda,
      tokenAAmount: t.supply,
      poolFees: poolFeesFor(docFee),
      label: "create pool B (PDA creator)",
    });
    const bState = await ctx.cpAmm.fetchPoolState(poolB.pool);
    const nft = await getAccount(
      connection,
      poolB.positionNftAccount,
      "confirmed",
      TOKEN_2022_PROGRAM_ID
    );
    report.check(
      "damm 1",
      "position NFT held by a PDA",
      nft.owner.equals(pda) && nft.amount === 1n && bState.creator.equals(pda),
      `NFT account ${poolB.positionNftAccount.toBase58()} authority ${nft.owner.toBase58()}, amount ${nft.amount}; pool creator ${bState.creator.toBase58()}: ${solscanTx(poolB.created.signature)}`
    );
    saved.poolB = { ...poolB, created: poolB.created.signature, pda };
  } catch (e) {
    report.check(
      "damm 1",
      "position NFT held by a PDA",
      false,
      `pool creation with a PDA creator failed: ${errorSummary(e)}`
    );
  }

  // ------------------------- pool C: a mint that sorts after WSOL as token A
  const keyC = mintSortingAfterWsol();
  const tokenC = await createTestToken(ctx, {
    mint: keyC,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "create mint C (sorts after WSOL)",
  });
  try {
    const poolC = await createTestPool(ctx, {
      template: t,
      mint: tokenC.mint,
      poolPayer: w.owner,
      creator: w.owner.publicKey,
      tokenAAmount: t.supply,
      poolFees: poolFeesFor(docFee),
      label: "create pool C (unsorted pair)",
    });
    const cState = await ctx.cpAmm.fetchPoolState(poolC.pool);
    report.check(
      "token order",
      "DAMM v2 keeps A and B as passed (doesn't sort)",
      cState.tokenAMint.equals(tokenC.mint) &&
        cState.tokenBMint.equals(NATIVE_MINT),
      `token A = ${cState.tokenAMint.toBase58()} although it sorts after WSOL: ${solscanTx(poolC.created.signature)}`
    );
    saved.poolC = { ...poolC, created: poolC.created.signature };
  } catch (e) {
    report.info(
      "token order",
      "DAMM v2 rejected an unsorted pair",
      `${errorSummary(e)} (grinding makes this irrelevant for Bench)`
    );
  }

  saved.poolA = {
    ...poolA,
    created: poolA.created.signature,
    mint: tokenA.mint,
  };
  report.finish(saved);
});

async function checkPoolA(
  report: Report,
  ctx: Ctx,
  t: Template,
  poolA: TestPool,
  a: PoolState,
  vaultWalletAta: PublicKey,
  ownerSpentLamports: number,
  saved: Record<string, unknown>
) {
  const { connection } = ctx;
  report.check(
    "token order",
    "pool A: our mint is token A, WSOL is token B",
    a.tokenAMint.equals(poolA.mint) && a.tokenBMint.equals(NATIVE_MINT),
    `A ${a.tokenAMint.toBase58()}, B ${a.tokenBMint.toBase58()}`
  );
  report.check(
    "damm 1",
    "range = [template start, global maximum], price at the start",
    big(a.sqrtMinPrice) === t.sqrtMinPrice &&
      big(a.sqrtPrice) === t.sqrtMinPrice &&
      big(a.sqrtMaxPrice) === t.sqrtMaxPrice,
    `min ${a.sqrtMinPrice}, price ${a.sqrtPrice}, max ${a.sqrtMaxPrice}`
  );
  report.check(
    "damm 1",
    "collect fee mode OnlyB",
    a.collectFeeMode === 1,
    `collect_fee_mode ${a.collectFeeMode}`
  );

  const vaultA = await connection.getTokenAccountBalance(
    a.tokenAVault,
    "confirmed"
  );
  const vaultB = await connection.getTokenAccountBalance(
    a.tokenBVault,
    "confirmed"
  );
  const left = await connection.getTokenAccountBalance(
    vaultWalletAta,
    "confirmed"
  );
  const deposited = BigInt(vaultA.value.amount);
  const dust = BigInt(left.value.amount);
  const init = findEvent(poolA.created, "EvtInitializePool");
  report.check(
    "damm 1",
    "quote amount 0 (token-only position)",
    big(init.tokenBAmount) === 0n &&
      big(init.totalAmountB) <= 1n &&
      vaultB.value.amount === init.totalAmountB.toString(),
    `the position deposited ${init.tokenBAmount} lamports; the program adds a ${init.totalAmountB}-lamport WSOL minimum to the reserve (SOL vault ${vaultB.value.amount} lamports, so the pool payer needs 1 lamport of WSOL)`
  );
  report.check(
    "damm 1",
    "full supply in the position",
    deposited + dust === t.supply &&
      dust <= MAX_DUST_BASE_UNITS &&
      big(a.tokenAAmount) === deposited,
    `${fmtTokens(deposited)} in the pool, ${dust} base units of dust left in the vault wallet`
  );

  // Independent liquidity: L = A * sqrtU * sqrtL / (sqrtU - sqrtL), Q64 inputs.
  const independentL =
    (t.supply * t.sqrtMaxPrice * t.sqrtMinPrice) /
    (t.sqrtMaxPrice - t.sqrtMinPrice);
  report.check(
    "damm 1",
    "liquidity: on-chain = SDK = independent formula",
    big(a.liquidity) === big(poolA.liquidityDelta) &&
      relErr(big(a.liquidity), independentL) < 1e-12,
    `on-chain ${a.liquidity}, SDK ${poolA.liquidityDelta}, independent ${independentL} (diff ${big(a.liquidity) - independentL})`
  );

  const position = await ctx.cpAmm.fetchPositionState(poolA.position);
  report.check(
    "damm 1",
    "position holds all liquidity, unlocked",
    position.unlockedLiquidity.eq(a.liquidity) &&
      position.permanentLockedLiquidity.isZero() &&
      position.pool.equals(poolA.pool),
    `unlocked ${position.unlockedLiquidity}, locked ${position.permanentLockedLiquidity}`
  );
  const nft = await getAccount(
    connection,
    poolA.positionNftAccount,
    "confirmed",
    TOKEN_2022_PROGRAM_ID
  );
  report.info(
    "damm 1",
    "position NFT",
    `Token-2022 NFT ${poolA.positionNftMint.toBase58()}, authority ${nft.owner.toBase58()} (the creator)`
  );

  // Fees as stored on-chain.
  const stored = storedBaseFee(a);
  const storedOk =
    stored.baseFeeMode === DOC_FEE.baseFeeMode &&
    stored.cliffFeeNumerator.toNumber() === DOC_FEE.cliffFeeNumerator &&
    stored.numberOfPeriod === DOC_FEE.numberOfPeriod &&
    stored.sqrtPriceStepBps === DOC_FEE.sqrtPriceStepBps &&
    stored.reductionFactor.toNumber() === DOC_FEE.reductionFactor &&
    stored.schedulerExpirationDuration === U32_MAX;
  report.check(
    "fee 2",
    "market-cap scheduler accepted on a custom concentrated OnlyB pool",
    storedOk,
    `stored mode ${stored.baseFeeMode}: the pool exists with the scheduler`
  );
  report.check(
    "fee 3",
    "stored parameters = doc (19 periods, step 22,803 accepted)",
    storedOk,
    `cliff ${stored.cliffFeeNumerator}, periods ${stored.numberOfPeriod}, step ${stored.sqrtPriceStepBps}, reduction ${stored.reductionFactor}, expiration ${stored.schedulerExpirationDuration} s`
  );
  report.check(
    "fee 2",
    "fee reference price = start price",
    big(a.poolFees.initSqrtPrice) === t.sqrtMinPrice,
    `init_sqrt_price ${a.poolFees.initSqrtPrice}`
  );
  report.check(
    "fee 2",
    "dynamic fee off",
    a.poolFees.dynamicFee.initialized === 0,
    `dynamic_fee.initialized ${a.poolFees.dynamicFee.initialized}`
  );
  report.check(
    "fee split",
    "pool's protocol fee 20%, referral 20% of it",
    a.poolFees.protocolFeePercent === 20 &&
      a.poolFees.referralFeePercent === 20,
    `protocol_fee_percent ${a.poolFees.protocolFeePercent}, referral_fee_percent ${a.poolFees.referralFeePercent}`
  );
  report.info(
    "damm 1",
    "activation",
    `timestamp activation at ${new Date(a.activationPoint.toNumber() * 1000).toISOString()} (immediately)`
  );

  // Rent of everything the pool creation made (paid by the pool payer).
  const created = [
    ["pool", poolA.pool],
    ["position", poolA.position],
    ["position NFT mint", poolA.positionNftMint],
    ["position NFT account", poolA.positionNftAccount],
    ["token A vault", a.tokenAVault],
    ["token B vault", a.tokenBVault],
  ] as const;
  const infos = await connection.getMultipleAccountsInfo(
    created.map(([, k]) => k),
    "confirmed"
  );
  const rent = created.map(([name, key], i) => ({
    name,
    address: key,
    bytes: infos[i]?.data.length ?? 0,
    lamports: infos[i]?.lamports ?? 0,
  }));
  const rentTotal = rent.reduce((sum, r) => sum + r.lamports, 0);
  report.measure(
    "damm 8",
    "pool creation cost",
    `rent ${fmtSol(rentTotal)} (${rent.map((r) => `${r.name} ${r.bytes} B`).join(", ")}); pool payer spent ${fmtSol(ownerSpentLamports)} incl. its WSOL account; tx fee ${fmtSol(poolA.created.feeLamports)}`
  );
  report.info(
    "damm 3",
    "the pool-creation payer supplies the tokens",
    "initialize_customizable_pool moves token A from the payer's token account (payer_token_a), not the creator's, and the payer also pays the rent. In Bench's launch that payer must be a data-less PDA that owns the vault tokens and holds the rent lamports."
  );
  saved.poolAState = {
    address: poolA.pool,
    explorer: solscanAccount(poolA.pool),
    rent,
  };
}

async function checkQuotes(
  report: Report,
  ctx: Ctx,
  t: Template,
  a: PoolState,
  saved: Record<string, unknown>
) {
  const point = await currentPoint(ctx, a);
  const amounts = [
    ...QUOTE_AMOUNTS_SOL.map((sol) => BigInt(Math.round(sol * 1e9))),
    U64_MAX,
  ];
  const deposited = big(a.tokenAAmount);
  const rows: Record<string, string | number>[] = [];
  let maxErrTokens = 0;
  let maxErrPrice = 0;
  let maxErrMcap = 0;
  let failure = "";
  let remainingAtMax = 0n;
  for (const amountIn of amounts) {
    try {
      const q = ctx.cpAmm.getQuote2({
        inputTokenMint: NATIVE_MINT,
        slippage: 0,
        currentPoint: point,
        poolState: a,
        tokenADecimal: TOKEN_DECIMALS,
        tokenBDecimal: SOL_DECIMALS,
        hasReferral: false,
        swapMode: SwapMode.ExactIn,
        amountIn: bn(amountIn),
      });
      const net = big(q.excludedFeeInputAmount);
      const out = big(q.outputAmount);
      const nextSqrt = big(q.nextSqrtPrice);
      const errTokens = relErr(out, curveTokensOut(t, net));
      const errPrice = relErr(nextSqrt, curveSqrtPrice(t, net));
      const mcap = marketCapSol(t, nextSqrt);
      const errMcap = relErr(mcap, curveMarketCapSol(t, net));
      maxErrTokens = Math.max(maxErrTokens, errTokens);
      maxErrPrice = Math.max(maxErrPrice, errPrice);
      maxErrMcap = Math.max(maxErrMcap, errMcap);
      if (amountIn === U64_MAX) remainingAtMax = deposited - out;
      rows.push({
        buySol: new Decimal(amountIn.toString()).div(1e9).toString(),
        feePct: new Decimal((amountIn - net).toString())
          .div(amountIn.toString())
          .mul(100)
          .toFixed(4),
        tokensOut: new Decimal(out.toString()).div(1e6).toFixed(6),
        pctOfSupply: new Decimal(out.toString())
          .div(t.supply.toString())
          .mul(100)
          .toFixed(8),
        marketCapSol: mcap.toSignificantDigits(8).toString(),
        errTokens: errTokens.toExponential(2),
        errPrice: errPrice.toExponential(2),
      });
    } catch (e) {
      failure = `quote for ${fmtSol(amountIn)} failed: ${errorSummary(e)}`;
      rows.push({
        buySol: new Decimal(amountIn.toString()).div(1e9).toString(),
        error: errorSummary(e),
      });
    }
  }
  console.log(
    "\nQuotes on pool A (SDK math = program math) vs the doc's curve:"
  );
  console.table(rows);
  report.check(
    "damm 1",
    "quotes follow the doc's curve from 0.001 SOL to u64::MAX lamports",
    !failure &&
      maxErrTokens < QUOTE_TOLERANCE &&
      maxErrPrice < QUOTE_TOLERANCE &&
      maxErrMcap < QUOTE_TOLERANCE,
    failure ||
      `max relative error: tokens ${maxErrTokens.toExponential(2)}, sqrt price ${maxErrPrice.toExponential(2)}, market cap ${maxErrMcap.toExponential(2)}`
  );
  report.check(
    "damm 1",
    "never sells out",
    !failure && remainingAtMax > 0n,
    `buying with u64::MAX lamports (${fmtSol(U64_MAX)}) still leaves ${remainingAtMax} base units in the position`
  );
  saved.quotes = rows;
}
