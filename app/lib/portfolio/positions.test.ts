import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { MarketToken } from "../market/types";
import type { HeldWaiting, Holdings } from "./holdings";
import {
  costOf,
  holdsToken,
  positionsOf,
  totalsOf,
  valueOf,
  worthOf,
  type PositionCost,
} from "./positions";

const MINT_A = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const MINT_B = "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck" as Address;
const MINT_C = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;
const MINT_D = "LzAzWJ7w3SDisopHxTmW9kPPWC8YhfDy4248eMs5zsK" as Address;
const ACCOUNT = "9XH54oF1ZvC9hBsi8DmiHPUTCJQmwS9TJ5423wj2USt" as Address;

const amount = (sol: string) => ({ usd: null, sol, lamports: "0" });

function token(number: number, mint: Address, priceSol: string): MarketToken {
  return {
    number,
    mint,
    pool: ACCOUNT,
    price: { usd: null, sol: priceSol },
    marketCap: amount("0"),
    trustedWith: amount("0"),
    launchedAt: 0,
    ownerConfirmed: true,
    presaleTokens: "0",
    connections: null,
    pulls: 0,
    lastPullAt: null,
    restartPending: false,
    atMinimum: false,
    trend: null,
  };
}

function holdings(fields: Partial<Holdings>): Holdings {
  return {
    lamports: fields.lamports ?? 0n,
    tokens: fields.tokens ?? new Map(),
    deposits: fields.deposits ?? new Map(),
    waiting: fields.waiting ?? new Map(),
    permissions: fields.permissions ?? [],
  };
}

describe("valueOf", () => {
  test("tokens at a price in SOL, in lamports, rounded down", () => {
    // 1 token (10^6 base units) at 0.000002381 SOL: 2,381 lamports.
    expect(valueOf(1_000_000n, "0.000002381")).toBe(2_381n);
    // 21,000,000 tokens at the same price: 50,001 SOL.
    expect(valueOf(21_000_000_000_000n, "0.000002381")).toBe(50_001_000_000n);
    // All 15 decimals count; what is below a lamport is dropped.
    expect(valueOf(1n, "0.000000000000001")).toBe(0n);
    expect(valueOf(1_000_000_000_000n, "0.000000000000001")).toBe(1n);
    expect(valueOf(3n, "1")).toBe(3_000n);
    expect(valueOf(0n, "123.5")).toBe(0n);
  });

  test("a price that isn't a decimal number of at most 15 decimals values nothing", () => {
    for (const price of [
      "",
      "1e-6",
      "-1",
      "0.0000000000000001",
      "1.",
      ".5",
      "NaN",
    ])
      expect(valueOf(1_000_000n, price)).toBeNull();
  });
});

describe("positionsOf", () => {
  test("the live tokens of the list the wallet holds, and every deposit, the largest first", () => {
    const positions = positionsOf(
      holdings({
        tokens: new Map([
          [MINT_A, { accounts: [ACCOUNT], amount: 2_000_000n }],
          // Held, but none of it.
          [MINT_B, { accounts: [ACCOUNT], amount: 0n }],
          // Not a live token of the list: not Bench's, or not listed yet.
          [MINT_D, { accounts: [ACCOUNT], amount: 5_000_000n }],
        ]),
        deposits: new Map([
          [MINT_C, { lamports: 3_000n, number: 18 }],
          [MINT_D, { lamports: 4_000n, number: null }],
        ]),
      }),
      [token(10, MINT_A, "0.001"), token(11, MINT_B, "0.001")]
    );
    expect(
      positions.map((one) =>
        one.kind === "token"
          ? ["token", one.token.number, one.amount, one.value]
          : ["deposit", one.number, one.lamports]
      )
    ).toEqual([
      // 2 tokens at 0.001 SOL.
      ["token", 10, 2_000_000n, 2_000_000n],
      ["deposit", null, 4_000n],
      ["deposit", 18, 3_000n],
    ]);
  });

  test("two worth the same: the lower number first, one without a number last", () => {
    const positions = positionsOf(
      holdings({
        tokens: new Map([
          [MINT_B, { accounts: [ACCOUNT], amount: 1_000_000n }],
          [MINT_A, { accounts: [ACCOUNT], amount: 1_000_000n }],
        ]),
        deposits: new Map([
          [MINT_D, { lamports: 1_000_000n, number: null }],
          [MINT_C, { lamports: 1_000_000n, number: 3 }],
        ]),
      }),
      // 1 token at 0.001 SOL: 1,000,000 lamports, as much as each deposit.
      [token(12, MINT_B, "0.001"), token(5, MINT_A, "0.001")]
    );
    expect(
      positions.map((one) =>
        one.kind === "token" ? one.token.number : one.number
      )
    ).toEqual([3, 5, 12, null]);
  });

  test("a token whose price can't be read is no position: nothing is valued at a made-up price", () => {
    expect(
      positionsOf(
        holdings({
          tokens: new Map([[MINT_A, { accounts: [ACCOUNT], amount: 1n }]]),
        }),
        [token(10, MINT_A, "1e-6")]
      )
    ).toEqual([]);
  });
});

describe("a sale's tokens that wait for the wallet (the second review's H-04)", () => {
  const waits: HeldWaiting = {
    tokens: 9_000_000n,
    refund: 0n,
    number: 10,
    tokenState: null,
    reason: "no_account",
  };

  test("go with the token's position, there even where the wallet holds none; neither its worth nor what it holds counts them", () => {
    const positions = positionsOf(
      holdings({
        tokens: new Map([
          [MINT_B, { accounts: [ACCOUNT], amount: 1_000_000n }],
        ]),
        waiting: new Map<Address, HeldWaiting>([
          [MINT_A, waits],
          [MINT_B, { ...waits, number: 11, reason: "delegate" }],
          // Not a live token of the list: no position.
          [MINT_D, waits],
        ]),
      }),
      [token(10, MINT_A, "0.001"), token(11, MINT_B, "0.001")]
    );
    expect(
      positions.map((one) =>
        one.kind === "token"
          ? [one.token.number, one.amount, one.value, one.waiting?.reason]
          : null
      )
    ).toEqual([
      [11, 1_000_000n, 1_000_000n, "delegate"],
      [10, 0n, 0n, "no_account"],
    ]);
    const nothingHeld = positions[1];
    expect(nothingHeld.kind === "token" && nothingHeld.accounts).toEqual([]);
    expect(totalsOf(positions, null).value).toBe(1_000_000n);
  });

  test("a held token without tokens waiting has no waiting at all", () => {
    const [position] = positionsOf(
      holdings({
        tokens: new Map([[MINT_A, { accounts: [ACCOUNT], amount: 1n }]]),
      }),
      [token(10, MINT_A, "1")]
    );
    expect(position.kind === "token" && "waiting" in position).toBe(false);
  });
});

describe("totalsOf", () => {
  const positions = positionsOf(
    holdings({
      tokens: new Map([
        [MINT_A, { accounts: [ACCOUNT], amount: 1_000_000n }],
        [MINT_B, { accounts: [ACCOUNT], amount: 2_000_000n }],
      ]),
      deposits: new Map([[MINT_C, { lamports: 500n, number: 20 }]]),
    }),
    [token(1, MINT_A, "0.000001"), token(2, MINT_B, "0.000002")]
  );
  // Worth: 1,000 + 4,000 + the deposit's 500.

  test("worth, cost and profit or loss over every position, a deposit counting what was deposited", () => {
    const costs = new Map<Address, PositionCost>([
      [MINT_A, { invested: 1_500n, received: false }],
      [MINT_B, { invested: 3_000n, received: true }],
    ]);
    expect(totalsOf(positions, costs)).toEqual({
      count: 3,
      value: 5_500n,
      invested: 5_000n,
      pnl: 500n,
      received: true,
    });
    expect(positions.map(worthOf)).toEqual([4_000n, 1_000n, 500n]);
    expect(positions.map((one) => costOf(one, costs))).toEqual([
      { invested: 3_000n, received: true },
      { invested: 1_500n, received: false },
      { invested: 500n, received: false },
    ]);
  });

  test("a loss is negative", () => {
    const costs = new Map<Address, PositionCost>([
      [MINT_A, { invested: 9_000n, received: false }],
      [MINT_B, { invested: 9_000n, received: false }],
    ]);
    expect(totalsOf(positions, costs).pnl).toBe(5_500n - 18_500n);
  });

  test("while any token's cost isn't known or can't be told, neither are the cost and the profit: never guessed", () => {
    const one = new Map<Address, PositionCost>([
      [MINT_A, { invested: 1_500n, received: false }],
    ]);
    const unknown = new Map<Address, PositionCost>([
      [MINT_A, { invested: 1_500n, received: false }],
      [MINT_B, { invested: null, received: false }],
    ]);
    for (const costs of [null, one, unknown]) {
      const totals = totalsOf(positions, costs);
      expect(totals.value).toBe(5_500n);
      expect(totals.invested).toBeNull();
      expect(totals.pnl).toBeNull();
    }
  });

  test("no positions: nothing worth, nothing cost", () => {
    expect(totalsOf([], null)).toEqual({
      count: 0,
      value: 0n,
      invested: 0n,
      pnl: 0n,
      received: false,
    });
  });
});

describe("holdsToken", () => {
  test("only where the wallet holds more than nothing of the mint", () => {
    const held = holdings({
      tokens: new Map([
        [MINT_A, { accounts: [ACCOUNT], amount: 1n }],
        [MINT_B, { accounts: [ACCOUNT], amount: 0n }],
      ]),
    });
    expect(holdsToken(held, MINT_A)).toBe(true);
    expect(holdsToken(held, MINT_B)).toBe(false);
    expect(holdsToken(held, MINT_C)).toBe(false);
  });
});
