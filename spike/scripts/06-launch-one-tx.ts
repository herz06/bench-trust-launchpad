/**
 * 06-launch-one-tx
 *
 * docs/damm-v2.md §4 item 3: pool creation (with the program-owned token-only
 * position) and the presale swap fit in one instruction of our program; if the
 * whole launch doesn't fit in one transaction, split the other steps. Also
 * confirm that lamports sent to the pool's future addresses can't block pool
 * creation (creator-withdrawal-model.md, No front-running 6).
 *
 * A. The whole launch as one transaction: create pool + wrap the presale SOL +
 *    presale swap + anchor lock, sent as v0 with one lookup table of shared
 *    accounts (as the docs plan). Also measured: the same launch with every
 *    account inline (about the size of a v1 transaction, which has no tables),
 *    and an estimate of Bench's single-instruction launch.
 * B. Griefing: an outsider pre-funds the pool's future addresses, then the pool
 *    is created.
 *
 * Run: npx ts-node scripts/06-launch-one-tx.ts
 */
import BN from "bn.js";
import {
  AccountMeta,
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
  createCloseAccountInstruction,
  createSyncNativeInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ActivationType,
  CollectFeeMode,
  CpAmm,
  SwapMode,
  deriveCustomizablePoolAddress,
  derivePoolAuthority,
  derivePositionAddress,
  derivePositionNftAccount,
  deriveTokenVaultAddress,
} from "@meteora-ag/cp-amm-sdk";
import {
  DAMM_V2_PROGRAM_ID,
  connectDevnet,
  loadWallets,
  solscanTx,
} from "../lib/env";
import { Wallets } from "../lib/flows";
import { createTestToken, grindMint } from "../lib/mint";
import { SwapEvent, createTestPool } from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  ANCHOR_DIVISOR,
  Decimal,
  U32_MAX,
  big,
  bn,
  curveSqrtPrice,
  curveTokensOut,
  docBaseFee,
  fmtSol,
  fmtTokens,
  poolFeesFor,
  relErr,
  templateFor,
} from "../lib/template";
import {
  Ctx,
  DEFAULT_CU_LIMIT,
  TX_SIZE_LIMIT,
  compileMessage,
  createLookupTable,
  errorSummary,
  findEvent,
  messageStats,
  sendIxs,
  topUp,
} from "../lib/tx";

const PRESALE = 10_000_000n; // 0.01 SOL
const V1_SIZE_LIMIT = 4096;
const ACCOUNT_LIMIT = 64;
/** Lamports an outsider sends to each future address (above the rent minimum for an empty account). */
const PREFUND = 1_000_000;
const TARGETS = [
  "pool",
  "token A vault",
  "token B vault",
  "position",
  "position NFT account",
  "position NFT mint",
] as const;
type Target = (typeof TARGETS)[number];

run(async () => {
  const report = new Report("06-launch-one-tx");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  await topUp(ctx, w.owner.publicKey, 0.3 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(
    ctx,
    w.outsider.publicKey,
    0.05 * LAMPORTS_PER_SOL,
    "fund outsider"
  );

  // ------------------------------------------- the shared lookup table
  // What Bench's one global table would hold: programs and fixed accounts, plus
  // placeholders for Bench's own fixed accounts (global settings, the dedicated
  // DAMM v2 config, the pool creator authority PDA).
  const eventAuthority = PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    DAMM_V2_PROGRAM_ID
  )[0];
  const placeholders = {
    benchGlobal: Keypair.generate().publicKey,
    dammConfig: Keypair.generate().publicKey,
    poolCreatorAuthority: Keypair.generate().publicKey,
  };
  const shared = [
    DAMM_V2_PROGRAM_ID,
    derivePoolAuthority(),
    eventAuthority,
    TOKEN_PROGRAM_ID,
    TOKEN_2022_PROGRAM_ID,
    ASSOCIATED_TOKEN_PROGRAM_ID,
    SystemProgram.programId,
    NATIVE_MINT,
    ...Object.values(placeholders),
  ];
  const table = await createLookupTable(ctx, shared, "shared table");
  report.info(
    "damm 3",
    "shared lookup table",
    `${table.key.toBase58()}: ${shared.length} addresses (DAMM v2, its pool and event authorities, token programs, system, WSOL, 3 Bench placeholders)`
  );

  // ------------------------------------------- A. the launch as one transaction
  const ground = grindMint();
  const token = await createTestToken(ctx, {
    mint: ground.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "launch: create mint",
  });
  const mint = token.mint;
  const nft = Keypair.generate();
  const sqrtMinPrice = bn(t.sqrtMinPrice);
  const sqrtMaxPrice = bn(t.sqrtMaxPrice);
  const liquidity = ctx.cpAmm.preparePoolCreationSingleSide({
    tokenAAmount: bn(t.supply),
    minSqrtPrice: sqrtMinPrice,
    maxSqrtPrice: sqrtMaxPrice,
    initSqrtPrice: sqrtMinPrice,
    collectFeeMode: CollectFeeMode.OnlyB,
  });
  const {
    tx: createTx,
    pool,
    position,
  } = await ctx.cpAmm.createCustomPool({
    payer: w.owner.publicKey,
    creator: w.owner.publicKey,
    positionNft: nft.publicKey,
    tokenAMint: mint,
    tokenBMint: NATIVE_MINT,
    tokenAAmount: bn(t.supply),
    tokenBAmount: new BN(0),
    sqrtMinPrice,
    sqrtMaxPrice,
    liquidityDelta: liquidity,
    initSqrtPrice: sqrtMinPrice,
    poolFees: poolFeesFor(docBaseFee(U32_MAX)),
    hasAlphaVault: false,
    activationType: ActivationType.Timestamp,
    collectFeeMode: CollectFeeMode.OnlyB,
    activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID,
    tokenBProgram: TOKEN_PROGRAM_ID,
  });
  const positionNftAccount = derivePositionNftAccount(nft.publicKey);
  const vaultA = deriveTokenVaultAddress(mint, pool);
  const vaultB = deriveTokenVaultAddress(NATIVE_MINT, pool);
  const ownerWsol = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    w.owner.publicKey
  );
  const ownerTokens = getAssociatedTokenAddressSync(mint, w.owner.publicKey);
  const fee = (PRESALE * 15_000_000n + 999_999_999n) / 1_000_000_000n;
  const minOut = (curveTokensOut(t, PRESALE - fee) * 99n) / 100n;
  const swapIx = await ctx.cpAmm._program.methods
    .swap2({
      amount0: bn(PRESALE),
      amount1: bn(minOut),
      swapMode: SwapMode.ExactIn,
    })
    .accountsPartial({
      poolAuthority: derivePoolAuthority(),
      pool,
      inputTokenAccount: ownerWsol,
      outputTokenAccount: ownerTokens,
      tokenAVault: vaultA,
      tokenBVault: vaultB,
      tokenAMint: mint,
      tokenBMint: NATIVE_MINT,
      payer: w.owner.publicKey,
      tokenAProgram: TOKEN_PROGRAM_ID,
      tokenBProgram: TOKEN_PROGRAM_ID,
      referralTokenAccount: null,
    })
    .instruction();
  const lock = big(liquidity) / ANCHOR_DIVISOR;
  const lockIx = await ctx.cpAmm._program.methods
    .permanentLockPosition(bn(lock))
    .accountsPartial({
      pool,
      position,
      positionNftAccount,
      signer: w.owner.publicKey,
    })
    .instruction();
  const launchIxs = [
    ...createTx.instructions, // ATAs + 1-lamport WSOL wrap + initialize_customizable_pool
    SystemProgram.transfer({
      fromPubkey: w.owner.publicKey,
      toPubkey: ownerWsol,
      lamports: PRESALE,
    }),
    createSyncNativeInstruction(ownerWsol),
    swapIx,
    lockIx,
    createCloseAccountInstruction(
      ownerWsol,
      w.owner.publicKey,
      w.owner.publicKey
    ),
  ];

  const inline = messageStats(compileMessage(w.payer.publicKey, launchIxs));
  const withTable = messageStats(
    compileMessage(w.payer.publicKey, launchIxs, { lookupTables: [table] })
  );
  report.measure(
    "damm 3",
    "the launch as one transaction (top-level DAMM v2 instructions)",
    `${withTable.instructions} instructions, ${withTable.totalAccounts} accounts, ${withTable.signatures} signatures. v0 with the shared table: ${withTable.sizeBytes} bytes (${withTable.staticKeys} inline + ${withTable.loadedFromTables} from the table). All inline: ${inline.sizeBytes} bytes`
  );
  report.check(
    "damm 3",
    "fits one v0 transaction with the shared table",
    withTable.sizeBytes <= TX_SIZE_LIMIT &&
      withTable.totalAccounts <= ACCOUNT_LIMIT,
    `${withTable.sizeBytes} of ${TX_SIZE_LIMIT} bytes, ${withTable.totalAccounts} of ${ACCOUNT_LIMIT} accounts`
  );
  report.check(
    "damm 3",
    "fits one v1 transaction (no table needed)",
    inline.sizeBytes <= V1_SIZE_LIMIT && inline.totalAccounts <= ACCOUNT_LIMIT,
    `all accounts inline: ${inline.sizeBytes} of ${V1_SIZE_LIMIT} bytes (v1 moves the compute budget into a few header bytes), ${inline.totalAccounts} of ${ACCOUNT_LIMIT} accounts`
  );

  const sent = await sendIxs(
    ctx,
    launchIxs,
    [ctx.payer, w.owner, nft],
    "launch in one transaction",
    { lookupTables: [table] }
  );
  const swapEvent = findEvent(sent, "EvtSwap2") as SwapEvent;
  findEvent(sent, "EvtInitializePool");
  findEvent(sent, "EvtPermanentLockPosition");
  const state = await ctx.cpAmm.fetchPoolState(pool);
  const pos = await ctx.cpAmm.fetchPositionState(position);
  const net = big(swapEvent.swapResult.excludedFeeInputAmount);
  report.check(
    "damm 3",
    "pool, presale swap and anchor lock landed in one transaction",
    big(pos.permanentLockedLiquidity) === lock &&
      big(pos.unlockedLiquidity) === big(liquidity) - lock &&
      relErr(big(state.sqrtPrice), curveSqrtPrice(t, net)) < 1e-9 &&
      relErr(big(swapEvent.swapResult.outputAmount), curveTokensOut(t, net)) <
        1e-9,
    `${solscanTx(sent.signature)}: presale ${fmtSol(PRESALE)} bought ${fmtTokens(swapEvent.swapResult.outputAmount)}; anchor ${lock} of ${liquidity} locked; the price opened on the curve`
  );
  report.measure(
    "damm 3",
    "launch compute and cost",
    `${sent.computeUnits} CU of ${DEFAULT_CU_LIMIT.toLocaleString("en-US")} (${new Decimal(sent.computeUnits).div(DEFAULT_CU_LIMIT).mul(100).toFixed(1)}%), ${sent.sizeBytes} bytes sent, fee ${fmtSol(sent.feeLamports)}`
  );

  // Bench's version: one instruction of our program that makes these CPIs.
  const benchProgram = Keypair.generate().publicKey;
  const benchAccounts = {
    tokenState: Keypair.generate().publicKey,
    saleVault: Keypair.generate().publicKey,
    presaleTokenVault: Keypair.generate().publicKey,
    presaleWsol: Keypair.generate().publicKey,
  };
  const metas = new Map<string, AccountMeta>();
  const addMeta = (m: AccountMeta) => {
    const k = m.pubkey.toBase58();
    const prev = metas.get(k);
    metas.set(k, {
      pubkey: m.pubkey,
      isSigner: (prev?.isSigner ?? false) || m.isSigner,
      isWritable: (prev?.isWritable ?? false) || m.isWritable,
    });
  };
  for (const ix of launchIxs) {
    addMeta({ pubkey: ix.programId, isSigner: false, isWritable: false });
    ix.keys.forEach(addMeta);
  }
  Object.values(benchAccounts).forEach((pubkey) =>
    addMeta({ pubkey, isSigner: false, isWritable: true })
  );
  Object.values(placeholders).forEach((pubkey) =>
    addMeta({ pubkey, isSigner: false, isWritable: false })
  );
  // The owner becomes a PDA of our program: it signs through invoke_signed, not in the transaction.
  const ownerMeta = metas.get(w.owner.publicKey.toBase58())!;
  ownerMeta.isSigner = false;
  const estimate = (nftSigns: boolean) => {
    const keys = [...metas.values()].map((m) =>
      m.pubkey.equals(nft.publicKey) ? { ...m, isSigner: nftSigns } : m
    );
    const ix = new TransactionInstruction({
      programId: benchProgram,
      keys,
      data: Buffer.alloc(16),
    });
    return {
      withTable: messageStats(
        compileMessage(w.payer.publicKey, [ix], { lookupTables: [table] })
      ),
      inline: messageStats(compileMessage(w.payer.publicKey, [ix])),
    };
  };
  const fresh = estimate(true);
  const pdaMint = estimate(false);
  report.measure(
    "damm 3",
    "Bench's single-instruction launch (estimate)",
    `${fresh.withTable.totalAccounts} accounts. With a fresh position NFT mint keypair (2 signatures): ${fresh.withTable.sizeBytes} bytes with the shared table, ${fresh.inline.sizeBytes} inline. With a PDA as NFT mint (1 signature): ${pdaMint.withTable.sizeBytes} / ${pdaMint.inline.sizeBytes} bytes`
  );
  report.check(
    "damm 3",
    "one Bench instruction fits, in v0 with the table and in v1 without it",
    fresh.withTable.sizeBytes <= TX_SIZE_LIMIT &&
      fresh.inline.sizeBytes <= V1_SIZE_LIMIT &&
      fresh.withTable.totalAccounts <= ACCOUNT_LIMIT,
    `${fresh.withTable.sizeBytes} of ${TX_SIZE_LIMIT} bytes (v0) and ${fresh.inline.sizeBytes} of ${V1_SIZE_LIMIT} (v1); ${fresh.withTable.totalAccounts} of ${ACCOUNT_LIMIT} accounts`
  );
  report.info(
    "damm 3",
    "left for the program (build step 5)",
    "The real CPI version (one instruction, PDA signers through invoke_signed) gets its final size and CU there; each CPI adds a few thousand CU, far below the limit."
  );

  // ------------------------------------------- B. griefing by pre-funding
  const all = await griefCase(report, ctx, w, [...TARGETS], "all six at once");
  if (!all) {
    for (const target of TARGETS)
      await griefCase(report, ctx, w, [target], target);
  }

  report.finish({
    table: table.key,
    launch: {
      pool,
      position,
      mint,
      signature: sent.signature,
      inline,
      withTable,
    },
    estimate: { fresh, pdaMint },
  });
});

/** Pre-funds the given future addresses of a new pool from the outsider, then creates the pool. */
async function griefCase(
  report: Report,
  ctx: Ctx,
  w: Wallets,
  targets: Target[],
  name: string
): Promise<boolean> {
  const t = templateFor("real");
  const ground = grindMint();
  const token = await createTestToken(ctx, {
    mint: ground.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: `grief ${name}: create mint`,
  });
  const nft = Keypair.generate();
  const pool = deriveCustomizablePoolAddress(token.mint, NATIVE_MINT);
  const future: Record<Target, PublicKey> = {
    pool,
    "token A vault": deriveTokenVaultAddress(token.mint, pool),
    "token B vault": deriveTokenVaultAddress(NATIVE_MINT, pool),
    position: derivePositionAddress(nft.publicKey),
    "position NFT account": derivePositionNftAccount(nft.publicKey),
    "position NFT mint": nft.publicKey,
  };
  await sendIxs(
    ctx,
    targets.map((target) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: future[target],
        lamports: PREFUND,
      })
    ),
    [ctx.payer, w.outsider],
    `grief ${name}: outsider pre-funds`
  );
  try {
    const created = await createTestPool(ctx, {
      template: t,
      mint: token.mint,
      poolPayer: w.owner,
      creator: w.owner.publicKey,
      tokenAAmount: t.supply,
      poolFees: poolFeesFor(docBaseFee(U32_MAX)),
      label: `grief ${name}: create pool`,
      positionNft: nft,
    });
    report.check(
      "damm 3",
      `pre-funded ${name}: pool creation still succeeds`,
      true,
      `${targets.length} address(es) got ${fmtSol(PREFUND)} each before creation: ${solscanTx(created.created.signature)}`
    );
    return true;
  } catch (e) {
    report.check(
      "damm 3",
      `pre-funded ${name}: pool creation still succeeds`,
      false,
      `creation failed: ${errorSummary(e)}`
    );
    return false;
  }
}
