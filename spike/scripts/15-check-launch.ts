/**
 * 15-check-launch
 *
 * A token launched by Bench's own program, read with Meteora's SDK and checked
 * against the template. Bench's app decodes the pool and the position itself,
 * at fixed offsets, and derives their addresses with its own code
 * (app/lib/damm-pool.ts, app/lib/launch-addresses.ts). This script is the
 * second opinion: it uses none of that, only the SDK and the bytes of Bench's
 * two accounts (token state and launch record).
 *
 * For each mint:
 * 1. Addresses: the SDK's pool, position and vault addresses are the ones in
 *    Bench's launch record and in the pool.
 * 2. The pool as the SDK decodes it: pair and order, range, liquidity, anchor,
 *    fee schedule, OnlyB, activation, creator.
 * 3. The position: all the liquidity with the anchor locked; its NFT belongs
 *    to Bench's token state.
 * 4. Numbers: the SDK's liquidity for the full supply is the pool's; the
 *    tokens between the starting price and the current one are what the
 *    launch record says the presale bought; a small buy is quoted at 1.5%.
 *
 * Read-only: it sends nothing.
 * Run: RPC_URL=<rpc> npx ts-node scripts/15-check-launch.ts <mint> [<mint> …]
 */
import BN from "bn.js";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  NATIVE_MINT,
  TOKEN_2022_PROGRAM_ID,
  getAccount,
} from "@solana/spl-token";
import {
  CollectFeeMode,
  CpAmm,
  MAX_SQRT_PRICE,
  Rounding,
  decodePodAlignedFeeMarketCapScheduler,
  derivePoolAddress,
  derivePositionAddress,
  derivePositionNftAccount,
  deriveTokenVaultAddress,
  getAmountAFromLiquidityDelta,
  getLiquidityDeltaFromAmountA,
} from "@meteora-ag/cp-amm-sdk";
import { BENCH_DEVNET_CONFIG, BENCH_SPIKE_PROGRAM_ID } from "../lib/benchSpike";
import { isPublicRpcUrl, RPC_URL } from "../lib/env";
import { Report, run } from "../lib/report";
import {
  DOC_FEE,
  DOC_SQRT_MIN_PRICE,
  SOL_DECIMALS,
  TOKEN_DECIMALS,
  U32_MAX,
  big,
} from "../lib/template";

/** Bench's program lives at the ID the spike's test program had (devnet). */
const BENCH_PROGRAM_ID = BENCH_SPIKE_PROGRAM_ID;
const SUPPLY = 21_000_000n * 10n ** BigInt(TOKEN_DECIMALS);
/** The anchor is 1e-4 of the launch liquidity. */
const ANCHOR_DIVISOR = 10_000n;
/** Bench's token state: 152 bytes; the mint at 40, the frozen presale at 88. */
const TOKEN_STATE_SIZE = 152;
const TOKEN_STATE_MINT_OFFSET = 40;
const TOKEN_STATE_PRESALE_OFFSET = 88;
/** Bench's launch record: pool at 40, position at 72, tokens bought at 112. */
const RECORD_POOL_OFFSET = 40;
const RECORD_POSITION_OFFSET = 72;
const RECORD_TOKENS_BOUGHT_OFFSET = 112;

const key = (data: Buffer, at: number) =>
  new PublicKey(data.subarray(at, at + 32));

async function checkMint(
  connection: Connection,
  cpAmm: CpAmm,
  report: Report,
  mint: PublicKey
): Promise<void> {
  const item = mint.toBase58().slice(0, 6);

  // Bench's own two accounts, read as bytes.
  const [tokenState] = await connection.getProgramAccounts(BENCH_PROGRAM_ID, {
    commitment: "confirmed",
    filters: [
      { dataSize: TOKEN_STATE_SIZE },
      { memcmp: { offset: TOKEN_STATE_MINT_OFFSET, bytes: mint.toBase58() } },
    ],
  });
  const [recordAddress] = PublicKey.findProgramAddressSync(
    [Buffer.from("launch"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const record = await connection.getAccountInfo(recordAddress, "confirmed");
  if (!tokenState || !record) {
    report.check(
      item,
      "launched by Bench",
      false,
      "no token state or no launch record"
    );
    return;
  }
  const presale = tokenState.account.data.readBigUInt64LE(
    TOKEN_STATE_PRESALE_OFFSET
  );
  const recordPool = key(record.data, RECORD_POOL_OFFSET);
  const recordPosition = key(record.data, RECORD_POSITION_OFFSET);
  const bought = record.data.readBigUInt64LE(RECORD_TOKENS_BOUGHT_OFFSET);
  const [nftMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("position_nft_mint"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );

  // 1. Addresses, by the SDK.
  const pool = derivePoolAddress(BENCH_DEVNET_CONFIG, mint, NATIVE_MINT);
  const position = derivePositionAddress(nftMint);
  report.check(
    item,
    "the SDK's addresses are the launch record's",
    pool.equals(recordPool) && position.equals(recordPosition),
    `pool ${pool.toBase58()}`
  );

  // 2. The pool, as the SDK decodes it.
  const state = await cpAmm.fetchPoolState(pool);
  report.check(
    item,
    "token A is the mint, token B is wrapped SOL",
    state.tokenAMint.equals(mint) && state.tokenBMint.equals(NATIVE_MINT),
    "as passed, not sorted"
  );
  report.check(
    item,
    "the pool's vaults are the SDK's",
    state.tokenAVault.equals(deriveTokenVaultAddress(mint, pool)) &&
      state.tokenBVault.equals(deriveTokenVaultAddress(NATIVE_MINT, pool)),
    "token vault and SOL vault"
  );
  const sqrtMin = big(state.sqrtMinPrice);
  report.check(
    item,
    "the range is the template's",
    sqrtMin === DOC_SQRT_MIN_PRICE && state.sqrtMaxPrice.eq(MAX_SQRT_PRICE),
    `sqrt_min_price ${sqrtMin}, up to DAMM v2's maximum`
  );
  const liquidity = big(state.liquidity);
  const sdkLiquidity = big(
    getLiquidityDeltaFromAmountA(
      new BN(SUPPLY.toString()),
      state.sqrtMinPrice,
      MAX_SQRT_PRICE,
      CollectFeeMode.OnlyB
    )
  );
  report.check(
    item,
    "the liquidity is the SDK's for the full supply",
    liquidity === sdkLiquidity,
    `${liquidity}`
  );
  const anchor = liquidity / ANCHOR_DIVISOR;
  report.check(
    item,
    "the anchor is locked for good",
    big(state.permanentLockLiquidity) === anchor,
    `${anchor} (1e-4 of the liquidity)`
  );
  const fee = decodePodAlignedFeeMarketCapScheduler(
    Buffer.from(state.poolFees.baseFee.baseFeeInfo.data)
  );
  report.check(
    item,
    "the fee schedule is the docs'",
    big(fee.cliffFeeNumerator) === BigInt(DOC_FEE.cliffFeeNumerator) &&
      fee.baseFeeMode === DOC_FEE.baseFeeMode &&
      fee.numberOfPeriod === DOC_FEE.numberOfPeriod &&
      fee.sqrtPriceStepBps === DOC_FEE.sqrtPriceStepBps &&
      fee.schedulerExpirationDuration === U32_MAX &&
      big(fee.reductionFactor) === BigInt(DOC_FEE.reductionFactor),
    `1.5% falling in ${fee.numberOfPeriod} steps of ${fee.sqrtPriceStepBps} bps of sqrt price, never expiring; Meteora ${state.poolFees.protocolFeePercent}%, referral ${state.poolFees.referralFeePercent}% of that`
  );
  report.check(
    item,
    "fees in SOL only, trading open",
    state.collectFeeMode === CollectFeeMode.OnlyB &&
      state.activationType === 1 &&
      state.poolStatus === 0,
    "OnlyB, timestamp activation, enabled"
  );
  report.check(
    item,
    "Bench's token state created the pool",
    state.creator.equals(tokenState.pubkey),
    "a program address"
  );

  // 3. The position and who holds it.
  const positionState = await cpAmm.fetchPositionState(position);
  report.check(
    item,
    "the position holds all the liquidity, its anchor locked",
    positionState.pool.equals(pool) &&
      positionState.nftMint.equals(nftMint) &&
      big(positionState.permanentLockedLiquidity) === anchor &&
      big(positionState.unlockedLiquidity) === liquidity - anchor,
    `${liquidity - anchor} unlocked`
  );
  const nft = await getAccount(
    connection,
    derivePositionNftAccount(nftMint),
    "confirmed",
    TOKEN_2022_PROGRAM_ID
  );
  report.check(
    item,
    "the position's NFT belongs to the token state",
    nft.owner.equals(tokenState.pubkey) && nft.amount === 1n,
    "so only Bench's program can move the liquidity"
  );

  // 4. Numbers.
  const out = big(
    getAmountAFromLiquidityDelta(
      state.sqrtMinPrice,
      state.sqrtPrice,
      state.liquidity,
      Rounding.Down,
      CollectFeeMode.OnlyB
    )
  );
  const off = out > bought ? out - bought : bought - out;
  report.check(
    item,
    "the tokens between the start and the current price are the presale's",
    off <= 1n,
    `${bought} bought with ${presale} lamports; the SDK's math gives ${out} (if someone has traded since, this differs)`
  );
  const slot = await connection.getSlot("confirmed");
  const quote = cpAmm.getQuote({
    inAmount: new BN(1_000_000),
    inputTokenMint: NATIVE_MINT,
    slippage: 1,
    poolState: state,
    currentTime: (await connection.getBlockTime(slot)) ?? 0,
    currentSlot: slot,
    tokenADecimal: TOKEN_DECIMALS,
    tokenBDecimal: SOL_DECIMALS,
  });
  report.check(
    item,
    "a buy of 0.001 SOL is quoted at the fee's top tier",
    big(quote.totalFee) === 15_000n && big(quote.swapOutAmount) > 0n,
    `fee ${quote.totalFee} lamports (1.5%), ${quote.swapOutAmount} base units out`
  );
}

async function main(): Promise<void> {
  const mints = process.argv.slice(2);
  if (mints.length === 0) {
    console.error(
      "usage: RPC_URL=<rpc> npx ts-node scripts/15-check-launch.ts <mint> [<mint> …]"
    );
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
  const connection = new Connection(RPC_URL, "confirmed");
  const cpAmm = new CpAmm(connection);
  const report = new Report("15-check-launch");
  for (const mint of mints)
    await checkMint(connection, cpAmm, report, new PublicKey(mint));
  report.finish({ mints });
}

run(main);
