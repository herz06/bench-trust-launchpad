/**
 * 05-restart-at-min
 *
 * docs/damm-v2.md §4 item 5: token-only liquidity can be re-added at P_min;
 * check how many lamports are needed if rounding leaves the price slightly above.
 *
 * Scaled template (same start price and fees, 1/100 supply), anchor 1e-4.
 * A. Exact: pull, PartialFill drop to exactly P_min, then add the whole vault
 *    to the same position, token-only; then a buy in the new cycle.
 * B. A hair above P_min: on an anchor-only pool, lift the price with a small
 *    buy, sell back (ExactIn) `gap` base units short of P_min, and measure the
 *    SOL needed to add the whole vault there: the SDK quote, then the program
 *    (simulated with the quote and with 1 lamport less). The last case is sent.
 *
 * Run: npx ts-node scripts/05-restart-at-min.ts
 */
import BN from "bn.js";
import { LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { CpAmm, PoolState, SwapMode } from "@meteora-ag/cp-amm-sdk";
import { connectDevnet, loadWallets, solscanTx } from "../lib/env";
import {
  Wallets,
  launchTestPool,
  priceRatio,
  pullWithAnchor,
  tokenBalance,
} from "../lib/flows";
import {
  LiquidityChangeEvent,
  TestPool,
  buildAddLiquidity,
  buildSwapNoQuote,
  depositQuoteForTokens,
  swap,
  totalFee,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  Decimal,
  amountAForLiquidity,
  amountBForLiquidity,
  big,
  bn,
  curveSqrtPrice,
  fmtSol,
  fmtTokens,
  templateFor,
  tokensToReachMin,
} from "../lib/template";
import { Ctx, findEvent, sendTx, simulateIxs, topUp } from "../lib/tx";

const PRESALE = 300_000_000n;
/** Lifts an anchor-only pool ~9x, leaving room for the largest gap. */
const LIFT_BUY = 100_000n;
/** Base units short of P_min: 1 token, 0.01, 0.0001, 1 base unit. */
const GAPS = [1_000_000n, 10_000n, 100n, 1n];
const TEST_BUY = 10_000_000n; // 0.01 SOL

interface GapRow {
  gap: string;
  priceAboveStart: string;
  sqrtPriceAboveMin: string;
  lamportsNeeded: string;
  lamportsPerBaseUnit: string;
  quotePasses: string;
  oneLessFails: string;
}

run(async () => {
  const report = new Report("05-restart-at-min");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("scaled");
  await topUp(ctx, w.owner.publicKey, 0.8 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.03 * LAMPORTS_PER_SOL, "fund holder");

  // ------------------------------------------------ A. restart exactly at P_min
  const a = await launchTestPool(ctx, w, t, PRESALE, "exact");
  const pa = await pullWithAnchor(ctx, w, a, "exact");
  await dropToMin(ctx, w, a, pa.vaultAta, "exact");
  const atMin = await ctx.cpAmm.fetchPoolState(a.pool);
  report.check(
    "damm 5",
    "the price is at P_min before the restart",
    big(atMin.sqrtPrice) === t.sqrtMinPrice,
    `sqrt price ${atMin.sqrtPrice}`
  );

  const vault = await tokenBalance(ctx, pa.vaultAta);
  const q = depositQuoteForTokens(ctx, atMin, bn(vault));
  report.check(
    "damm 5",
    "at P_min the restart needs 0 SOL (SDK quote)",
    q.outputAmount.isZero(),
    `adding ${fmtTokens(vault)} → liquidity ${q.liquidityDelta}, SOL ${q.outputAmount} lamports`
  );
  const tx = await buildAddLiquidity(ctx, {
    pool: a,
    owner: w.owner,
    state: atMin,
    liquidityDelta: q.liquidityDelta,
    maxA: bn(vault),
    maxB: new BN(0),
  });
  const added = await sendTx(
    ctx,
    tx,
    [ctx.payer, w.owner],
    "exact: restart (token-only add)"
  );
  const ev = findEvent(added, "EvtLiquidityChange") as LiquidityChangeEvent;
  const restarted = await ctx.cpAmm.fetchPoolState(a.pool);
  const position = await ctx.cpAmm.fetchPositionState(a.position);
  report.check(
    "damm 5",
    "token-only add at P_min succeeds",
    ev.tokenBAmount.isZero() && big(restarted.sqrtPrice) === t.sqrtMinPrice,
    `deposited ${fmtTokens(ev.tokenAAmount)} and ${ev.tokenBAmount} lamports; the price stays at P_min: ${solscanTx(added.signature)}`
  );
  report.check(
    "damm 5",
    "the position holds the restart plus the anchor",
    position.unlockedLiquidity.eq(q.liquidityDelta) &&
      big(position.permanentLockedLiquidity) === pa.lock &&
      big(restarted.liquidity) === pa.lock + big(q.liquidityDelta),
    `unlocked ${position.unlockedLiquidity}, locked ${position.permanentLockedLiquidity}, pool liquidity ${restarted.liquidity}`
  );
  const dust = await tokenBalance(ctx, pa.vaultAta);
  report.measure(
    "damm 5",
    "restart transaction",
    `${fmtTokens(ev.tokenAAmount)} of the vault's ${fmtTokens(vault)} went into the position, ${dust} base units of dust stayed; ${added.computeUnits} CU, ${added.sizeBytes} bytes`
  );

  // The new cycle trades from the start price, with fewer tokens in the position.
  const buy = await swap(ctx, {
    pool: a.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(TEST_BUY),
    label: "exact: buy in the new cycle",
  });
  const r = buy.event.swapResult;
  report.check(
    "damm 5",
    "the restarted pool trades from the start price at 1.50%",
    big(totalFee(r)) * 10_000n === TEST_BUY * 150n,
    `a ${fmtSol(TEST_BUY)} buy got ${fmtTokens(r.outputAmount)} and paid ${fmtSol(totalFee(r))}: ${solscanTx(buy.sent.signature)}`
  );
  const cycle1 = new Decimal(
    curveSqrtPrice(t, big(r.excludedFeeInputAmount)).toString()
  )
    .div(t.sqrtMinPrice.toString())
    .pow(2);
  const cycle2 = new Decimal(r.nextSqrtPrice.toString())
    .div(t.sqrtMinPrice.toString())
    .pow(2);
  report.info(
    "damm 5",
    "same SOL, faster price rise in the new cycle",
    `${fmtSol(TEST_BUY)} lifts the price ${cycle2.sub(1).mul(100).toFixed(3)}% in cycle 2 vs ${cycle1.sub(1).mul(100).toFixed(3)}% in cycle 1 (the position holds ${fmtTokens(ev.tokenAAmount)} instead of ${fmtTokens(t.supply)}; accepted in the docs)`
  );

  // ------------------------------------------ B. restart a hair above P_min
  const b = await launchTestPool(ctx, w, t, PRESALE, "hair above");
  const pb = await pullWithAnchor(ctx, w, b, "hair above");
  await dropToMin(ctx, w, b, pb.vaultAta, "hair above");
  const rows: GapRow[] = [];
  let quotesExact = true;
  let lastVault = 0n;
  for (const [i, gap] of GAPS.entries()) {
    const name = `gap ${gap} base units`;
    await swap(ctx, {
      pool: b.pool,
      trader: w.holder,
      inputMint: NATIVE_MINT,
      amountIn: bn(LIFT_BUY),
      label: `${name}: lift the price`,
    });
    const lifted = await ctx.cpAmm.fetchPoolState(b.pool);
    const needed = tokensToReachMin(
      pb.lock,
      t.sqrtMinPrice,
      big(lifted.sqrtPrice)
    );
    await swap(ctx, {
      pool: b.pool,
      trader: w.owner,
      inputMint: b.mint,
      amountIn: bn(needed - gap),
      swapMode: SwapMode.ExactIn,
      label: `${name}: sell to just above P_min`,
    });
    const s = await ctx.cpAmm.fetchPoolState(b.pool);
    const vaultNow = await tokenBalance(ctx, pb.vaultAta);
    lastVault = vaultNow;
    const dq = depositQuoteForTokens(ctx, s, bn(vaultNow));
    const need = big(dq.outputAmount);
    const formula = amountBForLiquidity(
      big(dq.liquidityDelta),
      t.sqrtMinPrice,
      big(s.sqrtPrice)
    );
    const withQuote = await simulateAdd(
      ctx,
      w,
      b,
      s,
      dq.liquidityDelta,
      bn(vaultNow),
      bn(need)
    );
    const oneLess =
      need > 0n
        ? await simulateAdd(
            ctx,
            w,
            b,
            s,
            dq.liquidityDelta,
            bn(vaultNow),
            bn(need - 1n)
          )
        : null;
    quotesExact &&= withQuote.ok && (oneLess === null || !oneLess.ok);
    rows.push({
      gap: `${gap} (${fmtTokens(gap)})`,
      priceAboveStart: `${priceRatio(s, t).sub(1).toExponential(3)}`,
      sqrtPriceAboveMin: `${big(s.sqrtPrice) - t.sqrtMinPrice}`,
      lamportsNeeded: `${need} (formula ${formula})`,
      lamportsPerBaseUnit: new Decimal(need.toString())
        .div(gap.toString())
        .toFixed(2),
      quotePasses: withQuote.ok ? "yes" : `no: ${withQuote.reason}`,
      oneLessFails:
        oneLess === null
          ? "n/a"
          : oneLess.ok
            ? "NO (accepted)"
            : `yes: ${oneLess.reason}`,
    });
    report.measure(
      "damm 5",
      `${name}: SOL to restart there`,
      `the price is ${rows[rows.length - 1].priceAboveStart} above the start; adding ${fmtTokens(vaultNow)} needs ${need} lamports (${rows[rows.length - 1].lamportsPerBaseUnit} per base unit of gap)`
    );

    if (i === GAPS.length - 1) {
      const addTx = await buildAddLiquidity(ctx, {
        pool: b,
        owner: w.owner,
        state: s,
        liquidityDelta: dq.liquidityDelta,
        maxA: bn(vaultNow),
        maxB: bn(need),
      });
      const sent = await sendTx(
        ctx,
        addTx,
        [ctx.payer, w.owner],
        `${name}: restart`
      );
      const lc = findEvent(sent, "EvtLiquidityChange") as LiquidityChangeEvent;
      const after = await ctx.cpAmm.fetchPoolState(b.pool);
      report.check(
        "damm 5",
        "restart a hair above P_min with the quoted lamports",
        big(lc.tokenBAmount) === need && after.sqrtPrice.eq(s.sqrtPrice),
        `deposited ${fmtTokens(lc.tokenAAmount)} and ${lc.tokenBAmount} lamports; price unchanged: ${solscanTx(sent.signature)}`
      );
    } else {
      await dropToMin(ctx, w, b, pb.vaultAta, name);
    }
  }
  console.log("\nRestart a hair above P_min (whole vault; anchor 1e-4):");
  console.table(rows);
  report.check(
    "damm 5",
    "the SDK quote is exactly the SOL the program needs",
    quotesExact,
    quotesExact
      ? "for every gap, the quoted lamports pass and 1 lamport less fails"
      : "a quote was not exact; see the table"
  );
  const anchorTokens = amountAForLiquidity(
    pb.lock,
    t.sqrtMinPrice,
    t.sqrtMaxPrice
  );
  const pMin = new Decimal(t.m0Lamports.toString()).div(t.supply.toString());
  const ratio = new Decimal(lastVault.toString()).div(anchorTokens.toString());
  report.info(
    "damm 5",
    "what a gap costs",
    `lamports ≈ gap × P_min × (vault tokens / anchor tokens). Here the vault holds ${ratio.toFixed(0)}× the anchor's tokens: ~${ratio.mul(pMin).toFixed(1)} lamports per base unit (the 1-unit gap adds a lamport of rounding). With the 1e-4 anchor the ratio is at most 10,000 (nothing sold), so at most ~${pMin.mul(10_000).toFixed(1)} lamports per base unit. PartialFill avoids a gap entirely; a gap appears only if holders' sells leave the price just above P_min before a reseed.`
  );
  report.finish({ template: t, gaps: rows, poolA: a.pool, poolB: b.pool });
});

/**
 * PartialFill sell of the whole vault, minimum out 0, built without the SDK quote
 * (the SDK won't quote 0 SOL out; the program accepts it): stops exactly at P_min.
 */
async function dropToMin(
  ctx: Ctx,
  w: Wallets,
  pool: TestPool,
  vaultAta: PublicKey,
  name: string
) {
  const amount = await tokenBalance(ctx, vaultAta);
  const state = await ctx.cpAmm.fetchPoolState(pool.pool);
  const tx = await buildSwapNoQuote(ctx, {
    state,
    pool: pool.pool,
    trader: w.owner.publicKey,
    inputMint: pool.mint,
    swapMode: SwapMode.PartialFill,
    amountIn: bn(amount),
    minimumAmountOut: new BN(0),
  });
  await sendTx(ctx, tx, [ctx.payer, w.owner], `${name}: price drop`);
}

async function simulateAdd(
  ctx: Ctx,
  w: Wallets,
  pool: TestPool,
  state: PoolState,
  liquidityDelta: BN,
  maxA: BN,
  maxB: BN
): Promise<{ ok: boolean; reason: string }> {
  const tx = await buildAddLiquidity(ctx, {
    pool,
    owner: w.owner,
    state,
    liquidityDelta,
    maxA,
    maxB,
  });
  const sim = await simulateIxs(ctx.connection, tx.instructions, [
    ctx.payer,
    w.owner,
  ]);
  const reason =
    sim.logs.filter((l) => /Error|failed/i.test(l)).slice(-1)[0] ??
    JSON.stringify(sim.err);
  return { ok: !sim.err, reason: sim.err ? reason : "" };
}
