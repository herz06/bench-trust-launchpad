/**
 * 19-check-market
 *
 * What a live token is worth and how much its owner is trusted with, by
 * Meteora's SDK. Bench's app works both out itself, from the bytes of the
 * pool and of the position (app/lib/damm-pool.ts, app/lib/market/numbers.ts)
 * and gives them out as `GET /api/market/tokens`. This script is the second
 * opinion: it uses none of that, only the SDK and the bytes of Bench's
 * launch record.
 *
 * On a chain, for each mint:
 * 1. Bench's launch record names the pool and Bench's position; the SDK
 *    derives the same two addresses. Its pull count and whether a restart is
 *    owed are read from its bytes.
 * 2. The price in SOL per token, from the pool as the SDK decodes it
 *    (`getPriceFromSqrtPrice`), and the market cap: that price for the fixed
 *    supply of 21,000,000 tokens, in lamports.
 * 3. "Trusted with": what the owner's pull would take out of the pool for
 *    them now (decided 2026-11-19; docs/creator-withdrawal-model.md, Fees),
 *    by the SDK alone: its withdrawal quote for Bench's unlocked liquidity
 *    (`getWithdrawQuote`), then its PartialFill swap (`getSwapResultFromPartialInput`,
 *    what `getQuote2` runs, without the price impact that refuses a sale
 *    bringing nothing) of the pull's price drop, which offers half the token vault after that
 *    removal to what is left in the pool. Nothing while a restart is owed,
 *    at the minimum, or in a disabled pool, where a pull would take nothing.
 * 4. With `--expect <file>`: the app's own answer for the same tokens, saved
 *    from `GET /api/market/tokens`, must say the same: the pool, the market
 *    cap and "trusted with" to the lamport, the price to its 15 decimal
 *    places, the pull count and the two flags. The tokens mustn't be traded between the
 *    two reads.
 *
 * Read-only: it sends nothing.
 * Run: RPC_URL=<rpc> npx ts-node scripts/19-check-market.ts <mint> [<mint> …]
 *        [--expect <path to the saved answer>]
 */
import fs from "fs";
import BN from "bn.js";
import { Connection, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import {
  CpAmm,
  derivePoolAddress,
  derivePositionAddress,
  getAmountBFromLiquidityDeltaForConcentratedLiquidity,
  getCurrentPoint,
  getFeeMode,
  getPriceFromSqrtPrice,
  getSwapResultFromPartialInput,
  Rounding,
  TradeDirection,
} from "@meteora-ag/cp-amm-sdk";
import { BENCH_DEVNET_CONFIG, BENCH_SPIKE_PROGRAM_ID } from "../lib/benchSpike";
import { RPC_URL } from "../lib/env";
import { Report, run } from "../lib/report";
import {
  big,
  Decimal,
  fmtSol,
  SOL_DECIMALS,
  TOKEN_DECIMALS,
} from "../lib/template";

/** Bench's program lives at the ID the spike's test program had (devnet). */
const BENCH_PROGRAM_ID = BENCH_SPIKE_PROGRAM_ID;
/** Bench's launch record: pool at 40, position at 72, then what it counts. */
const RECORD_POOL_OFFSET = 40;
const RECORD_POSITION_OFFSET = 72;
const RECORD_RESTART_PENDING_OFFSET = 127;
/** An SPL Token account's amount: after its mint and its owner. */
const TOKEN_ACCOUNT_AMOUNT_OFFSET = 64;
const RECORD_PULLS_OFFSET = 128;
/** Every token's supply, in whole tokens (docs/creator-withdrawal-model.md, Template). */
const SUPPLY_TOKENS = 21_000_000;
/** The app's price has 15 decimal places; the SDK's own rounding may move the last. */
const APP_PRICE_DECIMALS = 15;
const ONE_IN_THE_LAST_PLACE = "1e-15";

const USAGE = `usage: RPC_URL=<rpc> npx ts-node scripts/19-check-market.ts <mint> [<mint> …] [--expect <path to the saved answer of GET /api/market/tokens>]`;

const key = (data: Buffer, at: number) =>
  new PublicKey(data.subarray(at, at + 32));

/** One token in the app's answer, as far as it is compared. */
type AppToken = {
  mint: string;
  pool: string;
  price: { sol: string };
  marketCap: { lamports: string };
  trustedWith: { lamports: string };
  pulls: number;
  restartPending: boolean;
  atMinimum: boolean;
};

function readExpected(path: string): Map<string, AppToken> {
  const answer = JSON.parse(fs.readFileSync(path, "utf8")) as {
    tokens?: AppToken[];
  };
  if (!Array.isArray(answer.tokens))
    throw new Error(`${path} isn't an answer of GET /api/market/tokens`);
  return new Map(answer.tokens.map((token) => [token.mint, token]));
}

async function checkMint(
  connection: Connection,
  cpAmm: CpAmm,
  report: Report,
  mint: PublicKey,
  expected: Map<string, AppToken> | undefined
): Promise<void> {
  const item = mint.toBase58().slice(0, 6);

  // 1. Bench's launch record, read as bytes, and the SDK's addresses.
  const [recordAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from("launch"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const record = await connection.getAccountInfo(recordAddress, "confirmed");
  if (!record) {
    report.check(item, "launched by Bench", false, "no launch record");
    return;
  }
  const [nftMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("position_nft_mint"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const benchPosition = derivePositionAddress(nftMint);
  const recordPool = key(record.data, RECORD_POOL_OFFSET);
  // A token launched under another template than the settings name now
  // (devnet's TT 15) still has the config's pool: the address doesn't
  // depend on the template.
  const pool = derivePoolAddress(BENCH_DEVNET_CONFIG, mint, NATIVE_MINT);
  const addressesMatch = report.check(
    item,
    "the SDK's addresses are the launch record's",
    pool.equals(recordPool) &&
      benchPosition.equals(key(record.data, RECORD_POSITION_OFFSET)),
    `pool ${pool.toBase58()}, Bench's position ${benchPosition.toBase58()}`
  );
  if (!addressesMatch) return;
  const pulls = record.data.readUInt32LE(RECORD_PULLS_OFFSET);
  const restartPending = record.data[RECORD_RESTART_PENDING_OFFSET] === 1;

  // 2. The price and the market cap, from the pool as the SDK decodes it.
  const state = await cpAmm.fetchPoolState(pool);
  const position = await cpAmm.fetchPositionState(benchPosition);
  const price = new Decimal(
    getPriceFromSqrtPrice(
      state.sqrtPrice,
      TOKEN_DECIMALS,
      SOL_DECIMALS
    ).toString()
  );
  // The SDK's price carries fewer digits than the pool's own number, so the
  // market cap is worked out from the square-root price it decoded: the
  // price in lamports per base unit is its square over 2^128.
  const sqrtPrice = big(state.sqrtPrice);
  const marketCap =
    (sqrtPrice * sqrtPrice * BigInt(SUPPLY_TOKENS) * 10n ** 6n) >> 128n;
  const atMinimum = state.sqrtPrice.eq(state.sqrtMinPrice);
  report.measure(
    item,
    "price and market cap",
    `${price.toSignificantDigits(12).toString()} SOL per token; market cap ${fmtSol(marketCap)}${atMinimum ? "; the price is the pool's minimum" : ""}`,
    {
      pool,
      sqrtPrice: state.sqrtPrice,
      sqrtMinPrice: state.sqrtMinPrice,
      priceSol: price.toString(),
      marketCapLamports: marketCap,
      atMinimum,
    }
  );
  // The two ways to the same figure must agree: the SDK's price for the
  // whole supply, and the market cap from the square-root price. The first
  // isn't rounded down and the second is, so they may differ by a lamport.
  const bySdkPrice = price.mul(SUPPLY_TOKENS).mul(1e9);
  report.check(
    item,
    "the SDK's price for 21,000,000 tokens is that market cap",
    bySdkPrice.minus(marketCap.toString()).abs().lt(2),
    `${bySdkPrice.toFixed(0)} lamports by the SDK's price`
  );

  // 3. "Trusted with": what the owner's pull would take out of the pool.
  const [vaultAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from("token_vault"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const vault = await connection.getAccountInfo(vaultAddress, "confirmed");
  if (!vault) {
    report.check(item, "Bench's token vault can be read", false, "no vault");
    return;
  }
  const vaultTokens = vault.data.readBigUInt64LE(TOKEN_ACCOUNT_AMOUNT_OFFSET);
  const unlocked = position.unlockedLiquidity;
  let removedSol = 0n;
  let removedTokens = 0n;
  let dropSol = 0n;
  let dropTokens = 0n;
  let dropReachesMinimum = false;
  if (
    !restartPending &&
    !unlocked.isZero() &&
    !atMinimum &&
    state.poolStatus === 0
  ) {
    const withdrawal = cpAmm.getWithdrawQuote({
      liquidityDelta: unlocked,
      minSqrtPrice: state.sqrtMinPrice,
      maxSqrtPrice: state.sqrtMaxPrice,
      sqrtPrice: state.sqrtPrice,
      collectFeeMode: state.collectFeeMode,
      tokenAAmount: state.tokenAAmount,
      tokenBAmount: state.tokenBAmount,
      liquidity: state.liquidity,
    });
    removedSol = big(withdrawal.outAmountB);
    removedTokens = big(withdrawal.outAmountA);
    const offered = (vaultTokens + removedTokens) / 2n;
    if (offered > 0n) {
      const drop = getSwapResultFromPartialInput(
        { ...state, liquidity: state.liquidity.sub(unlocked) },
        new BN(offered.toString()),
        getFeeMode(state.collectFeeMode, TradeDirection.AtoB, false),
        TradeDirection.AtoB,
        await getCurrentPoint(connection, state.activationType)
      );
      dropSol = big(drop.outputAmount);
      dropTokens = offered - big(drop.amountLeft);
      dropReachesMinimum = drop.nextSqrtPrice.eq(state.sqrtMinPrice);
    }
  }
  const trustedWith = removedSol + dropSol;
  // What today's figure was until 2026-11-19, for comparison: the SOL in
  // Bench's position, the anchor included.
  const inPosition = big(
    getAmountBFromLiquidityDeltaForConcentratedLiquidity(
      state.sqrtMinPrice,
      state.sqrtPrice,
      unlocked.add(position.permanentLockedLiquidity),
      Rounding.Down
    )
  );
  const locked = big(
    getAmountBFromLiquidityDeltaForConcentratedLiquidity(
      state.sqrtMinPrice,
      state.sqrtPrice,
      position.permanentLockedLiquidity,
      Rounding.Down
    )
  );
  report.measure(
    item,
    '"trusted with": what a pull would take out of the pool',
    `${fmtSol(trustedWith)} (${trustedWith} lamports): ${removedSol} from Bench's unlocked liquidity, ${dropSol} from the price drop, which sells ${dropTokens} base units${dropReachesMinimum ? " and reaches the minimum" : " and stops above the minimum"}; the position holds ${inPosition} lamports, ${locked} of them in the locked anchor; the pool's liquidity besides Bench's: ${state.liquidity.sub(unlocked).sub(position.permanentLockedLiquidity).toString()}; ${pulls} pull(s) so far${restartPending ? ", a restart is owed" : ""}`,
    {
      position: benchPosition,
      unlockedLiquidity: position.unlockedLiquidity,
      permanentLockedLiquidity: position.permanentLockedLiquidity,
      vestedLiquidity: position.vestedLiquidity,
      poolLiquidity: state.liquidity,
      vaultTokens,
      removedSolLamports: removedSol,
      dropSolLamports: dropSol,
      dropTokens,
      dropReachesMinimum,
      trustedWithLamports: trustedWith,
      positionSolLamports: inPosition,
      lockedAnchorLamports: locked,
      pulls,
      restartPending,
    }
  );
  report.check(
    item,
    "at the pool's minimum nothing is trusted with the owner",
    !atMinimum || trustedWith === 0n,
    atMinimum ? `${trustedWith} lamports at the minimum` : "above the minimum"
  );

  // 4. The app's own answer, if the caller saved one.
  if (!expected) return;
  const app = expected.get(mint.toBase58());
  if (!app) {
    report.check(item, "the app lists the token", false, "not in its answer");
    return;
  }
  report.check(
    item,
    "the app names the same pool",
    app.pool === pool.toBase58(),
    `the app says ${app.pool}`
  );
  report.check(
    item,
    "the app's market cap is the SDK's, to the lamport",
    app.marketCap.lamports === marketCap.toString(),
    `the app says ${app.marketCap.lamports} lamports, the SDK ${marketCap}`
  );
  report.check(
    item,
    "the app's \"trusted with\" is the SDK's, to the lamport",
    app.trustedWith.lamports === trustedWith.toString(),
    `the app says ${app.trustedWith.lamports} lamports, the SDK ${trustedWith}`
  );
  // The app gives the price rounded down to 15 decimal places.
  const sdkPrice = price.toDecimalPlaces(
    APP_PRICE_DECIMALS,
    Decimal.ROUND_DOWN
  );
  report.check(
    item,
    "the app's price is the SDK's, to 15 decimal places",
    new Decimal(app.price.sol).minus(sdkPrice).abs().lte(ONE_IN_THE_LAST_PLACE),
    `the app says ${app.price.sol} SOL per token, the SDK ${sdkPrice.toFixed(APP_PRICE_DECIMALS)}`
  );
  // The app's "at the minimum" means nobody can sell (app/lib/market/
  // numbers.ts: nobodyCanSell): at the minimum itself, and a hair above it
  // where no sale brings a lamport. So a pool at its minimum must be one to
  // the app; one a hair above may be too.
  report.check(
    item,
    "the app counts the same pulls and shows the same flags",
    app.pulls === pulls &&
      app.restartPending === restartPending &&
      (!atMinimum || app.atMinimum),
    `the app says ${app.pulls} pull(s), restart owed ${app.restartPending}, nobody can sell ${app.atMinimum}; the SDK's price is${atMinimum ? "" : " not"} the minimum`
  );
}

type Args = { mints: string[]; expect: string | undefined };

/** The arguments, or undefined if they don't make a run. */
function parseArgs(argv: string[]): Args | undefined {
  const mints: string[] = [];
  const expect: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--expect") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) return undefined;
      expect.push(value);
    } else if (arg.startsWith("--")) return undefined;
    else mints.push(arg);
  }
  if (mints.length === 0 || expect.length > 1) return undefined;
  return { mints, expect: expect[0] };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (!args) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  // The results file records the RPC URL: never one that could carry a key.
  const expected = args.expect ? readExpected(args.expect) : undefined;
  const connection = new Connection(RPC_URL, "confirmed");
  const cpAmm = new CpAmm(connection);
  const report = new Report("19-check-market");
  for (const mint of args.mints)
    await checkMint(connection, cpAmm, report, new PublicKey(mint), expected);
  report.finish({ mints: args.mints, comparedWithTheApp: Boolean(expected) });
}

run(main);
