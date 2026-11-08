/**
 * 08-fee-tiers-referral
 *
 * docs/fee-schedule.md §5 item 5: which price the fee is computed at for a single
 * large swap. If at the pre-swap price, a large presale buy pays the starting fee
 * (1.50%) on its whole amount. Item 6: Bench as referral account on its own
 * trades. Also checked: every trade pays the tier from the doc's table.
 *
 * Tiny template (1/1000 supply, same start price and fees): tiers are price
 * ratios, so 0.06 SOL steps here cross tiers like 60 SOL steps on the real template.
 *
 * Run: npx ts-node scripts/08-fee-tiers-referral.ts
 */
import BN from "bn.js";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import {
  NATIVE_MINT,
  createAssociatedTokenAccountIdempotentInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { CpAmm, SwapMode } from "@meteora-ag/cp-amm-sdk";
import { connectDevnet, loadWallets, solscanTx } from "../lib/env";
import {
  Wallets,
  launchTestPool,
  priceRatio,
  tokenBalance,
} from "../lib/flows";
import {
  SwapResultData,
  TestPool,
  baseFeeNumeratorAt,
  buildSwapNoQuote,
  currentPoint,
  removeAll,
  swap,
  totalFee,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  DOC_FEE,
  DOC_TIERS,
  Decimal,
  Template,
  big,
  bn,
  fmtSol,
  fmtTokens,
  templateFor,
} from "../lib/template";
import { Ctx, sendIxs, simulateIxs, topUp } from "../lib/tx";

const STEP_BUY = 60_000_000n; // 0.06 SOL
const STEP_BUYS = 7;
const SELL_STEPS = 3;
const BIG_BUY = 400_000_000n; // 0.4 SOL: from the start to past tier 3
const REF_BUY = 20_000_000n;
const CLIFF = BigInt(DOC_FEE.cliffFeeNumerator);
const REDUCTION = BigInt(DOC_FEE.reductionFactor);

interface TradeRow {
  trade: string;
  priceBefore: string;
  tier: number;
  schedulerFee: string;
  docFee: string;
  paid: string;
  match: string;
}

const pct = (numerator: bigint) =>
  `${new Decimal(numerator.toString()).div(1e7).toFixed(2)}%`;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

run(async () => {
  const report = new Report("08-fee-tiers-referral");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("tiny");
  await topUp(ctx, w.owner.publicKey, 0.2 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 1.0 * LAMPORTS_PER_SOL, "fund holder");

  // --------------------------------------- A. stepping through the tiers
  const p1 = await launchTestPool(ctx, w, t, 0n, "tiers");
  const holderTokens = getAssociatedTokenAddressSync(
    p1.mint,
    w.holder.publicKey
  );
  const rows: TradeRow[] = [];
  let allMatch = true;
  let stepIn = 0n;
  let stepFees = 0n;
  for (let i = 1; i <= STEP_BUYS; i++) {
    const r = await trade(ctx, w, t, p1, "buy", STEP_BUY, `buy ${i}`);
    rows.push(r.row);
    allMatch &&= r.ok;
    stepIn += STEP_BUY;
    stepFees += r.fee;
  }
  for (let j = 0; j < SELL_STEPS; j++) {
    const balance = await tokenBalance(ctx, holderTokens);
    const r = await trade(
      ctx,
      w,
      t,
      p1,
      "sell",
      balance / BigInt(SELL_STEPS - j + 1),
      `sell ${j + 1}`
    );
    rows.push(r.row);
    allMatch &&= r.ok;
  }
  console.log("\nFee per trade (tiny template; tier from the pre-swap price):");
  console.table(rows);
  const tiers = [...new Set(rows.map((r) => r.tier))].sort((a, b) => a - b);
  report.check(
    "fee 5",
    "every trade pays the doc's tier fee at its pre-swap price",
    allMatch,
    `${rows.length} trades (${STEP_BUYS} buys, ${SELL_STEPS} sells) across tiers ${tiers.join(", ")}: paid = scheduler = doc table`
  );

  // --------------------------------------- B. one large buy across tiers
  const p2 = await launchTestPool(ctx, w, t, 0n, "big buy");
  const big1 = await trade(ctx, w, t, p2, "buy", BIG_BUY, "one big buy");
  const after = await ctx.cpAmm.fetchPoolState(p2.pool);
  const ratioAfter = priceRatio(after, t);
  const tierAfter = Math.min(
    19,
    Math.floor(
      ((Math.sqrt(ratioAfter.toNumber()) - 1) * 10_000) /
        DOC_FEE.sqrtPriceStepBps
    )
  );
  report.check(
    "fee 5",
    "a single large swap pays the fee at the pre-swap price",
    big1.fee === ceilDiv(BIG_BUY * CLIFF, 1_000_000_000n),
    `one ${fmtSol(BIG_BUY)} buy took the price from 1x to ${ratioAfter.toFixed(1)}x (tier ${tierAfter}) and paid ${fmtSol(big1.fee)} = 1.50% on the whole amount: ${big1.signature}`
  );
  const spreadRate = new Decimal(stepFees.toString()).div(stepIn.toString());
  report.measure(
    "fee 5",
    "the same kind of SOL spread over several buys",
    `${STEP_BUYS} buys of ${fmtSol(STEP_BUY)} (${fmtSol(stepIn)}) paid ${spreadRate.mul(100).toFixed(3)}% on average, vs 1.500% for the single buy`
  );
  report.info(
    "fee 5",
    "for the presale",
    "The presale swap pays 1.50% on all of its SOL, because it starts at the start price. Spread over public buys, the same SOL would pay a little less as the price passes tier boundaries. This matches the doc's expectation."
  );

  // --------------------------------------- C. Bench as referral account
  const benchWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    w.bench.publicKey
  );
  const benchTokenAta = getAssociatedTokenAddressSync(
    p1.mint,
    w.bench.publicKey
  );
  await sendIxs(
    ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.payer.publicKey,
        benchWsol,
        w.bench.publicKey,
        NATIVE_MINT
      ),
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.payer.publicKey,
        benchTokenAta,
        w.bench.publicKey,
        p1.mint
      ),
    ],
    [ctx.payer],
    "bench: referral accounts"
  );
  for (const side of ["buy", "sell"] as const) {
    const amount =
      side === "buy" ? REF_BUY : (await tokenBalance(ctx, holderTokens)) / 2n;
    const before = await tokenBalance(ctx, benchWsol);
    const r = await trade(
      ctx,
      w,
      t,
      p1,
      side,
      amount,
      `${side} with Bench as referral`,
      benchWsol
    );
    const gained = (await tokenBalance(ctx, benchWsol)) - before;
    const res = r.result;
    const protocolTotal = (r.fee * 20n) / 100n;
    const referral = (protocolTotal * 20n) / 100n;
    const ok =
      big(res.referralFee) === referral &&
      big(res.protocolFee) === protocolTotal - referral &&
      big(res.claimingFee) === r.fee - protocolTotal &&
      gained === referral;
    report.check(
      "fee 6",
      `Bench as referral on a ${side}: 20% of the protocol fee, in SOL`,
      ok,
      `fee ${fmtSol(r.fee)}: LP ${fmtSol(res.claimingFee)} (80%), Meteora ${fmtSol(res.protocolFee)} (16%), Bench ${fmtSol(res.referralFee)} (4%); Bench's WSOL account got ${fmtSol(gained)}: ${r.signature}`
    );
  }
  const s = await ctx.cpAmm.fetchPoolState(p1.pool);
  const wrong = await buildSwapNoQuote(ctx, {
    state: s,
    pool: p1.pool,
    trader: w.holder.publicKey,
    inputMint: NATIVE_MINT,
    swapMode: SwapMode.ExactIn,
    amountIn: bn(REF_BUY),
    minimumAmountOut: new BN(0),
    referralTokenAccount: benchTokenAta,
  });
  const sim = await simulateIxs(connection, wrong.instructions, [
    ctx.payer,
    w.holder,
  ]);
  const reason =
    sim.logs.filter((l) => /Error|failed/i.test(l)).slice(-1)[0] ??
    JSON.stringify(sim.err);
  report.measure(
    "fee 6",
    "referral account with the wrong mint (token A instead of WSOL)",
    sim.err
      ? `rejected: ${reason}. Bench must pass its WSOL account.`
      : "accepted: check where the referral share went"
  );

  // --------------------------------------- recover the SOL (no anchor here)
  let recovered = 0n;
  for (const [pool, name] of [
    [p1, "tiers"],
    [p2, "big buy"],
  ] as const) {
    const removed = await removeAll(ctx, {
      pool,
      owner: w.owner,
      label: `${name}: recover SOL`,
    });
    recovered += big(removed.event.tokenBAmount);
  }
  report.info(
    "setup",
    "SOL recovered from the test pools",
    `${fmtSol(recovered)} back to the owner`
  );
  report.finish({
    template: t,
    rows,
    bigBuy: big1.row,
    pools: { tiers: p1.pool, bigBuy: p2.pool },
  });
});

/** One swap by the holder; checks the fee against the scheduler (pre-swap price) and the doc table. */
async function trade(
  ctx: Ctx,
  w: Wallets,
  t: Template,
  pool: TestPool,
  side: "buy" | "sell",
  amount: bigint,
  label: string,
  referral?: PublicKey
): Promise<{
  row: TradeRow;
  ok: boolean;
  fee: bigint;
  result: SwapResultData;
  signature: string;
}> {
  const result = await swap(ctx, {
    pool: pool.pool,
    trader: w.holder,
    inputMint: side === "buy" ? NATIVE_MINT : pool.mint,
    amountIn: bn(amount),
    referralTokenAccount: referral ?? null,
    label,
  });
  const before = result.before;
  const scheduler = big(
    baseFeeNumeratorAt(before, await currentPoint(ctx, before))
  );
  const tier = Number((CLIFF - scheduler) / REDUCTION);
  const r = result.event.swapResult;
  const fee = big(totalFee(r));
  // Buys pay on the SOL in; sells on the gross SOL out (output + fee).
  const base =
    side === "buy" ? big(r.includedFeeInputAmount) : big(r.outputAmount) + fee;
  const expected = ceilDiv(base * scheduler, 1_000_000_000n);
  const docNumerator = BigInt(Math.round(DOC_TIERS[tier].feePct * 1e7));
  const ok =
    (fee === expected || fee + 1n === expected || fee === expected + 1n) &&
    docNumerator === scheduler;
  return {
    row: {
      trade: `${label} (${side === "buy" ? fmtSol(amount) : fmtTokens(amount)})`,
      priceBefore: `${priceRatio(before, t).toFixed(2)}x`,
      tier,
      schedulerFee: pct(scheduler),
      docFee: `${DOC_TIERS[tier].feePct.toFixed(2)}%`,
      paid: `${fmtSol(fee)} (${new Decimal(fee.toString()).div(base.toString()).mul(100).toFixed(4)}%)`,
      match: ok ? "yes" : "NO",
    },
    ok,
    fee,
    result: r,
    signature: solscanTx(result.sent.signature),
  };
}
