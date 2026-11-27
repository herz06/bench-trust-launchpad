import { beforeAll, describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getRefundPaidEventEncoder,
  getRefundWaitingEventEncoder,
} from "../../generated/bench";
import { findTicketAddress } from "../trusted-sale/ticket";
import {
  averagePriceLabel,
  loadSaleOutcome,
  outcomeSentence,
  SALE_OUTCOME_LISTED,
  SALE_OUTCOME_MOST_FETCHED,
  tokensWaitingSentence,
  waitingSentence,
  type SaleOutcome,
} from "./sale-outcome";
import {
  ACCOUNT,
  addressOf,
  BENCH_PAYER,
  createAccountRan,
  MINT,
  nodeOver,
  own,
  payoutRan,
  TestChain,
  tokensWaitingLine,
  WALLET,
  type PaidTicket,
} from "./test-history";

/**
 * sale-outcome.ts: a member's own outcome in a trusted sale, found through
 * their ticket's list on a made-up chain (test-history.ts), as a node would
 * answer it.
 */

let ticket: Address;
beforeAll(async () => {
  ticket = await findTicketAddress(MINT, WALLET);
});

/** Example A's small order: 10 SOL in, 8 SOL filled, 2 SOL back. */
const ORDER: PaidTicket = {
  wallet: WALLET,
  account: ACCOUNT,
  deposit: 10_000_000_000n,
  filled: 8_000_000_000n,
  tokens: 1_186_939_000_000n,
};
const SOMEONE: PaidTicket = {
  wallet: addressOf(3, 9),
  account: addressOf(4, 9),
  deposit: 60_000_000_000n,
  filled: 52_000_000_000n,
  tokens: 5_234_647_000_000n,
};

const DATA = "Program data: ";
const line = (bytes: ArrayLike<number>) =>
  DATA + Buffer.from(Uint8Array.from(bytes)).toString("base64");

/** Something the ticket's list holds besides the payout: a deposit, the reveal, a claim. */
function landOnTicket(chain: TestChain, logs: string[] = []): void {
  chain.land({
    payer: BENCH_PAYER,
    instructions: own({
      programAddress: BENCH_PROGRAM_ADDRESS,
      accounts: [ticket],
      data: new Uint8Array([1]),
    }),
    logs,
  });
}

/** A chain where the member deposited long before the launch, and the launch was at `launchedAt`. */
function chainWithDeposit(): { chain: TestChain; launchedAt: number } {
  const chain = new TestChain();
  landOnTicket(chain);
  // The launch, a day of slots later (the made-up chain's block time is its slot).
  chain.slot += 86_400n;
  const launchedAt = Number(1_794_400_000n + chain.slot);
  return { chain, launchedAt };
}

const read = (chain: TestChain, launchedAt: number, reader = nodeOver(chain)) =>
  loadSaleOutcome(reader, {
    programId: BENCH_PROGRAM_ADDRESS,
    mint: MINT,
    wallet: WALLET,
    launchedAt,
  });

describe("a member's own outcome in a trusted sale", () => {
  test("their payout's event: what the fill took, what came back, the tokens; found in their ticket's newest transactions, nothing older than the launch fetched", async () => {
    const { chain, launchedAt } = chainWithDeposit();
    chain.payout([SOMEONE, ORDER], { names: [ticket] });
    const reader = nodeOver(chain);
    expect(await read(chain, launchedAt, reader)).toEqual({
      deposit: 10_000_000_000n,
      filled: 8_000_000_000n,
      refund: 2_000_000_000n,
      tokens: 1_186_939_000_000n,
      refundWaits: false,
      tokensWait: false,
    });
    expect(reader.asked).toEqual([
      `list ${ticket} before=- until=- limit=${SALE_OUTCOME_LISTED}`,
      "tx #1",
    ]);
  });

  test("an order the fill bought whole, and one nobody revealed (all of it back, no tokens)", async () => {
    const whole = chainWithDeposit();
    whole.chain.payout([{ ...ORDER, filled: ORDER.deposit }], {
      names: [ticket],
    });
    expect(await read(whole.chain, whole.launchedAt)).toMatchObject({
      filled: 10_000_000_000n,
      refund: 0n,
    });
    const unrevealed = chainWithDeposit();
    unrevealed.chain.payout([{ ...ORDER, filled: 0n, tokens: 0n }], {
      names: [ticket],
    });
    expect(await read(unrevealed.chain, unrevealed.launchedAt)).toEqual({
      deposit: 10_000_000_000n,
      filled: 0n,
      refund: 10_000_000_000n,
      tokens: 0n,
      refundWaits: false,
      tokensWait: false,
    });
  });

  test("an event from before the fill (devnet's older launches): the whole deposit bought, nothing came back", async () => {
    const { chain, launchedAt } = chainWithDeposit();
    chain.payout([{ ...ORDER, beforeTheFill: true }], { names: [ticket] });
    expect(await read(chain, launchedAt)).toEqual({
      deposit: 10_000_000_000n,
      filled: 10_000_000_000n,
      refund: 0n,
      tokens: 1_186_939_000_000n,
      refundWaits: false,
      tokensWait: false,
    });
  });

  test("a refund that waits is said to wait, until a newer claim pays it", async () => {
    const waiting = line(
      getRefundWaitingEventEncoder().encode({
        mint: MINT,
        depositor: WALLET,
        refund: 2_000_000_000n,
      })
    );
    const { logs } = payoutRan([ORDER]);
    const withWaiting = [...logs.slice(0, -2), waiting, ...logs.slice(-2)];
    const waits = chainWithDeposit();
    waits.chain.payout([ORDER], { names: [ticket], logs: withWaiting });
    expect(await read(waits.chain, waits.launchedAt)).toMatchObject({
      refund: 2_000_000_000n,
      refundWaits: true,
      tokensWait: false,
    });

    const claimed = chainWithDeposit();
    claimed.chain.payout([ORDER], { names: [ticket], logs: withWaiting });
    landOnTicket(claimed.chain, [
      `Program ${BENCH_PROGRAM_ADDRESS} invoke [1]`,
      line(
        getRefundPaidEventEncoder().encode({
          mint: MINT,
          depositor: WALLET,
          refund: 2_000_000_000n,
        })
      ),
      `Program ${BENCH_PROGRAM_ADDRESS} success`,
    ]);
    expect(await read(claimed.chain, claimed.launchedAt)).toMatchObject({
      refundWaits: false,
      tokensWait: false,
    });
    // Another member's refund, waiting or paid, isn't theirs.
    const others = chainWithDeposit();
    others.chain.payout([ORDER], {
      names: [ticket],
      logs: [
        ...logs.slice(0, -2),
        line(
          getRefundWaitingEventEncoder().encode({
            mint: MINT,
            depositor: SOMEONE.wallet,
            refund: 1n,
          })
        ),
        ...logs.slice(-2),
      ],
    });
    expect(await read(others.chain, others.launchedAt)).toMatchObject({
      refundWaits: false,
      tokensWait: false,
    });
  });

  test("nothing since the launch, another member's payout only, or another token's: no outcome", async () => {
    const before = chainWithDeposit();
    const reader = nodeOver(before.chain);
    expect(await read(before.chain, before.launchedAt, reader)).toBeNull();
    // Only the list was asked for: the deposit is older than the launch.
    expect(reader.asked).toHaveLength(1);

    const theirs = chainWithDeposit();
    theirs.chain.payout([SOMEONE], { names: [ticket] });
    expect(await read(theirs.chain, theirs.launchedAt)).toBeNull();

    const otherToken = chainWithDeposit();
    otherToken.chain.payout([ORDER], { names: [ticket] });
    expect(
      await loadSaleOutcome(nodeOver(otherToken.chain), {
        programId: BENCH_PROGRAM_ADDRESS,
        mint: addressOf(8, 8),
        wallet: WALLET,
        launchedAt: otherToken.launchedAt,
      })
    ).toBeNull();
  });

  test("within its bounds: failed transactions aren't fetched, and past the most fetched nothing is guessed", async () => {
    const { chain, launchedAt } = chainWithDeposit();
    chain.payout([ORDER], { names: [ticket] });
    for (let i = 0; i < SALE_OUTCOME_MOST_FETCHED; i++) landOnTicket(chain);
    const reader = nodeOver(chain);
    expect(await read(chain, launchedAt, reader)).toBeNull();
    expect(reader.asked.filter((one) => one.startsWith("tx"))).toHaveLength(
      SALE_OUTCOME_MOST_FETCHED
    );

    const failing = chainWithDeposit();
    failing.chain.payout([ORDER], { names: [ticket] });
    failing.chain.land({
      payer: BENCH_PAYER,
      instructions: own({
        programAddress: BENCH_PROGRAM_ADDRESS,
        accounts: [ticket],
        data: new Uint8Array([1]),
      }),
      failed: true,
    });
    const failingReader = nodeOver(failing.chain);
    expect(
      await read(failing.chain, failing.launchedAt, failingReader)
    ).toMatchObject({ filled: 8_000_000_000n });
    expect(failingReader.asked).toEqual([
      `list ${ticket} before=- until=- limit=${SALE_OUTCOME_LISTED}`,
      "tx #1",
    ]);
  });

  test("a payout the node doesn't serve, or whose logs are cut off before the member's event: no outcome", async () => {
    const unserved = chainWithDeposit();
    const signature = unserved.chain.payout([ORDER], { names: [ticket] });
    expect(
      await read(
        unserved.chain,
        unserved.launchedAt,
        nodeOver(unserved.chain, { unserved: new Set([signature]) })
      )
    ).toBeNull();
    const cut = chainWithDeposit();
    const { logs } = payoutRan([SOMEONE, ORDER]);
    cut.chain.payout([SOMEONE, ORDER], {
      names: [ticket],
      logs: [...logs.slice(0, logs.length - 4), "Log truncated"],
    });
    expect(await read(cut.chain, cut.launchedAt)).toBeNull();
  });

  test("a failed request fails the reading: it is asked again later", async () => {
    const { chain, launchedAt } = chainWithDeposit();
    chain.payout([ORDER], { names: [ticket] });
    await expect(
      read(
        chain,
        launchedAt,
        nodeOver(chain, {
          fails: (request) =>
            request.startsWith("tx") ? new Error("fetch failed") : undefined,
        })
      )
    ).rejects.toThrow("fetch failed");
  });
});

describe("the tokens' average price", () => {
  test("what the fill took over the tokens, per whole token: dollars at the rate, SOL without one", () => {
    // 8 SOL for 1,186,939 tokens: 0.00000674 SOL a token.
    expect(
      averagePriceLabel(
        { filled: 8_000_000_000n, tokens: 1_186_939_000_000n },
        null
      )
    ).toBe("0.00000674 SOL");
    // At $150 a SOL.
    expect(
      averagePriceLabel(
        { filled: 8_000_000_000n, tokens: 1_186_939_000_000n },
        150
      )
    ).toBe("$0.00101");
    expect(averagePriceLabel({ filled: 0n, tokens: 0n }, 150)).toBeNull();
  });
});

describe("what My Portfolio says of it", () => {
  const money = (lamports: bigint) => `${Number(lamports) / 1e9} SOL`;
  const outcome: SaleOutcome = {
    deposit: 10_000_000_000n,
    filled: 8_000_000_000n,
    refund: 2_000_000_000n,
    tokens: 1_186_939_000_000n,
    refundWaits: false,
    tokensWait: false,
  };

  test("what bought how many tokens, at what average price, and what came back", () => {
    expect(outcomeSentence(outcome, money, null)).toBe(
      "Trusted sale: 8 SOL bought 1,186,939 tokens, 0.00000674 SOL each on average. 2 SOL came back."
    );
    expect(
      outcomeSentence(
        { ...outcome, filled: outcome.deposit, refund: 0n },
        money,
        150
      )
    ).toBe(
      "Trusted sale: 10 SOL bought 1,186,939 tokens, $0.00126 each on average."
    );
  });

  test("a refund that waits, and an order that bought nothing", () => {
    expect(
      outcomeSentence({ ...outcome, refundWaits: true }, money, null)
    ).toBe(
      "Trusted sale: 8 SOL bought 1,186,939 tokens, 0.00000674 SOL each on average. 2 SOL comes back once your wallet can take it."
    );
    expect(
      outcomeSentence(
        { ...outcome, filled: 0n, tokens: 0n, refund: outcome.deposit },
        money,
        null
      )
    ).toBe("Trusted sale: nothing bought. 10 SOL came back.");
  });
});

describe("tokens that wait for the member (the second review's H-04)", () => {
  const WAITS = { ...ORDER, waits: true };

  test("a payout whose tokens waited says so, until a newer claim pays them", async () => {
    const waits = chainWithDeposit();
    waits.chain.payout([SOMEONE, WAITS], { names: [ticket] });
    expect(await read(waits.chain, waits.launchedAt)).toEqual({
      deposit: 10_000_000_000n,
      filled: 8_000_000_000n,
      refund: 2_000_000_000n,
      tokens: 1_186_939_000_000n,
      refundWaits: false,
      tokensWait: true,
    });

    // The member opens their account; the settle job's claim pays it.
    const claimed = chainWithDeposit();
    claimed.chain.payout([WAITS], { names: [ticket] });
    claimed.chain.land({
      payer: WALLET,
      instructions: own(createAccountRan(WALLET, ACCOUNT)),
      moves: [{ kind: "create", account: ACCOUNT, owner: WALLET }],
    });
    claimed.chain.claimTokens(WALLET, ACCOUNT, ORDER.tokens, { ticket });
    expect(await read(claimed.chain, claimed.launchedAt)).toMatchObject({
      tokens: 1_186_939_000_000n,
      tokensWait: false,
    });
  });

  test("another member's tokens waiting aren't theirs", async () => {
    const { logs } = payoutRan([ORDER]);
    const others = chainWithDeposit();
    others.chain.payout([ORDER], {
      names: [ticket],
      logs: [
        ...logs.slice(0, -2),
        tokensWaitingLine(SOMEONE.wallet, ORDER.tokens),
        ...logs.slice(-2),
      ],
    });
    expect(await read(others.chain, others.launchedAt)).toMatchObject({
      tokensWait: false,
    });
  });

  test("what the line says: why they wait, as the page sees the account, and what to do", () => {
    const money = (lamports: bigint) => `${Number(lamports) / 1e9} SOL`;
    const outcome: SaleOutcome = {
      deposit: 10_000_000_000n,
      filled: 8_000_000_000n,
      refund: 2_000_000_000n,
      tokens: 1_186_939_000_000n,
      refundWaits: false,
      tokensWait: true,
    };
    const head =
      "Trusted sale: 8 SOL bought 1,186,939 tokens, 0.00000674 SOL each on average.";
    expect(
      outcomeSentence(outcome, money, null, { reason: "no_account" })
    ).toBe(
      `${head} Your tokens are waiting: you have no account of this token yet. Open it, and they are paid to you automatically. 2 SOL came back.`
    );
    expect(tokensWaitingSentence("delegate")).toBe(
      "Your tokens are waiting: someone else may move tokens out of your account of this token. Revoke that, and they are paid to you automatically."
    );
    expect(tokensWaitingSentence("close_authority")).toBe(
      "Your tokens are waiting: someone else can close your account of this token. Your tokens will go to a new account of yours."
    );
    expect(tokensWaitingSentence("handed_away")).toBe(
      "Your tokens are waiting: your account of this token was handed to another wallet. Your tokens will go to a new account of yours."
    );
    expect(tokensWaitingSentence("wallet_not_system")).toBe(
      "Your tokens are waiting: your wallet was changed into another kind of account, and Bench can't pay tokens into it while it is one."
    );
    expect(tokensWaitingSentence("clear")).toBe(
      "Your tokens are waiting: your account of this token can take them now, and they are paid to you automatically."
    );
    // Where the page can't tell why.
    expect(outcomeSentence(outcome, money, null)).toBe(
      `${head} Your tokens are waiting: they are paid to you automatically once your account of this token can take them. 2 SOL came back.`
    );
    // The ticket says they wait though the events read didn't: said all the same.
    expect(
      outcomeSentence({ ...outcome, tokensWait: false }, money, null, {
        reason: "delegate",
      })
    ).toContain("Revoke that");
    // Paid: nothing of it.
    expect(
      outcomeSentence({ ...outcome, tokensWait: false }, money, null)
    ).toBe(`${head} 2 SOL came back.`);
    // The ticket says nothing waits any more, though the events read a while
    // ago say they did (a claim that landed a moment ago): nothing of it.
    expect(outcomeSentence(outcome, money, null, null)).toBe(
      `${head} 2 SOL came back.`
    );
    // Without an outcome to say them with.
    expect(
      waitingSentence({ tokens: 1_186_939_000_000n, reason: "handed_away" })
    ).toBe(
      "Trusted sale: 1,186,939 tokens. Your tokens are waiting: your account of this token was handed to another wallet. Your tokens will go to a new account of yours."
    );
  });
});
