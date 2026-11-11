import "server-only";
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
import type { ChainHistory } from "./chain-history";
import type {
  WatchInstruction,
  WatchSignature,
  WatchTransaction,
} from "./token-events-types";
import { within } from "./within";

/**
 * A live token's trades, newest first, read from the chain when a page asks
 * and kept for everyone who asks (docs/docs-index.md, steps 8 and 9). Bench
 * follows no swaps and stores no trades: this is all there is. In memory, so
 * per server instance, like the market's snapshot.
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
 * instruction called right after it, and chain-history.ts keeps no depth, so
 * "called by Bench's program" is told in two steps:
 * - the swap comes after a `launch`, a `withdraw_all` or a `reseed` of
 *   Bench's program with no other instruction of Bench's in between (Bench's
 *   program never calls itself, so what it called lies before its next
 *   instruction);
 * - and the swap's payer is the account that instruction signs its swap
 *   with: its `launch_payer` for a launch, its token state for a pull and a
 *   restart. Bench's program has checked both by their seeds, and only it
 *   can sign for them.
 * So a swap that only follows an instruction of Bench's is a trade: nobody
 * hides one by putting a `collect_fees` or a `reseed` in front of it. And a
 * swap made through any other program is a trade like any other, with
 * whoever signed as its payer as the trader.
 *
 * **How it is read.** A pool's trades are found in the list of transactions
 * that name the pool (`getSignaturesForAddress`), each fetched once.
 * - **Finalized history only:** chain-history.ts reads nothing else, so a
 *   trade shows about 13 seconds after it landed. Every request goes out
 *   through the one line this server has for its RPC, so readings of many
 *   tokens send no faster than one.
 * - **A token's list is kept from its newest entry downwards, without a
 *   gap.** A read of the newest asks for the list's newest 100 entries and
 *   fetches the transactions it hasn't decoded: what a transaction held
 *   never changes, and is kept by signature. Where the entries asked for
 *   reach what was kept, the rest stays as it was; where they don't (more
 *   new transactions than one read fetches), the list starts again from its
 *   newest entry, and what was decoded is still not fetched again.
 * - **The newest page is read again when the caller's mark has changed,**
 *   and at most every 5 seconds per token. The mark is taken at "confirmed"
 *   and runs ahead of finalized history, so one read wouldn't find the trade
 *   that moved it. A token whose mark has changed is read again every 5
 *   seconds, while somebody asks, until 30 seconds after the change and
 *   until a read has shown a transaction it hadn't seen (a change that
 *   never shows is given up after 2 minutes). A token nobody has asked for
 *   yet counts as changed. After that nothing is read until the mark
 *   changes again.
 * - **One read per token at a time.** Whoever asks for the newest meanwhile
 *   waits for it.
 * - **Older pages** are cut from the same list, behind a cursor. A cursor
 *   names a trade (its transaction and its place in it), or a transaction
 *   without any where a page ended on one. What lies behind it never
 *   changes: new trades come in above. Where the list doesn't reach far
 *   enough yet, it is read on downwards, and what was read is kept. A page
 *   may come short, or empty, where a read found fewer trades than a page
 *   holds: its cursor leads on from where that read ended.
 * - **A cursor is checked against what is kept.** One that isn't a
 *   signature and a small number, or names nothing in this token's list on
 *   this server, is no cursor: nothing is asked of the node for it. A page
 *   whose cursor was lost (the server started again, the token went
 *   unasked, the list started again) is asked for from the newest again.
 *
 * **What a read may cost,** since the route is public and anyone can send
 * transactions that name a pool, for 5,000 lamports each. Every one that
 * landed costs a fetch, whatever it holds; a failed one costs nothing, the
 * list says that it failed.
 * - One read asks for at most 200 signatures, 100 at a time, and fetches at
 *   most 40 transactions. It stops fetching once its page is full.
 * - A token's list goes back at most 1,000 entries and holds at most 1,000
 *   trades: "Load more" ends there. Transactions decoded outside the list
 *   are kept up to the same numbers.
 * - At most 200 tokens are kept; the one asked for longest ago goes first.
 * So a visitor's request sets off one read at most, and what anyone can
 * make this server fetch is what they put on a pool's list themselves, 40
 * transactions per 5 seconds and token, and a list's 1,000 entries once.
 *
 * **What can go wrong.**
 * - A read that fails, or takes longer than 10 seconds, has failed: what is
 *   in hand is served, marked stale, and the next read is 5 seconds later
 *   at the earliest. It is logged as one fixed line, never with the error's
 *   text: the RPC URL may carry an API key. What it had decoded is kept. A
 *   read whose time is up asks for nothing more, and no other read of the
 *   token starts before its last request has ended.
 * - Before a token's first read has worked there is nothing to serve. A
 *   token without a trade is served as an empty page. An older page whose
 *   read failed is served as what is kept behind its cursor, stale, with
 *   the same cursor to ask again.
 * - A transaction the node lists and doesn't serve, or serves without its
 *   instructions, can't be passed: whether it holds a trade isn't known.
 *   What lies above it is served; a read of the newest whose newest
 *   transaction is such a one has failed.
 * - A list that doesn't show the newest entry already read comes from a
 *   node that lags: nothing is taken from it, and nothing taken back. A
 *   node can lag by more than a list holds: then its newest entry is told
 *   by its slot, which is older than the newest kept.
 * - A first page that is short while more of the list lies below it is
 *   read on with every read, 40 transactions further each time, until it
 *   is full or the list ends: transactions that name the pool and trade
 *   nothing can't leave a token's first page empty.
 * - Nothing here rejects.
 */

// ---------------------------------------------------------------- what is served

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

export type TradesPage = {
  /** The newest first. */
  trades: PoolTrade[];
  /** Give this back to get the trades before these; null if there are none, or none within reach. */
  older: string | null;
  /** Unix time, in seconds, when the newest of this was read. */
  readAt: number;
  /** The read after that failed: these are the last trades that could be read. */
  stale: boolean;
};

export type PoolTrades = {
  /** The token's newest trades; null if there are none to serve. Never rejects. */
  newest(token: {
    mint: Address;
    pool: Address;
    moved: bigint;
  }): Promise<TradesPage | null>;
  /** The trades before `cursor` (a page's `older`); null if the cursor is none of this token's, or nothing can be served. Never rejects. */
  before(
    token: { mint: Address; pool: Address },
    cursor: string
  ): Promise<TradesPage | null>;
};

/** What the reader asks of the chain's history (chain-history.ts); tests pass a fake. */
export type PoolTradesHistory = Pick<
  ChainHistory,
  "signatures" | "transaction"
>;

// ---------------------------------------------------------------- the limits

/** Trades per page. */
export const TRADES_PAGE = 25;
/** The least time between two reads of one token's newest trades. */
export const TRADES_REFRESH_MS = 5_000;
/**
 * How long the chain gets for one read. Past this the read has failed, and
 * whoever waited for it is served what is in hand.
 */
export const TRADES_READ_TIMEOUT_MS = 10_000;
/**
 * How long after its mark changed a token is read again every 5 seconds.
 * The mark moves when a trade is confirmed; the list shows it once it is
 * final, about 13 seconds later. Twice that, and a read to spare.
 */
export const TRADES_SETTLE_MS = 30_000;
/**
 * How long a change that doesn't show in the list is waited for. A mark can
 * move without a transaction ever becoming final (two servers' snapshots, a
 * block that was dropped): such a token isn't read every 5 seconds for
 * good.
 */
export const TRADES_GIVE_UP_MS = 120_000;
/**
 * How many signatures one request asks for. The newest are asked for with
 * every read: enough to reach what was kept when 40 transactions and as
 * many failed ones came in since, and a tenth of what the node would give.
 */
export const TRADES_LIST_PAGE = 100;
/**
 * The most signatures one read asks for: two requests. The second finds a
 * short list's end, or the rest of a page where transactions without a
 * trade lie between.
 */
export const TRADES_MAX_LISTED = 200;
/**
 * The most transactions one read fetches: a page's 25 trades, and room for
 * the transactions between them that hold none. At the line's 8 requests a
 * second that takes 5 seconds, half of what a read gets.
 */
export const TRADES_MAX_FETCHED = 40;
/**
 * How far back a token's list is kept, in entries of the pool's list from
 * its newest: the ceiling of "Load more". Every entry that landed costs a
 * fetch, whether it holds a trade or not, so the ceiling counts entries.
 */
export const TRADES_MAX_BACK = 1_000;
/**
 * The most trades kept in a token's list: 40 pages. One transaction can
 * hold dozens of swaps, so 1,000 entries could hold far more.
 */
export const TRADES_MAX_KEPT = 1_000;
/** The most tokens kept: the one asked for longest ago goes first. */
export const TRADES_MAX_TOKENS = 200;

// ---------------------------------------------------------------- one transaction's trades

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

const NO_TRADES: readonly PoolTrade[] = Object.freeze([]);

/**
 * The trades in one transaction of `pool`, in the order they ran (see
 * above): pure, for tests and for anyone who has the transaction as
 * chain-history.ts gives it. None for a transaction that failed. null where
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
  if (transaction.failed) return [];
  if (!transaction.instructions) return null;
  /** The pool as an event names it: worked out for the first event that is held against it. */
  let poolBytes: ReadonlyUint8Array | undefined;
  const blockTime =
    transaction.blockTime === null ? null : Number(transaction.blockTime);
  const trades: PoolTrade[] = [];
  /** The instruction of DAMM v2's that ran last and is no event, and the one of Bench's that ran last. */
  let dammRan: WatchInstruction | null = null;
  let benchRan: WatchInstruction | null = null;
  for (const instruction of transaction.instructions) {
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
    trades.push(
      Object.freeze({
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
      })
    );
  }
  return trades;
}

// ---------------------------------------------------------------- a token's list

/** One entry of a pool's list, as it is kept. */
type Entry = {
  signature: Signature;
  /** The slot the list gives for it. */
  slot: bigint;
  /** Its trades in the order they ran: none for a transaction that failed or holds no trade. */
  trades: readonly PoolTrade[];
  /** Unix seconds: when the read that listed it last began. */
  listedAt: number;
};

/**
 * What lies below the entries kept: more of the list, as far as is known
 * ("open"), nothing ("end"), or more than is kept ("ceiling").
 */
type Bottom = "open" | "end" | "ceiling";

/** A pool's list from its newest entry downwards, without a gap. */
type List = { entries: Entry[]; bottom: Bottom };

/** A place in a list: the trades of `signature`'s transaction below `ordinal`, and everything older. */
type Position = { signature: Signature; ordinal: number };

/** A read that hasn't ended. */
type Flight = {
  /** Whether it reads the newest; otherwise it reads on downwards. */
  top: boolean;
  /**
   * Whether it read all it had to: known when it has ended or its time is
   * up, whichever comes first. Never rejects.
   */
  outcome: Promise<boolean>;
};

/** What one read has asked for so far, and whether its time is up. */
type Reading = {
  /** When it began, in milliseconds and as unix seconds. */
  startedAt: number;
  at: number;
  /** The signatures and the transactions asked for so far. */
  asked: number;
  fetched: number;
  /** False once a transaction the list named couldn't be read. */
  whole: boolean;
  /** Whether its time is up: it asks for nothing more. */
  late(): boolean;
};

/** A transaction that was fetched: its slot, and the trades it held. */
type Decoded = { slot: bigint; trades: readonly PoolTrade[] };

/** What is kept of one token. */
type Token = List & {
  pool: Address;
  /**
   * Every transaction decoded and still kept, by signature: the list's, and
   * others' that a list had before or that a read decoded before it failed.
   */
  decoded: Map<Signature, Decoded>;
  /** The caller's mark as it was last seen, and when it was first seen so. */
  mark: bigint;
  markAt: number;
  /** Whether a read begun since then has shown a landed transaction the list didn't have. */
  sawNew: boolean;
  /** Whether the list is read up to the mark, as far as can be told: nothing is read until it changes. */
  settled: boolean;
  /** When the last read of the newest began; undefined before the first. */
  attemptedAt: number | undefined;
  /** Unix seconds: when the last read of the newest that worked began; undefined before the first. */
  readAt: number | undefined;
  /** Whether the last read of the newest failed. */
  stale: boolean;
  /** When a read downwards last failed; undefined if none has. */
  failedBelowAt: number | undefined;
  flight: Flight | undefined;
};

const countTrades = (entries: readonly Entry[]) =>
  entries.reduce((sum, entry) => sum + entry.trades.length, 0);

/** Whether a list is as long as one is kept. */
const full = (entries: number, trades: number) =>
  entries >= TRADES_MAX_BACK || trades >= TRADES_MAX_KEPT;

/** How many trades lie behind a position in a list, counted up to a page. */
function tradesBehind(
  entries: readonly Entry[],
  at: number,
  ordinal: number
): number {
  let behind = Math.min(ordinal, entries[at].trades.length);
  for (let next = at + 1; next < entries.length && behind < TRADES_PAGE; next++)
    behind += entries[next].trades.length;
  return behind;
}

/**
 * A cursor: a transaction's signature in base58, a colon, and how many of
 * the transaction's trades lie behind the place it names, as a number
 * written the one way there is.
 */
const CURSOR = /^([1-9A-HJ-NP-Za-km-z]{64,88}):(0|[1-9][0-9]{0,2})$/;

const cursorOf = (position: Position) =>
  `${position.signature}:${position.ordinal}`;

/**
 * The place a cursor names; null if it isn't written as one. Whether it
 * names anything is for the token's list to say (`locate`).
 */
function positionOf(cursor: unknown): Position | null {
  // A browser's text, passed on by a route: it may be anything.
  if (typeof cursor !== "string") return null;
  const parts = CURSOR.exec(cursor);
  if (!parts) return null;
  return { signature: parts[1] as Signature, ordinal: Number(parts[2]) };
}

/**
 * Where in a list a position lies; null if it names nothing there. It names
 * a trade of a transaction in the list, or, for one without any, that
 * transaction.
 */
function locate(entries: readonly Entry[], position: Position): number | null {
  const at = entries.findIndex(
    (entry) => entry.signature === position.signature
  );
  if (at < 0) return null;
  return position.ordinal < Math.max(entries[at].trades.length, 1) ? at : null;
}

/**
 * A page cut from a list: from its newest entry, or from behind the
 * position at `from`. With the cursor that leads on, and when the entries
 * it looked at were listed last (0 if it looked at none: the cursor's own
 * transaction counts only where the page holds trades of it).
 */
function cut(
  list: List,
  from: { at: number; ordinal: number } | null
): { trades: PoolTrade[]; older: string | null; listedAt: number } {
  const trades: PoolTrade[] = [];
  let listedAt = 0;
  /** The oldest place served so far. */
  let last: Position | null = from && {
    signature: list.entries[from.at].signature,
    ordinal: from.ordinal,
  };
  for (let at = from ? from.at : 0; at < list.entries.length; at++) {
    const entry = list.entries[at];
    const first = from !== null && at === from.at;
    const below = first
      ? Math.min(from.ordinal, entry.trades.length)
      : entry.trades.length;
    if (!first || below > 0) listedAt = Math.max(listedAt, entry.listedAt);
    // The transaction's last trade is its newest.
    for (let ordinal = below - 1; ordinal >= 0; ordinal--) {
      // A full page, and another trade behind it.
      if (trades.length === TRADES_PAGE)
        return { trades, older: last && cursorOf(last), listedAt };
      trades.push(entry.trades[ordinal]);
      last = { signature: entry.signature, ordinal };
    }
    last = { signature: entry.signature, ordinal: 0 };
  }
  // The list is used up: more may lie below it.
  const older = list.bottom === "open" && last ? cursorOf(last) : null;
  return { trades, older, listedAt };
}

// ---------------------------------------------------------------- the reader

export function createPoolTrades(deps: {
  history: PoolTradesHistory;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: TRADES_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
  /** Default: Bench's program. */
  programAddress?: Address;
}): PoolTrades {
  const { history } = deps;
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? TRADES_READ_TIMEOUT_MS;
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  /** The tokens kept, the one asked for longest ago first. */
  const tokens = new Map<string, Token>();

  /**
   * What is kept of a token, which now is the one asked for last. A token
   * that isn't kept yet is kept from now on if `keep` says so, in place of
   * the one asked for longest ago; null otherwise, or if every token kept
   * is being read.
   */
  function tokenOf(
    asked: { mint: Address; pool: Address },
    keep: { moved: bigint } | null
  ): Token | null {
    const key = `${asked.mint}:${asked.pool}`;
    const kept = tokens.get(key);
    if (kept) {
      tokens.delete(key);
      tokens.set(key, kept);
      return kept;
    }
    if (!keep) return null;
    if (tokens.size >= TRADES_MAX_TOKENS) {
      // Not one that is being read: its read would go on beside the next.
      const idle = [...tokens].find(([, token]) => !token.flight);
      if (!idle) return null;
      tokens.delete(idle[0]);
    }
    const token: Token = {
      pool: asked.pool,
      entries: [],
      bottom: "open",
      decoded: new Map(),
      mark: keep.moved,
      markAt: now(),
      sawNew: false,
      settled: false,
      attemptedAt: undefined,
      readAt: undefined,
      stale: false,
      failedBelowAt: undefined,
      flight: undefined,
    };
    tokens.set(key, token);
    return token;
  }

  /**
   * Drops the transactions decoded outside the list beyond as many as a
   * list holds, the oldest going first: those lie furthest from what a page
   * can still ask for.
   */
  function tidy(token: Token) {
    const listed = new Set(token.entries.map((entry) => entry.signature));
    const spare = [...token.decoded].filter(
      ([signature]) => !listed.has(signature)
    );
    let count = spare.length;
    let trades = spare.reduce((sum, [, kept]) => sum + kept.trades.length, 0);
    if (count <= TRADES_MAX_BACK && trades <= TRADES_MAX_KEPT) return;
    spare.sort(([, a], [, b]) =>
      a.slot < b.slot ? -1 : a.slot > b.slot ? 1 : 0
    );
    for (const [signature, kept] of spare) {
      if (count <= TRADES_MAX_BACK && trades <= TRADES_MAX_KEPT) return;
      token.decoded.delete(signature);
      count -= 1;
      trades -= kept.trades.length;
    }
  }

  /**
   * The next entries of the pool's list: the newest, or the ones before
   * `before`. null if the read has asked for as many as one may.
   */
  async function listed(
    token: Token,
    before: Signature | null,
    reading: Reading
  ): Promise<readonly WatchSignature[] | null> {
    if (reading.asked + TRADES_LIST_PAGE > TRADES_MAX_LISTED) return null;
    if (reading.late()) throw new Error("late");
    reading.asked += TRADES_LIST_PAGE;
    const page = await history.signatures(token.pool, before, TRADES_LIST_PAGE);
    if (reading.late()) throw new Error("late");
    return page;
  }

  /**
   * The trades of a listed transaction: none for one that failed, the ones
   * kept for one that was decoded before, and otherwise the ones it is
   * fetched and decoded for now. "left" if it isn't fetched: the read has
   * no use for it (`wanted`), or has fetched as many as one may. null if
   * the node doesn't serve it, or not with its instructions.
   */
  async function tradesIn(
    token: Token,
    item: WatchSignature,
    reading: Reading,
    wanted: boolean
  ): Promise<readonly PoolTrade[] | "left" | null> {
    if (item.failed) return NO_TRADES;
    const kept = token.decoded.get(item.signature);
    if (kept) return kept.trades;
    if (!wanted || reading.fetched >= TRADES_MAX_FETCHED) return "left";
    if (reading.late()) throw new Error("late");
    reading.fetched += 1;
    const found = await history.transaction(item.signature);
    const read = found && tradesOf(found, token.pool, programAddress);
    if (!read) {
      reading.whole = false;
      return null;
    }
    // The list's time for it where the transaction came without one.
    const listTime = item.blockTime === null ? null : Number(item.blockTime);
    const trades = read.map((trade) =>
      trade.blockTime === null && listTime !== null
        ? Object.freeze({ ...trade, blockTime: listTime })
        : trade
    );
    // Kept before the clock is looked at: a read that ran out of time
    // leaves what it decoded to the next.
    token.decoded.set(item.signature, { slot: found.slot, trades });
    if (reading.late()) throw new Error("late");
    return trades;
  }

  /**
   * Reads a list on downwards until `wanted` more trades are found, the
   * list has ended, as much is kept as may be, or the read may ask for no
   * more. What it reads is added as it goes.
   */
  async function readOn(
    token: Token,
    list: List,
    reading: Reading,
    wanted: number
  ) {
    let trades = countTrades(list.entries);
    const have = new Set(list.entries.map((entry) => entry.signature));
    while (list.bottom === "open" && wanted > 0) {
      if (full(list.entries.length, trades)) {
        list.bottom = "ceiling";
        return;
      }
      const tail = list.entries[list.entries.length - 1];
      const page = await listed(token, tail.signature, reading);
      if (page === null) return;
      // Only an empty page is the list's end: a node may give fewer than asked for.
      if (page.length === 0) {
        list.bottom = "end";
        return;
      }
      for (const item of page) {
        // A list that comes back to where it was is no list.
        if (have.has(item.signature)) throw new Error("list repeats");
        have.add(item.signature);
        const found = await tradesIn(token, item, reading, wanted > 0);
        if (found === "left" || found === null) return;
        list.entries.push({
          signature: item.signature,
          slot: item.slot,
          trades: found,
          listedAt: reading.at,
        });
        trades += found.length;
        wanted -= found.length;
        if (full(list.entries.length, trades)) {
          list.bottom = "ceiling";
          return;
        }
      }
    }
  }

  /** Reads the newest of a token's list, and on downwards while the first page isn't full. */
  async function readNewest(token: Token, reading: Reading) {
    const page = await listed(token, null, reading);
    if (!page) throw new Error("unreadable");
    const before = new Map(
      token.entries.map((entry, at) => [entry.signature, at])
    );
    let list: List;
    let fresh = false;
    if (
      token.entries.length > 0 &&
      (page.length === 0 ||
        (before.get(page[0].signature) ?? 0) > 0 ||
        page[0].slot < token.entries[0].slot)
    ) {
      // A node that lags behind what was read: its newest entry is one
      // that is kept further down, or is older than the newest kept (it
      // lags by more than the list holds). Nothing is taken from it, and
      // nothing taken back.
      list = token;
    } else if (page.length === 0) {
      // Nothing names the pool yet.
      list = { entries: [], bottom: "end" };
    } else {
      // How far down the page the entries kept reach: a transaction above
      // that is fetched whatever it holds, so that the two join.
      let reach = -1;
      page.forEach((item, at) => {
        if (before.has(item.signature)) reach = at;
      });
      const entries: Entry[] = [];
      const seen = new Set<Signature>();
      let trades = 0;
      let stopped = false;
      for (let at = 0; at < page.length; at++) {
        const item = page[at];
        if (seen.has(item.signature)) throw new Error("list repeats");
        seen.add(item.signature);
        const wanted = at < reach || trades < TRADES_PAGE;
        const found = await tradesIn(token, item, reading, wanted);
        if (found === "left" || found === null) {
          stopped = true;
          break;
        }
        if (!item.failed && !before.has(item.signature)) fresh = true;
        entries.push({
          signature: item.signature,
          slot: item.slot,
          trades: found,
          listedAt: reading.at,
        });
        trades += found.length;
      }
      // The newest transaction couldn't be read: there is nothing to serve it with.
      if (entries.length === 0) throw new Error("unreadable");
      const joined = stopped
        ? undefined
        : before.get(page[page.length - 1].signature);
      list =
        joined === undefined
          ? { entries, bottom: "open" }
          : {
              // What was kept below the entries asked for stays as it was.
              entries: [
                ...entries,
                ...token.entries
                  .slice(joined + 1)
                  .filter((entry) => !seen.has(entry.signature)),
              ],
              bottom: token.bottom,
            };
      if (!stopped)
        await readOn(
          token,
          list,
          reading,
          TRADES_PAGE - countTrades(list.entries)
        );
    }

    // Everything was read in time: the list is this one from here on. No
    // more of it is kept than may be, the oldest going first.
    const entries = [...list.entries];
    let { bottom } = list;
    let trades = countTrades(entries);
    while (entries.length > TRADES_MAX_BACK || trades > TRADES_MAX_KEPT) {
      trades -= entries.pop()!.trades.length;
      bottom = "ceiling";
    }
    token.entries = entries;
    token.bottom = bottom;
    token.readAt = reading.at;
    token.stale = false;
    // Up to the mark, as far as can be told: the read began long enough
    // after the mark last changed, and one begun since has shown something
    // new (or that was waited for long enough).
    const waited = reading.startedAt - token.markAt;
    if (fresh && waited >= 0) token.sawNew = true;
    // A first page that isn't full while more of the list lies below it
    // isn't done: transactions without a trade lie between (anyone can put
    // them there), and each read gets 40 further down. The reads go on,
    // while somebody asks, until the page is full or the list ends.
    const short = bottom === "open" && trades < TRADES_PAGE;
    token.settled =
      !short &&
      ((token.sawNew && waited >= TRADES_SETTLE_MS) ||
        waited >= TRADES_GIVE_UP_MS);
  }

  /**
   * Starts a read of a token. It has failed if it throws, if its time runs
   * out, or if a transaction couldn't be read: that is logged, once, as a
   * fixed line.
   */
  function start(
    token: Token,
    top: boolean,
    read: (reading: Reading) => Promise<void>
  ): Flight {
    let late = false;
    const startedAt = now();
    const reading: Reading = {
      startedAt,
      at: Math.floor(startedAt / 1000),
      asked: 0,
      fetched: 0,
      whole: true,
      late: () => late,
    };
    if (top) token.attemptedAt = startedAt;
    const ended = (async () => {
      try {
        await read(reading);
        return reading.whole;
      } finally {
        // Only now may another read of the token begin.
        token.flight = undefined;
        tidy(token);
      }
    })();
    const outcome = within(ended, readTimeoutMs)
      .catch(() => {
        // It threw, or its time is up: it asks for nothing more, and
        // nothing it still brings is taken for the list.
        late = true;
        if (top) token.stale = true;
        return false;
      })
      .then((whole) => {
        if (!whole) {
          if (!top) token.failedBelowAt = now();
          // Never the error's text: it could name the RPC URL.
          console.error("[trades] unreadable");
        }
        return whole;
      });
    const flight = { top, outcome };
    token.flight = flight;
    return flight;
  }

  /** Whether a token's newest trades are to be read again now. */
  function due(token: Token): boolean {
    if (token.attemptedAt === undefined) return true;
    const since = now() - token.attemptedAt;
    // A clock that was set back mustn't stop the reads.
    if (since >= 0 && since < TRADES_REFRESH_MS) return false;
    return !token.settled;
  }

  /** Whether a read downwards failed so lately that the next has to wait. */
  function failedBelowLately(token: Token): boolean {
    if (token.failedBelowAt === undefined) return false;
    const since = now() - token.failedBelowAt;
    return since >= 0 && since < TRADES_REFRESH_MS;
  }

  return {
    async newest(asked) {
      const token = tokenOf(asked, asked);
      if (!token) return null;
      if (asked.moved !== token.mark) {
        // The mark moved: the list has to catch up from now on.
        token.mark = asked.moved;
        token.markAt = now();
        token.sawNew = false;
        token.settled = false;
      } else if (now() < token.markAt) {
        // A clock that was set back: the wait doesn't run from a time that
        // is yet to come.
        token.markAt = now();
      }
      if (token.flight) {
        // A read downwards brings nothing for this page, and no second
        // read begins beside it.
        if (token.flight.top) await token.flight.outcome;
      } else if (due(token)) {
        await start(token, true, (reading) => readNewest(token, reading))
          .outcome;
      }
      if (token.readAt === undefined) return null;
      const { trades, older } = cut(token, null);
      return { trades, older, readAt: token.readAt, stale: token.stale };
    },

    async before(asked, cursor) {
      const position = positionOf(cursor);
      const token = position && tokenOf(asked, null);
      if (!position || !token) return null;
      let at = locate(token.entries, position);
      if (at === null) return null;
      /** Whether fewer trades than a page are kept behind the cursor, and more may lie below. */
      const short = (from: number) =>
        token.bottom === "open" &&
        tradesBehind(token.entries, from, position.ordinal) < TRADES_PAGE;
      let failed = false;
      if (short(at)) {
        // A read that is in flight first: it may bring what is missing.
        if (token.flight) failed = !(await token.flight.outcome);
        at = locate(token.entries, position);
        if (at === null) return null;
        // Then one of its own, unless another has begun meanwhile, or one
        // has just failed: a node that is down isn't asked by every request.
        if (!failed && short(at) && !token.flight) {
          if (failedBelowLately(token)) failed = true;
          else {
            const wanted =
              TRADES_PAGE - tradesBehind(token.entries, at, position.ordinal);
            failed = !(await start(token, false, (reading) =>
              readOn(token, token, reading, wanted)
            ).outcome);
            at = locate(token.entries, position);
            if (at === null) return null;
          }
        }
      }
      const { trades, older, listedAt } = cut(token, {
        at,
        ordinal: position.ordinal,
      });
      return {
        trades,
        older,
        // Nothing behind the cursor is kept: when the cursor's own
        // transaction was listed last.
        readAt: listedAt || token.entries[at].listedAt,
        // What a failed read left out: a page that isn't full, with more behind it.
        stale: failed && trades.length < TRADES_PAGE && older !== null,
      };
    },
  };
}
