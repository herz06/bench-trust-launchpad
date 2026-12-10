/**
 * Bench's own addresses for a token on Meteora DLMM Pro, beside DLMM Pro's
 * (addresses.ts): the token's DLMM Pro record, the mints of the program's
 * position NFT and of a pull's temporary order NFT, the address the program
 * signs its events with, the PDA that alone may create pools through
 * Bench's config, every address of a launch, and a launched token's pool
 * accounts as its record names them.
 *
 * The seeds are the program's (anchor/programs/bench/src/constants.rs; the
 * generated client has them as constants). The launch's derivations are
 * the ones the program's own tests use (tests/common/dlmm.rs:
 * DlmmAddresses), and bench-addresses.test.ts holds them to the addresses
 * the real program recorded (tests/fixtures/dlmm.vectors.json).
 *
 * Pure address math with Kit: nothing here reads the chain. No server-only
 * code: the browser and the scripts use it too.
 */
import {
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_ORDER_NFT_MINT_SEED,
  DLMM_POOL_CREATOR_SEED,
  DLMM_POOL_SEED,
  DLMM_POSITION_NFT_MINT_SEED,
  LAUNCH_PAYER_SEED,
  LAUNCH_SEED,
  LAUNCH_WSOL_SEED,
  PAYOUT_VAULT_SEED,
  PULL_WSOL_SEED,
  SALE_VAULT_SEED,
  TOKEN_STATE_SEED,
  TOKEN_VAULT_SEED,
  type DlmmPool as DlmmPoolRecord,
} from "../../generated/bench";
import {
  findDlmmBitmapExtensionAddress,
  findDlmmLimitOrderAddress,
  findDlmmNftAccountAddress,
  findDlmmPoolAddresses,
  findDlmmPositionAddress,
  findDlmmTickArrayAddress,
} from "./addresses";

const key = (value: Address): ReadonlyUint8Array =>
  getAddressEncoder().encode(value);

async function bench(
  programAddress: Address,
  ...seeds: ReadonlyUint8Array[]
): Promise<Address> {
  const [found] = await getProgramDerivedAddress({ programAddress, seeds });
  return found;
}

/**
 * The token's DLMM Pro record, `["dlmm_pool", mint]`: written by the first
 * step of its launch (`dlmm_create_pool`) and never changed. It names the
 * pool and every account of it the program checks from then on.
 */
export function findDlmmPoolRecordAddress(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  return bench(programAddress, DLMM_POOL_SEED, key(mint));
}

/** The mint of the program's position NFT, `["dlmm_position_nft_mint", mint]`. */
export function findDlmmPositionNftMintAddress(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  return bench(programAddress, DLMM_POSITION_NFT_MINT_SEED, key(mint));
}

/** The mint of a pull's temporary order NFT, `["dlmm_order_nft_mint", mint]`. */
export function findDlmmOrderNftMintAddress(
  mint: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  return bench(programAddress, DLMM_ORDER_NFT_MINT_SEED, key(mint));
}

/**
 * The program's PDA `["dlmm_pool_creator"]`: the pool creator authority of
 * Bench's config on DLMM Pro, the only address DLMM Pro lets create a pool
 * through that config. The program signs for it in a launch's first step,
 * and DLMM Pro names it as the partner of each pool created so.
 */
export function findDlmmPoolCreatorAddress(
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  return bench(programAddress, DLMM_POOL_CREATOR_SEED);
}

/**
 * The address Bench's program signs its events with, Anchor's
 * `["__event_authority"]` under the program: every DLMM Pro instruction of
 * Bench's writes its event as a call of the program to itself, signed by it
 * (`emit_cpi!`), and names it among its accounts.
 */
export function findBenchEventAuthorityAddress(
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<Address> {
  return bench(programAddress, new TextEncoder().encode("__event_authority"));
}

/** A pull's temporary order: its NFT's mint, the token state's account for that NFT, and the order itself. */
export type DlmmOrderAddresses = {
  orderNftMint: Address;
  orderNftAccount: Address;
  limitOrder: Address;
};

/**
 * The three accounts of a pull's temporary order. The program takes no other
 * address in their places (`layout::order_addresses`): the NFT's account is
 * the token state's associated Token-2022 account, and the order is
 * `["limit_order", NFT mint]` under DLMM Pro.
 */
export async function findDlmmOrderAddresses(
  input: { mint: Address; tokenState: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmOrderAddresses> {
  const orderNftMint = await findDlmmOrderNftMintAddress(
    input.mint,
    programAddress
  );
  const [orderNftAccount, limitOrder] = await Promise.all([
    findDlmmNftAccountAddress({
      nftMint: orderNftMint,
      owner: input.tokenState,
    }),
    findDlmmLimitOrderAddress(orderNftMint),
  ]);
  return { orderNftMint, orderNftAccount, limitOrder };
}

/** A launched token's pool on DLMM Pro, as its record names it, with the pool's bitmap extension. */
export type DlmmPoolAccounts = {
  pool: Address;
  oracle: Address;
  reserveX: Address;
  reserveY: Address;
  position: Address;
  positionNftAccount: Address;
  tickArrayLower: Address;
  tickArrayUpper: Address;
  /**
   * `["bitmap", pool]` under DLMM Pro, whether or not anyone created it:
   * Bench's instructions carry this account always, and pass it on to DLMM
   * Pro only when the pool says it exists.
   */
  bitmapExtension: Address;
};

/**
 * The pool accounts of a token from its DLMM Pro record: exactly the ones
 * the program checks every DLMM Pro instruction's accounts against.
 */
export async function dlmmPoolAccountsOf(
  record: Pick<
    DlmmPoolRecord,
    | "pool"
    | "oracle"
    | "reserveX"
    | "reserveY"
    | "position"
    | "positionNftAccount"
    | "tickArrayLower"
    | "tickArrayUpper"
  >
): Promise<DlmmPoolAccounts> {
  return {
    pool: record.pool,
    oracle: record.oracle,
    reserveX: record.reserveX,
    reserveY: record.reserveY,
    position: record.position,
    positionNftAccount: record.positionNftAccount,
    tickArrayLower: record.tickArrayLower,
    tickArrayUpper: record.tickArrayUpper,
    bitmapExtension: await findDlmmBitmapExtensionAddress(record.pool),
  };
}

/** Bench's own accounts a launched DLMM Pro token's pull and fee claims name. */
export type DlmmTokenAccounts = {
  tokenState: Address;
  launchRecord: Address;
  dlmmPoolRecord: Address;
  tokenVault: Address;
  saleVault: Address;
  /** The wrapped-SOL account a pull or a claim creates and closes again. */
  pullWsol: Address;
  eventAuthority: Address;
};

/** Bench's own accounts of `owner`'s token `mint` that its pull and its fee claims name. */
export async function findDlmmTokenAccounts(
  input: { owner: Address; mint: Address },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmTokenAccounts> {
  const mint = key(input.mint);
  const [
    tokenState,
    launchRecord,
    dlmmPoolRecord,
    tokenVault,
    saleVault,
    pullWsol,
    eventAuthority,
  ] = await Promise.all([
    bench(programAddress, TOKEN_STATE_SEED, key(input.owner)),
    bench(programAddress, LAUNCH_SEED, mint),
    findDlmmPoolRecordAddress(input.mint, programAddress),
    bench(programAddress, TOKEN_VAULT_SEED, mint),
    bench(programAddress, SALE_VAULT_SEED, mint),
    bench(programAddress, PULL_WSOL_SEED, mint),
    findBenchEventAuthorityAddress(programAddress),
  ]);
  return {
    tokenState,
    launchRecord,
    dlmmPoolRecord,
    tokenVault,
    saleVault,
    pullWsol,
    eventAuthority,
  };
}

/** Every address a DLMM Pro launch of a token names, Bench's and DLMM Pro's. */
export type DlmmLaunchAddresses = DlmmPoolAccounts & {
  tokenState: Address;
  launchRecord: Address;
  tokenVault: Address;
  saleVault: Address;
  payoutVault: Address;
  launchPayer: Address;
  /**
   * The wrapped-SOL account that exists only inside the second step, in
   * `launchPayer`'s name: the step wraps the trusted sale's SOL in it for
   * the buy and closes it again.
   */
  launchWsol: Address;
  /** Bench's config on DLMM Pro, which the pool is created through. */
  dlmmConfig: Address;
  /** The program's PDA that signs for the pool's creation through that config. */
  poolCreator: Address;
  dlmmPoolRecord: Address;
  positionNftMint: Address;
  eventAuthority: Address;
};

/**
 * Every address of a token's DLMM Pro launch, worked out before its pool
 * exists: the pool of the token and wrapped SOL through Bench's config (its
 * address follows from the config and the two mints), its tick arrays by
 * the template's `floorArrayIndex` and `topArrayIndex`, the position from
 * the program's NFT mint, and Bench's own accounts of the launch. Once the
 * first step has run, the token's record names the pool's accounts
 * (`dlmmPoolAccountsOf`): a pool keeps the template it was created with,
 * and the config.
 */
export async function findDlmmLaunchAddresses(
  input: {
    mint: Address;
    /** The token's owner: the token state is `["token_state", owner]`. */
    owner: Address;
    floorArrayIndex: number;
    topArrayIndex: number;
    /**
     * Bench's config on DLMM Pro, as Bench's DLMM Pro settings name it
     * (`poolConfig`): the program creates the pool through no other.
     */
    config: Address;
  },
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<DlmmLaunchAddresses> {
  const mint = key(input.mint);
  const [
    tokenState,
    launchRecord,
    tokenVault,
    saleVault,
    payoutVault,
    launchPayer,
    launchWsol,
    poolCreator,
    dlmmPoolRecord,
    positionNftMint,
    eventAuthority,
    pool,
  ] = await Promise.all([
    bench(programAddress, TOKEN_STATE_SEED, key(input.owner)),
    bench(programAddress, LAUNCH_SEED, mint),
    bench(programAddress, TOKEN_VAULT_SEED, mint),
    bench(programAddress, SALE_VAULT_SEED, mint),
    bench(programAddress, PAYOUT_VAULT_SEED, mint),
    bench(programAddress, LAUNCH_PAYER_SEED, mint),
    bench(programAddress, LAUNCH_WSOL_SEED, mint),
    findDlmmPoolCreatorAddress(programAddress),
    findDlmmPoolRecordAddress(input.mint, programAddress),
    findDlmmPositionNftMintAddress(input.mint, programAddress),
    findBenchEventAuthorityAddress(programAddress),
    findDlmmPoolAddresses({ mint: input.mint, config: input.config }),
  ]);
  const [position, positionNftAccount, tickArrayLower, tickArrayUpper] =
    await Promise.all([
      findDlmmPositionAddress(positionNftMint),
      findDlmmNftAccountAddress({
        nftMint: positionNftMint,
        owner: tokenState,
      }),
      findDlmmTickArrayAddress(pool.pool, input.floorArrayIndex),
      findDlmmTickArrayAddress(pool.pool, input.topArrayIndex),
    ]);
  return {
    tokenState,
    launchRecord,
    tokenVault,
    saleVault,
    payoutVault,
    launchPayer,
    launchWsol,
    dlmmConfig: input.config,
    poolCreator,
    dlmmPoolRecord,
    positionNftMint,
    eventAuthority,
    pool: pool.pool,
    oracle: pool.oracle,
    reserveX: pool.reserveX,
    reserveY: pool.reserveY,
    bitmapExtension: pool.bitmapExtension,
    position,
    positionNftAccount,
    tickArrayLower,
    tickArrayUpper,
  };
}
