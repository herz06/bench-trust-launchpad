/**
 * 10-costs-and-pull-tx
 *
 * docs/damm-v2.md §4 item 8: measure the real cost per launch and per restart,
 * and confirm `withdraw_all` with the fee claim fits in one transaction.
 * Also creator-withdrawal-model.md, Token creation 4: "roughly 0.01–0.02 SOL
 * per token, mostly rent; measure it on devnet".
 *
 * Real template, anchor 1e-4.
 * A. Token creation in one transaction: mint, immutable Metaplex metadata, the
 *    full supply into the vault, mint authority revoked. Plus estimates for
 *    Bench's own accounts.
 * B. Launch: the rent of what the launch creates.
 * C. The pull as ONE transaction, built from raw DAMM v2 instructions as the
 *    program will call them: claim fees, remove all, price drop (PartialFill, at
 *    most half the vault), token-only restart, unwrap, the 50/50 fee split, and
 *    a tip transfer standing in for Jito's.
 *
 * Run: npx ts-node scripts/10-costs-and-pull-tx.ts
 */
import BN from "bn.js";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AuthorityType,
  MINT_SIZE,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createCloseAccountInstruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
  getMint,
} from "@solana/spl-token";
import {
  CollectFeeMode,
  CpAmm,
  SwapMode,
  derivePoolAuthority,
  getLiquidityDeltaFromAmountA,
  getUnClaimLpFee,
} from "@meteora-ag/cp-amm-sdk";
import { Connection } from "@solana/web3.js";
import {
  DAMM_V2_PROGRAM_ID,
  MAINNET_RPC_URL,
  connectDevnet,
  loadWallets,
  solscanTx,
} from "../lib/env";
import { tokenBalance } from "../lib/flows";
import {
  TOKEN_METADATA_PROGRAM_ID,
  createMetadataV3Instruction,
  metadataAddress,
  readIsMutable,
} from "../lib/metadata";
import { grindMint } from "../lib/mint";
import {
  LiquidityChangeEvent,
  SwapEvent,
  createTestPool,
  lockPermanently,
  swap,
} from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  ANCHOR_DIVISOR,
  U32_MAX,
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
  TX_SIZE_LIMIT,
  compileMessage,
  createLookupTable,
  findEvent,
  messageStats,
  sendIxs,
  singleInstructionEstimate,
  topUp,
} from "../lib/tx";

const PRESALE = 10_000_000n;
const TRADE = 10_000_000n;
const TIP_LAMPORTS = 10_000;
const V1_SIZE_LIMIT = 4096;
const ACCOUNT_LIMIT = 64;
/** Bench's own accounts at token creation; their sizes are assumptions until the program exists. */
const ASSUMED_BYTES = {
  tokenState: 200,
  numberPda: 16,
  saleVault: 0,
  presaleTokenVault: 165,
};

run(async () => {
  const report = new Report("10-costs-and-pull-tx");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  await topUp(ctx, w.owner.publicKey, 0.2 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(ctx, w.holder.publicKey, 0.05 * LAMPORTS_PER_SOL, "fund holder");
  // The fee split and the tip pay into existing accounts (Bench's treasury, a Jito tip account).
  await topUp(ctx, w.bench.publicKey, 0.01 * LAMPORTS_PER_SOL, "fund bench");
  await topUp(
    ctx,
    w.outsider.publicKey,
    0.01 * LAMPORTS_PER_SOL,
    "fund the tip stand-in"
  );
  const rent = (bytes: number) =>
    connection.getMinimumBalanceForRentExemption(bytes);

  // ------------------------------------------------ A. token creation
  const mintKey = grindMint().keypair;
  const mint = mintKey.publicKey;
  const vaultAta = getAssociatedTokenAddressSync(mint, w.owner.publicKey);
  const uri = `https://arweave.net/${"x".repeat(43)}`; // an Arweave link has a 43-character id
  const creationIxs = [
    SystemProgram.createAccount({
      fromPubkey: w.payer.publicKey,
      newAccountPubkey: mint,
      lamports: await rent(MINT_SIZE),
      space: MINT_SIZE,
      programId: TOKEN_PROGRAM_ID,
    }),
    createInitializeMint2Instruction(mint, 6, w.payer.publicKey, null),
    createMetadataV3Instruction({
      mint,
      mintAuthority: w.payer.publicKey,
      payer: w.payer.publicKey,
      updateAuthority: w.payer.publicKey,
      name: "TT 1",
      symbol: "TT1",
      uri,
      isMutable: false,
    }),
    createAssociatedTokenAccountIdempotentInstruction(
      w.payer.publicKey,
      vaultAta,
      w.owner.publicKey,
      mint
    ),
    createMintToInstruction(mint, vaultAta, w.payer.publicKey, t.supply),
    createSetAuthorityInstruction(
      mint,
      w.payer.publicKey,
      AuthorityType.MintTokens,
      null
    ),
  ];
  const payerBefore = await connection.getBalance(w.payer.publicKey);
  const created = await sendIxs(
    ctx,
    creationIxs,
    [w.payer, mintKey],
    "token creation"
  );
  const payerAfter = await connection.getBalance(w.payer.publicKey);
  const spent = payerBefore - payerAfter;
  const [mintInfo, metaInfo, vaultInfo] =
    await connection.getMultipleAccountsInfo(
      [mint, metadataAddress(mint), vaultAta],
      "confirmed"
    );
  // Rent is the rent-exempt minimum for each account's size; anything above it in the
  // metadata account is Metaplex's protocol fee, which it collects there.
  const rents = {
    mint: await rent(mintInfo!.data.length),
    metadata: await rent(metaInfo!.data.length),
    vault: await rent(vaultInfo!.data.length),
  };
  const rentSum = rents.mint + rents.metadata + rents.vault;
  const metaplexFee = metaInfo!.lamports - rents.metadata;
  const other = spent - rentSum - metaplexFee - created.feeLamports;
  const mintState = await getMint(connection, mint, "confirmed");
  report.check(
    "token creation",
    "one transaction: mint, immutable metadata, full supply in the vault, mint authority revoked",
    !readIsMutable(metaInfo!.data) &&
      metaInfo!.owner.equals(TOKEN_METADATA_PROGRAM_ID) &&
      mintState.mintAuthority === null &&
      mintState.supply === t.supply,
    `metadata ${metadataAddress(mint).toBase58()} (is_mutable false), ${fmtTokens(mintState.supply)} in the vault, no mint authority: ${solscanTx(created.signature)}`
  );
  report.measure(
    "token creation",
    "cost (measured)",
    `${fmtSol(spent)}: Metaplex's protocol fee ${fmtSol(metaplexFee)} (held in the metadata account above its rent), rent ${fmtSol(rentSum)} (mint ${mintInfo!.data.length} B ${fmtSol(rents.mint)}, metadata ${metaInfo!.data.length} B ${fmtSol(rents.metadata)}, vault ${vaultInfo!.data.length} B ${fmtSol(rents.vault)}), transaction fee ${fmtSol(created.feeLamports)}${other !== 0 ? `, other ${fmtSol(other)}` : ""}. ${created.computeUnits} CU, ${created.sizeBytes} bytes`
  );
  const benchRent =
    (await rent(ASSUMED_BYTES.tokenState)) +
    (await rent(ASSUMED_BYTES.numberPda)) +
    (await rent(ASSUMED_BYTES.saleVault));
  // Rent depends on the cluster's rent rate: compare with mainnet (read-only).
  const sizes = [0, 82, 165, 607, 1112];
  const mainnet = new Connection(MAINNET_RPC_URL, "confirmed");
  const devnetRents = await Promise.all(sizes.map((b) => rent(b)));
  const mainnetRents = await Promise.all(
    sizes.map((b) =>
      mainnet.getMinimumBalanceForRentExemption(b).catch(() => -1)
    )
  );
  report.check(
    "token creation",
    "rent is the same on mainnet",
    devnetRents.every((r, i) => r === mainnetRents[i]),
    sizes
      .map(
        (b, i) => `${b} B: devnet ${devnetRents[i]}, mainnet ${mainnetRents[i]}`
      )
      .join("; ") + " lamports"
  );
  report.measure(
    "token creation",
    "total per token, with Bench's own accounts (estimate)",
    `${fmtSol(spent + benchRent)}: the measured ${fmtSol(spent)} plus ${fmtSol(benchRent)} for a token state (${ASSUMED_BYTES.tokenState} B, assumed), the one-per-number PDA (${ASSUMED_BYTES.numberPda} B, assumed) and the trusted-sale SOL vault (empty system account). The docs estimate 0.01–0.02 SOL`
  );

  // ------------------------------------------------ B. launch
  const pool = await createTestPool(ctx, {
    template: t,
    mint,
    poolPayer: w.owner,
    creator: w.owner.publicKey,
    tokenAAmount: t.supply,
    poolFees: poolFeesFor(docBaseFee(U32_MAX)),
    label: "launch: create pool",
  });
  const s0 = await ctx.cpAmm.fetchPoolState(pool.pool);
  const launchAccounts = [
    pool.pool,
    pool.position,
    pool.positionNftMint,
    pool.positionNftAccount,
    s0.tokenAVault,
    s0.tokenBVault,
  ];
  const launchRent = (
    await connection.getMultipleAccountsInfo(launchAccounts, "confirmed")
  ).reduce((n, a) => n + (a?.lamports ?? 0), 0);
  const presaleVaultRent = await rent(ASSUMED_BYTES.presaleTokenVault);
  report.measure(
    "damm 8",
    "cost per launch",
    `${fmtSol(launchRent + presaleVaultRent + 29_000)}: rent ${fmtSol(launchRent)} for the pool, position, NFT mint and account, and both vaults; ${fmtSol(presaleVaultRent)} for Bench's presale token vault; about ${fmtSol(29_000)} in fees (script 06: one transaction, 3 signatures, 1.4M CU limit at 10,000 µlamports)`
  );

  // The rest of the launch, then some trading so there are fees to claim.
  const presale = await swap(ctx, {
    pool: pool.pool,
    trader: w.owner,
    inputMint: NATIVE_MINT,
    amountIn: bn(PRESALE),
    label: "launch: presale buy",
  });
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
        BigInt(presale.event.swapResult.outputAmount.toString())
      ),
    ],
    [ctx.payer, w.owner],
    "launch: presale tokens to the depositors"
  );
  const lock = big(pool.liquidityDelta) / ANCHOR_DIVISOR;
  await lockPermanently(ctx, {
    pool,
    owner: w.owner,
    liquidity: bn(lock),
    label: "launch: lock anchor",
  });
  await swap(ctx, {
    pool: pool.pool,
    trader: w.holder,
    inputMint: NATIVE_MINT,
    amountIn: bn(TRADE),
    label: "trade: holder buys",
  });
  await swap(ctx, {
    pool: pool.pool,
    trader: w.holder,
    inputMint: mint,
    amountIn: bn((await tokenBalance(ctx, holderAta)) / 4n),
    label: "trade: holder sells",
  });

  // ------------------------------------------------ C. the pull as one transaction
  const s = await ctx.cpAmm.fetchPoolState(pool.pool);
  const position = await ctx.cpAmm.fetchPositionState(pool.position);
  const unclaimed = big(getUnClaimLpFee(s, position).feeTokenB);
  const ownerShare = unclaimed / 2n;
  const benchShare = unclaimed - ownerShare; // the odd lamport goes to Bench
  const wq = ctx.cpAmm.getWithdrawQuote({
    liquidityDelta: position.unlockedLiquidity,
    minSqrtPrice: s.sqrtMinPrice,
    maxSqrtPrice: s.sqrtMaxPrice,
    sqrtPrice: s.sqrtPrice,
    collectFeeMode: s.collectFeeMode,
    tokenAAmount: s.tokenAAmount,
    tokenBAmount: s.tokenBAmount,
    liquidity: s.liquidity,
  });
  const needed = tokensToReachMin(lock, t.sqrtMinPrice, big(s.sqrtPrice));
  const vaultAfterRemove =
    (await tokenBalance(ctx, vaultAta)) + big(wq.outAmountA);
  const offer = vaultAfterRemove / 2n;
  const restartTokens = vaultAfterRemove - needed - 12n; // the drop uses needed + 1; keep a little margin
  const restartLiquidity = getLiquidityDeltaFromAmountA(
    bn(restartTokens),
    bn(t.sqrtMinPrice),
    bn(t.sqrtMaxPrice),
    CollectFeeMode.OnlyB
  );

  const ownerWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    w.owner.publicKey
  );
  const common = {
    pool: pool.pool,
    tokenAVault: s.tokenAVault,
    tokenBVault: s.tokenBVault,
    tokenAMint: mint,
    tokenBMint: NATIVE_MINT,
    tokenAProgram: TOKEN_PROGRAM_ID,
    tokenBProgram: TOKEN_PROGRAM_ID,
  };
  const positionAccounts = {
    ...common,
    position: pool.position,
    positionNftAccount: pool.positionNftAccount,
    tokenAAccount: vaultAta,
    tokenBAccount: ownerWsol,
    signer: w.owner.publicKey,
  };
  const m = ctx.cpAmm._program.methods;
  const pullIxs = [
    createAssociatedTokenAccountIdempotentInstruction(
      w.owner.publicKey,
      ownerWsol,
      w.owner.publicKey,
      NATIVE_MINT
    ),
    await m
      .claimPositionFee()
      .accountsPartial({
        poolAuthority: derivePoolAuthority(),
        ...positionAccounts,
      })
      .instruction(),
    await m
      .removeAllLiquidity(
        wq.outAmountA.muln(99).divn(100),
        wq.outAmountB.muln(99).divn(100)
      )
      .accountsPartial({
        poolAuthority: derivePoolAuthority(),
        ...positionAccounts,
      })
      .instruction(),
    await m
      .swap2({
        amount0: bn(offer),
        amount1: new BN(0),
        swapMode: SwapMode.PartialFill,
      })
      .accountsPartial({
        poolAuthority: derivePoolAuthority(),
        ...common,
        inputTokenAccount: vaultAta,
        outputTokenAccount: ownerWsol,
        payer: w.owner.publicKey,
        referralTokenAccount: null,
      })
      .instruction(),
    await m
      .addLiquidity({
        liquidityDelta: restartLiquidity,
        tokenAAmountThreshold: bn(restartTokens),
        tokenBAmountThreshold: new BN(0),
      })
      .accountsPartial(positionAccounts)
      .instruction(),
    createCloseAccountInstruction(
      ownerWsol,
      w.owner.publicKey,
      w.owner.publicKey
    ),
    SystemProgram.transfer({
      fromPubkey: w.owner.publicKey,
      toPubkey: w.bench.publicKey,
      lamports: benchShare,
    }),
    SystemProgram.transfer({
      fromPubkey: w.payer.publicKey,
      toPubkey: w.outsider.publicKey,
      lamports: TIP_LAMPORTS,
    }),
  ];

  const eventAuthority = PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    DAMM_V2_PROGRAM_ID
  )[0];
  const benchGlobal = Keypair.generate().publicKey;
  const table = await createLookupTable(
    ctx,
    [
      DAMM_V2_PROGRAM_ID,
      derivePoolAuthority(),
      eventAuthority,
      TOKEN_PROGRAM_ID,
      TOKEN_2022_PROGRAM_ID,
      ASSOCIATED_TOKEN_PROGRAM_ID,
      SystemProgram.programId,
      NATIVE_MINT,
      benchGlobal,
    ],
    "shared table"
  );
  const inline = messageStats(compileMessage(w.payer.publicKey, pullIxs));
  const withTable = messageStats(
    compileMessage(w.payer.publicKey, pullIxs, { lookupTables: [table] })
  );
  report.check(
    "damm 8",
    "withdraw_all fits one transaction (v0 with the shared table)",
    withTable.sizeBytes <= TX_SIZE_LIMIT &&
      withTable.totalAccounts <= ACCOUNT_LIMIT,
    `${withTable.instructions} instructions (compute budget, WSOL account, claim, remove all, drop, restart, unwrap, fee split, tip), ${withTable.totalAccounts} accounts, ${withTable.signatures} signatures: ${withTable.sizeBytes} of ${TX_SIZE_LIMIT} bytes`
  );
  report.check(
    "damm 8",
    "withdraw_all fits one v1 transaction (no table needed)",
    inline.sizeBytes <= V1_SIZE_LIMIT && inline.totalAccounts <= ACCOUNT_LIMIT,
    `all accounts inline: ${inline.sizeBytes} of ${V1_SIZE_LIMIT} bytes`
  );
  const tokenState = Keypair.generate().publicKey;
  const estimate = singleInstructionEstimate(w.payer.publicKey, pullIxs, {
    extraWritable: [tokenState],
    extraReadonly: [benchGlobal],
    // In Bench the owner stand-in is the vault PDA (signs through invoke_signed); the creator signs with the passkey.
    extraSigners: [Keypair.generate().publicKey],
    notSigners: [w.owner.publicKey],
    lookupTables: [table],
  });
  report.measure(
    "damm 8",
    "Bench's withdraw_all as one instruction (estimate)",
    `${estimate.withTable.totalAccounts} accounts, ${estimate.withTable.signatures} signatures (bench_payer and the creator's passkey wallet; the vault PDA signs through invoke_signed): ${estimate.withTable.sizeBytes} bytes with the shared table, ${estimate.inline.sizeBytes} inline`
  );

  const ownerBefore = await connection.getBalance(w.owner.publicKey);
  const benchBefore = await connection.getBalance(w.bench.publicKey);
  const sent = await sendIxs(
    ctx,
    pullIxs,
    [ctx.payer, w.owner],
    "withdraw_all in one transaction",
    { lookupTables: [table] }
  );
  const ownerAfter = await connection.getBalance(w.owner.publicKey);
  const benchAfter = await connection.getBalance(w.bench.publicKey);
  const claimEv = findEvent(sent, "EvtClaimPositionFee");
  const changes = sent.events
    .filter((e) => e.name.toLowerCase() === "evtliquiditychange")
    .map((e) => e.data as LiquidityChangeEvent);
  const dropEv = (findEvent(sent, "EvtSwap2") as SwapEvent).swapResult;
  const [removed, added] = changes;
  const after = await ctx.cpAmm.fetchPoolState(pool.pool);
  const pos = await ctx.cpAmm.fetchPositionState(pool.position);
  report.check(
    "damm 8",
    "withdraw_all landed: fees, payout, price drop and restart in one transaction",
    big(claimEv.feeBClaimed) === unclaimed &&
      claimEv.feeAClaimed.isZero() &&
      removed.tokenBAmount.eq(wq.outAmountB) &&
      big(after.sqrtPrice) === t.sqrtMinPrice &&
      added.tokenBAmount.isZero() &&
      pos.unlockedLiquidity.eq(restartLiquidity) &&
      big(pos.permanentLockedLiquidity) === lock,
    `${solscanTx(sent.signature)}: claimed ${fmtSol(claimEv.feeBClaimed)}, removed ${fmtSol(removed.tokenBAmount)} + ${fmtTokens(removed.tokenAAmount)}, the drop sold ${fmtTokens(dropEv.includedFeeInputAmount)} for ${fmtSol(dropEv.outputAmount)} and reached P_min, and the restart put ${fmtTokens(added.tokenAAmount)} back token-only`
  );
  const ownerExpected =
    big(removed.tokenBAmount) + big(dropEv.outputAmount) + ownerShare;
  report.check(
    "damm 8",
    "the owner gets native SOL only, Bench half the fees",
    BigInt(ownerAfter - ownerBefore) === ownerExpected &&
      BigInt(benchAfter - benchBefore) === benchShare,
    `owner +${fmtSol(ownerAfter - ownerBefore)} (position SOL + drop SOL + half the fees), Bench +${fmtSol(benchAfter - benchBefore)}; the owner's tokens stay in the vault and the new position`
  );
  report.measure(
    "damm 8",
    "cost per restart (the pull)",
    `${fmtSol(sent.feeLamports + TIP_LAMPORTS)}: transaction fee ${fmtSol(sent.feeLamports)} plus a ${fmtSol(TIP_LAMPORTS)} tip stand-in (Jito's real tip is set at send time). No new accounts. ${sent.computeUnits} CU, ${sent.sizeBytes} bytes. bench_payer pays it`
  );
  report.info(
    "damm 8",
    "fees scale with the compute limit",
    "These transactions set a 1.4M CU limit at 10,000 µlamports. Setting the limit near the measured use (plus a margin) cuts the priority fee to a fraction."
  );

  report.finish({
    mint,
    metadata: metadataAddress(mint),
    pool: pool.pool,
    tokenCreation: {
      spent,
      rents,
      metaplexFee,
      fee: created.feeLamports,
      other,
    },
    launchRent,
    pull: {
      signature: sent.signature,
      inline,
      withTable,
      estimate,
      computeUnits: sent.computeUnits,
      fee: sent.feeLamports,
    },
  });
});
