/**
 * DLMM Pro's swaps as a landed transaction lists them, for the tests of the
 * trades readers (dlmm-swaps.ts, pool-swaps.ts, app/lib/server/pool-trades.ts)
 * and of what a member's tokens cost (app/lib/portfolio: the made-up chain
 * of test-history.ts swaps with these): `swap` with its accounts where
 * DLMM Pro's interface file has them (anchor/idls/dlmm_pro.json), its two
 * transfers, and the event it sends itself, laid out by that file's
 * `EvtSwap`; since DLMM Pro 0.2.0 also `swap_partial_fill`, as a trade and
 * as a free move of the price. And Bench's own instructions on DLMM Pro, the two that swap
 * with the account each signs its swap with in its place, and the events
 * Bench's program writes by calling itself.
 *
 * Test-only: no module of the app imports this.
 */
import {
  getAddressDecoder,
  getAddressEncoder,
  type Address,
} from "@solana/kit";
import { TRANSFER_CHECKED_DISCRIMINATOR } from "@solana-program/token";
import idl from "../../../anchor/idls/dlmm_pro.json";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_CLAIM_FEES_DISCRIMINATOR,
  DLMM_COLLECT_FEES_DISCRIMINATOR,
  DLMM_CREATE_POOL_DISCRIMINATOR,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
} from "../../generated/bench";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import type { WatchInstruction } from "./transactions";
import { SYSTEM_PROGRAM } from "../dlmm/launch-steps";

const SYSTEM_PROGRAM_ADDRESS = SYSTEM_PROGRAM as Address;

/** A distinct, valid address: the `index`th of its `kind`. */
export function dlmmAddressOf(kind: number, index: number): Address {
  const bytes = new Uint8Array(32).fill(kind);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
}

export const DLMM_PRO =
  "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n" as Address;
/** Anchor's tag for an event sent as an instruction (`EVENT_IX_TAG_LE`), which no interface file carries. */
export const EVENT_TAG = [228, 69, 165, 46, 81, 203, 154, 29];

/** DLMM Pro's accounts around a made-up pool: its authority, its event authority, its oracle and two reserves. */
export const DLMM_SIDE = {
  poolAuthority: dlmmAddressOf(21, 1),
  eventAuthority: dlmmAddressOf(21, 2),
  oracle: dlmmAddressOf(21, 3),
  reserveX: dlmmAddressOf(21, 4),
  reserveY: dlmmAddressOf(21, 5),
  tickArray: dlmmAddressOf(21, 6),
};
/** Bench's event authority, which Bench's program names when it calls itself. */
const BENCH_EVENT_AUTHORITY = dlmmAddressOf(22, 1);
/** The trader's wrapped-SOL account: its SOL isn't the token's. */
const TRADERS_SOL = dlmmAddressOf(23, 1);

type IdlType = string;
const swapOfIdl = idl.instructions.find((entry) => entry.name === "swap")!;
const swapPartialFillOfIdl = idl.instructions.find(
  (entry) => entry.name === "swap_partial_fill"
)!;
const eventOfIdl = (name: string) => ({
  discriminator: idl.events.find((event) => event.name === name)!.discriminator,
  fields: (
    idl.types.find((type) => type.name === name)!.type as {
      fields: { name: string; type: IdlType }[];
    }
  ).fields,
});
const swapEvent = eventOfIdl("EvtSwap");
const poolUpdateEvent = eventOfIdl("EvtPoolUpdate");

/** A value of a plain IDL type as borsh writes it: integers little-endian. */
function borsh(type: IdlType, value: unknown, out: number[]) {
  if (value === undefined) throw new Error(`a ${type} is missing`);
  if (type === "pubkey") {
    out.push(...getAddressEncoder().encode(value as Address));
    return;
  }
  if (type === "bool") {
    out.push(value ? 1 : 0);
    return;
  }
  const size = { u8: 1, i32: 4, u32: 4, u64: 8, u128: 16 }[type];
  if (!size) throw new Error(`unexpected IDL type ${type}`);
  let rest = BigInt(value as bigint | number);
  if (rest < 0n) rest += 1n << BigInt(8 * size);
  for (let at = 0; at < size; at++) {
    out.push(Number(rest & 0xffn));
    rest >>= 8n;
  }
}

const u64 = (value: bigint): number[] => {
  const out: number[] = [];
  borsh("u64", value, out);
  return out;
};

/** What a swap event says: a sale is token X in (`swapForY`), a buy SOL in. */
export type MadeDlmmEvent = {
  pool: Address;
  swapForY: boolean;
  amountIn: bigint;
  amountOut: bigint;
  postSqrtPrice?: bigint;
  /** Any other of the event's fields, by the interface file's names: in place of the made-up values. */
  fields?: Record<string, unknown>;
};

/** `EvtSwap` as the instruction DLMM Pro reports it with: the tag, the event's discriminator, its fields. */
export function dlmmSwapEventData(made: MadeDlmmEvent): Uint8Array {
  const values: Record<string, unknown> = {
    pool: made.pool,
    pre_tick_id: -53_472,
    post_tick_id: -53_440,
    pre_sqrt_price: 1_273_057_583_493_198_633n,
    post_sqrt_price: made.postSqrtPrice ?? 1_285_595_020_580_401_202n,
    swap_for_y: made.swapForY,
    amount_in: made.amountIn,
    amount_left: 0n,
    amount_out: made.amountOut,
    transfer_fee_in: 0n,
    transfer_fee_out: 0n,
    mm_fee: 14n,
    protocol_fee: 1n,
    limit_order_fee: 0n,
    host_fee: 0n,
    partner_fee: 0n,
    fees_on_input: !made.swapForY,
    fees_on_token_x: false,
    ...made.fields,
  };
  const out: number[] = [...EVENT_TAG, ...swapEvent.discriminator];
  for (const field of swapEvent.fields)
    borsh(field.type, values[field.name], out);
  return Uint8Array.from(out);
}

/**
 * `EvtPoolUpdate` (DLMM Pro 0.2.0) as the instruction DLMM Pro reports it
 * with: the event of a swap that moved the price and filled nothing.
 */
export function dlmmPoolUpdateEventData(made: {
  pool: Address;
  preTickId: number;
  postTickId: number;
}): Uint8Array {
  const values: Record<string, unknown> = {
    pool: made.pool,
    pre_tick_id: made.preTickId,
    post_tick_id: made.postTickId,
    pre_sqrt_price: 1_273_057_583_493_198_633n,
    post_sqrt_price: 1_209_000_000_000_000_000n,
  };
  const out: number[] = [...EVENT_TAG, ...poolUpdateEvent.discriminator];
  for (const field of poolUpdateEvent.fields)
    borsh(field.type, values[field.name], out);
  return Uint8Array.from(out);
}

/** The event DLMM Pro sends itself, as an instruction. */
export const dlmmEventRan = (data: Uint8Array): WatchInstruction => ({
  programAddress: DLMM_PRO,
  accounts: [DLMM_SIDE.eventAuthority],
  data,
});

/** What a made-up swap is. */
export type MadeDlmmSwap = {
  side: "buy" | "sell";
  /** What the trader paid (a buy) or received (a sale). */
  lamports: bigint;
  /** What the trader received (a buy) or sold (a sale). */
  tokens: bigint;
  /** Who signed as its user. */
  trader: Address;
  /** The trader's token account of the mint. */
  account: Address;
  pool: Address;
  mint: Address;
  /** The pool's reserve of the token: a token account holds one mint. Default: DLMM_SIDE.reserveX. */
  reserveX?: Address;
  /** The price after the swap, as its event says it. Default: dlmmSwapEventData's. */
  postSqrtPrice?: bigint;
  /**
   * A `swap_partial_fill` (DLMM Pro 0.2.0) in place of a `swap`: what the
   * trader offered, of which the swap took what they paid and left the
   * rest with them, and the tick it was to stop at (null: none).
   */
  partialFill?: { offered: bigint; tickIdLimit: number | null };
};

/**
 * `swap` with its accounts in the interface file's order, of `pool`, signed
 * by `trader`; with a tick limit given (null too), `swap_partial_fill`,
 * whose accounts are `swap`'s, for `amountIn` offered.
 */
export function dlmmSwapInstruction(
  made: Pick<
    MadeDlmmSwap,
    "side" | "trader" | "account" | "pool" | "mint" | "reserveX"
  > & {
    amountIn: bigint;
    tickIdLimit?: number | null;
  }
): WatchInstruction {
  const buy = made.side === "buy";
  const partial = made.tickIdLimit !== undefined;
  const ofIdl = partial ? swapPartialFillOfIdl : swapOfIdl;
  const named: Record<string, Address> = {
    pool: made.pool,
    pool_authority: DLMM_SIDE.poolAuthority,
    tick_array_bitmap_extension: DLMM_PRO,
    reserve_x: made.reserveX ?? DLMM_SIDE.reserveX,
    reserve_y: DLMM_SIDE.reserveY,
    user_token_in: buy ? TRADERS_SOL : made.account,
    user_token_out: buy ? made.account : TRADERS_SOL,
    referral: DLMM_PRO,
    token_x_mint: made.mint,
    token_y_mint: WSOL_MINT_ADDRESS,
    oracle: DLMM_SIDE.oracle,
    user: made.trader,
    token_x_program: TOKEN_PROGRAM_ADDRESS,
    token_y_program: TOKEN_PROGRAM_ADDRESS,
    memo_program: "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr" as Address,
    event_authority: DLMM_SIDE.eventAuthority,
    program: DLMM_PRO,
  };
  // swap_partial_fill's parameters go on after swap's two amounts: the tick
  // limit (an Option<i32>) and the three fee limits (Options, all None).
  const limit: number[] = [];
  if (partial) {
    if (made.tickIdLimit === null || made.tickIdLimit === undefined)
      limit.push(0);
    else {
      limit.push(1);
      borsh("i32", made.tickIdLimit, limit);
    }
    limit.push(0, 0, 0);
  }
  return {
    programAddress: DLMM_PRO,
    accounts: [
      ...ofIdl.accounts.map((account) => named[account.name]),
      DLMM_SIDE.tickArray,
    ],
    data: Uint8Array.from([
      ...ofIdl.discriminator,
      ...u64(made.amountIn),
      ...u64(0n),
      ...limit,
      // No remaining accounts' slices.
      0,
      0,
      0,
      0,
    ]),
  };
}

/** TransferChecked: source, mint, destination, authority, with the decimals after the amount. */
const transferCheckedRan = (
  from: Address,
  to: Address,
  amount: bigint,
  authority: Address,
  mint: Address
): WatchInstruction => ({
  programAddress: TOKEN_PROGRAM_ADDRESS,
  accounts: [from, mint, to, authority],
  data: Uint8Array.from([TRANSFER_CHECKED_DISCRIMINATOR, ...u64(amount), 6]),
});

/**
 * A swap as DLMM Pro runs it and the node lists it: the instruction, its
 * two transfers, and the event it sends itself. A partial fill's transfers
 * and event are of what it took; its event names the rest `amountLeft`
 * (LiteSVM against DLMM Pro 0.2.0, 2026-12-11).
 */
export function dlmmSwapRan(made: MadeDlmmSwap): WatchInstruction[] {
  const buy = made.side === "buy";
  const [paid, got] = buy
    ? [made.lamports, made.tokens]
    : [made.tokens, made.lamports];
  const reserveX = made.reserveX ?? DLMM_SIDE.reserveX;
  const partial = made.partialFill;
  if (partial && partial.offered < paid)
    throw new Error("a partial fill takes no more than it was offered");
  return [
    dlmmSwapInstruction({
      ...made,
      amountIn: partial ? partial.offered : paid,
      ...(partial ? { tickIdLimit: partial.tickIdLimit } : {}),
    }),
    transferCheckedRan(
      buy ? TRADERS_SOL : made.account,
      buy ? DLMM_SIDE.reserveY : reserveX,
      paid,
      made.trader,
      buy ? WSOL_MINT_ADDRESS : made.mint
    ),
    transferCheckedRan(
      buy ? reserveX : DLMM_SIDE.reserveY,
      buy ? made.account : TRADERS_SOL,
      got,
      DLMM_SIDE.poolAuthority,
      buy ? made.mint : WSOL_MINT_ADDRESS
    ),
    dlmmEventRan(
      dlmmSwapEventData({
        pool: made.pool,
        swapForY: !buy,
        amountIn: paid,
        amountOut: got,
        postSqrtPrice: made.postSqrtPrice,
        ...(partial ? { fields: { amount_left: partial.offered - paid } } : {}),
      })
    ),
  ];
}

/**
 * A free move as DLMM Pro 0.2.0 runs it: a `swap_partial_fill` of one base
 * unit through a stretch without liquidity, to `tickIdLimit`. It takes and
 * pays nothing, so the node lists no transfer, and its only event is
 * `EvtPoolUpdate` (LiteSVM, 2026-12-11). A move down ends in the tick below
 * the limit, a move up in the limit's.
 */
export function dlmmFreeMoveRan(
  made: Pick<MadeDlmmSwap, "side" | "trader" | "account" | "pool" | "mint"> & {
    fromTickId: number;
    tickIdLimit: number;
  }
): WatchInstruction[] {
  return [
    dlmmSwapInstruction({ ...made, amountIn: 1n }),
    dlmmEventRan(
      dlmmPoolUpdateEventData({
        pool: made.pool,
        preTickId: made.fromTickId,
        postTickId:
          made.side === "sell" ? made.tickIdLimit - 1 : made.tickIdLimit,
      })
    ),
  ];
}

/**
 * Bench's instructions on DLMM Pro, with the number of accounts each takes
 * and, for the two that swap, the place of the account each signs its swap
 * with (the generated client's order: dlmm-swaps.test.ts holds the two
 * together).
 */
export const BENCH_DLMM_INSTRUCTIONS = {
  dlmm_create_pool: {
    discriminator: DLMM_CREATE_POOL_DISCRIMINATOR,
    size: 28,
    signerAt: null,
  },
  dlmm_launch: {
    discriminator: DLMM_LAUNCH_DISCRIMINATOR,
    // The close's fill book at 26 since step 15 (app/lib/dlmm/launch-steps.ts).
    size: 29,
    signerAt: 9,
  },
  dlmm_withdraw_all: {
    discriminator: DLMM_WITHDRAW_ALL_DISCRIMINATOR,
    size: 36,
    signerAt: 4,
  },
  dlmm_claim_fees: {
    discriminator: DLMM_CLAIM_FEES_DISCRIMINATOR,
    size: 26,
    signerAt: null,
  },
  dlmm_collect_fees: {
    discriminator: DLMM_COLLECT_FEES_DISCRIMINATOR,
    size: 25,
    signerAt: null,
  },
} as const;

/**
 * An instruction of Bench's on DLMM Pro: its discriminator and made-up
 * accounts, with `signer` in the place of the account it signs its swap
 * with where it swaps.
 */
export function benchDlmmRan(
  kind: keyof typeof BENCH_DLMM_INSTRUCTIONS,
  signer: Address | null = null,
  programId: Address = BENCH_PROGRAM_ADDRESS
): WatchInstruction {
  const { discriminator, size, signerAt } = BENCH_DLMM_INSTRUCTIONS[kind];
  const accounts = Array.from({ length: size }, (_, at) =>
    dlmmAddressOf(24, at)
  );
  if (signer && signerAt !== null) accounts[signerAt] = signer;
  return {
    programAddress: programId,
    accounts,
    data: Uint8Array.from(discriminator),
  };
}

/**
 * `dlmm_launch` as the last build sent it, before the fill: today's
 * without the fill book at 26 (app/lib/dlmm/launch-steps.ts).
 */
export function lastBenchLaunchRan(
  signer: Address,
  programId: Address = BENCH_PROGRAM_ADDRESS
): WatchInstruction {
  const today = benchDlmmRan("dlmm_launch", signer, programId);
  return {
    ...today,
    accounts: [...today.accounts.slice(0, 26), ...today.accounts.slice(27)],
  };
}

/**
 * `dlmm_launch` as the oldest build sent it: the last build's with the
 * global settings at 1, so `signer` is one place further, and the System
 * Program at 26 (app/lib/dlmm/launch-steps.ts).
 */
export function previousBenchLaunchRan(
  signer: Address,
  programId: Address = BENCH_PROGRAM_ADDRESS
): WatchInstruction {
  const last = lastBenchLaunchRan(signer, programId);
  const accounts = [
    last.accounts[0],
    dlmmAddressOf(24, 99),
    ...last.accounts.slice(1),
  ];
  accounts[26] = SYSTEM_PROGRAM_ADDRESS;
  return { ...last, accounts };
}

/** An event Bench's program writes by calling itself: Anchor's tag, then whatever the event is. */
export const benchEventRan = (
  programId: Address = BENCH_PROGRAM_ADDRESS
): WatchInstruction => ({
  programAddress: programId,
  accounts: [BENCH_EVENT_AUTHORITY],
  data: Uint8Array.from([...EVENT_TAG, 1, 2, 3, 4, 5, 6, 7, 8, 9, 9, 9]),
});
