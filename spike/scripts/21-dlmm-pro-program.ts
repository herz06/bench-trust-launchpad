/**
 * 21-dlmm-pro-program
 *
 * Bench's launch, fee claim and pull on Meteora DLMM Pro, made by a program
 * (`spike/dlmm-program`, a test harness laid out like Bench's program) instead
 * of a wallet: what scripts 20 did as a stand-in, checked as calls from a
 * program against Solana's limits, on mainnet's DLMM Pro build (a local
 * Surfpool fork of mainnet) and on devnet. Not a decision: DAMM v2 stays
 * (docs/decisions/amm-options.md, section 9).
 *
 * Step 0 (local copy only): what each DLMM Pro instruction costs when a wallet
 * sends it (calls inside it, depth, compute), whether SOL sent beforehand to
 * an account's future address stops DLMM Pro from creating it, and which
 * accounts a launch pool's creator may name as proof that it holds both
 * tokens.
 *
 * Run (the fork: its own ports, started with mainnet's call-nesting limit):
 *   cd <scratch>/surfnet && NO_DNA=1 surfpool start --network mainnet \
 *     --port 8897 --ws-port 8898 --ci --daemon --no-deploy \
 *     --disable-feature 6TkHkRmP7JZy1fdM6fg5uXn76wChQBWGokHBJzrLB3mj
 *   cd spike && RPC_URL=http://127.0.0.1:8897 [SCENARIOS=0] \
 *     npx ts-node scripts/21-dlmm-pro-program.ts
 */
import { CpAmm } from "@meteora-ag/cp-amm-sdk";
import {
  DLMM_PRO_PROGRAM_ID,
  DlmmProClient,
  PoolErrorCode,
  PoolType,
  deriveDynamicConfig,
  deriveLaunchPool,
  deriveLimitOrder,
  deriveOperator,
  deriveOracle,
  derivePool,
  derivePosition,
  deriveReserve,
  findNftAccount,
  getAmountsFromLiquidity,
  liquidityBitmap,
  readClock,
  tickArraysForTickIds,
} from "@meteora-ag/dlmm-pro-sdk";
import {
  ACCOUNT_SIZE,
  ASSOCIATED_TOKEN_PROGRAM_ID,
  AuthorityType,
  MINT_SIZE,
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  createApproveInstruction,
  createAssociatedTokenAccountIdempotentInstruction,
  createInitializeAccount3Instruction,
  createInitializeMint2Instruction,
  createMintToInstruction,
  createRevokeInstruction,
  createSetAuthorityInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import {
  AccountMeta,
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import {
  LaunchStage,
  PoolKind,
  SpikeAddresses,
  launchArgs,
  orderAccounts,
  positionAccounts,
  programId,
  pullArgs,
  registerPullKeyArgs,
  spikeAddresses,
  spikeInstruction,
} from "../lib/benchDlmmSpike";
import {
  BenchPool,
  Dlmm,
  DlmmEvent,
  DlmmTemplate,
  accessRule,
  addTokensOnly,
  benchLikePoolParameters,
  buildPull,
  claimableSol,
  closedPoolTarget,
  createWsolAccount,
  dlmmEvents,
  dlmmTemplate,
  fetchPool,
  instructionCounts,
  orderCapacity,
  positionSlots,
  programErrorCode,
  readDeployment,
  tableAddresses,
  timesFloor,
  tokenAmount,
  trade,
} from "../lib/dlmmPro";
import {
  Cluster,
  RPC_URL,
  connectDevnetOrLocalFork,
  loadWallets,
  solscanTx,
} from "../lib/env";
import {
  LIMITS,
  LandedTransaction,
  isLandedV1,
  landedView,
  measureTransaction,
} from "../lib/measure";
import { compareWithSdk } from "../lib/sdkCompare";
import { sendV1 } from "../lib/txV1";
import { createTestToken } from "../lib/mint";
import {
  SoftwarePasskey,
  clientDataFor,
  pullChallenge,
  pullKeyChallenge,
  secp256r1Instruction,
  signedMessage,
} from "../lib/passkey";
import { Report, run } from "../lib/report";
import {
  Ctx,
  Sent,
  compileMessage,
  createLookupTable,
  errorSummary,
  messageStats,
  sendIxs,
  simulateIxs,
  topUp,
} from "../lib/tx";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const SDK_VERSION: string =
  require("@meteora-ag/dlmm-pro-sdk/package.json").version;
const TICK_SPACING = 64;
const SCENARIOS = new Set(
  (process.env.SCENARIOS ?? "0")
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
);

interface Wallets {
  payer: Keypair;
  owner: Keypair;
  holder: Keypair;
  outsider: Keypair;
}

interface World {
  cluster: Cluster;
  connection: Connection;
  dl: Dlmm;
  w: Wallets;
  report: Report;
  template: DlmmTemplate;
  /** Lamports per SOL of Bench's real sizes: 10^9 on the fork, 10^6 on devnet's small template. */
  unit: bigint;
  /** `n` SOL of Bench's real sizes, in this run's lamports. */
  sol(n: number): bigint;
  rows: Record<string, unknown>;
  /** The program's token a scenario is working on: what a crash must take out of its pool. */
  current: Token | null;
  /** Bench's treasury stand-in: the account trades name as referral. */
  treasury: Keypair;
  /** Every test token this run set up: on devnet emptied through the rescue at the end. */
  launched: Token[];
  /** The fresh owners this run made: on devnet their SOL goes back to the payer at the end. */
  owners: Keypair[];
}

const big = (value: BN | bigint | number): bigint => BigInt(value.toString());
const bn = (value: bigint): BN => new BN(value.toString());
/** Anchor's own errors that a missing or foreign account raises. */
const ANCHOR_ERRORS: Record<number, string> = {
  3001: "AccountDiscriminatorNotFound",
  3002: "AccountDiscriminatorMismatch",
  3003: "AccountDidNotDeserialize",
  3007: "AccountOwnedByWrongProgram",
  3012: "AccountNotInitialized",
  2015: "ConstraintTokenOwner",
};
const errorName = (err: unknown): string => {
  const code = programErrorCode(err);
  if (code === null) return JSON.stringify(err);
  if (ANCHOR_ERRORS[code]) return `Anchor's ${ANCHOR_ERRORS[code]} (${code})`;
  return `${PoolErrorCode[code] ?? "error"} (${code})`;
};
/** What a failed simulation says, short: the error, and the last log lines that name a reason. */
const refusal = (sim: { err: unknown; logs: string[] }): string => {
  const reason = sim.logs
    .filter((l) => /Error|error|failed|insufficient|already in use/i.test(l))
    .slice(-2)
    .join(" | ");
  return `${errorName(sim.err)}${reason ? `: ${reason}` : ""}`;
};

run(async () => {
  const { connection, cluster } = await connectDevnetOrLocalFork();
  const report = new Report(
    `21-dlmm-pro-program${cluster === "devnet" ? "" : ".mainnet-fork"}`
  );
  const w = await wallets(connection, cluster);
  const ctx: Ctx = { connection, cpAmm: new CpAmm(connection), payer: w.payer };
  const dl: Dlmm = { ctx, client: new DlmmProClient(connection) };
  const unit = cluster === "devnet" ? 1_000_000n : 1_000_000_000n;
  const sol = (n: number) => (BigInt(Math.round(n * 1e6)) * unit) / 1_000_000n;
  const world: World = {
    cluster,
    connection,
    dl,
    w,
    report,
    template: dlmmTemplate({
      supplyTokens: 21_000_000n,
      m0Lamports: sol(100),
      tickSpacing: TICK_SPACING,
    }),
    unit,
    sol,
    rows: {},
    current: null,
    treasury: cluster === "devnet" ? loadWallets().bench : Keypair.generate(),
    launched: [],
    owners: [],
  };

  const dlmm = await readDeployment(connection, DLMM_PRO_PROGRAM_ID);
  report.info(
    "setup",
    "DLMM Pro build",
    `${cluster}: last deployed in slot ${dlmm?.lastDeploySlot}, ${dlmm?.elfBytes} bytes; SDK ${SDK_VERSION}`,
    dlmm
  );

  const scenarios: [string, (world: World) => Promise<void>][] = [
    ["0", step0],
    ["L", scenarioL],
    ["T", scenarioT],
    ["K", scenarioK],
    ["X", scenarioX],
    ["E", scenarioE],
    ["M", scenarioM],
  ];
  for (const [item, scenario] of scenarios) {
    if (!SCENARIOS.has(item)) continue;
    try {
      await scenario(world);
    } catch (e) {
      report.check(
        item,
        `${item}: the scenario ran to its end`,
        false,
        scrub(errorSummary(e))
      );
      if (world.current) {
        await rescueToken(world, world.current, "after the scenario broke off");
      }
    }
  }

  if (cluster === "devnet") {
    // Devnet SOL is scarce: every test pool emptied (fees first), Bench's
    // test fees and the fresh owners' SOL back to the payer.
    for (const token of [...world.launched]) {
      await rescueToken(world, token, "at the end of the devnet run");
    }
    await sweepAll(world);
  }
  report.finish({
    cluster,
    tickSpacing: TICK_SPACING,
    scale:
      cluster === "devnet"
        ? "1 SOL here stands for 1,000 SOL of Bench's sizes (template 0.1 SOL)"
        : "Bench's real sizes (template 100 SOL)",
    template: world.template,
    scenarios: [...SCENARIOS],
    ...world.rows,
  });
  process.exit(process.exitCode ?? 0);
});

// ------------------------------------------------------------------ wallets

/** Devnet: the spike's role wallets. Fork: fresh keys that exist only while this runs. */
async function wallets(
  connection: Connection,
  cluster: Cluster
): Promise<Wallets> {
  if (cluster === "devnet") {
    const all = loadWallets();
    return {
      payer: all.payer,
      owner: all.owner,
      holder: all.holder,
      outsider: all.outsider,
    };
  }
  const w: Wallets = {
    payer: Keypair.generate(),
    owner: Keypair.generate(),
    holder: Keypair.generate(),
    outsider: Keypair.generate(),
  };
  await airdrop(connection, w.payer.publicKey, 1_000);
  return w;
}

async function airdrop(
  connection: Connection,
  to: PublicKey,
  solAmount: number
): Promise<void> {
  const signature = await connection.requestAirdrop(
    to,
    solAmount * LAMPORTS_PER_SOL
  );
  const latest = await connection.getLatestBlockhash("confirmed");
  await connection.confirmTransaction({ signature, ...latest }, "confirmed");
}

/** Makes sure a wallet holds at least `lamports`: from the payer on devnet, from the fork's faucet there. */
async function fund(
  world: World,
  who: PublicKey,
  lamports: bigint,
  label: string
): Promise<void> {
  const { connection, cluster, dl } = world;
  if (cluster === "devnet") {
    // Devnet's amounts are a thousandth; a wallet still needs its rent-exempt minimum and fees.
    await topUp(
      dl.ctx,
      who,
      Number(lamports > 5_000_000n ? lamports : 5_000_000n),
      label
    );
    return;
  }
  const balance = BigInt(await connection.getBalance(who));
  if (balance < lamports) {
    await airdrop(
      connection,
      who,
      Math.ceil(Number(lamports - balance) / LAMPORTS_PER_SOL)
    );
  }
}

// ------------------------------------------------------------- measuring

interface InstructionCost {
  /** The instruction's name: DLMM Pro's from its IDL, else the program's address. */
  name: string;
  /** Calls made inside it, DLMM Pro's event calls included. */
  inner: number;
  /** The deepest call inside it: 1 is the instruction itself. */
  depth: number;
  computeUnits: number;
}

/**
 * What each top-level instruction of a landed transaction cost: the calls
 * made inside it, how deep they went, and its compute units (from the logs,
 * where each top-level instruction ends with "consumed N of M").
 */
function perInstruction(dl: Dlmm, sent: Sent): InstructionCost[] {
  const names = new Map(
    dl.client.program.idl.instructions.map((ix) => [
      Buffer.from(ix.discriminator).toString("hex"),
      ix.name,
    ])
  );
  const message = sent.response.transaction.message;
  const keys = message.getAccountKeys({
    accountKeysFromLookups: sent.response.meta?.loadedAddresses,
  });
  const groups = sent.response.meta?.innerInstructions ?? [];
  // Each top-level instruction that runs a program logs "invoke [1]", and a
  // program that isn't built in also logs "consumed N" before it returns.
  const topLevel: { program: string; units: number }[] = [];
  let depth = 0;
  for (const line of sent.logs) {
    const invoke = /^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (invoke) {
      depth = Number(invoke[2]);
      if (depth === 1) topLevel.push({ program: invoke[1], units: 0 });
      continue;
    }
    const consumed = /^Program (\w+) consumed (\d+) of \d+ compute units$/.exec(
      line
    );
    if (consumed && depth === 1 && topLevel.length > 0) {
      topLevel[topLevel.length - 1].units = Number(consumed[2]);
    }
    if (/^Program \w+ (success|failed)/.test(line)) depth--;
  }
  let next = 0;
  return message.compiledInstructions.map((ix, index) => {
    const program = keys.get(ix.programIdIndex)!;
    let name = program.toBase58().slice(0, 8);
    if (program.equals(DLMM_PRO_PROGRAM_ID)) {
      const tag = Buffer.from(ix.data.subarray(0, 8)).toString("hex");
      name = names.get(tag) ?? "DLMM Pro (unknown)";
    }
    const inner = groups.find((g) => g.index === index)?.instructions ?? [];
    let deepest = 1;
    for (const call of inner) {
      const height = (call as { stackHeight?: number | null }).stackHeight;
      if (typeof height === "number" && height > deepest) deepest = height;
    }
    // Match the logged invocations to the instructions by program, in order:
    // an instruction that logs nothing (compute budget) gets none.
    let computeUnits = 0;
    if (topLevel[next]?.program === program.toBase58()) {
      computeUnits = topLevel[next].units;
      next++;
    }
    return { name, inner: inner.length, depth: deepest, computeUnits };
  });
}

const costLine = (costs: InstructionCost[]): string =>
  costs
    .filter((c) => !c.name.startsWith("ComputeB"))
    .map(
      (c) =>
        `${c.name} ${c.inner} calls, depth ${c.depth}, ${c.computeUnits} CU`
    )
    .join("; ");

// ------------------------------------------------------------------ step 0

/**
 * Step 0, from wallets with the SDK, before any program: what each DLMM Pro
 * instruction costs, whether pre-funded future addresses block it, and which
 * proof of holding both tokens a launch pool's creator gets past.
 */
async function step0(world: World): Promise<void> {
  const { dl, w, report, connection } = world;
  const { ctx } = dl;
  const t = world.template;
  const item = "0";
  if (world.cluster !== "mainnet-fork") {
    // Its probe pools belong to wallets, not the program: nothing could
    // rescue what they hold.
    report.info(item, "0: the wallet probes", "local copy only");
    return;
  }
  const rent0 = BigInt(await connection.getMinimumBalanceForRentExemption(0));
  await fund(world, w.owner.publicKey, world.sol(2), "0: owner");
  await fund(world, w.outsider.publicKey, world.sol(1), "0: outsider");
  await fund(world, w.holder.publicKey, world.sol(1_010), "0: holder");

  // The probe token: the supply in the owner's account, as in Bench's vault.
  const mint = Keypair.generate();
  const token = await createTestToken(ctx, {
    mint,
    recipient: w.owner.publicKey,
    supply: t.supply,
    label: "0: probe token",
  });
  const ownerWsol = await createWsolAccount(
    dl,
    w.owner,
    1_000n,
    "0: owner's wrapped SOL"
  );
  const outsiderWsol = await createWsolAccount(
    dl,
    w.outsider,
    1_000n,
    "0: outsider's wrapped SOL"
  );
  const outsiderTokens = getAssociatedTokenAddressSync(
    mint.publicKey,
    w.outsider.publicKey
  );
  await sendIxs(
    ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        ctx.payer.publicKey,
        outsiderTokens,
        w.outsider.publicKey,
        mint.publicKey
      ),
    ],
    [ctx.payer],
    "0: outsider's empty token account"
  );
  const parameters = benchLikePoolParameters(t, {
    closedTo: w.owner.publicKey,
  });
  const createIxs = async (
    payer: Keypair,
    userTokenX: PublicKey,
    userTokenY: PublicKey
  ): Promise<TransactionInstruction[]> =>
    (
      await dl.client.pool.initializeLaunchPool({
        tokenXMint: mint.publicKey,
        tokenYMint: NATIVE_MINT,
        creator: payer.publicKey,
        payer: payer.publicKey,
        parameters,
        userTokenX,
        userTokenY,
      })
    ).tx.instructions;
  const tryCreate = async (
    label: string,
    payer: Keypair,
    userTokenX: PublicKey,
    userTokenY: PublicKey
  ): Promise<{ ok: boolean; detail: string }> => {
    const sim = await simulateIxs(
      connection,
      await createIxs(payer, userTokenX, userTokenY),
      [ctx.payer, payer]
    );
    const ok = !sim.err;
    const detail = ok
      ? `${label}: accepted`
      : `${label}: refused, ${refusal(sim)}`;
    return { ok, detail };
  };

  // a) The proof of holding both tokens: who gets past it (simulated).
  const control = await tryCreate(
    "the holder of the supply, with its own accounts",
    w.owner,
    token.recipientAta,
    ownerWsol
  );
  report.check(
    item,
    "0a: the token's holder may create the launch pool",
    control.ok,
    control.detail
  );
  const someoneElses = await tryCreate(
    "an outsider naming the holder's token account as its own",
    w.outsider,
    token.recipientAta,
    outsiderWsol
  );
  report.check(
    item,
    "0a: naming someone else's token account doesn't pass as holding the token",
    !someoneElses.ok,
    someoneElses.detail
  );
  const empty = await tryCreate(
    "an outsider with an empty token account",
    w.outsider,
    outsiderTokens,
    outsiderWsol
  );
  report.check(
    item,
    "0a: an empty token account doesn't pass",
    !empty.ok,
    empty.detail
  );

  // Bench's way today: the vault's owner approves the launch's payer as delegate.
  await sendIxs(
    ctx,
    [
      createApproveInstruction(
        token.recipientAta,
        w.outsider.publicKey,
        w.owner.publicKey,
        1n
      ),
    ],
    [ctx.payer, w.owner],
    "0: the holder approves the outsider for one unit"
  );
  const delegate = await tryCreate(
    "a payer that is only approved (delegate) on the holder's token account",
    w.outsider,
    token.recipientAta,
    outsiderWsol
  );
  report.info(
    item,
    "0a: a payer approved as delegate (Bench's launch payer today)",
    delegate.detail,
    { accepted: delegate.ok }
  );
  await sendIxs(
    ctx,
    [createRevokeInstruction(token.recipientAta, w.owner.publicKey)],
    [ctx.payer, w.owner],
    "0: the holder revokes the approval"
  );

  // A token account at a fresh address (as Bench's program addresses are), holding one unit.
  const oneUnit = Keypair.generate();
  const accountRent =
    await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE);
  await sendIxs(
    ctx,
    [
      SystemProgram.createAccount({
        fromPubkey: ctx.payer.publicKey,
        newAccountPubkey: oneUnit.publicKey,
        lamports: accountRent,
        space: ACCOUNT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeAccount3Instruction(
        oneUnit.publicKey,
        mint.publicKey,
        w.outsider.publicKey
      ),
      createTransferInstruction(
        token.recipientAta,
        oneUnit.publicKey,
        w.owner.publicKey,
        1n
      ),
    ],
    [ctx.payer, oneUnit, w.owner],
    "0: one unit into an account of the outsider's at a fresh address"
  );
  const unitProof = await tryCreate(
    "a payer holding one unit in a token account at a fresh address",
    w.outsider,
    oneUnit.publicKey,
    outsiderWsol
  );
  report.check(
    item,
    "0a: one unit in a non-associated account of the payer's passes (the one-unit move)",
    unitProof.ok,
    unitProof.detail
  );
  world.rows.proof = {
    control: control.ok,
    someoneElsesAccount: someoneElses.ok,
    empty: empty.ok,
    delegate: delegate.ok,
    oneUnitFreshAccount: unitProof.ok,
  };

  // b) SOL sent beforehand to the pool's future accounts.
  const poolAddress = deriveLaunchPool(mint.publicKey, NATIVE_MINT);
  const future = {
    pool: poolAddress,
    oracle: deriveOracle(poolAddress),
    reserveX: deriveReserve(mint.publicKey, poolAddress),
    reserveY: deriveReserve(NATIVE_MINT, poolAddress),
  };
  await sendIxs(
    ctx,
    Object.values(future).map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: Number(rent0),
      })
    ),
    [ctx.payer, w.outsider],
    "0: an outsider sends SOL to the pool's four future addresses"
  );
  const preFundedCreate = await simulateIxs(
    connection,
    await createIxs(w.owner, token.recipientAta, ownerWsol),
    [ctx.payer, w.owner]
  );
  report.check(
    item,
    "0b: the launch pool can still be created after SOL was sent to its future addresses",
    !preFundedCreate.err,
    preFundedCreate.err ? `refused: ${refusal(preFundedCreate)}` : "accepted",
    { addresses: future }
  );
  if (preFundedCreate.err) return;
  const created = await sendIxs(
    ctx,
    await createIxs(w.owner, token.recipientAta, ownerWsol),
    [ctx.payer, w.owner],
    "0: create the launch pool (pre-funded)"
  );
  const createdCost = perInstruction(dl, created);
  report.measure(
    item,
    "0c: initialize_launch_pool from a wallet (pre-funded)",
    costLine(createdCost),
    createdCost
  );

  // c) The position's tick arrays pre-funded; then the position.
  const mainRange = { tickLowerId: t.floorTick, tickUpperId: t.topTick };
  const tickArrays = tickArraysForTickIds(
    poolAddress,
    [t.floorTick, t.topTick],
    t.tickSpacing
  );
  await sendIxs(
    ctx,
    tickArrays.map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: Number(rent0),
      })
    ),
    [ctx.payer, w.outsider],
    "0: an outsider sends SOL to the position's two future tick arrays"
  );
  // A second position, only simulated, with its NFT's three future accounts pre-funded too.
  const probeNft = Keypair.generate();
  await sendIxs(
    ctx,
    [
      probeNft.publicKey,
      derivePosition(probeNft.publicKey),
      findNftAccount(probeNft.publicKey, w.owner.publicKey),
    ].map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: Number(rent0),
      })
    ),
    [ctx.payer, w.outsider],
    "0: an outsider sends SOL to an NFT's three future accounts"
  );
  const probeOpen = await dl.client.position.openPosition({
    pool: poolAddress,
    owner: w.owner.publicKey,
    payer: ctx.payer.publicKey,
    nftMint: probeNft.publicKey,
    tickRanges: [mainRange],
  });
  const probeOpenSim = await simulateIxs(
    connection,
    probeOpen.tx.instructions,
    [ctx.payer, probeNft]
  );
  report.check(
    item,
    "0b: a position can still be opened when its NFT's and tick arrays' addresses hold SOL",
    !probeOpenSim.err,
    probeOpenSim.err ? `refused: ${refusal(probeOpenSim)}` : "accepted"
  );
  const nft = Keypair.generate();
  const opened = await dl.client.position.openPosition({
    pool: poolAddress,
    owner: w.owner.publicKey,
    payer: ctx.payer.publicKey,
    nftMint: nft.publicKey,
    tickRanges: [mainRange],
  });
  const openedSent = await sendIxs(
    ctx,
    opened.tx.instructions,
    [ctx.payer, nft],
    "0: open the position (tick arrays pre-funded)"
  );
  const openedCost = perInstruction(dl, openedSent);
  report.measure(
    item,
    "0c: open_position from a wallet (tick arrays pre-funded)",
    costLine(openedCost),
    openedCost
  );

  const pool: BenchPool = {
    mint: mint.publicKey,
    address: poolAddress,
    template: t,
    nft: nft.publicKey,
    mainRange,
    floorRange: {
      tickLowerId: t.floorTick - t.tickSpacing,
      tickUpperId: t.floorTick,
    },
    ownerTokenX: token.recipientAta,
    ownerWsol,
  };

  // d) Adding with a SOL account of someone else's when no SOL is needed (simulated), then the supply.
  const foreignY = await dl.client.position.addLiquidityImbalance({
    pool: poolAddress,
    nftMint: nft.publicKey,
    owner: w.owner.publicKey,
    signer: w.owner.publicKey,
    tokenXMint: mint.publicKey,
    tokenYMint: NATIVE_MINT,
    userTokenX: token.recipientAta,
    userTokenY: outsiderWsol,
    tickRanges: [mainRange],
    parameters: {
      maxAmountX: bn(t.supply),
      maxAmountY: null,
      slippage: { sqrtPriceSlippage: null, minLiquidity: null },
      expectedLayoutVersion: null,
      index: 0,
    },
  });
  const foreignYSim = await simulateIxs(connection, foreignY.tx.instructions, [
    ctx.payer,
    w.owner,
  ]);
  report.info(
    item,
    "0d: adding tokens only, naming someone else's wrapped-SOL account for the unused SOL side",
    foreignYSim.err ? `refused: ${refusal(foreignYSim)}` : "accepted",
    { accepted: !foreignYSim.err }
  );
  const added = await sendIxs(
    ctx,
    await addTokensOnly(dl, pool, w.owner, 0, mainRange),
    [ctx.payer, w.owner],
    "0: add the supply"
  );
  const addedCost = perInstruction(dl, added);
  report.measure(
    item,
    "0c: add_liquidity_imbalance from a wallet",
    costLine(addedCost),
    addedCost
  );

  // e) A buy, and a buy paying out into an account its signer doesn't own (simulated).
  const quoted = await dl.client.pool.quoteExactIn({
    pool: poolAddress,
    inputAmount: bn(world.sol(1)),
    swapForY: false,
    swapper: w.holder.publicKey,
    maxTickArrays: 10,
  });
  const holderWsol = await createWsolAccount(
    dl,
    w.holder,
    world.sol(1),
    "0: holder's wrapped SOL for one buy"
  );
  const intoOwners = await dl.client.pool.swap({
    pool: poolAddress,
    tokenXMint: mint.publicKey,
    tokenYMint: NATIVE_MINT,
    user: w.holder.publicKey,
    swapForY: false,
    tickArrays: quoted.tickArrays,
    tickArrayBitmapExtension: quoted.tickArrayBitmapExtension,
    userTokenIn: holderWsol,
    userTokenOut: outsiderTokens,
    parameters: {
      inputAmount: bn(world.sol(1)),
      minimumOutputAmount: new BN(1),
    },
  });
  const intoOwnersSim = await simulateIxs(
    connection,
    intoOwners.tx.instructions,
    [ctx.payer, w.holder]
  );
  report.check(
    item,
    "0d: a buy may pay its tokens into an account its signer doesn't own (the sale's buy into the payout vault)",
    !intoOwnersSim.err,
    intoOwnersSim.err ? `refused: ${refusal(intoOwnersSim)}` : "accepted"
  );
  const { sent: bought } = await trade(
    dl,
    pool,
    w.holder,
    "buy",
    world.sol(1_000),
    "0: a holder buys 1,000 SOL worth"
  );
  const boughtCost = perInstruction(dl, bought);
  report.measure(
    item,
    "0c: swap (a buy) from a wallet",
    costLine(boughtCost),
    boughtCost
  );

  // f) The pull from the wallet, with the buy order's three future accounts pre-funded.
  const orderNft = Keypair.generate();
  await sendIxs(
    ctx,
    [
      orderNft.publicKey,
      deriveLimitOrder(orderNft.publicKey),
      findNftAccount(orderNft.publicKey, w.owner.publicKey),
    ].map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: Number(rent0),
      })
    ),
    [ctx.payer, w.outsider],
    "0: an outsider sends SOL to the buy order's three future accounts"
  );
  const bidLamports = world.sol(0.001);
  const poolState = await fetchPool(dl, pool);
  const capacity = orderCapacity(bidLamports, t.floorSqrtPrice);
  const built = await buildPull(
    dl,
    pool,
    w.owner,
    {
      floorBid: "order",
      bidLamports,
      saleInput: capacity / 2n,
      swapTickArrays: tickArraysForTickIds(
        poolAddress,
        [t.floorTick],
        t.tickSpacing
      ),
      restart: { slot: "main" },
      claimFees: true,
    },
    orderNft
  );
  // A legacy transaction can't hold this many accounts: a lookup table, as in script 20.
  const table = await createLookupTable(
    ctx,
    tableAddresses(built.instructions, built.signers),
    "0: lookup table for the pull"
  );
  const pullSim = await simulateIxs(
    connection,
    built.instructions,
    built.signers,
    { lookupTables: [table] }
  );
  report.check(
    item,
    "0b: the pull still works when the buy order's future addresses hold SOL",
    !pullSim.err,
    pullSim.err
      ? `refused: ${refusal(pullSim)}`
      : `accepted (${pullSim.unitsConsumed} CU)`,
    { sqrtPriceBefore: poolState.sqrtPrice.toString() }
  );
  if (!pullSim.err) {
    const pulled = await sendIxs(
      ctx,
      built.instructions,
      built.signers,
      "0: the pull from the wallet (order pre-funded)",
      { lookupTables: [table] }
    );
    const pulledCost = perInstruction(dl, pulled);
    const counts = instructionCounts(pulled);
    report.measure(
      item,
      "0c: the pull from a wallet, per instruction",
      `${counts.topLevel} instructions + ${counts.inner} calls, depth ${counts.depth}, ${pulled.computeUnits} CU; ${costLine(pulledCost)}`,
      pulledCost
    );
    const nftMintAfter = await connection.getAccountInfo(orderNft.publicKey);
    const orderAfter = await connection.getAccountInfo(
      deriveLimitOrder(orderNft.publicKey)
    );
    const nftAccountAfter = await connection.getAccountInfo(
      findNftAccount(orderNft.publicKey, w.owner.publicKey)
    );
    report.info(
      item,
      "0e: what closing the buy order leaves behind",
      `order account ${orderAfter ? `left (${orderAfter.lamports} lamports)` : "closed"}, NFT mint ${nftMintAfter ? `left (${nftMintAfter.lamports} lamports, ${nftMintAfter.data.length} bytes)` : "closed"}, NFT account ${nftAccountAfter ? `left (${nftAccountAfter.lamports} lamports)` : "closed"}`,
      {
        orderLeft: !!orderAfter,
        nftMintLeft: !!nftMintAfter,
        nftAccountLeft: !!nftAccountAfter,
      }
    );
  }
}

// ------------------------------------------------------------ the program

/** DLMM Pro's fixed addresses (its IDL; the event authority is its `["__event_authority"]`). */
const POOL_AUTHORITY = new PublicKey(
  "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru"
);
const EVENT_AUTHORITY = new PublicKey(
  "6D8NF9HL6eTrheURXz9fLvrL1L7Uzfy5JAA2bCAUEN13"
);
const MEMO_PROGRAM = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);
/** Lent to the launch payer for DLMM Pro's accounts; what is left comes back. */
const RENT_BUDGET = 100_000_000n;
/** The marker account Jito's "don't front-run" rule looks for, as Bench's pull carries it. */
const JITO_MARKER = new PublicKey(
  "jitodontfront111111111111111111111111111111"
);

/** A test token driven by the test program, with every address of its pool. */
interface Token {
  label: string;
  owner: Keypair;
  mint: PublicKey;
  a: SpikeAddresses;
  presale: bigint;
  kind: PoolKind;
  /** Bench's config for config pools; DLMM Pro's own address (left out) for launch pools. */
  config: PublicKey;
  pool: PublicKey;
  oracle: PublicKey;
  reserveX: PublicKey;
  reserveY: PublicKey;
  /** The tick arrays of the floor and of the top: the position's two ends. */
  lower: PublicKey;
  upper: PublicKey;
  nftMint: PublicKey;
  position: PublicKey;
  nftAccount: PublicKey;
  /** The same pool as script 20's helpers see it. */
  bench: BenchPool;
  passkey: SoftwarePasskey | null;
}

/** Bench's own budget for a pull (app/lib/pull/transactions.ts): 300,000 CU asked, 400,000 the relay's cap, 8 MiB of account data. */
const BENCH_PULL_CU = 300_000;
const BENCH_RELAY_CU = 400_000;
const BENCH_LOADED_DATA = 8 * 1024 * 1024;

/** One measured transaction of the program, as the record shows it. */
interface ProgramTx {
  signature: string;
  version: "legacy" | 0 | 1;
  /** Entries of the instruction trace (limit 64), without compute-budget instructions. */
  trace: number;
  depth: number | null;
  accounts: number;
  signatures: number;
  wireBytes: number;
  computeUnits: number | null;
  loadedAccountsData: number;
  heapBytes: number | null;
  feeLamports: number;
}

const txLine = (m: ProgramTx): string =>
  `${m.trace} of 64 calls, depth ${m.depth ?? "?"} of 5, ${m.accounts} of 64 accounts, ${m.signatures} signatures, ${m.wireBytes} bytes as a version ${m.version === 1 ? "1 transaction (of 4,096)" : `${m.version} transaction`}, ${(m.computeUnits ?? 0).toLocaleString("en")} CU, ${(m.loadedAccountsData / 1024 / 1024).toFixed(2)} MiB of account data, heap ${m.heapBytes ?? "?"} of 32,768 bytes`;

/** A landed program transaction: what the checks read. */
interface Landed {
  landed: LandedTransaction;
  m: ProgramTx;
  logs: string[];
  /** DLMM Pro's events, in order. */
  events: DlmmEvent[];
}

/** DLMM Pro's events of a landed transaction of any version. */
function eventsOf(dl: Dlmm, landed: LandedTransaction): DlmmEvent[] {
  const view = landedView(landed);
  const tag = Buffer.from("e445a52e51cb9a1d", "hex");
  const out: DlmmEvent[] = [];
  for (const ix of view.inner) {
    if (!view.keys[ix.programIdIndex]?.equals(DLMM_PRO_PROGRAM_ID)) continue;
    if (ix.data.length < 16 || !ix.data.subarray(0, 8).equals(tag)) continue;
    const event = dl.client.program.coder.events.decode(
      ix.data.subarray(8).toString("base64")
    );
    if (event) out.push(event as DlmmEvent);
  }
  return out;
}

const eventNamed = (events: DlmmEvent[], name: string): DlmmEvent[] =>
  events.filter((e) => e.name.toLowerCase() === name.toLowerCase());

/**
 * Sends the program's instructions as Bench sends its pull: a version 1
 * transaction, every account inline, the budget in the message (1.4 million
 * CU so the measure shows what it takes; Bench's 8 MiB of account data). An
 * RPC that doesn't take version 1 stops the run: the record shows Bench's
 * own format or nothing.
 */
async function sendProgramTx(
  world: World,
  instructions: TransactionInstruction[],
  signers: Keypair[],
  label: string
): Promise<Landed> {
  const payer = signers[0];
  const v1 = await sendV1({
    rpcUrl: RPC_URL,
    payer,
    signers: signers.slice(1),
    instructions,
    computeUnitLimit: 1_400_000,
    loadedAccountsDataSizeLimit: BENCH_LOADED_DATA,
  });
  let landed: LandedTransaction;
  if (v1.status === "landed") {
    landed = v1.landed;
  } else if (v1.status === "unsupported") {
    throw new Error(
      `${label}: this RPC doesn't take version 1 transactions (${v1.detail})`
    );
  } else {
    const logs = v1.logs
      .filter((l) => /Error|error|failed|exceeded/i.test(l))
      .slice(-4)
      .join(" | ");
    throw new Error(
      `${label}: ${v1.stage}: ${JSON.stringify(v1.err)}${logs ? ` ${logs}` : ""}`
    );
  }
  const measures = await measureTransaction(world.connection, landed);
  const logs = landedLogs(landed);
  const heap = logs
    .map((l) => /heap used (\d+) of 32768 bytes/.exec(l))
    .filter(Boolean)
    .map((m) => Number(m![1]));
  console.log(
    `         ${label}: ${measures.wireBytes} bytes, ${measures.computeUnits} CU`
  );
  return {
    landed,
    logs,
    events: eventsOf(world.dl, landed),
    m: {
      signature: landedView(landed).signatures[0],
      version: measures.version,
      trace: measures.traceWithoutComputeBudget,
      depth: measures.maxStackHeight,
      accounts: measures.accounts,
      signatures: measures.signatures,
      wireBytes: measures.wireBytes,
      computeUnits: measures.computeUnits,
      loadedAccountsData: measures.loadedAccountsDataSize,
      heapBytes: heap.length ? Math.max(...heap) : null,
      feeLamports: landedFee(landed),
    },
  };
}

const landedLogs = (landed: LandedTransaction): string[] =>
  isLandedV1(landed)
    ? landed.meta.logMessages
    : (landed.meta?.logMessages ?? []);
const landedFee = (landed: LandedTransaction): number =>
  isLandedV1(landed) ? landed.meta.fee : (landed.meta?.fee ?? 0);

/** The fits-everything check on a measured transaction, for the record. */
const fits = (m: ProgramTx): boolean =>
  m.trace <= LIMITS.trace &&
  (m.depth ?? 99) <= LIMITS.stackHeight &&
  m.accounts <= LIMITS.accounts &&
  m.wireBytes <= (m.version === 1 ? LIMITS.v1Bytes : LIMITS.legacyBytes) &&
  (m.computeUnits ?? Infinity) <= LIMITS.computeUnits;

/**
 * A test token as Bench's program would hold it before the launch: the mint
 * (6 decimals, no freeze authority, mint authority revoked), the supply in the
 * program's vault, and the trusted sale's SOL in its sale vault.
 */
async function setUpToken(
  world: World,
  label: string,
  owner: Keypair,
  kind: PoolKind,
  config: PublicKey | null,
  nftKeypair: Keypair | null
): Promise<Token> {
  const { dl, w, connection } = world;
  const t = world.template;
  const mint = Keypair.generate();
  const program = programId();
  const a = spikeAddresses(program, mint.publicKey, owner.publicKey);
  const presale = world.sol(10);
  if (!world.owners.includes(owner)) world.owners.push(owner);
  const rent0 = BigInt(await connection.getMinimumBalanceForRentExemption(0));
  const mintRent =
    await connection.getMinimumBalanceForRentExemption(MINT_SIZE);
  await fund(world, owner.publicKey, world.sol(0.05), `${label}: owner`);
  await sendIxs(
    dl.ctx,
    [
      SystemProgram.createAccount({
        fromPubkey: w.payer.publicKey,
        newAccountPubkey: mint.publicKey,
        lamports: mintRent,
        space: MINT_SIZE,
        programId: TOKEN_PROGRAM_ID,
      }),
      createInitializeMint2Instruction(
        mint.publicKey,
        6,
        w.payer.publicKey,
        null
      ),
      spikeInstruction(
        "set_up",
        {
          payer: w.payer.publicKey,
          owner: owner.publicKey,
          mint: mint.publicKey,
          token_state: a.tokenState,
          token_vault: a.tokenVault,
          sale_vault: a.saleVault,
          token_program: TOKEN_PROGRAM_ID,
          system_program: SystemProgram.programId,
        },
        Buffer.alloc(0)
      ),
      createMintToInstruction(
        mint.publicKey,
        a.tokenVault,
        w.payer.publicKey,
        t.supply
      ),
      createSetAuthorityInstruction(
        mint.publicKey,
        w.payer.publicKey,
        AuthorityType.MintTokens,
        null
      ),
      SystemProgram.transfer({
        fromPubkey: w.payer.publicKey,
        toPubkey: a.saleVault,
        lamports: presale + rent0,
      }),
    ],
    [w.payer, mint, owner],
    `${label}: set up the test token`
  );
  const pool =
    kind === PoolKind.LaunchPool
      ? deriveLaunchPool(mint.publicKey, NATIVE_MINT)
      : derivePool(config!, mint.publicKey, NATIVE_MINT);
  const [lower, upper] = tickArraysForTickIds(
    pool,
    [t.floorTick, t.topTick],
    t.tickSpacing
  );
  const nftMint = nftKeypair?.publicKey ?? a.positionNftMint;
  const { position, nftAccount } = positionAccounts(nftMint, a.tokenState);
  const token: Token = {
    label,
    owner,
    mint: mint.publicKey,
    a,
    presale,
    kind,
    config: config ?? DLMM_PRO_PROGRAM_ID,
    pool,
    oracle: deriveOracle(pool),
    reserveX: deriveReserve(mint.publicKey, pool),
    reserveY: deriveReserve(NATIVE_MINT, pool),
    lower,
    upper,
    nftMint,
    position,
    nftAccount,
    bench: {
      mint: mint.publicKey,
      address: pool,
      template: t,
      nft: nftMint,
      mainRange: { tickLowerId: t.floorTick, tickUpperId: t.topTick },
      floorRange: {
        tickLowerId: t.floorTick - t.tickSpacing,
        tickUpperId: t.floorTick,
      },
      ownerTokenX: a.tokenVault,
      ownerWsol: a.pullWsol,
    },
    passkey: null,
  };
  world.launched.push(token);
  return token;
}

/** The launch instruction for one stage. */
function launchInstruction(
  world: World,
  token: Token,
  stage: LaunchStage,
  nftKeypair: Keypair | null
): TransactionInstruction {
  const t = world.template;
  const params = benchLikePoolParameters(t, {
    closedTo: token.a.tokenState,
  });
  const poolParameters = world.dl.client.program.coder.types.encode(
    "initializePoolWithDynamicParameters",
    params
  );
  return spikeInstruction(
    "launch",
    {
      payer: world.w.payer.publicKey,
      token_state: token.a.tokenState,
      launch_record: token.a.launchRecord,
      mint: token.mint,
      wsol_mint: NATIVE_MINT,
      token_vault: token.a.tokenVault,
      sale_vault: token.a.saleVault,
      payout_vault: token.a.payoutVault,
      launch_payer: token.a.launchPayer,
      launch_wsol: token.a.launchWsol,
      launch_tokens: token.a.launchTokens,
      pool_creator: token.a.poolCreator,
      config: token.config,
      position_nft_mint: token.nftMint,
      position_nft_account: token.nftAccount,
      position: token.position,
      pool: token.pool,
      oracle: token.oracle,
      reserve_x: token.reserveX,
      reserve_y: token.reserveY,
      tick_array_lower: token.lower,
      tick_array_upper: token.upper,
      pool_authority: POOL_AUTHORITY,
      event_authority: EVENT_AUTHORITY,
      dlmm_program: DLMM_PRO_PROGRAM_ID,
      memo_program: MEMO_PROGRAM,
      token_program: TOKEN_PROGRAM_ID,
      token_2022_program: TOKEN_2022_PROGRAM_ID,
      associated_token_program: ASSOCIATED_TOKEN_PROGRAM_ID,
      system_program: SystemProgram.programId,
    },
    launchArgs({
      stage,
      kind: token.kind,
      rentBudget: stage === LaunchStage.FillAndBuy ? 0n : RENT_BUDGET,
      presaleTotal: token.presale,
      poolParameters,
      tickLower: t.floorTick,
      tickUpper: t.topTick,
      orderLamports: world.sol(0.001),
    }),
    {
      signers: nftKeypair ? ["position_nft_mint"] : [],
      // The sale's buy goes up from the floor: the arrays with liquidity, in that order.
      remaining:
        stage === LaunchStage.CreatePool
          ? []
          : [
              { pubkey: token.lower, isSigner: false, isWritable: true },
              { pubkey: token.upper, isSigner: false, isWritable: true },
            ],
    }
  );
}

/** Launches through the program: one instruction, or the two stages. */
async function launchToken(
  world: World,
  token: Token,
  stages: "one" | "two",
  nftKeypair: Keypair | null
): Promise<(Landed & { instructions: TransactionInstruction[] })[]> {
  const plan: [LaunchStage, string][] =
    stages === "one"
      ? [[LaunchStage.All, "launch, one instruction"]]
      : [
          [LaunchStage.CreatePool, "launch 1 of 2: pool and position"],
          [LaunchStage.FillAndBuy, "launch 2 of 2: supply and the sale's buy"],
        ];
  const out = [];
  for (const [stage, what] of plan) {
    out.push(
      await launchStage(
        world,
        token,
        stage,
        stage === LaunchStage.FillAndBuy ? null : nftKeypair,
        what
      )
    );
  }
  return out;
}

/** One stage of the launch, sent and measured. */
async function launchStage(
  world: World,
  token: Token,
  stage: LaunchStage,
  nftKeypair: Keypair | null,
  what: string
): Promise<Landed & { instructions: TransactionInstruction[] }> {
  const instructions = [launchInstruction(world, token, stage, nftKeypair)];
  const landed = await sendProgramTx(
    world,
    instructions,
    [world.w.payer, ...(nftKeypair ? [nftKeypair] : [])],
    `${token.label}: ${what}`
  );
  return { ...landed, instructions };
}

/** The accounts the program's pool instructions share (claim, pull, rescue). */
function poolAccounts(token: Token): Record<string, PublicKey> {
  return {
    token_state: token.a.tokenState,
    launch_record: token.a.launchRecord,
    mint: token.mint,
    wsol_mint: NATIVE_MINT,
    token_vault: token.a.tokenVault,
    sale_vault: token.a.saleVault,
    pull_wsol: token.a.pullWsol,
    bench_fees: token.a.benchFees,
    pool: token.pool,
    pool_authority: POOL_AUTHORITY,
    oracle: token.oracle,
    reserve_x: token.reserveX,
    reserve_y: token.reserveY,
    position: token.position,
    position_nft_account: token.nftAccount,
    tick_array_lower: token.lower,
    tick_array_upper: token.upper,
    event_authority: EVENT_AUTHORITY,
    dlmm_program: DLMM_PRO_PROGRAM_ID,
    memo_program: MEMO_PROGRAM,
    token_program: TOKEN_PROGRAM_ID,
    token_2022_program: TOKEN_2022_PROGRAM_ID,
    associated_token_program: ASSOCIATED_TOKEN_PROGRAM_ID,
    system_program: SystemProgram.programId,
    instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
  };
}

function claimInstruction(world: World, token: Token): TransactionInstruction {
  return spikeInstruction(
    "claim_fees",
    {
      ...poolAccounts(token),
      payer: world.w.payer.publicKey,
      owner: token.owner.publicKey,
    },
    Buffer.alloc(0)
  );
}

function rescueInstruction(world: World, token: Token): TransactionInstruction {
  return spikeInstruction(
    "rescue",
    { ...poolAccounts(token), payer: world.w.payer.publicKey },
    Buffer.alloc(0)
  );
}

/** The owner's first pull key: a software passkey, proven by its own assertion. */
async function registerPullKey(world: World, token: Token): Promise<void> {
  const { w, connection } = world;
  const passkey = new SoftwarePasskey();
  const program = programId();
  // The cluster's own clock: the local copy's may have been moved forward.
  const now = BigInt(
    (await readClock(connection, "confirmed")).timestamp.toString()
  );
  const expiresAt = now + 240n;
  const challenge = pullKeyChallenge(
    program,
    token.owner.publicKey,
    passkey.publicKey,
    expiresAt
  );
  const proof = passkey.assert(challenge);
  await sendIxs(
    world.dl.ctx,
    [
      secp256r1Instruction({
        publicKey: passkey.publicKey,
        signature: proof.signature,
        message: signedMessage(proof),
      }),
      spikeInstruction(
        "register_pull_key",
        {
          payer: w.payer.publicKey,
          owner: token.owner.publicKey,
          pull_keys: token.a.pullKeys,
          instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
          system_program: SystemProgram.programId,
        },
        registerPullKeyArgs(
          passkey.publicKey,
          expiresAt,
          clientDataFor(proof.clientDataJSON, challenge)
        )
      ),
    ],
    [w.payer, token.owner],
    `${token.label}: register the owner's pull key`
  );
  token.passkey = passkey;
}

/**
 * The pull as Bench would send it: the passkey's secp256r1 instruction, the
 * program's pull, and a stand-in for the Jito tip (a small transfer naming
 * Jito's marker account).
 */
async function pullInstructions(
  world: World,
  token: Token,
  orderNft: Keypair | null
): Promise<TransactionInstruction[]> {
  const { connection, w } = world;
  if (!token.passkey) throw new Error(`${token.label}: no pull key`);
  const program = programId();
  const keys = await connection.getAccountInfo(token.a.pullKeys, "confirmed");
  // PullKeys: discriminator 8, owner 32, keys 4 x 33, key_count 1, then the counter.
  const counter = keys!.data.readBigUInt64LE(8 + 32 + 132 + 1);
  // The cluster's own clock: the local copy's may have been moved forward.
  const now = BigInt(
    (await readClock(connection, "confirmed")).timestamp.toString()
  );
  const expiresAt = now + 240n;
  const challenge = pullChallenge(program, token.mint, counter, expiresAt);
  const approval = token.passkey.assert(challenge);
  const nftMint = orderNft?.publicKey ?? token.a.orderNftMint;
  const order = orderAccounts(nftMint, token.a.tokenState);
  const tip = SystemProgram.transfer({
    fromPubkey: w.payer.publicKey,
    toPubkey: w.outsider.publicKey,
    lamports: 1_000,
  });
  tip.keys.push({ pubkey: JITO_MARKER, isSigner: false, isWritable: false });
  return [
    secp256r1Instruction({
      publicKey: token.passkey.publicKey,
      signature: approval.signature,
      message: signedMessage(approval),
    }),
    spikeInstruction(
      "pull",
      {
        ...poolAccounts(token),
        payer: w.payer.publicKey,
        owner: token.owner.publicKey,
        pull_keys: token.a.pullKeys,
        order_nft_mint: nftMint,
        order_nft_account: order.nftAccount,
        limit_order: order.limitOrder,
      },
      pullArgs(expiresAt, clientDataFor(approval.clientDataJSON, challenge)),
      { signers: orderNft ? ["order_nft_mint"] : [] }
    ),
    tip,
  ];
}

/** The heap and the program's own log lines of a transaction, for the record. */
const programLog = (sent: Sent, word: string): string =>
  sent.logs.filter((l) => l.includes(word)).join(" | ");

/** A member's trade through the SDK, naming a referral account or none. */
async function tradeVia(
  world: World,
  token: Token,
  trader: Keypair,
  side: "buy" | "sell",
  amount: bigint,
  referral: PublicKey | null,
  label: string
): Promise<Sent> {
  const { dl } = world;
  const swapForY = side === "sell";
  const { quote, tickArrays, tickArrayBitmapExtension } =
    await dl.client.pool.quoteExactIn({
      pool: token.pool,
      inputAmount: bn(amount),
      swapForY,
      swapper: trader.publicKey,
      maxTickArrays: 10,
    });
  const { tx } = await dl.client.pool.swap({
    pool: token.pool,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    user: trader.publicKey,
    swapForY,
    tickArrays,
    tickArrayBitmapExtension,
    referral,
    parameters: {
      inputAmount: bn(amount),
      minimumOutputAmount: quote.transferFeeExcludedOutAmount,
    },
  });
  return sendIxs(dl.ctx, tx.instructions, [dl.ctx.payer, trader], label);
}

/** Simulates instructions and says how they were refused, or that they weren't. */
async function refusedWith(
  world: World,
  instructions: TransactionInstruction[],
  signers: Keypair[]
): Promise<{ refused: boolean; code: number | null; detail: string }> {
  const sim = await simulateIxs(world.connection, instructions, signers);
  return sim.err
    ? {
        refused: true,
        code: programErrorCode(sim.err),
        detail: `refused, ${refusal(sim)}`,
      }
    : { refused: false, code: null, detail: "accepted" };
}

/**
 * Test only: takes everything out of a test pool through the program (its
 * fees first) to its admin, and Bench's test fees with it.
 */
async function rescueToken(
  world: World,
  token: Token,
  why: string
): Promise<void> {
  world.launched = world.launched.filter((t) => t !== token);
  try {
    const exists = await world.connection.getAccountInfo(
      token.a.launchRecord,
      "confirmed"
    );
    if (!exists) return;
    const rescued = await sendProgramTx(
      world,
      [rescueInstruction(world, token)],
      [world.w.payer],
      `${token.label}: rescue`
    );
    world.report.info(
      "rescue",
      `${token.label}: the pool was emptied through the program's rescue`,
      `${why} (${link(world, rescued.m.signature)})`
    );
  } catch (e) {
    world.report.info(
      "rescue",
      `${token.label}: rescue failed`,
      scrub(errorSummary(e))
    );
  }
}

/** A transaction for the record: a Solscan link on devnet, its signature on the fork. */
const link = (world: World, signature: string): string =>
  world.cluster === "devnet" ? solscanTx(signature) : signature;

/** The referral account trades name: Bench's treasury stand-in's wrapped-SOL account. */
async function referralAccount(world: World): Promise<PublicKey> {
  const { dl, treasury } = world;
  const account = getAssociatedTokenAddressSync(
    NATIVE_MINT,
    treasury.publicKey
  );
  await sendIxs(
    dl.ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        dl.ctx.payer.publicKey,
        account,
        treasury.publicKey,
        NATIVE_MINT
      ),
    ],
    [dl.ctx.payer],
    "the treasury stand-in's wrapped-SOL account (the referral account)"
  );
  return account;
}

/**
 * Trades on a launched token: buys worth `buySol` SOL of Bench's sizes in
 * five parts and one small sale, the first buy and the sale naming Bench's
 * referral account. Checks that the referral account got exactly the host
 * fee of each named trade, and what share of the fee that is.
 */
async function trades(
  world: World,
  token: Token,
  item: string,
  buySol: number,
  protocolShareBps: number
): Promise<void> {
  const { dl, w, report } = world;
  await fund(
    world,
    w.holder.publicKey,
    world.sol(buySol * 1.02 + 0.1),
    `${item}: holder`
  );
  const referral = await referralAccount(world);
  let hostFees = 0n;
  let named = 0;
  const parts = 5;
  const shares: string[] = [];
  for (let i = 0; i < parts; i++) {
    const withReferral = i === 0;
    const before = await tokenAmount(dl, referral);
    const sent = await tradeVia(
      world,
      token,
      w.holder,
      "buy",
      world.sol(buySol / parts),
      withReferral ? referral : null,
      `${item}: a holder buys ${buySol / parts} SOL worth${withReferral ? ", naming Bench's referral account" : ""}`
    );
    const swap = eventNamed(dlmmEventsOfSent(dl, sent), "evtSwap")[0]?.data;
    if (withReferral && swap) {
      const got = (await tokenAmount(dl, referral)) - before;
      hostFees += BigInt(swap.hostFee.toString());
      named++;
      const fee =
        BigInt(swap.mmFee.toString()) +
        BigInt(swap.protocolFee.toString()) +
        BigInt(swap.hostFee.toString()) +
        BigInt(swap.partnerFee.toString());
      const cut =
        BigInt(swap.protocolFee.toString()) +
        BigInt(swap.hostFee.toString()) +
        BigInt(swap.partnerFee.toString());
      shares.push(
        `fee ${fee}: LPs ${swap.mmFee}, Meteora ${swap.protocolFee}, referral ${swap.hostFee}, partner ${swap.partnerFee}`
      );
      report.check(
        item,
        `${item}: a buy naming Bench's referral account pays it the host fee`,
        got === BigInt(swap.hostFee.toString()) && got > 0n,
        `the account got ${got} lamports, the swap's host fee was ${swap.hostFee}`
      );
      report.check(
        item,
        `${item}: the referral's share is 20% of Meteora's cut, and Meteora's cut is ${protocolShareBps / 100}% of the fee`,
        near(BigInt(swap.hostFee.toString()) * 10_000n, cut * 2_000n, cut) &&
          near(cut * 10_000n, fee * BigInt(protocolShareBps), fee),
        shares[shares.length - 1]
      );
    }
  }
  const before = await tokenAmount(dl, referral);
  const sale = await tradeVia(
    world,
    token,
    w.holder,
    "sell",
    1_000n * 1_000_000n,
    referral,
    `${item}: a holder sells 1,000 tokens, naming Bench's referral account`
  );
  const swap = eventNamed(dlmmEventsOfSent(dl, sale), "evtSwap")[0]?.data;
  const got = (await tokenAmount(dl, referral)) - before;
  report.check(
    item,
    `${item}: a sale naming Bench's referral account pays it the host fee too`,
    !!swap && got === BigInt(swap.hostFee.toString()) && got > 0n,
    `the account got ${got} lamports, the swap's host fee was ${swap?.hostFee}`
  );
  world.rows[`${item}Fees`] = { named, hostFees: hostFees.toString(), shares };
}

/** Two amounts agree within the rounding of the integer split (`scale` units of slack per 10,000). */
const near = (a: bigint, b: bigint, scale: bigint): boolean => {
  const diff = a > b ? a - b : b - a;
  return diff <= 10_000n + scale / 1_000n;
};

/** DLMM Pro's events of a wallet transaction sent with `sendIxs`. */
const dlmmEventsOfSent = (dl: Dlmm, sent: Sent): DlmmEvent[] =>
  dlmmEvents(dl, sent);

// -------------------------------------------------------------- scenario L

/**
 * The launch pool, driven by the program: nobody else can create it first
 * (L0), the launch in one instruction (L1) and what it left (L2), trading
 * with Bench's referral (T1), nobody else can create it again or put
 * liquidity or orders in (L3, L4), the fee claim (C1), and two pulls (P1, P2).
 */
async function scenarioL(world: World): Promise<void> {
  const item = "L";
  const { dl, w, report, connection } = world;
  const t = world.template;
  // A fresh owner: the program keys a token's state by its owner, so a rerun
  // on devnet's deployment needs a new one.
  const token = await setUpToken(
    world,
    "L",
    Keypair.generate(),
    PoolKind.LaunchPool,
    null,
    null
  );
  world.current = token;

  // L0. Before the launch: an outsider (with SOL for the rent) tries to create the pool.
  await fund(
    world,
    w.outsider.publicKey,
    atLeast(world.sol(1), 60_000_000n),
    "L0: outsider"
  );
  const outsiderWsol = await createWsolAccount(
    dl,
    w.outsider,
    1_000n,
    "L0: the outsider's wrapped SOL"
  );
  const outsiderTokens = getAssociatedTokenAddressSync(
    token.mint,
    w.outsider.publicKey
  );
  await sendIxs(
    dl.ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        w.payer.publicKey,
        outsiderTokens,
        w.outsider.publicKey,
        token.mint
      ),
    ],
    [w.payer],
    "L0: the outsider's empty token account"
  );
  const parameters = benchLikePoolParameters(t, {
    closedTo: token.a.tokenState,
  });
  const outsiderCreate = async (userTokenX: PublicKey) =>
    (
      await dl.client.pool.initializeLaunchPool({
        tokenXMint: token.mint,
        tokenYMint: NATIVE_MINT,
        creator: w.outsider.publicKey,
        payer: w.outsider.publicKey,
        parameters,
        userTokenX,
        userTokenY: outsiderWsol,
      })
    ).tx.instructions;
  const empty = await refusedWith(world, await outsiderCreate(outsiderTokens), [
    w.payer,
    w.outsider,
  ]);
  report.check(
    item,
    "L0: before the launch, an outsider can't create the pool with an empty token account",
    empty.refused && empty.code === 6007,
    empty.detail
  );
  const vault = await refusedWith(
    world,
    await outsiderCreate(token.a.tokenVault),
    [w.payer, w.outsider]
  );
  report.check(
    item,
    "L0: nor by naming the program's vault, which holds the supply",
    vault.refused && vault.code === 2015,
    vault.detail
  );

  // L1. The launch: one instruction.
  const payerBefore = BigInt(await connection.getBalance(w.payer.publicKey));
  const [launch] = await launchToken(world, token, "one", null);
  const payerAfter = BigInt(await connection.getBalance(w.payer.publicKey));
  report.check(
    item,
    "L1: the program launches in one instruction: the closed pool, the position, the whole supply and the sale's buy",
    fits(launch.m),
    `${txLine(launch.m)} (${link(world, launch.m.signature)})`,
    launch.m
  );
  world.rows.launchOne = launch.m;
  report.measure(
    item,
    "L1: what the launch cost the payer",
    `${payerBefore - payerAfter} lamports: the fee ${launch.m.feeLamports}, the rest is rent of the accounts that stay (DLMM Pro's pool, oracle, reserves, position, tick arrays; the program's record and payout vault)`,
    { lamports: (payerBefore - payerAfter).toString() }
  );
  report.info(
    item,
    "L1: the program's log",
    programLog2(launch.logs, "sale bought") || "(no line)"
  );

  // L2. What the launch left.
  await checkLaunched(world, item, token, launch);
  checkSdk(
    world,
    "L1",
    "launch",
    launch,
    await expectedLaunch(world, token, world.template.supply)
  );

  // T1. Trading, with Bench's referral.
  await trades(world, token, "T1", 1_000, 2_000);

  // L3. Nobody can create the same pool again.
  const holderTokens = getAssociatedTokenAddressSync(
    token.mint,
    w.holder.publicKey
  );
  const holderWsol = await createWsolAccount(
    dl,
    w.holder,
    1_000n,
    "L3: the holder's wrapped SOL"
  );
  const again = await refusedWith(
    world,
    (
      await dl.client.pool.initializeLaunchPool({
        tokenXMint: token.mint,
        tokenYMint: NATIVE_MINT,
        creator: w.holder.publicKey,
        payer: w.holder.publicKey,
        parameters,
        userTokenX: holderTokens,
        userTokenY: holderWsol,
      })
    ).tx.instructions,
    [w.payer, w.holder]
  );
  report.check(
    item,
    "L3: a holder, who now holds both tokens, can't create the token's launch pool again (the System program: the address is in use)",
    again.refused && again.code === 0,
    again.detail
  );

  // L4. Nobody else can put liquidity or orders in.
  await outsidersRefused(world, item, token, holderTokens);

  // C1. The fee claim.
  await claimFees(world, "C1", token);

  // P1. The pull, right after the claim: its own claim finds nothing.
  await registerPullKey(world, token);
  await pullOnce(world, "P1", token, null, false);
  await afterThePull(world, "P1", token);
  // P2. New buys, then a second pull with fees to claim.
  await fund(world, w.holder.publicKey, world.sol(102), "P2: holder");
  await tradeVia(
    world,
    token,
    w.holder,
    "buy",
    world.sol(100),
    null,
    "P2: a holder buys 100 SOL worth after the pull"
  );
  await pullOnce(world, "P2", token, null, true);
  await afterThePull(world, "P2", token);

  // P3. Another pull right away, nothing traded since: the price is on the
  // floor already, so the program only claims and pays out.
  const before3 = await positionSlots(dl, token.nftMint);
  const p3 = await pullOnce(world, "P3", token, null, false);
  const after3 = await positionSlots(dl, token.nftMint);
  const log3 = programLog2(p3.logs, "pulled:");
  report.check(
    "P3",
    "P3: on the floor already, the pull only claims and pays: nothing taken out, sold or put back",
    /at the floor already true/.test(log3) &&
      before3.slots[0].unlockedLiquidity.eq(
        after3.slots[0].unlockedLiquidity
      ) &&
      eventNamed(p3.events, "evtRemoveLiquidity").length === 0 &&
      eventNamed(p3.events, "evtSwap").length === 0,
    `${log3}; the position's liquidity ${before3.slots[0].unlockedLiquidity} before, ${after3.slots[0].unlockedLiquidity} after`
  );

  // P4. A tiny buy, then a pull: the position frees less SOL than the buy
  // order needs, so Bench's payer lends the rest within the pull.
  await tradeVia(
    world,
    token,
    w.holder,
    "buy",
    world.sol(0.0005),
    null,
    "P4: a holder buys 0.0005 SOL worth after the pulls"
  );
  const p4 = await pullOnce(world, "P4", token, null, true);
  // Read from the transaction's own calls, not the program's log: a cluster
  // keeps 10 KB of a transaction's log, and this pull's runs longer on devnet.
  const view4 = landedView(p4.landed);
  const lent4 = view4.inner
    .filter(
      (ix) =>
        ix.stackHeight === 2 &&
        !!view4.keys[ix.programIdIndex]?.equals(SystemProgram.programId) &&
        ix.data.length >= 12 &&
        ix.data.readUInt32LE(0) === 2 &&
        !!view4.keys[ix.accounts[0]]?.equals(w.payer.publicKey) &&
        !!view4.keys[ix.accounts[1]]?.equals(token.a.pullWsol)
    )
    .reduce((sum, ix) => sum + ix.data.readBigUInt64LE(4), 0n);
  const log4 = programLog2(p4.logs, "pulled:");
  report.check(
    "P4",
    "P4: after a tiny buy the payer lends what the buy order lacks (and, as above, pays only the fee and the tip: the loan came back)",
    lent4 > 0n,
    `the program moved ${lent4} lamports from Bench's payer into the pull's wrapped SOL for the order; ${log4 || "the program's last log line was cut off by the cluster's 10 KB log limit"}`
  );
  await afterThePull(world, "P4", token);
  world.current = null;
  world.rows.tokenL = {
    mint: token.mint.toBase58(),
    pool: token.pool.toBase58(),
  };
}

const programLog2 = (logs: string[], word: string): string =>
  logs.filter((l) => l.includes(word)).join(" | ");

/** What a launch must leave: the rule, the pool type, the position, the vaults, nothing lent left behind. */
async function checkLaunched(
  world: World,
  item: string,
  token: Token,
  launch: Landed
): Promise<void> {
  const { dl, report, connection } = world;
  const t = world.template;
  const rule = await accessRule(dl, token.bench);
  const target = big(closedPoolTarget(t));
  report.check(
    item,
    `${item}: the pool is closed to everyone but the program's token state, until a swap reaches the top of the range`,
    !!rule &&
      !!rule.mayAdd?.equals(token.a.tokenState) &&
      !!rule.mayRemove?.equals(token.a.tokenState) &&
      rule.maySwap === null &&
      !rule.reached &&
      rule.targetIncreaseBps === target,
    rule
      ? `may add: ${rule.mayAdd?.toBase58()}, may withdraw: ${rule.mayRemove?.toBase58()}, swaps open to all: ${rule.maySwap === null}, target ${rule.targetIncreaseBps} bps of the floor's sqrt price (the top's: ${target}), reached: ${rule.reached}`
      : "no access rule"
  );
  const pool = await dl.client.state.fetchPool(token.pool);
  // The program's floor check reads the price's bytes itself: while the price
  // is off the floor (after the sale's buy) they differ from the floor's
  // beside them, so a read off by one field would show here.
  const raw = (await connection.getAccountInfo(token.pool, "confirmed"))!.data;
  const u128At = (o: number) =>
    raw.readBigUInt64LE(o) + (raw.readBigUInt64LE(o + 8) << 64n);
  report.check(
    item,
    `${item}: the price's bytes the program reads (360 to 376) are the price the SDK decodes, and differ from the floor's beside them (344)`,
    u128At(360) === big(pool.sqrtPrice) &&
      u128At(344) === big(pool.initSqrtPrice) &&
      u128At(360) !== u128At(344),
    `bytes 360: ${u128At(360)} (the SDK's price ${pool.sqrtPrice}); bytes 344: ${u128At(344)} (the SDK's floor ${pool.initSqrtPrice})`
  );
  const expectedType =
    token.kind === PoolKind.LaunchPool ? PoolType.LaunchPool : PoolType.Dynamic;
  report.check(
    item,
    `${item}: the pool is a ${token.kind === PoolKind.LaunchPool ? "launch pool" : "pool from Bench's config"}`,
    pool.poolType === expectedType,
    `pool type ${PoolType[pool.poolType]}`
  );
  const { slots } = await positionSlots(dl, token.nftMint);
  const main = slots[0];
  report.check(
    item,
    `${item}: the program's position holds the supply in one range, from the floor to the top`,
    slots.length === 1 &&
      main.tickLowerId === t.floorTick &&
      main.tickUpperId === t.topTick &&
      !main.unlockedLiquidity.isZero(),
    `${slots.length} slot(s); slot 0 from ${main?.tickLowerId} to ${main?.tickUpperId}`
  );
  const nftAccount = await connection.getParsedAccountInfo(
    token.nftAccount,
    "confirmed"
  );
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parsed = (nftAccount.value?.data as any)?.parsed?.info;
  report.check(
    item,
    `${item}: the position's NFT belongs to the program's token state`,
    parsed?.owner === token.a.tokenState.toBase58() &&
      parsed?.tokenAmount?.amount === "1",
    `owner ${parsed?.owner}, amount ${parsed?.tokenAmount?.amount}`
  );
  const vault = await tokenAmount(dl, token.a.tokenVault);
  const payout = await tokenAmount(dl, token.a.payoutVault);
  const swap = eventNamed(launch.events, "evtSwap")[0]?.data;
  report.check(
    item,
    `${item}: the sale's buy spent the whole sale and its tokens are in the payout vault`,
    vault <= 1_000n &&
      payout > 0n &&
      !!swap &&
      BigInt(swap.amountOut.toString()) === payout,
    `vault ${vault}, payout vault ${payout} tokens (base units), the swap took ${swap?.amountIn} lamports and gave ${swap?.amountOut}; the price after it is ${timesFloor(pool.sqrtPrice, t.floorSqrtPrice).toFixed(4)} times the floor`
  );
  const lent = [token.a.launchPayer, token.a.launchWsol, token.a.launchTokens];
  const left = await Promise.all(
    lent.map((a) => connection.getBalance(a, "confirmed"))
  );
  report.check(
    item,
    `${item}: nothing is left at the launch's own temporary addresses`,
    left.every((l) => l === 0),
    `launch payer ${left[0]}, launch wrapped SOL ${left[1]}, proof account ${left[2]} lamports`
  );
}

/** Outsiders' liquidity, an outsider's buy order and a holder's sell order are refused (simulated). */
async function outsidersRefused(
  world: World,
  item: string,
  token: Token,
  holderTokens: PublicKey,
  withSellOrder = true
): Promise<void> {
  const { dl, w, report } = world;
  const t = world.template;
  // Enough SOL that a refusal can only be the pool's rule.
  await fund(
    world,
    w.outsider.publicKey,
    atLeast(world.sol(3), 60_000_000n),
    `${item}: outsider`
  );
  const pool = await dl.client.state.fetchPool(token.pool);
  const below =
    Math.floor(pool.tickCurrentId / t.tickSpacing) * t.tickSpacing -
    4 * t.tickSpacing;
  const nft = Keypair.generate();
  const opened = await dl.client.position.openPosition({
    pool: token.pool,
    owner: w.outsider.publicKey,
    payer: w.outsider.publicKey,
    nftMint: nft.publicKey,
    tickRanges: [{ tickLowerId: below - t.tickSpacing, tickUpperId: below }],
  });
  const liquidity = await refusedWith(world, opened.tx.instructions, [
    w.payer,
    w.outsider,
    nft,
  ]);
  report.check(
    item,
    `${item}: an outsider can't open liquidity in the pool`,
    liquidity.refused && liquidity.code === 6040,
    liquidity.detail
  );
  const orderNft = Keypair.generate();
  const bid = await dl.client.limitOrder.openLimitOrder({
    pool: token.pool,
    nftMint: orderNft.publicKey,
    owner: w.outsider.publicKey,
    payer: w.outsider.publicKey,
    tokenMint: NATIVE_MINT,
    parameters: {
      isAskSide: false,
      maxAmount: bn(world.sol(1)),
      relativeTick: null,
      ticks: [{ id: below, amount: bn(world.sol(1)) }],
    },
  });
  const buyOrder = await refusedWith(world, bid.tx.instructions, [
    w.payer,
    w.outsider,
    orderNft,
  ]);
  report.check(
    item,
    `${item}: an outsider can't place a buy order`,
    buyOrder.refused && buyOrder.code === 6040,
    buyOrder.detail
  );
  // Before the supply is in, nobody but the program holds the token.
  if (!withSellOrder) return;
  const askNft = Keypair.generate();
  const above =
    Math.floor(pool.tickCurrentId / t.tickSpacing) * t.tickSpacing +
    4 * t.tickSpacing;
  const ask = await dl.client.limitOrder.openLimitOrder({
    pool: token.pool,
    nftMint: askNft.publicKey,
    owner: w.holder.publicKey,
    payer: w.holder.publicKey,
    tokenMint: token.mint,
    userToken: holderTokens,
    parameters: {
      isAskSide: true,
      maxAmount: bn(100_000_000n),
      relativeTick: null,
      ticks: [{ id: above, amount: bn(100_000_000n) }],
    },
  });
  const sellOrder = await refusedWith(world, ask.tx.instructions, [
    w.payer,
    w.holder,
    askNft,
  ]);
  report.check(
    item,
    `${item}: a holder can't place a sell order`,
    sellOrder.refused && sellOrder.code === 6040,
    sellOrder.detail
  );
}

/** The program's fee claim: half to Bench (the odd lamport to the owner), the rest to the owner. */
async function claimFees(
  world: World,
  item: string,
  token: Token
): Promise<void> {
  const { dl, w, report, connection } = world;
  const claimable = await claimableSol(dl, token.bench);
  const ownerBefore = BigInt(
    await connection.getBalance(token.owner.publicKey)
  );
  const benchBefore = BigInt(await connection.getBalance(token.a.benchFees));
  const payerBefore = BigInt(await connection.getBalance(w.payer.publicKey));
  const claim = await sendProgramTx(
    world,
    [claimInstruction(world, token)],
    [w.payer, token.owner],
    `${item}: the program claims the fees`
  );
  const owner =
    BigInt(await connection.getBalance(token.owner.publicKey)) - ownerBefore;
  const bench =
    BigInt(await connection.getBalance(token.a.benchFees)) - benchBefore;
  const payer =
    payerBefore - BigInt(await connection.getBalance(w.payer.publicKey));
  const claimed = BigInt(
    eventNamed(claim.events, "evtClaimFee")[0]?.data.amountY.toString() ?? "0"
  );
  report.check(
    item,
    `${item}: the claim fits, measured`,
    fits(claim.m),
    `${txLine(claim.m)} (${link(world, claim.m.signature)})`,
    claim.m
  );
  report.check(
    item,
    `${item}: the claim takes what the SDK says the position can claim, and splits it 50/50 (the odd lamport to the owner)`,
    claimed === claimable &&
      bench === claimed / 2n &&
      owner === claimed - claimed / 2n,
    `claimable ${claimable}, claimed ${claimed}: Bench got ${bench}, the owner ${owner} lamports`
  );
  report.check(
    item,
    `${item}: Bench's payer gets the lent rent back and pays only the fee`,
    payer === BigInt(claim.m.feeLamports),
    `the payer paid ${payer} lamports, the fee was ${claim.m.feeLamports}`
  );
  checkSdk(world, item, "fee claim", claim, await expectedClaim(world, token));
  world.rows[`${item}Claim`] = claim.m;
}

/**
 * One pull through the program, measured and checked against DLMM Pro's
 * own events: the price lands exactly on the floor, the owner gets every
 * lamport the position and the sale gave up but Bench's half of the fees,
 * the tokens are back, and Bench's payer pays nothing but the fee and the tip.
 */
async function pullOnce(
  world: World,
  item: string,
  token: Token,
  orderNft: Keypair | null,
  expectFees: boolean
): Promise<Landed> {
  const { dl, w, report, connection } = world;
  const t = world.template;
  const ownerBefore = BigInt(
    await connection.getBalance(token.owner.publicKey)
  );
  const benchBefore = BigInt(await connection.getBalance(token.a.benchFees));
  const payerBefore = BigInt(await connection.getBalance(w.payer.publicKey));
  const instructions = await pullInstructions(world, token, orderNft);
  const pulled = await sendProgramTx(
    world,
    instructions,
    [w.payer, token.owner, ...(orderNft ? [orderNft] : [])],
    `${item}: the owner pulls`
  );
  const m = pulled.m;
  report.check(
    item,
    `${item}: the pull fits one transaction, Bench's own work and the tip stand-in included`,
    fits(m),
    `${txLine(m)} (${link(world, m.signature)})`,
    m
  );
  report.measure(
    item,
    `${item}: against Bench's own budget`,
    `${(m.computeUnits ?? 0).toLocaleString("en")} CU: ${(m.computeUnits ?? 0) <= BENCH_PULL_CU ? "within" : "over"} the app's 300,000, ${(m.computeUnits ?? 0) <= BENCH_RELAY_CU ? "within" : "over"} the relay's 400,000; ${(m.loadedAccountsData / 1024 / 1024).toFixed(2)} MiB of account data, within Bench's 8 MiB (the transaction asked for no more)`
  );
  const pool = await dl.client.state.fetchPool(token.pool);
  report.check(
    item,
    `${item}: the price ends exactly on the floor`,
    pool.sqrtPrice.eq(t.floorSqrtPrice),
    `${timesFloor(pool.sqrtPrice, t.floorSqrtPrice)} times the floor`
  );
  // Nothing of the position's SOL stays in the pool: its SOL reserve holds
  // only the fees Meteora and the pool's partner haven't collected.
  const reserveY = await tokenAmount(dl, token.reserveY);
  const uncollected =
    big(pool.protocolFeeY) + big(pool.poolPartner.pendingFeeY);
  report.check(
    item,
    `${item}: no SOL of the position is left in the pool: its SOL reserve holds only Meteora's and the partner's uncollected fees`,
    reserveY >= uncollected && reserveY - uncollected <= 100n,
    `reserve ${reserveY} lamports; Meteora's fees ${pool.protocolFeeY}, the partner's ${pool.poolPartner.pendingFeeY}; the difference ${reserveY - uncollected}`
  );
  const atFloor = /at the floor already true/.test(
    programLog2(pulled.logs, "pulled:")
  );
  const ev = (name: string) =>
    eventNamed(pulled.events, name).map((e) => e.data);
  const claimed = ev("evtClaimFee").reduce(
    (s, e) => s + BigInt(e.amountY.toString()),
    0n
  );
  const removed = ev("evtRemoveLiquidity").reduce(
    (s, e) => s + BigInt(e.amountY.toString()),
    0n
  );
  const sold = ev("evtSwap").reduce(
    (s, e) => s + BigInt(e.amountOut.toString()),
    0n
  );
  const cancelEvents = ev("evtCancelLimitOrder");
  const cancelled = cancelEvents.reduce(
    (s, e) => s + BigInt(e.ownerAmountY.toString()),
    0n
  );
  const cancelFee = cancelEvents.reduce(
    (s, e) => s + BigInt(e.ownerFeeY.toString()),
    0n
  );
  const swapEvent = ev("evtSwap")[0];
  const ordered = atFloor ? 0n : world.sol(0.001);
  const owner =
    BigInt(await connection.getBalance(token.owner.publicKey)) - ownerBefore;
  const bench =
    BigInt(await connection.getBalance(token.a.benchFees)) - benchBefore;
  const payer =
    payerBefore - BigInt(await connection.getBalance(w.payer.publicKey));
  const expectedOwner =
    claimed - claimed / 2n + removed + sold - ordered + cancelled;
  report.check(
    item,
    `${item}: the owner gets everything the pull freed but Bench's half of the fees`,
    owner === expectedOwner &&
      bench === claimed / 2n &&
      (!expectFees || claimed > 0n),
    `fees ${claimed} (Bench ${bench}), from the position ${removed}, from the sale ${sold}, the order's ${ordered} and back ${cancelled} (of which the order's fee share ${cancelFee}): the owner got ${owner}, expected ${expectedOwner} lamports`
  );
  if (swapEvent) {
    report.measure(
      item,
      `${item}: the sale into the program's own buy order`,
      `${swapEvent.amountIn} tokens in, ${swapEvent.amountOut} lamports out; fees: LPs ${swapEvent.mmFee}, Meteora ${swapEvent.protocolFee}, limit order ${swapEvent.limitOrderFee}, referral ${swapEvent.hostFee}; on input ${swapEvent.feesOnInput}, in token X ${swapEvent.feesOnTokenX}`
    );
  }
  // In X2 an outsider sent each of the pull's four future addresses its
  // rent-exempt minimum first: that SOL ends with the payer, as their rent.
  const rent0 = BigInt(await connection.getMinimumBalanceForRentExemption(0));
  const sentBefore = item === "X2" ? 4n * rent0 : 0n;
  report.check(
    item,
    `${item}: Bench's payer gets all lent rent back (the buy order's too) and pays only the fee and the tip`,
    payer === BigInt(m.feeLamports) + 1_000n - sentBefore,
    `the payer paid ${payer} lamports; fee ${m.feeLamports} + tip 1,000${sentBefore ? ` - the ${sentBefore} lamports an outsider sent to the pull's four future addresses beforehand` : ""}`
  );
  const { slots } = await positionSlots(dl, token.nftMint);
  const vault = await tokenAmount(dl, token.a.tokenVault);
  report.check(
    item,
    `${item}: the tokens are back in the position, from the floor up (a few base units of rounding may stay in the vault)`,
    vault <= 1_000n &&
      !slots[0].unlockedLiquidity.isZero() &&
      slots[0].tickLowerId === t.floorTick,
    `vault ${vault}; ${programLog2(pulled.logs, "pulled:")}`
  );
  const orderNftMint = orderNft?.publicKey ?? token.a.orderNftMint;
  const order = orderAccounts(orderNftMint, token.a.tokenState);
  const gone = await Promise.all(
    [orderNftMint, order.limitOrder, order.nftAccount, token.a.pullWsol].map(
      (a) => connection.getAccountInfo(a, "confirmed")
    )
  );
  report.check(
    item,
    `${item}: the buy order, its NFT, the NFT's account and the pull's wrapped-SOL account are closed`,
    gone.every((a) => a === null),
    gone.map((a) => (a ? "left" : "closed")).join(", ")
  );
  const rule = await accessRule(dl, token.bench);
  report.check(
    item,
    `${item}: the pool is still closed`,
    !!rule && !rule.reached && !!rule.mayAdd?.equals(token.a.tokenState),
    `target reached: ${rule?.reached}`
  );
  checkSdk(
    world,
    item,
    "pull",
    pulled,
    await expectedPull(world, token, pulled, orderNftMint, atFloor)
  );
  world.rows[`${item}Pull`] = m;
  return pulled;
}

/** Right after a pull: nobody can sell into it, and the next buy starts at the floor. */
async function afterThePull(
  world: World,
  item: string,
  token: Token
): Promise<void> {
  const { dl, w, report } = world;
  const t = world.template;
  const holderTokens = await tokenAmount(
    dl,
    getAssociatedTokenAddressSync(token.mint, w.holder.publicKey)
  );
  let saleRefused = false;
  let detail = "";
  try {
    const { quote } = await dl.client.pool.quoteExactIn({
      pool: token.pool,
      inputAmount: bn(holderTokens / 10n || 1n),
      swapForY: true,
      swapper: w.holder.publicKey,
      maxTickArrays: 10,
    });
    saleRefused = quote.transferFeeExcludedOutAmount.isZero();
    detail = `the SDK's quote: ${quote.consumedInAmount} of ${holderTokens / 10n} tokens taken, ${quote.transferFeeExcludedOutAmount} lamports out`;
  } catch (e) {
    detail = `the SDK's quote failed: ${scrub(errorSummary(e)).slice(0, 120)}`;
  }
  report.check(
    item,
    `${item}: right after the pull nobody can sell into the pool (no SOL in it)`,
    saleRefused,
    detail
  );
  const { quote } = await dl.client.pool.quoteExactIn({
    pool: token.pool,
    inputAmount: bn(world.sol(0.01)),
    swapForY: false,
    swapper: w.holder.publicKey,
    maxTickArrays: 10,
  });
  const pool = await dl.client.state.fetchPool(token.pool);
  report.check(
    item,
    `${item}: the next buy starts at the floor`,
    pool.sqrtPrice.eq(t.floorSqrtPrice) && quote.amountLeft.isZero(),
    `price ${timesFloor(pool.sqrtPrice, t.floorSqrtPrice)} times the floor; a buy of 0.01 SOL gets ${quote.transferFeeExcludedOutAmount} base units`
  );
}

// ------------------------------------------------- S1: the SDK's own calls

/** The SDK's own instructions for the launch's four DLMM Pro calls, from the same inputs the program used. */
async function expectedLaunch(
  world: World,
  token: Token,
  supply: bigint
): Promise<TransactionInstruction[]> {
  const { client } = world.dl;
  const t = world.template;
  const parameters = benchLikePoolParameters(t, {
    closedTo: token.a.tokenState,
  });
  const created =
    token.kind === PoolKind.LaunchPool
      ? await client.pool.initializeLaunchPool({
          tokenXMint: token.mint,
          tokenYMint: NATIVE_MINT,
          creator: token.a.tokenState,
          payer: token.a.launchPayer,
          parameters,
          userTokenX: token.a.launchTokens,
          userTokenY: token.a.launchWsol,
        })
      : await client.pool.initializePoolWithDynamicConfig({
          config: token.config,
          poolCreatorAuthority: token.a.poolCreator,
          tokenXMint: token.mint,
          tokenYMint: NATIVE_MINT,
          creator: token.a.tokenState,
          payer: token.a.launchPayer,
          parameters,
        });
  const range = { tickLowerId: t.floorTick, tickUpperId: t.topTick };
  const opened = await client.position.openPosition({
    pool: token.pool,
    owner: token.a.tokenState,
    payer: token.a.launchPayer,
    nftMint: token.nftMint,
    tickRanges: [range],
  });
  const added = await client.position.addLiquidityImbalance({
    pool: token.pool,
    nftMint: token.nftMint,
    owner: token.a.tokenState,
    signer: token.a.tokenState,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: token.a.tokenVault,
    userTokenY: token.a.launchWsol,
    tickRanges: [range],
    parameters: {
      maxAmountX: bn(supply),
      maxAmountY: null,
      slippage: { sqrtPriceSlippage: null, minLiquidity: null },
      expectedLayoutVersion: null,
      index: 0,
    },
  });
  const bought = await client.pool.swap({
    pool: token.pool,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    user: token.a.launchPayer,
    swapForY: false,
    tickArrays: [token.lower, token.upper],
    tickArrayBitmapExtension: null,
    userTokenIn: token.a.launchWsol,
    userTokenOut: token.a.payoutVault,
    parameters: {
      inputAmount: bn(token.presale),
      minimumOutputAmount: new BN(1),
    },
  });
  return [
    ...created.tx.instructions,
    ...opened.tx.instructions,
    ...added.tx.instructions,
    ...bought.tx.instructions,
  ];
}

/** The SDK's own refresh and claim, for the program's account names. */
async function expectedClaim(
  world: World,
  token: Token
): Promise<TransactionInstruction[]> {
  const t = world.template;
  const { tx } = await world.dl.client.position.claimFee({
    pool: token.pool,
    nftMint: token.nftMint,
    owner: token.a.tokenState,
    signer: token.a.tokenState,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: token.a.tokenVault,
    userTokenY: token.a.pullWsol,
    tickRanges: [{ tickLowerId: t.floorTick, tickUpperId: t.topTick }],
    bitmap: liquidityBitmap([0]),
  });
  return tx.instructions;
}

/**
 * The SDK's own eight calls of a pull, for the amounts the program worked out
 * (read from its events and log); on the floor already, only the claim's two.
 */
async function expectedPull(
  world: World,
  token: Token,
  pulled: Landed,
  orderNftMint: PublicKey,
  atFloor: boolean
): Promise<TransactionInstruction[]> {
  if (atFloor) return expectedClaim(world, token);
  const { client } = world.dl;
  const t = world.template;
  const range = { tickLowerId: t.floorTick, tickUpperId: t.topTick };
  const sale = BigInt(
    eventNamed(pulled.events, "evtSwap")[0]?.data.amountIn.toString() ?? "0"
  );
  const deposited = BigInt(
    eventNamed(pulled.events, "evtAddLiquidity")
      .slice(-1)[0]
      ?.data.amountX.toString() ?? "0"
  );
  const back = deposited + (await tokenAmount(world.dl, token.a.tokenVault));
  const shared = {
    pool: token.pool,
    nftMint: token.nftMint,
    owner: token.a.tokenState,
    signer: token.a.tokenState,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: token.a.tokenVault,
    userTokenY: token.a.pullWsol,
  };
  const floorArray = [token.lower];
  const claim = await expectedClaim(world, token);
  const removed = await client.position.removeLiquidityByBps({
    ...shared,
    tickRanges: [range],
    parameters: {
      minAmountX: new BN(0),
      minAmountY: new BN(0),
      expectedLayoutVersion: null,
      bps: 10_000,
      bitmap: liquidityBitmap([0]),
    },
  });
  const order = await client.limitOrder.openLimitOrder({
    pool: token.pool,
    nftMint: orderNftMint,
    owner: token.a.tokenState,
    payer: world.w.payer.publicKey,
    tokenMint: NATIVE_MINT,
    userToken: token.a.pullWsol,
    tickArrays: floorArray,
    parameters: {
      isAskSide: false,
      maxAmount: bn(world.sol(0.001)),
      relativeTick: null,
      ticks: [{ id: t.floorTick, amount: bn(world.sol(0.001)) }],
    },
  });
  const sold = await client.pool.swap({
    pool: token.pool,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    user: token.a.tokenState,
    swapForY: true,
    tickArrays: floorArray,
    tickArrayBitmapExtension: null,
    userTokenIn: token.a.tokenVault,
    userTokenOut: token.a.pullWsol,
    parameters: { inputAmount: bn(sale), minimumOutputAmount: new BN(0) },
  });
  const cancelled = await client.limitOrder.cancelLimitOrder({
    pool: token.pool,
    nftMint: orderNftMint,
    owner: token.a.tokenState,
    signer: token.a.tokenState,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: token.a.tokenVault,
    userTokenY: token.a.pullWsol,
    tickIds: [t.floorTick],
    tickArrays: floorArray,
  });
  const closed = await client.limitOrder.closeLimitOrder({
    pool: token.pool,
    nftMint: orderNftMint,
    owner: token.a.tokenState,
    rentReceiver: world.w.payer.publicKey,
    tickArrays: floorArray,
  });
  const added = await client.position.addLiquidityImbalance({
    ...shared,
    tickRanges: [range],
    parameters: {
      maxAmountX: bn(back),
      maxAmountY: null,
      slippage: { sqrtPriceSlippage: null, minLiquidity: null },
      expectedLayoutVersion: null,
      index: 0,
    },
  });
  return [
    ...claim,
    ...removed.tx.instructions,
    ...order.tx.instructions,
    ...sold.tx.instructions,
    ...cancelled.tx.instructions,
    ...closed.tx.instructions,
    ...added.tx.instructions,
  ];
}

/** S1: every DLMM Pro call the program made in a transaction is the SDK's own instruction for that step. */
function checkSdk(
  world: World,
  item: string,
  what: string,
  landed: Landed,
  expected: TransactionInstruction[]
): void {
  const result = compareWithSdk(landed.landed, expected, 2);
  world.report.check(
    "S1",
    `S1: ${item}: each DLMM Pro call of the ${what} is the SDK's own instruction for that step (accounts in order, data)`,
    result.ok,
    `${result.summary}${
      result.ok
        ? ""
        : `: ${result.calls
            .filter((c) => c.status !== "match")
            .map((c) => `${c.name} ${c.status}${c.diff ? ` (${c.diff})` : ""}`)
            .join("; ")}`
    }`
  );
}

// -------------------------------------------------- scenario K: a config

/** Writes an account into the local copy (Surfpool's `surfnet_setAccount`); refused anywhere else. */
async function surfnetSetAccount(
  world: World,
  address: PublicKey,
  data: Buffer,
  owner: PublicKey
): Promise<void> {
  if (world.cluster !== "mainnet-fork")
    throw new Error("Only on the local copy");
  const lamports = await world.connection.getMinimumBalanceForRentExemption(
    data.length
  );
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "surfnet_setAccount",
      params: [
        address.toBase58(),
        {
          lamports,
          data: data.toString("hex"),
          owner: owner.toBase58(),
          executable: false,
        },
      ],
    }),
  });
  const body = (await res.json()) as { error?: unknown };
  if (body.error)
    throw new Error(`surfnet_setAccount: ${JSON.stringify(body.error)}`);
}

/**
 * Bench's own config, which only Meteora can create: on the local copy a
 * stand-in for Meteora's operator account is written in (the one thing
 * faked), then Meteora's real instruction creates the config for the test
 * program's `dlmm_pool_creator` address, and a token launches through it.
 */
async function scenarioK(world: World): Promise<void> {
  const item = "K";
  const { dl, w, report, connection } = world;
  if (world.cluster !== "mainnet-fork") {
    report.info(
      item,
      "K: Bench's config",
      "local copy only: on devnet only Meteora can create a config, and none names the test program yet"
    );
    return;
  }
  const program = programId();
  const poolCreator = spikeAddresses(
    program,
    PublicKey.default,
    PublicKey.default
  ).poolCreator;

  // K0. A stand-in operator with the permission to create configs (bit 0), then the real instruction.
  const operatorKey = Keypair.generate();
  await airdrop(connection, operatorKey.publicKey, 1);
  const operator = deriveOperator(operatorKey.publicKey);
  const permission = Buffer.alloc(16);
  permission.writeBigUInt64LE(1n, 0);
  await surfnetSetAccount(
    world,
    operator,
    Buffer.concat([
      Buffer.from([219, 31, 188, 145, 69, 139, 204, 117]),
      operatorKey.publicKey.toBuffer(),
      permission,
    ]),
    DLMM_PRO_PROGRAM_ID
  );
  // Index 0 as Meteora would use it; a later index if an earlier run on this copy took it.
  let index = 0;
  while (
    await connection.getAccountInfo(
      deriveDynamicConfig(poolCreator, index),
      "confirmed"
    )
  )
    index++;
  const config = deriveDynamicConfig(poolCreator, index);
  const createConfig = await dl.client.program.methods
    .createDynamicConfig(new BN(index), {
      permission: new BN(0),
      partnerFeeBps: 0,
    })
    .accountsStrict({
      config,
      operator,
      signer: operatorKey.publicKey,
      payer: w.payer.publicKey,
      systemProgram: SystemProgram.programId,
      poolCreatorAuthority: poolCreator,
      eventAuthority: EVENT_AUTHORITY,
      program: DLMM_PRO_PROGRAM_ID,
    })
    .instruction();
  await sendIxs(
    dl.ctx,
    [createConfig],
    [w.payer, operatorKey],
    "K0: Meteora's create_dynamic_config, for the program's dlmm_pool_creator address"
  );
  const stored = await connection.getAccountInfo(config, "confirmed");
  const decoded = stored
    ? dl.client.program.coder.accounts.decode("dynamicConfig", stored.data)
    : null;
  report.check(
    item,
    "K0: the config exists as Meteora would create it: the program's address as the only pool creator, no partner share",
    !!decoded &&
      decoded.poolCreatorAuthority.equals(poolCreator) &&
      decoded.partnerFeeBps === 0,
    decoded
      ? `config ${config.toBase58()}: pool creator ${decoded.poolCreatorAuthority.toBase58()}, partner fee ${decoded.partnerFeeBps} bps, permission ${decoded.permission}`
      : "not created",
    { config: config.toBase58(), poolCreator: poolCreator.toBase58() }
  );

  // K1. A token launched through the config.
  const owner = Keypair.generate();
  const token = await setUpToken(
    world,
    "K",
    owner,
    PoolKind.Config,
    config,
    null
  );
  world.current = token;
  // Before the launch: someone else tries to create a pool with Bench's config.
  await fund(world, w.outsider.publicKey, world.sol(1), "K: outsider");
  const outsiderCreate = await dl.client.pool.initializePoolWithDynamicConfig({
    config,
    poolCreatorAuthority: w.outsider.publicKey,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    creator: w.outsider.publicKey,
    payer: w.outsider.publicKey,
    parameters: benchLikePoolParameters(world.template, {
      closedTo: w.outsider.publicKey,
    }),
  });
  const refused = await refusedWith(world, outsiderCreate.tx.instructions, [
    w.payer,
    w.outsider,
  ]);
  report.check(
    item,
    "K2: nobody but the program can create a pool with Bench's config (DLMM Pro: not the config's pool creator)",
    refused.refused && refused.code === 6046,
    refused.detail
  );
  const [launch] = await launchToken(world, token, "one", null);
  report.check(
    item,
    "K1: the program launches through Bench's config in one instruction",
    fits(launch.m),
    `${txLine(launch.m)} (${link(world, launch.m.signature)})`,
    launch.m
  );
  world.rows.launchConfig = launch.m;
  await checkLaunched(world, "K1", token, launch);
  checkSdk(
    world,
    "K1",
    "launch through the config",
    launch,
    await expectedLaunch(world, token, world.template.supply)
  );

  // K3. Trading: Meteora's cut in a pool from a config is 10%.
  await trades(world, token, "K3", 1_000, 1_000);
  // K2. A config doesn't reserve the pair: a holder can create the token's launch pool beside Bench's.
  const holderTokens = getAssociatedTokenAddressSync(
    token.mint,
    w.holder.publicKey
  );
  const holderWsol = await createWsolAccount(
    dl,
    w.holder,
    1_000n,
    "K2: the holder's wrapped SOL"
  );
  const second = await refusedWith(
    world,
    (
      await dl.client.pool.initializeLaunchPool({
        tokenXMint: token.mint,
        tokenYMint: NATIVE_MINT,
        creator: w.holder.publicKey,
        payer: w.holder.publicKey,
        parameters: benchLikePoolParameters(world.template),
        userTokenX: holderTokens,
        userTokenY: holderWsol,
      })
    ).tx.instructions,
    [w.payer, w.holder]
  );
  report.check(
    item,
    "K2: but once holders have tokens, anyone can create the token's launch pool beside Bench's (open to all)",
    !second.refused,
    second.detail
  );
  await outsidersRefused(world, "K2", token, holderTokens);
  await claimFees(world, "K3", token);
  await registerPullKey(world, token);
  await pullOnce(world, "K3", token, null, false);
  await afterThePull(world, "K3", token);
  await fund(world, w.holder.publicKey, world.sol(102), "K3: holder");
  await tradeVia(
    world,
    token,
    w.holder,
    "buy",
    world.sol(100),
    null,
    "K3: a holder buys 100 SOL worth after the pull"
  );
  await pullOnce(world, "K4", token, null, true);
  world.current = null;

  // K5. SOL sent beforehand to the config launch's 12 future addresses (a
  // config pool needs no proof account): one instruction, else two.
  const owner5 = Keypair.generate();
  const token5 = await setUpToken(
    world,
    "K5",
    owner5,
    PoolKind.Config,
    config,
    null
  );
  world.current = token5;
  const rent0 = await connection.getMinimumBalanceForRentExemption(0);
  await fund(world, w.outsider.publicKey, world.sol(1), "K5: outsider");
  await sendIxs(
    dl.ctx,
    [
      token5.pool,
      token5.oracle,
      token5.reserveX,
      token5.reserveY,
      token5.lower,
      token5.upper,
      token5.nftMint,
      token5.position,
      token5.nftAccount,
      token5.a.launchRecord,
      token5.a.payoutVault,
      token5.a.launchWsol,
    ].map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: rent0,
      })
    ),
    [w.payer, w.outsider],
    "K5: an outsider sends SOL to the config launch's 12 future addresses"
  );
  try {
    const [one] = await launchToken(world, token5, "one", null);
    report.check(
      item,
      "K5: through the config, the launch in one instruction still lands with all 12 future addresses funded beforehand",
      fits(one.m),
      `${txLine(one.m)} (${link(world, one.m.signature)})`,
      one.m
    );
    world.rows.launchConfigPreFunded = one.m;
    await checkLaunched(world, "K5", token5, one);
  } catch (e) {
    report.measure(
      item,
      "K5: through the config, the launch in one instruction, with all 12 future addresses funded beforehand",
      `doesn't land: ${scrub(errorSummary(e)).slice(0, 300)}`
    );
    const stages = await launchToken(world, token5, "two", null);
    for (const [i, s5] of stages.entries()) {
      report.check(
        item,
        `K5: through the config, the launch in two transactions instead, part ${i + 1}`,
        fits(s5.m),
        `${txLine(s5.m)} (${link(world, s5.m.signature)})`,
        s5.m
      );
    }
    world.rows.launchConfigPreFundedTwoParts = stages.map((st) => st.m);
    await checkLaunched(world, "K5", token5, stages[1]);
  }
  world.current = null;

  // K6. The same in two transactions, measured whatever K5 did.
  if (!world.rows.launchConfigPreFundedTwoParts) {
    const token6 = await setUpToken(
      world,
      "K6",
      Keypair.generate(),
      PoolKind.Config,
      config,
      null
    );
    world.current = token6;
    await sendIxs(
      dl.ctx,
      [
        token6.pool,
        token6.oracle,
        token6.reserveX,
        token6.reserveY,
        token6.lower,
        token6.upper,
        token6.nftMint,
        token6.position,
        token6.nftAccount,
        token6.a.launchRecord,
        token6.a.payoutVault,
        token6.a.launchWsol,
      ].map((to) =>
        SystemProgram.transfer({
          fromPubkey: w.outsider.publicKey,
          toPubkey: to,
          lamports: rent0,
        })
      ),
      [w.payer, w.outsider],
      "K6: an outsider sends SOL to the config launch's 12 future addresses"
    );
    const stages = await launchToken(world, token6, "two", null);
    for (const [i, s6] of stages.entries()) {
      report.check(
        item,
        `K6: through the config, with all 12 future addresses funded beforehand, the launch in two transactions, part ${i + 1}`,
        fits(s6.m),
        `${txLine(s6.m)} (${link(world, s6.m.signature)})`,
        s6.m
      );
    }
    world.rows.launchConfigPreFundedTwoParts = stages.map((st) => st.m);
    await checkLaunched(world, "K6", token6, stages[1]);
    world.current = null;
  }
}

// ------------------------------------- scenario X: SOL sent beforehand

/**
 * Someone sends a little SOL to every address the launch and the pull will
 * create that can be known in advance, the known way to make creating an
 * account fail. The launch and the pull must still land, within 64 calls.
 */
async function scenarioX(world: World): Promise<void> {
  const item = "X";
  const { dl, w, report, connection } = world;
  if (world.cluster !== "mainnet-fork") {
    report.info(item, "X: addresses funded beforehand", "local copy only");
    return;
  }
  const rent0 = await connection.getMinimumBalanceForRentExemption(0);
  const owner = Keypair.generate();
  const token = await setUpToken(
    world,
    "X",
    owner,
    PoolKind.LaunchPool,
    null,
    null
  );
  world.current = token;
  await fund(world, w.outsider.publicKey, world.sol(1), "X: outsider");
  const launchAddresses = {
    pool: token.pool,
    oracle: token.oracle,
    reserveX: token.reserveX,
    reserveY: token.reserveY,
    tickArrayLower: token.lower,
    tickArrayUpper: token.upper,
    positionNftMint: token.nftMint,
    position: token.position,
    positionNftAccount: token.nftAccount,
    launchRecord: token.a.launchRecord,
    payoutVault: token.a.payoutVault,
    launchWsol: token.a.launchWsol,
    launchTokens: token.a.launchTokens,
  };
  await sendIxs(
    dl.ctx,
    Object.values(launchAddresses).map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: rent0,
      })
    ),
    [w.payer, w.outsider],
    "X: an outsider sends SOL to the launch's 13 future addresses"
  );
  let launched: Landed | null = null;
  try {
    [launched] = await launchToken(world, token, "one", null);
    report.check(
      item,
      "X1: the launch in one instruction still lands with all 13 future addresses funded beforehand",
      fits(launched.m),
      `${txLine(launched.m)} (${link(world, launched.m.signature)})`,
      launched.m
    );
  } catch (e) {
    // A finding, not a failure of the test: the split is the answer (the plan's "If something doesn't fit").
    report.measure(
      item,
      "X1: the launch in one instruction, with all 13 future addresses funded beforehand",
      `doesn't land: ${scrub(errorSummary(e)).slice(0, 300)}`
    );
    const stages = await launchToken(world, token, "two", null);
    for (const [i, s] of stages.entries()) {
      report.check(
        item,
        `X1: the launch in two transactions instead, part ${i + 1}`,
        fits(s.m),
        `${txLine(s.m)} (${link(world, s.m.signature)})`,
        s.m
      );
    }
    world.rows.launchPreFundedTwoParts = stages.map((st) => st.m);
    launched = stages[1];
  }
  if (!world.rows.launchPreFundedTwoParts) {
    world.rows.launchPreFunded = launched.m;
  }
  await checkLaunched(world, "X1", token, launched);

  await fund(world, w.holder.publicKey, world.sol(102), "X: holder");
  await tradeVia(
    world,
    token,
    w.holder,
    "buy",
    world.sol(100),
    null,
    "X: a holder buys 100 SOL worth"
  );
  await registerPullKey(world, token);
  const order = orderAccounts(token.a.orderNftMint, token.a.tokenState);
  await sendIxs(
    dl.ctx,
    [
      token.a.pullWsol,
      token.a.orderNftMint,
      order.limitOrder,
      order.nftAccount,
    ].map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: rent0,
      })
    ),
    [w.payer, w.outsider],
    "X: an outsider sends SOL to the pull's 4 future addresses (its wrapped-SOL account, the buy order's three)"
  );
  const pulled = await pullOnce(world, "X2", token, null, true);
  world.rows.pullPreFunded = pulled.m;
  world.current = null;

  // X3. The same with a one-time key for the position's NFT, whose three
  // accounts nobody can then know in advance: the first part's calls.
  const owner3 = Keypair.generate();
  const nft = Keypair.generate();
  const token3 = await setUpToken(
    world,
    "X3",
    owner3,
    PoolKind.LaunchPool,
    null,
    nft
  );
  world.current = token3;
  await sendIxs(
    dl.ctx,
    [
      token3.pool,
      token3.oracle,
      token3.reserveX,
      token3.reserveY,
      token3.lower,
      token3.upper,
      token3.a.launchRecord,
      token3.a.payoutVault,
      token3.a.launchWsol,
      token3.a.launchTokens,
    ].map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: rent0,
      })
    ),
    [w.payer, w.outsider],
    "X3: an outsider sends SOL to the launch's 10 future addresses that can be known"
  );
  const parts = await launchToken(world, token3, "two", nft);
  for (const [i, s3] of parts.entries()) {
    report.check(
      item,
      `X3: with a one-time key for the position's NFT, the two-part launch, part ${i + 1}`,
      fits(s3.m),
      `${txLine(s3.m)} (${link(world, s3.m.signature)})`,
      s3.m
    );
  }
  world.rows.launchPreFundedOneTimeKey = parts.map((p3) => p3.m);
  await checkLaunched(world, "X3", token3, parts[1]);
  world.current = null;
}

// ---------------------------------------------- the two-transaction launch

/** The launch in two transactions on a token of its own, measured: pool and position first (closed, empty), then the supply and the buy. */
async function scenarioT(world: World): Promise<void> {
  const item = "L2T";
  const { dl, w, report } = world;
  const owner = Keypair.generate();
  const token = await setUpToken(
    world,
    "L2T",
    owner,
    PoolKind.LaunchPool,
    null,
    null
  );
  world.current = token;
  const first = await launchStage(
    world,
    token,
    LaunchStage.CreatePool,
    null,
    "launch 1 of 2: pool and position"
  );
  report.check(
    item,
    "L2T: the launch's first part: the pool and the position, closed and empty",
    fits(first.m),
    `${txLine(first.m)} (${link(world, first.m.signature)})`,
    first.m
  );
  // Between the two parts: can anyone trade the empty pool? A real swap, simulated first.
  await fund(world, w.holder.publicKey, world.sol(2), "L2T: holder");
  const holderTokens = getAssociatedTokenAddressSync(
    token.mint,
    w.holder.publicKey
  );
  const holderWsol = await createWsolAccount(
    dl,
    w.holder,
    world.sol(0.01),
    "L2T: the holder's wrapped SOL"
  );
  await sendIxs(
    dl.ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        w.payer.publicKey,
        holderTokens,
        w.holder.publicKey,
        token.mint
      ),
    ],
    [w.payer],
    "L2T: the holder's token account"
  );
  const { tx: buyTx } = await dl.client.pool.swap({
    pool: token.pool,
    tokenXMint: token.mint,
    tokenYMint: NATIVE_MINT,
    user: w.holder.publicKey,
    swapForY: false,
    tickArrays: [token.lower, token.upper],
    tickArrayBitmapExtension: null,
    userTokenIn: holderWsol,
    userTokenOut: holderTokens,
    parameters: {
      inputAmount: bn(world.sol(0.01)),
      minimumOutputAmount: new BN(0),
    },
  });
  const between = await refusedWith(world, buyTx.instructions, [
    w.payer,
    w.holder,
  ]);
  report.check(
    item,
    "L2T: between the two parts nobody can trade the empty pool (DLMM Pro: no liquidity)",
    between.refused && between.code === 6023,
    between.detail
  );
  if (!between.refused) {
    const sent = await sendIxs(
      dl.ctx,
      buyTx.instructions,
      [w.payer, w.holder],
      "L2T: a buy into the empty pool between the two parts"
    );
    const moved = await dl.client.state.fetchPool(token.pool);
    const swap = eventNamed(dlmmEventsOfSent(dl, sent), "evtSwap")[0]?.data;
    report.measure(
      item,
      "L2T: what that buy did",
      `took ${swap?.amountIn} lamports, gave ${swap?.amountOut} tokens; the price is now ${timesFloor(moved.sqrtPrice, world.template.floorSqrtPrice)} times the floor (tick ${moved.tickCurrentId})`
    );
  }
  const second = await launchStage(
    world,
    token,
    LaunchStage.FillAndBuy,
    null,
    "launch 2 of 2: supply and the sale's buy"
  );
  report.check(
    item,
    "L2T: the launch's second part: the supply and the sale's buy, together",
    fits(second.m),
    `${txLine(second.m)} (${link(world, second.m.signature)})`,
    second.m
  );
  world.rows.launchTwo = [first.m, second.m];
  await checkLaunched(world, "L2T", token, second);
  world.current = null;
  world.rows.tokenL2T = {
    mint: token.mint.toBase58(),
    pool: token.pool.toBase58(),
  };
}

// ------------------------------------ helpers for E and M (local copy)

/** Moves the local copy's clock forward (Surfpool's `surfnet_timeTravel`); refused anywhere else. */
async function timeTravel(world: World, seconds: number): Promise<bigint> {
  if (world.cluster !== "mainnet-fork")
    throw new Error("Only on the local copy");
  const clock = async () =>
    BigInt(
      (await readClock(world.connection, "confirmed")).timestamp.toString()
    );
  const target = (await clock()) + BigInt(seconds);
  const res = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "surfnet_timeTravel",
      params: [{ absoluteTimestamp: Number(target) * 1000 }],
    }),
  });
  const body = (await res.json()) as { error?: unknown };
  if (body.error)
    throw new Error(`surfnet_timeTravel: ${JSON.stringify(body.error)}`);
  for (let i = 0; i < 150; i++) {
    const now = await clock();
    if (now >= target) return now;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`The copy's clock didn't reach ${target}`);
}

/** A swap's fees, as its DLMM Pro event shows them. */
interface SwapFee {
  amountIn: bigint;
  amountOut: bigint;
  fee: bigint;
  /** The fee as a share of what went in, in percent (a buy pays it on its SOL). */
  percent: number;
}

function swapFee(events: DlmmEvent[]): SwapFee | null {
  const swap = eventNamed(events, "evtSwap")[0]?.data;
  if (!swap) return null;
  const fee =
    big(swap.mmFee) +
    big(swap.protocolFee) +
    big(swap.limitOrderFee) +
    big(swap.hostFee) +
    big(swap.partnerFee);
  const amountIn = big(swap.amountIn);
  return {
    amountIn,
    amountOut: big(swap.amountOut),
    fee,
    percent:
      amountIn > 0n ? Number((fee * 10_000_000n) / amountIn) / 100_000 : 0,
  };
}

/** The holder buys `lamports` worth; its fee as the event shows it. */
async function buy(
  world: World,
  token: Token,
  lamports: bigint,
  label: string
): Promise<SwapFee> {
  const sent = await tradeVia(
    world,
    token,
    world.w.holder,
    "buy",
    lamports,
    null,
    label
  );
  const fee = swapFee(dlmmEventsOfSent(world.dl, sent));
  if (!fee) throw new Error(`${label}: no swap event`);
  return fee;
}

// --------------------------------- scenario E: the pool created early

/**
 * The launch's first part when the token is created, the second at the
 * trusted sale's close a week later (the copy's clock moved forward): the
 * pool waits closed and empty, nothing can happen in it, and once the
 * supply is in it behaves as a token launched in one go at the close.
 */
async function scenarioE(world: World): Promise<void> {
  const item = "E";
  const { dl, w, report, connection } = world;
  if (world.cluster !== "mainnet-fork") {
    report.info(
      item,
      "E: the pool created early",
      "local copy only: it moves the copy's clock forward"
    );
    return;
  }
  const token = await setUpToken(
    world,
    "E",
    Keypair.generate(),
    PoolKind.LaunchPool,
    null,
    null
  );
  world.current = token;

  // E1. The first part right after the token is created.
  const first = await launchStage(
    world,
    token,
    LaunchStage.CreatePool,
    null,
    "early part 1, at the token's creation: pool and position"
  );
  report.check(
    item,
    "E1: right after the token is created, the first part: the pool and the position, closed and empty",
    fits(first.m),
    `${txLine(first.m)} (${link(world, first.m.signature)})`,
    first.m
  );
  const rule = await accessRule(dl, token.bench);
  report.check(
    item,
    "E1: the waiting pool is closed to everyone but the program's token state",
    !!rule &&
      !!rule.mayAdd?.equals(token.a.tokenState) &&
      !!rule.mayRemove?.equals(token.a.tokenState) &&
      !rule.reached,
    rule
      ? `may add: ${rule.mayAdd?.toBase58()}, may withdraw: ${rule.mayRemove?.toBase58()}, target reached: ${rule.reached}`
      : "no access rule"
  );

  // E2 and E3. While it waits, right after and a week later, nothing can happen in it.
  await fund(world, w.holder.publicKey, world.sol(2), "E: holder");
  await fund(world, w.outsider.publicKey, world.sol(3), "E: outsider");
  const holderTokens = getAssociatedTokenAddressSync(
    token.mint,
    w.holder.publicKey
  );
  await sendIxs(
    dl.ctx,
    [
      createAssociatedTokenAccountIdempotentInstruction(
        w.payer.publicKey,
        holderTokens,
        w.holder.publicKey,
        token.mint
      ),
    ],
    [w.payer],
    "E: the holder's token account"
  );
  const holderWsol = await createWsolAccount(
    dl,
    w.holder,
    world.sol(0.1),
    "E: the holder's wrapped SOL"
  );
  const waiting = async (step: string, when: string) => {
    const { tx } = await dl.client.pool.swap({
      pool: token.pool,
      tokenXMint: token.mint,
      tokenYMint: NATIVE_MINT,
      user: w.holder.publicKey,
      swapForY: false,
      tickArrays: [token.lower, token.upper],
      tickArrayBitmapExtension: null,
      userTokenIn: holderWsol,
      userTokenOut: holderTokens,
      parameters: {
        inputAmount: bn(world.sol(0.1)),
        minimumOutputAmount: new BN(0),
      },
    });
    const tried = await refusedWith(world, tx.instructions, [
      w.payer,
      w.holder,
    ]);
    report.check(
      item,
      `${step}: ${when}, nobody can buy in the waiting pool (DLMM Pro: no liquidity)`,
      tried.refused && tried.code === 6023,
      tried.detail
    );
    await outsidersRefused(world, step, token, holderTokens, false);
    const again = await refusedWith(
      world,
      (
        await dl.client.pool.initializeLaunchPool({
          tokenXMint: token.mint,
          tokenYMint: NATIVE_MINT,
          creator: w.holder.publicKey,
          payer: w.holder.publicKey,
          parameters: benchLikePoolParameters(world.template),
          userTokenX: holderTokens,
          userTokenY: holderWsol,
        })
      ).tx.instructions,
      [w.payer, w.holder]
    );
    report.check(
      item,
      `${step}: ${when}, nobody can create the token's launch pool again`,
      again.refused && (again.code === 0 || again.code === 6007),
      again.detail
    );
  };
  await waiting("E2", "right after the first part");
  const before = BigInt(
    (await readClock(connection, "confirmed")).timestamp.toString()
  );
  const after = await timeTravel(world, 7 * 24 * 3600);
  report.info(
    item,
    "E3: a week passes",
    `the copy's clock moved from ${before} to ${after} (${(Number(after - before) / 86400).toFixed(2)} days)`
  );
  await waiting("E3", "a week later");

  // Meanwhile someone sends SOL to the second part's own future addresses.
  const rent0 = await connection.getMinimumBalanceForRentExemption(0);
  await sendIxs(
    dl.ctx,
    [token.a.payoutVault, token.a.launchWsol].map((to) =>
      SystemProgram.transfer({
        fromPubkey: w.outsider.publicKey,
        toPubkey: to,
        lamports: rent0,
      })
    ),
    [w.payer, w.outsider],
    "E3: an outsider sends SOL to the second part's two future addresses"
  );

  // E4. The close, a week later: the second part. Beside it, a token
  // launched in one go at the same moment, to compare with.
  const control = await setUpToken(
    world,
    "E-control",
    Keypair.generate(),
    PoolKind.LaunchPool,
    null,
    null
  );
  world.current = control;
  await launchToken(world, control, "one", null);
  world.current = token;
  const second = await launchStage(
    world,
    token,
    LaunchStage.FillAndBuy,
    null,
    "part 2 at the close, a week later"
  );
  report.check(
    item,
    "E4: a week later the close's second part lands: the supply and the sale's buy",
    fits(second.m),
    `${txLine(second.m)} (${link(world, second.m.signature)})`,
    second.m
  );
  world.rows.launchEarly = [first.m, second.m];
  await checkLaunched(world, "E4", token, second);

  // E5. From then on the same as the token launched in one go at the close.
  const t = world.template;
  const [poolE, poolC] = await Promise.all([
    dl.client.state.fetchPool(token.pool),
    dl.client.state.fetchPool(control.pool),
  ]);
  const [payE, payC] = await Promise.all([
    tokenAmount(dl, token.a.payoutVault),
    tokenAmount(dl, control.a.payoutVault),
  ]);
  report.check(
    item,
    "E5: after the sale's buy, the pool that waited a week stands exactly where the token launched in one go stands",
    poolE.sqrtPrice.eq(poolC.sqrtPrice) && payE === payC,
    `price ${timesFloor(poolE.sqrtPrice, t.floorSqrtPrice).toFixed(6)} and ${timesFloor(poolC.sqrtPrice, t.floorSqrtPrice).toFixed(6)} times the floor; the sale's tokens ${payE} and ${payC}`
  );
  await fund(world, w.holder.publicKey, world.sol(25), "E: holder");
  const nextE = await buy(
    world,
    token,
    world.sol(10),
    "E5: a holder buys 10 SOL worth (the pool that waited)"
  );
  const nextC = await buy(
    world,
    control,
    world.sol(10),
    "E5: the same buy (the token launched in one go)"
  );
  report.check(
    item,
    "E5: the next buy gets the same tokens for the same fee in both: nothing in the pool ran on during the week",
    nextE.amountOut === nextC.amountOut && nextE.fee === nextC.fee,
    `tokens ${nextE.amountOut} and ${nextC.amountOut}; fee ${nextE.fee} and ${nextC.fee} lamports (${nextE.percent}% and ${nextC.percent}%)`
  );

  // E6. A pull works as usual.
  await registerPullKey(world, token);
  await pullOnce(world, "E6", token, null, true);
  world.current = null;
}

// ------------------------------ scenario M: market cap and liquidity

/** One point of the market simulation: the pool after a trade. */
interface MarketPoint {
  step: string;
  /** SOL buyers paid in during this cycle (the trusted sale counts in the first). */
  paidSol: number;
  /** The price times the whole supply, in SOL. */
  marketCapSol: number;
  timesFloor: number;
  /** SOL in the program's position (the curve). */
  curveSol: number;
  /** What a pull would take now: the curve and the position's unclaimed fees. */
  pullSol: number;
  /** Tokens in the pool, as a share of the supply. */
  tokensInPoolShare: number;
  /** The last buy's fee, in percent. */
  feePercent: number | null;
  /** How far the market cap would rise with a 1 SOL buy now, in percent. */
  oneSolImpactPercent: number;
}

const Q64 = 2n ** 64n;
const lamportsToSol = (v: bigint) => Number(v) / 1e9;

/** The pool as the simulation records it. */
async function marketPoint(
  world: World,
  token: Token,
  step: string,
  paidSol: number,
  fee: SwapFee | null
): Promise<MarketPoint & { liquidity: bigint }> {
  const { dl } = world;
  const t = world.template;
  const pool = await dl.client.state.fetchPool(token.pool);
  const sqrt = big(pool.sqrtPrice);
  const liquidity = big(pool.liquidity);
  const { slots } = await positionSlots(dl, token.nftMint);
  const curve = getAmountsFromLiquidity({
    tickCurrentId: pool.tickCurrentId,
    tickLowerId: t.floorTick,
    tickUpperId: t.topTick,
    currentSqrtPrice: pool.sqrtPrice,
    liquidity: slots[0].unlockedLiquidity,
  });
  const reserveY = await tokenAmount(dl, token.reserveY);
  const reserveX = await tokenAmount(dl, token.reserveX);
  const owedElsewhere =
    big(pool.protocolFeeY) + big(pool.poolPartner.pendingFeeY);
  const price = (Number(sqrt) / 2 ** 64) ** 2;
  // A 1 SOL buy now: what reaches the curve after its fee, and how far it moves the price.
  const { quote } = await dl.client.pool.quoteExactIn({
    pool: token.pool,
    inputAmount: bn(world.sol(1)),
    swapForY: false,
    swapper: world.w.holder.publicKey,
    maxTickArrays: 10,
  });
  const quoteFee =
    big(quote.mmFee) +
    big(quote.protocolFee) +
    big(quote.limitOrderFee) +
    big(quote.hostFee) +
    big(quote.partnerFee);
  const net = big(quote.consumedInAmount) - quoteFee;
  const rise =
    liquidity > 0n
      ? (Number(sqrt + (net * Q64) / liquidity) / Number(sqrt)) ** 2 - 1
      : 0;
  return {
    step,
    paidSol,
    marketCapSol: (price * Number(t.supply)) / 1e9,
    timesFloor: timesFloor(pool.sqrtPrice, t.floorSqrtPrice),
    curveSol: lamportsToSol(big(curve.amountY)),
    pullSol: lamportsToSol(reserveY - owedElsewhere),
    tokensInPoolShare: Number(reserveX) / Number(t.supply),
    feePercent: fee ? fee.percent : null,
    oneSolImpactPercent: rise * 100,
    liquidity,
  };
}

/** The market cap the pool's curve gives for `curveSol` SOL in it (one position from the floor up, liquidity `liquidity`). */
function curveMarketCap(
  world: World,
  liquidity: bigint,
  curveSol: number
): number {
  const t = world.template;
  const floor = Number(big(t.floorSqrtPrice)) / 2 ** 64;
  const sqrt = floor + (curveSol * 1e9) / Number(liquidity);
  return (sqrt * sqrt * Number(t.supply)) / 1e9;
}

/**
 * The market simulation: a token's market cap and the SOL in its pool as
 * buyers pay in, through pulls, on the program's closed pool. Nobody else
 * can add liquidity, so the curve depends only on how many tokens are in
 * the pool: the same for every token, recorded here on two of them.
 */
async function scenarioM(world: World): Promise<void> {
  const item = "M";
  const { w, report, connection } = world;
  if (world.cluster !== "mainnet-fork") {
    report.info(
      item,
      "M: the market simulation",
      "local copy only: Bench's real sizes"
    );
    return;
  }
  const t = world.template;
  const steps = [5, 10, 25, 50, 100, 150, 200, 300, 400, 500, 650, 800, 1_000];
  const longSteps = [
    ...steps,
    1_500,
    2_000,
    3_000,
    4_000,
    5_000,
    6_500,
    8_000,
    10_000,
  ];
  const stories: { label: string; cycles: number[][] }[] = [
    { label: "M1", cycles: [steps, steps, steps] },
    { label: "M2", cycles: [longSteps, steps] },
  ];
  await fund(world, w.holder.publicKey, world.sol(14_000), "M: holder");
  const out: unknown[] = [];
  const firstCycles: (MarketPoint & { liquidity: bigint })[][] = [];
  let worstModelError = 0;
  for (const story of stories) {
    const token = await setUpToken(
      world,
      story.label,
      Keypair.generate(),
      PoolKind.LaunchPool,
      null,
      null
    );
    world.current = token;
    await launchToken(world, token, "one", null);
    await registerPullKey(world, token);
    const cycles: unknown[] = [];
    let paid = lamportsToSol(token.presale);
    for (const [index, targets] of story.cycles.entries()) {
      const cycle = index + 1;
      const points: (MarketPoint & { liquidity: bigint })[] = [];
      if (cycle === 1) {
        // The floor, before the trusted sale's buy (it is part of the launch).
        points.push({
          step: "the floor, before the trusted sale's buy",
          paidSol: 0,
          marketCapSol: curveMarketCap(world, 1n, 0),
          timesFloor: 1,
          curveSol: 0,
          pullSol: 0,
          tokensInPoolShare: 1,
          feePercent: null,
          oneSolImpactPercent: 0,
          liquidity: 0n,
        });
      }
      points.push(
        await marketPoint(
          world,
          token,
          cycle === 1 ? "after the trusted sale's buy" : "after the pull",
          paid,
          null
        )
      );
      for (const target of targets) {
        if (target <= paid) continue;
        const fee = await buy(
          world,
          token,
          world.sol(target - paid),
          `${story.label} cycle ${cycle}: buys up to ${target} SOL`
        );
        paid = target;
        points.push(
          await marketPoint(world, token, `${target} SOL paid in`, paid, fee)
        );
      }
      const liquidity = points[points.length - 1].liquidity;
      for (const p of points.slice(1)) {
        const model = curveMarketCap(world, liquidity, p.curveSol);
        worstModelError = Math.max(
          worstModelError,
          Math.abs(model - p.marketCapSol) / p.marketCapSol
        );
      }
      const maxCurve = points[points.length - 1].curveSol;
      const model = Array.from({ length: 81 }, (_, i) => {
        const curveSol = i === 0 ? 0 : maxCurve * 10 ** ((i - 80) / 20);
        return {
          curveSol,
          marketCapSol: curveMarketCap(world, liquidity, curveSol),
        };
      });
      let pull: unknown = null;
      if (cycle < story.cycles.length) {
        const ownerBefore = BigInt(
          await connection.getBalance(token.owner.publicKey)
        );
        const benchBefore = BigInt(
          await connection.getBalance(token.a.benchFees)
        );
        await pullOnce(world, `${story.label}-pull${cycle}`, token, null, true);
        const owner =
          BigInt(await connection.getBalance(token.owner.publicKey)) -
          ownerBefore;
        const bench =
          BigInt(await connection.getBalance(token.a.benchFees)) - benchBefore;
        pull = {
          afterPaidSol: paid,
          ownerSol: lamportsToSol(owner),
          benchSol: lamportsToSol(bench),
          marketCapBeforeSol: points[points.length - 1].marketCapSol,
        };
        paid = 0;
      }
      if (cycle === 1) firstCycles.push(points);
      cycles.push({
        cycle,
        liquidity: liquidity.toString(),
        tokensInPoolShareAtStart: points[0].tokensInPoolShare,
        points: points.map(({ liquidity: _l, ...p }) => p),
        model,
        pull,
      });
    }
    out.push({
      label: story.label,
      mint: token.mint.toBase58(),
      pool: token.pool.toBase58(),
      cycles,
    });
    world.current = null;
  }
  // The same buys on two tokens give the same pool, step for step.
  const [m1, m2] = firstCycles;
  const shared = m1.filter((p) => m2.some((q) => q.paidSol === p.paidSol));
  report.check(
    item,
    "M: two tokens bought the same way have the same market cap and the same SOL in the pool at every step (nobody else can add liquidity)",
    shared.length > 5 &&
      shared.every((p) => {
        const q = m2.find((x) => x.paidSol === p.paidSol)!;
        return q.marketCapSol === p.marketCapSol && q.curveSol === p.curveSol;
      }),
    `${shared.length} steps compared, from ${shared[0]?.paidSol} to ${shared[shared.length - 1]?.paidSol} SOL paid in`
  );
  report.check(
    item,
    "M: every recorded market cap lies on the curve the pool's liquidity gives (one position from the floor up)",
    worstModelError < 1e-6,
    `largest difference ${(worstModelError * 100).toExponential(2)}%`
  );
  world.rows.marketSim = {
    supplyTokens: Number(t.supply) / 1e6,
    floorMarketCapSol: curveMarketCap(world, 1n, 0),
    stories: out,
  };
}

/** Rent-like amounts don't scale with devnet's small template. */
const atLeast = (lamports: bigint, floor: bigint): bigint =>
  lamports > floor ? lamports : floor;

/** Error texts without any RPC address or key. */
const scrub = (text: string): string =>
  text
    .replace(/https?:\/\/[^\s"']+/g, "<rpc>")
    .replace(/api-key=[^&\s"']+/g, "api-key=<hidden>");

/**
 * Devnet SOL is scarce: the fresh owners' SOL, and what the role wallets
 * hold beyond 0.02 SOL, go back to the payer.
 */
async function sweepAll(world: World): Promise<void> {
  const { dl, w, connection } = world;
  for (const owner of world.owners) {
    const balance = await connection.getBalance(owner.publicKey, "confirmed");
    if (balance === 0) continue;
    await sendIxs(
      dl.ctx,
      [
        SystemProgram.transfer({
          fromPubkey: owner.publicKey,
          toPubkey: w.payer.publicKey,
          lamports: balance,
        }),
      ],
      [w.payer, owner],
      "sweep: a test token's owner's SOL back to the payer"
    );
  }
  const keep = 20_000_000;
  for (const [name, who] of [
    ["owner", w.owner],
    ["holder", w.holder],
    ["outsider", w.outsider],
  ] as const) {
    const balance = await connection.getBalance(who.publicKey, "confirmed");
    if (balance <= keep + 10_000_000) continue;
    await sendIxs(
      dl.ctx,
      [
        SystemProgram.transfer({
          fromPubkey: who.publicKey,
          toPubkey: w.payer.publicKey,
          lamports: balance - keep - 10_000,
        }),
      ],
      [w.payer, who],
      `sweep: the ${name}'s SOL back to the payer`
    );
  }
}
