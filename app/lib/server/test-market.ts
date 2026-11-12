import {
  getAddressDecoder,
  getAddressEncoder,
  getU128Encoder,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getLaunchRecordEncoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { poolData, positionData } from "../claim-fees/test-accounts";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { DAMM_MAX_SQRT_PRICE, launchTemplate } from "../launch-template";
import { findLaunchRecordAddress } from "./launch-chain";
import { rentFor, type FakeChain } from "./test-token-chain";

/**
 * What the market's server tests share (market-chain.test.ts,
 * market-handlers.test.ts, market-runtime.test.ts): live tokens on a fake
 * chain, each with the three accounts a snapshot reads: its launch record,
 * its pool and the program's position in that pool. The pool and the
 * position are written at the offsets `app/lib/damm-pool.ts` reads them
 * from. And a token's state, for tests that list the live tokens the way
 * the server does.
 */

export const SOL = 1_000_000_000n;
/** The starting market cap every token launches with (docs/creator-withdrawal-model.md, Template). */
export const M0 = 50n * SOL;
export const TEMPLATE = launchTemplate(M0);

/**
 * The pool's price with `sol` lamports in the position. The spec's curve is
 * market cap = M0 * (1 + S / M0)^2, and the market cap goes with the square
 * of the sqrt price: sqrtPrice = sqrtMinPrice * (1 + S / M0).
 */
export const sqrtPriceWith = (sol: bigint) =>
  (TEMPLATE.sqrtMinPrice * (M0 + sol)) / M0;

/** A distinct, valid address: the `index`th of its `kind` (any byte). */
export function addressOf(kind: number, index: number): Address {
  const bytes = new Uint8Array(32).fill(kind);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
}

/**
 * A pool account's data, as `launch` makes a Bench pool: its pair, its
 * range from the template's price to DAMM v2's maximum, its price, its
 * liquidity, and Bench's fee schedule with fees in SOL only (the fields
 * app/lib/trade/quote.ts holds a pool to before it quotes).
 */
export function marketPoolData(fields: {
  mint: Address;
  sqrtPrice: bigint;
  /** Default: wrapped SOL. */
  quote?: Address;
  /** Default: the template's. */
  sqrtMinPrice?: bigint;
  /** Default: the launch's. */
  liquidity?: bigint;
  /** The pool's count of the fees it has taken in SOL (`fee_b_per_liquidity`). Default: none yet. */
  feesTaken?: bigint;
}): Uint8Array {
  const data = poolData(0n);
  const key = getAddressEncoder();
  const u128 = getU128Encoder();
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const sqrtMinPrice = fields.sqrtMinPrice ?? TEMPLATE.sqrtMinPrice;
  // The market-cap fee schedule (docs/fee-schedule.md): 1.5% falling by
  // 0.06% over 19 steps, never expiring.
  view.setBigUint64(8, 15_000_000n, true);
  data[16] = 3;
  view.setUint16(22, 19, true);
  view.setUint32(24, TEMPLATE.feeSqrtPriceStepBps, true);
  view.setUint32(28, 0xffff_ffff, true);
  view.setBigUint64(32, 600_000n, true);
  data[48] = 20;
  data[50] = 20;
  data.set(u128.encode(sqrtMinPrice), 152);
  data.set(key.encode(fields.mint), 168);
  data.set(key.encode(fields.quote ?? WSOL_MINT_ADDRESS), 200);
  data.set(u128.encode(fields.liquidity ?? TEMPLATE.launchLiquidity), 360);
  data.set(u128.encode(sqrtMinPrice), 424);
  data.set(u128.encode(DAMM_MAX_SQRT_PRICE), 440);
  data.set(u128.encode(fields.sqrtPrice), 456);
  // A u256, written as its two halves.
  const feesTaken = fields.feesTaken ?? 0n;
  data.set(u128.encode(feesTaken & ((1n << 128n) - 1n)), 520);
  data.set(u128.encode(feesTaken >> 128n), 536);
  // Enabled (481: 0), and fees in SOL only.
  data[484] = 1;
  return data;
}

export type MarketTestToken = {
  number: number;
  mint: Address;
  launchRecord: Address;
  pool: Address;
  position: Address;
};

/**
 * Writes a live token's launch record, pool and position onto `chain`: a
 * token of the template with `sol` lamports in the program's position, which
 * holds the launch liquidity unless `unlocked` and `locked` say otherwise.
 */
export async function writeLiveToken(
  chain: FakeChain,
  fields: {
    number: number;
    /** Lamports in the position. Default 0: the price is the pool's minimum. */
    sol?: bigint;
    pulls?: number;
    lastPullAt?: bigint;
    restartPending?: boolean;
    /** Unix time of the launch. Default: 1,800,000,600. */
    launchedAt?: bigint;
    unlocked?: bigint;
    locked?: bigint;
    programAddress?: Address;
  }
): Promise<MarketTestToken> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const mint = addressOf(1, fields.number);
  const pool = addressOf(2, fields.number);
  const position = addressOf(3, fields.number);
  const launchRecord = await findLaunchRecordAddress(mint, programAddress);
  chain.set({
    address: launchRecord,
    owner: programAddress,
    lamports: rentFor(191),
    executable: false,
    data: Uint8Array.from(
      getLaunchRecordEncoder().encode({
        mint,
        pool,
        position,
        launchedAt: fields.launchedAt ?? 1_800_000_600n,
        tokensBought: 796_036_174_716n,
        unpaidTickets: 0,
        bump: 255,
        payoutVaultBump: 254,
        positionNftMintBump: 253,
        restartPending: fields.restartPending ?? false,
        pulls: fields.pulls ?? 0,
        lastPullAt: fields.lastPullAt ?? 0n,
        reserved: new Uint8Array(51),
      })
    ),
  });
  const damm = (address: Address, data: Uint8Array) =>
    chain.set({
      address,
      owner: DAMM_V2_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  damm(
    pool,
    marketPoolData({ mint, sqrtPrice: sqrtPriceWith(fields.sol ?? 0n) })
  );
  damm(
    position,
    positionData({
      pool,
      unlocked:
        fields.unlocked ?? TEMPLATE.launchLiquidity - TEMPLATE.anchorLiquidity,
      locked: fields.locked ?? TEMPLATE.anchorLiquidity,
    })
  );
  return { number: fields.number, mint, launchRecord, pool, position };
}

/**
 * Writes the token state of token `number` onto `chain`, as the listing of
 * the live tokens finds it (launch-chain.ts: listSalesInPhase), and returns
 * its address. The state's own address and its owner's wallet are stand-ins:
 * a listing reads neither.
 */
export function writeTokenState(
  chain: FakeChain,
  fields: {
    number: number;
    /** Default: live. */
    phase?: SalePhase;
    programAddress?: Address;
  }
): Address {
  const address = addressOf(4, fields.number);
  const data = Uint8Array.from(
    getTokenStateEncoder().encode({
      owner: addressOf(5, fields.number),
      mint: addressOf(1, fields.number),
      number: fields.number,
      phase: fields.phase ?? SalePhase.Live,
      createdAt: 1_800_000_000n,
      bump: 255,
      tokenVaultBump: 254,
      saleVaultBump: 253,
      presaleTotal: 2n * SOL,
      depositors: 1,
      closedAt: 1_800_000_500n,
      reserved: new Uint8Array(44),
    })
  );
  chain.set({
    address,
    owner: fields.programAddress ?? BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
  return address;
}
