/**
 * For tests only: a DAMM v2 pool and position account's data, as far as fees
 * go, written at the offsets `app/lib/damm-pool.ts` reads them from.
 */
import { getAddressEncoder, type Address } from "@solana/kit";
import { DAMM_POOL_SIZE, DAMM_POSITION_SIZE } from "../damm-pool";

const POOL_DISCRIMINATOR = [241, 154, 109, 4, 17, 177, 109, 188];
const POSITION_DISCRIMINATOR = [170, 188, 143, 228, 122, 64, 247, 208];

/** `value` as `size` little-endian bytes at `offset`. */
function put(data: Uint8Array, offset: number, size: number, value: bigint) {
  for (let i = 0; i < size; i++)
    data[offset + i] = Number((value >> BigInt(8 * i)) & 0xffn);
}

/** A pool account's data with its fee counter for token B (SOL). */
export function poolData(feeBPerLiquidity: bigint): Uint8Array {
  const data = new Uint8Array(DAMM_POOL_SIZE);
  data.set(POOL_DISCRIMINATOR);
  put(data, 520, 32, feeBPerLiquidity);
  return data;
}

/** A position account's data: its pool, its fee checkpoint and pending fees for token B, and its liquidity. */
export function positionData(fields: {
  pool: Address;
  checkpoint?: bigint;
  pending?: bigint;
  unlocked?: bigint;
  locked?: bigint;
}): Uint8Array {
  const data = new Uint8Array(DAMM_POSITION_SIZE);
  data.set(POSITION_DISCRIMINATOR);
  data.set(getAddressEncoder().encode(fields.pool), 8);
  put(data, 104, 32, fields.checkpoint ?? 0n);
  put(data, 144, 8, fields.pending ?? 0n);
  put(data, 152, 16, fields.unlocked ?? 0n);
  put(data, 184, 16, fields.locked ?? 0n);
  return data;
}
