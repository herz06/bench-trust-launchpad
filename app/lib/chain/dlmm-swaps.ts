import type { Address, ReadonlyUint8Array } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_LAUNCH_DISCRIMINATOR,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
} from "../../generated/bench";
import { decodeDlmmSwapEvent } from "../dlmm/accounts";
import { launchStepAccount } from "../dlmm/launch-steps";
import {
  DLMM_PRO_PROGRAM_ADDRESS,
  EVENT_TAG,
  hasDiscriminator,
  SWAP_DISCRIMINATOR,
  SWAP_PARTIAL_FILL_DISCRIMINATOR,
} from "../dlmm/program";
import type { PlacedTrade } from "./swaps";
import type { WatchInstruction, WatchTransaction } from "./transactions";

/**
 * The trades in one landed transaction of a token's pool on Meteora DLMM
 * Pro: for the server's list of a token's trades and for a member's own
 * browser, which works out what their tokens cost. pool-swaps.ts hands a
 * pool to this reader (./swaps.ts has the shape of a trade). Pure, and no
 * server-only code.
 *
 * **What a trade is.** Every swap event (`EvtSwap`) DLMM Pro emitted for
 * the token's pool in a transaction that landed, except Bench's own swaps.
 * - DLMM Pro emits its events by calling itself: an
 *   instruction to DLMM Pro whose data is Anchor's tag for such a call, the
 *   event's discriminator and the event (app/lib/dlmm/accounts.ts:
 *   decodeDlmmSwapEvent, which reads exactly that and nothing else). The
 *   node keeps every instruction that ran, whole, and DLMM Pro takes such
 *   a call from nobody but itself. Nothing is read from the logs.
 * - The swap an event belongs to is DLMM Pro's instruction that ran last
 *   before it and is no event: DLMM Pro calls only itself and the token
 *   programs while it swaps. It is a `swap` or, since DLMM Pro 0.2.0, a
 *   `swap_partial_fill` (the same accounts in the same places), whose first
 *   account is the pool, and the event names the same pool. The account
 *   that signed as its `user` (its twelfth) is the trader.
 * - The pool's token X is the Bench token and token Y wrapped SOL
 *   (app/lib/dlmm/pool.ts). An event with `swapForY` is a sale (tokens in),
 *   one without it a buy (SOL in).
 * - The amounts are the event's `amountIn`, what left the trader's account,
 *   and `amountOut`, what arrived in it. Bench's pools take their fee in
 *   SOL: a buy's lamports are what the trader paid, the fee included, and
 *   a sale's lamports what the trader received, the fee already taken.
 *   A `swap` takes the whole amount it is given or is refused. A
 *   `swap_partial_fill` takes what it can fill before its price limit and
 *   leaves the rest with the trader: its event's `amountIn` is what it
 *   took, and `amountLeft` the rest, which never left the trader's account
 *   (LiteSVM against 0.2.0, 2026-12-11: a buy offered 50 SOL took
 *   343,304,158 lamports, and the event's `amountIn` said exactly that).
 *   So a trade's amounts are what moved, whichever swap it was.
 * - A `swap_partial_fill` that only moves the price, through a stretch
 *   without liquidity, takes and pays nothing and sends no swap event (only
 *   `EvtPoolUpdate`, which this reader doesn't read): it is no trade.
 * - One transaction can hold several swaps of the pool: each is a trade,
 *   numbered in the order they ran.
 *
 * **Bench's own swaps are no trades:** the launch's buy with the trusted
 * sale's SOL (`dlmm_launch`) and a pull's sale into its own order
 * (`dlmm_withdraw_all`). DLMM Pro made them while Bench's program called
 * it, and that is how they are told apart: the swap comes after such an
 * instruction of Bench's with no other of Bench's in between, and its
 * `user` is the account that instruction signs its swap with (the launch's
 * `launch_payer`, the pull's token state; Bench's program checks both by
 * their seeds, and only it can sign for them).
 * - Bench's program calls itself too, where it runs on DLMM Pro: it
 *   writes its events that way (`Launched`, `Pulled`, ...), as a
 *   pull's log would be cut off. Such a call is no instruction of Bench's
 *   that could swap, so it doesn't count as the last one: an instruction
 *   of Bench's whose data begins with Anchor's event tag is passed over.
 *   Each emits at the end of its instruction, after the swap, so this only
 *   keeps the reader right should one ever emit earlier. It hides no
 *   member's trade: the trader would have to be Bench's program address.
 * - The launch's first step (`dlmm_create_pool`) swaps nothing. Where it
 *   runs in the same transaction as the second, the node lists the second,
 *   with everything it called, after all of the first's.
 * - Since the launch's guard the second step also moves the price back to
 *   the floor for free (`swap_partial_fill`, signed by the token state or
 *   the launch payer). Such a move sends no swap event, and one that found
 *   something to trade against would refuse the whole launch: so none of
 *   them is ever read as a trade.
 */

/**
 * Bench's instructions on DLMM Pro that swap, with the account each signs
 * its swap with (the generated client's order; dlmm-swaps.test.ts holds the
 * two together): `dlmm_launch`'s `launch_payer`, at 9 today and one place
 * further in a launch of the oldest build's (app/lib/dlmm/
 * launch-steps.ts), and `dlmm_withdraw_all`'s token state.
 */
const BENCH_SWAPS: readonly {
  discriminator: ReadonlyUint8Array;
  payerOf: (accounts: readonly Address[]) => Address | null;
}[] = [
  {
    discriminator: DLMM_LAUNCH_DISCRIMINATOR,
    payerOf: (accounts) => launchStepAccount(accounts, 9, "launch"),
  },
  {
    discriminator: DLMM_WITHDRAW_ALL_DISCRIMINATOR,
    payerOf: (accounts) => accounts[4] ?? null,
  },
];

/**
 * DLMM Pro's two swaps, and the place of the pool and of the trader among
 * their accounts, which are the same in both (anchor/idls/dlmm_pro.json).
 */
const DLMM_SWAPS: readonly ReadonlyUint8Array[] = [
  SWAP_DISCRIMINATOR,
  SWAP_PARTIAL_FILL_DISCRIMINATOR,
];
const SWAP_POOL_AT = 0;
const SWAP_USER_AT = 11;

/** Whether `user` is the account the instruction of Bench's signs its swap with. */
function signsItsSwapWith(bench: WatchInstruction, user: Address): boolean {
  const kind = BENCH_SWAPS.find(({ discriminator }) =>
    hasDiscriminator(bench.data, discriminator)
  );
  return kind !== undefined && kind.payerOf(bench.accounts) === user;
}

/**
 * The trades in one transaction of `pool` on DLMM Pro, in the order they
 * ran (see above), each with the place of its event among the
 * transaction's instructions: pure. None for a transaction that failed.
 * null where the node gave no instructions: then it can't be told.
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
  const blockTime =
    transaction.blockTime === null ? null : Number(transaction.blockTime);
  const trades: PlacedTrade[] = [];
  /** DLMM Pro's instruction that ran last and is no event, and Bench's that ran last and is none either. */
  let dlmmRan: WatchInstruction | null = null;
  let benchRan: WatchInstruction | null = null;
  for (const [place, instruction] of transaction.instructions.entries()) {
    const { data } = instruction;
    const event = hasDiscriminator(data, EVENT_TAG);
    if (instruction.programAddress === programAddress) {
      if (!event) benchRan = instruction;
      continue;
    }
    if (instruction.programAddress !== DLMM_PRO_PROGRAM_ADDRESS) continue;
    if (!event) {
      dlmmRan = instruction;
      continue;
    }
    const swapped = decodeDlmmSwapEvent(data);
    if (!swapped || swapped.pool !== pool) continue;
    // The swap that emitted it: of this pool, as the event is.
    const swap = dlmmRan;
    if (
      !swap ||
      !DLMM_SWAPS.some((discriminator) =>
        hasDiscriminator(swap.data, discriminator)
      ) ||
      swap.accounts[SWAP_POOL_AT] !== pool
    )
      continue;
    // Who signed as its user.
    const trader = swap.accounts[SWAP_USER_AT];
    if (!trader) continue;
    // Bench's own: it signed for the user.
    if (benchRan && signsItsSwapWith(benchRan, trader)) continue;
    const sale = swapped.swapForY;
    trades.push({
      trade: Object.freeze({
        signature: transaction.signature,
        ordinal: trades.length,
        slot: transaction.slot,
        blockTime,
        side: sale ? "sell" : "buy",
        lamports: sale ? swapped.amountOut : swapped.amountIn,
        tokens: sale ? swapped.amountIn : swapped.amountOut,
        sqrtPriceAfter: swapped.postSqrtPrice,
        trader,
      }),
      at: place,
    });
  }
  return trades;
}
