import {
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findTokenStatePda,
  getGlobalEncoder,
  getTicketEncoder,
  getTokenStateEncoder,
  SalePhase,
  TICKET_SEED,
} from "../../generated/bench";
import { launchTemplate } from "../launch-template";
import { rentFor, type FakeChain } from "./test-token-chain";

/**
 * What the market's server tests share: distinct addresses, and a token's
 * state, for tests that list the live tokens the way the server does (a
 * live token's own accounts are test-dlmm-market.ts').
 *
 * And what a token's page reads while its trusted sale runs
 * (sale-book.test.ts, market-runtime.test.ts): the token's state where the
 * program keeps it, in whatever phase, the tickets of its depositors, and
 * the program's settings with a launch template.
 */

export const SOL = 1_000_000_000n;
/** The starting market cap every token launches with (docs/creator-withdrawal-model.md, Template). */
export const M0 = 50n * SOL;

/** A distinct, valid address: the `index`th of its `kind` (any byte). */
export function addressOf(kind: number, index: number): Address {
  const bytes = new Uint8Array(32).fill(kind);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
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
/** Test token `number`'s mint: the one test-dlmm-market.ts gives a live token too. */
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
