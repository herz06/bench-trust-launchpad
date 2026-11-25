import { describe, expect, test } from "bun:test";
import {
  createNoopSigner,
  type Address,
  type Instruction,
  type Signature,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS } from "@solana-program/token";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { payoutVaultsOf } from "../chain/payouts";
import {
  benchDlmmRan,
  dlmmEventRan,
  dlmmSwapRan,
  EVENT_TAG,
} from "../chain/test-dlmm-swaps";
import {
  toChainTransaction,
  type ChainTransaction,
  type RpcTransaction,
  type WatchInstruction,
} from "../chain/transactions";
import { getDlmmSwapInstruction } from "../dlmm/swap";
import tt12 from "../server/test-fixtures/pool-trades/tt12.json";
import tt15 from "../server/test-fixtures/pool-trades/tt15.json";
import {
  RECORDED_TRADES,
  recordedBenchPool,
  recordedToken,
} from "../trade/test-dlmm-pools";
import {
  applyEffect,
  costOf,
  effectOf,
  NOTHING_HELD,
  replayCost,
  UNTOLD,
  type CostEffect,
  type CostState,
  type CostSubject,
} from "./cost";
import {
  ACCOUNT,
  addressOf,
  BENCH_PAYER,
  benchSwapRan,
  createAccountRan,
  DAMM,
  dlmmSwapOf,
  MINT,
  OTHER_MINT,
  OTHER_POOL,
  own,
  paidOutLine,
  payoutRan,
  PAYOUT_VAULT,
  POOL,
  RESERVE,
  SECOND_ACCOUNT,
  STRANGER,
  STRANGERS_ACCOUNT,
  TestChain,
  tradeTop,
  transferRan,
  WALLET,
  type PaidTicket,
} from "./test-history";

/**
 * cost.ts: what the tokens a wallet holds cost it, replayed from its
 * history. On a made-up chain whose transactions carry the real bytes:
 * DLMM Pro's swaps by its interface file, Bench's payout and its `PaidOut`
 * event, the Token program's transfers. And on what is DAMM v2's own until
 * DAMM v2 leaves the app: transactions recorded from devnet on DAMM v2 (TT
 * 12's member and TT 15's outsider, each a buy and a part sold), its older
 * `swap`, and Bench's own swaps there.
 */

// ---------------------------------------------------------------- recorded transactions

type Recorded = {
  mint: string;
  pool: string;
  transactions: Record<
    string,
    {
      slot: number;
      blockTime: number | null;
      meta: unknown;
      transaction: unknown;
    }
  >;
};

/** The one recorded transaction whose signature begins with `start`, in the browser's form. */
function recorded(file: Recorded, start: string): ChainTransaction {
  const found = Object.entries(file.transactions).filter(([signature]) =>
    signature.startsWith(start)
  );
  if (found.length !== 1) throw new Error(`Not one transaction: ${start}`);
  const [[signature, transaction]] = found;
  return toChainTransaction(signature as Signature, {
    slot: BigInt(transaction.slot),
    blockTime:
      transaction.blockTime === null ? null : BigInt(transaction.blockTime),
    meta: transaction.meta as RpcTransaction["meta"],
    transaction: transaction.transaction as RpcTransaction["transaction"],
  });
}

/** A recorded token's subject for `wallet` and its accounts, on devnet's program. */
async function recordedSubject(
  file: Recorded,
  wallet: string,
  accounts: string[]
): Promise<CostSubject> {
  const mint = file.mint as Address;
  return {
    wallet: wallet as Address,
    mint,
    pool: file.pool as Address,
    programId: BENCH_PROGRAM_ADDRESS,
    payoutVault: (await payoutVaultsOf(mint)).payoutVault,
    accounts: accounts as Address[],
  };
}

describe("on recorded transactions", () => {
  test("TT 12's member bought 203,792,284,108 for 0.5 SOL and sold 42,000,000,000: the rest cost their share of the 0.5 SOL, rounded down", async () => {
    // docs/docs-index.md, step 8, the staged case.
    const subject = await recordedSubject(
      tt12,
      "4SbpTqyNyZoM47Z9P8Ci7nqALEqvEybWhAvPPZE2rNFk",
      ["NpsqaQoEvbKGTZBLfhhZmXEwPbB1ddDTzwENumJsSkr"]
    );
    const buy = recorded(tt12, "58HioFL3");
    const sale = recorded(tt12, "2tkLBMoC");
    expect(effectOf(buy, subject)!.steps).toEqual([
      { kind: "buy", tokens: 203_792_284_108n, lamports: 500_000_000n },
    ]);
    expect(effectOf(sale, subject)!.steps).toEqual([
      { kind: "sale", tokens: 42_000_000_000n },
    ]);
    // 500,000,000 × 161,792,284,108 / 203,792,284,108 = 396,953,900.43…
    expect(replayCost([buy, sale], subject, 161_792_284_108n)).toEqual({
      invested: 396_953_900n,
      received: false,
    });
    // After the buy alone, all of the 0.5 SOL.
    expect(replayCost([buy], subject, 203_792_284_108n)).toEqual({
      invested: 500_000_000n,
      received: false,
    });
  });

  test("TT 15's outsider bought for 0.5 SOL and sold 4,086,467,893,103 of 10,118,909,588,656", async () => {
    const subject = await recordedSubject(
      tt15,
      "6TuFWn5ctc8ktyniCurkn54KvbLTHQAJ7WxYvGuKSw9D",
      ["BWSbRbXEZNevaQzjHrD4rwsCG1izJzvuDWq7JHmsU4Q5"]
    );
    const history = [recorded(tt15, "3WJcFeun"), recorded(tt15, "3P3qPpCS")];
    // The account's address as the recorded transactions name it.
    const account = history[0].accountKeys.find((key) =>
      key.startsWith("BWSbRbXE")
    )!;
    const withAccount = { ...subject, accounts: [account] };
    expect(replayCost(history, withAccount, 6_032_441_695_553n)).toEqual({
      invested: 298_077_655n,
      received: false,
    });
  });

  test("a recorded pull, read for the token's state that signed its price drop: the drop is Bench's own swap, no sale", async () => {
    // 3N39Hwnp, TT 15's first pull: the token's state (the payer of the
    // pull's swap) got its vault's tokens back from the pool, less what the
    // price drop sold. All of it is "in": nothing of it was the state's
    // own trade.
    const pull = recorded(tt15, "3N39Hwnp");
    const vault = pull.accountKeys.find((key) => key.startsWith("3VXXeZES"))!;
    const state = pull.postTokenBalances!.find(
      ({ accountIndex }) => pull.accountKeys[accountIndex] === vault
    )!.owner!;
    const subject = {
      ...(await recordedSubject(tt15, state, [])),
      accounts: [vault],
    };
    expect(effectOf(pull, subject)!.steps).toEqual([
      { kind: "in", tokens: 3_511_706_860_215n },
    ]);
  });
});

describe("on the record's trades on DLMM Pro", () => {
  /** An instruction with its accounts as addresses, as the node lists it. */
  const listedOf = (instruction: Instruction): WatchInstruction => ({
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

  test("the record's trader bought for 1, 1,000 and 10,000,000 lamports and sold half of what they held: the rest cost their share, rounded down", async () => {
    // The first four trades the program's own test made on `life`'s pool
    // against mainnet's DLMM Pro build
    // (anchor/programs/bench/tests/fixtures/dlmm.vectors.json), one
    // trader's. Each lands as the swap the page builds, the two transfers,
    // and the event DLMM Pro emitted, its recorded bytes.
    const life = recordedToken("life");
    const subject: CostSubject = {
      wallet: WALLET,
      mint: life.mint,
      pool: life.pool,
      programId: BENCH_PROGRAM_ADDRESS,
      payoutVault: (await payoutVaultsOf(life.mint)).payoutVault,
      accounts: [ACCOUNT],
    };
    const chain = new TestChain();
    const reserve = chain.reserve(life.mint);
    const trades = [
      "one lamport, right after the launch",
      "1,000 lamports",
      "0.01 SOL",
      "half of what the trader holds",
    ].map((note) =>
      RECORDED_TRADES.find(
        (trade) => trade.token === "life" && trade.note === note
      )!
    );
    const signatures: Signature[] = [];
    for (const [at, trade] of trades.entries()) {
      const side = trade.side === "buy" ? "buy" : "sell";
      const lamports = BigInt(
        side === "buy" ? trade.amountIn : trade.amountOut!
      );
      const tokens = BigInt(side === "buy" ? trade.amountOut! : trade.amountIn);
      const swap = await getDlmmSwapInstruction(recordedBenchPool(trade), {
        trader: createNoopSigner(WALLET),
        side,
        amountIn: BigInt(trade.amountIn),
        minimumOut: 1n,
        referralAccount: null,
      });
      const [, paid, got] = dlmmSwapRan({
        side,
        lamports,
        tokens,
        trader: WALLET,
        account: ACCOUNT,
        pool: life.pool,
        mint: life.mint,
        reserveX: reserve,
      });
      signatures.push(
        chain.land({
          payer: WALLET,
          instructions: [
            {
              ran: listedOf(swap),
              called: [paid, got, dlmmEventRan(eventOf(trade.event!.bytes))],
            },
          ],
          moves: [
            ...(at === 0
              ? [
                  {
                    kind: "create" as const,
                    account: ACCOUNT,
                    owner: WALLET,
                    mint: life.mint,
                  },
                ]
              : []),
            side === "buy"
              ? { kind: "move", from: reserve, to: ACCOUNT, amount: tokens }
              : { kind: "move", from: ACCOUNT, to: reserve, amount: tokens },
          ],
        })
      );
    }
    const history = chain.history(ACCOUNT);
    const effectAt = (at: number) =>
      effectOf(
        history.find(({ signature }) => signature === signatures[at])!,
        subject
      );
    expect(effectAt(2)!.steps).toEqual([
      { kind: "buy", tokens: 2_027_799_262n, lamports: 10_000_000n },
    ]);
    expect(effectAt(3)!.steps).toEqual([
      { kind: "sale", tokens: 1_014_001_030n },
    ]);
    // The first buy brought nothing while nothing was held: it adds nothing.
    // 10,001,000 × 1,014,001,031 / 2,028,002,061 = 5,000,500.002…
    expect(chain.balance(ACCOUNT)).toBe(1_014_001_031n);
    expect(replayCost(history, subject, 1_014_001_031n)).toEqual({
      invested: 5_000_500n,
      received: false,
    });
    // After the three buys, all they cost.
    expect(replayCost(history.slice(0, 3), subject, 2_028_002_061n)).toEqual({
      invested: 10_001_000n,
      received: false,
    });
  });
});

// ---------------------------------------------------------------- a made-up chain

const SUBJECT: CostSubject = {
  wallet: WALLET,
  mint: MINT,
  pool: POOL,
  programId: BENCH_PROGRAM_ADDRESS,
  payoutVault: PAYOUT_VAULT,
  accounts: [ACCOUNT],
};

/** The wallet's cost of what `ACCOUNT` (and `accounts`) hold now, from the whole history of those accounts. */
function costNow(
  chain: TestChain,
  accounts: readonly Address[] = [ACCOUNT],
  subject: Partial<CostSubject> = {}
) {
  const amount = accounts.reduce(
    (sum, account) => sum + chain.balance(account),
    0n
  );
  return replayCost(
    chain.history(...accounts),
    { ...SUBJECT, accounts, ...subject },
    amount
  );
}

/** What one landed transaction did, for the wallet. */
const effect = (chain: TestChain, signature: Signature) =>
  effectOf(
    chain
      .history(ACCOUNT, SECOND_ACCOUNT, STRANGERS_ACCOUNT)
      .find((transaction) => transaction.signature === signature)!,
    SUBJECT
  );

/** A buy of `tokens` for `lamports` by the wallet into its account. */
const buy = (chain: TestChain, lamports: bigint, tokens: bigint) =>
  chain.buy({ trader: WALLET, account: ACCOUNT, lamports, tokens });
const sell = (
  chain: TestChain,
  tokens: bigint,
  lamports = tokens / 1_000n,
  close = false
) =>
  chain.sell({ trader: WALLET, account: ACCOUNT, lamports, tokens }, { close });
/** The wallet's ticket paid into its account. */
const TICKET: PaidTicket = {
  wallet: WALLET,
  account: ACCOUNT,
  deposit: 2_000_000_000n,
  tokens: 9_000_000_000_000n,
};

describe("a buy, a sale", () => {
  test("a buy: the tokens cost what was paid, the fee included", () => {
    const chain = new TestChain();
    buy(chain, 1_000_000_000n, 4_000_000_000_000n);
    expect(costNow(chain)).toEqual({
      invested: 1_000_000_000n,
      received: false,
    });
  });

  test("a buy creates the account: no account before is 0 before", () => {
    const chain = new TestChain();
    const signature = buy(chain, 7n, 11n);
    expect(effect(chain, signature)).toMatchObject({
      steps: [{ kind: "buy", tokens: 11n, lamports: 7n }],
    });
    expect(
      effect(chain, signature)!.accounts.find(
        ({ address }) => address === ACCOUNT
      )
    ).toEqual({ address: ACCOUNT, before: 0n, after: 11n });
  });

  test("two buys: the costs add up", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 4_000n);
    buy(chain, 3_000n, 2_000n);
    expect(costNow(chain)).toEqual({ invested: 4_000n, received: false });
  });

  test("a part sold: what stays costs its share, rounded down, whatever the sale brought", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 3_000n);
    sell(chain, 1_000n, 999_999n);
    // 1,000 × 2,000 / 3,000 = 666.67
    expect(costNow(chain)).toEqual({ invested: 666n, received: false });
  });

  test("the average cost: a sale after two buys at different prices takes the mean", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 1_000n);
    buy(chain, 3_000n, 1_000n);
    sell(chain, 1_000n);
    expect(costNow(chain)).toEqual({ invested: 2_000n, received: false });
  });

  test("sales one after the other each round down, and never below 0", () => {
    const chain = new TestChain();
    buy(chain, 10n, 7n);
    sell(chain, 1n); // 10 × 6 / 7 = 8.57
    sell(chain, 1n); // 8 × 5 / 6 = 6.67
    sell(chain, 1n); // 6 × 4 / 5 = 4.8
    expect(costNow(chain)).toEqual({ invested: 4n, received: false });
    sell(chain, 3n); // 4 × 1 / 4
    expect(costNow(chain)).toEqual({ invested: 1n, received: false });
  });

  test("everything sold and the account closed, then a buy into it again: only the new buy counts", () => {
    const chain = new TestChain();
    buy(chain, 1_000_000_000n, 5_000n);
    sell(chain, 5_000n, 1_200_000_000n, true);
    expect(chain.tokens.has(ACCOUNT)).toBe(false);
    expect(costNow(chain, [ACCOUNT])).toEqual({
      invested: 0n,
      received: false,
    });
    buy(chain, 300n, 70n);
    expect(costNow(chain)).toEqual({ invested: 300n, received: false });
  });

  test("everything sold: nothing invested, whatever was paid", () => {
    const chain = new TestChain();
    buy(chain, 999n, 10n);
    sell(chain, 10n);
    expect(costNow(chain)).toEqual({ invested: 0n, received: false });
  });

  test("a history whose first transaction is a sale: the account held tokens from before what was read", () => {
    const chain = new TestChain();
    buy(chain, 100n, 50n);
    const transactions = chain.history(ACCOUNT);
    sell(chain, 50n);
    const sale = chain.history(ACCOUNT).at(-1)!;
    expect(replayCost([sale], SUBJECT, 0n)).toEqual(UNTOLD);
    expect(replayCost([...transactions, sale], SUBJECT, 0n)).toEqual({
      invested: 0n,
      received: false,
    });
  });

  test("DAMM v2's older `swap` is a buy too", () => {
    const chain = new TestChain();
    chain.buy({
      trader: WALLET,
      account: ACCOUNT,
      lamports: 5n,
      tokens: 9n,
      instruction: "swap",
    });
    expect(costNow(chain)).toEqual({ invested: 5n, received: false });
  });

  test("several swaps in one transaction: each in the order it ran", () => {
    // Held: 100 for 100. A sale of 50, then a buy of 50 for 1,000: the
    // sale leaves at 1 a token. The other way round it would leave at the
    // new mean (1,100 / 150).
    const run = (order: "sale first" | "buy first") => {
      const chain = new TestChain();
      buy(chain, 100n, 100n);
      const swaps = [
        tradeTop({
          side: "sell",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 40n,
          tokens: 50n,
        }),
        tradeTop({
          side: "buy",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 1_000n,
          tokens: 50n,
        }),
      ];
      chain.land({
        payer: WALLET,
        instructions: order === "sale first" ? swaps : swaps.reverse(),
        moves: [
          { kind: "move", from: ACCOUNT, to: RESERVE, amount: 50n },
          { kind: "move", from: RESERVE, to: ACCOUNT, amount: 50n },
        ],
      });
      return costNow(chain);
    };
    expect(run("sale first")).toEqual({ invested: 1_050n, received: false });
    // 1,100 × 100 / 150 = 733.3
    expect(run("buy first")).toEqual({ invested: 733n, received: false });
  });
});

describe("a trusted sale's payout", () => {
  test("a payout: the tokens cost the deposit", () => {
    const chain = new TestChain();
    const signature = chain.payout([TICKET]);
    expect(effect(chain, signature)!.steps).toEqual([
      {
        kind: "payout",
        tokens: 9_000_000_000_000n,
        lamports: 2_000_000_000n,
      },
    ]);
    expect(costNow(chain)).toEqual({
      invested: 2_000_000_000n,
      received: false,
    });
  });

  test("a payout, then a buy and a part sold", () => {
    const chain = new TestChain();
    chain.payout([{ ...TICKET, deposit: 1_000n, tokens: 1_000n }]);
    buy(chain, 3_000n, 1_000n);
    sell(chain, 500n);
    // 4,000 × 1,500 / 2,000
    expect(costNow(chain)).toEqual({ invested: 3_000n, received: false });
  });

  test("a batch of eight: only the wallet's own ticket is the wallet's", () => {
    const chain = new TestChain();
    const others = Array.from({ length: 7 }, (_, n) => ({
      wallet: addressOf(10, n),
      account: addressOf(11, n),
      deposit: 1_000n + BigInt(n),
      tokens: 5_000n + BigInt(n),
    }));
    chain.payout([others[0], others[1], TICKET, ...others.slice(2)]);
    expect(costNow(chain)).toEqual({
      invested: 2_000_000_000n,
      received: false,
    });
  });

  test("a payout whose event can't be read, the logs cut off before it: can't be told", () => {
    const chain = new TestChain();
    const { logs } = (() => {
      const scratch = new TestChain();
      const signature = scratch.payout([TICKET]);
      return {
        logs: scratch.transactions.get(signature)!.meta!.logMessages!,
      };
    })();
    const cut = [...logs.slice(0, logs.length - 3), "Log truncated"];
    chain.payout([TICKET], { logs: cut });
    expect(costNow(chain)).toEqual(UNTOLD);
  });

  test("a payout with no logs at all: can't be told", () => {
    const chain = new TestChain();
    chain.payout([TICKET], { logs: null });
    expect(costNow(chain)).toEqual(UNTOLD);
  });

  test("an event that names other tokens than the transfer moved: can't be told", () => {
    const chain = new TestChain();
    chain.payout([TICKET], {
      logs: payoutLogs([{ ...TICKET, tokens: TICKET.tokens + 1n }]),
    });
    expect(costNow(chain)).toEqual(UNTOLD);
  });

  test("an event for the wallet without a transfer into its accounts, or a transfer without an event: can't be told", () => {
    // The transfer went into someone else's account; the event names the wallet.
    const chain = new TestChain();
    openAccount(chain);
    chain.payout([{ ...TICKET, account: STRANGERS_ACCOUNT }], {
      moves: [
        { kind: "create", account: STRANGERS_ACCOUNT, owner: STRANGER },
        {
          kind: "move",
          from: PAYOUT_VAULT,
          to: STRANGERS_ACCOUNT,
          amount: TICKET.tokens,
        },
      ],
      names: [ACCOUNT],
    });
    expect(costNow(chain)).toEqual(UNTOLD);
    // A transfer into the wallet's account, the event for someone else.
    const second = new TestChain();
    second.payout([TICKET], {
      logs: payoutLogs([{ ...TICKET, wallet: STRANGER }]),
    });
    expect(costNow(second)).toEqual(UNTOLD);
  });

  test("a payout into an account that the same transaction empties and closes: still a payout", () => {
    // Anyone may send a payout: here the wallet, which moves the tokens on
    // to its other account and closes the first in the same transaction.
    const chain = new TestChain();
    openAccount(chain);
    const { instructions, logs } = payoutRan([TICKET]);
    const [payout, ...transfers] = instructions;
    chain.land({
      payer: WALLET,
      instructions: [
        { ran: payout, called: transfers },
        ...own(
          createAccountRan(WALLET, SECOND_ACCOUNT),
          transferRan(ACCOUNT, SECOND_ACCOUNT, TICKET.tokens, WALLET)
        ),
      ],
      logs,
      moves: [
        {
          kind: "move",
          from: PAYOUT_VAULT,
          to: ACCOUNT,
          amount: TICKET.tokens,
        },
        { kind: "create", account: SECOND_ACCOUNT, owner: WALLET },
        {
          kind: "move",
          from: ACCOUNT,
          to: SECOND_ACCOUNT,
          amount: TICKET.tokens,
        },
        { kind: "close", account: ACCOUNT },
      ],
    });
    expect(costNow(chain, [ACCOUNT, SECOND_ACCOUNT])).toEqual({
      invested: 2_000_000_000n,
      received: false,
    });
  });

  test("a payout and a sale in one transaction: in the order they ran", () => {
    // Held 100 for 100. The payout (100 tokens for 1,000) ran first, then a
    // sale of 50: it leaves at the mean of all 200 (1,100 × 150 / 200).
    const chain = new TestChain();
    buy(chain, 100n, 100n);
    const { instructions, logs } = payoutRan([
      { ...TICKET, deposit: 1_000n, tokens: 100n },
    ]);
    const [payout, ...transfers] = instructions;
    chain.land({
      payer: WALLET,
      instructions: [
        { ran: payout, called: transfers },
        tradeTop({
          side: "sell",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 3n,
          tokens: 50n,
        }),
      ],
      logs,
      moves: [
        { kind: "move", from: PAYOUT_VAULT, to: ACCOUNT, amount: 100n },
        { kind: "move", from: ACCOUNT, to: RESERVE, amount: 50n },
      ],
    });
    expect(costNow(chain)).toEqual({ invested: 825n, received: false });
  });

  test("a payout and tokens leaving otherwise in one transaction: can't be told; tokens arriving otherwise beside it: both came in", () => {
    // Anyone may send a payout: here with a transfer of the wallet's in
    // the same transaction. Whether the 100 that left went before the
    // payout or after can't be told, and the average cost hangs on it.
    const paid = { ...TICKET, deposit: 1_000n, tokens: 100n };
    const run = (direction: "out" | "in") => {
      const chain = new TestChain();
      buy(chain, 100n, 100n);
      giveToStranger(chain, 100n);
      const { instructions, logs } = payoutRan([paid]);
      const [payout, ...transfers] = instructions;
      const [from, to] =
        direction === "out"
          ? [ACCOUNT, STRANGERS_ACCOUNT]
          : [STRANGERS_ACCOUNT, ACCOUNT];
      const signature = chain.land({
        payer: WALLET,
        instructions: [
          ...own(
            transferRan(from, to, 100n, direction === "out" ? WALLET : STRANGER)
          ),
          { ran: payout, called: transfers },
        ],
        logs,
        moves: [
          { kind: "move", from, to, amount: 100n },
          { kind: "move", from: PAYOUT_VAULT, to: ACCOUNT, amount: 100n },
        ],
      });
      return { effect: effect(chain, signature), cost: costNow(chain) };
    };
    expect(run("out")).toEqual({ effect: null, cost: UNTOLD });
    expect(run("in")).toEqual({
      effect: {
        steps: [
          { kind: "in", tokens: 100n },
          { kind: "payout", tokens: 100n, lamports: 1_000n },
        ],
        accounts: expect.any(Array),
      },
      cost: { invested: 1_100n, received: true },
    });
  });

  test("an event of the wallet's that paid 0 tokens moved nothing: nothing held cost anything from it", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    chain.payout([{ ...TICKET, tokens: 0n }]);
    expect(costNow(chain)).toEqual({ invested: 10n, received: false });
  });

  test("an event of another mint's payout, or of another depositor, is none of the wallet's", () => {
    const chain = new TestChain();
    chain.payout([TICKET], {
      logs: [
        ...payoutLogs([TICKET]),
        // Another payout of another token in the same transaction.
        ...payoutLogs([TICKET], OTHER_MINT),
      ],
    });
    expect(costNow(chain)).toEqual({
      invested: 2_000_000_000n,
      received: false,
    });
  });

  test("a look-alike event printed by another program doesn't count", () => {
    const chain = new TestChain();
    const other = addressOf(12, 1);
    chain.payout([TICKET], {
      logs: [
        `Program ${other} invoke [1]`,
        paidOutLine({ ...TICKET, deposit: 1n }),
        `Program ${other} success`,
        ...payoutLogs([TICKET]),
      ],
    });
    expect(costNow(chain)).toEqual({
      invested: 2_000_000_000n,
      received: false,
    });
  });

  test("only a transfer out of the mint's own payout vault is a payout", async () => {
    const chain = new TestChain();
    const signature = chain.payout([TICKET]);
    const { payoutVault } = await payoutVaultsOf(OTHER_MINT);
    // Read as another mint's vault: the event is left without its transfer.
    const [payout] = chain.history(ACCOUNT);
    expect(payout.signature).toBe(signature);
    expect(effectOf(payout, { ...SUBJECT, payoutVault })).toBeNull();
    // A transfer from anyone else's account is tokens that came in.
    const other = new TestChain();
    giveToStranger(other, 5n);
    other.transfer(STRANGERS_ACCOUNT, ACCOUNT, 5n, { create: WALLET });
    expect(costNow(other)).toEqual({ invested: 0n, received: true });
  });
});

describe("tokens that came or went otherwise", () => {
  test("tokens sent in from elsewhere cost nothing, and mark the position", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 100n);
    giveToStranger(chain, 300n);
    chain.transfer(STRANGERS_ACCOUNT, ACCOUNT, 300n);
    expect(costNow(chain)).toEqual({ invested: 1_000n, received: true });
  });

  test("tokens sent in first, then a buy: the buy's cost, and the mark", () => {
    const chain = new TestChain();
    giveToStranger(chain, 300n);
    chain.transfer(STRANGERS_ACCOUNT, ACCOUNT, 300n, { create: WALLET });
    buy(chain, 50n, 10n);
    expect(costNow(chain)).toEqual({ invested: 50n, received: true });
  });

  test("tokens sent out leave at the average cost, like a sale without proceeds", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 400n);
    giveToStranger(chain, 0n);
    chain.transfer(ACCOUNT, STRANGERS_ACCOUNT, 100n);
    expect(costNow(chain)).toEqual({ invested: 750n, received: false });
  });

  test("the mark goes once nothing is held: what comes after starts afresh", () => {
    const chain = new TestChain();
    giveToStranger(chain, 300n);
    chain.transfer(STRANGERS_ACCOUNT, ACCOUNT, 300n, { create: WALLET });
    sell(chain, 300n);
    buy(chain, 77n, 10n);
    expect(costNow(chain)).toEqual({ invested: 77n, received: false });
  });

  test("a swap of another pool brings tokens that cost nothing", () => {
    const chain = new TestChain();
    chain.buy({
      trader: WALLET,
      account: ACCOUNT,
      lamports: 1_000n,
      tokens: 10n,
      pool: OTHER_POOL,
    });
    expect(costNow(chain)).toEqual({ invested: 0n, received: true });
  });

  test("a swap another payer made into the wallet's account: the tokens cost the wallet nothing", () => {
    const chain = new TestChain();
    chain.buy({ trader: WALLET, account: ACCOUNT, lamports: 10n, tokens: 1n });
    chain.buy({
      trader: STRANGER,
      account: ACCOUNT,
      lamports: 900n,
      tokens: 9n,
    });
    expect(costNow(chain)).toEqual({ invested: 10n, received: true });
  });

  test("a buy for someone else's account: off the wallet's lists it changes nothing; on them it can't be told", () => {
    // The review's probe: holds 100 that cost 100, then pays 300 for 100
    // tokens that go to a stranger's account.
    const chain = new TestChain();
    buy(chain, 100n, 100n);
    giveToStranger(chain, 0n);
    // A transaction that doesn't name the wallet's account isn't on its
    // list: the replay never sees it, and what is held cost 100.
    chain.buy({
      trader: WALLET,
      account: STRANGERS_ACCOUNT,
      lamports: 300n,
      tokens: 100n,
    });
    expect(costNow(chain)).toEqual({ invested: 100n, received: false });
    // One that names it is on the list: the wallet bought, and what it
    // holds didn't move. Whether those tokens ever were the wallet's can't
    // be told, so nothing is guessed.
    const signature = chain.buy(
      {
        trader: WALLET,
        account: STRANGERS_ACCOUNT,
        lamports: 300n,
        tokens: 100n,
      },
      { names: [ACCOUNT] }
    );
    expect(effect(chain, signature)).toBeNull();
    expect(costNow(chain)).toEqual(UNTOLD);
  });

  test("a buy and tokens leaving otherwise in one transaction: can't be told", () => {
    // Bought 100 into its account and sent 40 away, or bought for someone
    // else and kept 60: the balances look the same.
    const chain = new TestChain();
    buy(chain, 50n, 50n);
    giveToStranger(chain, 0n);
    const signature = chain.land({
      payer: WALLET,
      instructions: [
        tradeTop({
          side: "buy",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 1_000n,
          tokens: 100n,
        }),
        ...own(transferRan(ACCOUNT, STRANGERS_ACCOUNT, 40n, WALLET)),
      ],
      moves: [
        { kind: "move", from: RESERVE, to: ACCOUNT, amount: 100n },
        { kind: "move", from: ACCOUNT, to: STRANGERS_ACCOUNT, amount: 40n },
      ],
    });
    expect(effect(chain, signature)).toBeNull();
    expect(costNow(chain)).toEqual(UNTOLD);
  });

  test("tokens that came in otherwise and a sale in one transaction: can't be told", () => {
    // A sale of tokens that never were the wallet's (as someone's delegate)
    // looks the same as tokens sent in and sold.
    const chain = new TestChain();
    buy(chain, 50n, 50n);
    giveToStranger(chain, 100n);
    const signature = chain.land({
      payer: WALLET,
      instructions: [
        ...own(transferRan(STRANGERS_ACCOUNT, ACCOUNT, 100n, STRANGER)),
        tradeTop({
          side: "sell",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 5n,
          tokens: 60n,
        }),
      ],
      moves: [
        { kind: "move", from: STRANGERS_ACCOUNT, to: ACCOUNT, amount: 100n },
        { kind: "move", from: ACCOUNT, to: RESERVE, amount: 60n },
      ],
    });
    expect(effect(chain, signature)).toBeNull();
    expect(costNow(chain)).toEqual(UNTOLD);
  });

  test("tokens that came in otherwise beside a buy, or left otherwise beside a sale: the same cost in any order", () => {
    // In beside a buy: 100 for 100 held, 50 bought for 900, 30 sent in.
    const arriving = new TestChain();
    buy(arriving, 100n, 100n);
    giveToStranger(arriving, 30n);
    const both = arriving.land({
      payer: WALLET,
      instructions: [
        tradeTop({
          side: "buy",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 900n,
          tokens: 50n,
        }),
        ...own(transferRan(STRANGERS_ACCOUNT, ACCOUNT, 30n, STRANGER)),
      ],
      moves: [
        { kind: "move", from: RESERVE, to: ACCOUNT, amount: 50n },
        { kind: "move", from: STRANGERS_ACCOUNT, to: ACCOUNT, amount: 30n },
      ],
    });
    expect(effect(arriving, both)!.steps).toEqual([
      { kind: "in", tokens: 30n },
      { kind: "buy", tokens: 50n, lamports: 900n },
    ]);
    expect(costNow(arriving)).toEqual({ invested: 1_000n, received: true });

    // Out beside a sale: 100 for 1,000 held, 20 sold, 30 sent away.
    const leaving = new TestChain();
    buy(leaving, 1_000n, 100n);
    giveToStranger(leaving, 0n);
    const sold = leaving.land({
      payer: WALLET,
      instructions: [
        ...own(transferRan(ACCOUNT, STRANGERS_ACCOUNT, 30n, WALLET)),
        tradeTop({
          side: "sell",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 5n,
          tokens: 20n,
        }),
      ],
      moves: [
        { kind: "move", from: ACCOUNT, to: STRANGERS_ACCOUNT, amount: 30n },
        { kind: "move", from: ACCOUNT, to: RESERVE, amount: 20n },
      ],
    });
    expect(effect(leaving, sold)!.steps).toEqual([
      { kind: "sale", tokens: 20n },
      { kind: "out", tokens: 30n },
    ]);
    // 1,000 × 80 / 100, then × 50 / 80.
    expect(costNow(leaving)).toEqual({ invested: 500n, received: false });
  });
});

describe("the wallet's own accounts", () => {
  test("tokens moved between two of the wallet's accounts change nothing", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 100n);
    const signature = chain.transfer(ACCOUNT, SECOND_ACCOUNT, 60n, {
      create: WALLET,
    });
    expect(effect(chain, signature)!.steps).toEqual([]);
    expect(costNow(chain, [ACCOUNT, SECOND_ACCOUNT])).toEqual({
      invested: 1_000n,
      received: false,
    });
  });

  test("tokens held in an account the page didn't read: the replay doesn't hold what the page read", () => {
    const chain = new TestChain();
    buy(chain, 1_000n, 100n);
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 60n, { create: WALLET });
    // The page read only ACCOUNT, which holds 40: the 60 are elsewhere.
    expect(
      replayCost(
        chain.history(ACCOUNT),
        { ...SUBJECT, accounts: [ACCOUNT] },
        40n
      )
    ).toEqual(UNTOLD);
    // And the page read both, but the replay sees the second's tokens only
    // where they moved: it holds them, and the page says so.
    expect(
      replayCost(
        chain.history(ACCOUNT),
        { ...SUBJECT, accounts: [ACCOUNT, SECOND_ACCOUNT] },
        100n
      )
    ).toEqual({ invested: 1_000n, received: false });
  });

  test("a token account handed to the wallet brings its tokens in; one handed away takes them out", () => {
    const chain = new TestChain();
    giveToStranger(chain, 500n);
    buy(chain, 1_000n, 100n);
    chain.handOver(STRANGERS_ACCOUNT, WALLET);
    expect(costNow(chain, [ACCOUNT, STRANGERS_ACCOUNT])).toEqual({
      invested: 1_000n,
      received: true,
    });
    chain.handOver(ACCOUNT, STRANGER);
    // 1,000 × 500 / 600
    expect(
      replayCost(
        chain.history(ACCOUNT, STRANGERS_ACCOUNT),
        { ...SUBJECT, accounts: [STRANGERS_ACCOUNT] },
        500n
      )
    ).toEqual({ invested: 833n, received: true });
  });

  test("what happened in an account before it was handed to the wallet was someone else's", () => {
    // The stranger sold 300 of their 500 before handing the account over:
    // that sale took nothing of the wallet's cost with it.
    const chain = new TestChain();
    buy(chain, 1_000n, 100n);
    giveToStranger(chain, 500n);
    chain.sell({
      trader: STRANGER,
      account: STRANGERS_ACCOUNT,
      lamports: 1n,
      tokens: 300n,
    });
    chain.handOver(STRANGERS_ACCOUNT, WALLET);
    expect(costNow(chain, [ACCOUNT, STRANGERS_ACCOUNT])).toEqual({
      invested: 1_000n,
      received: true,
    });
  });

  test("a transaction missing from one account's list and moving tokens between two of the wallet's: what each account held is held against the replay", () => {
    // The missing one sold the first account's 10 and bought 10 into the
    // second for 500: what the two hold together didn't change, what they
    // cost did. The next transaction names both, and gives it away.
    const chain = new TestChain();
    buy(chain, 100n, 10n);
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 0n, { create: WALLET });
    const missing = chain.land({
      payer: WALLET,
      instructions: [
        tradeTop({
          side: "sell",
          trader: WALLET,
          account: ACCOUNT,
          lamports: 90n,
          tokens: 10n,
        }),
        tradeTop({
          side: "buy",
          trader: WALLET,
          account: SECOND_ACCOUNT,
          lamports: 500n,
          tokens: 10n,
        }),
      ],
      moves: [
        { kind: "move", from: ACCOUNT, to: RESERVE, amount: 10n },
        {
          kind: "move",
          from: RESERVE,
          to: SECOND_ACCOUNT,
          amount: 10n,
        },
      ],
    });
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 0n);
    const both = [ACCOUNT, SECOND_ACCOUNT];
    const whole = chain.history(...both);
    expect(costNow(chain, both)).toEqual({ invested: 500n, received: false });
    expect(
      replayCost(
        whole.filter(({ signature }) => signature !== missing),
        { ...SUBJECT, accounts: both },
        10n
      )
    ).toEqual(UNTOLD);
  });

  test("an account the node lists twice among a transaction's accounts is one account", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const [transaction] = chain.history(ACCOUNT);
    expect(
      replayCost(
        [
          {
            ...transaction,
            accountKeys: [...transaction.accountKeys, ACCOUNT],
          },
        ],
        SUBJECT,
        10n
      )
    ).toEqual({ invested: 10n, received: false });
  });

  test("tokens of another mint in the wallet's accounts are none of this token's", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const other = addressOf(4, 9);
    chain.land({
      payer: WALLET,
      instructions: own(createAccountRan(WALLET, other)),
      moves: [
        { kind: "create", account: other, owner: WALLET, mint: OTHER_MINT },
      ],
      names: [ACCOUNT, TOKEN_PROGRAM_ADDRESS],
    });
    expect(costNow(chain)).toEqual({ invested: 10n, received: false });
  });

  test("where the node recorded no owner, the accounts the page read are the wallet's, and no others", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    chain.transfer(ACCOUNT, SECOND_ACCOUNT, 4n, { create: WALLET });
    const ownerless = chain.history(ACCOUNT).map((transaction) => ({
      ...transaction,
      preTokenBalances: transaction.preTokenBalances!.map((balance) => ({
        ...balance,
        owner: null,
      })),
      postTokenBalances: transaction.postTokenBalances!.map((balance) => ({
        ...balance,
        owner: null,
      })),
    }));
    expect(
      replayCost(
        ownerless,
        { ...SUBJECT, accounts: [ACCOUNT, SECOND_ACCOUNT] },
        10n
      )
    ).toEqual({ invested: 10n, received: false });
    // With only ACCOUNT read, the 4 that left it went elsewhere.
    expect(replayCost(ownerless, SUBJECT, 6n)).toEqual({
      invested: 6n,
      received: false,
    });
  });
});

describe("Bench's own swaps", () => {
  test("the launch's buy signed by the wallet's address is no buy: the tokens came in, at no cost", () => {
    // Nothing on the chain looks like this: only Bench's program signs for
    // a launch's payer. The rule is held all the same: tradesOf decides.
    const chain = new TestChain();
    const swap = {
      side: "buy" as const,
      account: ACCOUNT,
      lamports: 900n,
      tokens: 50n,
    };
    const moves = [
      { kind: "create" as const, account: ACCOUNT, owner: WALLET },
      {
        kind: "move" as const,
        from: DAMM.tokenVault,
        to: ACCOUNT,
        amount: 50n,
      },
    ];
    const [bench, ...called] = benchSwapRan("launch", WALLET, swap);
    chain.land({
      payer: WALLET,
      instructions: [{ ran: bench, called }],
      moves,
    });
    expect(costNow(chain)).toEqual({ invested: 0n, received: true });
    // The same buy under another program is the wallet's own.
    const other = new TestChain();
    other.land({
      payer: WALLET,
      instructions: [
        { ran: { ...bench, programAddress: addressOf(12, 2) }, called },
      ],
      moves,
    });
    expect(costNow(other)).toEqual({ invested: 900n, received: false });
  });

  test("a pull's price drop and a restart's sale signed with the wallet's address are no sales, and leave at the average cost all the same", () => {
    for (const kind of ["withdraw_all", "reseed"] as const) {
      const chain = new TestChain();
      buy(chain, 1_000n, 100n);
      const [bench, ...called] = benchSwapRan(kind, WALLET, {
        side: "sell",
        account: ACCOUNT,
        lamports: 3n,
        tokens: 50n,
      });
      const signature = chain.land({
        payer: BENCH_PAYER,
        instructions: [{ ran: bench, called }],
        moves: [
          { kind: "move", from: ACCOUNT, to: DAMM.tokenVault, amount: 50n },
        ],
      });
      expect(effect(chain, signature)!.steps).toEqual([
        { kind: "out", tokens: 50n },
      ]);
      expect(costNow(chain)).toEqual({ invested: 500n, received: false });
    }
  });

  test("Bench's own swaps in transactions that name the wallet's account and move nothing of it: nothing", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const [bench, ...called] = benchSwapRan("withdraw_all", addressOf(6, 1), {
      side: "sell",
      account: addressOf(6, 9),
      lamports: 3n,
      tokens: 50n,
    });
    chain.tokens.set(addressOf(6, 9), {
      mint: MINT,
      owner: addressOf(6, 1),
      amount: 50n,
    });
    const signature = chain.land({
      payer: BENCH_PAYER,
      instructions: [{ ran: bench, called }],
      moves: [
        {
          kind: "move",
          from: addressOf(6, 9),
          to: DAMM.tokenVault,
          amount: 50n,
        },
      ],
      names: [ACCOUNT],
    });
    expect(effect(chain, signature)!.steps).toEqual([]);
    expect(costNow(chain)).toEqual({ invested: 10n, received: false });
  });

  test("dlmm_launch's buy signed by the wallet's address is no buy: the tokens came in, at no cost", () => {
    // Nothing on the chain looks like this: only Bench's program signs for
    // a launch's payer. The rule is held all the same: the trades reader
    // decides, and it tells the swap that follows dlmm_launch as Bench's.
    const chain = new TestChain();
    const moves = [
      { kind: "create" as const, account: ACCOUNT, owner: WALLET },
      { kind: "move" as const, from: RESERVE, to: ACCOUNT, amount: 50n },
    ];
    const bench = benchDlmmRan("dlmm_launch", WALLET);
    const called = dlmmSwapOf({
      side: "buy",
      trader: WALLET,
      account: ACCOUNT,
      lamports: 900n,
      tokens: 50n,
    });
    chain.land({
      payer: WALLET,
      instructions: [{ ran: bench, called }],
      moves,
    });
    expect(costNow(chain)).toEqual({ invested: 0n, received: true });
    // The same buy under another program is the wallet's own.
    const other = new TestChain();
    other.land({
      payer: WALLET,
      instructions: [
        { ran: { ...bench, programAddress: addressOf(12, 2) }, called },
      ],
      moves,
    });
    expect(costNow(other)).toEqual({ invested: 900n, received: false });
  });

  test("dlmm_withdraw_all's sale signed with the wallet's address is no sale, and leaves at the average cost all the same", () => {
    // A pull on DLMM Pro sells into its own order; nothing restarts after
    // it, so a pull is DLMM Pro's one instruction of Bench's that sells.
    const chain = new TestChain();
    buy(chain, 1_000n, 100n);
    const signature = chain.land({
      payer: BENCH_PAYER,
      instructions: [
        {
          ran: benchDlmmRan("dlmm_withdraw_all", WALLET),
          called: dlmmSwapOf({
            side: "sell",
            trader: WALLET,
            account: ACCOUNT,
            lamports: 3n,
            tokens: 50n,
          }),
        },
      ],
      moves: [{ kind: "move", from: ACCOUNT, to: RESERVE, amount: 50n }],
    });
    expect(effect(chain, signature)!.steps).toEqual([
      { kind: "out", tokens: 50n },
    ]);
    expect(costNow(chain)).toEqual({ invested: 500n, received: false });
  });

  test("Bench's own swaps on DLMM Pro in transactions that name the wallet's account and move nothing of it: nothing", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    chain.tokens.set(addressOf(6, 9), {
      mint: MINT,
      owner: addressOf(6, 1),
      amount: 50n,
    });
    const signature = chain.land({
      payer: BENCH_PAYER,
      instructions: [
        {
          ran: benchDlmmRan("dlmm_withdraw_all", addressOf(6, 1)),
          called: dlmmSwapOf({
            side: "sell",
            trader: addressOf(6, 1),
            account: addressOf(6, 9),
            lamports: 3n,
            tokens: 50n,
          }),
        },
      ],
      moves: [
        { kind: "move", from: addressOf(6, 9), to: RESERVE, amount: 50n },
      ],
      names: [ACCOUNT],
    });
    expect(effect(chain, signature)!.steps).toEqual([]);
    expect(costNow(chain)).toEqual({ invested: 10n, received: false });
  });
});

describe("what changes nothing, and what can't be told", () => {
  test("a transaction that failed changes nothing, whatever ran in it", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const signature = chain.buy(
      { trader: WALLET, account: ACCOUNT, lamports: 99n, tokens: 99n },
      { failed: true }
    );
    expect(effect(chain, signature)).toEqual({ steps: [], accounts: [] });
    expect(costNow(chain)).toEqual({ invested: 10n, received: false });
  });

  test("a transaction that names no token program changes nothing, with or without balances", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const signature = chain.land({
      payer: STRANGER,
      instructions: own({
        programAddress: "11111111111111111111111111111111" as Address,
        accounts: [STRANGER, ACCOUNT],
        data: Uint8Array.of(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0),
      }),
    });
    expect(effect(chain, signature)).toEqual({ steps: [], accounts: [] });
    const [, sent] = chain.history(ACCOUNT);
    expect(
      effectOf(
        { ...sent, preTokenBalances: null, postTokenBalances: null },
        SUBJECT
      )
    ).toEqual({ steps: [], accounts: [] });
    expect(costNow(chain)).toEqual({ invested: 10n, received: false });
  });

  test("a transaction the node gave no instructions for can't be told", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const [transaction] = chain.history(ACCOUNT);
    expect(
      effectOf({ ...transaction, instructions: null }, SUBJECT)
    ).toBeNull();
    expect(
      replayCost([{ ...transaction, instructions: null }], SUBJECT, 10n)
    ).toEqual(UNTOLD);
  });

  test("a token program ran, and the node gave no balances: can't be told", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const [transaction] = chain.history(ACCOUNT);
    for (const missing of ["preTokenBalances", "postTokenBalances"] as const)
      expect(effectOf({ ...transaction, [missing]: null }, SUBJECT)).toBeNull();
  });

  test("a swap of the wallet's where no token program is named: what the node gave can't be so", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const [transaction] = chain.history(ACCOUNT);
    expect(
      effectOf(
        {
          ...transaction,
          accountKeys: transaction.accountKeys.map((key) =>
            key === TOKEN_PROGRAM_ADDRESS ? addressOf(13, 1) : key
          ),
        },
        SUBJECT
      )
    ).toBeNull();
  });

  test("a record that can't be told: an index the transaction doesn't have, an account twice, a record without its mint", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const [transaction] = chain.history(ACCOUNT);
    const post = transaction.postTokenBalances!;
    for (const broken of [
      [...post, { ...post[0], accountIndex: 99 }],
      [...post, post[0]],
      post.map((balance) => ({ ...balance, mint: null })),
      // Even where it is someone else's account: whose mint it is can't
      // be told, so neither can whether it is the wallet's.
      post.map((balance) =>
        transaction.accountKeys[balance.accountIndex] === ACCOUNT
          ? balance
          : { ...balance, mint: null }
      ),
    ])
      expect(
        effectOf({ ...transaction, postTokenBalances: broken }, SUBJECT)
      ).toBeNull();
    // The same transaction as the node gave it is the wallet's buy.
    expect(effectOf(transaction, SUBJECT)!.steps).toEqual([
      { kind: "buy", tokens: 10n, lamports: 10n },
    ]);
  });

  test("a transaction missing from what was read: the next one's account didn't hold what the replay says", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    buy(chain, 20n, 10n);
    buy(chain, 30n, 10n);
    const [first, , third] = chain.history(ACCOUNT);
    expect(replayCost([first, third], SUBJECT, 30n)).toEqual(UNTOLD);
    expect(replayCost([first, third], SUBJECT, 20n)).toEqual(UNTOLD);
    expect(costNow(chain)).toEqual({ invested: 60n, received: false });
  });

  test("a history that doesn't add up to what the accounts hold now: nothing is guessed", () => {
    const chain = new TestChain();
    buy(chain, 10n, 10n);
    const history = chain.history(ACCOUNT);
    expect(replayCost(history, SUBJECT, 11n)).toEqual(UNTOLD);
    expect(replayCost(history, SUBJECT, 9n)).toEqual(UNTOLD);
    expect(replayCost(history, SUBJECT, 10n)).toEqual({
      invested: 10n,
      received: false,
    });
  });

  test("where the history can't be told, nothing is said: no figure, and no mark", () => {
    expect(UNTOLD).toEqual({ invested: null, received: false });
  });

  test("no history and nothing held: nothing invested", () => {
    expect(replayCost([], SUBJECT, 0n)).toEqual({
      invested: 0n,
      received: false,
    });
    expect(replayCost([], SUBJECT, 1n)).toEqual(UNTOLD);
  });
});

describe("the replay's steps", () => {
  const state = (
    quantity: bigint,
    cost: bigint,
    received = false
  ): CostState => ({
    quantity,
    cost,
    received,
    held: quantity > 0n ? new Map([[ACCOUNT, quantity]]) : new Map(),
  });
  const step = (
    from: CostState,
    steps: CostEffect["steps"],
    after = from.quantity +
      steps.reduce(
        (sum, s) =>
          sum + (s.kind === "sale" || s.kind === "out" ? -s.tokens : s.tokens),
        0n
      )
  ) =>
    applyEffect(from, {
      steps,
      accounts: [{ address: ACCOUNT, before: from.quantity, after }],
    });

  test("a buy and a payout add their cost, tokens in add none and mark", () => {
    expect(
      step(NOTHING_HELD, [{ kind: "buy", tokens: 5n, lamports: 7n }])
    ).toEqual(state(5n, 7n));
    expect(
      step(NOTHING_HELD, [{ kind: "payout", tokens: 5n, lamports: 8n }])
    ).toEqual(state(5n, 8n));
    expect(step(state(5n, 7n), [{ kind: "in", tokens: 5n }])).toEqual(
      state(10n, 7n, true)
    );
  });

  test("a sale and tokens out leave at the average cost, rounded down for what stays", () => {
    expect(step(state(3n, 10n), [{ kind: "sale", tokens: 1n }])).toEqual(
      state(2n, 6n)
    );
    expect(step(state(3n, 10n), [{ kind: "out", tokens: 2n }])).toEqual(
      state(1n, 3n)
    );
    expect(step(state(3n, 10n, true), [{ kind: "sale", tokens: 3n }])).toEqual(
      state(0n, 0n)
    );
    expect(step(state(3n, 10n), [{ kind: "sale", tokens: 0n }])).toEqual(
      state(3n, 10n)
    );
  });

  test("a buy of nothing where nothing is held adds nothing; where something is, it adds to the cost", () => {
    expect(
      step(NOTHING_HELD, [{ kind: "buy", tokens: 0n, lamports: 7n }])
    ).toEqual(NOTHING_HELD);
    expect(
      step(state(1n, 1n), [{ kind: "buy", tokens: 0n, lamports: 7n }])
    ).toEqual(state(1n, 8n));
  });

  test("more out than held, or a step of fewer than no tokens, doesn't add up", () => {
    expect(step(state(3n, 10n), [{ kind: "sale", tokens: 4n }], 0n)).toBeNull();
    expect(step(state(3n, 10n), [{ kind: "out", tokens: 4n }], 0n)).toBeNull();
    expect(step(state(3n, 10n), [{ kind: "in", tokens: -1n }], 2n)).toBeNull();
  });

  test("a sale of more than is held, and as much bought back, in one transaction: doesn't add up, however it ends", () => {
    // A wallet selling someone else's tokens as their delegate, and buying
    // as many for them: its own account didn't move.
    expect(
      applyEffect(state(50n, 50n), {
        steps: [
          { kind: "sale", tokens: 100n },
          { kind: "buy", tokens: 100n, lamports: 300n },
        ],
        accounts: [{ address: ACCOUNT, before: 50n, after: 50n }],
      })
    ).toBeNull();
  });

  test("an account that held, before, another amount than the replay says", () => {
    expect(
      applyEffect(state(3n, 10n), {
        steps: [],
        accounts: [{ address: ACCOUNT, before: 2n, after: 2n }],
      })
    ).toBeNull();
    expect(
      applyEffect(state(3n, 10n), {
        steps: [],
        accounts: [{ address: SECOND_ACCOUNT, before: 1n, after: 1n }],
      })
    ).toBeNull();
  });

  test("steps that don't move what the accounts moved", () => {
    expect(
      applyEffect(state(3n, 10n), {
        steps: [{ kind: "in", tokens: 1n }],
        accounts: [{ address: ACCOUNT, before: 3n, after: 3n }],
      })
    ).toBeNull();
  });

  test("an account the transaction names and leaves alone stays as it was; one it empties goes", () => {
    const two: CostState = {
      quantity: 5n,
      cost: 5n,
      received: false,
      held: new Map([
        [ACCOUNT, 3n],
        [SECOND_ACCOUNT, 2n],
      ]),
    };
    expect(
      applyEffect(two, {
        steps: [],
        accounts: [
          { address: ACCOUNT, before: 3n, after: 5n },
          { address: SECOND_ACCOUNT, before: 2n, after: 0n },
        ],
      })
    ).toEqual({ ...two, held: new Map([[ACCOUNT, 5n]]) });
    // The state it started from is as it was.
    expect(two.held.get(SECOND_ACCOUNT)).toBe(2n);
  });

  test("what the tokens cost at the end: only where the replay holds what the page read, in the accounts it read", () => {
    expect(
      costOf(state(3n, 10n, true), { accounts: [ACCOUNT], amount: 3n })
    ).toEqual({ invested: 10n, received: true });
    expect(costOf(state(3n, 10n), { accounts: [ACCOUNT], amount: 4n })).toEqual(
      UNTOLD
    );
    expect(
      costOf(state(3n, 10n), { accounts: [SECOND_ACCOUNT], amount: 3n })
    ).toEqual(UNTOLD);
  });
});

// ---------------------------------------------------------------- helpers of these tests

/** Creates the wallet's account, empty. */
function openAccount(chain: TestChain) {
  chain.land({
    payer: WALLET,
    instructions: own(createAccountRan(WALLET, ACCOUNT)),
    moves: [{ kind: "create", account: ACCOUNT, owner: WALLET }],
  });
}

/** Gives the stranger an account holding `amount` (bought, as anyone does). */
function giveToStranger(chain: TestChain, amount: bigint) {
  chain.buy({
    trader: STRANGER,
    account: STRANGERS_ACCOUNT,
    lamports: amount,
    tokens: amount,
  });
}

/** A payout's logs for `tickets`, as Bench's program writes them. */
function payoutLogs(tickets: PaidTicket[], mint: Address = MINT): string[] {
  const scratch = new TestChain();
  const signature = scratch.payout(
    tickets.map((ticket) => ({ ...ticket, account: addressOf(14, 1) }))
  );
  const logs = scratch.transactions.get(signature)!.meta!.logMessages!;
  return mint === MINT
    ? [...logs]
    : logs.map((line) =>
        line.startsWith("Program data: ") ? paidOutLine(tickets[0], mint) : line
      );
}
