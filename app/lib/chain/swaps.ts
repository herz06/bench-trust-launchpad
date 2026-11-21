import {
  getAddressEncoder,
  type Address,
  type ReadonlyUint8Array,
  type Signature,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  LAUNCH_DISCRIMINATOR,
  RESEED_DISCRIMINATOR,
  WITHDRAW_ALL_DISCRIMINATOR,
} from "../../generated/bench";
import { DAMM_V2_PROGRAM_ADDRESS } from "../launch-addresses";
import type { WatchInstruction, WatchTransaction } from "./transactions";

/**
 * The trades in one landed transaction of a token's pool: for the server's
 * list of a token's trades (app/lib/server/pool-trades.ts) and for a
 * member's own browser, which works out what their tokens cost from their
 * own trades (app/lib/portfolio/cost.ts). Pure, and no server-only code.
 *
 * **What a trade is.** Every `EvtSwap2` that DAMM v2 emitted for the token's
 * pool in a transaction that landed, except Bench's own swaps.
 * - DAMM v2 emits its events by calling itself (`emit_cpi!`): an instruction
 *   to DAMM v2 whose data is Anchor's tag for such a call, the event's
 *   discriminator and the event. The node keeps every instruction that ran,
 *   whole, and DAMM v2 takes such a call from nobody but itself (its event
 *   authority has to sign, and only DAMM v2 can sign for it). So an event
 *   read from there is one DAMM v2 emitted. Nothing is read from the logs:
 *   they are cut off after 10,000 bytes, and anyone can write lines into
 *   them.
 * - The swap an event belongs to is the instruction of DAMM v2's that ran
 *   last before it: DAMM v2 calls only itself and the token programs while
 *   it swaps, and no program can be called again by one it called. It is a
 *   `swap` or a `swap2` of the same pool, and the account that signed as its
 *   `payer` is the trader. An `EvtSwap2` from any other instruction has no
 *   trader that could be told, and is not listed: DAMM v2 0.2.5 has none.
 * - The pool's token A is the Bench token and token B is wrapped SOL
 *   (docs/token-order-requirement.md). The event's `trade_direction` is 1
 *   for SOL in (a buy) and 0 for tokens in (a sale).
 * - The amounts are the event's `swap_result.included_fee_input_amount`,
 *   what left the trader's account, and `swap_result.output_amount`, what
 *   arrived in it. Bench's pools take their fee in SOL: a buy's lamports are
 *   what the trader paid, the fee included, and a sale's lamports are what
 *   the trader received, the fee already taken. The token amounts carry no
 *   fee. A swap that was filled in part shows what was filled.
 * - One transaction can hold several swaps of the pool: each is a trade,
 *   numbered in the order they ran.
 *
 * **Bench's own swaps are no trades:** the launch's buy with the trusted
 * sale's SOL, a pull's price drop, and a restart's finishing sale. DAMM v2
 * made them while Bench's program called it. The node lists what an
 * instruction called right after it, and the conversion
 * (transactions.ts) keeps no depth, so "called by Bench's program" is told
 * in two steps:
 * - the swap comes after a `launch`, a `withdraw_all` or a `reseed` of
 *   Bench's program with no other instruction of Bench's in between (the
 *   program calls itself only for a DLMM Pro instruction's event, never
 *   inside these three, so what one of them called lies before its next
 *   instruction);
 * - and the swap's payer is the account that instruction signs its swap
 *   with: its `launch_payer` for a launch, its token state for a pull and a
 *   restart. Bench's program has checked both by their seeds, and only it
 *   can sign for them.
 * So a swap that only follows an instruction of Bench's is a trade: nobody
 * hides one by putting a `collect_fees` or a `reseed` in front of it. And a
 * swap made through any other program is a trade like any other, with
 * whoever signed as its payer as the trader.
 */

export type PoolTrade = {
  signature: Signature;
  /** Its place among the pool's trades of its transaction, from 0. */
  ordinal: number;
  slot: bigint;
  /** Unix time, in seconds, of its block; null if the node didn't say. */
  blockTime: number | null;
  side: "buy" | "sell";
  /** What the trader paid (a buy) or received (a sale), in lamports. */
  lamports: bigint;
  /** What the trader received (a buy) or sold (a sale), in the token's base units. */
  tokens: bigint;
  /** The pool's price after the trade: sqrt(lamports per base unit) in Q64.64. */
  sqrtPriceAfter: bigint;
  /** The wallet that traded. */
  trader: Address;
};

/** A trade, with the place among the transaction's instructions of the event that told it. */
export type PlacedTrade = { trade: PoolTrade; at: number };

/**
 * Anchor's tag for an event sent as an instruction, and DAMM v2's
 * discriminators: of the event `EvtSwap2`, and of its two instructions that
 * swap (anchor/idls/cp_amm.json, cp_amm 0.2.5).
 */
const EVENT_TAG = [228, 69, 165, 46, 81, 203, 154, 29];
const SWAP_EVENT = [...EVENT_TAG, 189, 66, 51, 168, 38, 80, 117, 153];
const SWAPS = [
  // swap
  [248, 198, 158, 145, 225, 117, 135, 200],
  // swap2
  [65, 75, 63, 76, 235, 91, 91, 136],
];
/** The places of the pool and of the payer among the accounts of both. */
const SWAP_POOL_AT = 1;
const SWAP_PAYER_AT = 8;

/**
 * `EvtSwap2` as it is sent: the tag and the discriminator (16 bytes), then
 * the pool (32), `trade_direction`, `collect_fee_mode` and `has_referral`
 * (1 each), the swap's parameters (17), its result (80: four amounts, the
 * next sqrt price as a u128, four fees), three amounts with and without
 * transfer fees, the time and the pool's two reserves (8 each). An event of
 * another length is another event than this module knows: nothing of it is
 * read.
 */
const SWAP_EVENT_SIZE = 196;
const EVENT_POOL_AT = 16;
const EVENT_DIRECTION_AT = 48;
const EVENT_INPUT_AT = 68;
const EVENT_OUTPUT_AT = 92;
const EVENT_NEXT_SQRT_PRICE_AT = 100;
/** `trade_direction`: token A to token B, and token B to token A. */
const A_TO_B = 0;
const B_TO_A = 1;

/**
 * Bench's instructions that swap, with the place of the account each signs
 * its swap with (the generated client has the same order; the tests hold
 * the two together): `launch`'s `launch_payer`, and the token state of
 * `withdraw_all` and `reseed`.
 */
const BENCH_SWAPS: readonly {
  discriminator: ReadonlyUint8Array;
  payerAt: number;
}[] = [
  { discriminator: LAUNCH_DISCRIMINATOR, payerAt: 9 },
  { discriminator: WITHDRAW_ALL_DISCRIMINATOR, payerAt: 4 },
  { discriminator: RESEED_DISCRIMINATOR, payerAt: 1 },
];

const startsWith = (data: Uint8Array, bytes: ArrayLike<number>) => {
  for (let at = 0; at < bytes.length; at++)
    if (data[at] !== bytes[at]) return false;
  return true;
};

/** Whether `payer` is the account that the instruction of Bench's signs its swap with. */
function signsItsSwapWith(bench: WatchInstruction, payer: Address): boolean {
  const kind = BENCH_SWAPS.find(({ discriminator }) =>
    startsWith(bench.data, discriminator)
  );
  return kind !== undefined && bench.accounts[kind.payerAt] === payer;
}

/**
 * The trades in one transaction of `pool`, in the order they ran (see
 * above), each with the place of its event among the transaction's
 * instructions: pure. None for a transaction that failed. null where the
 * node gave no instructions: then it can't be told.
 */
export function placedTradesOf(
  transaction: Pick<
    WatchTransaction,
    "signature" | "slot" | "blockTime" | "failed" | "instructions"
  >,
  pool: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PlacedTrade[] | null {
  if (transaction.failed) return [];
  if (!transaction.instructions) return null;
  /** The pool as an event names it: worked out for the first event that is held against it. */
  let poolBytes: ReadonlyUint8Array | undefined;
  const blockTime =
    transaction.blockTime === null ? null : Number(transaction.blockTime);
  const trades: PlacedTrade[] = [];
  /** The instruction of DAMM v2's that ran last and is no event, and the one of Bench's that ran last. */
  let dammRan: WatchInstruction | null = null;
  let benchRan: WatchInstruction | null = null;
  for (const [place, instruction] of transaction.instructions.entries()) {
    if (instruction.programAddress === programAddress) {
      benchRan = instruction;
      continue;
    }
    if (instruction.programAddress !== DAMM_V2_PROGRAM_ADDRESS) continue;
    const { data } = instruction;
    if (!startsWith(data, EVENT_TAG)) {
      dammRan = instruction;
      continue;
    }
    if (data.length !== SWAP_EVENT_SIZE || !startsWith(data, SWAP_EVENT))
      continue;
    // The swap that emitted it: of this pool, as the event is.
    const swap = dammRan;
    if (
      !swap ||
      !SWAPS.some((discriminator) => startsWith(swap.data, discriminator)) ||
      swap.accounts[SWAP_POOL_AT] !== pool
    )
      continue;
    poolBytes ??= getAddressEncoder().encode(pool);
    if (!poolBytes.every((byte, at) => data[EVENT_POOL_AT + at] === byte))
      continue;
    // Who signed as its payer.
    const trader = swap.accounts[SWAP_PAYER_AT];
    if (!trader) continue;
    // Bench's own: it signed for the payer.
    if (benchRan && signsItsSwapWith(benchRan, trader)) continue;
    const direction = data[EVENT_DIRECTION_AT];
    if (direction !== A_TO_B && direction !== B_TO_A) continue;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const input = view.getBigUint64(EVENT_INPUT_AT, true);
    const output = view.getBigUint64(EVENT_OUTPUT_AT, true);
    const buy = direction === B_TO_A;
    trades.push({
      trade: Object.freeze({
        signature: transaction.signature,
        ordinal: trades.length,
        slot: transaction.slot,
        blockTime,
        side: buy ? "buy" : "sell",
        lamports: buy ? input : output,
        tokens: buy ? output : input,
        sqrtPriceAfter:
          view.getBigUint64(EVENT_NEXT_SQRT_PRICE_AT, true) |
          (view.getBigUint64(EVENT_NEXT_SQRT_PRICE_AT + 8, true) << 64n),
        trader,
      }),
      at: place,
    });
  }
  return trades;
}

/**
 * The trades in one transaction of `pool`, in the order they ran (see
 * above): pure, for tests and for anyone who has the transaction as
 * transactions.ts gives it. None for a transaction that failed. null where
 * the node gave no instructions: then it can't be told.
 */
export function tradesOf(
  transaction: Pick<
    WatchTransaction,
    "signature" | "slot" | "blockTime" | "failed" | "instructions"
  >,
  pool: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): PoolTrade[] | null {
  const placed = placedTradesOf(transaction, pool, programAddress);
  return placed && placed.map(({ trade }) => trade);
}
