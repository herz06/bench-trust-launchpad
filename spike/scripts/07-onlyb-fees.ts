/**
 * 07-onlyb-fees
 *
 * docs/damm-v2.md §4 item 6: the OnlyB mode pays fees in SOL only.
 * Also creator-withdrawal-model.md, Requirement 5 (claim_fees): claim through
 * the position without touching the liquidity; the position's fees are the 80%
 * left after Meteora's protocol fee; token fees should be none.
 *
 * Real template, anchor 1e-4. The holder buys and sells; the pool's and the
 * position's fee accounting is read after each trade; then the owner (the
 * program stand-in) claims.
 *
 * Run: npx ts-node scripts/07-onlyb-fees.ts
 */
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { CpAmm, PoolState, getUnClaimLpFee } from "@meteora-ag/cp-amm-sdk";
import { connectDevnet, loadWallets, solscanTx } from "../lib/env";
import { launchTestPool, tokenBalance } from "../lib/flows";
import {
  SwapEvent,
  claimFees,
  lockPermanently,
  swap,
  totalFee,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  ANCHOR_DIVISOR,
  Decimal,
  big,
  bn,
  fmtSol,
  fmtTokens,
  templateFor,
} from "../lib/template";
import { Ctx, topUp } from "../lib/tx";

const PRESALE = 10_000_000n;
type Trade =
  { side: "buy"; lamports: bigint } | { side: "sell"; share: "half" | "all" };
const TRADES: Trade[] = [
  { side: "buy", lamports: 10_000_000n },
  { side: "buy", lamports: 20_000_000n },
  { side: "sell", share: "half" },
  { side: "buy", lamports: 5_000_000n },
  { side: "sell", share: "all" },
];

const isZero32 = (bytes: number[]) => bytes.every((b) => b === 0);
const tokenAFeesZero = (s: PoolState) =>
  s.metrics.totalLpAFee.isZero() &&
  s.metrics.totalProtocolAFee.isZero() &&
  s.protocolAFee.isZero() &&
  isZero32(s.feeAPerLiquidity);

run(async () => {
  const report = new Report("07-onlyb-fees");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  await topUp(ctx, w.owner.publicKey, 0.2 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.08 * LAMPORTS_PER_SOL, "fund holder");

  const pool = await launchTestPool(ctx, w, t, PRESALE, "fees");
  const total = big(
    (await ctx.cpAmm.fetchPositionState(pool.position)).unlockedLiquidity
  );
  const lock = total / ANCHOR_DIVISOR;
  await lockPermanently(ctx, {
    pool,
    owner: w.owner,
    liquidity: bn(lock),
    label: "lock anchor",
  });

  // ------------------------------------------------------------ trades
  const holderTokens = getAssociatedTokenAddressSync(
    pool.mint,
    w.holder.publicKey
  );
  const rows: Record<string, string>[] = [];
  let feesInSolOnly = true;
  let ratesOk = true;
  let swapLpFees = 0n;
  let swapProtocolFees = 0n;
  for (const [i, trade] of TRADES.entries()) {
    const amountIn =
      trade.side === "buy"
        ? trade.lamports
        : trade.share === "all"
          ? await tokenBalance(ctx, holderTokens)
          : (await tokenBalance(ctx, holderTokens)) / 2n;
    const result = await swap(ctx, {
      pool: pool.pool,
      trader: w.holder,
      inputMint: trade.side === "buy" ? NATIVE_MINT : pool.mint,
      amountIn: bn(amountIn),
      label: `trade ${i + 1}: ${trade.side}`,
    });
    const r = (result.event as SwapEvent).swapResult;
    const fee = big(totalFee(r));
    swapLpFees += big(r.claimingFee);
    swapProtocolFees += big(r.protocolFee);
    // Buys pay the fee from the SOL going in, sells from the SOL coming out.
    const base =
      trade.side === "buy"
        ? big(r.includedFeeInputAmount)
        : big(r.outputAmount) + fee;
    const rate = new Decimal(fee.toString()).div(base.toString());
    ratesOk &&= rate.sub(0.015).abs().lt(1e-6);
    const after = await ctx.cpAmm.fetchPoolState(pool.pool);
    feesInSolOnly &&= tokenAFeesZero(after);
    rows.push({
      trade: `${i + 1} ${trade.side}`,
      in:
        trade.side === "buy"
          ? fmtSol(r.includedFeeInputAmount)
          : fmtTokens(r.includedFeeInputAmount),
      out:
        trade.side === "buy"
          ? fmtTokens(r.outputAmount)
          : fmtSol(r.outputAmount),
      feeSol: fmtSol(fee),
      rate: `${rate.mul(100).toFixed(4)}% of the ${trade.side === "buy" ? "SOL in" : "gross SOL out"}`,
      lp: fmtSol(r.claimingFee),
      protocol: fmtSol(r.protocolFee),
      tx: solscanTx(result.sent.signature),
    });
  }
  console.log("\nTrades (fees are always in SOL):");
  console.table(rows.map(({ tx, ...rest }) => rest));

  const s = await ctx.cpAmm.fetchPoolState(pool.pool);
  report.check(
    "damm 6",
    "every fee was taken in SOL (OnlyB)",
    feesInSolOnly,
    `after each of ${TRADES.length} trades: token A fees 0 (LP, protocol, per-liquidity accumulator). SOL totals: LP ${fmtSol(s.metrics.totalLpBFee)}, protocol ${fmtSol(s.metrics.totalProtocolBFee)}`
  );
  report.check(
    "damm 6",
    "buys pay from the SOL in, sells from the SOL out, at 1.50%",
    ratesOk,
    "every trade's fee is 1.5000% of the SOL side (tier 0)"
  );
  const allLp = big(s.metrics.totalLpBFee);
  const allProtocol = big(s.metrics.totalProtocolBFee);
  const protocolShare = new Decimal(allProtocol.toString()).div(
    (allLp + allProtocol).toString()
  );
  report.check(
    "damm 6",
    "Meteora takes 20%, the position gets 80%",
    protocolShare.sub(0.2).abs().lt(1e-6),
    `protocol ${fmtSol(allProtocol)} = ${protocolShare.mul(100).toFixed(4)}% of all fees (presale included); this script's trades: LP ${fmtSol(swapLpFees)}, protocol ${fmtSol(swapProtocolFees)}`
  );

  // ------------------------------------------------------------- claim
  const positionBefore = await ctx.cpAmm.fetchPositionState(pool.position);
  const unclaimed = getUnClaimLpFee(s, positionBefore);
  report.check(
    "damm 6",
    "the position's unclaimed fees are SOL only",
    unclaimed.feeTokenA.isZero() &&
      big(unclaimed.feeTokenB) > 0n &&
      allLp - big(unclaimed.feeTokenB) <= 2n,
    `unclaimed: ${fmtTokens(unclaimed.feeTokenA)}, ${fmtSol(unclaimed.feeTokenB)} (pool's LP total ${fmtSol(allLp)}: the position holds all liquidity, anchor included)`
  );

  const ownerTokens = getAssociatedTokenAddressSync(
    pool.mint,
    w.owner.publicKey
  );
  const solBefore = await connection.getBalance(w.owner.publicKey);
  const tokensBefore = await tokenBalance(ctx, ownerTokens);
  const claimed = await claimFees(ctx, {
    pool,
    owner: w.owner,
    state: s,
    label: "claim fees",
  });
  const solAfter = await connection.getBalance(w.owner.publicKey);
  const tokensAfter = await tokenBalance(ctx, ownerTokens);
  const feeB = big(claimed.event.feeBClaimed);
  report.check(
    "damm 6",
    "the claim pays SOL only, as native SOL",
    claimed.event.feeAClaimed.isZero() &&
      feeB === big(unclaimed.feeTokenB) &&
      BigInt(solAfter - solBefore) === feeB &&
      tokensAfter === tokensBefore,
    `claimed ${fmtTokens(claimed.event.feeAClaimed)} and ${fmtSol(feeB)}; the owner's SOL rose by ${fmtSol(solAfter - solBefore)}, its tokens by ${tokensAfter - tokensBefore}: ${solscanTx(claimed.sent.signature)}`
  );
  const after = await ctx.cpAmm.fetchPoolState(pool.pool);
  const positionAfter = await ctx.cpAmm.fetchPositionState(pool.position);
  report.check(
    "damm 6",
    "claiming doesn't touch the liquidity or the price",
    positionAfter.unlockedLiquidity.eq(positionBefore.unlockedLiquidity) &&
      positionAfter.permanentLockedLiquidity.eq(
        positionBefore.permanentLockedLiquidity
      ) &&
      after.liquidity.eq(s.liquidity) &&
      after.sqrtPrice.eq(s.sqrtPrice),
    `unlocked ${positionAfter.unlockedLiquidity}, locked ${positionAfter.permanentLockedLiquidity}, pool liquidity and price unchanged`
  );
  const left = getUnClaimLpFee(after, positionAfter);
  report.check(
    "damm 6",
    "nothing is left to claim",
    left.feeTokenA.isZero() && left.feeTokenB.isZero(),
    `unclaimed after: ${left.feeTokenA} / ${left.feeTokenB}`
  );
  report.measure(
    "damm 6",
    "claim transaction",
    `${claimed.sent.computeUnits} CU, ${claimed.sent.sizeBytes} bytes (SDK-built, with the WSOL account setup and unwrap)`
  );
  const half = feeB / 2n;
  report.info(
    "damm 6",
    "claim_fees split (Bench's program)",
    `the ${fmtSol(feeB)} claimed would go ${fmtSol(half)} to the owner and ${fmtSol(feeB - half)} to Bench (an odd lamport needs a rule, e.g. to Bench)`
  );

  report.finish({
    pool: pool.pool,
    mint: pool.mint,
    trades: rows,
    claimed: claimed.event,
    unclaimedBefore: unclaimed,
  });
});
