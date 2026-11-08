/**
 * 09-outside-liquidity
 *
 * docs/damm-v2.md §4 item 7: an outside wallet adds SOL liquidity, the
 * swap-down stops early, and `reseed` succeeds once holders' sells bring the
 * price to P_min.
 *
 * Rules (decided 2026-11-08, creator-withdrawal-model.md, Pull and restart 3–4):
 * the price drop sells at most half of the vault's unsold tokens; `reseed`
 * finishes with a PartialFill sell of at most 0.1% of the vault, then adds the
 * rest token-only.
 *
 * In the first cycle the drop stops early only if outside liquidity holds more
 * SOL than M0 (with the cap: M0 / 2), whatever the price. On the tiny template
 * M0 = 0.05 SOL (the real template's thresholds are 50 and 25 SOL):
 *   1. moderate, capped: 0.01 SOL outside → reaches P_min, restart at once
 *   2. large, no cap (the old rule): 0.07 SOL outside → the vault empties above P_min
 *   3. large, capped: 0.04 SOL outside → stops early with half the vault; the
 *      holder sells; reseed finishes and restarts
 * For each case: what the outsider put in and what it holds afterwards.
 *
 * Run: npx ts-node scripts/09-outside-liquidity.ts
 */
import BN from "bn.js";
import { Keypair, LAMPORTS_PER_SOL, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  CpAmm,
  PoolState,
  SwapMode,
  derivePositionAddress,
  getTokenProgram,
  getUnClaimLpFee,
} from "@meteora-ag/cp-amm-sdk";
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
  SwapEvent,
  TestPool,
  buildAddLiquidity,
  buildSwapNoQuote,
  depositQuoteForTokens,
  swap,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  Decimal,
  Q64,
  Template,
  amountAForLiquidity,
  amountBForLiquidity,
  big,
  bn,
  fmtSol,
  fmtTokens,
  templateFor,
  tokensToReachMin,
} from "../lib/template";
import { Ctx, findEvent, sendTx, simulateIxs, topUp } from "../lib/tx";

const PRESALE = 50_000_000n; // = M0 on the tiny template
const HOLDER_BUY = 30_000_000n;
/** reseed's finishing sell may use at most vault / RESEED_FINISH_DIVISOR (0.1%). */
const RESEED_FINISH_DIVISOR = 1000n;

interface Case {
  id: 1 | 2 | 3;
  name: string;
  outsiderBuy: bigint;
  outsiderSol: bigint;
  capped: boolean;
}
const CASES: Case[] = [
  {
    id: 1,
    name: "case 1 (moderate, capped)",
    outsiderBuy: 30_000_000n,
    outsiderSol: 10_000_000n,
    capped: true,
  },
  {
    id: 2,
    name: "case 2 (large, no cap)",
    outsiderBuy: 120_000_000n,
    outsiderSol: 70_000_000n,
    capped: false,
  },
  {
    id: 3,
    name: "case 3 (large, capped)",
    outsiderBuy: 100_000_000n,
    outsiderSol: 40_000_000n,
    capped: true,
  },
];

interface OutsiderRow {
  case: string;
  solIn: string;
  heldAtEnd: string;
  valueAtEnd: string;
  shareOfNextCycle: string;
  newBuyersToReturnToEntry: string;
  ifPriceReturnsToEntry: string;
}

/** Price in lamports per base unit at a Q64 sqrt price. */
const priceAt = (sqrt: bigint) =>
  new Decimal(sqrt.toString()).div(Q64.toString()).pow(2);
const lamports = (d: Decimal) => BigInt(d.floor().toFixed(0));

run(async () => {
  const report = new Report("09-outside-liquidity");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("tiny");
  await topUp(ctx, w.owner.publicKey, 0.25 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.15 * LAMPORTS_PER_SOL, "fund holder");
  await topUp(
    ctx,
    w.outsider.publicKey,
    0.45 * LAMPORTS_PER_SOL,
    "fund outsider"
  );
  report.info(
    "damm 7",
    "when the drop stops early",
    `in the first cycle, when outside liquidity holds more SOL than M0 (${t.m0Sol} SOL here, 50 SOL on the real template), or M0 / 2 with the half-vault cap, at any price`
  );

  const rows: OutsiderRow[] = [];
  for (const c of CASES) rows.push(await runCase(report, ctx, w, t, c));
  console.log(
    "\nThe outsider in each case (SOL values; prices from the pool):"
  );
  console.table(rows);
  report.finish({ template: t, cases: CASES, outsider: rows });
});

async function runCase(
  report: Report,
  ctx: Ctx,
  w: Wallets,
  t: Template,
  c: Case
): Promise<OutsiderRow> {
  const pool = await launchTestPool(ctx, w, t, PRESALE, c.name); // presale tokens go to the holder
  await swap(ctx, {
    pool: pool.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(HOLDER_BUY),
    label: `${c.name}: holder buys`,
  });

  // ----------------------------------------------- the outsider joins
  const bought = await swap(ctx, {
    pool: pool.pool,
    trader: w.outsider,
    inputMint: NATIVE_MINT,
    amountIn: bn(c.outsiderBuy),
    label: `${c.name}: outsider buys`,
  });
  const entry = await ctx.cpAmm.fetchPoolState(pool.pool);
  const q = ctx.cpAmm.getDepositQuote({
    inAmount: bn(c.outsiderSol),
    isTokenA: false,
    minSqrtPrice: entry.sqrtMinPrice,
    maxSqrtPrice: entry.sqrtMaxPrice,
    sqrtPrice: entry.sqrtPrice,
    collectFeeMode: entry.collectFeeMode,
    tokenAAmount: entry.tokenAAmount,
    tokenBAmount: entry.tokenBAmount,
    liquidity: entry.liquidity,
  });
  const nft = Keypair.generate();
  const joinTx = await ctx.cpAmm.createPositionAndAddLiquidity({
    owner: w.outsider.publicKey,
    pool: pool.pool,
    positionNft: nft.publicKey,
    liquidityDelta: q.liquidityDelta,
    maxAmountTokenA: q.outputAmount.addn(2),
    maxAmountTokenB: bn(c.outsiderSol + 2n),
    tokenAAmountThreshold: q.outputAmount.addn(2),
    tokenBAmountThreshold: bn(c.outsiderSol + 2n),
    tokenAMint: entry.tokenAMint,
    tokenBMint: entry.tokenBMint,
    tokenAProgram: getTokenProgram(entry.tokenAFlag),
    tokenBProgram: getTokenProgram(entry.tokenBFlag),
  });
  const joined = await sendTx(
    ctx,
    joinTx,
    [ctx.payer, w.outsider, nft],
    `${c.name}: outsider adds liquidity`
  );
  const dep = findEvent(joined, "EvtLiquidityChange") as LiquidityChangeEvent;
  const outsider = {
    position: derivePositionAddress(nft.publicKey),
    liquidity: big(q.liquidityDelta),
    sEntry: big(entry.sqrtPrice),
  };
  const solIn = c.outsiderBuy + big(dep.tokenBAmount);
  report.check(
    "damm 7",
    `${c.name}: an outsider can add liquidity to the Bench pool`,
    big(dep.tokenBAmount) > 0n && big(dep.tokenAAmount) > 0n,
    `bought ${fmtTokens(bought.event.swapResult.outputAmount)} for ${fmtSol(c.outsiderBuy)}, then deposited ${fmtTokens(dep.tokenAAmount)} + ${fmtSol(dep.tokenBAmount)} at ${priceRatio(entry, t).toFixed(1)}x the start: ${solscanTx(joined.signature)}`
  );

  // ----------------------------------------------- the pull and the drop
  const pulled = await pullWithAnchor(ctx, w, pool, c.name);
  const vaultBefore = await tokenBalance(ctx, pulled.vaultAta);
  const offer = c.capped ? vaultBefore / 2n : vaultBefore;
  const dropTx = await buildSwapNoQuote(ctx, {
    state: pulled.state,
    pool: pool.pool,
    trader: w.owner.publicKey,
    inputMint: pool.mint,
    swapMode: SwapMode.PartialFill,
    amountIn: bn(offer),
    minimumAmountOut: new BN(0),
  });
  const dropped = await sendTx(
    ctx,
    dropTx,
    [ctx.payer, w.owner],
    `${c.name}: price drop`
  );
  const dr = (findEvent(dropped, "EvtSwap2") as SwapEvent).swapResult;
  const afterDrop = await ctx.cpAmm.fetchPoolState(pool.pool);
  const vaultAfter = await tokenBalance(ctx, pulled.vaultAta);
  const atMin = big(afterDrop.sqrtPrice) === t.sqrtMinPrice;
  const outsiderSolLeft = amountBForLiquidity(
    outsider.liquidity,
    t.sqrtMinPrice,
    big(afterDrop.sqrtPrice)
  );
  report.measure(
    "damm 7",
    `${c.name}: the pull`,
    `the owner got ${fmtSol(pulled.removed.event.tokenBAmount)} from the position and ${fmtSol(dr.outputAmount)} from the drop. The drop offered ${fmtTokens(offer)} (${c.capped ? "half the vault" : "the whole vault"}), sold ${fmtTokens(dr.includedFeeInputAmount)}, and left the price at ${priceRatio(afterDrop, t).toFixed(3)}x the start. The vault keeps ${fmtTokens(vaultAfter)}; the outsider's position still holds ${fmtSol(outsiderSolLeft)}: ${solscanTx(dropped.signature)}`
  );

  if (c.id === 1) {
    report.check(
      "damm 7",
      "moderate outside liquidity: the drop still reaches P_min, within the cap",
      atMin &&
        big(dr.includedFeeInputAmount) < offer &&
        vaultAfter > vaultBefore / 2n,
      `used ${fmtTokens(dr.includedFeeInputAmount)} of the ${fmtTokens(offer)} allowed; the outsider's SOL went to the owner`
    );
    await restart(
      report,
      ctx,
      w,
      t,
      pool,
      pulled.vaultAta,
      afterDrop,
      `${c.name}: restart in the same flow`
    );
  } else if (c.id === 2) {
    report.check(
      "damm 7",
      "without the cap, large outside liquidity empties the vault above P_min",
      !atMin && vaultAfter <= 10n,
      `the drop sold the whole vault and stopped at ${priceRatio(afterDrop, t).toFixed(3)}x the start: nothing is left to restart with (why the cap exists)`
    );
  } else {
    report.check(
      "damm 7",
      "with the cap, the drop stops early and keeps half the vault",
      !atMin &&
        vaultAfter >= vaultBefore - offer &&
        vaultAfter >= vaultBefore / 2n,
      `stopped at ${priceRatio(afterDrop, t).toFixed(3)}x the start; the vault keeps ${fmtTokens(vaultAfter)} of ${fmtTokens(vaultBefore)}`
    );
    await holdersSellThenReseed(
      report,
      ctx,
      w,
      t,
      pool,
      pulled.vaultAta,
      c.name
    );
  }

  // ----------------------------------------------- the outsider afterwards
  const end = await ctx.cpAmm.fetchPoolState(pool.pool);
  const sEnd = big(end.sqrtPrice);
  const pEnd = priceAt(sEnd);
  const pEntry = priceAt(outsider.sEntry);
  const a1 = amountAForLiquidity(outsider.liquidity, sEnd, t.sqrtMaxPrice);
  const b1 = amountBForLiquidity(outsider.liquidity, t.sqrtMinPrice, sEnd);
  const leftover = await tokenBalance(
    ctx,
    getAssociatedTokenAddressSync(pool.mint, w.outsider.publicKey)
  );
  const fees = big(
    getUnClaimLpFee(end, await ctx.cpAmm.fetchPositionState(outsider.position))
      .feeTokenB
  );
  const valueAtEnd = new Decimal((b1 + fees).toString()).add(
    pEnd.mul((a1 + leftover).toString())
  );
  const share = new Decimal(outsider.liquidity.toString()).div(
    end.liquidity.toString()
  );
  // Back at the entry price the position holds its deposit again (its mix depends only on the price).
  const toEntry =
    sEnd < outsider.sEntry
      ? (big(end.liquidity) * (outsider.sEntry - sEnd)) >> 128n
      : 0n;
  const valueAtEntry = new Decimal(
    (big(dep.tokenBAmount) + fees).toString()
  ).add(pEntry.mul((big(dep.tokenAAmount) + leftover).toString()));
  const row: OutsiderRow = {
    case: c.name,
    solIn: fmtSol(solIn),
    heldAtEnd: `${fmtTokens(a1 + leftover)} + ${fmtSol(b1 + fees)}`,
    valueAtEnd: fmtSol(lamports(valueAtEnd)),
    shareOfNextCycle: `${share.mul(100).toFixed(1)}% of the pool's liquidity`,
    newBuyersToReturnToEntry: fmtSol(toEntry),
    ifPriceReturnsToEntry: `${fmtSol(lamports(valueAtEntry))} (staying in the pool)`,
  };
  report.measure(
    "damm 7",
    `${c.name}: the outsider afterwards`,
    `put in ${row.solIn}; holds ${row.heldAtEnd}, worth ${row.valueAtEnd} at ${priceRatio(end, t).toFixed(3)}x the start. It owns ${row.shareOfNextCycle}, so it collects that share of new buyers' SOL. New buyers would have to bring ${row.newBuyersToReturnToEntry} to get the price back to its entry, where its holdings would be worth ${row.ifPriceReturnsToEntry}`
  );
  return row;
}

/** Token-only add of the whole vault at P_min (the restart in withdraw_all, or the end of reseed). */
async function restart(
  report: Report,
  ctx: Ctx,
  w: Wallets,
  t: Template,
  pool: TestPool,
  vaultAta: PublicKey,
  state: PoolState,
  label: string
) {
  const vault = await tokenBalance(ctx, vaultAta);
  const dq = depositQuoteForTokens(ctx, state, bn(vault));
  const tx = await buildAddLiquidity(ctx, {
    pool,
    owner: w.owner,
    state,
    liquidityDelta: dq.liquidityDelta,
    maxA: bn(vault),
    maxB: new BN(0),
  });
  const sent = await sendTx(ctx, tx, [ctx.payer, w.owner], label);
  const ev = findEvent(sent, "EvtLiquidityChange") as LiquidityChangeEvent;
  const after = await ctx.cpAmm.fetchPoolState(pool.pool);
  report.check(
    "damm 7",
    `${label}: token-only restart at P_min`,
    ev.tokenBAmount.isZero() &&
      big(after.sqrtPrice) === t.sqrtMinPrice &&
      big(ev.tokenAAmount) > 0n,
    `added ${fmtTokens(ev.tokenAAmount)} and ${ev.tokenBAmount} lamports; the price stays at P_min: ${solscanTx(sent.signature)}`
  );
}

/** Case 3: reseed refuses while the price is far above P_min; the holder sells; reseed finishes and restarts. */
async function holdersSellThenReseed(
  report: Report,
  ctx: Ctx,
  w: Wallets,
  t: Template,
  pool: TestPool,
  vaultAta: PublicKey,
  name: string
) {
  const vault = await tokenBalance(ctx, vaultAta);
  const finishMax = vault / RESEED_FINISH_DIVISOR;
  const s1 = await ctx.cpAmm.fetchPoolState(pool.pool);
  const needed1 = tokensToReachMin(
    big(s1.liquidity),
    t.sqrtMinPrice,
    big(s1.sqrtPrice)
  );
  const dq = depositQuoteForTokens(ctx, s1, bn(vault));
  const addNow = await buildAddLiquidity(ctx, {
    pool,
    owner: w.owner,
    state: s1,
    liquidityDelta: dq.liquidityDelta,
    maxA: bn(vault),
    maxB: new BN(0),
  });
  const sim = await simulateIxs(ctx.connection, addNow.instructions, [
    ctx.payer,
    w.owner,
  ]);
  report.check(
    "damm 7",
    "reseed refuses while the price is far above P_min",
    needed1 > finishMax && sim.err !== null,
    `reaching P_min would take ${fmtTokens(needed1)} of vault tokens, above the 0.1% limit (${fmtTokens(finishMax)}); a token-only add there fails anyway (needs ${fmtSol(dq.outputAmount)})`
  );

  // Holders sell until the price is just above P_min (inside the finishing allowance).
  const gap = finishMax / 10n;
  const holderAta = getAssociatedTokenAddressSync(
    pool.mint,
    w.holder.publicKey
  );
  const holderTokens = await tokenBalance(ctx, holderAta);
  const sellAmount = needed1 - gap;
  if (holderTokens < sellAmount) {
    report.check(
      "damm 7",
      "holders can sell the price down to P_min",
      false,
      `the holder has ${fmtTokens(holderTokens)}, needs ${fmtTokens(sellAmount)}`
    );
    return;
  }
  const sold = await swap(ctx, {
    pool: pool.pool,
    trader: w.holder,
    inputMint: pool.mint,
    amountIn: bn(sellAmount),
    label: `${name}: holder sells`,
  });
  const s2 = await ctx.cpAmm.fetchPoolState(pool.pool);
  const needed2 = tokensToReachMin(
    big(s2.liquidity),
    t.sqrtMinPrice,
    big(s2.sqrtPrice)
  );
  report.measure(
    "damm 7",
    `${name}: holders sell`,
    `the holder sold ${fmtTokens(sellAmount)} for ${fmtSol(sold.event.swapResult.outputAmount)} (the outsider's SOL); the price is ${priceRatio(s2, t).sub(1).toExponential(2)} above the start, ${fmtTokens(needed2)} short of P_min`
  );

  // reseed: finishing sell (at most 0.1% of the vault), then token-only add.
  const finishTx = await buildSwapNoQuote(ctx, {
    state: s2,
    pool: pool.pool,
    trader: w.owner.publicKey,
    inputMint: pool.mint,
    swapMode: SwapMode.PartialFill,
    amountIn: bn(finishMax),
    minimumAmountOut: new BN(0),
  });
  const finished = await sendTx(
    ctx,
    finishTx,
    [ctx.payer, w.owner],
    `${name}: reseed finishing sell`
  );
  const fr = (findEvent(finished, "EvtSwap2") as SwapEvent).swapResult;
  const s3 = await ctx.cpAmm.fetchPoolState(pool.pool);
  report.check(
    "damm 7",
    "reseed's finishing sell lands exactly on P_min",
    big(s3.sqrtPrice) === t.sqrtMinPrice &&
      big(fr.includedFeeInputAmount) <= finishMax,
    `sold ${fmtTokens(fr.includedFeeInputAmount)} of the ${fmtTokens(finishMax)} allowed, for ${fmtSol(fr.outputAmount)} (to the owner): ${solscanTx(finished.signature)}`
  );
  await restart(report, ctx, w, t, pool, vaultAta, s3, `${name}: reseed`);
}
