/**
 * 11-dynamic-config
 *
 * docs/damm-v2.md §4 item 9: once Meteora has created Bench's dynamic configs,
 * `initialize_pool_with_dynamic_config` accepts our range, fee scheduler and
 * OnlyB mode, and only our PDA can create pools with it.
 * docs/token-order-requirement.md: how DAMM v2 assigns A and B for dynamic configs.
 *
 * A dynamic config fixes only the pool creator authority (and a permission mask);
 * the pool's range, fees and collect mode are passed at creation, as for a
 * customizable pool. Pools from it live at ["pool", config, max(a,b), min(a,b)].
 *
 * A. Runs now: can someone holding only SOL create a pool for a Bench mint
 *    before launch, without a config? (simulated, nothing is created)
 * B. Needs the config address from Meteora:
 *      BENCH_DAMM_CONFIG=<address> npx ts-node scripts/11-dynamic-config.ts
 *    Reads it; a pool from a signer that isn't the authority must fail. If the
 *    devnet config's authority is one of the spike wallets (say so with
 *    BENCH_POOL_CREATOR=<role>, e.g. payer), the positive case runs too: our
 *    params accepted and stored, token order, pool address. With Bench's program
 *    PDA as authority, the positive case waits for the program (build step 5).
 *    The authority is checked against Bench's pool-creator PDA (seed
 *    "damm_pool_creator") of BENCH_PROGRAM_ID, or of the devnet program keypair
 *    in anchor/keys/ (only its public key is read).
 *
 * Run: npx ts-node scripts/11-dynamic-config.ts
 */
import BN from "bn.js";
import fs from "fs";
import path from "path";
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
} from "@solana/web3.js";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  ActivationType,
  CollectFeeMode,
  ConfigState,
  CpAmm,
  deriveCustomizablePoolAddress,
  derivePoolAddress,
  derivePoolAuthority,
  getLiquidityDeltaFromAmountB,
} from "@meteora-ag/cp-amm-sdk";
import {
  DAMM_V2_PROGRAM_ID,
  ROLES,
  SPIKE_DIR,
  Role,
  connectDevnet,
  loadWallets,
  solscanAccount,
  solscanTx,
} from "../lib/env";
import { Wallets } from "../lib/flows";
import { createTestToken, grindMint, mintSortingAfterWsol } from "../lib/mint";
import { storedBaseFee } from "../lib/pool";
import { Report, run } from "../lib/report";
import {
  DOC_FEE,
  Template,
  U32_MAX,
  big,
  bn,
  docBaseFee,
  fmtSol,
  poolFeesFor,
  templateFor,
} from "../lib/template";
import {
  Ctx,
  TX_SIZE_LIMIT,
  compileMessage,
  createLookupTable,
  errorSummary,
  messageStats,
  sendIxs,
  sendTx,
  simulateIxs,
  topUp,
} from "../lib/tx";

/** ConfigType in the DAMM v2 program: Static = 0, Dynamic = 1. */
const CONFIG_TYPE_DYNAMIC = 1;
const ATTACKER_SOL = 10_000_000n;
const POOL_CREATOR_SEED = "damm_pool_creator";
const DEVNET_PROGRAM_KEYPAIR = path.resolve(
  SPIKE_DIR,
  "..",
  "anchor",
  "keys",
  "bench-devnet-program-keypair.json"
);

/** Bench's program ID: BENCH_PROGRAM_ID, or the public key of the devnet program keypair (never printed). */
function benchProgramId(): PublicKey | null {
  if (process.env.BENCH_PROGRAM_ID)
    return new PublicKey(process.env.BENCH_PROGRAM_ID);
  if (!fs.existsSync(DEVNET_PROGRAM_KEYPAIR)) return null;
  const secret = Uint8Array.from(
    JSON.parse(fs.readFileSync(DEVNET_PROGRAM_KEYPAIR, "utf8"))
  );
  return Keypair.fromSecretKey(secret).publicKey;
}

run(async () => {
  const report = new Report("11-dynamic-config");
  const connection = await connectDevnet();
  const w = loadWallets();
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const t = templateFor("real");
  await topUp(ctx, w.owner.publicKey, 0.1 * LAMPORTS_PER_SOL, "fund owner");
  await topUp(
    ctx,
    w.outsider.publicKey,
    0.05 * LAMPORTS_PER_SOL,
    "fund outsider"
  );

  // ---------------------------------- A. a pool for a Bench mint, before launch
  const ground = grindMint();
  const token = await createTestToken(ctx, {
    mint: ground.keypair,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "A: create mint (all supply in the vault)",
  });
  await attackerPool(report, ctx, w, t, token.mint);

  // ---------------------------------- B. Bench's dedicated config
  const configArg = process.env.BENCH_DAMM_CONFIG;
  if (!configArg) {
    report.info(
      "damm 9",
      "part B skipped",
      "set BENCH_DAMM_CONFIG to the dynamic config's address once Meteora has created it (and BENCH_POOL_CREATOR=<role> if its authority is a spike wallet)"
    );
    report.finish({ mint: token.mint });
    return;
  }
  const config = new PublicKey(configArg);
  const info = await connection.getAccountInfo(config, "confirmed");
  if (!info) {
    report.check(
      "damm 9",
      "the config exists on devnet",
      false,
      `${config.toBase58()} not found`
    );
    report.finish({ config });
    return;
  }
  const c: ConfigState = await ctx.cpAmm.fetchConfigState(config);
  const authority = c.poolCreatorAuthority;
  report.check(
    "damm 9",
    "the config is a DAMM v2 dynamic config",
    info.owner.equals(DAMM_V2_PROGRAM_ID) &&
      c.configType === CONFIG_TYPE_DYNAMIC,
    `${solscanAccount(config)}: owner ${info.owner.toBase58()}, config_type ${c.configType} (1 = dynamic), permission ${c.permission}`
  );
  report.info(
    "damm 9",
    "pool creator authority",
    `${authority.toBase58()} (${PublicKey.isOnCurve(authority.toBytes()) ? "a keypair" : "a PDA, e.g. Bench's program"})`
  );
  const programId = benchProgramId();
  if (programId) {
    const [pda] = PublicKey.findProgramAddressSync(
      [Buffer.from(POOL_CREATOR_SEED)],
      programId
    );
    report.check(
      "damm 9",
      "the authority is Bench's pool-creator PDA",
      authority.equals(pda),
      `expected ${pda.toBase58()}: PDA of program ${programId.toBase58()}, seed "${POOL_CREATOR_SEED}"`
    );
  }
  report.info(
    "damm 9",
    "config fields",
    `index ${c.index}, permission ${c.permission}, protocol fee ${c.poolFees.protocolFeePercent}%, referral ${c.poolFees.referralFeePercent}%. A dynamic config leaves the pool's fees to the creation params; whether its pools get the standard 20% / 20% shows at the first pool (build step 5)`
  );

  // A pool creation through the config carries the config and a second signer, so it
  // needs the shared lookup table (or a v1 transaction), as the launch will.
  const eventAuthority = PublicKey.findProgramAddressSync(
    [Buffer.from("__event_authority")],
    DAMM_V2_PROGRAM_ID
  )[0];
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
      config,
    ],
    "B: shared table"
  );

  // Only the authority may create pools with it.
  const outsiderTry = await buildConfigPool(
    ctx,
    w,
    t,
    token.mint,
    config,
    w.outsider.publicKey
  );
  const legacy = messageStats(
    compileMessage(ctx.payer.publicKey, outsiderTry.tx.instructions)
  );
  const withTable = messageStats(
    compileMessage(ctx.payer.publicKey, outsiderTry.tx.instructions, {
      lookupTables: [table],
    })
  );
  report.measure(
    "damm 9",
    "size of a pool creation through the config",
    `${legacy.sizeBytes} bytes as a legacy transaction (limit ${TX_SIZE_LIMIT}), ${withTable.sizeBytes} with the shared table, ${legacy.signatures} signatures. The config and the pool creator authority make it larger than a customizable pool's creation (1,127 bytes), so the launch needs the table or a v1 transaction, as planned (script 06)`
  );
  const sim = await simulateIxs(
    connection,
    outsiderTry.tx.instructions,
    [ctx.payer, w.owner, outsiderTry.nft, w.outsider],
    { lookupTables: [table] }
  );
  report.check(
    "damm 9",
    "a signer that isn't the authority can't create a pool with the config",
    sim.err !== null,
    sim.err
      ? `rejected: ${sim.logs.filter((l) => /Error|failed/i.test(l)).slice(-1)[0] ?? JSON.stringify(sim.err)}`
      : "ACCEPTED: anyone can use this config"
  );

  const role = process.env.BENCH_POOL_CREATOR as Role | undefined;
  if (!role || !ROLES.includes(role) || !w[role].publicKey.equals(authority)) {
    report.info(
      "damm 9",
      "positive case",
      role
        ? `BENCH_POOL_CREATOR=${role} is ${w[role as Role]?.publicKey.toBase58() ?? "unknown"}, not the config's authority`
        : "the authority isn't a spike wallet: creating a pool needs its signature (Bench's program PDA through invoke_signed, build step 5)"
    );
    report.finish({ config, authority, mint: token.mint });
    return;
  }

  // Positive case: our launch parameters through the config.
  const made = await buildConfigPool(ctx, w, t, token.mint, config, authority);
  const sent = await sendTx(
    ctx,
    made.tx,
    [ctx.payer, w.owner, made.nft, w[role]],
    "B: create pool with the config",
    { lookupTables: [table] }
  );
  const s = await ctx.cpAmm.fetchPoolState(made.pool);
  const stored = storedBaseFee(s);
  report.check(
    "damm 9",
    "the config accepts our range, fee scheduler and OnlyB",
    big(s.sqrtMinPrice) === t.sqrtMinPrice &&
      big(s.sqrtMaxPrice) === t.sqrtMaxPrice &&
      s.collectFeeMode === CollectFeeMode.OnlyB &&
      stored.baseFeeMode === DOC_FEE.baseFeeMode &&
      stored.sqrtPriceStepBps === DOC_FEE.sqrtPriceStepBps &&
      stored.schedulerExpirationDuration === U32_MAX,
    `${solscanTx(sent.signature)}: range [P_min, max], market-cap scheduler (step ${stored.sqrtPriceStepBps}, expiration ${stored.schedulerExpirationDuration} s), collect_fee_mode ${s.collectFeeMode}`
  );
  report.check(
    "damm 9",
    'the pool lives at ["pool", config, max, min]',
    made.pool.equals(derivePoolAddress(config, token.mint, NATIVE_MINT)) &&
      !made.pool.equals(deriveCustomizablePoolAddress(token.mint, NATIVE_MINT)),
    `${made.pool.toBase58()}, not the mint pair's customizable pool address`
  );
  report.check(
    "token order",
    "config pool: our mint is token A, WSOL token B",
    s.tokenAMint.equals(token.mint) && s.tokenBMint.equals(NATIVE_MINT),
    `A ${s.tokenAMint.toBase58()}`
  );

  // How the config assigns A and B for a mint that sorts after WSOL.
  const unsorted = await createTestToken(ctx, {
    mint: mintSortingAfterWsol(),
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "B: create mint (sorts after WSOL)",
  });
  try {
    const u = await buildConfigPool(
      ctx,
      w,
      t,
      unsorted.mint,
      config,
      authority
    );
    const sentU = await sendTx(
      ctx,
      u.tx,
      [ctx.payer, w.owner, u.nft, w[role]],
      "B: config pool, unsorted pair",
      { lookupTables: [table] }
    );
    const su = await ctx.cpAmm.fetchPoolState(u.pool);
    report.check(
      "token order",
      "dynamic config: A and B as passed (not sorted)",
      su.tokenAMint.equals(unsorted.mint),
      `token A = ${su.tokenAMint.toBase58()} although it sorts after WSOL: ${solscanTx(sentU.signature)}`
    );
  } catch (e) {
    report.info(
      "token order",
      "dynamic config rejected an unsorted pair",
      `${errorSummary(e)} (grinding makes this irrelevant for Bench)`
    );
  }
  report.finish({ config, authority, pool: made.pool, mint: token.mint });
});

/** Our launch parameters through the dynamic config, with `poolCreatorAuthority` as the signer. */
async function buildConfigPool(
  ctx: Ctx,
  w: Wallets,
  t: Template,
  mint: PublicKey,
  config: PublicKey,
  poolCreatorAuthority: PublicKey
) {
  const nft = Keypair.generate();
  const sqrtMinPrice = bn(t.sqrtMinPrice);
  const sqrtMaxPrice = bn(t.sqrtMaxPrice);
  const liquidityDelta = ctx.cpAmm.preparePoolCreationSingleSide({
    tokenAAmount: bn(t.supply),
    minSqrtPrice: sqrtMinPrice,
    maxSqrtPrice: sqrtMaxPrice,
    initSqrtPrice: sqrtMinPrice,
    collectFeeMode: CollectFeeMode.OnlyB,
  });
  const { tx, pool } = await ctx.cpAmm.createCustomPoolWithDynamicConfig({
    payer: w.owner.publicKey,
    creator: w.owner.publicKey,
    positionNft: nft.publicKey,
    tokenAMint: mint,
    tokenBMint: NATIVE_MINT,
    tokenAAmount: bn(t.supply),
    tokenBAmount: new BN(0),
    sqrtMinPrice,
    sqrtMaxPrice,
    liquidityDelta,
    initSqrtPrice: sqrtMinPrice,
    poolFees: poolFeesFor(docBaseFee(U32_MAX)),
    hasAlphaVault: false,
    activationType: ActivationType.Timestamp,
    collectFeeMode: CollectFeeMode.OnlyB,
    activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID,
    tokenBProgram: TOKEN_PROGRAM_ID,
    config,
    poolCreatorAuthority,
  });
  return { tx, pool, nft };
}

/**
 * Part A: an outsider with SOL but none of the token tries to create a
 * customizable pool for it (SOL-only position at the top of its range). Simulated.
 */
async function attackerPool(
  report: Report,
  ctx: Ctx,
  w: Wallets,
  t: Template,
  mint: PublicKey
) {
  const nft = Keypair.generate();
  const sqrtMin = bn(t.sqrtMinPrice);
  const sqrtMax = bn(t.sqrtMinPrice * 2n);
  const liquidityDelta = getLiquidityDeltaFromAmountB(
    bn(ATTACKER_SOL),
    sqrtMin,
    sqrtMax,
    CollectFeeMode.OnlyB
  );
  const { tx, pool } = await ctx.cpAmm.createCustomPool({
    payer: w.outsider.publicKey,
    creator: w.outsider.publicKey,
    positionNft: nft.publicKey,
    tokenAMint: mint,
    tokenBMint: NATIVE_MINT,
    tokenAAmount: new BN(0),
    tokenBAmount: bn(ATTACKER_SOL),
    sqrtMinPrice: sqrtMin,
    sqrtMaxPrice: sqrtMax,
    liquidityDelta,
    initSqrtPrice: sqrtMax, // at the top of its range a position holds only SOL
    poolFees: poolFeesFor(docBaseFee(U32_MAX)),
    hasAlphaVault: false,
    activationType: ActivationType.Timestamp,
    collectFeeMode: CollectFeeMode.OnlyB,
    activationPoint: null,
    tokenAProgram: TOKEN_PROGRAM_ID,
    tokenBProgram: TOKEN_PROGRAM_ID,
  });
  const sim = await simulateIxs(ctx.connection, tx.instructions, [
    ctx.payer,
    w.outsider,
    nft,
  ]);
  const reasonOf = (logs: string[], err: unknown) =>
    logs
      .filter((l) => /Error|failed|insufficient/i.test(l))
      .slice(-2)
      .join(" | ") || JSON.stringify(err);
  if (!sim.err) {
    report.info(
      "front-running",
      "a SOL-only pool for a Bench mint is possible without the token",
      `an outsider with ${fmtSol(ATTACKER_SOL)} and 0 tokens could create the customizable pool ${pool.toBase58()} for the mint (simulated only). That takes the pair's customizable address, so a launch through a customizable pool could be blocked; Bench's config pool has a different address, which is why the dedicated config matters.`
    );
    return;
  }
  // Control: the same attempt with one base unit of the token. If that passes, the token was the reason.
  const outsiderAta = getAssociatedTokenAddressSync(mint, w.outsider.publicKey);
  await sendIxs(
    ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.payer.publicKey,
        outsiderAta,
        w.outsider.publicKey,
        mint
      ),
      createTransferInstruction(
        getAssociatedTokenAddressSync(mint, w.owner.publicKey),
        outsiderAta,
        w.owner.publicKey,
        1n
      ),
    ],
    [ctx.payer, w.owner],
    "A: give the outsider 1 base unit (control)"
  );
  const control = await simulateIxs(ctx.connection, tx.instructions, [
    ctx.payer,
    w.outsider,
    nft,
  ]);
  if (!control.err) {
    report.check(
      "front-running",
      "without the token, nobody can create a pool for a Bench mint",
      true,
      `an outsider with ${fmtSol(ATTACKER_SOL)} and 0 tokens tried a SOL-only customizable pool: rejected (${reasonOf(sim.logs, sim.err)}). With 1 base unit the same attempt passes, so DAMM v2 needs at least 1 unit of each token at creation. Before launch every token is in the program, so no pool for the mint can exist before Bench's.`
    );
  } else {
    report.info(
      "front-running",
      "a SOL-only pool attempt failed for another reason",
      `without the token: ${reasonOf(sim.logs, sim.err)}; with 1 base unit: ${reasonOf(control.logs, control.err)}. Inconclusive.`
    );
  }
}
