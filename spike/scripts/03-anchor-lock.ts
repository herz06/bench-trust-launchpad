/**
 * 03-anchor-lock
 *
 * docs/damm-v2.md §4 item 2: `permanent_lock_position` on a small slice;
 * `remove_all_liquidity` leaves exactly that slice. Tune the anchor size.
 *
 * Per anchor size: new pool, presale buy, lock the slice, remove all, then a
 * price-drop swap from the vault (PartialFill) to see whether the anchor keeps
 * the price movable down to P_min. The anchor works only while it holds a few
 * lamports of SOL at the pull price, so two sweeps:
 *   A. scaled template (1/100 supply, same price and fees), presale = M0: the
 *      price ends ~3.9x above the start. Amounts are 1/100 of the real template's.
 *   B. real template, the smallest possible launch (one 0.001 SOL deposit):
 *      the binding case for the anchor's SOL.
 *
 * Run: npx ts-node scripts/03-anchor-lock.ts
 */
import BN from "bn.js";
import { Keypair, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { NATIVE_MINT, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  CpAmm,
  Swap2Params,
  SwapMode,
  getTokenProgram,
} from "@meteora-ag/cp-amm-sdk";
import { Role, connectDevnet, loadWallets, solscanTx } from "../lib/env";
import { createTestToken, grindMint } from "../lib/mint";
import {
  SwapEvent,
  buildRemoveAll,
  createTestPool,
  lockPermanently,
  removeAll,
  swap,
  totalFee,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  Decimal,
  Template,
  U32_MAX,
  amountBForLiquidity,
  big,
  bn,
  docBaseFee,
  fmtSol,
  fmtTokens,
  poolFeesFor,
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

interface Case {
  sweep: string;
  template: Template;
  presaleLamports: bigint;
  /** Anchor = position liquidity / 10^k. */
  k: number;
}

const SWEEP_A: Case[] = [2, 4, 6, 8, 10].map((k) => ({
  sweep: "A",
  template: templateFor("scaled"),
  presaleLamports: 500_000_000n,
  k,
}));
const SWEEP_B: Case[] = [4, 5, 6].map((k) => ({
  sweep: "B",
  template: templateFor("real"),
  presaleLamports: 1_000_000n,
  k,
}));

interface Row {
  case: string;
  price: string;
  anchorSolAtPull: string;
  tokensToDrop: string;
  drop: string;
  solOut: string;
  anchorTokensAtMin: string;
  cu: string;
}

run(async () => {
  const report = new Report("03-anchor-lock");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  // The owner plays the program: it pays the presale and gets the SOL back at each pull.
  await topUp(ctx, w.owner.publicKey, 0.8 * LAMPORTS_PER_SOL, "fund owner");

  const rows: Row[] = [];
  const state = { quotesExact: true, secondRemoveChecked: false };
  const working: Record<string, string[]> = { A: [], B: [] };
  for (const c of [...SWEEP_A, ...SWEEP_B]) {
    const row = await runCase(report, ctx, w, c, state);
    rows.push(row);
    if (row.drop.startsWith("reached P_min"))
      working[c.sweep].push(`1e-${c.k}`);
  }

  report.check(
    "damm 2",
    "remove_all paid out exactly the SDK's withdraw quote",
    state.quotesExact,
    state.quotesExact
      ? "token and SOL amounts equal the quote in every case"
      : "at least one case differed from its quote"
  );
  console.log(
    "\nAnchor sizes (A: scaled, presale = M0; B: real template, a 0.001 SOL launch):"
  );
  console.table(rows);
  report.info(
    "damm 2",
    "sweep A: anchors that drop the price to P_min",
    working.A.join(", ") || "none"
  );
  report.info(
    "damm 2",
    "sweep B (0.001 SOL launch): anchors that drop the price to P_min",
    working.B.join(", ") || "none"
  );
  report.finish({ sweeps: { A: SWEEP_A, B: SWEEP_B }, rows });
});

async function runCase(
  report: Report,
  ctx: Ctx,
  w: Record<Role, Keypair>,
  c: Case,
  state: { quotesExact: boolean; secondRemoveChecked: boolean }
): Promise<Row> {
  const { connection } = ctx;
  const t = c.template;
  const name = `${c.sweep}: anchor 1e-${c.k}, presale ${fmtSol(c.presaleLamports)} (${t.name})`;
  const ground = grindMint();
  const token = await createTestToken(ctx, {
    mint: ground.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: `${name}: create mint`,
  });
  const pool = await createTestPool(ctx, {
    template: t,
    mint: token.mint,
    poolPayer: w.owner,
    creator: w.owner.publicKey,
    tokenAAmount: t.supply,
    poolFees: poolFeesFor(docBaseFee(U32_MAX)),
    label: `${name}: create pool`,
  });
  await swap(ctx, {
    pool: pool.pool,
    trader: w.owner,
    inputMint: NATIVE_MINT,
    amountIn: bn(c.presaleLamports),
    label: `${name}: presale buy`,
  });

  // Lock the slice, then remove everything else.
  const total = big(
    (await ctx.cpAmm.fetchPositionState(pool.position)).unlockedLiquidity
  );
  const lock = total / 10n ** BigInt(c.k);
  const locked = await lockPermanently(ctx, {
    pool,
    owner: w.owner,
    liquidity: bn(lock),
    label: `${name}: permanent lock`,
  });
  const removed = await removeAll(ctx, {
    pool,
    owner: w.owner,
    label: `${name}: remove all`,
  });
  const position = await ctx.cpAmm.fetchPositionState(pool.position);
  const after = await ctx.cpAmm.fetchPoolState(pool.pool);
  report.check(
    "damm 2",
    `${name}: remove_all leaves exactly the locked slice`,
    big(locked.event.lockLiquidityAmount) === lock &&
      position.unlockedLiquidity.isZero() &&
      big(position.permanentLockedLiquidity) === lock &&
      big(after.liquidity) === lock,
    `locked ${lock} of ${total} (Q64); after: unlocked ${position.unlockedLiquidity}, pool liquidity ${after.liquidity}. Owner got ${fmtSol(removed.event.tokenBAmount)} and ${fmtTokens(removed.event.tokenAAmount)}: ${solscanTx(removed.sent.signature)}`
  );
  state.quotesExact &&=
    removed.event.tokenAAmount.eq(removed.quote.outAmountA) &&
    removed.event.tokenBAmount.eq(removed.quote.outAmountB);

  if (!state.secondRemoveChecked) {
    const tx = await buildRemoveAll(ctx, {
      pool,
      owner: w.owner,
      state: after,
      minA: new BN(0),
      minB: new BN(0),
    });
    const sim = await simulateIxs(connection, tx.instructions, [
      w.payer,
      w.owner,
    ]);
    report.check(
      "damm 2",
      "a second remove_all fails (nothing unlocked)",
      sim.err !== null,
      lastError(sim.logs, sim.err)
    );
    state.secondRemoveChecked = true;
  }

  // What the anchor holds at the pull price, and the price drop.
  const sP = big(after.sqrtPrice);
  const anchorSol = amountBForLiquidity(lock, t.sqrtMinPrice, sP);
  const needed = tokensToReachMin(lock, t.sqrtMinPrice, sP);
  const ratio = new Decimal(sP.toString())
    .div(t.sqrtMinPrice.toString())
    .pow(2);
  const vaultAta = getAssociatedTokenAddressSync(token.mint, w.owner.publicKey);
  const vaultTokens = BigInt(
    (await connection.getTokenAccountBalance(vaultAta, "confirmed")).value
      .amount
  );
  const amountIn =
    needed * 2n + 1_000n < vaultTokens ? needed * 2n + 1_000n : vaultTokens;
  const row: Row = {
    case: `${c.sweep} 1e-${c.k}`,
    price: `${ratio.toFixed(4)}x start`,
    anchorSolAtPull: `${anchorSol} lamports`,
    tokensToDrop: fmtTokens(needed),
    drop: "",
    solOut: "",
    anchorTokensAtMin: "",
    cu: `lock ${locked.sent.computeUnits}, remove ${removed.sent.computeUnits}`,
  };
  try {
    const drop = await swap(ctx, {
      pool: pool.pool,
      trader: w.owner,
      inputMint: token.mint,
      amountIn: bn(amountIn),
      swapMode: SwapMode.PartialFill,
      label: `${name}: price drop`,
    });
    const r = drop.event.swapResult;
    const atMin = await ctx.cpAmm.fetchPoolState(pool.pool);
    const above = big(atMin.sqrtPrice) - t.sqrtMinPrice;
    row.drop =
      above === 0n ? "reached P_min" : `stopped ${above} Q64 units above P_min`;
    row.solOut = `${r.outputAmount} lamports (fee ${totalFee(r)})`;
    row.anchorTokensAtMin = fmtTokens(atMin.tokenAAmount);
    row.cu += `, drop ${drop.sent.computeUnits}`;
    report.measure(
      "damm 2",
      `${name}: price drop`,
      `${row.drop}: sold ${fmtTokens(r.includedFeeInputAmount)} (needed ${row.tokensToDrop}), got ${row.solOut}; the anchor holds ${row.anchorTokensAtMin} at P_min: ${solscanTx(drop.sent.signature)}`
    );
  } catch (e) {
    // The SDK refused to quote. Ask the program directly: same swap, minimum out 0, simulated.
    const s = await ctx.cpAmm.fetchPoolState(pool.pool);
    const tx = await ctx.cpAmm.swap2({
      payer: w.owner.publicKey,
      pool: pool.pool,
      inputTokenMint: token.mint,
      outputTokenMint: NATIVE_MINT,
      tokenAMint: s.tokenAMint,
      tokenBMint: s.tokenBMint,
      tokenAVault: s.tokenAVault,
      tokenBVault: s.tokenBVault,
      tokenAProgram: getTokenProgram(s.tokenAFlag),
      tokenBProgram: getTokenProgram(s.tokenBFlag),
      referralTokenAccount: null,
      poolState: s,
      swapMode: SwapMode.PartialFill,
      amountIn: bn(amountIn),
      minimumAmountOut: new BN(0),
    } as Swap2Params);
    const sim = await simulateIxs(connection, tx.instructions, [
      w.payer,
      w.owner,
    ]);
    if (sim.err) {
      row.drop = `failed (SDK: ${errorSummary(e)}; program: ${lastError(sim.logs, sim.err)})`;
      report.measure(
        "damm 2",
        `${name}: price drop`,
        `${row.drop}; the anchor held ${anchorSol} lamports at the pull price`
      );
    } else {
      // The program accepts it (Bench's program builds the swap itself): send it and see where the price ends.
      const sent = await sendTx(
        ctx,
        tx,
        [ctx.payer, w.owner],
        `${name}: price drop (minimum out 0)`
      );
      const r = (findEvent(sent, "EvtSwap2") as SwapEvent).swapResult;
      const atMin = await ctx.cpAmm.fetchPoolState(pool.pool);
      const above = big(atMin.sqrtPrice) - t.sqrtMinPrice;
      row.drop =
        above === 0n
          ? "reached P_min (program only; SDK won't quote 0 SOL out)"
          : `stopped ${above} Q64 units above P_min`;
      row.solOut = `${r.outputAmount} lamports (fee ${totalFee(r)})`;
      row.anchorTokensAtMin = fmtTokens(atMin.tokenAAmount);
      row.cu += `, drop ${sent.computeUnits}`;
      report.measure(
        "damm 2",
        `${name}: price drop`,
        `${row.drop}: sold ${fmtTokens(r.includedFeeInputAmount)}, got ${row.solOut}; the anchor held ${anchorSol} lamports at the pull price: ${solscanTx(sent.signature)}`
      );
    }
  }
  return row;
}

function lastError(logs: string[], err: unknown): string {
  return (
    logs.filter((l) => /Error|failed/i.test(l)).slice(-1)[0] ??
    JSON.stringify(err)
  );
}
