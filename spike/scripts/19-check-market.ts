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
 * 3. "Trusted with": the SOL in Bench's position, by the SDK's own amount
 *    formula (`getAmountBFromLiquidityDeltaForConcentratedLiquidity`) for the
 *    position's unlocked and permanently locked liquidity between the pool's
 *    minimum price and its price now, rounded down as a withdrawal is.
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
import { Connection, PublicKey } from "@solana/web3.js";
import { NATIVE_MINT } from "@solana/spl-token";
import {
  CpAmm,
  derivePoolAddress,
  derivePositionAddress,
  getAmountBFromLiquidityDeltaForConcentratedLiquidity,
  getPriceFromSqrtPrice,
  Rounding,
} from "@meteora-ag/cp-amm-sdk";
import { BENCH_DEVNET_CONFIG, BENCH_SPIKE_PROGRAM_ID } from "../lib/benchSpike";
import { isPublicRpcUrl, RPC_URL } from "../lib/env";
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

  // 3. "Trusted with": the SOL in Bench's position.
  const liquidity = position.unlockedLiquidity.add(
    position.permanentLockedLiquidity
  );
  const trustedWith = big(
    getAmountBFromLiquidityDeltaForConcentratedLiquidity(
      state.sqrtMinPrice,
      state.sqrtPrice,
      liquidity,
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
    'Bench\'s position: "trusted with"',
    `${fmtSol(trustedWith)} (${trustedWith} lamports), of which ${locked} lamports in the locked anchor; ${pulls} pull(s) so far${restartPending ? ", a restart is owed" : ""}`,
    {
      position: benchPosition,
      unlockedLiquidity: position.unlockedLiquidity,
      permanentLockedLiquidity: position.permanentLockedLiquidity,
      vestedLiquidity: position.vestedLiquidity,
      trustedWithLamports: trustedWith,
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
  report.check(
    item,
    "the app counts the same pulls and shows the same flags",
    app.pulls === pulls &&
      app.restartPending === restartPending &&
      app.atMinimum === atMinimum,
    `the app says ${app.pulls} pull(s), restart owed ${app.restartPending}, at the minimum ${app.atMinimum}`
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
  if (!isPublicRpcUrl(RPC_URL)) {
    console.error(
      "RPC_URL isn't Solana's public RPC or a local chain: a provider's URL can carry a key, and the results file records it"
    );
    process.exitCode = 1;
    return;
  }
  const expected = args.expect ? readExpected(args.expect) : undefined;
  const connection = new Connection(RPC_URL, "confirmed");
  const cpAmm = new CpAmm(connection);
  const report = new Report("19-check-market");
  for (const mint of args.mints)
    await checkMint(connection, cpAmm, report, new PublicKey(mint), expected);
  report.finish({ mints: args.mints, comparedWithTheApp: Boolean(expected) });
}

run(main);
