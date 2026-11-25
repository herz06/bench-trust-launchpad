import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  createNoopSigner,
  getAddressDecoder,
  getBase58Decoder,
  getProgramDerivedAddress,
  isSignature,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";

import dlmmIdl from "../../../anchor/idls/dlmm_pro.json";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_WITHDRAW_ALL_DISCRIMINATOR,
  parseDlmmWithdrawAllInstruction,
} from "../../generated/bench";
import {
  benchDlmmRan,
  benchEventRan,
  DLMM_PRO,
  dlmmEventRan,
  dlmmSwapEventData,
  dlmmSwapInstruction,
  dlmmSwapRan,
  type MadeDlmmSwap,
} from "../chain/test-dlmm-swaps";
import { DLMM_PRO_PROGRAM_ADDRESS } from "../dlmm/program";
import { getDlmmSwapInstruction } from "../dlmm/swap";
import { PULL_ACCOUNTS } from "../dlmm/test-instructions";
import {
  DLMM_RECORD,
  RECORDED_TRADES,
  recordedBenchPool,
  recordedToken,
  type RecordedTrade,
} from "../trade/test-dlmm-pools";
import { toWatchTransaction, type RpcTransaction } from "./chain-history";
import {
  createPoolTrades,
  TRADES_GIVE_UP_MS,
  TRADES_LIST_PAGE,
  TRADES_MAX_BACK,
  TRADES_MAX_FETCHED,
  TRADES_MAX_KEPT,
  TRADES_MAX_LISTED,
  TRADES_MAX_TOKENS,
  TRADES_PAGE,
  TRADES_READ_TIMEOUT_MS,
  TRADES_REFRESH_MS,
  TRADES_SETTLE_MS,
  tradesOf,
  type PoolTrade,
  type PoolTradesHistory,
  type TradesPage,
} from "./pool-trades";
import recordedRun from "./test-fixtures/program-actions/dlmm-e2e.json";
import type {
  WatchInstruction,
  WatchSignature,
  WatchTransaction,
} from "./token-events-types";

/**
 * pool-trades.ts: what a trade is on DLMM Pro, on the trades and pulls the
 * program's own test recorded against mainnet's DLMM Pro build
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json) and on
 * transactions laid out by DLMM Pro's interface file; and how a token's
 * trades are read and kept, over a fake of the chain's history and a clock
 * that only moves when a test moves it. No network, no database.
 */

/** What the reader wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The reader wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is the one fixed line.
  for (const line of errors) expect(line).toBe("[trades] unreadable");
});

// ---------------------------------------------------------------- a recorded transaction

/**
 * A whole transaction as the node gave it, its logs whole: the pull of the
 * end-to-end run's DLMM Pro token
 * (test-fixtures/program-actions/dlmm-e2e.json), as chain-history.ts
 * gives it.
 */
const RECORDED_PULL: WatchTransaction = (() => {
  const [signature, found] = Object.entries(recordedRun.transactions).find(
    ([signature]) => signature.startsWith("3hNYykqe")
  )!;
  return toWatchTransaction(signature as Signature, {
    slot: BigInt(found.slot),
    blockTime: found.blockTime === null ? null : BigInt(found.blockTime),
    meta: found.meta as unknown as RpcTransaction["meta"],
    transaction: found.transaction as unknown as RpcTransaction["transaction"],
  });
})();
/** The pool it pulled from, as its `dlmm_withdraw_all` names it (app/lib/dlmm/test-instructions.ts). */
const RECORDED_PULL_POOL = RECORDED_PULL.instructions!.find(
  (instruction) =>
    instruction.programAddress === BENCH_PROGRAM_ADDRESS &&
    DLMM_WITHDRAW_ALL_DISCRIMINATOR.every(
      (byte, at) => instruction.data[at] === byte
    )
)!.accounts[PULL_ACCOUNTS.findIndex(([name]) => name === "pool")];

// ---------------------------------------------------------------- made-up transactions

/** Anchor's tag for an event sent as an instruction (`EVENT_IX_TAG_LE`), which the IDL doesn't carry. */
const EVENT_TAG = [228, 69, 165, 46, 81, 203, 154, 29];

/** A distinct, valid address: the `index`th of its `kind` (any byte). */
function addressOf(kind: number, index: number): Address {
  const bytes = new Uint8Array(32).fill(kind);
  bytes[0] = index >> 8;
  bytes[1] = index & 0xff;
  return getAddressDecoder().decode(bytes);
}

const OTHER_PROGRAM = addressOf(5, 1);
const TRADER = addressOf(6, 1);
const SQRT_PRICE = 900_108_944_359_803_676n;
/** An instruction of some other program that names `accounts`. */
const otherRan = (...accounts: Address[]): WatchInstruction => ({
  programAddress: OTHER_PROGRAM,
  accounts,
  data: Uint8Array.from([1]),
});

/** A landed transaction that holds `instructions`. */
const landedWith = (
  instructions: readonly WatchInstruction[] | null,
  from: Partial<WatchTransaction> = {}
): WatchTransaction => ({
  signature: signatureOf(0),
  slot: 77n,
  blockTime: 1_794_400_000n,
  failed: false,
  accountKeys: [],
  preTokenBalances: [],
  postTokenBalances: [],
  logMessages: [],
  ...from,
  instructions,
});

const base58 = getBase58Decoder();
const signatures = new Map<number, Signature>();
/** A distinct, valid signature for each number. */
function signatureOf(n: number): Signature {
  let signature = signatures.get(n);
  if (!signature) {
    const bytes = new Uint8Array(64).fill(7);
    new DataView(bytes.buffer).setUint32(0, n + 1);
    signature = base58.decode(bytes) as Signature;
    signatures.set(n, signature);
  }
  return signature;
}

/** A trade as the tests tell them apart: its side and both amounts. */
const told = (trade: PoolTrade) =>
  `${trade.side} ${trade.lamports} lamports, ${trade.tokens} tokens`;
/** A transaction's trades of `pool`, each as `told`; "can't be told" where the reader says so. */
const tradesTold = (transaction: WatchTransaction, pool: Address) =>
  tradesOf(transaction, pool)?.map(told) ?? "can't be told";

describe("a trade, wherever it sits in a transaction", () => {
  const POOL = addressOf(8, 1);

  test("a transaction that failed holds none, whatever ran in it", () => {
    expect(
      tradesOf({ ...RECORDED_PULL, failed: true }, RECORDED_PULL_POOL)
    ).toEqual([]);
    expect(
      tradesOf(landedWith(dlmmBuy(5n), { failed: true }), DLMM_POOL)
    ).toEqual([]);
  });

  test("a transaction the node gave no instructions for can't be told", () => {
    expect(
      tradesOf({ ...RECORDED_PULL, instructions: null }, RECORDED_PULL_POOL)
    ).toBeNull();
    expect(tradesOf(landedWith(null), POOL)).toBeNull();
    // Not even from logs that are whole.
    expect(RECORDED_PULL.logMessages!.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- DLMM Pro, by its interface file

/** The same instruction with its accounts as addresses, as the node lists it. */
const listed = (instruction: Instruction): WatchInstruction => ({
  programAddress: instruction.programAddress,
  accounts: (instruction.accounts ?? []).map(({ address }) => address),
  data: Uint8Array.from(instruction.data ?? []),
});

/** A recorded event's bytes (from its discriminator on) as the instruction DLMM Pro reports it with: Anchor's tag in front. */
const eventOf = (hex: string): Uint8Array =>
  Uint8Array.from([
    ...EVENT_TAG,
    ...(hex.match(/../g) ?? []).map((pair) => parseInt(pair, 16)),
  ]);

/** The landed trade of the record (anchor/programs/bench/tests/fixtures/dlmm.vectors.json) of pool `token` with this note. */
function recordedTrade(token: string, note: string): RecordedTrade {
  const found = RECORDED_TRADES.filter(
    (trade) => trade.token === token && trade.note === note && trade.landed
  );
  if (found.length !== 1) throw new Error(`Not one recorded trade: ${note}`);
  return found[0];
}

/**
 * A recorded trade as a transaction of `trader`'s: the swap the page builds
 * for it (app/lib/dlmm/swap.ts) on the recorded pool, then the event DLMM
 * Pro emitted for it, its recorded bytes. The program's own test made each
 * against mainnet's DLMM Pro build.
 */
async function recordedTradeRan(
  trade: RecordedTrade,
  trader: Address
): Promise<WatchInstruction[]> {
  const swap = await getDlmmSwapInstruction(recordedBenchPool(trade), {
    trader: createNoopSigner(trader),
    side: trade.side === "buy" ? "buy" : "sell",
    amountIn: BigInt(trade.amountIn),
    minimumOut: 1n,
    referralAccount: null,
  });
  return [listed(swap), dlmmEventRan(eventOf(trade.event!.bytes))];
}

/** A recorded trade as the reader tells it: its side and the amounts the record measured. */
const recordedTold = (trade: RecordedTrade) =>
  trade.side === "buy"
    ? `buy ${trade.amountIn} lamports, ${trade.amountOut} tokens`
    : `sell ${trade.amountOut} lamports, ${trade.amountIn} tokens`;

const DLMM_POOL = addressOf(12, 1);
const DLMM_OTHER_POOL = addressOf(12, 2);
const DLMM_MINT = addressOf(12, 3);
const DLMM_ACCOUNT = addressOf(12, 4);
/** The accounts Bench's instructions sign their swaps with on DLMM Pro: dlmm_launch's launch payer and dlmm_withdraw_all's token state. */
const LAUNCH_PAYER = addressOf(12, 5);
const TOKEN_STATE = addressOf(12, 6);

/** TRADER's swap on DLMM Pro of `lamports` for three times as many tokens, of DLMM_POOL; the price after it SQRT_PRICE and the lamports. */
const dlmmSwap = (
  side: "buy" | "sell",
  lamports: bigint,
  from: Partial<MadeDlmmSwap> = {}
) =>
  dlmmSwapRan({
    pool: DLMM_POOL,
    mint: DLMM_MINT,
    side,
    lamports,
    tokens: lamports * 3n,
    trader: TRADER,
    account: DLMM_ACCOUNT,
    postSqrtPrice: SQRT_PRICE + lamports,
    ...from,
  });
const dlmmBuy = (lamports: bigint, from: Partial<MadeDlmmSwap> = {}) =>
  dlmmSwap("buy", lamports, from);
const dlmmSell = (lamports: bigint, from: Partial<MadeDlmmSwap> = {}) =>
  dlmmSwap("sell", lamports, from);

/** An instruction of DLMM Pro's other than a swap, by the interface file's name: what Bench's instructions call there. */
const dlmmCallOf = (name: string, pool: Address): WatchInstruction => {
  const found = dlmmIdl.instructions.find((entry) => entry.name === name);
  if (!found) throw new Error(`DLMM Pro's interface file has no ${name}`);
  return {
    programAddress: DLMM_PRO,
    accounts: [pool],
    data: Uint8Array.from(found.discriminator),
  };
};

/**
 * A launch in one transaction: dlmm_create_pool, DLMM Pro's creation of the
 * pool it called and the event Bench's program writes by calling itself;
 * then dlmm_launch, its buy with the trusted sale's SOL and its event.
 */
const dlmmLaunchRan = (pool: Address = DLMM_POOL): WatchInstruction[] => [
  benchDlmmRan("dlmm_create_pool"),
  dlmmCallOf("initialize_launch_pool", pool),
  benchEventRan(),
  benchDlmmRan("dlmm_launch", LAUNCH_PAYER),
  ...dlmmBuy(50_000n, { trader: LAUNCH_PAYER, pool }),
  benchEventRan(),
];
/** A pull: dlmm_withdraw_all, its sale into its own order signed by the token state, and its event. */
const dlmmPullRan = (pool: Address = DLMM_POOL): WatchInstruction[] => [
  benchDlmmRan("dlmm_withdraw_all", TOKEN_STATE),
  ...dlmmSell(3n, { trader: TOKEN_STATE, pool }),
  benchEventRan(),
];
/** The owner's fee claim, or Bench's collection: DLMM Pro's claim it called, and its event. No swap. */
const dlmmFeesRan = (
  kind: "dlmm_claim_fees" | "dlmm_collect_fees",
  pool: Address = DLMM_POOL
): WatchInstruction[] => [
  benchDlmmRan(kind),
  dlmmCallOf("claim_fee", pool),
  benchEventRan(),
];

describe("a trade on DLMM Pro", () => {
  test("a pool's history: only the members' swaps are trades; the launch, the fee claims and a pull hold none", () => {
    // The kinds of transaction a pool on DLMM Pro has: a trade is a swap
    // DLMM Pro made for anyone but Bench's program.
    const history: [string, WatchInstruction[]][] = [
      ["the launch, both steps", dlmmLaunchRan()],
      ["a member's buy", dlmmBuy(5n)],
      ["the owner's fee claim", dlmmFeesRan("dlmm_claim_fees")],
      ["Bench's collection", dlmmFeesRan("dlmm_collect_fees")],
      ["another member's buy", dlmmBuy(10n, { trader: addressOf(6, 4) })],
      ["the owner's pull", dlmmPullRan()],
      ["a member's sale", dlmmSell(7n)],
    ];
    expect(
      history.map(([what, instructions]) => [
        what,
        tradesTold(landedWith(instructions), DLMM_POOL),
      ])
    ).toEqual([
      ["the launch, both steps", []],
      ["a member's buy", ["buy 5 lamports, 15 tokens"]],
      ["the owner's fee claim", []],
      ["Bench's collection", []],
      ["another member's buy", ["buy 10 lamports, 30 tokens"]],
      ["the owner's pull", []],
      ["a member's sale", ["sell 7 lamports, 21 tokens"]],
    ]);
  });

  test("a trade's signature, place in its block and time are its transaction's own", () => {
    const transaction = landedWith(dlmmSell(7n), {
      signature: signatureOf(9),
      slot: 520_804_095n,
      blockTime: 1_794_328_416n,
    });
    expect(tradesOf(transaction, DLMM_POOL)).toEqual([
      {
        signature: signatureOf(9),
        ordinal: 0,
        slot: 520_804_095n,
        blockTime: 1_794_328_416,
        side: "sell",
        lamports: 7n,
        tokens: 21n,
        sqrtPriceAfter: SQRT_PRICE + 7n,
        trader: TRADER,
      },
    ]);
    // A node that gave no time for the block.
    expect(
      tradesOf({ ...transaction, blockTime: null }, DLMM_POOL)![0].blockTime
    ).toBeNull();
  });
});

describe("Bench's own swaps on DLMM Pro", () => {
  test("the launch's buy and a pull's sale into its order are no trades", () => {
    // DLMM Pro has no restart: a pull puts the unsold tokens back in its
    // own transaction. So these two are Bench's only swaps there.
    expect(tradesOf(landedWith(dlmmLaunchRan()), DLMM_POOL)).toEqual([]);
    expect(tradesOf(landedWith(dlmmPullRan()), DLMM_POOL)).toEqual([]);
    // Every pull of the record that sold into its order, with the sale's
    // recorded event behind the swap that made it.
    let pulls = 0;
    for (const pull of DLMM_RECORD.pulls) {
      if (!pull.saleEvent) continue;
      const token = recordedToken(pull.token);
      const sale = dlmmSwapInstruction({
        side: "sell",
        amountIn: BigInt(pull.tokensSold),
        trader: token.tokenState,
        account: addressOf(12, 7),
        pool: token.pool,
        mint: token.mint,
      });
      expect(
        tradesOf(
          landedWith([
            benchDlmmRan("dlmm_withdraw_all", token.tokenState),
            sale,
            dlmmEventRan(eventOf(pull.saleEvent.bytes)),
            benchEventRan(),
          ]),
          token.pool
        )
      ).toEqual([]);
      pulls += 1;
    }
    expect(pulls).toBe(7);
  });

  test("the same swaps under another program are trades like any other: it is the instruction they sit under that tells", () => {
    /** The same transaction with Bench's instructions sent to another program instead. */
    const throughAnother = (instructions: WatchInstruction[]) =>
      landedWith(
        instructions.map((instruction) =>
          instruction.programAddress === BENCH_PROGRAM_ADDRESS
            ? { ...instruction, programAddress: OTHER_PROGRAM }
            : instruction
        )
      );
    expect(tradesTold(throughAnother(dlmmLaunchRan()), DLMM_POOL)).toEqual([
      "buy 50000 lamports, 150000 tokens",
    ]);
    expect(tradesTold(throughAnother(dlmmPullRan()), DLMM_POOL)).toEqual([
      "sell 3 lamports, 9 tokens",
    ]);
    // The trader is whoever signed as the swap's user.
    expect(tradesOf(throughAnother(dlmmPullRan()), DLMM_POOL)![0].trader).toBe(
      TOKEN_STATE
    );
    // Where that other address is Bench's program, as on a local chain,
    // they are its own again.
    for (const own of [dlmmLaunchRan(), dlmmPullRan()])
      expect(tradesOf(throughAnother(own), DLMM_POOL, OTHER_PROGRAM)).toEqual(
        []
      );
  });

  test("a trade behind an instruction of Bench's is still a trade: anyone can send a collection", () => {
    const sale = dlmmSell(7n);
    const one = ["sell 7 lamports, 21 tokens"];
    for (const own of [
      dlmmFeesRan("dlmm_collect_fees"),
      dlmmFeesRan("dlmm_claim_fees"),
      dlmmPullRan(),
      dlmmLaunchRan(),
    ])
      expect(tradesTold(landedWith([...own, ...sale]), DLMM_POOL)).toEqual(one);
    // And in front of one.
    expect(
      tradesTold(landedWith([...sale, ...dlmmPullRan()]), DLMM_POOL)
    ).toEqual(one);
    // Its place is among the trades: Bench's own swap isn't counted.
    expect(
      tradesOf(landedWith([...dlmmPullRan(), ...sale]), DLMM_POOL)![0].ordinal
    ).toBe(0);
  });

  test("several instructions of Bench's in one transaction: each swap is told by the one that ran last before it", () => {
    // A collection and then a pull; a pull and then a launch; a launch and
    // then a pull.
    for (const [first, second] of [
      [dlmmFeesRan("dlmm_collect_fees"), dlmmPullRan()],
      [dlmmPullRan(), dlmmLaunchRan()],
      [dlmmLaunchRan(), dlmmPullRan()],
    ])
      expect(tradesOf(landedWith([...first, ...second]), DLMM_POOL)).toEqual(
        []
      );
  });

  test("a swap whose user is another account of Bench's instruction is a trade", () => {
    // A pull whose fee the trader paid, and then their own swap: their
    // wallet is among the pull's accounts, as its fee payer.
    const pull = dlmmPullRan();
    const feePayer = parseDlmmWithdrawAllInstruction({
      programAddress: BENCH_PROGRAM_ADDRESS,
      accounts: pull[0].accounts.map((address) => ({ address, role: 0 })),
      // The pull's data carries its passkey approval besides the tag.
      data: Uint8Array.from([...pull[0].data, ...new Uint8Array(8), 0]),
    }).accounts.payer.address;
    expect(feePayer).not.toBe(TOKEN_STATE);
    expect(
      tradesTold(
        landedWith([
          ...pull,
          ...dlmmSell(5n, { trader: feePayer, tokens: 9n }),
        ]),
        DLMM_POOL
      )
    ).toEqual(["sell 5 lamports, 9 tokens"]);
  });

  test("only what follows dlmm_launch or dlmm_withdraw_all is Bench's own: the token state as user behind a collection is a trade", () => {
    // Nothing on the chain looks like this: only Bench's program signs for
    // a token state, and a collection makes no swap. The rule is held all
    // the same: the instruction of Bench's that ran last decides.
    const swap = dlmmSell(5n, { trader: TOKEN_STATE, tokens: 9n });
    expect(
      tradesTold(
        landedWith([...dlmmFeesRan("dlmm_collect_fees"), ...swap]),
        DLMM_POOL
      )
    ).toEqual(["sell 5 lamports, 9 tokens"]);
    // Behind the pull itself it is the pull's.
    expect(
      tradesTold(landedWith([...dlmmPullRan(), ...swap]), DLMM_POOL)
    ).toEqual([]);
  });
});

describe("a trade on DLMM Pro, wherever it sits in a transaction", () => {
  test("a made-up swap is a recorded one, byte for byte", async () => {
    // The event of the record's buy of 0.01 SOL, field for field as DLMM
    // Pro's interface file names them, is the bytes DLMM Pro emitted.
    const trade = DLMM_RECORD.trades.find(
      ({ token, note }) => token === "life" && note === "0.01 SOL"
    )!;
    const event = trade.event!;
    const life = recordedToken("life");
    expect(
      dlmmSwapEventData({
        pool: life.pool,
        swapForY: event.swapForY,
        amountIn: BigInt(event.amountIn),
        amountOut: BigInt(event.amountOut),
        postSqrtPrice: BigInt(event.postSqrtPrice),
        fields: {
          pre_tick_id: event.preTick,
          post_tick_id: event.postTick,
          pre_sqrt_price: BigInt(event.preSqrtPrice),
          amount_left: BigInt(event.amountLeft),
          // Bench's tokens and wrapped SOL take no transfer fee.
          transfer_fee_in: 0n,
          transfer_fee_out: 0n,
          mm_fee: BigInt(event.mmFee),
          protocol_fee: BigInt(event.protocolFee),
          limit_order_fee: BigInt(event.limitOrderFee),
          host_fee: BigInt(event.hostFee),
          partner_fee: BigInt(event.partnerFee),
          fees_on_input: event.feesOnInput,
          fees_on_token_x: event.feesOnTokenX,
        },
      })
    ).toEqual(eventOf(event.bytes));
    // The swap the page builds names the pool, the user and DLMM Pro's
    // event authority where the interface file has them; the made-up swap
    // has the pool and the user in the same places, under the same tag.
    const places = dlmmIdl.instructions
      .find(({ name }) => name === "swap")!
      .accounts.map(({ name }) => name);
    const built = (
      await recordedTradeRan(recordedTrade("life", "0.01 SOL"), TRADER)
    )[0];
    expect(built.accounts[places.indexOf("pool")]).toBe(life.pool);
    expect(built.accounts[places.indexOf("user")]).toBe(TRADER);
    const made = dlmmSwapInstruction({
      side: "buy",
      amountIn: 10_000_000n,
      trader: TRADER,
      account: DLMM_ACCOUNT,
      pool: life.pool,
      mint: life.mint,
    });
    expect(made.accounts[places.indexOf("pool")]).toBe(life.pool);
    expect(made.accounts[places.indexOf("user")]).toBe(TRADER);
    expect([...made.data.slice(0, 8)]).toEqual([...built.data.slice(0, 8)]);
    // The event authority is the program address that has to sign DLMM
    // Pro's call of an event: only DLMM Pro can sign for it.
    const [eventAuthority] = await getProgramDerivedAddress({
      programAddress: DLMM_PRO_PROGRAM_ADDRESS,
      seeds: [new TextEncoder().encode("__event_authority")],
    });
    expect(built.accounts[places.indexOf("event_authority")]).toBe(
      eventAuthority
    );
    // A made-up swap reads as the trade it was made as.
    expect(tradesOf(landedWith(dlmmBuy(7n)), DLMM_POOL)).toEqual([
      {
        signature: signatureOf(0),
        ordinal: 0,
        slot: 77n,
        blockTime: 1_794_400_000,
        side: "buy",
        lamports: 7n,
        tokens: 21n,
        sqrtPriceAfter: SQRT_PRICE + 7n,
        trader: TRADER,
      },
    ]);
    expect(tradesTold(landedWith(dlmmSell(7n)), DLMM_POOL)).toEqual([
      "sell 7 lamports, 21 tokens",
    ]);
  });

  test("every byte of the amounts and of the price is read", () => {
    const [trade] = tradesOf(
      landedWith(
        dlmmSell(0xf1e2d3c4b5a69788n, {
          tokens: 0x0102030405060708n,
          postSqrtPrice: 0xa1b2c3d4e5f60718293a4b5c6d7e8f90n,
        })
      ),
      DLMM_POOL
    )!;
    expect(trade.lamports).toBe(0xf1e2d3c4b5a69788n);
    expect(trade.tokens).toBe(0x0102030405060708n);
    // The price is a u128: both halves.
    expect(trade.sqrtPriceAfter).toBe(0xa1b2c3d4e5f60718293a4b5c6d7e8f90n);
  });

  test("several swaps in one transaction: each is a trade, numbered in the order they ran", async () => {
    const transaction = landedWith([
      otherRan(TRADER),
      ...dlmmBuy(1n),
      ...dlmmSell(2n),
      otherRan(TRADER),
      ...dlmmBuy(3n),
    ]);
    expect(
      tradesOf(transaction, DLMM_POOL)!.map((trade) => [
        trade.ordinal,
        told(trade),
      ])
    ).toEqual([
      [0, "buy 1 lamports, 3 tokens"],
      [1, "sell 2 lamports, 6 tokens"],
      [2, "buy 3 lamports, 9 tokens"],
    ]);
    // Two recorded ones in one transaction: the buy, then the sale.
    const buy = recordedTrade("life", "0.01 SOL");
    const sale = recordedTrade("life", "half of what the trader holds");
    expect(
      tradesTold(
        landedWith([
          ...(await recordedTradeRan(buy, TRADER)),
          ...(await recordedTradeRan(sale, TRADER)),
        ]),
        recordedToken("life").pool
      )
    ).toEqual([
      "buy 10000000 lamports, 2027799262 tokens",
      "sell 4851846 lamports, 1014001030 tokens",
    ]);
  });

  test("a swap of another pool is none of this pool's", async () => {
    // A recorded trade of one pool, read for the other's.
    const life = recordedToken("life");
    const thin = recordedToken("thin");
    const lifes = landedWith(
      await recordedTradeRan(recordedTrade("life", "0.01 SOL"), TRADER)
    );
    const thins = landedWith(
      await recordedTradeRan(
        recordedTrade("thin", "after a buy of 100 SOL"),
        TRADER
      )
    );
    expect(tradesOf(lifes, thin.pool)).toEqual([]);
    expect(tradesOf(thins, life.pool)).toEqual([]);
    expect(tradesOf(lifes, life.pool)).toHaveLength(1);
    // Both pools in one transaction: each pool's own, numbered by itself.
    const both = landedWith([
      ...dlmmBuy(1n, { pool: DLMM_OTHER_POOL }),
      ...dlmmBuy(2n),
      ...dlmmSell(3n, { pool: DLMM_OTHER_POOL }),
      ...dlmmSell(4n),
    ]);
    expect(
      tradesOf(both, DLMM_POOL)!.map((trade) => [trade.ordinal, told(trade)])
    ).toEqual([
      [0, "buy 2 lamports, 6 tokens"],
      [1, "sell 4 lamports, 12 tokens"],
    ]);
    expect(tradesTold(both, DLMM_OTHER_POOL)).toEqual([
      "buy 1 lamports, 3 tokens",
      "sell 3 lamports, 9 tokens",
    ]);
  });

  test("a swap that another program made for somebody is a trade, and whoever signed as its user is the trader", () => {
    // An aggregator's route: its own instruction, then the swap it called.
    const vault = addressOf(6, 2);
    expect(
      tradesOf(
        landedWith([
          otherRan(vault, DLMM_POOL),
          ...dlmmBuy(5n, { trader: vault }),
        ]),
        DLMM_POOL
      )
    ).toMatchObject([{ side: "buy", lamports: 5n, trader: vault }]);
  });

  test("nothing is read from the logs: an event counts where DLMM Pro sent it to itself", () => {
    // The same transaction without logs, or with logs anyone wrote.
    const transaction = landedWith(dlmmBuy(5n), {
      logMessages: [
        `Program ${DLMM_PRO} invoke [1]`,
        "Program log: Instruction: Swap",
        `Program ${DLMM_PRO} success`,
      ],
    });
    const expected = tradesOf(transaction, DLMM_POOL);
    expect(expected).toHaveLength(1);
    for (const logMessages of [null, [], ["Log truncated"]]) {
      const withLogs = { ...transaction, logMessages };
      expect(tradesOf(withLogs, DLMM_POOL)).toEqual(expected);
    }
    // The event as a log line, the way `emit!` would write it, in a
    // transaction where no swap ran.
    const [, , , event] = dlmmBuy(5n);
    const line = `Program data: ${Buffer.from(event.data.slice(8)).toString("base64")}`;
    expect(
      tradesOf(
        landedWith([otherRan(DLMM_POOL)], {
          logMessages: [
            `Program ${DLMM_PRO} invoke [1]`,
            "Program log: Instruction: Swap",
            line,
            `Program ${DLMM_PRO} success`,
          ],
        }),
        DLMM_POOL
      )
    ).toEqual([]);
  });

  test("what looks like a swap's event and isn't one", () => {
    const [swap, paid, got, event] = dlmmBuy(5n);
    const none = (instructions: WatchInstruction[]) =>
      expect(tradesOf(landedWith(instructions), DLMM_POOL)).toEqual([]);
    const withData = (data: Uint8Array): WatchInstruction => ({
      ...event,
      data,
    });
    // The very bytes, sent to another program: anyone can do that.
    none([swap, paid, got, { ...event, programAddress: OTHER_PROGRAM }]);
    // And a swap that another program "ran": the event is DLMM Pro's, the
    // instruction before it isn't.
    none([{ ...swap, programAddress: OTHER_PROGRAM }, paid, got, event]);
    // No swap in front of it at all, or one of another pool.
    none([event]);
    none([otherRan(DLMM_POOL), event]);
    none([...dlmmBuy(1n, { pool: DLMM_OTHER_POOL }).slice(0, 3), event]);
    // An event that names another pool than its swap.
    none([
      swap,
      paid,
      got,
      dlmmEventRan(
        dlmmSwapEventData({
          pool: DLMM_OTHER_POOL,
          swapForY: false,
          amountIn: 5n,
          amountOut: 15n,
        })
      ),
    ]);
    // DLMM Pro's other instructions before it: a liquidity change's
    // accounts, with this swap's event behind them.
    none([
      { ...swap, data: dlmmCallOf("add_liquidity", DLMM_POOL).data },
      paid,
      got,
      event,
    ]);
    // Another event of DLMM Pro's, with the same bytes behind its name.
    const other = dlmmIdl.events.find(
      ({ name }) => name === "EvtAddLiquidity"
    )!;
    none([
      swap,
      paid,
      got,
      withData(
        Uint8Array.from([
          ...EVENT_TAG,
          ...other.discriminator,
          ...event.data.slice(16),
        ])
      ),
    ]);
    // The event's name without Anchor's tag in front, and with other bytes
    // in the tag's place: no call of an event.
    none([swap, paid, got, withData(event.data.slice(8))]);
    none([
      swap,
      paid,
      got,
      withData(event.data.map((byte, at) => (at < 8 ? 0 : byte))),
    ]);
    // One byte short, and one byte long: another event than the interface
    // file's.
    none([swap, paid, got, withData(event.data.slice(0, -1))]);
    none([swap, paid, got, withData(Uint8Array.from([...event.data, 0]))]);
    // A side that is neither of the two: `swap_for_y` (after the pool, two
    // ticks and two prices) is a bool, and 2 is none.
    none([
      swap,
      paid,
      got,
      withData(event.data.map((byte, at) => (at === 88 ? 2 : byte))),
    ]);
    // A swap that names no user: too few accounts.
    none([{ ...swap, accounts: swap.accounts.slice(0, 8) }, paid, got, event]);
    // And the real thing, for comparison.
    expect(
      tradesOf(landedWith([swap, paid, got, event]), DLMM_POOL)
    ).toHaveLength(1);
  });

  test("the event's side, not the swap's accounts, says which side it was", () => {
    // Token X in (`swap_for_y`) is a sale, SOL in a buy, whatever else the
    // swap names.
    const [buy, ...buyMoved] = dlmmBuy(5n);
    expect(
      tradesTold(
        landedWith([
          buy,
          ...buyMoved.slice(0, 2),
          dlmmEventRan(
            dlmmSwapEventData({
              pool: DLMM_POOL,
              swapForY: true,
              amountIn: 5n,
              amountOut: 15n,
            })
          ),
        ]),
        DLMM_POOL
      )
    ).toEqual(["sell 15 lamports, 5 tokens"]);
    const [sale, ...saleMoved] = dlmmSell(5n);
    expect(
      tradesTold(
        landedWith([
          sale,
          ...saleMoved.slice(0, 2),
          dlmmEventRan(
            dlmmSwapEventData({
              pool: DLMM_POOL,
              swapForY: false,
              amountIn: 15n,
              amountOut: 5n,
            })
          ),
        ]),
        DLMM_POOL
      )
    ).toEqual(["buy 15 lamports, 5 tokens"]);
  });

  test("an event belongs to the swap that ran last before it", () => {
    // Two swaps by two traders: each event has its own swap's user.
    const second = addressOf(6, 3);
    expect(
      tradesOf(
        landedWith([...dlmmBuy(1n), ...dlmmSell(2n, { trader: second })]),
        DLMM_POOL
      )!.map(({ trader }) => trader)
    ).toEqual([TRADER, second]);
  });
});

// ---------------------------------------------------------------- the chain's history, faked

const START = 1_794_400_000;
/** The clock's start, in milliseconds. */
const NOW = 1_794_500_000_000;

/**
 * A node that serves pools' lists and their transactions, and counts what
 * it is asked. A list is written the oldest first; the node gives it the
 * newest first, as the chain's history does.
 */
function fakeNode() {
  type Listed = { entry: WatchSignature; transaction: WatchTransaction | null };
  const lists = new Map<Address, Listed[]>();
  const bySignature = new Map<Signature, Listed>();
  const calls = {
    lists: [] as { pool: Address; before: Signature | null; limit: number }[],
    fetched: [] as Signature[],
  };
  /** Every transaction the node has served, in order: never emptied. */
  const served: Signature[] = [];
  const state = {
    /** Every request fails, with an error that names the RPC URL. */
    down: false,
    /** Requests from this one on (counted from 0) don't come back before `release`. */
    hangsFrom: Infinity,
    /** The node's list lacks this many of the newest entries: it lags. */
    lag: 0,
    /** Every page of a list is its newest entries, whatever is asked. */
    circles: false,
    /** The most entries the node gives at once, however many are asked for. */
    most: Infinity,
  };
  let requests = 0;
  let release: () => void = () => {};
  let held = new Promise<void>((resolve) => (release = resolve));
  /** What every request goes through first. */
  async function asked() {
    const mine = requests++;
    if (mine >= state.hangsFrom) await held;
    if (state.down) throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
  }
  const history: PoolTradesHistory = {
    async signatures(pool, before, limit) {
      calls.lists.push({ pool, before, limit });
      await asked();
      const newestFirst = [...(lists.get(pool) ?? [])]
        .reverse()
        .slice(state.lag);
      let from = 0;
      if (before !== null && !state.circles) {
        from =
          newestFirst.findIndex(({ entry }) => entry.signature === before) + 1;
        // A signature the list doesn't have: the node gives nothing.
        if (from === 0) return [];
      }
      return newestFirst
        .slice(from, from + Math.min(limit, state.most))
        .map(({ entry }) => entry);
    },
    async transaction(signature) {
      calls.fetched.push(signature);
      await asked();
      const listed = bySignature.get(signature);
      if (listed?.transaction) served.push(signature);
      return listed?.transaction ?? null;
    },
  };
  return {
    history,
    calls,
    served,
    state,
    /** From now on no request comes back before `release`. */
    hang() {
      state.hangsFrom = requests;
    },
    /** Lets every request that hangs come back, and the ones after it. */
    release() {
      state.hangsFrom = Infinity;
      release();
      held = new Promise<void>((resolve) => (release = resolve));
    },
    /** Adds a transaction to a pool's list as its newest; `served` false: the node lists it and doesn't serve it. */
    add(pool: Address, transaction: WatchTransaction, served = true) {
      const list = lists.get(pool) ?? [];
      lists.set(pool, list);
      const listed = {
        entry: {
          signature: transaction.signature,
          slot: transaction.slot,
          blockTime: transaction.blockTime,
          failed: transaction.failed,
        },
        transaction: served ? transaction : null,
      };
      list.push(listed);
      bySignature.set(transaction.signature, listed);
    },
    /** From now on the node serves this for the transaction it listed under the same signature. */
    serve(transaction: WatchTransaction) {
      bySignature.get(transaction.signature)!.transaction = transaction;
    },
    /** How many lists and transactions were asked for since this was last called. */
    took() {
      const took = {
        lists: calls.lists.length,
        fetched: calls.fetched.length,
      };
      calls.lists.length = 0;
      calls.fetched.length = 0;
      return took;
    },
  };
}

/** A made-up token, by its number. */
const tokenOf = (number: number) => ({
  mint: addressOf(9, number),
  pool: addressOf(10, number),
});
const TOKEN = tokenOf(1);
const { pool: POOL } = TOKEN;

/** The nth transaction of a made-up list, in slot 1,000 + n: one that holds `instructions`. */
const nth = (
  n: number,
  instructions: WatchInstruction[] | null,
  from: Partial<WatchTransaction> = {}
): WatchTransaction =>
  landedWith(instructions, {
    signature: signatureOf(n),
    slot: BigInt(1_000 + n),
    blockTime: BigInt(START + n),
    ...from,
  });
/** The token the made-up trades below swap, and the trader's account of it: the same for every one. */
const TRADED = { mint: addressOf(11, 1), account: addressOf(11, 2) };

/**
 * TRADER's swap of `pool` as DLMM Pro runs it and the node lists it
 * (app/lib/chain/test-dlmm-swaps.ts: the instruction, its two transfers
 * and its event), the event saying the price after it is SQRT_PRICE and
 * the lamports.
 */
const memberSwapRan = (made: {
  pool: Address;
  side: "buy" | "sell";
  lamports: bigint;
  tokens: bigint;
}) =>
  dlmmSwapRan({
    ...made,
    trader: TRADER,
    account: TRADED.account,
    mint: TRADED.mint,
    postSqrtPrice: SQRT_PRICE + made.lamports,
  });

/** The nth as a trade of `pool`: a buy of n lamports (a sale where n is even), so a trade is known by its lamports. */
const tradeAt = (n: number, pool: Address = POOL) =>
  nth(
    n,
    memberSwapRan({
      pool,
      side: n % 2 === 1 ? "buy" : "sell",
      lamports: BigInt(n),
      tokens: BigInt(n) * 1_000n,
    })
  );
/** The nth as `count` trades of the pool in one transaction: of n × 100 lamports, and one more each. */
const tradesAt = (n: number, count: number) =>
  nth(
    n,
    Array.from({ length: count }, (_, place) =>
      memberSwapRan({
        pool: POOL,
        side: "buy",
        lamports: BigInt(n * 100 + place),
        tokens: 1n,
      })
    ).flat()
  );
/** The nth as a transaction that names the pool and holds no trade. */
const namedAt = (n: number, pool: Address = POOL) => nth(n, [otherRan(pool)]);
/** The nth as a transaction that failed: the node's list says so. */
const failedAt = (n: number) => nth(n, null, { failed: true });

/** A page's trades by their lamports, the newest first. */
const lamportsOf = (page: TradesPage | null) =>
  page?.trades.map((trade) => Number(trade.lamports)) ?? null;
/** The numbers from `from` down to `to`. */
const down = (from: number, to: number) =>
  Array.from({ length: from - to + 1 }, (_, at) => from - at);

/** The reader over a fake node and a clock that only moves when a test moves it. */
function world(options: { readTimeoutMs?: number } = {}) {
  const node = fakeNode();
  const clock = { time: NOW };
  const trades = createPoolTrades({
    history: node.history,
    now: () => clock.time,
    readTimeoutMs: options.readTimeoutMs,
  });
  /** The token's newest page, with its mark at `moved`. */
  const newest = (moved = 0n, token = TOKEN) =>
    trades.newest({ ...token, moved });
  /** Every page behind `first`, one after the other. */
  async function pagesBehind(first: TradesPage, token = TOKEN) {
    const pages: TradesPage[] = [];
    let cursor = first.older;
    while (cursor !== null) {
      const page = await trades.before(token, cursor);
      if (!page) throw new Error("a page's own cursor led nowhere");
      pages.push(page);
      if (pages.length > 500) throw new Error("the pages don't end");
      cursor = page.older;
    }
    return pages;
  }
  /** The same, as their trades' lamports. */
  const rest = async (first: TradesPage, token = TOKEN) =>
    (await pagesBehind(first, token)).map((page) => lamportsOf(page)!);
  /** Lets the token's list settle: a read every 5 seconds until none is made any more. */
  async function settle(moved = 0n, token = TOKEN) {
    for (let reads = 0; reads < 100; reads++) {
      clock.time += TRADES_REFRESH_MS;
      node.took();
      await newest(moved, token);
      if (node.took().lists === 0) return;
    }
    throw new Error("the list doesn't settle");
  }
  return { node, clock, trades, newest, rest, pagesBehind, settle };
}

/** Whatever was begun has ended: a read that was left behind clears up after its last request. */
const ended = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("the record's pools on DLMM Pro, read as a page asks for it", () => {
  /**
   * A pool of the record as a node lists it, the oldest first from the
   * `first`th transaction: the launch (made up, both steps), then every
   * trade the record made on it that landed, each a transaction of
   * TRADER's with the event's recorded bytes, then a pull whose sale into
   * its order the record holds, with that sale's recorded event.
   */
  async function recordedHistory(name: string, first: number) {
    const token = recordedToken(name);
    const trades = RECORDED_TRADES.filter(
      (trade) => trade.token === name && trade.landed
    );
    const pull = DLMM_RECORD.pulls.find(
      (entry) => entry.token === name && entry.saleEvent
    )!;
    const instructions: WatchInstruction[][] = [
      dlmmLaunchRan(token.pool),
      ...(await Promise.all(
        trades.map((trade) => recordedTradeRan(trade, TRADER))
      )),
      [
        benchDlmmRan("dlmm_withdraw_all", token.tokenState),
        dlmmSwapInstruction({
          side: "sell",
          amountIn: BigInt(pull.tokensSold),
          trader: token.tokenState,
          account: addressOf(12, 7),
          pool: token.pool,
          mint: token.mint,
        }),
        dlmmEventRan(eventOf(pull.saleEvent!.bytes)),
        benchEventRan(),
      ],
    ];
    const transactions = instructions.map((ran, at) => nth(first + at, ran));
    return { token, trades, transactions };
  }

  test("life: its twenty-one trades, the newest first, read in two lists and twenty-three transactions", async () => {
    const w = world();
    const life = await recordedHistory("life", 0);
    for (const transaction of life.transactions)
      w.node.add(life.token.pool, transaction);
    const page = await w.trades.newest({ ...life.token, moved: 1n });
    expect(life.trades).toHaveLength(21);
    expect(page).toEqual({
      // The nth trade is the transaction after the launch's n.
      trades: life.trades
        .map((trade, at) => {
          const n = 1 + at;
          const buy = trade.side === "buy";
          return {
            signature: signatureOf(n),
            ordinal: 0,
            slot: BigInt(1_000 + n),
            blockTime: START + n,
            side: trade.side as "buy" | "sell",
            lamports: BigInt(buy ? trade.amountIn : trade.amountOut!),
            tokens: BigInt(buy ? trade.amountOut! : trade.amountIn),
            sqrtPriceAfter: BigInt(trade.after!.sqrtPrice),
            trader: TRADER,
          };
        })
        .reverse(),
      // The list was read to its end: there is nothing before these.
      older: null,
      readAt: NOW / 1000,
      stale: false,
    });
    expect(page!.trades.map(told)).toEqual(
      [...life.trades].reverse().map(recordedTold)
    );
    // The pool's list, then what lies before its oldest entry: nothing.
    expect(w.node.calls.lists).toEqual([
      { pool: life.token.pool, before: null, limit: TRADES_LIST_PAGE },
      {
        pool: life.token.pool,
        before: life.transactions[0].signature,
        limit: TRADES_LIST_PAGE,
      },
    ]);
    // Each of the twenty-three once, the newest first.
    expect(w.node.calls.fetched).toEqual(
      [...life.transactions].reverse().map(({ signature }) => signature)
    );
  });

  test("thin beside it: its own four, and neither token's list holds the other's", async () => {
    const w = world();
    const life = await recordedHistory("life", 0);
    const thin = await recordedHistory("thin", 100);
    for (const { token, transactions } of [life, thin])
      for (const transaction of transactions)
        w.node.add(token.pool, transaction);
    const lifes = await w.trades.newest({ ...life.token, moved: 1n });
    const thins = await w.trades.newest({ ...thin.token, moved: 1n });
    expect(thins!.trades.map(told)).toEqual(
      [...thin.trades].reverse().map(recordedTold)
    );
    expect(thins!.trades.map(({ signature }) => signature)).toEqual(
      thin.transactions
        .slice(1, -1)
        .reverse()
        .map(({ signature }) => signature)
    );
    expect(lifes!.trades).toHaveLength(21);
    // life's pool asked for under thin's mint is another token's list.
    w.node.took();
    const mixed = await w.trades.newest({
      mint: thin.token.mint,
      pool: life.token.pool,
      moved: 1n,
    });
    expect(mixed!.trades).toHaveLength(21);
    expect(w.node.took().lists).toBe(2);
  });
});

describe("the newest page", () => {
  test("25 trades, the newest first, and no more transactions fetched than that", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const page = await w.newest();
    expect(lamportsOf(page)).toEqual(down(60, 36));
    expect(page!.trades[0]).toEqual({
      signature: signatureOf(60),
      ordinal: 0,
      slot: 1_060n,
      blockTime: START + 60,
      side: "sell",
      lamports: 60n,
      tokens: 60_000n,
      sqrtPriceAfter: SQRT_PRICE + 60n,
      trader: TRADER,
    });
    expect(page!.older).not.toBeNull();
    expect(page).toMatchObject({ readAt: NOW / 1000, stale: false });
    // One list, and the 25 newest transactions.
    expect(w.node.calls.fetched).toEqual(down(60, 36).map(signatureOf));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 25 });
  });

  test("a pool nothing names yet: no trades, and nothing before them", async () => {
    const w = world();
    expect(await w.newest()).toEqual({
      trades: [],
      older: null,
      readAt: NOW / 1000,
      stale: false,
    });
  });

  test("it is kept for everyone who asks: within 5 seconds nothing is asked of the node again", async () => {
    const w = world();
    for (const n of [1, 2, 3]) w.node.add(POOL, tradeAt(n));
    expect(lamportsOf(await w.newest())).toEqual([3, 2, 1]);
    w.node.took();
    for (let asks = 0; asks < 50; asks++) {
      w.clock.time += 90;
      expect(lamportsOf(await w.newest())).toEqual([3, 2, 1]);
    }
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("one read at a time: whoever asks meanwhile waits for it and gets what it read", async () => {
    const w = world();
    for (const n of [1, 2, 3]) w.node.add(POOL, tradeAt(n));
    w.node.state.hangsFrom = 0;
    const asks = [w.newest(), w.newest(), w.newest(5n)];
    await ended();
    // One request is out, and nobody has an answer.
    expect(w.node.calls.lists).toHaveLength(1);
    w.node.release();
    for (const page of await Promise.all(asks))
      expect(lamportsOf(page)).toEqual([3, 2, 1]);
    // The list, its end, and each transaction once.
    expect(w.node.took()).toEqual({ lists: 2, fetched: 3 });
  });

  test("a read fetches only the transactions it hasn't seen", async () => {
    const w = world();
    for (const n of down(30, 1).reverse()) w.node.add(POOL, tradeAt(n));
    expect(lamportsOf(await w.newest())).toEqual(down(30, 6));
    w.node.took();
    // Two more trades.
    w.node.add(POOL, tradeAt(31));
    w.node.add(POOL, tradeAt(32));
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))).toEqual(down(32, 8));
    expect(w.node.calls.fetched).toEqual([32, 31].map(signatureOf));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 2 });
    // And none at all where nothing came in.
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))).toEqual(down(32, 8));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 0 });
  });

  test("transactions that failed are listed, and never fetched", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, failedAt(2));
    w.node.add(POOL, tradeAt(3));
    w.node.add(POOL, failedAt(4));
    expect(lamportsOf(await w.newest())).toEqual([3, 1]);
    expect(w.node.calls.fetched).toEqual([3, 1].map(signatureOf));
  });

  test("a transaction's trades come the last first, each with its place", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, tradesAt(2, 3));
    w.node.add(POOL, tradeAt(3));
    const page = await w.newest();
    expect(lamportsOf(page)).toEqual([3, 202, 201, 200, 1]);
    expect(page!.trades.map(({ ordinal }) => ordinal)).toEqual([0, 2, 1, 0, 0]);
  });

  test("a node that gives fewer entries than asked for: only an empty page is the list's end", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    w.node.state.most = 10;
    // Two requests a read: 20 trades, and more behind them.
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual(down(60, 41));
    expect(first!.older).not.toBeNull();
    expect(w.node.took()).toEqual({ lists: 2, fetched: 20 });
    // Page by page, every trade is found, and the end only behind the last.
    const pages = await w.rest(first!);
    expect(pages.flat()).toEqual(down(40, 1));
    expect(new Set(w.node.calls.fetched).size).toBe(40);
  });

  test("the list's time for a transaction stands in where the transaction came without one", async () => {
    const w = world();
    const untimed = tradeAt(1);
    w.node.add(POOL, untimed);
    // The node's list has a time for it; the transaction it serves has none.
    w.node.serve({ ...untimed, blockTime: null });
    expect((await w.newest())!.trades[0].blockTime).toBe(START + 1);
  });
});

describe("when the newest page is read again", () => {
  /** Asks every second for `seconds`, with the mark at `moved`; how many reads that made. */
  async function watch(
    w: ReturnType<typeof world>,
    seconds: number,
    moved: bigint
  ) {
    w.node.took();
    let reads = 0;
    for (let second = 0; second < seconds; second++) {
      w.clock.time += 1_000;
      await w.newest(moved);
      // A read of the newest begins with the list's newest entries.
      reads += w.node.calls.lists.filter(
        ({ before }) => before === null
      ).length;
      w.node.took();
    }
    return reads;
  }

  test("the limits: every 5 seconds at most, for 30 seconds after the mark moved, 2 minutes for a change that doesn't show, 10 seconds for a read", () => {
    expect(TRADES_REFRESH_MS).toBe(5_000);
    expect(TRADES_SETTLE_MS).toBe(30_000);
    expect(TRADES_GIVE_UP_MS).toBe(120_000);
    expect(TRADES_READ_TIMEOUT_MS).toBe(10_000);
  });

  test("a token nobody asked for yet counts as changed: seven reads in its first 30 seconds, then none", async () => {
    const w = world();
    for (const n of down(30, 1).reverse()) w.node.add(POOL, tradeAt(n));
    await w.newest(7n);
    // At 5, 10, … 30 seconds; the read at 30 is the last.
    expect(await watch(w, 30, 7n)).toBe(6);
    // An hour of asking with the same mark: nothing.
    expect(await watch(w, 3_600, 7n)).toBe(0);
  });

  test("a mark that moved: read at once, and the trade shows when it is final, 13 seconds later", async () => {
    const w = world();
    for (const n of down(30, 1).reverse()) w.node.add(POOL, tradeAt(n));
    await w.newest(7n);
    await w.settle(7n);
    // The pool trades: the caller's mark moves now, the list has nothing yet.
    w.clock.time += 60_000;
    expect(lamportsOf(await w.newest(8n))).toEqual(down(30, 6));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 0 });
    // Asked again within 5 seconds: not read again.
    w.clock.time += 4_999;
    await w.newest(8n);
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    // After 13 seconds the trade is final; the read after that has it.
    w.clock.time += 8_001;
    w.node.add(POOL, tradeAt(31));
    w.clock.time += 2_000;
    expect(lamportsOf(await w.newest(8n))).toEqual(down(31, 7));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 1 });
    // Read on until 30 seconds after the mark moved (at 20, 25 and 30),
    // then no more.
    expect(await watch(w, 15, 8n)).toBe(3);
    expect(await watch(w, 3_600, 8n)).toBe(0);
  });

  test("with the mark unchanged nothing is read, however many transactions came in", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    await w.settle(7n);
    w.node.add(POOL, tradeAt(2));
    expect(await watch(w, 600, 7n)).toBe(0);
    expect(lamportsOf(await w.newest(7n))).toEqual([1]);
    // Any other mark is a change: it is only compared.
    expect(lamportsOf(await w.newest(6n))).toEqual([2, 1]);
  });

  test("a change that takes longer than 30 seconds to show is waited for", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    await w.settle(7n);
    w.clock.time += 60_000;
    await w.newest(8n);
    // 75 seconds without the trade in the list: a read every 5 seconds.
    expect(await watch(w, 75, 8n)).toBe(15);
    w.node.add(POOL, tradeAt(2));
    // The next read has it, and is the last: the 30 seconds are long over.
    expect(await watch(w, 5, 8n)).toBe(1);
    expect(lamportsOf(await w.newest(8n))).toEqual([2, 1]);
    expect(await watch(w, 3_600, 8n)).toBe(0);
  });

  test("a change that never shows is given up after 2 minutes", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    await w.settle(7n);
    w.clock.time += 60_000;
    await w.newest(8n);
    // At 5, 10, … 120 seconds after the mark moved.
    expect(await watch(w, 3_600, 8n)).toBe(24);
  });

  test("a transaction that failed, or one already read, doesn't count as the change showing", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    await w.settle(7n);
    w.clock.time += 60_000;
    await w.newest(8n);
    w.node.add(POOL, failedAt(2));
    // Still waited for after 30 seconds: only the failed one came in.
    expect(await watch(w, 60, 8n)).toBe(12);
    w.node.add(POOL, tradeAt(3));
    expect(await watch(w, 3_600, 8n)).toBe(1);
    expect(lamportsOf(await w.newest(8n))).toEqual([3, 1]);
  });

  test("a mark that moves again starts the 30 seconds again", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    await w.settle(7n);
    w.clock.time += 60_000;
    await w.newest(8n);
    w.node.add(POOL, tradeAt(2));
    expect(await watch(w, 25, 8n)).toBe(5);
    // Five seconds before the list would have settled, the pool trades again.
    await w.newest(9n);
    w.node.add(POOL, tradeAt(3));
    expect(await watch(w, 3_600, 9n)).toBe(6);
    expect(lamportsOf(await w.newest(9n))).toEqual([3, 2, 1]);
  });

  test("a mark that moves while a read is in flight: what that read shows doesn't count for it", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    await w.settle(7n);
    w.clock.time += 60_000;
    // A trade became final, and the read that finds it hangs; meanwhile
    // the pool trades again.
    w.node.add(POOL, tradeAt(2));
    w.node.hang();
    const read = w.newest(8n);
    await ended();
    w.clock.time += 1_000;
    const meanwhile = w.newest(9n);
    w.node.release();
    expect(lamportsOf(await read)).toEqual([2, 1]);
    expect(lamportsOf(await meanwhile)).toEqual([2, 1]);
    // The second trade takes longer than 45 seconds to show: the list is
    // still read then, every 5 seconds.
    expect(await watch(w, 44, 9n)).toBe(9);
    w.node.add(POOL, tradeAt(3));
    expect(await watch(w, 3_600, 9n)).toBe(1);
    expect(lamportsOf(await w.newest(9n))).toEqual([3, 2, 1]);
  });

  test("a clock that was set back doesn't stop the reads, or keep them going for good", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    await w.newest(7n);
    // A day back: the next ask reads, and the list settles from there.
    w.clock.time -= 86_400_000;
    w.node.took();
    await w.newest(7n);
    expect(w.node.took().lists).toBe(1);
    expect(await watch(w, 3_600, 7n)).toBe(6);
  });
});

describe("older pages", () => {
  test("page by page to the list's end, each transaction fetched once", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual(down(60, 36));
    w.node.took();
    const second = await w.trades.before(TOKEN, first!.older!);
    expect(lamportsOf(second)).toEqual(down(35, 11));
    expect(second!.stale).toBe(false);
    // What lies before the first page's oldest transaction, and the 25 next.
    expect(w.node.calls.lists).toEqual([
      { pool: POOL, before: signatureOf(36), limit: TRADES_LIST_PAGE },
    ]);
    expect(w.node.calls.fetched).toEqual(down(35, 11).map(signatureOf));
    w.node.took();
    const third = await w.trades.before(TOKEN, second!.older!);
    expect(lamportsOf(third)).toEqual(down(10, 1));
    // The list ended: nothing before these.
    expect(third!.older).toBeNull();
    expect(w.node.took()).toEqual({ lists: 2, fetched: 10 });
    expect(new Set(w.node.calls.fetched).size).toBe(
      w.node.calls.fetched.length
    );
  });

  test("a page that was read is kept and never read again", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    const second = await w.trades.before(TOKEN, first!.older!);
    const third = await w.trades.before(TOKEN, second!.older!);
    w.node.took();
    for (let asks = 0; asks < 20; asks++) {
      w.clock.time += 7_000;
      expect(await w.trades.before(TOKEN, first!.older!)).toEqual(second);
      expect(await w.trades.before(TOKEN, second!.older!)).toEqual(third);
    }
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("what lies behind a cursor doesn't change when new trades come in", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    const second = await w.trades.before(TOKEN, first!.older!);
    w.node.add(POOL, tradeAt(61));
    w.node.add(POOL, tradeAt(62));
    w.clock.time += TRADES_REFRESH_MS;
    const newer = await w.newest(1n);
    expect(lamportsOf(newer)).toEqual(down(62, 38));
    expect(newer!.older).not.toBe(first!.older);
    w.node.took();
    // The old cursor still leads to the same page, and the new one to the
    // two trades that moved off the first.
    expect(await w.trades.before(TOKEN, first!.older!)).toMatchObject({
      trades: second!.trades,
      older: second!.older,
      stale: false,
    });
    expect(lamportsOf(await w.trades.before(TOKEN, newer!.older!))).toEqual(
      down(37, 13)
    );
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("a page can end inside a transaction: the next begins with its other trades", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, tradesAt(2, 30));
    w.node.add(POOL, tradeAt(3));
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual([3, ...down(229, 206)]);
    expect(first!.trades.at(-1)).toMatchObject({
      signature: signatureOf(2),
      ordinal: 6,
    });
    const second = await w.trades.before(TOKEN, first!.older!);
    expect(lamportsOf(second)).toEqual([...down(205, 200), 1]);
    expect(second!.trades.map(({ ordinal }) => ordinal)).toEqual([
      5, 4, 3, 2, 1, 0, 0,
    ]);
    expect(second!.older).toBeNull();
  });

  test("a full page with nothing behind it says so once the list's end is known", async () => {
    const w = world();
    for (const n of down(25, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual(down(25, 1));
    // The page was full before the list's end was looked for.
    expect(first!.older).not.toBeNull();
    expect(await w.trades.before(TOKEN, first!.older!)).toEqual({
      trades: [],
      older: null,
      readAt: NOW / 1000,
      stale: false,
    });
    // From then on the first page knows.
    await w.settle();
    expect((await w.newest())!.older).toBeNull();
  });

  test("transactions without a trade between the trades: a page may come short, and its cursor leads on", async () => {
    const w = world();
    // Five trades, a hundred transactions that only name the pool, five trades.
    for (const n of down(5, 1).reverse()) w.node.add(POOL, tradeAt(n));
    for (const n of down(105, 6).reverse()) w.node.add(POOL, namedAt(n));
    for (const n of down(110, 106).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual(down(110, 106));
    expect(w.node.took()).toEqual({ lists: 1, fetched: TRADES_MAX_FETCHED });
    // No trade in the next 40, and more behind them.
    const second = await w.trades.before(TOKEN, first!.older!);
    expect(second).toMatchObject({ trades: [], stale: false });
    expect(second!.older).not.toBeNull();
    expect(second!.older).not.toBe(first!.older);
    expect(w.node.took()).toEqual({ lists: 1, fetched: TRADES_MAX_FETCHED });
    const third = await w.trades.before(TOKEN, second!.older!);
    expect(lamportsOf(third)).toEqual(down(5, 1));
    expect(third!.older).toBeNull();
    expect(w.node.took()).toEqual({ lists: 2, fetched: 30 });
    // The first page's cursor now leads straight to them.
    expect(lamportsOf(await w.trades.before(TOKEN, first!.older!))).toEqual(
      down(5, 1)
    );
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("when it was read: the newest page's last read, and for an older page the last read that listed what it holds", async () => {
    const w = world();
    for (const n of down(130, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    expect(first!.readAt).toBe(NOW / 1000);
    // Four pages on, seven seconds later: the fifth lies below the hundred
    // entries a read of the newest asks for.
    w.clock.time += 7_000;
    const second = await w.trades.before(TOKEN, first!.older!);
    const third = await w.trades.before(TOKEN, second!.older!);
    const fourth = await w.trades.before(TOKEN, third!.older!);
    const fifth = await w.trades.before(TOKEN, fourth!.older!);
    expect(lamportsOf(fifth)).toEqual(down(30, 6));
    for (const page of [second, third, fourth, fifth])
      expect(page!.readAt).toBe(NOW / 1000 + 7);
    // The newest is read again.
    w.clock.time += 7_000;
    expect((await w.newest())!.readAt).toBe(NOW / 1000 + 14);
    // That read listed the second page's transactions again, and not the
    // fifth's: the fifth still says when it was read itself.
    expect(await w.trades.before(TOKEN, first!.older!)).toEqual({
      ...second!,
      readAt: NOW / 1000 + 14,
    });
    expect(await w.trades.before(TOKEN, fourth!.older!)).toEqual(fifth);
  });

  test("two asks for the same page at once: one read", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.node.took();
    w.node.hang();
    const asks = [
      w.trades.before(TOKEN, first!.older!),
      w.trades.before(TOKEN, first!.older!),
    ];
    await ended();
    expect(w.node.calls.lists).toHaveLength(1);
    w.node.release();
    const [one, other] = await Promise.all(asks);
    expect(lamportsOf(one)).toEqual(down(35, 11));
    expect(other).toEqual(one);
    expect(w.node.took()).toEqual({ lists: 1, fetched: 25 });
  });

  test("the newest page asked for while an older one is read: answered at once from what is kept, and no second read begins", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.node.took();
    w.node.hang();
    const older = w.trades.before(TOKEN, first!.older!);
    await ended();
    // Five seconds on, with the mark moved: a read of the newest is due.
    w.clock.time += TRADES_REFRESH_MS;
    expect(await w.newest(1n)).toEqual(first);
    expect(w.node.calls.lists).toEqual([
      { pool: POOL, before: signatureOf(36), limit: TRADES_LIST_PAGE },
    ]);
    w.node.release();
    expect(lamportsOf(await older)).toEqual(down(35, 11));
    w.node.took();
    // Now it is read.
    await w.newest(1n);
    expect(w.node.took()).toEqual({ lists: 1, fetched: 0 });
  });

  test("a read of the newest that is in flight is waited for first, then the page is read", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.clock.time += TRADES_REFRESH_MS;
    w.node.took();
    w.node.state.hangsFrom = 0;
    const newer = w.newest(1n);
    const second = w.trades.before(TOKEN, first!.older!);
    await ended();
    expect(w.node.calls.lists).toHaveLength(1);
    w.node.release();
    expect(lamportsOf(await second)).toEqual(down(35, 11));
    expect(lamportsOf(await newer)).toEqual(down(60, 36));
    // The newest's list, then the older page's list and transactions.
    expect(w.node.took()).toEqual({ lists: 2, fetched: 25 });
  });
});

describe("a cursor", () => {
  /** A token with 60 trades and its first two pages read. */
  async function paged() {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    await w.trades.before(TOKEN, first!.older!);
    w.node.took();
    return { w, cursor: first!.older! };
  }

  test("it is a transaction's signature and a place in it", async () => {
    const { cursor } = await paged();
    expect(cursor).toBe(`${signatureOf(36)}:0`);
    expect(isSignature(cursor.split(":")[0])).toBe(true);
  });

  test("anything else is no cursor: nothing is asked of the node for it", async () => {
    const { w, cursor } = await paged();
    const [signature] = cursor.split(":");
    for (const bad of [
      "",
      ":",
      "0",
      signature,
      `${signature}:`,
      `${signature}:-1`,
      `${signature}:00`,
      `${signature}:01`,
      `${signature}:0x0`,
      `${signature}:1e1`,
      `${signature}:0.0`,
      `${signature}: 0`,
      `${signature}:0 `,
      `${signature}:0\n`,
      ` ${signature}:0`,
      `${signature}:0:0`,
      `${signature}:1000`,
      `${signature}:9007199254740993`,
      `${signature.slice(1)}:0`,
      `${signature}1:0`,
      `${signature.toLowerCase()}:0`,
      // Not base58, and base58 of another length than a signature's.
      `${"0".repeat(88)}:0`,
      `${"1".repeat(63)}:0`,
      `${"1".repeat(88)}:0`,
      `${POOL}:0`,
      cursor.repeat(2),
      `${cursor}?`,
      "null",
      "undefined",
      "[object Object]",
    ])
      expect(await w.trades.before(TOKEN, bad)).toBeNull();
    // What a route might pass on by mistake.
    for (const bad of [null, undefined, 0, {}, [cursor]])
      expect(await w.trades.before(TOKEN, bad as unknown as string)).toBeNull();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    // The cursor itself still works.
    expect(lamportsOf(await w.trades.before(TOKEN, cursor))).toEqual(
      down(35, 11)
    );
  });

  test("a signature that isn't in the token's list, or a place the transaction doesn't have, is none either", async () => {
    const { w } = await paged();
    const other = tokenOf(2);
    w.node.add(other.pool, tradeAt(4_001, other.pool));
    for (const bad of [
      // A real signature of another pool's, and one of nothing.
      `${signatureOf(4_001)}:0`,
      `${signatureOf(4_000)}:0`,
      // In the pool's list, and not read yet: nothing a page could have named.
      `${signatureOf(5)}:0`,
      // A transaction with one trade has no second.
      `${signatureOf(40)}:1`,
      `${signatureOf(40)}:25`,
    ])
      expect(await w.trades.before(TOKEN, bad)).toBeNull();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    // Any trade that was read can be named: the trades behind it.
    expect(
      lamportsOf(await w.trades.before(TOKEN, `${signatureOf(40)}:0`))
    ).toEqual(down(39, 15));
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("a place inside a transaction: only the places it has", async () => {
    const w = world();
    w.node.add(POOL, tradesAt(1, 3));
    w.node.add(POOL, namedAt(2));
    await w.newest();
    w.node.took();
    const pageAt = async (place: number) =>
      lamportsOf(await w.trades.before(TOKEN, `${signatureOf(1)}:${place}`));
    expect(await pageAt(2)).toEqual([101, 100]);
    expect(await pageAt(1)).toEqual([100]);
    expect(await pageAt(0)).toEqual([]);
    expect(await pageAt(3)).toBeNull();
    // A transaction without a trade is named with 0, and with nothing else.
    expect(
      lamportsOf(await w.trades.before(TOKEN, `${signatureOf(2)}:0`))
    ).toEqual([102, 101, 100]);
    expect(await w.trades.before(TOKEN, `${signatureOf(2)}:1`)).toBeNull();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("it is one token's: another token's cursor, or a token nobody asked the newest of, gets nothing", async () => {
    const { w, cursor } = await paged();
    const other = tokenOf(2);
    for (const n of down(60, 1).reverse())
      w.node.add(other.pool, tradeAt(1_000 + n, other.pool));
    // Not asked for yet on this server.
    expect(await w.trades.before(other, cursor)).toBeNull();
    const first = await w.newest(0n, other);
    w.node.took();
    // Each token's cursor under the other token.
    expect(await w.trades.before(other, cursor)).toBeNull();
    expect(await w.trades.before(TOKEN, first!.older!)).toBeNull();
    // The right pool under another mint is another token too.
    expect(
      await w.trades.before({ mint: other.mint, pool: POOL }, cursor)
    ).toBeNull();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    expect(lamportsOf(await w.trades.before(other, first!.older!))).toEqual(
      down(1_035, 1_011)
    );
  });
});

describe("what a read may cost", () => {
  test("the limits: 100 signatures a request and 200 a read, 40 transactions a read, 1,000 entries and 1,000 trades a token, 200 tokens", () => {
    expect(TRADES_PAGE).toBe(25);
    expect(TRADES_LIST_PAGE).toBe(100);
    expect(TRADES_MAX_LISTED).toBe(200);
    expect(TRADES_MAX_FETCHED).toBe(40);
    expect(TRADES_MAX_BACK).toBe(1_000);
    expect(TRADES_MAX_KEPT).toBe(1_000);
    expect(TRADES_MAX_TOKENS).toBe(200);
  });

  test("a list full of transactions that hold no trade: every request sets off one read at most, of 200 signatures and 40 transactions", async () => {
    const w = world();
    for (const n of down(10, 1).reverse()) w.node.add(POOL, tradeAt(n));
    for (const n of down(5_000, 11).reverse()) w.node.add(POOL, namedAt(n));
    /** What the request just made asked of the node: never more than a read may. */
    const within = () => {
      for (const { limit } of w.node.calls.lists)
        expect(limit).toBe(TRADES_LIST_PAGE);
      const took = w.node.took();
      expect(took.lists * TRADES_LIST_PAGE).toBeLessThanOrEqual(
        TRADES_MAX_LISTED
      );
      expect(took.fetched).toBeLessThanOrEqual(TRADES_MAX_FETCHED);
      return took;
    };
    let page = await w.newest();
    expect(within()).toEqual({ lists: 1, fetched: 40 });
    let fetched = 40;
    let requests = 1;
    // "Load more" until there is no more to load.
    while (page!.older !== null) {
      page = await w.trades.before(TOKEN, page!.older);
      fetched += within().fetched;
      requests += 1;
      expect(page!.trades).toEqual([]);
      expect(requests).toBeLessThan(100);
    }
    // The list's 1,000 newest entries, each fetched once, and no further:
    // the trades behind them are out of reach.
    expect(fetched).toBe(TRADES_MAX_BACK);
    expect(requests).toBe(TRADES_MAX_BACK / TRADES_MAX_FETCHED);
    expect(new Set(w.node.calls.fetched).size).toBe(
      w.node.calls.fetched.length
    );
    // Asked again, every page is served from what is kept.
    await w.newest();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("a list full of transactions that failed: nothing is fetched, and a read still asks for 200 signatures at most", async () => {
    const w = world();
    for (const n of [1, 2, 3]) w.node.add(POOL, tradeAt(n));
    for (const n of down(453, 4).reverse()) w.node.add(POOL, failedAt(n));
    const first = await w.newest();
    expect(first).toMatchObject({ trades: [], stale: false });
    expect(w.node.took()).toEqual({ lists: 2, fetched: 0 });
    const second = await w.trades.before(TOKEN, first!.older!);
    expect(second).toMatchObject({ trades: [], stale: false });
    expect(w.node.took()).toEqual({ lists: 2, fetched: 0 });
    // The last fifty, the three trades behind them, and the list's end.
    const third = await w.trades.before(TOKEN, second!.older!);
    expect(lamportsOf(third)).toEqual([3, 2, 1]);
    expect(third!.older).toBeNull();
    expect(w.node.took()).toEqual({ lists: 2, fetched: 3 });
  });

  test("the newest page read again and again under such a list fetches what is new, 40 a read", async () => {
    const w = world();
    for (const n of down(10, 1).reverse()) w.node.add(POOL, tradeAt(n));
    await w.newest(0n);
    let n = 10;
    // A minute of 100 new transactions every 5 seconds, the mark moving
    // each time: twelve reads.
    w.node.took();
    for (let read = 1; read <= 12; read++) {
      for (let more = 0; more < 100; more++) w.node.add(POOL, namedAt(++n));
      w.clock.time += TRADES_REFRESH_MS;
      const page = await w.newest(BigInt(read));
      expect(page).toMatchObject({ trades: [], stale: false });
      // Asked again at once: nothing.
      await w.newest(BigInt(read));
    }
    expect(w.node.took()).toEqual({ lists: 12, fetched: 12 * 40 });
    expect(errors).toEqual([]);
  });

  test("more new transactions than one read fetches: the newest first, the rest with the next reads, none twice", async () => {
    const w = world();
    for (const n of down(30, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    const second = await w.trades.before(TOKEN, first!.older!);
    expect(lamportsOf(second)).toEqual(down(5, 1));
    w.node.took();
    // 90 trades at once.
    for (const n of down(120, 31).reverse()) w.node.add(POOL, tradeAt(n));
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))).toEqual(down(120, 96));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 40 });
    // The list started again from its newest entry: the old cursor leads
    // nowhere until the list reaches down to it again.
    expect(await w.trades.before(TOKEN, first!.older!)).toBeNull();
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))).toEqual(down(120, 96));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 0 });
    // Page by page down to the old trades: what was decoded before the
    // list started again isn't fetched again.
    const pages = await w.rest((await w.newest(1n))!);
    expect(pages.flat()).toEqual(down(95, 1));
    expect(w.node.calls.fetched).toEqual(down(80, 31).map(signatureOf));
    expect(lamportsOf(await w.trades.before(TOKEN, first!.older!))).toEqual(
      down(5, 1)
    );
  });

  test("as many new transactions as one read fetches join what was kept", async () => {
    const w = world();
    for (const n of down(30, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    await w.trades.before(TOKEN, first!.older!);
    w.node.took();
    for (const n of down(70, 31).reverse()) w.node.add(POOL, tradeAt(n));
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))).toEqual(down(70, 46));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 40 });
    // The old cursor still leads to its page, and nothing is asked for it.
    expect(lamportsOf(await w.trades.before(TOKEN, first!.older!))).toEqual(
      down(5, 1)
    );
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("the ceiling: a list goes back 1,000 entries, however many trades that is", async () => {
    const w = world();
    // A trade, a transaction without one, and so on: 2,400 entries.
    for (let n = 1; n <= 2_400; n++)
      w.node.add(POOL, n % 2 === 1 ? tradeAt(n) : namedAt(n));
    const first = await w.newest();
    const pages = await w.rest(first!);
    const all = [...lamportsOf(first)!, ...pages.flat()];
    // The 500 trades among the newest 1,000 entries.
    expect(all).toEqual(down(2_400, 1_401).filter((n) => n % 2 === 1));
    expect(w.node.calls.fetched).toHaveLength(TRADES_MAX_BACK);
    expect(new Set(w.node.calls.fetched).size).toBe(TRADES_MAX_BACK);
  });

  test("the ceiling: a list holds 1,000 trades, however few entries that is", async () => {
    const w = world();
    // 60 transactions of 20 trades each.
    for (let n = 1; n <= 60; n++) w.node.add(POOL, tradesAt(n, 20));
    const first = await w.newest();
    const pages = await w.rest(first!);
    expect(first!.trades).toHaveLength(TRADES_PAGE);
    expect(pages.every((page) => page.length === TRADES_PAGE)).toBe(true);
    expect(pages).toHaveLength(TRADES_MAX_KEPT / TRADES_PAGE - 1);
    // The newest 50 transactions, and not the 51st.
    expect(pages.at(-1)!.at(-1)).toBe(1_100);
    expect(w.node.calls.fetched).toEqual(down(60, 11).map(signatureOf));
  });

  test("the ceiling counts from the newest: what new trades push beyond it is dropped", async () => {
    const w = world();
    for (let n = 1; n <= 1_100; n++) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    const pages = await w.rest(first!);
    expect(pages.flat().at(-1)).toBe(101);
    w.node.took();
    for (let n = 1_101; n <= 1_110; n++) w.node.add(POOL, tradeAt(n));
    w.clock.time += TRADES_REFRESH_MS;
    const newer = await w.newest(1n);
    const all = [...lamportsOf(newer)!, ...(await w.rest(newer!)).flat()];
    expect(all).toEqual(down(1_110, 111));
    // Only the ten new ones were fetched.
    expect(w.node.took()).toEqual({ lists: 1, fetched: 10 });
    // A cursor that named one of the dropped trades leads nowhere now.
    expect(await w.trades.before(TOKEN, `${signatureOf(105)}:0`)).toBeNull();
  });

  test("a list that new trades filled up to the ceiling is not read further down", async () => {
    const w = world();
    for (let n = 1; n <= 1_100; n++) w.node.add(POOL, tradeAt(n));
    // 39 pages: 975 entries, and more below them.
    let page = await w.newest();
    for (let pages = 1; pages < 39; pages++)
      page = await w.trades.before(TOKEN, page!.older!);
    expect(lamportsOf(page)!.at(-1)).toBe(126);
    const deepest = page!.older!;
    w.node.took();
    // 25 new trades join them: 1,000 entries.
    for (let n = 1_101; n <= 1_125; n++) w.node.add(POOL, tradeAt(n));
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest(1n))).toEqual(down(1_125, 1_101));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 25 });
    // What lies behind the deepest page is out of reach now, and the node
    // isn't asked for it.
    expect(await w.trades.before(TOKEN, deepest)).toMatchObject({
      trades: [],
      older: null,
      stale: false,
    });
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
  });

  test("200 tokens are kept: the one asked for longest ago goes first", async () => {
    const w = world();
    const tokens = Array.from({ length: TRADES_MAX_TOKENS + 2 }, (_, at) =>
      tokenOf(100 + at)
    );
    for (const [at, token] of tokens.entries())
      for (const n of down(30, 1).reverse())
        w.node.add(token.pool, tradeAt(at * 100 + n, token.pool));
    const cursors: string[] = [];
    for (const token of tokens.slice(0, TRADES_MAX_TOKENS))
      cursors.push((await w.newest(0n, token))!.older!);
    // The first is asked for again: now the second is the one asked for longest ago.
    expect(lamportsOf(await w.trades.before(tokens[0], cursors[0]))).toEqual(
      down(5, 1)
    );
    w.node.took();
    // One token more than are kept.
    await w.newest(0n, tokens[TRADES_MAX_TOKENS]);
    expect(w.node.took()).toEqual({ lists: 1, fetched: 25 });
    // The second's list is gone, with its cursors…
    expect(await w.trades.before(tokens[1], cursors[1])).toBeNull();
    // …and the others are still there: nothing is asked for them.
    expect(lamportsOf(await w.trades.before(tokens[0], cursors[0]))).toEqual(
      down(5, 1)
    );
    expect(lamportsOf(await w.newest(0n, tokens[2]))).toEqual(down(230, 206));
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    // Asked for again, the second is read again, in place of the fourth.
    expect(lamportsOf(await w.newest(0n, tokens[1]))).toEqual(down(130, 106));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 25 });
    expect(await w.trades.before(tokens[3], cursors[3])).toBeNull();
  });

  test("a token that is being read is not dropped for another: with 200 being read, the next gets nothing", async () => {
    const w = world();
    const tokens = Array.from({ length: TRADES_MAX_TOKENS + 1 }, (_, at) =>
      tokenOf(400 + at)
    );
    for (const [at, token] of tokens.entries())
      w.node.add(token.pool, tradeAt(at + 1, token.pool));
    w.node.state.hangsFrom = 0;
    const asks = tokens
      .slice(0, TRADES_MAX_TOKENS)
      .map((token) => w.newest(0n, token));
    await ended();
    // One more, while every token kept waits for the node.
    expect(await w.newest(0n, tokens[TRADES_MAX_TOKENS])).toBeNull();
    expect(w.node.calls.lists).toHaveLength(TRADES_MAX_TOKENS);
    w.node.release();
    const pages = await Promise.all(asks);
    expect(pages.map(lamportsOf)).toEqual(
      tokens.slice(0, TRADES_MAX_TOKENS).map((_, at) => [at + 1])
    );
  });
});

describe("a read that fails", () => {
  test("a node that is down: nothing to serve, one fixed line, and no rejection", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.state.down = true;
    expect(await w.newest()).toBeNull();
    expect(errors).toEqual(["[trades] unreadable"]);
    // Not asked again by every request: 5 seconds between two reads.
    w.node.took();
    for (let asks = 0; asks < 20; asks++) {
      w.clock.time += 200;
      expect(await w.newest()).toBeNull();
    }
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    expect(errors).toHaveLength(1);
    w.clock.time += 1_000;
    expect(await w.newest()).toBeNull();
    expect(w.node.took()).toEqual({ lists: 1, fetched: 0 });
    expect(errors).toHaveLength(2);
    // The node answers again.
    w.node.state.down = false;
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest())).toEqual([1]);
    expect(errors).toHaveLength(2);
  });

  test("the trades in hand are served, marked stale, with the time they were read", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, tradeAt(2));
    const read = await w.newest();
    expect(read).toMatchObject({ readAt: NOW / 1000, stale: false });
    w.node.add(POOL, tradeAt(3));
    w.node.state.down = true;
    w.clock.time += 20_000;
    expect(await w.newest(1n)).toEqual({ ...read!, stale: true });
    expect(errors).toEqual(["[trades] unreadable"]);
    // Stale until a read works, and read again every 5 seconds until then,
    // however long ago the mark moved.
    w.clock.time += 600_000;
    expect(await w.newest(1n)).toEqual({ ...read!, stale: true });
    expect(errors).toHaveLength(2);
    w.node.state.down = false;
    w.clock.time += TRADES_REFRESH_MS;
    expect(await w.newest(1n)).toMatchObject({
      readAt: NOW / 1000 + 625,
      stale: false,
    });
    expect(lamportsOf(await w.newest(1n))).toEqual([3, 2, 1]);
  });

  test("the error's text is never logged: it names the RPC URL", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.state.down = true;
    await w.newest();
    // The fake's error does carry it.
    await expect(w.node.history.signatures(POOL, null, 1)).rejects.toThrow(
      SECRET_RPC_URL
    );
    expect(errors.join("\n")).not.toContain("secret-test-key");
    expect(errors.join("\n")).not.toContain("rpc.example.com");
    expect(errors).toEqual(["[trades] unreadable"]);
  });

  test("a read that takes too long has failed, and no other begins before its last request has ended", async () => {
    const w = world({ readTimeoutMs: 20 });
    for (const n of down(10, 1).reverse()) w.node.add(POOL, tradeAt(n));
    // The list and five transactions come back; the sixth transaction hangs.
    w.node.state.hangsFrom = 6;
    const began = Date.now();
    expect(await w.newest()).toBeNull();
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(errors).toEqual(["[trades] unreadable"]);
    expect(w.node.took()).toEqual({ lists: 1, fetched: 6 });
    // Five seconds on the request still hangs: whoever asks is answered at
    // once, and nothing more is asked of the node.
    w.clock.time += TRADES_REFRESH_MS;
    expect(await w.newest()).toBeNull();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    expect(errors).toHaveLength(1);
    // It comes back. The read it belonged to asks for nothing more…
    w.node.release();
    await ended();
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    // …and the next read fetches only what the first hadn't: the six are kept.
    expect(lamportsOf(await w.newest())).toEqual(down(10, 1));
    expect(w.node.calls.fetched).toEqual(down(4, 1).map(signatureOf));
    expect(errors).toHaveLength(1);
  });

  test("ten seconds is what a read gets", () => {
    expect(TRADES_READ_TIMEOUT_MS).toBe(10_000);
  });

  test("the newest transaction listed and not served: the read has failed", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, tradeAt(2), false);
    expect(await w.newest()).toBeNull();
    expect(errors).toEqual(["[trades] unreadable"]);
    // Served five seconds later.
    w.node.serve(tradeAt(2));
    w.clock.time += TRADES_REFRESH_MS;
    expect(lamportsOf(await w.newest())).toEqual([2, 1]);
    expect(errors).toHaveLength(1);
  });

  test("a transaction further down that isn't served: what lies above it is served, and nothing below", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, tradeAt(2), false);
    w.node.add(POOL, tradeAt(3));
    w.node.add(POOL, tradeAt(4));
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual([4, 3]);
    expect(first).toMatchObject({ stale: false });
    expect(first!.older).not.toBeNull();
    expect(errors).toEqual(["[trades] unreadable"]);
    // "Load more" can't pass it: an empty page, stale, with the same cursor.
    expect(await w.trades.before(TOKEN, first!.older!)).toEqual({
      trades: [],
      older: first!.older,
      readAt: NOW / 1000,
      stale: true,
    });
    expect(errors).toHaveLength(2);
    // Asked again at once, the node isn't.
    w.node.took();
    expect(await w.trades.before(TOKEN, first!.older!)).toMatchObject({
      trades: [],
      stale: true,
    });
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    expect(errors).toHaveLength(2);
    // Once the node serves it, five seconds later, the page is there.
    w.node.serve(tradeAt(2));
    w.clock.time += TRADES_REFRESH_MS;
    expect(await w.trades.before(TOKEN, first!.older!)).toMatchObject({
      trades: [{ lamports: 2n }, { lamports: 1n }],
      older: null,
      stale: false,
    });
  });

  test("a transaction served without its instructions is as good as not served", async () => {
    const w = world();
    w.node.add(POOL, tradeAt(1));
    w.node.add(POOL, nth(2, null));
    w.node.add(POOL, tradeAt(3));
    const first = await w.newest();
    expect(lamportsOf(first)).toEqual([3]);
    expect(first!.older).not.toBeNull();
    expect(errors).toEqual(["[trades] unreadable"]);
  });

  test("an older page that can't be read: what is kept behind the cursor, stale, and the node not asked again for 5 seconds", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.node.state.down = true;
    w.node.took();
    const failed = await w.trades.before(TOKEN, first!.older!);
    expect(failed).toEqual({
      trades: [],
      older: first!.older,
      readAt: NOW / 1000,
      stale: true,
    });
    expect(errors).toEqual(["[trades] unreadable"]);
    expect(w.node.took()).toEqual({ lists: 1, fetched: 0 });
    for (let asks = 0; asks < 10; asks++) {
      w.clock.time += 400;
      expect(await w.trades.before(TOKEN, first!.older!)).toEqual(failed);
    }
    expect(w.node.took()).toEqual({ lists: 0, fetched: 0 });
    expect(errors).toHaveLength(1);
    // The newest page is as it was: nothing of it was read again.
    expect(await w.newest()).toEqual(first);
    w.node.state.down = false;
    w.clock.time += 1_000;
    expect(lamportsOf(await w.trades.before(TOKEN, first!.older!))).toEqual(
      down(35, 11)
    );
  });

  test("after an older page's read failed, a clock that was set back doesn't keep the node unasked", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.node.state.down = true;
    expect(await w.trades.before(TOKEN, first!.older!)).toMatchObject({
      stale: true,
    });
    w.node.state.down = false;
    w.clock.time -= 86_400_000;
    expect(lamportsOf(await w.trades.before(TOKEN, first!.older!))).toEqual(
      down(35, 11)
    );
    expect(errors).toEqual(["[trades] unreadable"]);
  });

  test("an older page whose read fails halfway keeps what it read", async () => {
    const w = world({ readTimeoutMs: 20 });
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.node.took();
    // The list and ten transactions, then the node hangs.
    w.node.state.hangsFrom = 26 + 11;
    const short = await w.trades.before(TOKEN, first!.older!);
    expect(lamportsOf(short)).toEqual(down(35, 26));
    expect(short).toMatchObject({ stale: true });
    expect(short!.older).not.toBeNull();
    w.node.release();
    await ended();
    w.clock.time += TRADES_REFRESH_MS;
    w.node.took();
    expect(lamportsOf(await w.trades.before(TOKEN, first!.older!))).toEqual(
      down(35, 11)
    );
    // The eleventh came back after all, and is kept.
    expect(w.node.calls.fetched).toEqual(down(24, 11).map(signatureOf));
  });

  test("a node that lags behind what was read: nothing is taken back", async () => {
    const w = world();
    for (const n of down(10, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const read = await w.newest();
    expect(lamportsOf(read)).toEqual(down(10, 1));
    // Another node answers, three transactions behind; then one with nothing.
    for (const lag of [3, 10]) {
      w.node.state.lag = lag;
      w.clock.time += TRADES_REFRESH_MS;
      expect(lamportsOf(await w.newest(BigInt(lag)))).toEqual(down(10, 1));
    }
    expect(errors).toEqual([]);
    // And the first again, with something new.
    w.node.state.lag = 0;
    w.node.add(POOL, tradeAt(11));
    w.clock.time += TRADES_REFRESH_MS;
    w.node.took();
    expect(lamportsOf(await w.newest(4n))).toEqual(down(11, 1));
    expect(w.node.took()).toEqual({ lists: 1, fetched: 1 });
  });

  test("a list that goes in circles is no list", async () => {
    const w = world();
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    w.node.state.circles = true;
    expect(await w.trades.before(TOKEN, first!.older!)).toMatchObject({
      trades: [],
      older: first!.older,
      stale: true,
    });
    expect(errors).toEqual(["[trades] unreadable"]);
  });

  test("nothing rejects, whatever the node does", async () => {
    const w = world({ readTimeoutMs: 20 });
    for (const n of down(60, 1).reverse()) w.node.add(POOL, tradeAt(n));
    const first = await w.newest();
    const broken: PoolTradesHistory = {
      signatures() {
        throw new Error(`thrown at once: ${SECRET_RPC_URL}`);
      },
      transaction() {
        throw new Error(`thrown at once: ${SECRET_RPC_URL}`);
      },
    };
    const trades = createPoolTrades({ history: broken, now: () => NOW });
    expect(await trades.newest({ ...TOKEN, moved: 0n })).toBeNull();
    expect(await trades.before(TOKEN, first!.older!)).toBeNull();
    // A node that answers with something that is no list.
    const odd = createPoolTrades({
      history: {
        signatures: async () => null as never,
        transaction: async () => ({}) as never,
      },
      now: () => NOW,
    });
    expect(await odd.newest({ ...TOKEN, moved: 0n })).toBeNull();
    expect(errors).toEqual(["[trades] unreadable", "[trades] unreadable"]);
  });
});

describe("lists made at random, asked for at random", () => {
  /** A generator of numbers from 0 up to 1 that gives the same ones for the same seed (mulberry32). */
  function random(seed: number) {
    let state = seed >>> 0;
    return () => {
      state = (state + 0x6d2b79f5) >>> 0;
      let mixed = Math.imul(state ^ (state >>> 15), state | 1);
      mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
    };
  }

  /** A trade as the chain has it: its transaction and its place in it. */
  const named = (trade: PoolTrade) => `${trade.signature}:${trade.ordinal}`;

  /**
   * One pool whose list grows by trades, transactions with several trades,
   * transactions without any and failed ones, read through a node that at
   * times is down, lags, or gives short pages. Whatever is served has to
   * be a piece of the pool's trades as they are, without a gap; a page
   * behind a cursor has to begin right behind it; nothing is fetched
   * twice; and no request sets off more than one read's worth.
   */
  async function scenario(seed: number) {
    const next = random(seed);
    const pick = (most: number) => Math.floor(next() * most);
    const w = world();
    /** The pool's transactions, the oldest first, and how many of them landed. */
    const chain: WatchTransaction[] = [];
    let landed = 0;
    /** The pool's trades as they are, the newest first, and how many each transaction holds. */
    const all: string[] = [];
    const held = new Map<string, number>();
    function grow(count: number) {
      for (let more = 0; more < count; more++) {
        const n = chain.length + 1;
        const kind = next();
        // How many trades it holds: one, several, or none (a transaction
        // that only names the pool, or one that failed).
        const trades = kind < 0.55 ? 1 : kind < 0.65 ? 2 + pick(3) : 0;
        const transaction =
          trades === 1
            ? tradeAt(n)
            : trades > 1
              ? tradesAt(n, trades)
              : kind < 0.9
                ? namedAt(n)
                : failedAt(n);
        if (!transaction.failed) landed += 1;
        chain.push(transaction);
        w.node.add(POOL, transaction);
        held.set(transaction.signature, trades);
        // Its last trade is its newest.
        for (let place = 0; place < trades; place++)
          all.unshift(`${transaction.signature}:${place}`);
      }
    }
    /** Where among the pool's trades the ones behind a cursor begin. */
    function behind(cursor: string) {
      const [signature, place] = cursor.split(":");
      // Every trade of the transactions above it, and its own from `place` up.
      let above = 0;
      for (let at = chain.length - 1; chain[at].signature !== signature; at--)
        above += held.get(chain[at].signature)!;
      return above + held.get(signature)! - Number(place);
    }
    /** The cursors of the pages served since the newest was last read. */
    let cursors: string[] = [];
    let mark = 0n;
    /** Whether the last read of the newest failed, and when the node was last down. */
    let newestFailed = false;
    let downAt = -Infinity;
    grow(1 + pick(120));

    for (let step = 0; step < 60; step++) {
      // The world moves: time, new transactions, the caller's mark, the node.
      w.clock.time += pick(7_000);
      if (next() < 0.5) grow(pick(next() < 0.1 ? 90 : 6));
      if (next() < 0.8) mark = BigInt(landed);
      w.node.state.down = next() < 0.1;
      w.node.state.lag = next() < 0.1 ? pick(4) : 0;
      w.node.state.most = [Infinity, Infinity, 50, 7][pick(4)];
      const healthy = !w.node.state.down && w.node.state.lag === 0;
      if (w.node.state.down) downAt = w.clock.time;
      w.node.took();

      const older = cursors.length > 0 && next() < 0.6;
      const cursor = older ? cursors[pick(cursors.length)] : null;
      const page = cursor
        ? await w.trades.before(TOKEN, cursor)
        : await w.newest(mark);
      const read = w.node.calls.lists.some(({ before }) => before === null);
      const took = w.node.took();
      // One read at most: two lists, 40 transactions.
      expect(took.lists).toBeLessThanOrEqual(2);
      expect(took.fetched).toBeLessThanOrEqual(TRADES_MAX_FETCHED);
      if (!cursor && read) newestFailed = w.node.state.down;
      if (!page) {
        // Nothing to serve only before the first read that worked. A
        // cursor of a page served since the newest was read always leads
        // somewhere.
        expect(cursor).toBeNull();
        continue;
      }
      const names = page.trades.map(named);
      expect(names.length).toBeLessThanOrEqual(TRADES_PAGE);
      // A piece of the pool's trades, in order and without a gap…
      const from = cursor
        ? behind(cursor)
        : names.length > 0
          ? all.indexOf(names[0])
          : 0;
      expect(from).toBeGreaterThanOrEqual(0);
      expect(names).toEqual(all.slice(from, from + names.length));
      // …from the newest trade there is, where the newest was just read.
      if (!cursor && read && healthy && !page.stale) expect(from).toBe(0);
      if (page.older === null) {
        // Nothing behind it: these were the last.
        if (cursor || names.length > 0)
          expect(from + names.length).toBe(all.length);
      } else {
        // Its cursor leads on from where the page ended, or beyond
        // transactions without a trade.
        expect(behind(page.older)).toBe(from + names.length);
      }
      // A page that isn't full and isn't the last says that more may come.
      if (names.length < TRADES_PAGE && from + names.length < all.length)
        if (cursor || names.length > 0) expect(page.older).not.toBeNull();
      // Stale: the newest page for as long as its last read failed, an
      // older one only where a read of it failed just now.
      if (!cursor) expect(page.stale).toBe(newestFailed);
      else if (page.stale)
        expect(w.clock.time - downAt).toBeLessThan(TRADES_REFRESH_MS);
      // A read of the newest may start the list again: older cursors may
      // lead nowhere after it.
      if (!cursor && read) cursors = [];
      if (page.older !== null) cursors.push(page.older);
    }

    // With the node well again: every page from the newest to the last, and
    // the pool's trades are all there, each once.
    w.node.state.down = false;
    w.node.state.lag = 0;
    w.node.state.most = Infinity;
    w.clock.time += TRADES_REFRESH_MS;
    const first = await w.newest(BigInt(landed) + 1n);
    const pages = await w.pagesBehind(first!);
    const walked = [first!, ...pages].flatMap((page) => page.trades.map(named));
    expect(walked).toEqual(all);
    // Nothing was fetched twice, in all of it.
    expect(new Set(w.node.served).size).toBe(w.node.served.length);
    return chain.length;
  }

  test("150 of them: every page is a piece of the pool's trades without a gap, and no transaction is fetched twice", async () => {
    let entries = 0;
    for (let seed = 1; seed <= 150; seed++) entries += await scenario(seed);
    expect(entries).toBeGreaterThan(30_000);
  }, 60_000);
});
