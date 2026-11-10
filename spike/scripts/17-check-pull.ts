/**
 * 17-check-pull
 *
 * A token after its owner's pull, read with Meteora's SDK. Bench's app and
 * its devnet script decode the pool and the position themselves, at fixed
 * offsets (app/lib/damm-pool.ts, scripts/pull-devnet.ts). This script is the
 * second opinion: it uses none of that, only the SDK and the bytes of Bench's
 * two accounts (token state and launch record).
 *
 * For each mint:
 * 1. Bench's launch record: how many pulls, and whether a restart is owed.
 * 2. The price and the position, as the SDK decodes them:
 *    - restarted: the price is exactly the pool's minimum, and the position
 *      holds unlocked liquidity again, with its anchor untouched;
 *    - a restart owed: the price is above the minimum, and the position
 *      holds only its anchor.
 * 3. The tokens: Bench's vault keeps only dust after a restart, and the
 *    pool's token vault holds what the SDK's math says the pool's liquidity
 *    needs at this price.
 * 4. The SOL: what the pool holds is what its liquidity is worth at this
 *    price (nothing at the minimum), Meteora's share of the fees and the
 *    positions' unclaimed fees, to within rounding. So a pull left nothing of
 *    the owner's behind.
 * 5. The fee: a small buy is quoted at the top tier again when the price is
 *    back at the minimum.
 *
 * Read-only: it sends nothing.
 * Run: RPC_URL=<rpc> npx ts-node scripts/17-check-pull.ts <mint> [<mint> …]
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
  derivePoolAddress,
  derivePositionAddress,
  derivePositionNftAccount,
  getAmountAFromLiquidityDelta,
  getAmountBFromLiquidityDelta,
  getLiquidityDeltaFromAmountA,
  getUnClaimLpFee,
} from "@meteora-ag/cp-amm-sdk";
import { BENCH_DEVNET_CONFIG, BENCH_SPIKE_PROGRAM_ID } from "../lib/benchSpike";
import { isPublicRpcUrl, RPC_URL } from "../lib/env";
import { Report, run } from "../lib/report";
import { SOL_DECIMALS, TOKEN_DECIMALS, big } from "../lib/template";

/** Bench's program lives at the ID the spike's test program had (devnet). */
const BENCH_PROGRAM_ID = BENCH_SPIKE_PROGRAM_ID;
const SUPPLY = 21_000_000n * 10n ** BigInt(TOKEN_DECIMALS);
/** The anchor is 1e-4 of the launch liquidity. */
const ANCHOR_DIVISOR = 10_000n;
/** Bench's token state: 152 bytes; the mint at 40. */
const TOKEN_STATE_SIZE = 152;
const TOKEN_STATE_MINT_OFFSET = 40;
/**
 * Bench's launch record: pool at 40, position at 72; since step 6 the restart
 * flag at 127, the number of pulls at 128 and the last pull's time at 132.
 */
const RECORD_POOL_OFFSET = 40;
const RECORD_POSITION_OFFSET = 72;
const RECORD_RESTART_PENDING_OFFSET = 127;
const RECORD_PULLS_OFFSET = 128;
const RECORD_LAST_PULL_OFFSET = 132;
/** Rounding dust a restart may leave in Bench's vault, in base units. */
const VAULT_DUST = 1_000n;

const key = (data: Buffer, at: number) =>
  new PublicKey(data.subarray(at, at + 32));

async function checkMint(
  connection: Connection,
  cpAmm: CpAmm,
  report: Report,
  mint: PublicKey
): Promise<void> {
  const item = mint.toBase58().slice(0, 6);

  // 1. Bench's own two accounts, read as bytes.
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
  const restartPending = record.data[RECORD_RESTART_PENDING_OFFSET] === 1;
  const pulls = record.data.readUInt32LE(RECORD_PULLS_OFFSET);
  const lastPullAt = record.data.readBigInt64LE(RECORD_LAST_PULL_OFFSET);
  report.check(
    item,
    "the launch record counts at least one pull",
    pulls > 0 && lastPullAt > 0n,
    `${pulls} pull(s), the last at ${new Date(Number(lastPullAt) * 1000).toISOString()}; restart ${restartPending ? "owed" : "done"}`
  );
  const [nftMint] = PublicKey.findProgramAddressSync(
    [Buffer.from("position_nft_mint"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const [benchVault] = PublicKey.findProgramAddressSync(
    [Buffer.from("token_vault"), mint.toBuffer()],
    BENCH_PROGRAM_ID
  );
  const pool = derivePoolAddress(BENCH_DEVNET_CONFIG, mint, NATIVE_MINT);
  const position = derivePositionAddress(nftMint);
  report.check(
    item,
    "the SDK's addresses are the launch record's",
    pool.equals(key(record.data, RECORD_POOL_OFFSET)) &&
      position.equals(key(record.data, RECORD_POSITION_OFFSET)),
    `pool ${pool.toBase58()}`
  );

  // 2. The price and the position, as the SDK decodes them.
  const state = await cpAmm.fetchPoolState(pool);
  const positionState = await cpAmm.fetchPositionState(position);
  const sqrtPrice = big(state.sqrtPrice);
  const sqrtMin = big(state.sqrtMinPrice);
  const launchLiquidity = big(
    getLiquidityDeltaFromAmountA(
      new BN(SUPPLY.toString()),
      state.sqrtMinPrice,
      MAX_SQRT_PRICE,
      CollectFeeMode.OnlyB
    )
  );
  const anchor = launchLiquidity / ANCHOR_DIVISOR;
  const unlocked = big(positionState.unlockedLiquidity);
  report.check(
    item,
    "the position's anchor is untouched",
    big(positionState.permanentLockedLiquidity) === anchor,
    `${anchor} (1e-4 of the launch liquidity)`
  );
  if (restartPending) {
    report.check(
      item,
      "restart owed: the price is above the minimum, and the position holds only its anchor",
      sqrtPrice > sqrtMin && unlocked === 0n,
      `sqrt price ${sqrtPrice} against the minimum ${sqrtMin}`
    );
  } else {
    report.check(
      item,
      "restarted: the price is exactly the pool's minimum",
      sqrtPrice === sqrtMin,
      `sqrt price ${sqrtPrice}`
    );
    report.check(
      item,
      "restarted: the position holds unlocked liquidity again",
      unlocked > 0n,
      `${unlocked} unlocked, of ${big(state.liquidity)} in the pool`
    );
  }
  const nft = await getAccount(
    connection,
    derivePositionNftAccount(nftMint),
    "confirmed",
    TOKEN_2022_PROGRAM_ID
  );
  report.check(
    item,
    "the position's NFT still belongs to the token state",
    nft.owner.equals(tokenState.pubkey) && nft.amount === 1n,
    "so only Bench's program can move the liquidity"
  );

  // 3. The tokens.
  const vault = big(
    (await connection.getTokenAccountBalance(benchVault, "confirmed")).value
      .amount
  );
  const poolTokens = big(
    (await connection.getTokenAccountBalance(state.tokenAVault, "confirmed"))
      .value.amount
  );
  if (!restartPending)
    report.check(
      item,
      "Bench's vault keeps only rounding dust",
      vault < VAULT_DUST,
      `${vault} base units`
    );
  else
    report.info(
      item,
      "Bench's vault holds the tokens the restart will add",
      `${vault} base units`
    );
  const neededTokens = big(
    getAmountAFromLiquidityDelta(
      state.sqrtPrice,
      MAX_SQRT_PRICE,
      state.liquidity,
      Rounding.Up,
      CollectFeeMode.OnlyB
    )
  );
  report.check(
    item,
    "the pool's token vault holds what its liquidity needs at this price",
    poolTokens >= neededTokens && poolTokens - neededTokens < VAULT_DUST,
    `${poolTokens} base units held, ${neededTokens} needed by the SDK's math; ${SUPPLY - poolTokens - vault} are with holders`
  );

  // 4. The SOL: liquidity, Meteora's fees, the positions' unclaimed fees.
  const poolSol = big(
    (await connection.getTokenAccountBalance(state.tokenBVault, "confirmed"))
      .value.amount
  );
  const liquiditySol = big(
    getAmountBFromLiquidityDelta(
      state.sqrtMinPrice,
      state.sqrtPrice,
      state.liquidity,
      Rounding.Down,
      CollectFeeMode.OnlyB
    )
  );
  const protocolFee = big(state.protocolBFee);
  const positions = await cpAmm.getAllPositionsByPool(pool);
  let unclaimed = 0n;
  for (const { account } of positions)
    unclaimed += big(getUnClaimLpFee(state, account).feeTokenB);
  const accounted = liquiditySol + protocolFee + unclaimed;
  const surplus = poolSol - accounted;
  report.check(
    item,
    "every lamport in the pool is liquidity or a fee",
    // Each trade and each liquidity change rounds in the pool's favor.
    surplus >= 0n && surplus < 1_000n,
    `${poolSol} lamports held: ${liquiditySol} liquidity, ${protocolFee} Meteora's fees, ${unclaimed} unclaimed by ${positions.length} position(s); ${surplus} of rounding`
  );
  if (!restartPending)
    report.check(
      item,
      "at the minimum the pool's liquidity holds no SOL",
      liquiditySol === 0n,
      "everything buyers put in went out with the pull"
    );

  // 5. The fee at the minimum price.
  if (sqrtPrice === sqrtMin) {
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
      "a buy of 0.001 SOL is quoted at the fee's top tier again",
      big(quote.totalFee) === 15_000n && big(quote.swapOutAmount) > 0n,
      `fee ${quote.totalFee} lamports (1.5%), ${quote.swapOutAmount} base units out`
    );
  }
}

async function main(): Promise<void> {
  const mints = process.argv.slice(2);
  if (mints.length === 0) {
    console.error(
      "usage: RPC_URL=<rpc> npx ts-node scripts/17-check-pull.ts <mint> [<mint> …]"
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
  const report = new Report("17-check-pull");
  for (const mint of mints)
    await checkMint(connection, cpAmm, report, new PublicKey(mint));
  report.finish({ mints });
}

run(main);
