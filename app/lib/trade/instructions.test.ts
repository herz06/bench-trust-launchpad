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
import { createHash } from "node:crypto";
import {
  AccountRole,
  address,
  createNoopSigner,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Instruction,
} from "@solana/kit";
import {
  findReceiveAccount,
  findTradeWsolAccount,
  findTraderAccounts,
  getAllocateWithSeedInstruction,
  getTransferInstruction,
  newTradeWsolSeed,
  openSeededTokenAccount,
  receiveSeedOf,
  TRADE_FEE_LAMPORTS,
  tradeCosts,
  wrapTradeSwap,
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
    tokenAccountRent = RENT
  ) => tradeCosts({ side, hasTokenAccount, tokenAccountRent });

  test("the fee is one signature's", () => {
    expect(TRADE_FEE_LAMPORTS).toBe(5_000n);
  });

  test("a first buy needs the fee and both accounts' rent, and gets its own wrapped-SOL account's back", () => {
    expect(costs("buy", false)).toEqual({
      needed: 2_981_880n,
      returned: 1_488_440n,
    });
  });

  test("a later buy, and a sale, need the fee and their own wrapped-SOL account's rent, which comes back", () => {
    expect(costs("buy", true)).toEqual({
      needed: 1_493_440n,
      returned: 1_488_440n,
    });
    expect(costs("sell", true)).toEqual({
      needed: 1_493_440n,
      returned: 1_488_440n,
    });
  });

  test("every trade lends its own wrapped-SOL account the rent: the member's associated one counts for nothing (the second review's H-04)", () => {
    for (const side of ["buy", "sell"] as const)
      for (const hasTokenAccount of [false, true])
        expect(costs(side, hasTokenAccount).returned).toBe(RENT);
  });

  test("a sale never pays for a token account", () => {
    expect(costs("sell", false)).toEqual(costs("sell", true));
  });

  test("what a trade costs besides the trading: the fee, and the token account's rent the first time", () => {
    for (const side of ["buy", "sell"] as const)
      for (const hasTokenAccount of [false, true]) {
        const { needed, returned } = costs(side, hasTokenAccount);
        expect(needed - returned).toBe(
          side === "buy" && !hasTokenAccount ? 1_493_440n : 5_000n
        );
        expect(returned <= needed).toBe(true);
      }
  });

  test("a large trade's tip is needed on top, as network fee, and doesn't come back", () => {
    const tipped = (side: "buy" | "sell", hasTokenAccount: boolean) =>
      tradeCosts({
        side,
        hasTokenAccount,
        tokenAccountRent: RENT,
        tipLamports: 90_000n,
      });
    for (const side of ["buy", "sell"] as const)
      for (const hasTokenAccount of [false, true]) {
        const without = costs(side, hasTokenAccount);
        expect(tipped(side, hasTokenAccount)).toEqual({
          needed: without.needed + 90_000n,
          returned: without.returned,
        });
      }
    // None by default, and none for a tip of nothing.
    expect(
      tradeCosts({
        side: "buy",
        hasTokenAccount: true,
        tokenAccountRent: RENT,
        tipLamports: 0n,
      })
    ).toEqual({ needed: 5_000n + RENT, returned: RENT });
  });

  test("follows the rent it is given", () => {
    expect(costs("buy", false, OLD_RENT)).toEqual({
      needed: 4_083_560n,
      returned: 2_039_280n,
    });
    expect(costs("sell", true, OLD_RENT)).toEqual({
      needed: 2_044_280n,
      returned: 2_039_280n,
    });
    expect(costs("buy", false, 0n)).toEqual({
      needed: 5_000n,
      returned: 0n,
    });
  });
});

describe("a trade's own wrapped-SOL account (the second review's H-04)", () => {
  /**
   * An address with a seed, worked out by hand as the System Program does:
   * sha256 of the base, the seed and the owner.
   */
  const withSeed = (base: string, seed: string, owner: string) =>
    getAddressDecoder().decode(
      createHash("sha256")
        .update(Uint8Array.from(getAddressEncoder().encode(address(base))))
        .update(seed)
        .update(Uint8Array.from(getAddressEncoder().encode(address(owner))))
        .digest()
    );

  test("its seed: 16 hexadecimal digits from 8 random bytes, drawn afresh each time", () => {
    const seed = newTradeWsolSeed();
    expect(seed).toMatch(/^[0-9a-f]{16}$/);
    expect(newTradeWsolSeed()).not.toBe(seed);
    // From the bytes it is given, in order.
    expect(
      newTradeWsolSeed((bytes) => {
        bytes.set([0x00, 0x01, 0x0a, 0x10, 0x7f, 0x80, 0xfe, 0xff]);
        return bytes;
      })
    ).toBe("00010a107f80feff");
  });

  test("its address: the System Program's with a seed, from the wallet and the Token program", async () => {
    for (const seed of ["00c0ffee15bad5ee", "0", "f".repeat(32)])
      expect(await findTradeWsolAccount(address(WALLET), seed)).toBe(
        withSeed(WALLET, seed, TOKEN_PROGRAM)
      );
    // Another seed, another wallet: another account; never the associated one.
    const one = await findTradeWsolAccount(address(WALLET), "a");
    expect(await findTradeWsolAccount(address(WALLET), "b")).not.toBe(one);
    expect(await findTradeWsolAccount(address(TREASURY), "a")).not.toBe(one);
    expect(one).not.toBe(address(WSOL));
    // No seed, or one longer than 32 bytes, is no address.
    await expect(findTradeWsolAccount(address(WALLET), "")).rejects.toThrow();
    await expect(
      findTradeWsolAccount(address(WALLET), "f".repeat(33))
    ).rejects.toThrow();
  });

  test("AllocateWithSeed, written out by hand: instruction 9, the base, the seed, the space, the owner; the base signs", () => {
    const account = withSeed(WALLET, "0a1b", TOKEN_PROGRAM);
    const instruction = getAllocateWithSeedInstruction({
      account,
      base: trader,
      seed: "0a1b",
      space: 165n,
      owner: address(TOKEN_PROGRAM),
    });
    expect(plain(instruction)).toEqual({
      program: SYSTEM_PROGRAM,
      accounts: [writes(account), [WALLET, "signs"]],
      data:
        "09000000" +
        hex(getAddressEncoder().encode(address(WALLET))) +
        // The seed's length as a u64, then its four bytes.
        "0400000000000000" +
        "30613162" +
        // 165 as a u64.
        "a500000000000000" +
        hex(getAddressEncoder().encode(address(TOKEN_PROGRAM))),
    });
    expect(instruction.accounts?.[1]).toMatchObject({ signer: trader });
    for (const seed of ["", "f".repeat(33)])
      expect(() =>
        getAllocateWithSeedInstruction({
          account,
          base: trader,
          seed,
          space: 165n,
          owner: address(TOKEN_PROGRAM),
        })
      ).toThrow(RangeError);
  });

  test("a trade isn't built with a negative rent for it, or a seed that is none", async () => {
    const swap: Instruction = {
      programAddress: address(SYSTEM_PROGRAM),
      accounts: [],
      data: new Uint8Array(),
    };
    const input = {
      trader,
      side: "sell" as const,
      amountIn: 1n,
      minimumOut: 1n,
      referralAccount: null,
    };
    await expect(
      wrapTradeSwap(
        ref.mint,
        { ...input, wsol: { seed: "a", rent: -1n } },
        swap
      )
    ).rejects.toThrow(RangeError);
    await expect(
      wrapTradeSwap(ref.mint, { ...input, wsol: { seed: "", rent: 1n } }, swap)
    ).rejects.toThrow(RangeError);
    expect(
      await wrapTradeSwap(
        ref.mint,
        { ...input, wsol: { seed: "a", rent: 0n } },
        swap
      )
    ).toHaveLength(5);
  });
});

describe("the member's other account of a token (round 2 of the second review's H-04)", () => {
  const withSeed = (base: string, seed: string, owner: string) =>
    getAddressDecoder().decode(
      createHash("sha256")
        .update(Uint8Array.from(getAddressEncoder().encode(address(base))))
        .update(seed)
        .update(Uint8Array.from(getAddressEncoder().encode(address(owner))))
        .digest()
    );

  test("its seed: the first 32 characters of the mint's address, the same every time; its address with that seed, the Token program's", async () => {
    expect(receiveSeedOf(ref.mint)).toBe(MINT.slice(0, 32));
    expect(receiveSeedOf(ref.mint)).toHaveLength(32);
    const account = await findReceiveAccount(address(WALLET), ref.mint);
    expect(account).toBe(withSeed(WALLET, MINT.slice(0, 32), TOKEN_PROGRAM));
    expect(await findReceiveAccount(address(WALLET), ref.mint)).toBe(account);
    // Never the associated one, nor another mint's, nor a trade's own.
    expect(account).not.toBe(address(TOKENS));
    expect(
      await findReceiveAccount(address(WALLET), address(REFERRAL))
    ).not.toBe(account);
    expect(
      await findTradeWsolAccount(address(WALLET), newTradeWsolSeed())
    ).not.toBe(account);
  });

  test("opened in three instructions the wallet alone signs: the lamports, AllocateWithSeed, InitializeAccount3 for the mint", () => {
    const account = withSeed(WALLET, MINT.slice(0, 32), TOKEN_PROGRAM);
    const [fund, allocate, initialize] = openSeededTokenAccount({
      owner: trader,
      account,
      seed: MINT.slice(0, 32),
      mint: ref.mint,
      lamports: 2_039_280n,
    }).map(plain);
    expect(fund).toEqual({
      program: SYSTEM_PROGRAM,
      accounts: [signsAndWrites(WALLET), writes(account)],
      data: "02000000" + "f01d1f0000000000",
    });
    expect(allocate.accounts).toEqual([writes(account), [WALLET, "signs"]]);
    expect(allocate.data.slice(0, 8)).toBe("09000000");
    expect(initialize).toEqual({
      program: TOKEN_PROGRAM,
      accounts: [
        writes(account),
        ["9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy", "reads"],
      ],
      data: "12" + hex(getAddressEncoder().encode(address(WALLET))),
    });
    expect(() =>
      openSeededTokenAccount({
        owner: trader,
        account,
        seed: "a",
        mint: ref.mint,
        lamports: -1n,
      })
    ).toThrow(RangeError);
  });
});

describe("a buy into the member's other account (the verification round's R-H-04-V1; the follow-up round's 05-3)", () => {
  /** A stand-in swap: what is around it is what is checked here. */
  const swap: Instruction = {
    programAddress: address(SYSTEM_PROGRAM),
    accounts: [],
    data: Uint8Array.from([0xee]),
  };
  const buy = {
    trader,
    side: "buy" as const,
    amountIn: 1_000n,
    minimumOut: 1n,
    referralAccount: null,
    wsol: { seed: "a", rent: 2_039_280n },
  };
  const revokes = (instructions: ReturnType<typeof plain>[]) =>
    instructions.filter(
      (one) => one.program === TOKEN_PROGRAM && one.data === "05"
    );

  test("one that is there already: the Token program's Revoke of it first (instruction 5), the wallet signing as its holder, so the chain refuses the trade unless the wallet holds it", async () => {
    const account = await findReceiveAccount(address(WALLET), ref.mint);
    const built = (
      await wrapTradeSwap(
        ref.mint,
        { ...buy, buyInto: { account, open: null } },
        swap
      )
    ).map(plain);
    expect(built[0]).toEqual({
      program: TOKEN_PROGRAM,
      accounts: [writes(account), [WALLET, "signs"]],
      data: "05",
    });
    // Then the trade's own wrapped-SOL account, the swap and its close.
    expect(built).toHaveLength(6);
    expect(built[4]).toEqual(plain(swap));
    expect(revokes(built)).toHaveLength(1);
  });

  test("one the buy opens, or the associated account, is revoked by nobody: the wallet's own opening, or the creation's check of its holder, binds those", async () => {
    const account = await findReceiveAccount(address(WALLET), ref.mint);
    const opened = (
      await wrapTradeSwap(
        ref.mint,
        {
          ...buy,
          buyInto: { account, open: { seed: receiveSeedOf(ref.mint) } },
        },
        swap
      )
    ).map(plain);
    expect(revokes(opened)).toEqual([]);
    expect(opened.slice(0, 3).map((one) => one.program)).toEqual([
      SYSTEM_PROGRAM,
      SYSTEM_PROGRAM,
      TOKEN_PROGRAM,
    ]);
    const usual = (await wrapTradeSwap(ref.mint, buy, swap)).map(plain);
    expect(usual[0].program).toBe(ASSOCIATED_TOKEN_PROGRAM);
    expect(revokes(usual)).toEqual([]);
  });
});
