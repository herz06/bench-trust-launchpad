/**
 * Could Bench's pull be built on Meteora DLMM Pro? Not a checklist item:
 * the decision is DAMM v2 (docs/decisions/amm-options.md). This looks at
 * what a later move of new launches to DLMM Pro would meet.
 *
 * DLMM Pro's only swap takes an input amount and a minimum output. It can't
 * stop at a price, so DAMM v2's "sell until the minimum" doesn't exist. The
 * pull tried here stops the sale with a temporary floor bid instead:
 *
 *   claim fees, remove everything, place a bid at the floor, sell, take the
 *   bid back, put the leftover tokens back, tokens only
 *
 * all in ONE transaction, every instruction from Meteora's SDK
 * (@meteora-ag/dlmm-pro-sdk, lib/dlmmPro.ts). The `owner` wallet stands in
 * for Bench's program, as in the other scripts.
 *
 * Scenarios (SCENARIOS=A,C picks some):
 *   A  no outsiders: the floor bid as a buy order at the floor (A1), as
 *      SOL-only liquidity one step below it (A2), and a buy order big enough
 *      for the whole half, so that no amount has to be worked out (A3)
 *   B  other people's bids that take less than half the unsold tokens
 *   C  bids that take more than half: the sale stops in them
 *   D  after C, holders sell below the new cycle; then the stand-in buys a
 *      little across the empty stretch (D1), or moves the tokens down (D2)
 *   E  simulations: a sale that is too large, a bid added or removed after
 *      the amount was worked out
 *   F  many small buy orders in the sale's way: what each costs the pull
 *   G  a pool created closed to outsiders: only the stand-in may add
 *      liquidity, place orders and withdraw; everyone may trade
 *
 * It runs on devnet with a template a thousand times smaller than Bench's
 * (0.1 SOL, so 1 SOL here stands for 1,000), and on a local fork of mainnet
 * (Surfpool) at Bench's real sizes. Devnet runs an older build of DLMM Pro
 * than mainnet, so the fork is the run on the build a launch would use.
 *
 * Run from spike/:
 *   RPC_URL=<devnet RPC> npx ts-node scripts/20-dlmm-pro-pull.ts
 *   surfpool start --network mainnet --port 8897 --ws-port 8898 --ci --no-deploy
 *   RPC_URL=http://127.0.0.1:8897 npx ts-node scripts/20-dlmm-pro-pull.ts
 */
import { CpAmm } from "@meteora-ag/cp-amm-sdk";
import {
  ACCESS_REGISTRY_PROGRAM_ID,
  DLMM_PRO_PROGRAM_ID,
  DlmmProClient,
  PoolErrorCode,
  deriveTickArray,
  getAmountsFromLiquidity,
  getSqrtPriceFromTickId,
  liquidityBitmap,
  tickArraysForTickIds,
  tickIndexFromId,
  type Pool,
  type TickRange,
} from "@meteora-ag/dlmm-pro-sdk";
import { NATIVE_MINT, createCloseAccountInstruction } from "@solana/spl-token";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import {
  BenchPool,
  Dlmm,
  DlmmTemplate,
  FloorBid,
  MAX_TICK_ARRAYS,
  PullPlan,
  SaleCount,
  Snapshot,
  accessRule,
  addTokensOnly,
  buildPull,
  claimableSol,
  closeRangeBid,
  closedPoolTarget,
  costToReachTheTop,
  countSale,
  decodePool,
  dlmmEvents,
  dlmmTemplate,
  eventsNamed,
  fetchPool,
  firstUsableTickAbove,
  instructionCounts,
  launchPool,
  marketCapLamports,
  openLimitBid,
  openRangeBid,
  orderCapacity,
  positionSlots,
  programErrorCode,
  readDeployment,
  reserves,
  simulateWithAccounts,
  rangeBidInstructions,
  tableAddresses,
  takeSnapshot,
  timesFloor,
  tokenAmount,
  trade,
  traderTokens,
} from "../lib/dlmmPro";
import {
  Cluster,
  MAINNET_RPC_URL,
  RPC_URL,
  connectDevnetOrLocalFork,
  loadWallets,
  rpcLabel,
  solscanTx,
} from "../lib/env";
import { Report, run } from "../lib/report";
import {
  Ctx,
  MessageStats,
  Sent,
  TX_SIZE_LIMIT,
  compileMessage,
  createLookupTable,
  errorSummary,
  messageStats,
  sendIxs,
  simulateIxs,
  singleInstructionEstimate,
  topUp,
} from "../lib/tx";

/** A version 1 transaction's size limit; all accounts inline stand in for it (script 10). */
const V1_SIZE_LIMIT = 4096;
/** The accounts one transaction may name. */
const ACCOUNT_LIMIT = 64;
/** The calls one transaction may make, nested ones included. */
const TRACE_LIMIT = 64;
/** How deep calls may nest: an instruction is level 1, a call it makes level 2, up to 5. */
const DEPTH_LIMIT = 5;
/** Solana's compute limit for one transaction. */
const CU_LIMIT = 1_400_000;
/** What Bench's pull on DAMM v2 uses (docs/creator-withdrawal-model.md, Pull and restart, Measured). */
const DAMM_PULL = { bytes: 1208, computeUnits: 160_000, trace: 23 };

// eslint-disable-next-line @typescript-eslint/no-require-imports
const SDK_VERSION: string =
  require("@meteora-ag/dlmm-pro-sdk/package.json").version;
const TICK_SPACING = Number(process.env.TICK_SPACING ?? 64);
const SCENARIOS = new Set(
  (process.env.SCENARIOS ?? "A,B,C,D,E,F,G")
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
  /** A transaction for the record: a link on devnet, its signature on the fork. */
  link(sent: Sent): string;
  /** `n` SOL of Bench's real sizes, in this run's lamports. */
  sol(n: number): bigint;
  /** Lamports as SOL of Bench's real sizes, for messages. */
  fmt(lamports: bigint | BN, digits?: number): string;
  rows: Record<string, unknown>;
  /** The pool a scenario is working on, until it has settled: what a crash must clean up. */
  current: BenchPool | null;
}

const big = (value: BN | bigint | number): bigint => BigInt(value.toString());
const tokens = (baseUnits: bigint | BN, digits = 2): string =>
  (Number(big(baseUnits)) / 1e6).toLocaleString("en", {
    maximumFractionDigits: digits,
  });
/** Anchor's own errors that a missing or foreign account raises. */
const ANCHOR_ERRORS: Record<number, string> = {
  3001: "AccountDiscriminatorNotFound",
  3002: "AccountDiscriminatorMismatch",
  3003: "AccountDidNotDeserialize",
  3007: "AccountOwnedByWrongProgram",
  3012: "AccountNotInitialized",
};
const errorName = (err: unknown): string => {
  const code = programErrorCode(err);
  if (code === null) return JSON.stringify(err);
  if (ANCHOR_ERRORS[code]) return `Anchor's ${ANCHOR_ERRORS[code]} (${code})`;
  return `${PoolErrorCode[code] ?? "error"} (${code})`;
};

run(async () => {
  const { connection, cluster } = await connectDevnetOrLocalFork();
  const report = new Report(
    `20-dlmm-pro-pull${cluster === "devnet" ? "" : ".mainnet-fork"}${TICK_SPACING === 64 ? "" : `.spacing-${TICK_SPACING}`}`
  );
  const w = await wallets(connection, cluster);
  const ctx: Ctx = {
    connection,
    cpAmm: new CpAmm(connection),
    payer: w.payer,
  };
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
    link: (sent) =>
      cluster === "devnet" ? solscanTx(sent.signature) : sent.signature,
    sol,
    fmt: (lamports, digits = 4) =>
      `${(Number(big(lamports)) / Number(unit)).toLocaleString("en", {
        maximumFractionDigits: digits,
      })} SOL`,
    rows: {},
    current: null,
  };

  await setup(world);
  const scenarios: [string, boolean, (world: World) => Promise<void>][] = [
    ["A", SCENARIOS.has("A"), scenarioA],
    ["B", SCENARIOS.has("B"), scenarioB],
    ["C", SCENARIOS.has("C") || SCENARIOS.has("D"), scenarioCD],
    ["E", SCENARIOS.has("E"), scenarioE],
    ["F", SCENARIOS.has("F"), scenarioF],
    ["G", SCENARIOS.has("G"), scenarioG],
  ];
  for (const [item, wanted, scenario] of scenarios) {
    if (!wanted) continue;
    try {
      await scenario(world);
    } catch (e) {
      // One scenario that the program refuses must not cost the others, or
      // the SOL that is in its pool.
      report.check(
        item,
        `${item}: the scenario ran to its end`,
        false,
        scrub(errorSummary(e))
      );
      if (world.current) await rescue(world, world.current);
    }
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
  // A provider's websocket can keep the process alive after the last line.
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
  who: Keypair,
  lamports: bigint,
  label: string
): Promise<void> {
  const { connection, cluster, dl } = world;
  if (cluster === "devnet") {
    await topUp(dl.ctx, who.publicKey, Number(lamports), label);
    return;
  }
  const balance = BigInt(await connection.getBalance(who.publicKey));
  if (balance < lamports) {
    await airdrop(
      connection,
      who.publicKey,
      Math.ceil(Number(lamports - balance) / LAMPORTS_PER_SOL)
    );
  }
}

/** Devnet SOL is scarce: what a wallet holds beyond a small rest goes back to the payer. */
async function sweep(world: World, who: Keypair, label: string): Promise<void> {
  if (world.cluster !== "devnet") return;
  const keep = 20_000_000;
  const balance = await world.connection.getBalance(who.publicKey);
  if (balance <= keep + 10_000_000) return;
  await sendIxs(
    world.dl.ctx,
    [
      SystemProgram.transfer({
        fromPubkey: who.publicKey,
        toPubkey: world.w.payer.publicKey,
        lamports: balance - keep,
      }),
    ],
    [world.w.payer, who],
    label
  );
}

/** Unwraps the stand-in's SOL of one pool and sends the scenario's SOL back to the payer. */
async function settle(world: World, pool: BenchPool): Promise<void> {
  const { w, dl } = world;
  await sendIxs(
    dl.ctx,
    [
      createCloseAccountInstruction(
        pool.ownerWsol,
        w.owner.publicKey,
        w.owner.publicKey
      ),
    ],
    [w.payer, w.owner],
    "unwrap the stand-in's SOL"
  );
  await sweep(world, w.owner, "owner's SOL back to the payer");
  await sweep(world, w.holder, "holder's SOL back to the payer");
  await sweep(world, w.outsider, "outsider's SOL back to the payer");
  world.current = null;
}

/** An RPC URL can carry a key: no error text goes into the results with one in it. */
function scrub(text: string): string {
  return text
    .split(RPC_URL)
    .join(rpcLabel(RPC_URL))
    .replace(/api-key=[^\s"&]+/g, "api-key=<hidden>");
}

/** After a scenario that broke off: takes the stand-in's liquidity out of its pool and settles. */
async function rescue(world: World, pool: BenchPool): Promise<void> {
  const { dl, w } = world;
  try {
    const { slots } = await positionSlots(dl, pool.nft);
    if (slots.some((slot) => !slot.unlockedLiquidity.isZero())) {
      const { tx } = await dl.client.position.removeLiquidityByBps({
        pool: pool.address,
        nftMint: pool.nft,
        owner: w.owner.publicKey,
        signer: w.owner.publicKey,
        tokenXMint: pool.mint,
        tokenYMint: NATIVE_MINT,
        userTokenX: pool.ownerTokenX,
        userTokenY: pool.ownerWsol,
        tickRanges: slots.map((slot) => ({
          tickLowerId: slot.tickLowerId,
          tickUpperId: slot.tickUpperId,
        })),
        parameters: {
          minAmountX: new BN(0),
          minAmountY: new BN(0),
          expectedLayoutVersion: null,
          bps: 10_000,
          bitmap: null,
        },
      });
      await sendIxs(
        dl.ctx,
        tx.instructions,
        [w.payer, w.owner],
        "after a broken scenario: take the liquidity out"
      );
    }
  } catch (e) {
    console.error("rescue: removal failed:", scrub(errorSummary(e)));
  }
  try {
    await settle(world, pool);
  } catch (e) {
    console.error("rescue: settling failed:", scrub(errorSummary(e)));
  }
  world.current = null;
}

// -------------------------------------------------------------------- setup

async function setup(world: World): Promise<void> {
  const { report, connection, cluster, template: t } = world;
  report.info(
    "setup",
    "where this runs",
    cluster === "devnet"
      ? "devnet, at a thousandth of Bench's sizes: 1 SOL here stands for 1,000"
      : "a local fork of mainnet (Surfpool), at Bench's real sizes"
  );

  report.info(
    "setup",
    "Meteora's SDK",
    `every DLMM Pro instruction here is built by @meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`
  );
  world.rows.sdk = `@meteora-ag/dlmm-pro-sdk ${SDK_VERSION}`;
  const here = await readDeployment(connection, DLMM_PRO_PROGRAM_ID);
  report.check(
    "setup",
    "DLMM Pro is deployed here",
    here !== null && here.executable,
    here
      ? `${DLMM_PRO_PROGRAM_ID.toBase58()}: last deployed at slot ${here.lastDeploySlot}, ${here.elfBytes} bytes, sha256 ${here.elfSha256.slice(0, 16)}…`
      : "program not found",
    here
  );
  const registry = await readDeployment(connection, ACCESS_REGISTRY_PROGRAM_ID);
  let mainnet = null;
  try {
    mainnet =
      cluster === "devnet"
        ? await readDeployment(
            new Connection(MAINNET_RPC_URL, "confirmed"),
            DLMM_PRO_PROGRAM_ID
          )
        : here;
  } catch {
    mainnet = null;
  }
  if (cluster === "devnet" && here) {
    report.info(
      "setup",
      "devnet's build against mainnet's",
      mainnet
        ? mainnet.elfSha256 === here.elfSha256
          ? "the same build"
          : `DIFFERENT builds: mainnet's was last deployed at slot ${mainnet.lastDeploySlot} (${mainnet.elfBytes} bytes, sha256 ${mainnet.elfSha256.slice(0, 16)}…). What devnet shows may not hold on mainnet; the run on the local fork of mainnet is the one on mainnet's build.`
        : "mainnet's build could not be read",
      { devnet: here, mainnet }
    );
  }
  world.rows.deployment = { here, accessRegistry: registry, mainnet };

  const off = (Number(t.snappedM0Lamports) / Number(t.m0Lamports) - 1) * 100;
  report.measure(
    "setup",
    "the floor on DLMM Pro's price grid",
    `tick spacing ${t.tickSpacing}: usable prices are ${((1.0001 ** t.tickSpacing - 1) * 100).toFixed(2)}% apart. The template's starting price is tick ${t.exactTick}; the nearest usable tick is ${t.floorTick}, a starting market cap of ${world.fmt(t.snappedM0Lamports)} (${off >= 0 ? "+" : ""}${off.toFixed(3)}% against the template's ${world.fmt(t.m0Lamports, 0)}). The range's top is tick ${t.topTick}.`
  );

  if (cluster === "devnet") {
    const balance = await connection.getBalance(world.w.payer.publicKey);
    report.check(
      "setup",
      "the payer holds enough devnet SOL",
      balance >= 14 * LAMPORTS_PER_SOL,
      `${(balance / LAMPORTS_PER_SOL).toFixed(3)} SOL (about 14 are in use at the peak; nearly all of it comes back)`
    );
  }
  await fund(world, world.w.owner, 300_000_000n, "fund the stand-in");
}

// -------------------------------------------------------- shared: a launch

async function launch(
  world: World,
  item: string,
  name: string,
  options: { closed?: boolean } = {}
): Promise<BenchPool> {
  const { report, dl, w, template: t } = world;
  await fund(world, w.owner, 100_000_000n, `${name}: the stand-in's rent`);
  const { pool, sent } = await launchPool(dl, w.owner, t, name, options);
  world.current = pool;
  const state = await fetchPool(dl, pool);
  if (!world.rows.feeSchedule) {
    // The market-cap scheduler as the pool stores it: cliff fee and reduction
    // per step (parts in 10^9), the step in basis points of the sqrt price,
    // how long it runs, and the number of steps.
    const data = Buffer.from(state.feeConfig.baseFee.data);
    const schedule = {
      mode: state.feeConfig.baseFee.baseFeeMode,
      cliffFeeNumerator: data.readBigUInt64LE(0),
      reductionFactor: data.readBigUInt64LE(8),
      sqrtPriceStepBps: data.readUInt32LE(16),
      schedulerExpirationDuration: data.readUInt32LE(20),
      numberOfPeriod: data.readUInt16LE(24),
    };
    world.rows.feeSchedule = schedule;
    const percent = (numerator: bigint) =>
      `${(Number(numerator) / 1e7).toFixed(2)}%`;
    report.check(
      "setup",
      "Bench's fee schedule exists on DLMM Pro, for as long as on DAMM v2",
      schedule.mode === 3 &&
        schedule.cliffFeeNumerator === 15_000_000n &&
        schedule.numberOfPeriod === 19 &&
        schedule.schedulerExpirationDuration === 0xffff_ffff,
      `the pool stores a market-cap schedule: ${percent(schedule.cliffFeeNumerator)} at the start, ${schedule.numberOfPeriod} steps of ${percent(schedule.reductionFactor)} down to ${percent(schedule.cliffFeeNumerator - BigInt(schedule.numberOfPeriod) * schedule.reductionFactor)}, one step for every ${schedule.sqrtPriceStepBps} basis points the sqrt price has risen; it runs for ${schedule.schedulerExpirationDuration.toLocaleString("en")} seconds (about 136 years), the longest a u32 holds. Meteora's cut of the fees is 20% in a launch pool, as on DAMM v2 today`,
      schedule
    );
  }
  const held = await reserves(dl, pool);
  const { slots } = await positionSlots(dl, pool.nft);
  report.check(
    item,
    `${name}: launched like a Bench token`,
    state.sqrtPrice.eq(t.floorSqrtPrice) &&
      state.collectFeeMode === 1 &&
      state.poolType === 2 &&
      held.lamports === 0n &&
      t.supply - held.tokens < 1_000n &&
      !slots[0].unlockedLiquidity.isZero(),
    `a launch pool against wrapped SOL at the floor (tick ${state.tickCurrentId}), fees in SOL only; the position holds ${tokens(held.tokens)} tokens and no SOL, from tick ${pool.mainRange.tickLowerId} to ${pool.mainRange.tickUpperId}. Pool ${world.link(sent.created)}, position ${world.link(sent.opened)}, supply ${world.link(sent.added)}`,
    {
      pool: pool.address,
      mint: pool.mint,
      computeUnits: {
        createPool: sent.created.computeUnits,
        openPosition: sent.opened.computeUnits,
        addSupply: sent.added.computeUnits,
      },
    }
  );
  return pool;
}

/** Holders buy `total` SOL worth in `parts` equal buys. */
async function holdersBuy(
  world: World,
  item: string,
  pool: BenchPool,
  total: number,
  parts: number
): Promise<Pool> {
  const { dl, w, report, template: t } = world;
  const each = world.sol(total / parts);
  await fund(
    world,
    w.holder,
    world.sol(total) + 100_000_000n,
    `${item}: fund the holder`
  );
  for (let i = 0; i < parts; i++) {
    await trade(dl, pool, w.holder, "buy", each, `${item}: buy ${i + 1}`);
  }
  const bought = await fetchPool(dl, pool);
  report.info(
    item,
    "holders bought",
    `${world.fmt(world.sol(total), 0)} in ${parts} buys: the price is ${timesFloor(bought.sqrtPrice, t.floorSqrtPrice).toFixed(2)} times the floor, the market cap ${world.fmt(marketCapLamports(bought.sqrtPrice, t.supply), 0)}`
  );
  return bought;
}

/** A usable tick at about `fraction` of the current price, from the pool's current tick. */
function tickAtFraction(world: World, state: Pool, fraction: number): number {
  const s = world.template.tickSpacing;
  const target =
    state.tickCurrentId + Math.round(Math.log(fraction) / Math.log(1.0001));
  return Math.floor(target / s) * s;
}

// ------------------------------------------------------- shared: the pull

interface PullParts {
  claimed: bigint;
  removedSol: bigint;
  removedTokens: bigint;
  saleIn: bigint;
  saleOut: bigint;
  bidPlaced: bigint;
  bidBack: bigint;
  tokensBack: bigint;
}

interface PullOutcome {
  sent: Sent;
  before: Pool;
  after: Pool;
  ownerSolGained: bigint;
  parts: PullParts;
  limits: Record<string, number>;
}

interface Sizes {
  inline: MessageStats;
  withTable: MessageStats;
  estimate: { withTable: MessageStats; inline: MessageStats };
}

/** How big a list of the stand-in's instructions is, three ways. */
function sizes(
  world: World,
  instructions: TransactionInstruction[],
  table: import("@solana/web3.js").AddressLookupTableAccount,
  orderNft: PublicKey | null
): Sizes {
  const { w } = world;
  return {
    inline: messageStats(compileMessage(w.payer.publicKey, instructions)),
    withTable: messageStats(
      compileMessage(w.payer.publicKey, instructions, { lookupTables: [table] })
    ),
    estimate: singleInstructionEstimate(w.payer.publicKey, instructions, {
      // Bench's own accounts, as script 10 counts them for DAMM v2.
      extraWritable: [Keypair.generate().publicKey],
      extraReadonly: [Keypair.generate().publicKey],
      // The creator signs; the stand-in and the order's NFT mint would be
      // PDAs that sign through invoke_signed.
      extraSigners: [Keypair.generate().publicKey],
      notSigners: [w.owner.publicKey, ...(orderNft ? [orderNft] : [])],
      lookupTables: [table],
    }),
  };
}

/**
 * Sends a pull as ONE transaction and measures it. The checks every
 * scenario shares are made here; what the price must do afterwards is the
 * scenario's own.
 */
async function pull(
  world: World,
  item: string,
  name: string,
  pool: BenchPool,
  plan: PullPlan
): Promise<PullOutcome> {
  const { report, dl, w } = world;
  const built = await buildPull(dl, pool, w.owner, plan);
  // A spike transaction is the old, small kind, so it needs a lookup table.
  const table = await createLookupTable(
    dl.ctx,
    tableAddresses(built.instructions, built.signers),
    `${item}: lookup table`
  );
  const { inline, withTable, estimate } = sizes(
    world,
    built.instructions,
    table,
    built.orderNft
  );

  const before = await fetchPool(dl, pool);
  const solBefore = await tokenAmount(dl, pool.ownerWsol);
  const sent = await sendIxs(dl.ctx, built.instructions, built.signers, name, {
    lookupTables: [table],
  });
  const after = await fetchPool(dl, pool);
  const solAfter = await tokenAmount(dl, pool.ownerWsol);
  const tokensLeft = await tokenAmount(dl, pool.ownerTokenX);

  const events = dlmmEvents(dl, sent);
  const sum = (event: string, field: string) =>
    eventsNamed(events, event).reduce(
      (total, e) => total + big(e.data[field] ?? 0),
      0n
    );
  const removals = eventsNamed(events, "evtRemoveLiquidity");
  const additions = eventsNamed(events, "evtAddLiquidity");
  const swaps = eventsNamed(events, "evtSwap");
  const isRange = plan.floorBid === "range";
  const parts: PullParts = {
    claimed: sum("evtClaimFee", "amountY"),
    removedSol: big(removals[0]?.data.amountY ?? 0),
    removedTokens: big(removals[0]?.data.amountX ?? 0),
    saleIn: big(swaps[0]?.data.amountIn ?? 0),
    saleOut: big(swaps[0]?.data.amountOut ?? 0),
    bidPlaced: isRange
      ? big(additions[0]?.data.amountY ?? 0)
      : plan.bidLamports,
    bidBack: isRange
      ? big(removals[1]?.data.amountY ?? 0)
      : sum("evtCancelLimitOrder", "ownerAmountY"),
    tokensBack: big(additions[additions.length - 1]?.data.amountX ?? 0),
  };
  const counts = instructionCounts(sent);
  const limits = {
    instructions: counts.topLevel,
    innerInstructions: counts.inner,
    trace: counts.total,
    depth: counts.depth,
    accounts: withTable.totalAccounts,
    signatures: withTable.signatures,
    bytesWithTable: sent.sizeBytes,
    bytesInline: inline.sizeBytes,
    computeUnits: sent.computeUnits,
    asOneInstructionAccounts: estimate.inline.totalAccounts,
    asOneInstructionBytes: estimate.inline.sizeBytes,
  };

  report.check(
    item,
    `${name}: the whole pull is one transaction`,
    withTable.sizeBytes <= TX_SIZE_LIMIT &&
      inline.sizeBytes <= V1_SIZE_LIMIT &&
      withTable.totalAccounts <= ACCOUNT_LIMIT &&
      counts.total <= TRACE_LIMIT &&
      // Inside Bench's program every call sits one level deeper.
      counts.depth + 1 <= DEPTH_LIMIT &&
      sent.computeUnits <= CU_LIMIT,
    `${world.link(sent)}: ${counts.topLevel} instructions and ${counts.inner} calls inside them (${counts.total} of ${TRACE_LIMIT}; DAMM v2's pull ${DAMM_PULL.trace}), the deepest ${counts.depth} levels down (${counts.depth + 1} of ${DEPTH_LIMIT} once Bench's program makes the calls), ${withTable.totalAccounts} accounts of ${ACCOUNT_LIMIT}, ${withTable.signatures} signatures, ${sent.sizeBytes} bytes with a lookup table, ${inline.sizeBytes} of ${V1_SIZE_LIMIT} with every account inline, ${sent.computeUnits.toLocaleString("en")} compute units (DAMM v2's ${DAMM_PULL.computeUnits.toLocaleString("en")})`,
    limits
  );
  report.measure(
    item,
    `${name}: the same work as one instruction of Bench's program (estimate)`,
    `${estimate.inline.totalAccounts} accounts, ${estimate.inline.signatures} signatures, ${estimate.inline.sizeBytes} bytes inline (DAMM v2's pull is ${DAMM_PULL.bytes})`
  );

  const gained = solAfter - solBefore;
  const expected =
    parts.claimed +
    parts.removedSol +
    parts.saleOut -
    parts.bidPlaced +
    parts.bidBack;
  report.check(
    item,
    `${name}: the SOL goes to the owner, and the tokens go back`,
    gained === expected && tokensLeft < 1_000n && parts.tokensBack > 0n,
    `the owner's side gained ${world.fmt(gained, 6)}: fees ${world.fmt(parts.claimed, 6)}, the position's SOL ${world.fmt(parts.removedSol, 6)}, the sale of ${tokens(parts.saleIn)} tokens ${world.fmt(parts.saleOut, 6)}, the floor bid ${world.fmt(parts.bidPlaced, 6)} out and ${world.fmt(parts.bidBack, 6)} back. ${tokens(parts.tokensBack)} tokens went back, tokens only; ${tokensLeft} base units stayed outside`,
    { parts, gained, expected, tokensLeft }
  );
  return {
    sent,
    before,
    after,
    ownerSolGained: gained,
    parts,
    limits,
  };
}

/** What the price did, in words. */
function priceMove(world: World, before: Pool, after: Pool): string {
  const t = world.template;
  const from = timesFloor(before.sqrtPrice, t.floorSqrtPrice);
  const to = timesFloor(after.sqrtPrice, t.floorSqrtPrice);
  const fall = (1 - to / from) * 100;
  return `from ${from.toFixed(2)} times the floor (market cap ${world.fmt(marketCapLamports(before.sqrtPrice, t.supply), 0)}) to ${to.toFixed(6)} times (tick ${after.tickCurrentId}), a fall of ${fall.toFixed(3)}%`;
}

/** The sale's amount for a pool as it is now, and what it rests on. */
async function count(
  world: World,
  pool: BenchPool,
  bidLamports: bigint
): Promise<{ snapshot: Snapshot; count: SaleCount; liquidity: BN }> {
  const snapshot = await takeSnapshot(world.dl, pool, true);
  const { slots } = await positionSlots(world.dl, pool.nft);
  const liquidity = slots[0].unlockedLiquidity;
  return {
    snapshot,
    liquidity,
    count: countSale({
      snapshot,
      pool,
      liquidity,
      floorBidCapacity: orderCapacity(
        bidLamports,
        world.template.floorSqrtPrice
      ),
    }),
  };
}

/** The SOL a floor bid needs to take `tokenAmount` tokens at the floor, with a little on top. */
function bidFor(world: World, tokenAmount: bigint): bigint {
  const sqrt = big(world.template.floorSqrtPrice);
  return (tokenAmount * sqrt * sqrt) / (1n << 128n) + world.sol(0.001);
}

function describeCount(
  world: World,
  c: SaleCount,
  bidLamports: bigint,
  saleInput: bigint
): string {
  return `${tokens(c.vaultTokens)} tokens are unsold, so at most ${tokens(c.cap)} may be sold. The whole pool takes ${tokens(c.wholePoolToFloor)} on the way to the floor, Bench's own position ${tokens(c.ownShare)} of that, other people's bids ${tokens(c.othersToFloor)}. The floor bid holds ${world.fmt(bidLamports, 6)}; the sale is ${tokens(saleInput)} tokens`;
}

function summary(c: SaleCount): Record<string, unknown> {
  return {
    vaultTokens: c.vaultTokens,
    cap: c.cap,
    wholePoolToFloor: c.wholePoolToFloor,
    ownShare: c.ownShare,
    othersToFloor: c.othersToFloor,
    reachesFloor: c.reachesFloor,
    saleInput: c.saleInput,
    floorFill: c.floorFill,
    stop: c.stop,
  };
}

/** What the program answers a holder's sale when nobody bids: the error's name, or null if it went through. */
async function saleRefused(
  world: World,
  pool: BenchPool
): Promise<string | null> {
  const { dl, w } = world;
  const amount = new BN(1_000_000);
  let tickArrays: PublicKey[] = [];
  try {
    const quoted = await dl.client.pool.quoteExactIn({
      pool: pool.address,
      inputAmount: amount,
      swapForY: true,
      swapper: w.holder.publicKey,
      maxTickArrays: MAX_TICK_ARRAYS,
    });
    if (quoted.quote.amountLeft.isZero()) return null;
    tickArrays = quoted.tickArrays;
  } catch (e) {
    // The SDK refuses to quote where no liquidity lies in that direction.
    return `the SDK's quote: ${e instanceof Error ? e.message.split("\n")[0] : String(e)}`;
  }
  const { tx } = await dl.client.pool.swap({
    pool: pool.address,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    user: w.holder.publicKey,
    swapForY: true,
    tickArrays,
    parameters: { inputAmount: amount, minimumOutputAmount: new BN(0) },
  });
  const sim = await simulateIxs(dl.ctx.connection, tx.instructions, [
    w.payer,
    w.holder,
  ]);
  return sim.err === null ? null : `the program: ${errorName(sim.err)}`;
}

/** After a pull that reached the floor: nothing to sell into, and the next buy starts there. */
async function afterTheFloor(
  world: World,
  item: string,
  name: string,
  pool: BenchPool,
  after: Pool,
  /** Whether outsiders traded here: what they earned in fees then waits in the pool for them. */
  outsiders: boolean
): Promise<void> {
  const { report, dl, template: t } = world;
  const held = await reserves(dl, pool);
  const owed =
    big(after.protocolFeeY) +
    big(after.poolPartner.pendingFeeY) +
    (await claimableSol(dl, pool));
  const rest = held.lamports - owed;
  const detail = `the pool's SOL account holds ${world.fmt(held.lamports, 6)}: Meteora's cut of the trading fees, waiting for Meteora, and what Bench's position can still claim, together ${world.fmt(owed, 6)}`;
  if (outsiders) {
    report.measure(
      item,
      `${name}: what is left in the pool's SOL account`,
      `${detail}; the other ${world.fmt(rest, 6)} is the trading fee the outsiders' bids earned on the pull's sale, theirs to claim. None of it is a bid anyone can sell into`,
      { reserve: held.lamports, owed, outsidersFees: rest }
    );
  } else {
    report.check(
      item,
      `${name}: no SOL is left in the pool for anyone to sell into`,
      rest < 10n,
      detail,
      { reserve: held.lamports, owed }
    );
  }
  const refused = await saleRefused(world, pool);
  report.check(
    item,
    `${name}: right after the pull nobody can sell`,
    refused !== null,
    refused ?? "a sale went through"
  );
  const paid = world.sol(0.01);
  const buy = await trade(
    dl,
    pool,
    world.w.holder,
    "buy",
    paid,
    `${item}: a small buy after the pull`
  );
  const afterBuy = await fetchPool(dl, pool);
  // A buy that runs along the curve from the floor to the price it ends at
  // gets `paid / sqrt(floor * end)` tokens, less the fee (1.5% at the floor).
  const got = big(buy.quote.transferFeeExcludedOutAmount);
  const alongTheCurve =
    Number(
      (got * big(t.floorSqrtPrice) * big(afterBuy.sqrtPrice) * 1_000_000n) /
        (paid << 128n)
    ) / 1e6;
  report.check(
    item,
    `${name}: the next buy starts at the floor`,
    afterBuy.sqrtPrice.gt(t.floorSqrtPrice) &&
      alongTheCurve > 0.97 &&
      alongTheCurve <= 1,
    `${world.fmt(paid, 6)} bought ${tokens(got)} tokens and left the price at ${timesFloor(afterBuy.sqrtPrice, t.floorSqrtPrice).toFixed(4)} times the floor: ${(alongTheCurve * 100).toFixed(2)}% of what the curve gives from exactly the floor to there, the rest being the trading fee. ${world.link(buy.sent)}`
  );
}

// -------------------------------------------------------------- scenario A

async function scenarioA(world: World): Promise<void> {
  for (const [key, floorBid, sized] of [
    ["A1", "order", "counted"],
    ["A2", "range", "counted"],
    ["A3", "order", "the whole half"],
  ] as const) {
    await withoutOutsiders(world, key, floorBid, sized);
  }
}

async function withoutOutsiders(
  world: World,
  item: string,
  floorBid: FloorBid,
  sized: "counted" | "the whole half"
): Promise<void> {
  const { report, template: t } = world;
  const name = `${item} (floor bid: ${floorBid === "order" ? "a buy order at the floor" : "SOL-only liquidity below the floor"}, ${sized === "counted" ? "amount worked out" : "big enough for the whole half"})`;
  const pool = await launch(world, item, item);
  await holdersBuy(world, item, pool, 1_000, 5);

  // A small bid needs the amount worked out. One that can take the whole
  // half makes any amount up to the half safe, so the pull sells the half.
  const first = await count(world, pool, world.sol(0.001));
  const bidLamports =
    sized === "counted" ? world.sol(0.001) : bidFor(world, first.count.cap);
  const saleInput =
    sized === "counted" ? first.count.saleInput : first.count.cap;
  report.info(
    item,
    "the sale's amount, worked out locally from one read of the pool",
    describeCount(world, first.count, bidLamports, saleInput),
    { count: summary(first.count), bidLamports, saleInput }
  );

  const outcome = await pull(world, item, name, pool, {
    floorBid,
    bidLamports,
    saleInput,
    swapTickArrays: first.count.swapTickArrays,
    restart: { slot: "main" },
    claimFees: true,
  });
  const { after } = outcome;
  const onFloor = after.sqrtPrice.eq(t.floorSqrtPrice);
  const belowBy = (1 - timesFloor(after.sqrtPrice, t.floorSqrtPrice)) * 100;
  report.check(
    item,
    floorBid === "order"
      ? `${name}: the price lands exactly on the floor`
      : `${name}: the price lands within one step below the floor`,
    floorBid === "order"
      ? onFloor
      : after.tickCurrentId >= pool.floorRange.tickLowerId &&
          after.tickCurrentId < t.floorTick,
    `${priceMove(world, outcome.before, after)}${onFloor ? ": exactly the floor" : `: ${belowBy.toFixed(4)}% below the floor`}`
  );
  const cost =
    outcome.parts.bidPlaced - outcome.parts.bidBack - outcome.parts.saleOut;
  report.measure(
    item,
    `${name}: what the floor bid cost`,
    `${world.fmt(cost, 9)}: the pull sells ${tokens(outcome.parts.saleIn)} tokens into its own bid and gets its SOL back less the trading fee on that part${floorBid === "range" ? " (most of that fee stays claimable by the position)" : ""}`,
    { cost }
  );
  await afterTheFloor(world, item, name, pool, after, false);
  world.rows[item] = {
    name,
    pool: pool.address,
    count: summary(first.count),
    limits: outcome.limits,
    parts: outcome.parts,
    floorBidCost: cost,
  };
  await settle(world, pool);
}

// -------------------------------------------------------------- scenario B

/** Other people's bids that take less than half the unsold tokens: the sale goes through them. */
async function scenarioB(world: World): Promise<void> {
  const { report, dl, w, template: t } = world;
  const item = "B";
  const name = "B (outsiders' bids under the half)";
  const pool = await launch(world, item, item);
  const bought = await holdersBuy(world, item, pool, 10_000, 5);

  await fund(world, w.outsider, world.sol(151) + 100_000_000n, "B: outsider");
  const range: TickRange = {
    tickLowerId: tickAtFraction(world, bought, 0.4),
    tickUpperId: tickAtFraction(world, bought, 0.5),
  };
  const rangeBid = await openRangeBid(
    dl,
    pool,
    w.outsider,
    range,
    world.sol(100),
    "B: an outsider's liquidity bid"
  );
  const orderTick = tickAtFraction(world, bought, 0.1);
  const orderBid = await openLimitBid(
    dl,
    pool,
    w.outsider,
    [{ id: orderTick, lamports: world.sol(50) }],
    "B: an outsider's buy order"
  );
  report.info(
    item,
    "outsiders bid below the market",
    `${world.fmt(world.sol(100), 0)} as liquidity between 40% and 50% of the price (ticks ${range.tickLowerId} to ${range.tickUpperId}): ${world.link(rangeBid.sent)}; and ${world.fmt(world.sol(50), 0)} as a buy order at 10% of the price (tick ${orderTick}): ${world.link(orderBid.sent)}`
  );

  const bidLamports = world.sol(0.001);
  const { count: c } = await count(world, pool, bidLamports);
  report.check(
    item,
    `${name}: worked out locally, the bids take less than half`,
    c.reachesFloor && c.othersToFloor > 0n && c.othersToFloor < c.cap,
    describeCount(world, c, bidLamports, c.saleInput),
    { count: summary(c) }
  );
  const outcome = await pull(world, item, name, pool, {
    floorBid: "order",
    bidLamports,
    saleInput: c.saleInput,
    swapTickArrays: c.swapTickArrays,
    restart: { slot: "main" },
    claimFees: true,
  });
  report.check(
    item,
    `${name}: the sale goes through their bids and lands exactly on the floor`,
    outcome.after.sqrtPrice.eq(t.floorSqrtPrice),
    `${priceMove(world, outcome.before, outcome.after)}. The sale of ${tokens(outcome.parts.saleIn)} tokens brought ${world.fmt(outcome.parts.saleOut, 4)}: the outsiders' ${world.fmt(world.sol(150), 0)}, less the trading fee, went to the owner`
  );
  report.check(
    item,
    `${name}: the amount worked out beforehand was right to the unit`,
    outcome.parts.saleIn === c.saleInput &&
      outcome.parts.bidBack > 0n &&
      outcome.parts.bidBack < bidLamports,
    `the sale ended inside the floor bid: ${world.fmt(outcome.parts.bidBack, 9)} of its ${world.fmt(bidLamports, 6)} came back unspent, the rest bought the last ${tokens(c.floorFill)} tokens`
  );
  await afterTheFloor(world, item, name, pool, outcome.after, true);
  world.rows[item] = {
    name,
    pool: pool.address,
    count: summary(c),
    limits: outcome.limits,
    parts: outcome.parts,
  };
  await settle(world, pool);
}

// --------------------------------------------------------- scenarios C, D

/** Bids that take more than half: the sale stops in them. Then the market falls below the new cycle. */
async function scenarioCD(world: World): Promise<void> {
  const { report, dl, w, template: t } = world;
  const item = "C";
  const name = "C (outsiders' bids over the half)";
  const pool = await launch(world, item, item);
  const bought = await holdersBuy(world, item, pool, 10_000, 5);

  await fund(world, w.outsider, world.sol(3_101) + 100_000_000n, "C: outsider");
  const wallTick = tickAtFraction(world, bought, 0.5);
  const wall = await openLimitBid(
    dl,
    pool,
    w.outsider,
    [{ id: wallTick, lamports: world.sol(3_000) }],
    "C: an outsider's buy wall"
  );
  // Buy orders, not liquidity: a filled order just holds its tokens, where
  // filled liquidity offers them for sale again on the way back up.
  const lowTick = tickAtFraction(world, bought, 0.1);
  const low = await openLimitBid(
    dl,
    pool,
    w.outsider,
    [{ id: lowTick, lamports: world.sol(100) }],
    "C: an outsider's lower buy order"
  );
  report.info(
    item,
    "outsiders bid below the market",
    `a buy wall of ${world.fmt(world.sol(3_000), 0)} at half the price (tick ${wallTick}): ${world.link(wall.sent)}; and a buy order of ${world.fmt(world.sol(100), 0)} at 10% of the price (tick ${lowTick}): ${world.link(low.sent)}`
  );

  const bidLamports = world.sol(0.001);
  const { count: c } = await count(world, pool, bidLamports);
  const stop = c.stop;
  report.check(
    item,
    `${name}: worked out locally, the bids take more than half`,
    !c.reachesFloor && stop !== null,
    `${describeCount(world, c, bidLamports, c.saleInput)}. The sale is expected to stop at ${stop ? timesFloor(stop.sqrtPrice, t.floorSqrtPrice).toFixed(2) : "?"} times the floor (tick ${stop?.tickId})`,
    { count: summary(c) }
  );
  if (!stop) return;

  // The tokens go back from the first usable tick above where the sale stops.
  const cycle: TickRange = {
    tickLowerId: firstUsableTickAbove(stop.tickId, t.tickSpacing),
    tickUpperId: t.topTick,
  };
  const outcome = await pull(world, item, name, pool, {
    floorBid: "order",
    bidLamports,
    saleInput: c.saleInput,
    swapTickArrays: c.swapTickArrays,
    restart: { slot: "new", index: 2, range: cycle },
    claimFees: true,
  });
  const { after } = outcome;
  report.check(
    item,
    `${name}: the sale stops inside their bid, where the local count said`,
    after.sqrtPrice.eq(stop.sqrtPrice) &&
      after.tickCurrentId === stop.tickId &&
      outcome.parts.saleIn === c.cap,
    `${priceMove(world, outcome.before, after)}. It sold the half, ${tokens(outcome.parts.saleIn)} tokens, for ${world.fmt(outcome.parts.saleOut, 2)} of the outsiders' SOL, which went to the owner`
  );
  const { slots } = await positionSlots(dl, pool.nft);
  report.check(
    item,
    `${name}: the floor bid comes back untouched, and the tokens go back at once`,
    outcome.parts.bidBack === bidLamports &&
      slots[0].unlockedLiquidity.isZero() &&
      !slots[2].unlockedLiquidity.isZero(),
    `all ${world.fmt(bidLamports, 6)} of the floor bid came back. ${tokens(outcome.parts.tokensBack)} tokens went into a new range of the same position, from tick ${cycle.tickLowerId} (${timesFloor(getSqrtPriceFromTickId(cycle.tickLowerId), t.floorSqrtPrice).toFixed(2)} times the floor) up: nothing waits for the price to fall further`
  );
  world.rows[item] = {
    name,
    pool: pool.address,
    count: summary(c),
    limits: outcome.limits,
    parts: outcome.parts,
    cycle,
  };

  if (SCENARIOS.has("D")) await scenarioD(world, pool, cycle);
  await settle(world, pool);
}

/** The most a holder can sell into the bids that are left: everything they take. */
async function sellIntoBids(
  world: World,
  item: string,
  pool: BenchPool,
  label: string
): Promise<{ sent: Sent; tokensSold: bigint; lamports: bigint } | null> {
  const { dl, w } = world;
  let snapshot: Snapshot;
  try {
    snapshot = await takeSnapshot(dl, pool, true);
  } catch {
    return null;
  }
  const held = await tokenAmount(dl, traderTokens(pool, w.holder.publicKey));
  let lo = 0n;
  let hi = held;
  while (lo < hi) {
    const mid = (lo + hi + 1n) / 2n;
    let fits = false;
    try {
      fits = snapshot.quote(mid)?.amountLeft.isZero() ?? false;
    } catch {
      fits = false;
    }
    if (fits) lo = mid;
    else hi = mid - 1n;
  }
  if (lo === 0n) return null;
  const { sent, quote } = await trade(
    dl,
    pool,
    w.holder,
    "sell",
    lo,
    `${item}: ${label}`
  );
  return {
    sent,
    tokensSold: lo,
    lamports: big(quote.transferFeeExcludedOutAmount),
  };
}

async function scenarioD(
  world: World,
  pool: BenchPool,
  cycle: TickRange
): Promise<void> {
  const { report, dl, w, template: t } = world;
  const cycleStart = getSqrtPriceFromTickId(cycle.tickLowerId);

  // --- holders sell everything the outsiders' bids still take
  const sold = await sellIntoBids(
    world,
    "D",
    pool,
    "holders sell into the bids"
  );
  const fallen = await fetchPool(dl, pool);
  const dust = world.sol(0.0001) < 1_000n ? 1_000n : world.sol(0.0001);
  // Where the SDK says a first small buy would end: at the cycle, if nothing
  // is for sale in between.
  const firstBuyQuote = (await takeSnapshot(dl, pool, false)).quote(dust);
  const jump =
    (timesFloor(cycleStart, t.floorSqrtPrice) /
      timesFloor(fallen.sqrtPrice, t.floorSqrtPrice) -
      1) *
    100;
  report.check(
    "D",
    "D: holders sell into what is left of the bids, and the market ends below the new cycle",
    sold !== null &&
      fallen.tickCurrentId < cycle.tickLowerId &&
      fallen.liquidity.isZero() &&
      firstBuyQuote !== null &&
      firstBuyQuote.nextSqrtPrice.gte(cycleStart),
    sold
      ? `holders sold ${tokens(sold.tokensSold)} tokens for ${world.fmt(sold.lamports, 2)}: ${world.link(sold.sent)}. Now the last trade is at ${timesFloor(fallen.sqrtPrice, t.floorSqrtPrice).toFixed(2)} times the floor (tick ${fallen.tickCurrentId}) and the cheapest tokens for sale are at ${timesFloor(cycleStart, t.floorSqrtPrice).toFixed(2)} times (tick ${cycle.tickLowerId}), with nothing in between: a first buy lifts the price ${jump.toFixed(0)}% before it buys a token`
      : "nothing could be sold"
  );

  // --- D1: the stand-in buys a little across the empty stretch
  await fund(world, w.owner, dust + 200_000_000n, "D1: the stand-in's SOL");
  const firstBuy = await trade(
    dl,
    pool,
    w.owner,
    "buy",
    dust,
    "D1: the stand-in's small buy across the empty stretch"
  );
  const lifted = await fetchPool(dl, pool);
  const counts = instructionCounts(firstBuy.sent);
  report.check(
    "D1",
    "D1: a buy crosses the empty prices, and the price is where the tokens are",
    lifted.sqrtPrice.gte(cycleStart) &&
      lifted.tickCurrentId >= cycle.tickLowerId &&
      !firstBuy.quote.transferFeeExcludedOutAmount.isZero(),
    `the stand-in bought ${tokens(firstBuy.quote.transferFeeExcludedOutAmount, 6)} tokens for ${world.fmt(dust, 9)} (${dust} lamports): the price went from ${timesFloor(fallen.sqrtPrice, t.floorSqrtPrice).toFixed(2)} to ${timesFloor(lifted.sqrtPrice, t.floorSqrtPrice).toFixed(2)} times the floor in one swap: ${world.link(firstBuy.sent)}. ${firstBuy.sent.computeUnits.toLocaleString("en")} compute units, ${counts.total} calls`,
    {
      lamports: dust,
      computeUnits: firstBuy.sent.computeUnits,
      trace: counts.total,
      from: fallen.tickCurrentId,
      to: lifted.tickCurrentId,
    }
  );

  // --- the market falls below the cycle again, for D2
  await fund(world, w.outsider, world.sol(2) + 100_000_000n, "D2: outsider");
  const lowTick =
    Math.floor(fallen.tickCurrentId / t.tickSpacing) * t.tickSpacing;
  await openLimitBid(
    dl,
    pool,
    w.outsider,
    [{ id: lowTick, lamports: world.sol(1) }],
    "D2: another low buy order"
  );
  const soldAgain = await sellIntoBids(
    world,
    "D2",
    pool,
    "holders sell into the new bid"
  );
  const fallenAgain = await fetchPool(dl, pool);
  report.check(
    "D2",
    "D2: the market is below the cycle again",
    soldAgain !== null && fallenAgain.tickCurrentId < cycle.tickLowerId,
    `after another buy order at tick ${lowTick} and holders' sales into it, the last trade is at ${timesFloor(fallenAgain.sqrtPrice, t.floorSqrtPrice).toFixed(2)} times the floor (tick ${fallenAgain.tickCurrentId})`
  );

  // --- D2: the stand-in moves the unsold tokens down to the market
  const moved: TickRange = {
    tickLowerId: firstUsableTickAbove(fallenAgain.tickCurrentId, t.tickSpacing),
    tickUpperId: t.topTick,
  };
  const accounts = {
    pool: pool.address,
    nftMint: pool.nft,
    owner: w.owner.publicKey,
    signer: w.owner.publicKey,
    tokenXMint: pool.mint,
    tokenYMint: NATIVE_MINT,
    userTokenX: pool.ownerTokenX,
    userTokenY: pool.ownerWsol,
  };
  const emptied = await dl.client.position.removeLiquidityByBps({
    ...accounts,
    tickRanges: [cycle],
    parameters: {
      minAmountX: new BN(0),
      minAmountY: new BN(0),
      expectedLayoutVersion: null,
      bps: 10_000,
      bitmap: liquidityBitmap([2]),
    },
  });
  const expanded = await dl.client.position.expandPosition({
    pool: pool.address,
    signer: w.owner.publicKey,
    payer: w.payer.publicKey,
    nftMint: pool.nft,
    owner: w.owner.publicKey,
    tickRanges: [moved],
  });
  const moveIxs = [
    ...emptied.tx.instructions,
    ...expanded.tx.instructions,
    ...(await addTokensOnly(dl, pool, w.owner, 3, moved)),
  ];
  const signers = [w.payer, w.owner];
  const table = await createLookupTable(
    dl.ctx,
    tableAddresses(moveIxs, signers),
    "D2: lookup table"
  );
  const moveSizes = sizes(world, moveIxs, table, null);
  const solBefore = await tokenAmount(dl, pool.ownerWsol);
  const move = await sendIxs(
    dl.ctx,
    moveIxs,
    signers,
    "D2: move the tokens down",
    {
      lookupTables: [table],
    }
  );
  const afterMove = await fetchPool(dl, pool);
  const { slots } = await positionSlots(dl, pool.nft);
  const moveCounts = instructionCounts(move);
  const solAfter = await tokenAmount(dl, pool.ownerWsol);
  report.check(
    "D2",
    "D2: the unsold tokens move down to the market in one transaction",
    slots[2].unlockedLiquidity.isZero() &&
      !slots[3].unlockedLiquidity.isZero() &&
      afterMove.sqrtPrice.eq(fallenAgain.sqrtPrice) &&
      (await tokenAmount(dl, pool.ownerTokenX)) < 1_000n,
    `${world.link(move)}: the tokens left the range from tick ${cycle.tickLowerId} and went into a new one from tick ${moved.tickLowerId} (${timesFloor(getSqrtPriceFromTickId(moved.tickLowerId), t.floorSqrtPrice).toFixed(2)} times the floor), the first usable price above the market; the price didn't move. ${moveCounts.topLevel} instructions and ${moveCounts.inner} calls inside them, ${moveSizes.withTable.totalAccounts} accounts, ${move.sizeBytes} bytes with a lookup table (${moveSizes.inline.sizeBytes} inline), ${move.computeUnits.toLocaleString("en")} compute units. The SOL that buyers had paid into the old range, ${world.fmt(solAfter - solBefore, 9)}, came out to the owner's side`,
    {
      computeUnits: move.computeUnits,
      trace: moveCounts.total,
      accounts: moveSizes.withTable.totalAccounts,
      bytesInline: moveSizes.inline.sizeBytes,
      moved,
    }
  );
  const nextBuy = await trade(
    dl,
    pool,
    w.holder,
    "buy",
    world.sol(0.01),
    "D2: a small buy after the move"
  );
  const afterBuy = await fetchPool(dl, pool);
  const lift =
    (timesFloor(afterBuy.sqrtPrice, t.floorSqrtPrice) /
      timesFloor(fallenAgain.sqrtPrice, t.floorSqrtPrice) -
      1) *
    100;
  report.check(
    "D2",
    "D2: the next buy starts right above the market",
    afterBuy.tickCurrentId >= moved.tickLowerId && lift < 3,
    `${world.fmt(world.sol(0.01), 6)} bought ${tokens(nextBuy.quote.transferFeeExcludedOutAmount, 4)} tokens and lifted the price ${lift.toFixed(2)}%: ${world.link(nextBuy.sent)}`
  );
  world.rows.D = {
    firstBuy: {
      lamports: dust,
      computeUnits: firstBuy.sent.computeUnits,
      trace: counts.total,
    },
    move: {
      computeUnits: move.computeUnits,
      trace: moveCounts.total,
      accounts: moveSizes.withTable.totalAccounts,
      bytesInline: moveSizes.inline.sizeBytes,
    },
  };
}

// -------------------------------------------------------------- scenario E

/** Why a pull that no longer fits the pool was refused, in words. */
function refusal(error: string | null): string {
  if (error === null) return "it goes through";
  if (error.startsWith("NotConsumingFullAmountIn")) {
    return `refused with ${error}: the pool can't take the whole sale with the tick arrays the pull names`;
  }
  if (error.startsWith("ExceededSlippage")) {
    return `refused with ${error}: the sale stops above the floor, and the tokens can't go back at the floor, tokens only, from there`;
  }
  return `refused with ${error}`;
}

/** What happens to a pull whose amount no longer fits the pool: simulations, then one real pull. */
async function scenarioE(world: World): Promise<void> {
  const { report, dl, w, template: t } = world;
  const item = "E";
  const s = t.tickSpacing;
  const pool = await launch(world, item, item);
  const bought = await holdersBuy(world, item, pool, 1_000, 5);
  await fund(world, w.outsider, world.sol(81) + 300_000_000n, "E: outsider");
  const firstRange: TickRange = {
    tickLowerId: tickAtFraction(world, bought, 0.4),
    tickUpperId: tickAtFraction(world, bought, 0.5),
  };
  const first = await openRangeBid(
    dl,
    pool,
    w.outsider,
    firstRange,
    world.sol(20),
    "E: an outsider's bid"
  );

  // Liquidity and orders live in tick arrays of 128 usable ticks each. A
  // swap is handed the arrays it passes; these are all of them between the
  // market and the floor, whether anything is in them or not.
  const arrayOf = (tickId: number) => tickIndexFromId(tickId, s);
  const arraysDown: number[] = [];
  for (let i = arrayOf(bought.tickCurrentId); i >= arrayOf(t.floorTick); i--) {
    arraysDown.push(i);
  }
  const everyArray = arraysDown.map((i) => deriveTickArray(pool.address, i));
  // A range inside the first bid's array, and one in an array nothing is in.
  const sameArray: TickRange = {
    tickLowerId: firstRange.tickLowerId - 4 * s,
    tickUpperId: firstRange.tickLowerId - 2 * s,
  };
  const emptyIndex = arraysDown.find(
    (i) =>
      i !== arrayOf(bought.tickCurrentId) &&
      i !== arrayOf(firstRange.tickLowerId) &&
      i !== arrayOf(firstRange.tickUpperId) &&
      i !== arrayOf(t.floorTick)
  );
  if (
    emptyIndex === undefined ||
    arrayOf(sameArray.tickLowerId) !== arrayOf(firstRange.tickLowerId)
  ) {
    report.info(
      item,
      "E: skipped at this tick spacing",
      emptyIndex === undefined
        ? `only ${arraysDown.length} tick arrays lie between the market and the floor here, so there is no empty one for a late bid to land in: the pull names them all anyway`
        : "the first bid lies at the lower edge of its tick array here, so a second one can't be placed beside it in the same array"
    );
    await settle(world, pool);
    return;
  }
  const otherArray: TickRange = {
    tickLowerId: emptyIndex * 128 * s + 10 * s,
    tickUpperId: emptyIndex * 128 * s + 12 * s,
  };

  /** Builds a pull for the pool as it is now; `simulate` runs it against the pool as it is later. */
  const prepare = async (
    label: string,
    sized: "counted" | "the whole half",
    options: { extraTokens?: bigint; everyArray?: boolean } = {}
  ) => {
    const small = world.sol(0.001);
    const probe = await count(world, pool, small);
    const bidLamports =
      sized === "counted" ? small : bidFor(world, probe.count.cap);
    const saleInput =
      (sized === "counted" ? probe.count.saleInput : probe.count.cap) +
      (options.extraTokens ?? 0n);
    const built = await buildPull(dl, pool, w.owner, {
      floorBid: "order",
      bidLamports,
      saleInput,
      swapTickArrays: options.everyArray
        ? everyArray
        : probe.count.swapTickArrays,
      restart: { slot: "main" },
      claimFees: true,
    });
    const table = await createLookupTable(
      dl.ctx,
      tableAddresses(built.instructions, built.signers),
      `E: lookup table (${label})`
    );
    const simulate = async () => {
      const sim = await simulateWithAccounts(
        dl.ctx.connection,
        built.instructions,
        built.signers,
        [pool.address],
        { lookupTables: [table] }
      );
      const state =
        sim.err === null && sim.accounts[0]
          ? decodePool(dl, sim.accounts[0])
          : null;
      return {
        ok: sim.err === null,
        error: sim.err === null ? null : errorName(sim.err),
        onFloor: state ? state.sqrtPrice.eq(t.floorSqrtPrice) : false,
        computeUnits: sim.unitsConsumed,
      };
    };
    return {
      built,
      table,
      count: probe.count,
      bidLamports,
      saleInput,
      simulate,
    };
  };

  // --- a sale that is too large for a small floor bid
  const capacity = orderCapacity(world.sol(0.001), t.floorSqrtPrice);
  const fitting = await prepare("fitting", "counted");
  const tooLarge = await prepare("too large", "counted", {
    extraTokens: 2n * capacity,
  });
  const [fits, over] = [await fitting.simulate(), await tooLarge.simulate()];
  report.check(
    item,
    "E: a sale larger than the pool can take fails whole",
    fits.ok && fits.onFloor && !over.ok,
    `with a floor bid of ${world.fmt(world.sol(0.001), 6)}, which takes ${tokens(capacity)} tokens: the amount worked out (${tokens(fitting.saleInput)} tokens) lands on the floor in a simulation. ${tokens(tooLarge.saleInput)} tokens, more than the bid can take, is ${refusal(over.error)}. Nothing moves`
  );

  // --- a bid added after the amount was worked out
  const second = await openRangeBid(
    dl,
    pool,
    w.outsider,
    sameArray,
    world.sol(20),
    "E: a second bid, placed after the amount was worked out"
  );
  const staleAfterAdd = await fitting.simulate();
  report.check(
    item,
    "E: a bid added after the amount was worked out makes the pull fail whole",
    !staleAfterAdd.ok,
    `an outsider added ${world.fmt(world.sol(20), 0)} of bids (${world.link(second.sent)}). The pull built before is ${refusal(staleAfterAdd.error)}. Nothing moves, and a pull built again goes through. A program could decide there instead of failing; a wallet's transaction can't`
  );

  // --- a bid removed after the amount was worked out
  const withBoth = await prepare("both bids", "counted");
  const both = await withBoth.simulate();
  const removal = await closeRangeBid(
    dl,
    pool,
    w.outsider,
    second,
    "E: the second bid is taken back"
  );
  const staleAfterRemoval = await withBoth.simulate();
  report.check(
    item,
    "E: a bid removed after the amount was worked out makes the pull fail whole",
    both.ok && both.onFloor && !staleAfterRemoval.ok,
    `the pull worked out with both bids in the pool (${tokens(withBoth.saleInput)} tokens) lands on the floor in a simulation. After the outsider took one bid back (${world.link(removal)}), the same pull carries the tokens that bid would have taken into the small floor bid, and is ${refusal(staleAfterRemoval.error)}`
  );

  // --- a floor bid for the whole half: no amount to work out. Two ways to
  // name the tick arrays: those that hold bids now, or every one down to
  // the floor.
  const named = await prepare("the half, arrays with bids", "the whole half");
  const all = await prepare("the half, every array", "the whole half", {
    everyArray: true,
  });
  const existing = await dl.ctx.connection.getMultipleAccountsInfo(everyArray);
  const missing = arraysDown.filter((_, i) => existing[i] === null);
  const firstTry = await all.simulate();
  let allBuilt = firstTry;
  let created = 0;
  if (!allBuilt.ok && missing.length > 0) {
    // Anyone may create an empty tick array; try again once they all exist.
    for (const index of missing) {
      const { tx } = await dl.client.pool.initializeTickArray({
        pool: pool.address,
        index,
        funder: w.payer.publicKey,
      });
      await sendIxs(
        dl.ctx,
        tx.instructions,
        [w.payer],
        "E: create a tick array"
      );
      created++;
    }
    allBuilt = await all.simulate();
  }
  const namedBuilt = await named.simulate();
  const third = await openRangeBid(
    dl,
    pool,
    w.outsider,
    otherArray,
    world.sol(20),
    "E: a bid in a tick array nothing was in"
  );
  const [namedAfterAdd, allAfterAdd] = [
    await named.simulate(),
    await all.simulate(),
  ];
  await closeRangeBid(dl, pool, w.outsider, third, "E: that bid taken back");
  await closeRangeBid(
    dl,
    pool,
    w.outsider,
    first,
    "E: the first bid taken back"
  );
  const [namedAfterRemoval, allAfterRemoval] = [
    await named.simulate(),
    await all.simulate(),
  ];
  const say = (r: { ok: boolean; onFloor: boolean; error: string | null }) =>
    r.ok
      ? r.onFloor
        ? "lands on the floor"
        : "goes through"
      : refusal(r.error);
  report.measure(
    item,
    "E: a floor bid for the whole half, naming the tick arrays that hold bids",
    `one pull, built once: it sells the half (${tokens(named.saleInput)} tokens) into whatever bids are there and its own floor bid of ${world.fmt(named.bidLamports, 4)}. As built: ${say(namedBuilt)}. After an outsider placed a bid in a tick array nothing was in (${world.link(third.sent)}): ${say(namedAfterAdd)}. After every outside bid was taken back: ${say(namedAfterRemoval)}`,
    {
      asBuilt: namedBuilt,
      afterAdd: namedAfterAdd,
      afterRemoval: namedAfterRemoval,
    }
  );
  report.check(
    item,
    "E: a floor bid for the whole half, naming every tick array down to the floor, stays good while bids come and go",
    allBuilt.ok &&
      allBuilt.onFloor &&
      allAfterAdd.ok &&
      allAfterAdd.onFloor &&
      allAfterRemoval.ok &&
      allAfterRemoval.onFloor,
    `the same pull, but naming all ${everyArray.length} tick arrays between the market and the floor${missing.length > 0 ? ` (${missing.length} of them didn't exist when it was built${created > 0 ? `; naming an array that doesn't exist is ${refusal(firstTry.error)}, so ${created} empty ones were created first, which anyone may do` : " and the program accepted that"})` : ""}. As built: ${say(allBuilt)}. After the bid in the empty tick array: ${say(allAfterAdd)}. After every outside bid was taken back: ${say(allAfterRemoval)}. Nothing has to be worked out beforehand; it holds as long as outside bids take less than the half`,
    {
      arrays: everyArray.length,
      missingWhenBuilt: missing.length,
      created,
      asBuilt: allBuilt,
      afterAdd: allAfterAdd,
      afterRemoval: allAfterRemoval,
    }
  );

  // --- and it lands for real
  const before = await fetchPool(dl, pool);
  const sent = await sendIxs(
    dl.ctx,
    all.built.instructions,
    all.built.signers,
    "E: the pull built before the bids changed",
    { lookupTables: [all.table] }
  );
  const after = await fetchPool(dl, pool);
  report.check(
    item,
    "E: that pull, built before three changes of the bids, lands exactly on the floor",
    after.sqrtPrice.eq(t.floorSqrtPrice),
    `${world.link(sent)}: ${priceMove(world, before, after)}; ${sent.computeUnits.toLocaleString("en")} compute units with ${everyArray.length} tick arrays named`
  );
  world.rows[item] = {
    pool: pool.address,
    tooLarge: over.error,
    bidAdded: staleAfterAdd.error,
    bidRemoved: staleAfterRemoval.error,
    wholeHalfNamedArrays: {
      asBuilt: namedBuilt,
      afterAdd: namedAfterAdd,
      afterRemoval: namedAfterRemoval,
    },
    wholeHalfEveryArray: {
      arrays: everyArray.length,
      missingWhenBuilt: missing.length,
      created,
      asBuilt: allBuilt,
      afterAdd: allAfterAdd,
      afterRemoval: allAfterRemoval,
    },
  };
  await settle(world, pool);
}

// -------------------------------------------------------------- scenario F

/** Many small buy orders in the sale's way: every one is a step the swap has to take. */
async function scenarioF(world: World): Promise<void> {
  const { report, dl, w, template: t } = world;
  const item = "F";
  const pool = await launch(world, item, item);
  const bought = await holdersBuy(world, item, pool, 1_000, 5);
  const s = t.tickSpacing;
  const base = Math.floor(bought.tickCurrentId / s) * s;
  // The same pull before any order is in the way, simulated: the baseline.
  const clear = await count(world, pool, world.sol(0.001));
  const clearPull = await buildPull(dl, pool, w.owner, {
    floorBid: "order",
    bidLamports: world.sol(0.001),
    saleInput: clear.count.saleInput,
    swapTickArrays: clear.count.swapTickArrays,
    restart: { slot: "main" },
    claimFees: true,
  });
  const clearTable = await createLookupTable(
    dl.ctx,
    tableAddresses(clearPull.instructions, clearPull.signers),
    "F: lookup table (no orders yet)"
  );
  const baseline = await simulateWithAccounts(
    dl.ctx.connection,
    clearPull.instructions,
    clearPull.signers,
    [],
    { lookupTables: [clearTable] }
  );
  const perOrder = 10;
  const orders = 10;
  const each = 1_000n;
  await fund(world, w.outsider, 400_000_000n, "F: outsider");
  let rent = 0;
  for (let o = 0; o < orders; o++) {
    const before = await world.connection.getBalance(w.outsider.publicKey);
    // Ascending ids, as the program wants them.
    const ticks = Array.from({ length: perOrder }, (_, i) => ({
      id: base - (o * perOrder + (perOrder - i)) * s,
      lamports: each,
    }));
    await openLimitBid(dl, pool, w.outsider, ticks, `F: small orders ${o + 1}`);
    rent += before - (await world.connection.getBalance(w.outsider.publicKey));
  }
  const total = orders * perOrder;
  report.info(
    item,
    "an outsider puts many tiny buy orders in the way",
    `${total} buy orders of ${each} lamports each, on the ${total} usable prices just below the market, the lowest ${((1 - 1.0001 ** (-total * s)) * 100).toFixed(0)}% below it. It cost them ${(rent / LAMPORTS_PER_SOL).toFixed(4)} SOL (not scaled: rent is the same everywhere), nearly all of it rent they get back when they cancel`
  );

  // A holder's sale that ends after n of those orders: what each one costs.
  const snapshot = await takeSnapshot(dl, pool, true);
  const held = await tokenAmount(dl, traderTokens(pool, w.holder.publicKey));
  const through = async (n: number): Promise<number> => {
    let lo = 0n;
    let hi = held;
    while (lo < hi) {
      const mid = (lo + hi + 1n) / 2n;
      const q = snapshot.quote(mid);
      const fits =
        q !== null &&
        q.amountLeft.isZero() &&
        q.nextTickId > base - (n + 1) * s;
      if (fits) lo = mid;
      else hi = mid - 1n;
    }
    const { tx } = await dl.client.pool.swap({
      pool: pool.address,
      tokenXMint: pool.mint,
      tokenYMint: NATIVE_MINT,
      user: w.holder.publicKey,
      swapForY: true,
      tickArrays: snapshot.tickArrays,
      parameters: {
        inputAmount: new BN(lo.toString()),
        minimumOutputAmount: new BN(0),
      },
    });
    const sim = await simulateIxs(dl.ctx.connection, tx.instructions, [
      w.payer,
      w.holder,
    ]);
    if (sim.err !== null) {
      throw new Error(
        `F: a sale through ${n} orders failed: ${errorName(sim.err)}`
      );
    }
    return sim.unitsConsumed;
  };
  const none = await through(0);
  const half = await through(total / 2);
  const all = await through(total);
  const perStep = (all - none) / total;
  report.measure(
    item,
    "F: what one small order in the way costs a swap",
    `a holder's sale that stops before the first order uses ${none.toLocaleString("en")} compute units, one through ${total / 2} of them ${half.toLocaleString("en")}, one through all ${total} ${all.toLocaleString("en")}: about ${Math.round(perStep).toLocaleString("en")} compute units for every order passed`,
    { none, half, all, perStep }
  );

  // The pull has to pass all of them on its way to the floor.
  const bidLamports = world.sol(0.001);
  const { count: c } = await count(world, pool, bidLamports);
  const outcome = await pull(
    world,
    item,
    `F (${total} small orders in the way)`,
    pool,
    {
      floorBid: "order",
      bidLamports,
      saleInput: c.saleInput,
      swapTickArrays: c.swapTickArrays,
      restart: { slot: "main" },
      claimFees: true,
    }
  );
  report.check(
    item,
    `F: the pull passes all ${total} small orders and lands exactly on the floor`,
    outcome.after.sqrtPrice.eq(t.floorSqrtPrice),
    `${priceMove(world, outcome.before, outcome.after)}; other people's bids took ${tokens(c.othersToFloor, 4)} tokens`
  );
  const inPull = (outcome.limits.computeUnits - baseline.unitsConsumed) / total;
  const fit =
    total + Math.floor((CU_LIMIT - outcome.limits.computeUnits) / inPull);
  const usable = (multiple: number, spacing: number) =>
    Math.floor(Math.log(multiple) / Math.log(1.0001) / spacing);
  const at256 = (multiple: number) =>
    s === 256 ? "" : ` (${usable(multiple, 256)} at 256)`;
  report.measure(
    item,
    "F: how many such orders one pull can pass",
    `the same pull with no order in the way uses ${baseline.unitsConsumed.toLocaleString("en")} compute units in a simulation, with ${total} in the way ${outcome.limits.computeUnits.toLocaleString("en")}: about ${Math.round(inPull).toLocaleString("en")} for each order passed. A transaction may use ${CU_LIMIT.toLocaleString("en")}, so about ${fit.toLocaleString("en")} orders fit in one pull. Between the floor and a price 100 times above it there are ${usable(100, s)} usable prices at tick spacing ${s}${at256(100)}; up to 10,000 times, ${usable(10_000, s)}${at256(10_000)}. Past what fits, a pull can only sell as far as it gets and stops there, as in scenario C`,
    {
      baseline: baseline.unitsConsumed,
      withOrders: outcome.limits.computeUnits,
      perOrderInPull: inPull,
      ordersThatFit: fit,
      usablePrices: {
        [`100x at ${s}`]: usable(100, s),
        "100x at 256": usable(100, 256),
        [`10000x at ${s}`]: usable(10_000, s),
        "10000x at 256": usable(10_000, 256),
      },
    }
  );
  world.rows[item] = {
    pool: pool.address,
    orders: total,
    computeUnitsPerOrderInASwap: perStep,
    computeUnitsPerOrderInThePull: inPull,
    ordersThatFitOnePull: fit,
    limits: outcome.limits,
  };
  await settle(world, pool);
}

// -------------------------------------------------------------- scenario G

/** What the program answers instructions in a simulation: its error's name, or null if they go through. */
async function refusedWith(
  world: World,
  instructions: TransactionInstruction[],
  signers: Keypair[]
): Promise<string | null> {
  const sim = await simulateIxs(world.connection, instructions, signers);
  return sim.err === null ? null : errorName(sim.err);
}

/**
 * A pool created closed to outsiders. Its access rule names the stand-in as
 * the only wallet that may add liquidity, place orders and withdraw until
 * the price reaches a target at the top of the range, which takes buying
 * the range empty. Everyone may trade. What others try here is simulated:
 * nothing of theirs is spent.
 */
async function scenarioG(world: World): Promise<void> {
  const { report, dl, w, template: t } = world;
  const item = "G";
  const name = "G (a pool closed to outsiders)";
  const s = t.tickSpacing;
  const refused = (answer: string | null) =>
    answer !== null && answer.startsWith("InvalidActivationAccess");
  const say = (answer: string | null) =>
    answer === null ? "it goes through" : `refused with ${answer}`;

  // --- created closed
  const pool = await launch(world, item, item, { closed: true });
  const rule = await accessRule(dl, pool);
  const target = closedPoolTarget(t);
  const timesStart = (Number(target.toString()) / 10_000) ** 2;
  report.check(
    item,
    `${name}: the launch pool takes the access rule`,
    rule !== null &&
      rule.mayAdd?.equals(w.owner.publicKey) === true &&
      rule.mayRemove?.equals(w.owner.publicKey) === true &&
      rule.maySwap === null &&
      rule.targetIncreaseBps === big(target) &&
      !rule.reached,
    rule
      ? `the pool stores it: only the stand-in may add liquidity, place orders and withdraw, until a swap takes the price to the top of the range, ${timesStart.toExponential(1)} times the starting price; swaps are open to everyone; the target is not reached`
      : "the pool carries no access rule",
    rule
  );
  const perToken = costToReachTheTop(t, 1_000_000n);
  report.measure(
    item,
    `${name}: what it would take to open the pool`,
    `reaching the target means buying the range empty: ${world.fmt(costToReachTheTop(t, t.supply), 0)} for the supply as launched, ${world.fmt(perToken, 0)} for every token that is in the pool`,
    { wholeSupply: costToReachTheTop(t, t.supply), perToken }
  );

  // --- everyone may trade
  const bought = await holdersBuy(world, item, pool, 1_000, 5);
  const sale = await trade(
    dl,
    pool,
    w.holder,
    "sell",
    1_000_000_000n,
    "G: a holder's sale"
  );
  report.check(
    item,
    `${name}: trading stays open to everyone`,
    !sale.quote.transferFeeExcludedOutAmount.isZero(),
    `the holder's five buys went through, and a sale of 1,000 tokens brought ${world.fmt(sale.quote.transferFeeExcludedOutAmount, 6)}: ${world.link(sale.sent)}`
  );

  // --- what others may not do
  await fund(world, w.outsider, world.sol(2) + 200_000_000n, "G: outsider");
  const base = Math.floor(bought.tickCurrentId / s) * s;
  const outsiderLiquidity = async () => {
    const nft = Keypair.generate();
    const opened = await dl.client.position.openPosition({
      pool: pool.address,
      owner: w.outsider.publicKey,
      payer: w.payer.publicKey,
      nftMint: nft.publicKey,
      tickRanges: [{ tickLowerId: base - 20 * s, tickUpperId: base - 10 * s }],
    });
    return refusedWith(world, opened.tx.instructions, [w.payer, nft]);
  };
  const order = async (who: Keypair, side: "buy" | "sell") => {
    const nft = Keypair.generate();
    const isAskSide = side === "sell";
    const amount = isAskSide ? 1_000_000_000n : world.sol(1);
    const opened = await dl.client.limitOrder.openLimitOrder({
      pool: pool.address,
      nftMint: nft.publicKey,
      owner: who.publicKey,
      payer: w.payer.publicKey,
      tokenMint: isAskSide ? pool.mint : NATIVE_MINT,
      parameters: {
        isAskSide,
        maxAmount: new BN(amount.toString()),
        relativeTick: null,
        ticks: [
          {
            id: isAskSide ? base + 10 * s : base - 10 * s,
            amount: new BN(amount.toString()),
          },
        ],
      },
    });
    return refusedWith(world, opened.tx.instructions, [w.payer, who, nft]);
  };
  const liquidity = await outsiderLiquidity();
  report.check(
    item,
    `${name}: an outsider can't add liquidity`,
    refused(liquidity),
    `opening a position below the price for an outsider is ${say(liquidity)}`
  );
  const buyOrder = await order(w.outsider, "buy");
  report.check(
    item,
    `${name}: an outsider can't place a buy order`,
    refused(buyOrder),
    `a buy order of ${world.fmt(world.sol(1), 0)} below the price is ${say(buyOrder)}`
  );
  const sellOrder = await order(w.holder, "sell");
  report.check(
    item,
    `${name}: a holder can't place a sell order`,
    refused(sellOrder),
    `a sell order of 1,000 tokens above the price is ${say(sellOrder)}. With the rule, trades are the only thing others can do in the pool`
  );

  // Opening a position takes no signature of its owner's (placing an order
  // does), so anyone can open one in the stand-in's name. Whether an
  // outsider can get liquidity into the pool that way; the stand-in doing
  // the same is the control.
  const giftNft = Keypair.generate();
  const giftLamports = world.sol(0.01);
  const gift = (signer: Keypair) =>
    rangeBidInstructions(
      dl,
      pool,
      {
        owner: w.owner.publicKey,
        signer: signer.publicKey,
        payer: w.payer.publicKey,
        nft: giftNft.publicKey,
      },
      { tickLowerId: base - 20 * s, tickUpperId: base - 10 * s },
      giftLamports
    );
  const fromOutsider = await gift(w.outsider);
  const fromStandIn = await gift(w.owner);
  const opening = await refusedWith(world, fromOutsider.open, [
    w.payer,
    giftNft,
  ]);
  const gifted = await refusedWith(
    world,
    [...fromOutsider.open, ...fromOutsider.add],
    [w.payer, w.outsider, giftNft]
  );
  const control = await refusedWith(
    world,
    [...fromStandIn.open, ...fromStandIn.add],
    [w.payer, w.owner, giftNft]
  );
  report.check(
    item,
    `${name}: an outsider can't put liquidity in under the stand-in's name`,
    opening !== null || (gifted !== null && control === null),
    opening !== null
      ? `opening a position in the stand-in's name is ${say(opening)}`
      : `anyone can open an empty position in the stand-in's name (opening takes no signature of the owner's): it goes through, and holds nothing. Paying ${world.fmt(giftLamports, 6)} into it as the outsider: ${say(gifted)}. The same from the stand-in itself: ${say(control)}. An order can't be opened in another's name at all: its owner has to sign`
  );

  // --- the stand-in's pull: nothing to work out, nothing else can be there
  const bidLamports = world.sol(0.001);
  const state = await fetchPool(dl, pool);
  const { slots } = await positionSlots(dl, pool.nft);
  const unsold = big(
    getAmountsFromLiquidity({
      tickCurrentId: state.tickCurrentId,
      tickLowerId: pool.mainRange.tickLowerId,
      tickUpperId: pool.mainRange.tickUpperId,
      currentSqrtPrice: state.sqrtPrice,
      liquidity: slots[0].unlockedLiquidity.neg(),
    }).amountX
  );
  const half = orderCapacity(bidLamports, t.floorSqrtPrice) / 2n;
  const saleInput = half < unsold / 2n ? half : unsold / 2n;
  report.info(
    item,
    "the sale's amount: fixed, nothing worked out",
    `nothing but the stand-in's own bid can be in the pool, so the sale is always the same small amount: ${tokens(saleInput)} tokens, half of what the floor bid of ${world.fmt(bidLamports, 6)} takes. The only tick array it names is the floor's`
  );
  const outcome = await pull(world, item, name, pool, {
    floorBid: "order",
    bidLamports,
    saleInput,
    swapTickArrays: tickArraysForTickIds(pool.address, [t.floorTick], s),
    restart: { slot: "main" },
    claimFees: true,
  });
  report.check(
    item,
    `${name}: the stand-in's pull is allowed at every step and lands exactly on the floor`,
    outcome.after.sqrtPrice.eq(t.floorSqrtPrice),
    priceMove(world, outcome.before, outcome.after)
  );
  await afterTheFloor(world, item, name, pool, outcome.after, false);

  // --- still closed
  const ruleAfter = await accessRule(dl, pool);
  const liquidityAfter = await outsiderLiquidity();
  const cycle = costToReachTheTop(t, outcome.parts.tokensBack);
  report.check(
    item,
    `${name}: the pool is still closed after the pull`,
    ruleAfter !== null && !ruleAfter.reached && refused(liquidityAfter),
    `the target is still not reached, and an outsider's position is still ${say(liquidityAfter)}. Opening the pool now would take buying the new cycle's ${tokens(outcome.parts.tokensBack)} tokens empty: ${world.fmt(cycle, 0)}`,
    { reached: ruleAfter?.reached, costToOpen: cycle }
  );
  world.rows[item] = {
    name,
    pool: pool.address,
    rule,
    refusals: { liquidity, buyOrder, sellOrder },
    inTheStandInsName: { opening, gifted, control },
    saleInput,
    limits: outcome.limits,
    parts: outcome.parts,
    costToOpen: {
      wholeSupply: costToReachTheTop(t, t.supply),
      perToken,
      afterThePull: cycle,
    },
  };
  await settle(world, pool);
}
