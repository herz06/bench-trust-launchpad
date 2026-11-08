/**
 * 04-price-drop
 *
 * docs/damm-v2.md §4 item 4: the swap-down from the vault after a pull moves the
 * price to (or near) P_min when no outside liquidity exists.
 * docs/fee-schedule.md §5 item 4: after a pull, the fee returns to the cliff fee
 * once the price is back at the start.
 *
 * Scaled template (same start price and fees as the real one, 1/100 supply),
 * anchor 1e-4 (the chosen size). Main case: the presale lifts the price into fee
 * tier 1; the owner pulls; a PartialFill sell of the whole vault drops the price;
 * a small buy then shows the fee. Variants: the same drop with ExactIn (exact and
 * surplus amounts), to see what Bench's program can rely on.
 *
 * Run: npx ts-node scripts/04-price-drop.ts
 */
import BN from "bn.js";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import { CpAmm, SwapMode } from "@meteora-ag/cp-amm-sdk";
import { connectDevnet, loadWallets, solscanTx } from "../lib/env";
import {
  Pulled,
  Wallets,
  launchTestPool,
  priceRatio,
  pullWithAnchor,
  tokenBalance,
} from "../lib/flows";
import {
  SwapEvent,
  TestPool,
  baseFeeNumeratorAt,
  buildSwapNoQuote,
  currentPoint,
  swap,
  totalFee,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  ANCHOR_DIVISOR,
  DOC_FEE,
  Decimal,
  Template,
  big,
  bn,
  fmtSol,
  fmtTokens,
  templateFor,
  tokensToReachMin,
} from "../lib/template";
import {
  Ctx,
  errorSummary,
  findEvent,
  sendTx,
  simulateIxs,
  topUp,
} from "../lib/tx";

/** Scaled template: 1.3 SOL lifts the price ~12.7x (tier 1 starts at 10.76x). */
const PRESALE_MAIN = 1_300_000_000n;
const PRESALE_VARIANT = 300_000_000n;
const SMALL_BUY = 1_000_000n; // 0.001 SOL
const TIER1_RATIO = (1 + DOC_FEE.sqrtPriceStepBps / 10_000) ** 2;
const CLIFF = BigInt(DOC_FEE.cliffFeeNumerator);

const pct = (numerator: bigint | BN) =>
  `${new Decimal(numerator.toString()).div(1e7).toFixed(2)}%`;
const ceilFee = (amount: bigint, numerator: bigint) =>
  (amount * numerator + 999_999_999n) / 1_000_000_000n;

run(async () => {
  const report = new Report("04-price-drop");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("scaled");
  // The owner plays the program: it pays the presale and gets the SOL back at the pull.
  await topUp(ctx, w.owner.publicKey, 1.6 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.03 * LAMPORTS_PER_SOL, "fund holder");

  // ------------------------------------------------ main case (PartialFill)
  const main = await launchTestPool(ctx, w, t, PRESALE_MAIN, "main");
  const lifted = await ctx.cpAmm.fetchPoolState(main.pool);
  const ratio = priceRatio(lifted, t);
  report.check(
    "setup",
    "the presale lifted the price into fee tier 1",
    ratio.gte(TIER1_RATIO),
    `${ratio.toFixed(2)}x the start price (tier 1 from ${TIER1_RATIO.toFixed(2)}x; market cap equivalent ${ratio.mul(50).toFixed(0)} SOL on the real template)`
  );
  const beforeBuy = await smallBuy(ctx, w.holder, main, "buy before the pull");
  report.check(
    "fee 4",
    "before the pull the fee follows the market cap",
    beforeBuy.fee === beforeBuy.expectedFee && beforeBuy.numerator < CLIFF,
    `a ${fmtSol(SMALL_BUY)} buy paid ${fmtSol(beforeBuy.fee)} = ${pct(beforeBuy.numerator)} (scheduler predicts ${pct(beforeBuy.expectedNumerator)}, cliff ${pct(CLIFF)}): ${solscanTx(beforeBuy.signature)}`
  );

  const pulled = await pull(report, ctx, w, main, t, "main");
  const sP = big(pulled.state.sqrtPrice);
  const needed = tokensToReachMin(pulled.lock, t.sqrtMinPrice, sP);
  const vaultBefore = await tokenBalance(ctx, pulled.vaultAta);
  const drop = await swap(ctx, {
    pool: main.pool,
    trader: w.owner,
    inputMint: main.mint,
    amountIn: bn(vaultBefore),
    swapMode: SwapMode.PartialFill,
    label: "main: price drop (PartialFill, whole vault)",
  });
  const r = drop.event.swapResult;
  const atMin = await ctx.cpAmm.fetchPoolState(main.pool);
  const vaultAfter = await tokenBalance(ctx, pulled.vaultAta);
  const consumed = big(r.includedFeeInputAmount);
  report.check(
    "damm 4",
    "the price drop reaches P_min exactly (no outside liquidity)",
    big(atMin.sqrtPrice) === t.sqrtMinPrice,
    `from ${priceRatio(pulled.state, t).toFixed(2)}x to ${priceRatio(atMin, t).toFixed(6)}x the start: ${solscanTx(drop.sent.signature)}`
  );
  report.check(
    "damm 4",
    "only the tokens needed leave the vault",
    consumed <= needed + 2n &&
      vaultBefore - vaultAfter === consumed &&
      big(r.amountLeft) === vaultBefore - consumed,
    `offered the whole vault (${fmtTokens(vaultBefore)}), used ${fmtTokens(consumed)} (needed ${fmtTokens(needed)}); ${fmtTokens(r.amountLeft)} stayed in the vault`
  );
  const dropFee = big(totalFee(r));
  report.measure(
    "damm 4",
    "SOL from the price drop (goes to the owner)",
    `${fmtSol(r.outputAmount)} after a fee of ${fmtSol(dropFee)} (${new Decimal(
      dropFee.toString()
    )
      .div((big(r.outputAmount) + dropFee).toString())
      .mul(100)
      .toFixed(
        2
      )}%: the tier at the pre-swap price). CU ${drop.sent.computeUnits}`
  );

  const afterBuy = await smallBuy(
    ctx,
    w.holder,
    main,
    "buy after the price drop"
  );
  report.check(
    "fee 4",
    "after the pull the fee is back at 1.50%",
    afterBuy.fee === ceilFee(SMALL_BUY, CLIFF) && afterBuy.numerator === CLIFF,
    `a ${fmtSol(SMALL_BUY)} buy paid ${fmtSol(afterBuy.fee)} = ${pct(afterBuy.numerator)}: ${solscanTx(afterBuy.signature)}`
  );

  // ------------------------------------------ variant 1: ExactIn, exact amount
  const v1 = await launchTestPool(ctx, w, t, PRESALE_VARIANT, "ExactIn exact");
  const p1 = await pull(report, ctx, w, v1, t, "ExactIn exact");
  const need1 = tokensToReachMin(
    p1.lock,
    t.sqrtMinPrice,
    big(p1.state.sqrtPrice)
  );
  try {
    const d1 = await swap(ctx, {
      pool: v1.pool,
      trader: w.owner,
      inputMint: v1.mint,
      amountIn: bn(need1),
      swapMode: SwapMode.ExactIn,
      label: "ExactIn exact: price drop",
    });
    const s1 = await ctx.cpAmm.fetchPoolState(v1.pool);
    report.measure(
      "damm 4",
      "ExactIn with the computed amount",
      `sold ${fmtTokens(need1)}: the price ends ${big(s1.sqrtPrice) - t.sqrtMinPrice} Q64 units above P_min (rounding): ${solscanTx(d1.sent.signature)}`
    );
  } catch (e) {
    report.measure(
      "damm 4",
      "ExactIn with the computed amount",
      `failed: ${errorSummary(e)}`
    );
  }

  // ---------------------------------------- variant 2: ExactIn, surplus amount
  const v2 = await launchTestPool(
    ctx,
    w,
    t,
    PRESALE_VARIANT,
    "ExactIn surplus"
  );
  const p2 = await pull(report, ctx, w, v2, t, "ExactIn surplus");
  const need2 = tokensToReachMin(
    p2.lock,
    t.sqrtMinPrice,
    big(p2.state.sqrtPrice)
  );
  const tx = await buildSwapNoQuote(ctx, {
    state: p2.state,
    pool: v2.pool,
    trader: w.owner.publicKey,
    inputMint: v2.mint,
    swapMode: SwapMode.ExactIn,
    amountIn: bn(need2 * 2n),
    minimumAmountOut: new BN(0),
  });
  const sim = await simulateIxs(connection, tx.instructions, [
    w.payer,
    w.owner,
  ]);
  if (sim.err) {
    const line =
      sim.logs.filter((l) => /Error|failed/i.test(l)).slice(-1)[0] ??
      JSON.stringify(sim.err);
    report.measure(
      "damm 4",
      "ExactIn with twice the amount",
      `rejected by the program: ${line}`
    );
  } else {
    const sent = await sendTx(
      ctx,
      tx,
      [ctx.payer, w.owner],
      "ExactIn surplus: price drop"
    );
    const ev = findEvent(sent, "EvtSwap2") as SwapEvent;
    const s2 = await ctx.cpAmm.fetchPoolState(v2.pool);
    report.measure(
      "damm 4",
      "ExactIn with twice the amount",
      `accepted: took ${fmtTokens(ev.swapResult.includedFeeInputAmount)} of ${fmtTokens(need2 * 2n)}, price ${big(s2.sqrtPrice) - t.sqrtMinPrice} Q64 units above P_min: ${solscanTx(sent.signature)}`
    );
  }

  report.info(
    "damm 4",
    "what Bench's program should do",
    "Sell the vault's tokens with swap2 PartialFill (minimum out 0 is fine: the range's bottom is the price limit). DAMM v2 stops exactly at P_min and takes only the tokens it needs, so the program needs no price math."
  );
  report.finish({
    template: t,
    anchorDivisor: ANCHOR_DIVISOR,
    presaleMain: PRESALE_MAIN,
    main: { pool: main.pool, mint: main.mint },
  });
});

/** The pull (lock the 1e-4 anchor, remove all), checked: only the anchor is left. */
async function pull(
  report: Report,
  ctx: Ctx,
  w: Wallets,
  pool: TestPool,
  t: Template,
  name: string
): Promise<Pulled> {
  const pulled = await pullWithAnchor(ctx, w, pool, name);
  report.check(
    "damm 4",
    `${name}: the pull leaves only the anchor`,
    big(pulled.state.liquidity) === pulled.lock,
    `owner received ${fmtSol(pulled.removed.event.tokenBAmount)} and ${fmtTokens(pulled.removed.event.tokenAAmount)}; pool liquidity = anchor (${pulled.lock} Q64), price ${priceRatio(pulled.state, t).toFixed(3)}x the start`
  );
  return pulled;
}

async function smallBuy(
  ctx: Ctx,
  trader: Keypair,
  pool: TestPool,
  label: string
) {
  const state = await ctx.cpAmm.fetchPoolState(pool.pool);
  const expectedNumerator = big(
    baseFeeNumeratorAt(state, await currentPoint(ctx, state))
  );
  const result = await swap(ctx, {
    pool: pool.pool,
    trader,
    inputMint: NATIVE_MINT,
    amountIn: bn(SMALL_BUY),
    label,
  });
  const fee = big(totalFee(result.event.swapResult));
  return {
    fee,
    numerator: (fee * 1_000_000_000n) / SMALL_BUY,
    expectedFee: ceilFee(SMALL_BUY, expectedNumerator),
    expectedNumerator,
    signature: result.sent.signature,
  };
}
