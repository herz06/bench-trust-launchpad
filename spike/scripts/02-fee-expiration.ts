/**
 * 02-fee-expiration
 *
 * docs/fee-schedule.md §5 item 1: after `scheduler_expiration_duration` the fee
 * drops to the minimum permanently, even if the price later falls. That would
 * break "fee returns to the top after a pull". Set it to the maximum the program
 * accepts and confirm the maximum is long enough (years).
 *
 * Run: npx ts-node scripts/02-fee-expiration.ts
 */
import BN from "bn.js";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { CpAmm, getFeeMarketCapBaseFeeNumerator } from "@meteora-ag/cp-amm-sdk";
import { Role, connectDevnet, loadWallets, solscanTx } from "../lib/env";
import { createTestToken, grindMint } from "../lib/mint";
import {
  SwapEvent,
  TestPool,
  createTestPool,
  storedBaseFee,
  swap,
  totalFee,
  waitForChainTime,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  DOC_FEE,
  Decimal,
  Template,
  U32_MAX,
  big,
  bn,
  docBaseFee,
  fmtSol,
  poolFeesFor,
  templateFor,
} from "../lib/template";
import { Ctx, topUp } from "../lib/tx";

/** Short schedule used to watch an expiry happen. */
const SHORT_EXPIRATION_S = 90;
const MARGIN_S = 15;
const BUY_LAMPORTS = 1_000_000n; // 0.001 SOL
const CLIFF = BigInt(DOC_FEE.cliffFeeNumerator);
/** Fee after the last period: 15,000,000 - 19 * 600,000 = 3,600,000 (0.36%). */
const MIN_FEE = BigInt(
  DOC_FEE.cliffFeeNumerator - DOC_FEE.numberOfPeriod * DOC_FEE.reductionFactor
);
const SECONDS_PER_YEAR = 365.25 * 24 * 3600;

const pct = (numerator: bigint | number) =>
  `${new Decimal(numerator.toString()).div(1e7).toFixed(2)}%`;
const iso = (unixSeconds: number) =>
  new Date(unixSeconds * 1000).toISOString().slice(0, 10);
/** Fee a buy should pay at a given fee numerator (fees are rounded up). */
const expectedFee = (amountIn: bigint, numerator: bigint) =>
  (amountIn * numerator + 999_999_999n) / 1_000_000_000n;

run(async () => {
  const report = new Report("02-fee-expiration");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  await topUp(ctx, w.owner.publicKey, 0.15 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.03 * LAMPORTS_PER_SOL, "fund holder");

  // ------------------------------------------------- 1. the maximum value
  report.info(
    "fee 1",
    "what limits the value",
    "scheduler_expiration_duration is a u32 and the program only checks > 0 (cp_amm source), so u32::MAX is the largest value it can hold"
  );
  const maxPool = await newPool(ctx, w, t, U32_MAX, "expiration u32::MAX");
  const m = await ctx.cpAmm.fetchPoolState(maxPool.pool);
  const stored = storedBaseFee(m);
  report.check(
    "fee 1",
    "program accepts expiration u32::MAX",
    stored.schedulerExpirationDuration === U32_MAX,
    `stored ${stored.schedulerExpirationDuration} s: ${solscanTx(maxPool.created.signature)}`
  );
  const activation = m.activationPoint.toNumber();
  const expiresAt = activation + U32_MAX;
  const years = U32_MAX / SECONDS_PER_YEAR;
  report.check(
    "fee 1",
    "the maximum is long enough",
    years > 100,
    `${years.toFixed(1)} years: a pool activated ${iso(activation)} keeps its schedule until ${iso(expiresAt)} (timestamp activation, so the field counts seconds)`
  );

  const maxBuy = await buy(ctx, w.holder, maxPool, "buy on the u32::MAX pool");
  const maxFee = big(totalFee(maxBuy.swapResult));
  report.check(
    "fee 1",
    "u32::MAX pool charges the cliff fee now",
    maxFee === expectedFee(BUY_LAMPORTS, CLIFF),
    `fee ${fmtSol(maxFee)} on ${fmtSol(BUY_LAMPORTS)} = ${pct((maxFee * 1_000_000_000n) / BUY_LAMPORTS)}`
  );

  // The SDK's fee function mirrors the program's; check the boundary without waiting 136 years.
  const feeAt = (point: number) =>
    big(
      getFeeMarketCapBaseFeeNumerator(
        stored.cliffFeeNumerator,
        stored.numberOfPeriod,
        stored.sqrtPriceStepBps,
        stored.schedulerExpirationDuration,
        stored.reductionFactor,
        stored.baseFeeMode,
        new BN(point),
        m.activationPoint,
        m.poolFees.initSqrtPrice,
        m.poolFees.initSqrtPrice
      )
    );
  const atEnd = feeAt(expiresAt);
  const pastEnd = feeAt(expiresAt + 1);
  report.check(
    "fee 1",
    "fee math at the end of the schedule",
    atEnd === CLIFF && pastEnd === MIN_FEE,
    `at the start price: ${pct(atEnd)} at activation + u32::MAX s, ${pct(pastEnd)} one second later (no overflow)`
  );

  // ------------------------------------- 2. what an expiry does (90 s pool)
  const shortPool = await newPool(
    ctx,
    w,
    t,
    SHORT_EXPIRATION_S,
    `expiration ${SHORT_EXPIRATION_S} s`
  );
  const s = await ctx.cpAmm.fetchPoolState(shortPool.pool);
  const shortActivation = s.activationPoint.toNumber();

  const early = await buy(ctx, w.holder, shortPool, "buy before expiry");
  const earlyAge = early.currentTimestamp.toNumber() - shortActivation;
  const earlyFee = big(totalFee(early.swapResult));
  report.check(
    "fee 1",
    "before expiry: cliff fee",
    earlyFee === expectedFee(BUY_LAMPORTS, CLIFF) &&
      earlyAge <= SHORT_EXPIRATION_S,
    `${earlyAge} s after activation: fee ${fmtSol(earlyFee)} = ${pct((earlyFee * 1_000_000_000n) / BUY_LAMPORTS)}`
  );

  await waitForChainTime(ctx, shortActivation + SHORT_EXPIRATION_S + MARGIN_S);
  const lateResult = await swap(ctx, {
    pool: shortPool.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(BUY_LAMPORTS),
    label: "buy after expiry",
  });
  const late = lateResult.event;
  const lateAge = late.currentTimestamp.toNumber() - shortActivation;
  const lateFee = big(totalFee(late.swapResult));
  const ratio = new Decimal(lateResult.before.sqrtPrice.toString())
    .div(t.sqrtMinPrice.toString())
    .pow(2);
  report.check(
    "fee 1",
    "after expiry: minimum fee, even at the start price",
    lateFee === expectedFee(BUY_LAMPORTS, MIN_FEE) &&
      lateAge > SHORT_EXPIRATION_S,
    `${lateAge} s after activation, price ${ratio.sub(1).mul(100).toFixed(4)}% above the start: fee ${fmtSol(lateFee)} = ${pct((lateFee * 1_000_000_000n) / BUY_LAMPORTS)}: ${solscanTx(lateResult.sent.signature)}`
  );
  report.check(
    "fee 1",
    "SDK quote predicted the expired fee",
    big(totalFee(lateResult.quote)) === lateFee,
    `quote ${fmtSol(totalFee(lateResult.quote))}, on-chain ${fmtSol(lateFee)}`
  );
  report.info(
    "fee 1",
    "conclusion",
    `An expired schedule charges the minimum at every price, so it would break "fee returns to the top after a pull". Every Bench pool must use expiration u32::MAX (${years.toFixed(1)} years with timestamp activation).`
  );

  report.finish({
    maxPool: {
      pool: maxPool.pool,
      mint: maxPool.mint,
      created: maxPool.created.signature,
      activation,
      expiresAt,
    },
    shortPool: {
      pool: shortPool.pool,
      mint: shortPool.mint,
      created: shortPool.created.signature,
      activation: shortActivation,
    },
    buys: { maxBuy, early, late },
  });
});

async function newPool(
  ctx: Ctx,
  w: Record<Role, Keypair>,
  t: Template,
  expiration: number,
  label: string
): Promise<TestPool> {
  const ground = grindMint();
  const token = await createTestToken(ctx, {
    mint: ground.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: `create mint (${label})`,
  });
  return createTestPool(ctx, {
    template: t,
    mint: token.mint,
    poolPayer: w.owner,
    creator: w.owner.publicKey,
    tokenAAmount: t.supply,
    poolFees: poolFeesFor(docBaseFee(expiration)),
    label: `create pool (${label})`,
  });
}

async function buy(
  ctx: Ctx,
  trader: Keypair,
  pool: TestPool,
  label: string
): Promise<SwapEvent> {
  const result = await swap(ctx, {
    pool: pool.pool,
    trader,
    inputMint: NATIVE_MINT,
    amountIn: bn(BUY_LAMPORTS),
    label,
  });
  return result.event;
}
