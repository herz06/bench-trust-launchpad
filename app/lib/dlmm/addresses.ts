/**
 * Meteora DLMM Pro's program addresses, from the keys they are derived
 * from: a pair's launch pool and a pool through a config, a pool's two
 * reserves, its oracle, its tick arrays and its bitmap extension; a
 * position and a limit order from the mint of their NFT, and the token
 * account that holds that NFT; and the two addresses every pool shares.
 *
 * The seeds are the SDK's own (@meteora-ag/dlmm-pro-sdk 0.2.0-rc.0,
 * helpers/pda.ts and helpers/token.ts: findNftAccount), which the app
 * doesn't import because it needs web3.js v1. addresses.test.ts holds every
 * one to what the SDK derived (sdk-parity.vectors.json).
 *
 * Pure address math with Kit: nothing here reads the chain.
 */
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  getAddressEncoder,
  getI32Encoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  TOKEN_2022_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { DLMM_LAUNCH_POOL_SEED, DLMM_PRO_PROGRAM_ADDRESS } from "./program";
import { tickArrayIndexOf, tickAtSqrtPrice, topUsableTick } from "./ticks";

const text = (value: string): ReadonlyUint8Array =>
  new TextEncoder().encode(value);
const key = (value: Address): ReadonlyUint8Array =>
  getAddressEncoder().encode(value);

async function dlmm(...seeds: ReadonlyUint8Array[]): Promise<Address> {
  const [found] = await getProgramDerivedAddress({
    programAddress: DLMM_PRO_PROGRAM_ADDRESS,
    seeds,
  });
  return found;
}

function compareBytes(a: ArrayLike<number>, b: ArrayLike<number>): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++)
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
}

/**
 * Two mints as a pool's seeds have them: the larger first, the mints
 * compared as bytes (the SDK's sortMints). So a pool's address is the same
 * whichever of the two is its token X; every Bench mint sorts before
 * wrapped SOL (docs/token-order-requirement.md), which makes wrapped SOL the
 * first.
 */
function largerFirst(
  mintA: Address,
  mintB: Address
): [ReadonlyUint8Array, ReadonlyUint8Array] {
  const a = key(mintA);
  const b = key(mintB);
  return compareBytes(a, b) > 0 ? [a, b] : [b, a];
}

/**
 * The launch pool of two mints: `["l_pool", larger mint, smaller mint]`
 * (the SDK's deriveLaunchPool). No config is part of it, so a pair has
 * exactly one, whoever creates it; DLMM Pro lets only a payer create it who
 * holds some of both tokens.
 */
export async function findDlmmLaunchPoolAddress(input: {
  mintA: Address;
  mintB: Address;
}): Promise<Address> {
  return dlmm(
    text(DLMM_LAUNCH_POOL_SEED),
    ...largerFirst(input.mintA, input.mintB)
  );
}

/**
 * The pool of two mints created through a config:
 * `["pool", config, larger mint, smaller mint]`.
 */
export async function findDlmmPoolAddress(input: {
  config: Address;
  mintA: Address;
  mintB: Address;
}): Promise<Address> {
  return dlmm(
    text("pool"),
    key(input.config),
    ...largerFirst(input.mintA, input.mintB)
  );
}

/** A pool's own token account for one of its mints: `["reserve", mint, pool]`. */
export function findDlmmReserveAddress(input: {
  mint: Address;
  pool: Address;
}): Promise<Address> {
  return dlmm(text("reserve"), key(input.mint), key(input.pool));
}

/** A pool's oracle, which every swap writes: `["oracle", pool]`. */
export function findDlmmOracleAddress(pool: Address): Promise<Address> {
  return dlmm(text("oracle"), key(pool));
}

/** One of a pool's tick arrays: `["tick_array", pool, index]`, the index as an i32. */
export function findDlmmTickArrayAddress(
  pool: Address,
  index: number
): Promise<Address> {
  return dlmm(text("tick_array"), key(pool), getI32Encoder().encode(index));
}

/**
 * The two tick arrays that hold a Bench pool's range, the floor's and then
 * the top's, from what the pool account itself says and never changes:
 * the floor is the tick of the price the pool started at
 * (`initSqrtPrice`), the top is the highest tick its spacing can use. A
 * page that has read a pool account knows from it which two accounts to
 * read beside it, without the token's DLMM Pro record
 * (app/lib/trade/chain.ts). Whether the pool is a Bench pool at all, with
 * its range on these two ticks, is for pool.ts to say once both are read.
 *
 * Null for a price or a tick spacing no pool can have.
 */
export async function findDlmmRangeTickArrays(
  pool: Address,
  header: { initSqrtPrice: bigint; tickSpacing: number }
): Promise<readonly [Address, Address] | null> {
  let indexes: [number, number];
  try {
    const { tickSpacing } = header;
    indexes = [
      tickArrayIndexOf(tickAtSqrtPrice(header.initSqrtPrice), tickSpacing),
      tickArrayIndexOf(topUsableTick(tickSpacing), tickSpacing),
    ];
  } catch {
    return null;
  }
  const [floor, top] = await Promise.all(
    indexes.map((index) => findDlmmTickArrayAddress(pool, index))
  );
  return [floor, top];
}

/**
 * A pool's bitmap extension: `["bitmap", pool]`. A pool has one only if
 * somebody created it; a swap names it exactly then.
 */
export function findDlmmBitmapExtensionAddress(
  pool: Address
): Promise<Address> {
  return dlmm(text("bitmap"), key(pool));
}

/** A position, from the mint of its NFT: `["position", NFT mint]`. */
export function findDlmmPositionAddress(nftMint: Address): Promise<Address> {
  return dlmm(text("position"), key(nftMint));
}

/** A limit order, from the mint of its NFT: `["limit_order", NFT mint]`. */
export function findDlmmLimitOrderAddress(nftMint: Address): Promise<Address> {
  return dlmm(text("limit_order"), key(nftMint));
}

/**
 * The token account that holds a position's or a limit order's NFT: the
 * owner's associated token account for the NFT's mint, under Token-2022.
 */
export async function findDlmmNftAccountAddress(input: {
  nftMint: Address;
  owner: Address;
}): Promise<Address> {
  const [found] = await findAssociatedTokenPda({
    owner: input.owner,
    mint: input.nftMint,
    tokenProgram: TOKEN_2022_PROGRAM_ADDRESS,
  });
  return found;
}

/** DLMM Pro's pool authority, `["pool_auth"]`: program.ts has it as a constant. */
export function findDlmmPoolAuthorityAddress(): Promise<Address> {
  return dlmm(text("pool_auth"));
}

/** DLMM Pro's event authority, Anchor's `["__event_authority"]`: program.ts has it as a constant. */
export function findDlmmEventAuthorityAddress(): Promise<Address> {
  return dlmm(text("__event_authority"));
}

/** A Bench token's pool on DLMM Pro and the accounts that belong to it alone. */
export type DlmmPoolAddresses = {
  /** The pool of the token and wrapped SOL. */
  pool: Address;
  /** The pool's token account for the token (token X) and for wrapped SOL (token Y). */
  reserveX: Address;
  reserveY: Address;
  oracle: Address;
  bitmapExtension: Address;
};

/** A pool of a token and wrapped SOL with what belongs to it, wherever the pool is. */
async function withWhatBelongsToIt(
  mint: Address,
  pool: Address
): Promise<DlmmPoolAddresses> {
  const [reserveX, reserveY, oracle, bitmapExtension] = await Promise.all([
    findDlmmReserveAddress({ mint, pool }),
    findDlmmReserveAddress({ mint: WSOL_MINT_ADDRESS, pool }),
    findDlmmOracleAddress(pool),
    findDlmmBitmapExtensionAddress(pool),
  ]);
  return { pool, reserveX, reserveY, oracle, bitmapExtension };
}

/**
 * The addresses of a token's launch pool, from its mint alone: the one
 * launch pool the token and wrapped SOL have. The tick arrays need the
 * template's two ticks as well (`findDlmmTickArrayAddress`), the position
 * its NFT's mint.
 */
export async function findDlmmLaunchPoolAddresses(input: {
  mint: Address;
}): Promise<DlmmPoolAddresses> {
  return withWhatBelongsToIt(
    input.mint,
    await findDlmmLaunchPoolAddress({
      mintA: input.mint,
      mintB: WSOL_MINT_ADDRESS,
    })
  );
}

/**
 * The addresses of a token's pool through a config, from its mint and that
 * config. The tick arrays and the position need more here too.
 */
export async function findDlmmPoolAddresses(input: {
  mint: Address;
  config: Address;
}): Promise<DlmmPoolAddresses> {
  return withWhatBelongsToIt(
    input.mint,
    await findDlmmPoolAddress({
      config: input.config,
      mintA: input.mint,
      mintB: WSOL_MINT_ADDRESS,
    })
  );
}
