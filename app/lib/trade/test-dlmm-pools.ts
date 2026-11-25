/**
 * Bench pools on DLMM Pro for the trading tests, as the program's own test
 * recorded them against mainnet's DLMM Pro build
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json, written by
 * dlmm_vectors.rs): each token's addresses as the program derived them,
 * and its pool's accounts as they stood after each launch and before each
 * trade, fee claim, pull and call of Bench's, read the way the trade box
 * reads them.
 *
 * Test-only: no module of the app imports this.
 */
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  type Address,
} from "@solana/kit";
import record from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { decodeDlmmPool } from "../dlmm/accounts";
import { findDlmmRangeTickArrays } from "../dlmm/addresses";
import { benchPoolOf, type DlmmBenchPool } from "../dlmm/pool";
import { DLMM_PRO_PROGRAM_ADDRESS, type DlmmAccount } from "../dlmm/program";

export const DLMM_RECORD = record;

/** The accounts the record keeps of a pool at one moment, base64. */
export type RecordedAccounts = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
};

/** DLMM Pro's swap event as the record writes it: its fields, and its bytes from the discriminator on. */
export type RecordedSwapEvent = {
  preTick: number;
  postTick: number;
  preSqrtPrice: string;
  postSqrtPrice: string;
  swapForY: boolean;
  amountIn: string;
  amountLeft: string;
  amountOut: string;
  bytes: string;
};

/** A trade as the record writes it. */
export type RecordedTrade = RecordedAccounts & {
  note: string;
  side: string;
  amountIn: string;
  landed: boolean;
  amountOut?: string;
  event?: RecordedSwapEvent;
  after?: { sqrtPrice: string; tickCurrent: string; liquidity: string };
  error?: number;
};

export const RECORDED_TRADES = record.trades as RecordedTrade[];

/** Account data as the record writes it. */
export const recordedBytes = (base64: string): Uint8Array =>
  new Uint8Array(getBase64Encoder().encode(base64));

/** An account of DLMM Pro's with this data. */
export const dlmmAccount = (data: Uint8Array): DlmmAccount => ({
  owner: DLMM_PRO_PROGRAM_ADDRESS,
  data,
});

/** A token of the record: each of its addresses as the program derived it. */
export function recordedToken(name: string) {
  const found = record.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`the record has no token "${name}"`);
  return {
    name,
    mint: address(found.mint),
    pool: address(found.pool),
    reserveX: address(found.reserveX),
    reserveY: address(found.reserveY),
    oracle: address(found.oracle),
    floorTickArray: address(found.floorTickArray),
    topTickArray: address(found.topTickArray),
    bitmapExtension: address(found.bitmapExtension),
    tokenState: address(found.tokenState),
  };
}

/** A recorded pool as the trade box reads it; null where it isn't one Bench quotes. */
export function recordedPool(vector: RecordedAccounts): DlmmBenchPool | null {
  const token = recordedToken(vector.token);
  return benchPoolOf({
    address: token.pool,
    mint: token.mint,
    pool: dlmmAccount(recordedBytes(vector.pool)),
    floorTickArray: dlmmAccount(recordedBytes(vector.floorTickArray)),
    topTickArray: dlmmAccount(recordedBytes(vector.topTickArray)),
  });
}

/** A recorded pool that must be one Bench quotes. */
export function recordedBenchPool(vector: RecordedAccounts): DlmmBenchPool {
  const pool = recordedPool(vector);
  if (!pool) throw new Error(`not a Bench pool: ${vector.token}`);
  return pool;
}

/** Every set of accounts the record holds: after each launch, before each trade, claim and pull, and before Bench's calls. */
export const RECORDED_ACCOUNTS: RecordedAccounts[] = [
  ...record.launches,
  ...record.trades,
  ...record.claims,
  ...record.pulls,
  ...(record.calls as Partial<RecordedAccounts>[]).filter(
    (vector): vector is RecordedAccounts => vector.pool !== undefined
  ),
];

/** The recorded pools that read as Bench's. */
export const RECORDED_DLMM_POOLS: DlmmBenchPool[] = RECORDED_ACCOUNTS.map(
  recordedPool
).filter((pool): pool is DlmmBenchPool => pool !== null);

/** Where a tick array names its pool (app/lib/dlmm/accounts.ts: decodeDlmmTickArray). */
const TICK_ARRAY_POOL_AT = 8;

/**
 * A recorded pool's three accounts under another pool's address: each tick
 * array names that pool, and the two lie at the addresses that follow from
 * it (app/lib/dlmm/addresses.ts: findDlmmRangeTickArrays). The token and
 * everything else stay the record's.
 *
 * The trade box keeps the tick arrays of each DLMM Pro pool it has read for
 * as long as its module lives (app/lib/trade/chain.ts), and Bun runs every
 * test file in one process: a test file that reads a pool through it needs
 * a pool no other file reads.
 */
export async function recordedPoolAs(
  vector: RecordedAccounts,
  pool: Address
): Promise<{
  mint: Address;
  pool: Address;
  floorTickArray: Address;
  topTickArray: Address;
  /** The three accounts' data, as DLMM Pro owns them. */
  data: {
    pool: Uint8Array;
    floorTickArray: Uint8Array;
    topTickArray: Uint8Array;
  };
  /** The pool as the trade box reads it from them. */
  read: DlmmBenchPool;
}> {
  const token = recordedToken(vector.token);
  const poolData = recordedBytes(vector.pool);
  const range = await findDlmmRangeTickArrays(pool, decodeDlmmPool(poolData));
  if (!range) throw new Error(`no range in the pool of ${vector.token}`);
  const [floorTickArray, topTickArray] = range;
  const key = getAddressEncoder().encode(pool);
  const naming = (base64: string) => {
    const data = recordedBytes(base64);
    data.set(key, TICK_ARRAY_POOL_AT);
    return data;
  };
  const data = {
    pool: poolData,
    floorTickArray: naming(vector.floorTickArray),
    topTickArray: naming(vector.topTickArray),
  };
  const read = benchPoolOf({
    address: pool,
    mint: token.mint,
    pool: dlmmAccount(data.pool),
    floorTickArray: dlmmAccount(data.floorTickArray),
    topTickArray: dlmmAccount(data.topTickArray),
  });
  if (!read) throw new Error(`not a Bench pool under ${pool}: ${vector.token}`);
  return { mint: token.mint, pool, floorTickArray, topTickArray, data, read };
}
