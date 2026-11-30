import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import type { MarketAmount, MarketToken } from "../market/types";
import type { Position } from "../portfolio/positions";
import { youHoldByNumber } from "./holds";

const amount = (lamports: bigint): MarketAmount => ({
  usd: null,
  sol: "0",
  lamports: lamports.toString(),
});

const token = (number: number, priceSol: string): MarketToken => ({
  number,
  mint: `mint${number}`,
  pool: `pool${number}`,
  price: { usd: null, sol: priceSol },
  marketCap: amount(0n),
  trustedWith: amount(0n),
  pulls: 0,
  lastPullAt: null,
  restartPending: false,
  atMinimum: false,
  trend: null,
  launchedAt: 1_000,
  ownerConfirmed: true,
  presaleTokens: "1",
  connections: 1,
});

describe("what the viewer holds of each connection's token", () => {
  test("a live token at its value, a deposit at what was deposited, by token number", () => {
    const positions: Position[] = [
      {
        kind: "token",
        token: token(11, "0.000002"),
        amount: 5_000_000n,
        accounts: [],
        value: 10_000n,
      },
      {
        kind: "deposit",
        mint: "mint19" as Address,
        number: 19,
        lamports: 7_000_000n,
      },
      {
        kind: "deposit",
        mint: "mintX" as Address,
        number: null,
        lamports: 1n,
      },
    ];
    expect(youHoldByNumber(positions)).toEqual(
      new Map([
        [11, 10_000n],
        [19, 7_000_000n],
      ])
    );
  });

  test("nothing read yet is no answer; nothing held is an empty one", () => {
    expect(youHoldByNumber(null)).toBeNull();
    expect(youHoldByNumber([])).toEqual(new Map());
  });
});
