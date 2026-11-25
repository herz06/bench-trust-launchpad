import {
  address,
  getAddressEncoder,
  getBase64Encoder,
  getProgramDerivedAddress,
  none,
  type Address,
} from "@solana/kit";
import {
  AccountState,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import record from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  AMM_DLMM_PRO,
  BENCH_PROGRAM_ADDRESS,
  DLMM_POOL_SEED,
  findDlmmSettingsPda,
  findGlobalPda,
  findTokenVaultPda,
  getDlmmPoolEncoder,
  getDlmmSettingsEncoder,
  getGlobalDecoder,
  getGlobalEncoder,
  getLaunchRecordEncoder,
} from "../../generated/bench";
import { decodeDlmmPool, decodeDlmmTickArray } from "../dlmm/accounts";
import {
  findDlmmReserveAddress,
  findDlmmTickArrayAddress,
} from "../dlmm/addresses";
import { dlmmTemplateArguments } from "../dlmm/bench-settings";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { tickArrayIndexOf } from "../dlmm/ticks";
import { findLaunchRecordAddress } from "./launch-chain";
import { addressOf } from "./test-market";
import { rentFor, type FakeChain } from "./test-token-chain";

/**
 * Live tokens on Meteora DLMM Pro for the market's server tests
 * (market-chain.dlmm.test.ts, market-handlers.dlmm.test.ts), on the same
 * made-up chain as test-market.ts's DAMM v2 tokens (test-token-chain.ts).
 *
 * A DLMM Pro pool isn't made up here: it is written from the bytes the real
 * program recorded (anchor/programs/bench/tests/fixtures/dlmm.vectors.json,
 * written by anchor/programs/bench/tests/dlmm_vectors.rs with Bench's
 * program against mainnet's DLMM Pro build). The record keeps a pool's
 * accounts at moments of its life (right after a launch; just before a
 * trade, a fee claim or a pull), each of a token whose addresses it lists.
 * A test token is one such moment, with the accounts Bench's program keeps
 * beside the pool: the token's launch record naming DLMM Pro, its DLMM Pro
 * record (`["dlmm_pool", mint]`) and its vault (`["token_vault", mint]`).
 *
 * And what a sale's tests read while launches go to DLMM Pro: the switch in
 * the program's settings, and Bench's DLMM Pro settings.
 *
 * Test-only: no module of the app imports this.
 */

/** Where a pool stood: its price, its current tick, its active liquidity. */
export type RecordedStanding = {
  sqrtPrice: string;
  tickCurrent: number;
  liquidity: string;
};

/** The accounts the record keeps of a pool at one moment, base64, and the name of the token they are of. */
export type RecordedState = {
  token: string;
  pool: string;
  floorTickArray: string;
  topTickArray: string;
  position: string;
};

/** A launch: the trusted sale's lamports, the tokens its buy bought, the pool right after. */
export type RecordedLaunch = RecordedState & {
  presaleLamports: string;
  tokensBought: string;
  after: RecordedStanding;
};

/** DLMM Pro's swap event as the record writes the parts of its fee. */
export type RecordedSwap = {
  amountIn: string;
  amountOut: string;
  mmFee: string;
  protocolFee: string;
  limitOrderFee: string;
  hostFee: string;
  partnerFee: string;
};

/** A trade: a buy (lamports in) or a sale (base units in), and what DLMM Pro did with it. */
export type RecordedTrade = RecordedState & {
  note: string;
  side: string;
  amountIn: string;
  before: RecordedStanding;
  landed: boolean;
  amountOut?: string;
  event?: RecordedSwap;
  after?: RecordedStanding;
  /** DLMM Pro's error code, where it refused. */
  error?: number;
};

/** A fee claim of the owner's, before it. */
export type RecordedClaim = RecordedState & {
  note: string;
  before: RecordedStanding;
  landed: boolean;
  feesLamports: string;
};

/**
 * A pull, before it: `liquidityLamports` is what the pool paid out for it
 * apart from the position's fees, which is what "trusted with" says.
 */
export type RecordedPull = RecordedState & {
  note: string;
  before: RecordedStanding;
  after: RecordedStanding;
  vaultTokens: string;
  orderLamports: string;
  orderSaleTokens: string;
  liquidityLamports: string;
  feesLamports: string;
  tokensSold: string;
};

/** The template every recorded pool was created with: 100 SOL at tick spacing 32. */
export const RECORDED_TEMPLATE = record.template;
export const RECORDED_LAUNCHES = record.launches as RecordedLaunch[];
export const RECORDED_TRADES = record.trades as RecordedTrade[];
export const RECORDED_CLAIMS = record.claims as RecordedClaim[];
export const RECORDED_PULLS = record.pulls as RecordedPull[];
export const RECORDED_TOKENS = record.tokens;

/** The record's launches were made at a starting market cap of 100 SOL (dlmm_vectors.rs: open_launches_at_100_sol). */
export const RECORDED_M0 = 100_000_000_000n;

/** The recorded token named `name`: its addresses. */
export function recordedToken(name: string) {
  const found = record.tokens.find((token) => token.name === name);
  if (!found) throw new Error(`the record has no token "${name}"`);
  return found;
}

/** An account's data as the record writes it. */
export const recordedBytes = (base64: string): Uint8Array =>
  new Uint8Array(getBase64Encoder().encode(base64));

/** A DLMM Pro live token on a chain: the addresses a snapshot reads, and its pool's reserve of the token. */
export type DlmmTestToken = {
  number: number;
  mint: Address;
  pool: Address;
  launchRecord: Address;
  /** Its DLMM Pro record, `["dlmm_pool", mint]`. */
  dlmmRecord: Address;
  /** The pool's tick arrays of the floor and of the top, as the record names them. */
  tickArrayLower: Address;
  tickArrayUpper: Address;
  /** The token's vault (`["token_vault", mint]`). */
  vault: Address;
  /** The pool's reserve of the token: the pool's own, no holder's. */
  reserveX: Address;
  /** The program's position, as the launch record names it: no snapshot reads it. */
  position: Address;
};

/** What a DLMM Pro test token is made of; all but `number` and `state` have a default. */
export type DlmmTestTokenFields = {
  number: number;
  /** The moment of the record the pool and its two tick arrays are written from. */
  state: RecordedState;
  /** The tokens in the token's vault. Default: none. */
  vaultTokens?: bigint;
  /** The pull's order, as the DLMM Pro record keeps it. Default: the recorded template's. */
  orderLamports?: bigint;
  orderSaleTokens?: bigint;
  /** The floor's price in the DLMM Pro record. Default: the recorded template's. */
  floorSqrtPrice?: bigint;
  /** The launch record's figures. Defaults: launched at 1,800,000,600, the record's 1 SOL sale bought, never pulled. */
  launchedAt?: bigint;
  tokensBought?: bigint;
  pulls?: number;
  lastPullAt?: bigint;
  /** The AMM the launch record names. Default: DLMM Pro. */
  amm?: number;
  /**
   * Another mint and pool to write the recorded pool under, for tests that
   * need more DLMM Pro tokens than the record has: the bytes where the pool
   * names its token and its reserve, and where the tick arrays name their
   * pool, are rewritten, and the tick arrays' addresses follow from the
   * pool. Default: the recorded token's own.
   */
  as?: { mint: Address; pool: Address };
  programAddress?: Address;
};

/** `data` with `value`'s 32 bytes at `at`. */
function withKey(data: Uint8Array, at: number, value: Address): Uint8Array {
  const out = Uint8Array.from(data);
  out.set(getAddressEncoder().encode(value), at);
  return out;
}

/**
 * Writes a DLMM Pro live token onto `chain`: its pool and the pool's two
 * tick arrays as they stood at `state`, owned by DLMM Pro; the token's
 * launch record naming DLMM Pro, that pool and the program's position; its
 * DLMM Pro record, as the launch's first step writes it under the recorded
 * template; and its vault.
 */
export async function writeDlmmLiveToken(
  chain: FakeChain,
  fields: DlmmTestTokenFields
): Promise<DlmmTestToken> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const recorded = recordedToken(fields.state.token);
  const template = RECORDED_TEMPLATE;
  const mint = fields.as?.mint ?? address(recorded.mint);
  const pool = fields.as?.pool ?? address(recorded.pool);
  const [reserveX, tickArrayLower, tickArrayUpper] = fields.as
    ? await Promise.all([
        findDlmmReserveAddress({ mint, pool }),
        findDlmmTickArrayAddress(
          pool,
          tickArrayIndexOf(template.floorTick, template.tickSpacing)
        ),
        findDlmmTickArrayAddress(
          pool,
          tickArrayIndexOf(template.topTick, template.tickSpacing)
        ),
      ])
    : [
        address(recorded.reserveX),
        address(recorded.floorTickArray),
        address(recorded.topTickArray),
      ];
  const position = fields.as
    ? addressOf(0xd3, fields.number)
    : address(recorded.position);

  // The pool and its two tick arrays, the recorded bytes. Under another
  // mint and pool: the pool's token X (offset 8) and its reserve of it
  // (72), and each tick array's pool (8), each read back by the app's own
  // decoders.
  let poolData = recordedBytes(fields.state.pool);
  let lowerData = recordedBytes(fields.state.floorTickArray);
  let upperData = recordedBytes(fields.state.topTickArray);
  if (fields.as) {
    poolData = withKey(withKey(poolData, 8, mint), 72, reserveX);
    lowerData = withKey(lowerData, 8, pool);
    upperData = withKey(upperData, 8, pool);
    const read = decodeDlmmPool(poolData);
    if (
      read.tokenXMint !== mint ||
      read.reserveX !== reserveX ||
      decodeDlmmTickArray(lowerData).pool !== pool ||
      decodeDlmmTickArray(upperData).pool !== pool
    )
      throw new Error("The recorded accounts weren't rewritten where meant");
  }
  const dlmm = (at: Address, data: Uint8Array) =>
    chain.set({
      address: at,
      owner: DLMM_PRO_PROGRAM_ADDRESS,
      lamports: rentFor(data.length),
      executable: false,
      data,
    });
  dlmm(pool, poolData);
  dlmm(tickArrayLower, lowerData);
  dlmm(tickArrayUpper, upperData);

  const launchRecord = await findLaunchRecordAddress(mint, programAddress);
  const launchData = Uint8Array.from(
    getLaunchRecordEncoder().encode({
      mint,
      pool,
      position,
      launchedAt: fields.launchedAt ?? 1_800_000_600n,
      // What the record's 1 SOL sales bought (launches[3]).
      tokensBought: fields.tokensBought ?? 204_796_933_639n,
      unpaidTickets: 0,
      bump: 255,
      payoutVaultBump: 254,
      positionNftMintBump: 253,
      // `dlmm_launch` writes false, and nothing sets it on DLMM Pro.
      restartPending: false,
      pulls: fields.pulls ?? 0,
      lastPullAt: fields.lastPullAt ?? 0n,
      amm: fields.amm ?? AMM_DLMM_PRO,
      reserved: new Uint8Array(50),
    })
  );
  chain.set({
    address: launchRecord,
    owner: programAddress,
    lamports: rentFor(launchData.length),
    executable: false,
    data: launchData,
  });

  const [dlmmRecord, recordBump] = await getProgramDerivedAddress({
    programAddress,
    seeds: [DLMM_POOL_SEED, getAddressEncoder().encode(mint)],
  });
  const recordData = Uint8Array.from(
    getDlmmPoolEncoder().encode({
      mint,
      pool,
      oracle: fields.as
        ? addressOf(0xd4, fields.number)
        : address(recorded.oracle),
      reserveX,
      reserveY: fields.as
        ? addressOf(0xd5, fields.number)
        : address(recorded.reserveY),
      position,
      positionNftAccount: fields.as
        ? addressOf(0xd6, fields.number)
        : address(recorded.positionNftAccount),
      tickArrayLower,
      tickArrayUpper,
      floorSqrtPrice: fields.floorSqrtPrice ?? BigInt(template.floorSqrtPrice),
      floorTick: template.floorTick,
      topTick: template.topTick,
      tickSpacing: template.tickSpacing,
      orderLamports: fields.orderLamports ?? BigInt(template.orderLamports),
      orderSaleTokens:
        fields.orderSaleTokens ?? BigInt(template.orderSaleTokens),
      createdAt: 1_800_000_550n,
      bump: recordBump,
      positionNftMintBump: 252,
      orderNftMintBump: 251,
      reserved: new Uint8Array(64),
    })
  );
  chain.set({
    address: dlmmRecord,
    owner: programAddress,
    lamports: rentFor(recordData.length),
    executable: false,
    data: recordData,
  });

  const [vault] = await findTokenVaultPda({ mint }, { programAddress });
  const vaultData = Uint8Array.from(
    getTokenEncoder().encode({
      mint,
      // The token's state owns the vault; a stand-in, which no snapshot reads.
      owner: addressOf(4, fields.number),
      amount: fields.vaultTokens ?? 0n,
      delegate: none(),
      state: AccountState.Initialized,
      isNative: none(),
      delegatedAmount: 0n,
      closeAuthority: none(),
    })
  );
  chain.set({
    address: vault,
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: rentFor(vaultData.length),
    executable: false,
    data: vaultData,
  });

  return {
    number: fields.number,
    mint,
    pool,
    launchRecord,
    dlmmRecord,
    tickArrayLower,
    tickArrayUpper,
    vault,
    reserveX,
    position,
  };
}

// ---------------------------------------------------------------- the settings

/**
 * Makes the program's settings on `chain` (test-market.ts: writeSettings
 * writes them) say that new launches go to `amm`, as `set_launch_amm`
 * leaves them.
 */
export async function setLaunchAmm(
  chain: FakeChain,
  amm: number,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): Promise<void> {
  const [global] = await findGlobalPda({ programAddress });
  const account = chain.accounts.get(global);
  if (!account) throw new Error("No settings to switch: write them first");
  const settings = getGlobalDecoder().decode(account.data);
  chain.set({
    ...account,
    data: Uint8Array.from(
      getGlobalEncoder().encode({ ...settings, launchAmm: amm })
    ),
  });
}

/**
 * Writes Bench's DLMM Pro settings (`["dlmm_settings"]`) onto `chain` as
 * `set_dlmm_template` leaves them: the template for `startingMarketCap` in
 * pools of `tickSpacing` (app/lib/dlmm/bench-settings.ts:
 * dlmmTemplateArguments), and nothing else. Returns the settings' address.
 */
export async function writeDlmmSettings(
  chain: FakeChain,
  fields: {
    startingMarketCap: bigint;
    tickSpacing: number;
    programAddress?: Address;
  }
): Promise<Address> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const settings = dlmmTemplateArguments({
    startingMarketCap: fields.startingMarketCap,
    tickSpacing: fields.tickSpacing,
  });
  const [at, bump] = await findDlmmSettingsPda({ programAddress });
  const data = Uint8Array.from(
    getDlmmSettingsEncoder().encode({
      startingMarketCap: fields.startingMarketCap,
      tickSpacing: settings.tickSpacing,
      floorTick: settings.floorTick,
      topTick: settings.template.topTick,
      floorSqrtPrice: settings.template.floorSqrtPrice,
      targetIncreaseBps: settings.template.targetIncreaseBps,
      feeSqrtPriceStepBps: settings.feeSqrtPriceStepBps,
      orderLamports: settings.orderLamports,
      orderSaleTokens: settings.orderSaleTokens,
      floorArrayIndex: settings.template.floorTickArrayIndex,
      topArrayIndex: settings.template.topTickArrayIndex,
      bump,
      reserved: new Uint8Array(64),
    })
  );
  chain.set({
    address: at,
    owner: programAddress,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
  return at;
}

/** A program's settings field that isn't set: the zero address. */
const UNSET = "11111111111111111111111111111111" as Address;

/**
 * Writes the program's settings onto `chain` as they stand while new
 * launches go to DLMM Pro: the global settings with the starting market cap
 * of `startingMarketCap` lamports (default: 100 SOL, the record's) and the
 * switch on DLMM Pro, and Bench's DLMM Pro settings with the template for
 * that market cap in pools of `tickSpacing` (default 32; `writeDlmmSettings`).
 * 0 for settings without a template: the global settings then have none,
 * and there are no DLMM Pro settings. The global settings' DAMM v2 config
 * and template stay unset: nothing a token on DLMM Pro does reads them.
 * Returns the global settings' address.
 */
export async function writeDlmmWorldSettings(
  chain: FakeChain,
  fields: {
    startingMarketCap?: bigint;
    tickSpacing?: number;
    programAddress?: Address;
  } = {}
): Promise<Address> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const startingMarketCap = fields.startingMarketCap ?? RECORDED_M0;
  const [global, bump] = await findGlobalPda({ programAddress });
  const data = Uint8Array.from(
    getGlobalEncoder().encode({
      admin: addressOf(6, 1),
      passkeyOriginLen: 0,
      passkeyOrigin: new Uint8Array(64),
      bump,
      benchPayer: addressOf(6, 2),
      approvalSigner: addressOf(6, 3),
      launchesOpen: startingMarketCap > 0n,
      templateFrozen: false,
      dammConfig: UNSET,
      startingMarketCap,
      sqrtMinPrice: 0n,
      launchLiquidity: 0n,
      feeSqrtPriceStepBps: 0,
      treasury: startingMarketCap > 0n ? addressOf(6, 5) : UNSET,
      benchFeesBump: 0,
      // No payer and no admin wait to confirm: unset reads as the zero address.
      pendingBenchPayer: UNSET,
      pendingAdmin: UNSET,
      launchAmm: AMM_DLMM_PRO,
      reserved: new Uint8Array(16),
    })
  );
  chain.set({
    address: global,
    owner: programAddress,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
  if (startingMarketCap > 0n)
    await writeDlmmSettings(chain, {
      startingMarketCap,
      tickSpacing: fields.tickSpacing ?? 32,
      programAddress,
    });
  return global;
}
