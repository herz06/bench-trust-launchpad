/**
 * Tokens launched on Meteora DLMM Pro, for the server's tests: the 13 tokens
 * and the nine launches of the real program's recorded run
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json: Bench's program
 * against mainnet's DLMM Pro build in LiteSVM), and the accounts Bench's
 * program writes for them, as it writes them: its DLMM Pro settings, a
 * token's DLMM Pro record, the account that holds the position's NFT.
 *
 * Bench's own addresses here are worked out from the program's seeds, not
 * with the app's helpers (app/lib/dlmm/bench-addresses.ts), so that a test
 * holds those helpers to something of its own.
 *
 * Test-only: no module of the app imports this.
 */
import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  none,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { AccountState, getTokenEncoder } from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_ORDER_NFT_MINT_SEED,
  DLMM_POOL_SEED,
  DLMM_POSITION_NFT_MINT_SEED,
  findDlmmSettingsPda,
  getDlmmPoolEncoder,
  getDlmmSettingsEncoder,
  type DlmmSettings,
} from "../../generated/bench";
import record from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import { dlmmTemplateArguments } from "../dlmm/bench-settings";

export const RECORDED = record;
export type RecordedToken = (typeof record.tokens)[number];
export type RecordedLaunch = (typeof record.launches)[number];

const SOL = 1_000_000_000n;

/** The recorded launches' starting market cap (dlmm_vectors.rs: open_launches_at_100_sol). */
export const RECORDED_M0 = 100n * SOL;

/**
 * The config the recorded run created every pool through: Bench's, number
 * 3031 of the program's PDA `["dlmm_pool_creator"]`, which the Rust tests
 * create the way DLMM Pro does, at the address Meteora created it at on
 * mainnet and devnet (tests/common/dlmm.rs: dlmm_config).
 */
export const RECORDED_DLMM_CONFIG = address(record.dlmmConfig);

/**
 * The address Bench's program signs its events with, `["__event_authority"]`
 * (held to the program's own derivation in bench-addresses.test.ts).
 */
export const BENCH_EVENT_AUTHORITY = address(
  "6PNA1w4TnmbWjnyVof3hbTbcVAUpj6veNb37ZaphngdW"
);

/** Account data as the record writes it. */
export const bytes = (base64: string): Uint8Array =>
  new Uint8Array(getBase64Encoder().encode(base64));

export function recordedToken(name: string): RecordedToken {
  const found = record.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`the record has no token "${name}"`);
  return found;
}

/** The recorded token of a mint; throws for a mint the record doesn't have. */
export function recordedTokenOfMint(mint: Address): RecordedToken {
  const found = record.tokens.find((token) => token.mint === mint);
  if (!found) throw new Error("not a token of the recorded run");
  return found;
}

/** The recorded launch of a token, with its trusted sale and the accounts right after it. */
export function recordedLaunch(name: string): RecordedLaunch {
  const found = record.launches.find((launch) => launch.token === name);
  if (!found) throw new Error(`the record has no launch of "${name}"`);
  return found;
}

/** The nine accounts DLMM Pro creates for a token's pool in the launch's first step. */
export const createdByFirstStep = (token: RecordedToken): Address[] =>
  [
    token.pool,
    token.oracle,
    token.reserveX,
    token.reserveY,
    token.position,
    token.positionNftMint,
    token.positionNftAccount,
    token.floorTickArray,
    token.topTickArray,
  ].map((at) => address(at));

/** One of Bench's program addresses of a mint, `[seed, mint]`, with its bump. */
async function ofMint(
  seed: ReadonlyUint8Array,
  mint: Address
): Promise<readonly [Address, number]> {
  return await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [seed, getAddressEncoder().encode(mint)],
  });
}

/** The token's DLMM Pro record's address, `["dlmm_pool", mint]`. */
export const dlmmRecordAddress = async (mint: Address) =>
  (await ofMint(DLMM_POOL_SEED, mint))[0];

/** The DLMM Pro settings account's fields. */
export type DlmmSettingsFields = Omit<DlmmSettings, "discriminator">;

/**
 * Bench's DLMM Pro settings as the recorded run had them: the template for
 * 100 SOL at tick spacing 32 with a pull's order of 0.001 SOL, as
 * `set_dlmm_template` stores it, and Bench's config, as `set_dlmm_config`
 * stores it.
 */
export async function recordedDlmmSettings(
  change: Partial<DlmmSettingsFields> = {}
): Promise<DlmmSettingsFields> {
  const values = dlmmTemplateArguments({
    startingMarketCap: RECORDED_M0,
    tickSpacing: record.template.tickSpacing,
  });
  const [, bump] = await findDlmmSettingsPda();
  return {
    startingMarketCap: RECORDED_M0,
    tickSpacing: values.tickSpacing,
    floorTick: values.floorTick,
    topTick: values.template.topTick,
    floorSqrtPrice: values.template.floorSqrtPrice,
    targetIncreaseBps: values.template.targetIncreaseBps,
    feeSqrtPriceStepBps: values.feeSqrtPriceStepBps,
    orderLamports: values.orderLamports,
    orderSaleTokens: values.orderSaleTokens,
    floorArrayIndex: values.template.floorTickArrayIndex,
    topArrayIndex: values.template.topTickArrayIndex,
    bump,
    poolConfig: RECORDED_DLMM_CONFIG,
    reserved: new Uint8Array(32),
    ...change,
  };
}

/** The DLMM Pro settings account's data. */
export const dlmmSettingsData = (settings: DlmmSettingsFields): Uint8Array =>
  Uint8Array.from(getDlmmSettingsEncoder().encode(settings));

/**
 * A token's DLMM Pro record as `dlmm_create_pool` writes it: the recorded
 * token's pool accounts, the template of `settings`, the bumps of the
 * position's and a pull's order's NFT mints, and the config the pool was
 * created through (`config`: the recorded run's, unless another is given;
 * all zeroes for a launch pool from before Bench's config).
 */
export async function dlmmRecordData(
  token: RecordedToken,
  settings: Pick<
    DlmmSettingsFields,
    | "floorSqrtPrice"
    | "floorTick"
    | "topTick"
    | "tickSpacing"
    | "orderLamports"
    | "orderSaleTokens"
  >,
  createdAt: bigint,
  config: Address = RECORDED_DLMM_CONFIG
): Promise<Uint8Array> {
  const mint = address(token.mint);
  const [[, bump], [, positionNftMintBump], [, orderNftMintBump]] =
    await Promise.all([
      ofMint(DLMM_POOL_SEED, mint),
      ofMint(DLMM_POSITION_NFT_MINT_SEED, mint),
      ofMint(DLMM_ORDER_NFT_MINT_SEED, mint),
    ]);
  return Uint8Array.from(
    getDlmmPoolEncoder().encode({
      mint,
      pool: address(token.pool),
      oracle: address(token.oracle),
      reserveX: address(token.reserveX),
      reserveY: address(token.reserveY),
      position: address(token.position),
      positionNftAccount: address(token.positionNftAccount),
      tickArrayLower: address(token.floorTickArray),
      tickArrayUpper: address(token.topTickArray),
      floorSqrtPrice: settings.floorSqrtPrice,
      floorTick: settings.floorTick,
      topTick: settings.topTick,
      tickSpacing: settings.tickSpacing,
      orderLamports: settings.orderLamports,
      orderSaleTokens: settings.orderSaleTokens,
      createdAt,
      bump,
      positionNftMintBump,
      orderNftMintBump,
      config,
      reserved: new Uint8Array(32),
    })
  );
}

/** The bump of the position NFT's mint, `["dlmm_position_nft_mint", mint]`, which the launch record keeps too. */
export const positionNftMintBump = async (mint: Address) =>
  (await ofMint(DLMM_POSITION_NFT_MINT_SEED, mint))[1];

/**
 * A token account's data: a classic SPL one of 165 bytes, or a Token-2022
 * one (its first 165 bytes the same, then its extensions) for an NFT.
 */
export function tokenAccountData(
  fields: { mint: Address; owner: Address; amount: bigint },
  token2022 = false
): Uint8Array {
  const base = Uint8Array.from(
    getTokenEncoder().encode({
      mint: fields.mint,
      owner: fields.owner,
      amount: fields.amount,
      delegate: none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: 0n,
      closeAuthority: none(),
    })
  );
  if (!token2022) return base;
  const data = new Uint8Array(170);
  data.set(base);
  // The account type byte that follows a Token-2022 account's base.
  data[165] = 2;
  return data;
}
