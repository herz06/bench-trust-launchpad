import { describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  rankWallets,
  type RankedToken,
  type TokenHolders,
} from "./leaderboard";

/** sqrt(price) = 1.0 in Q64.64: 1 lamport per base unit, so 0.001 SOL a token. */
const ONE = 1n << 64n;
/** sqrt(price) = 2.0: 4 lamports per base unit. */
const TWO = 2n << 64n;
const TOKEN = 1_000_000n;

const MINT_A = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const MINT_B = "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck" as Address;
const ALICE = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BOB = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const CAROL = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const DAN = "4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin" as Address;

const token = (
  number: number,
  mint: Address,
  sqrtPrice: bigint,
  trustedWithLamports = 0n
): RankedToken => ({ number, mint, sqrtPrice, trustedWithLamports });
const read = (holders: [Address, bigint][], cut = false): TokenHolders => ({
  holders: holders.map(([wallet, amount]) => ({ wallet, amount })),
  cut,
});

describe("rankWallets", () => {
  test("a wallet is worth its tokens at each token's price and its deposits, the most first", () => {
    const { rows, complete } = rankWallets({
      tokens: [token(10, MINT_A, ONE), token(11, MINT_B, TWO)],
      holders: new Map([
        // 3 tokens of A at 0.001 SOL: 3,000,000 lamports; 1 of B at 0.004: 4,000,000.
        [
          MINT_A,
          read([
            [ALICE, 3n * TOKEN],
            [BOB, 1n * TOKEN],
          ]),
        ],
        [MINT_B, read([[ALICE, 1n * TOKEN]])],
      ]),
      deposits: [
        { depositor: BOB, amount: 500_000n },
        { depositor: CAROL, amount: 9_000_000n },
        { depositor: CAROL, amount: 1_000_000n },
      ],
      owners: new Map(),
    });
    expect(complete).toBe(true);
    expect(
      rows.map(({ rank, wallet, lamports }) => [rank, wallet, lamports])
    ).toEqual([
      [1, CAROL, 10_000_000n],
      [2, ALICE, 7_000_000n],
      [3, BOB, 1_500_000n],
    ]);
  });

  test("a wallet worth nothing isn't listed: no tokens, an empty holding, a holding worth less than a lamport", () => {
    const { rows } = rankWallets({
      tokens: [token(10, MINT_A, ONE >> 20n)],
      holders: new Map([
        [
          MINT_A,
          read([
            [ALICE, 0n],
            [BOB, 1n],
          ]),
        ],
      ]),
      deposits: [{ depositor: CAROL, amount: 0n }],
      owners: new Map(),
    });
    expect(rows).toEqual([]);
  });

  test("two worth the same: by their address, so every server gives the same order", () => {
    const { rows } = rankWallets({
      tokens: [token(10, MINT_A, ONE)],
      holders: new Map([
        [
          MINT_A,
          read([
            [DAN, TOKEN],
            [BOB, TOKEN],
            [ALICE, TOKEN],
          ]),
        ],
      ]),
      deposits: [],
      owners: new Map(),
    });
    const order = [ALICE, BOB, DAN].sort();
    expect(rows.map(({ wallet }) => wallet)).toEqual(order);
    expect(rows.map(({ rank }) => rank)).toEqual([1, 2, 3]);
  });

  test("a wallet's TT number where it owns a token, and trusted with where that token is live; never anything else about it", () => {
    const { rows } = rankWallets({
      tokens: [token(10, MINT_A, ONE, 123_456n), token(11, MINT_B, ONE, 999n)],
      holders: new Map([
        [
          MINT_A,
          read([
            [ALICE, 3n * TOKEN],
            [BOB, 2n * TOKEN],
            [CAROL, TOKEN],
          ]),
        ],
        [MINT_B, read([])],
      ]),
      deposits: [],
      // Alice owns TT 10 (live); Bob owns TT 14 (in its sale); Carol owns none.
      owners: new Map([
        [ALICE, 10],
        [BOB, 14],
      ]),
    });
    expect(rows).toEqual([
      {
        rank: 1,
        wallet: ALICE,
        tt: 10,
        lamports: 3_000_000n,
        trustedWithLamports: 123_456n,
      },
      {
        rank: 2,
        wallet: BOB,
        tt: 14,
        lamports: 2_000_000n,
        trustedWithLamports: null,
      },
      {
        rank: 3,
        wallet: CAROL,
        tt: null,
        lamports: 1_000_000n,
        trustedWithLamports: null,
      },
    ]);
  });

  test("not complete where a live token's holders couldn't be read, or had more than were kept: the figures may be low, and it says so", () => {
    const tokens = [token(10, MINT_A, ONE), token(11, MINT_B, ONE)];
    const whole = rankWallets({
      tokens,
      holders: new Map([
        [MINT_A, read([[ALICE, TOKEN]])],
        [MINT_B, read([[BOB, TOKEN]])],
      ]),
      deposits: [],
      owners: new Map(),
    });
    expect(whole.complete).toBe(true);
    const missing = rankWallets({
      tokens,
      holders: new Map([[MINT_A, read([[ALICE, TOKEN]])]]),
      deposits: [],
      owners: new Map(),
    });
    expect(missing.complete).toBe(false);
    expect(missing.rows.map(({ wallet }) => wallet)).toEqual([ALICE]);
    const cut = rankWallets({
      tokens,
      holders: new Map([
        [MINT_A, read([[ALICE, TOKEN]], true)],
        [MINT_B, read([[BOB, TOKEN]])],
      ]),
      deposits: [],
      owners: new Map(),
    });
    expect(cut.complete).toBe(false);
  });

  test("holders of a token that isn't live count for nothing: only live tokens have a price", () => {
    const { rows } = rankWallets({
      tokens: [token(10, MINT_A, ONE)],
      holders: new Map([
        [MINT_A, read([[ALICE, TOKEN]])],
        [MINT_B, read([[BOB, 100n * TOKEN]])],
      ]),
      deposits: [],
      owners: new Map(),
    });
    expect(rows.map(({ wallet }) => wallet)).toEqual([ALICE]);
  });
});
