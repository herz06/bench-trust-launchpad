/**
 * 12-config-pool
 *
 * The checks that needed Bench's devnet DAMM v2 config (63zAy5…). Its pool
 * creator authority is the PDA ["damm_pool_creator"] of Bench's devnet program
 * ID, so every pool through it needs that PDA's signature. The devnet test
 * program in spike/program (deployed at that ID; NOT Bench's program) gives it
 * through invoke_signed. Its one instruction, launch_test, does what Bench's
 * launch will do on DAMM v2: create the pool through the config, swap the
 * presale in and lock the anchor, all as CPIs. The owner wallet stands in for
 * Bench's vault and position PDAs; only the pool creator is a real PDA.
 *
 * 0. Setup: the program is deployed with the dedicated upgrade authority; its
 *    PDA is the config's authority. Guard: another payer is refused.
 * 1. damm 9 + damm 3: the launch through the config in one instruction. Range,
 *    scheduler, OnlyB and activation stored; price on the curve; anchor
 *    locked; size and CU.
 * 2. Fees of a config pool: the config stores 0% protocol and referral fees.
 *    Does its pool still pay Meteora 20% (fee-schedule.md's assumption)?
 * 3. Token order: a mint that sorts after WSOL, passed as token A.
 * 4. No blocking the launch: an outsider pre-funds the config pool's future
 *    addresses before the launch.
 * 5. Pull cycle on the config pool: remove all, PartialFill drop to P_min,
 *    token-only restart, a buy in the new cycle, claim.
 *
 * Needs the test program deployed (spike/README.md, "The test program").
 * Run: npx ts-node scripts/12-config-pool.ts
 */
import BN from "bn.js";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ActivationType,
  CollectFeeMode,
  CpAmm,
  SwapMode,
  deriveCustomizablePoolAddress,
  derivePoolAuthority,
  getUnClaimLpFee,
} from "@meteora-ag/cp-amm-sdk";
import {
  BENCH_DEVNET_CONFIG,
  BENCH_SPIKE_PROGRAM_ID,
  DAMM_EVENT_AUTHORITY,
  LaunchTestAccounts,
  launchTestInstruction,
  poolCreatorPda,
} from "../lib/benchSpike";
import {
  DAMM_V2_PROGRAM_ID,
  connectDevnet,
  loadWallets,
  solscanAccount,
  solscanTx,
} from "../lib/env";
import { Wallets, tokenBalance } from "../lib/flows";
import { createTestToken, grindMint, mintSortingAfterWsol } from "../lib/mint";
import {
  LiquidityChangeEvent,
  SwapEvent,
  SwapResultData,
  TestPool,
  buildAddLiquidity,
  buildSwapNoQuote,
  claimFees,
  depositQuoteForTokens,
  removeAll,
  storedBaseFee,
  swap,
  totalFee,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  ANCHOR_DIVISOR,
  DOC_FEE,
  Decimal,
  Template,
  U32_MAX,
  big,
  bn,
  curveSqrtPrice,
  curveTokensOut,
  docBaseFee,
  fmtSol,
  fmtTokens,
  relErr,
  templateFor,
} from "../lib/template";
import {
  Ctx,
  DEFAULT_CU_LIMIT,
  Sent,
  TX_SIZE_LIMIT,
  compileMessage,
  createLookupTable,
  errorSummary,
  findEvent,
  messageStats,
  sendIxs,
  sendTx,
  simulateIxs,
  topUp,
} from "../lib/tx";

const PRESALE = 10_000_000n; // 0.01 SOL
const TRADE = 10_000_000n; // 0.01 SOL
/** Lamports an outsider sends to each future address (above the rent minimum for an empty account). */
const PREFUND = 1_000_000;
const V1_SIZE_LIMIT = 4096;
const ACCOUNT_LIMIT = 64;
/** The dedicated devnet upgrade authority: its public key only (the keypair stays in anchor/keys/). */
const UPGRADE_AUTHORITY = new PublicKey(
  "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B"
);
/** Config type in the DAMM v2 program: Static = 0, Dynamic = 1. */
const CONFIG_TYPE_DYNAMIC = 1;

interface Launch {
  mint: PublicKey;
  nft: Keypair;
  /** Wrap the presale SOL, launch_test, close the WSOL account. */
  ixs: TransactionInstruction[];
  launchIx: TransactionInstruction;
  accounts: LaunchTestAccounts;
  liquidity: bigint;
  anchor: bigint;
}

run(async () => {
  const report = new Report("12-config-pool");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  await topUp(ctx, w.owner.publicKey, 0.3 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.1 * LAMPORTS_PER_SOL, "fund holder");
  await topUp(
    ctx,
    w.outsider.publicKey,
    0.05 * LAMPORTS_PER_SOL,
    "fund outsider"
  );

  // ------------------------------------------------------------ 0. setup
  const program = await programInfo(ctx, BENCH_SPIKE_PROGRAM_ID);
  report.check(
    "setup",
    "the test program is deployed at Bench's devnet program ID",
    program.executable &&
      program.authority !== null &&
      program.authority.equals(UPGRADE_AUTHORITY),
    `${solscanAccount(BENCH_SPIKE_PROGRAM_ID)}: executable ${program.executable}, upgrade authority ${program.authority?.toBase58() ?? "none"} (the dedicated devnet key), deployed in slot ${program.slot}`
  );
  const config = await ctx.cpAmm.fetchConfigState(BENCH_DEVNET_CONFIG);
  report.check(
    "setup",
    "the program's PDA is the config's pool creator authority",
    config.configType === CONFIG_TYPE_DYNAMIC &&
      config.poolCreatorAuthority.equals(poolCreatorPda()),
    `dynamic config ${BENCH_DEVNET_CONFIG.toBase58()}, authority ${config.poolCreatorAuthority.toBase58()} = PDA ["damm_pool_creator"] of ${BENCH_SPIKE_PROGRAM_ID.toBase58()}`
  );

  // The launch carries the config, the PDA and a second signer, so it uses the
  // shared lookup table (or a v1 transaction), as Bench's launch will.
  const table = await createLookupTable(
    ctx,
    [
      DAMM_V2_PROGRAM_ID,
      derivePoolAuthority(),
      DAMM_EVENT_AUTHORITY,
      TOKEN_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SystemProgram.programId,
      NATIVE_MINT,
      BENCH_DEVNET_CONFIG,
      poolCreatorPda(),
    ],
    "shared table"
  );

  const token = await createTestToken(ctx, {
    mint: grindMint().keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "launch: create mint",
  });
  const mint = token.mint;

  // Guard: the same launch with another wallet as payer must be refused.
  const guarded = buildLaunch(ctx, w, t, mint, {
    presale: PRESALE,
    anchor: true,
    payer: w.outsider.publicKey,
  });
  const guardSim = await simulateIxs(
    connection,
    guarded.ixs,
    [w.outsider, w.owner, guarded.nft],
    { lookupTables: [table] }
  );
  report.check(
    "guard",
    "launch_test from a payer other than the spike payer is refused",
    guardSim.err !== null &&
      guardSim.logs.some((l) => l.includes("NotTestAdmin")),
    guardSim.err
      ? `rejected: ${guardSim.logs.filter((l) => l.includes("Error Code")).slice(-1)[0] ?? JSON.stringify(guardSim.err)}`
      : "ACCEPTED: anyone could create pools through Bench's devnet config with this program"
  );

  // ------------------------------------------- 1. the launch in one instruction
  const l = buildLaunch(ctx, w, t, mint, { presale: PRESALE, anchor: true });
  const all = {
    withTable: messageStats(
      compileMessage(ctx.payer.publicKey, l.ixs, { lookupTables: [table] })
    ),
    inline: messageStats(compileMessage(ctx.payer.publicKey, l.ixs)),
  };
  const only = {
    withTable: messageStats(
      compileMessage(ctx.payer.publicKey, [l.launchIx], {
        lookupTables: [table],
      })
    ),
    inline: messageStats(compileMessage(ctx.payer.publicKey, [l.launchIx])),
  };
  report.measure(
    "damm 3",
    "size of the launch transaction",
    `with the WSOL wrap and close: ${all.withTable.sizeBytes} bytes v0 with the shared table (${all.withTable.staticKeys} inline + ${all.withTable.loadedFromTables} from the table), ${all.inline.sizeBytes} all inline; ${all.withTable.totalAccounts} accounts, ${all.withTable.signatures} signatures. launch_test alone: ${only.withTable.sizeBytes} / ${only.inline.sizeBytes} bytes, ${only.withTable.totalAccounts} accounts`
  );
  report.check(
    "damm 3",
    "the launch fits one v0 transaction with the table, and one v1 without it",
    all.withTable.sizeBytes <= TX_SIZE_LIMIT &&
      all.inline.sizeBytes <= V1_SIZE_LIMIT &&
      all.withTable.totalAccounts <= ACCOUNT_LIMIT,
    `${all.withTable.sizeBytes} of ${TX_SIZE_LIMIT} bytes (v0), ${all.inline.sizeBytes} of ${V1_SIZE_LIMIT} (v1), ${all.withTable.totalAccounts} of ${ACCOUNT_LIMIT} accounts`
  );

  const sent = await sendIxs(
    ctx,
    l.ixs,
    [ctx.payer, w.owner, l.nft],
    "launch through the config (one instruction)",
    { lookupTables: [table] }
  );
  const init = findEvent(sent, "EvtInitializePool");
  const sw = findEvent(sent, "EvtSwap2") as SwapEvent;
  findEvent(sent, "EvtPermanentLockPosition");
  const keys = sent.response.transaction.message.getAccountKeys({
    accountKeysFromLookups: sent.response.meta?.loadedAddresses,
  });
  const topLevel = sent.response.transaction.message.compiledInstructions.map(
    (ix) => keys.get(ix.programIdIndex)!
  );
  report.check(
    "damm 3",
    "pool creation, presale swap and anchor lock are CPIs of one instruction",
    !topLevel.some((p) => p.equals(DAMM_V2_PROGRAM_ID)) &&
      topLevel.filter((p) => p.equals(BENCH_SPIKE_PROGRAM_ID)).length === 1,
    `${solscanTx(sent.signature)}: one launch_test instruction; DAMM v2 appears only as inner instructions (pool, swap and lock events from the one signature)`
  );
  const launchCu = consumedBy(sent, BENCH_SPIKE_PROGRAM_ID);
  report.measure(
    "damm 3",
    "launch compute",
    `launch_test: ${launchCu.toLocaleString("en-US")} CU (the three CPIs included); whole transaction ${sent.computeUnits.toLocaleString("en-US")} of ${DEFAULT_CU_LIMIT.toLocaleString("en-US")} CU; ${sent.sizeBytes} bytes sent; fee ${fmtSol(sent.feeLamports)}`
  );

  const s = await ctx.cpAmm.fetchPoolState(l.accounts.pool);
  const stored = storedBaseFee(s);
  report.check(
    "damm 9",
    "the config accepts our range, fee scheduler, OnlyB and timestamp activation",
    big(s.sqrtMinPrice) === t.sqrtMinPrice &&
      big(s.sqrtMaxPrice) === t.sqrtMaxPrice &&
      s.collectFeeMode === CollectFeeMode.OnlyB &&
      s.activationType === ActivationType.Timestamp &&
      stored.baseFeeMode === DOC_FEE.baseFeeMode &&
      big(stored.cliffFeeNumerator) === BigInt(DOC_FEE.cliffFeeNumerator) &&
      stored.numberOfPeriod === DOC_FEE.numberOfPeriod &&
      stored.sqrtPriceStepBps === DOC_FEE.sqrtPriceStepBps &&
      big(stored.reductionFactor) === BigInt(DOC_FEE.reductionFactor) &&
      stored.schedulerExpirationDuration === U32_MAX,
    `range [P_min, global max]; market-cap scheduler mode ${stored.baseFeeMode}, cliff ${stored.cliffFeeNumerator}, ${stored.numberOfPeriod} periods, step ${stored.sqrtPriceStepBps} bps, reduction ${stored.reductionFactor}, expiration ${stored.schedulerExpirationDuration} s; collect_fee_mode ${s.collectFeeMode}; activation type ${s.activationType}`
  );
  report.check(
    "damm 9",
    'the pool lives at ["pool", config, max, min], signed by our PDA',
    new PublicKey(init.pool).equals(l.accounts.pool) &&
      !l.accounts.pool.equals(deriveCustomizablePoolAddress(mint, NATIVE_MINT)),
    `${l.accounts.pool.toBase58()} (not the pair's customizable address); creator ${new PublicKey(init.creator).toBase58()} (the owner, Bench's vault stand-in)`
  );
  const vaultB = sent.response.meta?.postTokenBalances?.find((b) =>
    keys.get(b.accountIndex)?.equals(l.accounts.tokenBVault)
  );
  report.info(
    "damm 9",
    "WSOL taken at pool creation",
    `${init.totalAmountB} lamports (event total_amount_b; the position's own deposit ${init.tokenBAmount}). The SOL vault held ${vaultB?.uiTokenAmount.amount ?? "?"} lamports after the launch: exactly the presale, and only the presale was wrapped. A customizable pool takes a 1-lamport WSOL minimum (01); a pool through the config takes none`
  );
  report.check(
    "token order",
    "config pool: our mint is token A, WSOL token B",
    s.tokenAMint.equals(mint) && s.tokenBMint.equals(NATIVE_MINT),
    `A ${s.tokenAMint.toBase58()}, B ${s.tokenBMint.toBase58()}`
  );
  const position = await ctx.cpAmm.fetchPositionState(l.accounts.position);
  const net = big(sw.swapResult.excludedFeeInputAmount);
  report.check(
    "damm 3",
    "the price opened on the curve and the anchor is locked",
    big(position.permanentLockedLiquidity) === l.anchor &&
      big(position.unlockedLiquidity) === l.liquidity - l.anchor &&
      relErr(big(s.sqrtPrice), curveSqrtPrice(t, net)) < 1e-9 &&
      relErr(big(sw.swapResult.outputAmount), curveTokensOut(t, net)) < 1e-9,
    `presale ${fmtSol(PRESALE)} bought ${fmtTokens(sw.swapResult.outputAmount)}; anchor ${l.anchor} of ${l.liquidity} locked (1e-4); price on the curve`
  );

  // The presale tokens belong to the depositors (not part of a later restart).
  const vaultAta = getAssociatedTokenAddressSync(mint, w.owner.publicKey);
  const holderAta = getAssociatedTokenAddressSync(mint, w.holder.publicKey);
  await sendIxs(
    ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.payer.publicKey,
        holderAta,
        w.holder.publicKey,
        mint
      ),
      createTransferInstruction(
        vaultAta,
        holderAta,
        w.owner.publicKey,
        big(sw.swapResult.outputAmount)
      ),
    ],
    [ctx.payer, w.owner],
    "presale tokens to the depositors"
  );

  // ------------------------------------------------ 2. fees of a config pool
  const pf = s.poolFees;
  report.info(
    "config fees",
    "fee shares stored in the pool",
    `protocol ${pf.protocolFeePercent}% of each fee, referral ${pf.referralFeePercent}% of the protocol fee. The config itself stores ${config.poolFees.protocolFeePercent}% / ${config.poolFees.referralFeePercent}%`
  );
  const plain = await swap(ctx, {
    pool: l.accounts.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(TRADE),
    label: "holder buy",
  });
  const benchWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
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
    ],
    [ctx.payer],
    "Bench's WSOL account (referral)"
  );
  const benchBefore = await tokenBalance(ctx, benchWsol);
  const referred = await swap(ctx, {
    pool: l.accounts.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(TRADE),
    referralTokenAccount: benchWsol,
    label: "holder buy, Bench as referral",
  });
  const benchGain = (await tokenBalance(ctx, benchWsol)) - benchBefore;
  const splits = [
    { name: "presale (CPI)", r: sw.swapResult },
    { name: "holder buy", r: plain.event.swapResult },
    { name: "holder buy, Bench referral", r: referred.event.swapResult },
  ];
  const split = (r: SwapResultData) => {
    const fee = big(totalFee(r));
    const meteora = big(r.protocolFee) + big(r.referralFee);
    return {
      fee,
      meteora,
      share: new Decimal(meteora.toString()).div(fee.toString()),
    };
  };
  console.log("\nFee splits on the config pool:");
  console.table(
    splits.map(({ name, r }) => ({
      trade: name,
      fee: fmtSol(totalFee(r)),
      lp: fmtSol(r.claimingFee),
      meteora: fmtSol(r.protocolFee),
      referral: fmtSol(r.referralFee),
      protocolShare: `${split(r).share.mul(100).toFixed(4)}%`,
    }))
  );
  report.check(
    "config fees",
    "Meteora gets 20% of every fee, as on customizable pools (fee-schedule.md)",
    splits.every(
      ({ r }) =>
        split(r).meteora * 100n - split(r).fee * 20n <= 100n && // within 1 lamport
        split(r).fee * 20n - split(r).meteora * 100n <= 100n
    ),
    splits
      .map(
        ({ name, r }) =>
          `${name}: ${fmtSol(split(r).meteora)} of ${fmtSol(split(r).fee)} (${split(r).share.mul(100).toFixed(4)}%)`
      )
      .join("; ")
  );
  const rr = referred.event.swapResult;
  const protocolTotal = big(rr.protocolFee) + big(rr.referralFee);
  const expectedReferral =
    (protocolTotal * BigInt(pf.referralFeePercent)) / 100n;
  report.check(
    "config fees",
    "Bench as referral gets 20% of the protocol fee, in SOL",
    pf.referralFeePercent === 20 &&
      big(rr.referralFee) === expectedReferral &&
      benchGain === big(rr.referralFee),
    `referral ${fmtSol(rr.referralFee)} of the protocol fee ${fmtSol(protocolTotal)}; Bench's WSOL account got ${fmtSol(benchGain)}: ${solscanTx(referred.sent.signature)}`
  );

  // ----------------------------------------------------------- 3. token order
  const unsorted = await createTestToken(ctx, {
    mint: mintSortingAfterWsol(),
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "token order: create mint (sorts after WSOL)",
  });
  const lu = buildLaunch(ctx, w, t, unsorted.mint, {
    presale: 0n,
    anchor: false,
  });
  try {
    const sentU = await sendIxs(
      ctx,
      lu.ixs,
      [ctx.payer, w.owner, lu.nft],
      "token order: launch_test with a mint after WSOL as token A",
      { lookupTables: [table] }
    );
    const su = await ctx.cpAmm.fetchPoolState(lu.accounts.pool);
    report.check(
      "token order",
      "dynamic config: A and B kept as passed (not sorted)",
      su.tokenAMint.equals(unsorted.mint) && su.tokenBMint.equals(NATIVE_MINT),
      `token A = ${su.tokenAMint.toBase58()} although it sorts after WSOL; pool ${lu.accounts.pool.toBase58()}: ${solscanTx(sentU.signature)}`
    );
  } catch (e) {
    report.info(
      "token order",
      "dynamic config rejected a mint after WSOL as token A",
      `${errorSummary(e)} (grinding at token creation makes this irrelevant for Bench)`
    );
  }

  // ------------------------------------------------ 4. no blocking the launch
  const grief = await createTestToken(ctx, {
    mint: grindMint().keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "grief: create mint",
  });
  const lg = buildLaunch(ctx, w, t, grief.mint, {
    presale: PRESALE,
    anchor: true,
  });
  const targets: Record<string, PublicKey> = {
    pool: lg.accounts.pool,
    "token A vault": lg.accounts.tokenAVault,
    "token B vault": lg.accounts.tokenBVault,
    position: lg.accounts.position,
    "position NFT account": lg.accounts.positionNftAccount,
    "position NFT mint": lg.nft.publicKey,
  };
  await sendIxs(
    ctx,
    Object.values(targets).map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: PREFUND,
      })
    ),
    [ctx.payer, w.outsider],
    "grief: outsider pre-funds the config pool's future addresses"
  );
  try {
    const sentG = await sendIxs(
      ctx,
      lg.ixs,
      [ctx.payer, w.owner, lg.nft],
      "grief: launch through the config",
      { lookupTables: [table] }
    );
    const sg = await ctx.cpAmm.fetchPoolState(lg.accounts.pool);
    report.check(
      "no blocking",
      "pre-funding the config pool's future addresses doesn't block the launch",
      sg.tokenAMint.equals(grief.mint),
      `all six (${Object.keys(targets).join(", ")}) got ${fmtSol(PREFUND)} each first; launch_test still created the pool, swapped and locked: ${solscanTx(sentG.signature)}`
    );
  } catch (e) {
    report.check(
      "no blocking",
      "pre-funding the config pool's future addresses doesn't block the launch",
      false,
      `launch failed: ${errorSummary(e)}`
    );
  }

  // -------------------------------------------- 5. pull cycle on the config pool
  const pool: TestPool = {
    pool: l.accounts.pool,
    position: l.accounts.position,
    positionNftMint: l.nft.publicKey,
    positionNftAccount: l.accounts.positionNftAccount,
    mint,
    liquidityDelta: bn(l.liquidity),
    created: sent,
  };
  const removed = await removeAll(ctx, {
    pool,
    owner: w.owner,
    label: "pull: remove all",
  });
  const pulled = await ctx.cpAmm.fetchPoolState(pool.pool);
  const pulledPosition = await ctx.cpAmm.fetchPositionState(pool.position);
  report.check(
    "pull cycle",
    "remove_all_liquidity leaves exactly the anchor",
    big(pulled.liquidity) === l.anchor &&
      pulledPosition.unlockedLiquidity.isZero() &&
      big(pulledPosition.permanentLockedLiquidity) === l.anchor,
    `got ${fmtTokens(removed.event.tokenAAmount)} and ${fmtSol(removed.event.tokenBAmount)} back; pool liquidity ${pulled.liquidity} = the anchor: ${solscanTx(removed.sent.signature)}`
  );

  const vault = await tokenBalance(ctx, vaultAta);
  const offer = vault / 2n;
  const dropTx = await buildSwapNoQuote(ctx, {
    state: pulled,
    pool: pool.pool,
    trader: w.owner.publicKey,
    inputMint: mint,
    swapMode: SwapMode.PartialFill,
    amountIn: bn(offer),
    minimumAmountOut: new BN(0),
  });
  const drop = await sendTx(
    ctx,
    dropTx,
    [ctx.payer, w.owner],
    "pull: PartialFill drop to P_min"
  );
  const dropEvent = findEvent(drop, "EvtSwap2") as SwapEvent;
  const atMin = await ctx.cpAmm.fetchPoolState(pool.pool);
  report.check(
    "pull cycle",
    "a PartialFill sell of at most half the vault lands exactly on P_min",
    big(atMin.sqrtPrice) === t.sqrtMinPrice &&
      big(dropEvent.swapResult.includedFeeInputAmount) <= offer,
    `offered ${fmtTokens(offer)} (half the vault), sold ${fmtTokens(dropEvent.swapResult.includedFeeInputAmount)} for ${fmtSol(dropEvent.swapResult.outputAmount)}: ${solscanTx(drop.signature)}`
  );

  const vaultNow = await tokenBalance(ctx, vaultAta);
  const quote = depositQuoteForTokens(ctx, atMin, bn(vaultNow));
  const addTx = await buildAddLiquidity(ctx, {
    pool,
    owner: w.owner,
    state: atMin,
    liquidityDelta: quote.liquidityDelta,
    maxA: bn(vaultNow),
    maxB: new BN(0),
  });
  const added = await sendTx(
    ctx,
    addTx,
    [ctx.payer, w.owner],
    "pull: token-only restart at P_min"
  );
  const change = findEvent(added, "EvtLiquidityChange") as LiquidityChangeEvent;
  const restarted = await ctx.cpAmm.fetchPoolState(pool.pool);
  report.check(
    "pull cycle",
    "the token-only restart at P_min needs 0 SOL",
    quote.outputAmount.isZero() &&
      change.tokenBAmount.isZero() &&
      big(restarted.sqrtPrice) === t.sqrtMinPrice &&
      big(restarted.liquidity) === l.anchor + big(quote.liquidityDelta),
    `deposited ${fmtTokens(change.tokenAAmount)} and ${change.tokenBAmount} lamports; the price stays at P_min: ${solscanTx(added.signature)}`
  );

  const buy = await swap(ctx, {
    pool: pool.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(TRADE),
    label: "new cycle: holder buy",
  });
  report.check(
    "pull cycle",
    "the new cycle trades from the start price at 1.50%",
    big(totalFee(buy.event.swapResult)) * 10_000n === TRADE * 150n,
    `a ${fmtSol(TRADE)} buy paid ${fmtSol(totalFee(buy.event.swapResult))} and got ${fmtTokens(buy.event.swapResult.outputAmount)}: ${solscanTx(buy.sent.signature)}`
  );

  const before = await ctx.cpAmm.fetchPoolState(pool.pool);
  const unclaimed = getUnClaimLpFee(
    before,
    await ctx.cpAmm.fetchPositionState(pool.position)
  );
  const solBefore = await connection.getBalance(w.owner.publicKey);
  const claimed = await claimFees(ctx, {
    pool,
    owner: w.owner,
    state: before,
    label: "claim fees",
  });
  const solAfter = await connection.getBalance(w.owner.publicKey);
  const feeB = big(claimed.event.feeBClaimed);
  report.check(
    "pull cycle",
    "the claim pays the position's fees in SOL only",
    claimed.event.feeAClaimed.isZero() &&
      feeB > 0n &&
      feeB === big(unclaimed.feeTokenB) &&
      BigInt(solAfter - solBefore) === feeB,
    `claimed ${fmtTokens(claimed.event.feeAClaimed)} and ${fmtSol(feeB)} (all fees since the launch, LP share); the owner's SOL rose by ${fmtSol(solAfter - solBefore)}: ${solscanTx(claimed.sent.signature)}`
  );

  report.finish({
    program: { id: BENCH_SPIKE_PROGRAM_ID, ...program },
    config: BENCH_DEVNET_CONFIG,
    poolCreator: poolCreatorPda(),
    table: table.key,
    launch: {
      pool: l.accounts.pool,
      position: l.accounts.position,
      mint,
      signature: sent.signature,
      computeUnits: { launchTest: launchCu, transaction: sent.computeUnits },
      sizes: { transaction: all, launchTestOnly: only },
    },
    feeSplits: splits.map(({ name, r }) => ({ name, ...r })),
    tokenOrderPool: lu.accounts.pool,
    griefPool: lg.accounts.pool,
  });
});

/** The launch transaction's instructions for `mint`, with the template's range and fees. */
function buildLaunch(
  ctx: Ctx,
  w: Wallets,
  t: Template,
  mint: PublicKey,
  opts: { presale: bigint; anchor: boolean; payer?: PublicKey }
): Launch {
  const payer = opts.payer ?? ctx.payer.publicKey;
  const nft = Keypair.generate();
  const liquidity = big(
    ctx.cpAmm.preparePoolCreationSingleSide({
      tokenAAmount: bn(t.supply),
      minSqrtPrice: bn(t.sqrtMinPrice),
      maxSqrtPrice: bn(t.sqrtMaxPrice),
      initSqrtPrice: bn(t.sqrtMinPrice),
      collectFeeMode: CollectFeeMode.OnlyB,
    })
  );
  const anchor = opts.anchor ? liquidity / ANCHOR_DIVISOR : 0n;
  // Tier 0 fee (1.5%) rounded up, then 1% slippage on the curve's output.
  const fee =
    (opts.presale * BigInt(DOC_FEE.cliffFeeNumerator) + 999_999_999n) /
    1_000_000_000n;
  const minOut =
    opts.presale > 0n
      ? (curveTokensOut(t, opts.presale - fee) * 99n) / 100n
      : 0n;
  const { ix, accounts } = launchTestInstruction({
    payer,
    owner: w.owner.publicKey,
    positionNft: nft.publicKey,
    mint,
    params: {
      baseFee: docBaseFee(U32_MAX).data,
      sqrtMinPrice: t.sqrtMinPrice,
      sqrtMaxPrice: t.sqrtMaxPrice,
      liquidity,
      presaleAmount: opts.presale,
      presaleMinOut: minOut,
      anchorLiquidity: anchor,
    },
  });
  // Exactly the presale: unlike a customizable pool (01: a 1-lamport WSOL
  // minimum), creation through the config takes no WSOL (see the report).
  const wrap =
    opts.presale > 0n
      ? [
          SystemProgram.transfer({
            fromPubkey: w.owner.publicKey,
            toPubkey: accounts.ownerWsol,
            lamports: opts.presale,
          }),
          createSyncNativeInstruction(accounts.ownerWsol),
        ]
      : [];
  const ixs = [
    createAssociatedTokenAccountIdempotentInstruction(
      payer,
      accounts.ownerWsol,
      w.owner.publicKey,
      NATIVE_MINT
    ),
    ...wrap,
    ix,
    createCloseAccountInstruction(
      accounts.ownerWsol,
      w.owner.publicKey,
      w.owner.publicKey
    ),
  ];
  return { mint, nft, ixs, launchIx: ix, accounts, liquidity, anchor };
}

/** CU a top-level program consumed, from its "consumed X of Y" log line. */
function consumedBy(sent: Sent, programId: PublicKey): number {
  const prefix = `Program ${programId.toBase58()} consumed `;
  const line = sent.logs.find((l) => l.startsWith(prefix));
  return line ? Number(line.slice(prefix.length).split(" ")[0]) : NaN;
}

/** Upgradeable program: executable flag, then the program-data header (slot, upgrade authority). */
async function programInfo(
  ctx: Ctx,
  programId: PublicKey
): Promise<{
  executable: boolean;
  programData: PublicKey | null;
  slot: number;
  authority: PublicKey | null;
}> {
  const account = await ctx.connection.getAccountInfo(programId, "confirmed");
  if (!account || account.data.length < 36) {
    return { executable: false, programData: null, slot: 0, authority: null };
  }
  // UpgradeableLoaderState::Program { programdata_address }: u32 tag 2, then 32 bytes.
  const programData = new PublicKey(account.data.subarray(4, 36));
  // ::ProgramData { slot, upgrade_authority_address: Option<Pubkey> }: u32 tag 3, u64, option.
  const header = await ctx.connection.getAccountInfo(programData, {
    commitment: "confirmed",
    dataSlice: { offset: 0, length: 45 },
  });
  if (!header) {
    return {
      executable: account.executable,
      programData,
      slot: 0,
      authority: null,
    };
  }
  const slot = Number(header.data.readBigUInt64LE(4));
  const authority =
    header.data[12] === 1 ? new PublicKey(header.data.subarray(13, 45)) : null;
  return { executable: account.executable, programData, slot, authority };
}
