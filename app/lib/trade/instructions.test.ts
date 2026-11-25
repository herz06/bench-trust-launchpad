/**
 * What a trade needs around its swap, written out by hand: the member's
 * accounts, the System Program's transfer and what a trade costs, against
 * what the System, Token and Associated Token programs read. No network:
 *   bun test app/lib/trade
 *
 * That the program fills trades built this way exactly as quoted is
 * tests/dlmm-e2e/trade.e2e.test.ts, on a local chain.
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  createNoopSigner,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Instruction,
} from "@solana/kit";
import {
  findTraderAccounts,
  getTransferInstruction,
  TRADE_FEE_LAMPORTS,
  tradeCosts,
  type PoolRef,
} from "./instructions";
import { findReferralAccount } from "./referral";

// The programs and the fixed accounts a trade names.
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const WRAPPED_SOL = "So11111111111111111111111111111111111111112";

/** TT 10 on devnet, a retired token, and the pool its launch record names. */
const MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy";
const POOL = "HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC";
/**
 * A wallet standing in for a member's, and its two associated token
 * accounts: for TT 10 and for wrapped SOL. Worked out outside this code from
 * the Associated Token program's seeds (the wallet, the Token program, the
 * mint) and written down.
 */
const WALLET = "GBA9Vags2ze3QMNBL5FoomXwKmAqXmQfXuhmBr51uAC7";
const TOKENS = "5N6gK3AuxMZTpRhkyR5C3T2zWh5wYbsVf2sQC896G7yf";
const WSOL = "Fs1a9um1peDhM4ecrvHnn6d3NhCQMGgYZc3857mqkERp";
/** Devnet's treasury and its wrapped-SOL account, the referral account (referral.test.ts). */
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR";
const REFERRAL = "4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin";

const ref: PoolRef = { mint: address(MINT), pool: address(POOL) };
const trader = createNoopSigner(address(WALLET));

const hex = (bytes: ArrayLike<number>) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** An account as an instruction names it: its address and what the instruction may do with it. */
type Named = [address: string, role: string];
const writes = (account: string): Named => [account, "writes"];
const signsAndWrites = (account: string): Named => [account, "signs, writes"];

const ROLES: Record<AccountRole, string> = {
  [AccountRole.READONLY]: "reads",
  [AccountRole.WRITABLE]: "writes",
  [AccountRole.READONLY_SIGNER]: "signs",
  [AccountRole.WRITABLE_SIGNER]: "signs, writes",
};

/** An instruction as plain values, to hold against one written out by hand. */
const plain = (instruction: Instruction) => ({
  program: instruction.programAddress as string,
  accounts: (instruction.accounts ?? []).map((account): Named => [
    account.address,
    ROLES[account.role],
  ]),
  data: hex(instruction.data ?? []),
});

// ------------------------------------------- each instruction, by hand

describe("the accounts a trade runs between", () => {
  test("the member's own: their associated token accounts for the token and for wrapped SOL", async () => {
    expect(await findTraderAccounts(address(WALLET), ref.mint)).toEqual({
      tokens: address(TOKENS),
      wsol: address(WSOL),
    });
    // As the Associated Token program's own seeds give them.
    const bySeeds = async (mint: string) =>
      (
        await getProgramDerivedAddress({
          programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
          seeds: [WALLET, TOKEN_PROGRAM, mint].map((part) =>
            getAddressEncoder().encode(address(part))
          ),
        })
      )[0];
    expect(await bySeeds(MINT)).toBe(address(TOKENS));
    expect(await bySeeds(WRAPPED_SOL)).toBe(address(WSOL));
    // Another wallet has other accounts: the treasury's wrapped-SOL account
    // is the referral account.
    const treasurys = await findTraderAccounts(address(TREASURY), ref.mint);
    expect(treasurys.tokens).not.toBe(address(TOKENS));
    expect(treasurys.wsol).toBe(address(REFERRAL));
    expect(treasurys.wsol).toBe(await findReferralAccount(address(TREASURY)));
    // Another token (TT 18 on devnet) has its own account, and the wallet's
    // one wrapped-SOL account serves both.
    const other = await findTraderAccounts(
      address(WALLET),
      address("849cCUWpMxtXhBiBCpUfCg1jV8wcQ8ocoaBWDPvsR4y")
    );
    expect(other.tokens).not.toBe(address(TOKENS));
    expect(other.wsol).toBe(address(WSOL));
  });
});

describe("the System Program's transfer", () => {
  test("instruction 2 and the lamports, from a wallet that signs", () => {
    const instruction = getTransferInstruction({
      from: trader,
      to: address(TREASURY),
      lamports: 100_000n,
    });
    expect(plain(instruction)).toEqual({
      program: SYSTEM_PROGRAM,
      accounts: [signsAndWrites(WALLET), writes(TREASURY)],
      // The bytes pull/jito.test.ts pins for the same transfer.
      data: "02000000a086010000000000",
    });
    expect(instruction.accounts?.[0]).toMatchObject({ signer: trader });
  });
});

describe("tradeCosts", () => {
  /**
   * A token account's rent on devnet and on a surfnet today: 165 bytes and
   * the 128 of every account, at 5,080 lamports each. And at the older
   * 6,960 lamports a byte.
   */
  const RENT = 1_488_440n;
  const OLD_RENT = 2_039_280n;
  const costs = (
    side: "buy" | "sell",
    hasTokenAccount: boolean,
    hasWsolAccount: boolean,
    tokenAccountRent = RENT
  ) => tradeCosts({ side, hasTokenAccount, hasWsolAccount, tokenAccountRent });

  test("the fee is one signature's", () => {
    expect(TRADE_FEE_LAMPORTS).toBe(5_000n);
  });

  test("a first buy needs the fee and both accounts' rent, and gets the wrapped-SOL account's back", () => {
    expect(costs("buy", false, false)).toEqual({
      needed: 2_981_880n,
      returned: 1_488_440n,
    });
  });

  test("a later buy, and a sale, need the fee and the wrapped-SOL account's rent, which comes back", () => {
    expect(costs("buy", true, false)).toEqual({
      needed: 1_493_440n,
      returned: 1_488_440n,
    });
    expect(costs("sell", true, false)).toEqual({
      needed: 1_493_440n,
      returned: 1_488_440n,
    });
  });

  test("with a wrapped-SOL account already there, nothing is lent for it", () => {
    expect(costs("buy", true, true)).toEqual({ needed: 5_000n, returned: 0n });
    expect(costs("sell", true, true)).toEqual({ needed: 5_000n, returned: 0n });
    // The token account's rent of a first buy stays in that account.
    expect(costs("buy", false, true)).toEqual({
      needed: 1_493_440n,
      returned: 0n,
    });
  });

  test("a sale never pays for a token account", () => {
    expect(costs("sell", false, false)).toEqual(costs("sell", true, false));
    expect(costs("sell", false, true)).toEqual(costs("sell", true, true));
  });

  test("what a trade costs besides the trading: the fee, and the token account's rent the first time", () => {
    for (const side of ["buy", "sell"] as const)
      for (const hasTokenAccount of [false, true])
        for (const hasWsolAccount of [false, true]) {
          const { needed, returned } = costs(
            side,
            hasTokenAccount,
            hasWsolAccount
          );
          expect(needed - returned).toBe(
            side === "buy" && !hasTokenAccount ? 1_493_440n : 5_000n
          );
          expect(returned <= needed).toBe(true);
        }
  });

  test("a large trade's tip is needed on top, as network fee, and doesn't come back", () => {
    const tipped = (
      side: "buy" | "sell",
      hasTokenAccount: boolean,
      hasWsolAccount: boolean
    ) =>
      tradeCosts({
        side,
        hasTokenAccount,
        hasWsolAccount,
        tokenAccountRent: RENT,
        tipLamports: 90_000n,
      });
    for (const side of ["buy", "sell"] as const)
      for (const hasTokenAccount of [false, true])
        for (const hasWsolAccount of [false, true]) {
          const without = costs(side, hasTokenAccount, hasWsolAccount);
          expect(tipped(side, hasTokenAccount, hasWsolAccount)).toEqual({
            needed: without.needed + 90_000n,
            returned: without.returned,
          });
        }
    // None by default, and none for a tip of nothing.
    expect(
      tradeCosts({
        side: "buy",
        hasTokenAccount: true,
        hasWsolAccount: true,
        tokenAccountRent: RENT,
        tipLamports: 0n,
      })
    ).toEqual({ needed: 5_000n, returned: 0n });
  });

  test("follows the rent it is given", () => {
    expect(costs("buy", false, false, OLD_RENT)).toEqual({
      needed: 4_083_560n,
      returned: 2_039_280n,
    });
    expect(costs("sell", true, false, OLD_RENT)).toEqual({
      needed: 2_044_280n,
      returned: 2_039_280n,
    });
    expect(costs("buy", false, false, 0n)).toEqual({
      needed: 5_000n,
      returned: 0n,
    });
  });
});
