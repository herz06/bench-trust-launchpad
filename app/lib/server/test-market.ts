import {
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  getU128Encoder,
  none,
  type Address,
} from "@solana/kit";
import {
  AccountState,
  getTokenEncoder,
  TOKEN_PROGRAM_ADDRESS,
} from "@solana-program/token";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findTokenStatePda,
  findTokenVaultPda,
  getGlobalEncoder,
  getLaunchRecordEncoder,
  getTicketEncoder,
  getTokenStateEncoder,
  SalePhase,
  TICKET_SEED,
} from "../../generated/bench";
import { poolData, positionData } from "../claim-fees/test-accounts";
import { decodeDammPool } from "../damm-pool";
import {
  DAMM_V2_PROGRAM_ADDRESS,
  WSOL_MINT_ADDRESS,
} from "../launch-addresses";
import { DAMM_MAX_SQRT_PRICE, launchTemplate } from "../launch-template";
import { trustedWithLamports } from "../market/numbers";
import { findLaunchRecordAddress } from "./launch-chain";
import { rentFor, type FakeChain } from "./test-token-chain";

/**
 * What the market's server tests share (market-chain.test.ts,
 * market-handlers.test.ts, market-runtime.test.ts): live tokens on a fake
 * chain, each with the four accounts a snapshot reads: its launch record,
 * its pool, the program's position in that pool and the token's vault. The
 * pool and the position are written at the offsets `app/lib/damm-pool.ts`
 * reads them from. And a token's state, for tests that list the live tokens the way
 * the server does.
 *
 * And what a token's page reads while its trusted sale runs
 * (sale-book.test.ts, market-runtime.test.ts): the token's state where the
 * program keeps it, in whatever phase, the tickets of its depositors, and
 * the program's settings with a launch template.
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
  /** The token's vault (`["token_vault", mint]`). */
  vault: Address;
};

/** What a test token is made of; every field but `number` has a default. */
export type MarketTestTokenFields = {
  number: number;
  /** Lamports in the position. Default 0: the price is the pool's minimum. */
  sol?: bigint;
  pulls?: number;
  lastPullAt?: bigint;
  restartPending?: boolean;
  /** Unix time of the launch. Default: 1,800,000,600. */
  launchedAt?: bigint;
  /** The position's unlocked liquidity. Default: the launch's, less the anchor. */
  unlocked?: bigint;
  /** The position's locked liquidity, the anchor. Default: the launch's anchor. */
  locked?: bigint;
  /** Liquidity of other people's positions in the pool. Default: none. */
  outside?: bigint;
  /** The pool's liquidity. Default: the position's and the outsiders' together. */
  poolLiquidity?: bigint;
  /** The tokens in the token's vault. Default: none. */
  vaultTokens?: bigint;
  programAddress?: Address;
};

/** The position's liquidity and the pool's, as `writeLiveToken` writes them. */
function liquidityOf(fields: MarketTestTokenFields) {
  const unlocked =
    fields.unlocked ?? TEMPLATE.launchLiquidity - TEMPLATE.anchorLiquidity;
  const locked = fields.locked ?? TEMPLATE.anchorLiquidity;
  return {
    unlocked,
    locked,
    pool: fields.poolLiquidity ?? unlocked + locked + (fields.outside ?? 0n),
  };
}

/**
 * The "trusted with" of a token `writeLiveToken` writes with `fields`, as
 * app/lib/market/numbers.ts works it out (numbers.test.ts holds that to the
 * program): for the tests of what carries it, which needn't redo its math.
 */
export function trustedWithFor(
  fields: Omit<MarketTestTokenFields, "number">
): bigint {
  const liquidity = liquidityOf({ number: 0, ...fields });
  return trustedWithLamports({
    pool: decodeDammPool(
      marketPoolData({
        mint: addressOf(1, 0),
        sqrtPrice: sqrtPriceWith(fields.sol ?? 0n),
        liquidity: liquidity.pool,
      })
    ),
    position: { unlockedLiquidity: liquidity.unlocked },
    vaultTokens: fields.vaultTokens ?? 0n,
    restartPending: fields.restartPending ?? false,
  });
}

/**
 * Writes a live token's launch record, pool, position and vault onto
 * `chain`: a token of the template with `sol` lamports in the program's
 * position, which holds the launch liquidity unless `unlocked` and `locked`
 * say otherwise, alone in its pool unless `outside` says otherwise.
 */
export async function writeLiveToken(
  chain: FakeChain,
  fields: MarketTestTokenFields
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
        amm: 0,
        reserved: new Uint8Array(50),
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
  const liquidity = liquidityOf(fields);
  damm(
    pool,
    marketPoolData({
      mint,
      sqrtPrice: sqrtPriceWith(fields.sol ?? 0n),
      liquidity: liquidity.pool,
    })
  );
  damm(
    position,
    positionData({
      pool,
      unlocked: liquidity.unlocked,
      locked: liquidity.locked,
    })
  );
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
  return { number: fields.number, mint, launchRecord, pool, position, vault };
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
    /** Default: `addressOf(1, number)`, test token `number`'s mint. */
    mint?: Address;
    programAddress?: Address;
  }
): Address {
  const address = addressOf(4, fields.number);
  const data = Uint8Array.from(
    getTokenStateEncoder().encode({
      owner: addressOf(5, fields.number),
      mint: fields.mint ?? addressOf(1, fields.number),
      number: fields.number,
      phase: fields.phase ?? SalePhase.Live,
      createdAt: 1_800_000_000n,
      bump: 255,
      tokenVaultBump: 254,
      saleVaultBump: 253,
      presaleTotal: 2n * SOL,
      depositors: 1,
      closedAt: 1_800_000_500n,
      reopenedAt: 0n,
      reserved: new Uint8Array(36),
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

// ---------------------------------------------------------------- a token's trusted sale

const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;

/** The wallet that test token `number`'s state names as its owner. */
export const saleOwner = (number: number): Address => addressOf(5, number);
/** Test token `number`'s mint: the one `writeLiveToken` gives it too. */
export const saleMint = (number: number): Address => addressOf(1, number);

export type MarketTestSale = {
  number: number;
  mint: Address;
  owner: Address;
  /** The token state's own address: `["token_state", owner]`. */
  state: Address;
};

/**
 * Writes the token state of token `number` onto `chain` where the program
 * keeps it, at `["token_state", owner]`: a trusted sale as the server finds
 * it from the owner its list names (sale-book.ts). Written again, it is the
 * same account with new figures: a deposit, a close, a launch.
 */
export async function writeSale(
  chain: FakeChain,
  fields: {
    number: number;
    /** Default: open. */
    phase?: SalePhase;
    /** Lamports committed. Default: none. */
    presaleTotal?: bigint;
    /** Tickets holding a deposit. Default: none. */
    depositors?: number;
    /** Unix time of the close. Default: 0 for an open sale, else 1,800,000,500. */
    closedAt?: bigint;
    /** The byte the phase is stored as, where a test needs one no client knows. */
    phaseByte?: number;
    /** Default: `saleOwner(number)`. */
    owner?: Address;
    /** Default: `saleMint(number)`. */
    mint?: Address;
    programAddress?: Address;
  }
): Promise<MarketTestSale> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const owner = fields.owner ?? saleOwner(fields.number);
  const mint = fields.mint ?? saleMint(fields.number);
  const phase = fields.phase ?? SalePhase.Open;
  const [state, bump] = await findTokenStatePda({ owner }, { programAddress });
  const data = Uint8Array.from(
    getTokenStateEncoder().encode({
      owner,
      mint,
      number: fields.number,
      phase,
      createdAt: 1_800_000_000n,
      bump,
      tokenVaultBump: 254,
      saleVaultBump: 253,
      presaleTotal: fields.presaleTotal ?? 0n,
      depositors: fields.depositors ?? 0,
      closedAt:
        fields.closedAt ?? (phase === SalePhase.Open ? 0n : 1_800_000_500n),
      reopenedAt: 0n,
      reserved: new Uint8Array(36),
    })
  );
  // After the discriminator (8), the owner (32), the mint (32) and the number (4).
  if (fields.phaseByte !== undefined) data[76] = fields.phaseByte;
  chain.set({
    address: state,
    owner: programAddress,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
  return { number: fields.number, mint, owner, state };
}

/**
 * Writes `depositor`'s ticket in `mint`'s trusted sale onto `chain`, at
 * `["ticket", mint, depositor]`, holding `amount` lamports, and returns its
 * address.
 */
export async function writeTicket(
  chain: FakeChain,
  fields: {
    mint: Address;
    depositor: Address;
    amount: bigint;
    programAddress?: Address;
  }
): Promise<Address> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const key = getAddressEncoder();
  const [address, bump] = await getProgramDerivedAddress({
    programAddress,
    seeds: [TICKET_SEED, key.encode(fields.mint), key.encode(fields.depositor)],
  });
  const data = Uint8Array.from(
    getTicketEncoder().encode({
      depositor: fields.depositor,
      mint: fields.mint,
      amount: fields.amount,
      lastApprovalExpiresAt: 1_800_000_400n,
      bump,
      reserved: new Uint8Array(32),
    })
  );
  chain.set({
    address,
    owner: programAddress,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
  return address;
}

/**
 * Writes the program's global settings onto `chain` with the launch
 * template of `startingMarketCap` lamports (default: 50 SOL, the template
 * until 2026-11-19; the docs' is 100 SOL since), as
 * `set_template` leaves them; 0 for settings without a template. Returns
 * the settings' address.
 */
export async function writeSettings(
  chain: FakeChain,
  fields: { startingMarketCap?: bigint; programAddress?: Address } = {}
): Promise<Address> {
  const programAddress = fields.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const startingMarketCap = fields.startingMarketCap ?? M0;
  const template =
    startingMarketCap > 0n ? launchTemplate(startingMarketCap) : null;
  const [address, bump] = await findGlobalPda({ programAddress });
  const data = Uint8Array.from(
    getGlobalEncoder().encode({
      admin: addressOf(6, 1),
      passkeyOriginLen: 0,
      passkeyOrigin: new Uint8Array(64),
      bump,
      benchPayer: addressOf(6, 2),
      approvalSigner: addressOf(6, 3),
      launchesOpen: template !== null,
      templateFrozen: false,
      dammConfig: template ? addressOf(6, 4) : SYSTEM_PROGRAM,
      startingMarketCap,
      sqrtMinPrice: template?.sqrtMinPrice ?? 0n,
      launchLiquidity: template?.launchLiquidity ?? 0n,
      feeSqrtPriceStepBps: template?.feeSqrtPriceStepBps ?? 0,
      treasury: template ? addressOf(6, 5) : SYSTEM_PROGRAM,
      benchFeesBump: 0,
      // No payer waits to confirm: unset reads as the zero address.
      pendingBenchPayer: SYSTEM_PROGRAM,
      // No admin waits to confirm either.
      pendingAdmin: SYSTEM_PROGRAM,
      launchAmm: 0,
      reserved: new Uint8Array(16),
    })
  );
  chain.set({
    address,
    owner: programAddress,
    lamports: rentFor(data.length),
    executable: false,
    data,
  });
  return address;
}
