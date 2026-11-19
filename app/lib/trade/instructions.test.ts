/**
 * A trade's instructions, written out by hand: which instructions, in which
 * order, each account with its role, and every byte of data. The swap is
 * held against DAMM v2's IDL (anchor/idls/cp_amm.json, `swap2` and
 * `SwapParameters2`), the others against what the System, Token and
 * Associated Token programs read. No network:
 *   bun test app/lib/trade
 *
 * That the program fills trades built this way exactly as quoted is
 * tests/e2e/trade.e2e.test.ts, on a local chain.
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  JITO_TIP_ACCOUNTS,
  parseTipInstruction,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../jito/tip";
import { findLaunchAddresses } from "../launch-addresses";
import {
  findPoolAccounts,
  findTraderAccounts,
  getSwap2Instruction,
  getTradeInstructions,
  getTransferInstruction,
  SWAP_EXACT_IN,
  SWAP_PARTIAL_FILL,
  TRADE_FEE_LAMPORTS,
  tradeCosts,
  type PoolRef,
  type TradeInput,
} from "./instructions";
import type { TradeProtection } from "./protection";
import { minimumOut } from "./quote";
import { findReferralAccount } from "./referral";

// The programs and the fixed accounts a trade names.
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const DAMM_V2 = "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG";
const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
const RENT_SYSVAR = "SysvarRent111111111111111111111111111111111";
/** `pool_authority`'s address, as the IDL gives it for `swap2`. */
const POOL_AUTHORITY = "HLnpSz9h2S4hiLQ43rnSD9XkcUThA7B8hQMKmDaiTLcC";
/** DAMM v2's event authority (launch-addresses.test.ts pins it to Meteora's SDK). */
const EVENT_AUTHORITY = "3rmHSu74h1ZcmAisVcWerTCiRDQbUrBKmcwptYGjHfet";

/** TT 10 on devnet, its pool and the pool's two vaults (pinned to Meteora's SDK in launch-addresses.test.ts). */
const MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy";
const POOL = "HtYzBg2aRvJK6DH51EJ45D37qCfQF8RhAT8K72rMNDkC";
const TOKEN_VAULT = "9T9AXKBb4T929tp2SyKrr59r7rMmGih8jzx5saTGiq7M";
const SOL_VAULT = "1485x1zg62AgqFHojbuHdMbB1LD1GpRVP7cnYbx8vTtc";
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

/** `swap2`'s discriminator in the IDL: [65, 75, 63, 76, 235, 91, 91, 136]. */
const SWAP2 = "414b3f4ceb5b5b88";

const hex = (bytes: ArrayLike<number>) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** An account as an instruction names it: its address and what the instruction may do with it. */
type Named = [address: string, role: string];
const reads = (account: string): Named => [account, "reads"];
const writes = (account: string): Named => [account, "writes"];
const signs = (account: string): Named => [account, "signs"];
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

const order = (
  input: Partial<TradeInput> & Pick<TradeInput, "side">
): TradeInput => ({
  trader,
  amountIn: 1_500_000_000n,
  minimumOut: 403_333_661n,
  referralAccount: null,
  ...input,
});
const trade = async (input: Partial<TradeInput> & Pick<TradeInput, "side">) =>
  (await getTradeInstructions(ref, order(input))).map(plain);

// ------------------------------------------- each instruction, by hand

/** The Associated Token program's instruction 1, CreateIdempotent: it creates the wallet's account for a mint, or does nothing if it is there. */
const createAccount = (account: string, mint: string) => ({
  program: ASSOCIATED_TOKEN_PROGRAM,
  accounts: [
    // Who pays the rent, the account, whose it is, of which mint.
    signsAndWrites(WALLET),
    writes(account),
    reads(WALLET),
    reads(mint),
    reads(SYSTEM_PROGRAM),
    reads(TOKEN_PROGRAM),
  ],
  data: "01",
});

/** The System Program's instruction 2, Transfer: a u32, then the lamports as a u64, lowest byte first. */
const wrap = (lamportsHex: string) => ({
  program: SYSTEM_PROGRAM,
  accounts: [signsAndWrites(WALLET), writes(WSOL)],
  data: `02000000${lamportsHex}`,
});

/** The Token program's instruction 17, SyncNative: the lamports sent to a wrapped-SOL account become wrapped SOL. */
const syncNative = {
  program: TOKEN_PROGRAM,
  // The Token client names the Rent sysvar besides the account; the program
  // takes it or leaves it.
  accounts: [writes(WSOL), reads(RENT_SYSVAR)],
  data: "11",
};

/** The Token program's instruction 9, CloseAccount: everything in the account goes to the wallet. */
const closeAccount = (account: string) => ({
  program: TOKEN_PROGRAM,
  accounts: [writes(account), writes(WALLET), signs(WALLET)],
  data: "09",
});

/**
 * `swap2`, its accounts in the IDL's order. `from` and `to` are the IDL's
 * `input_token_account` and `output_token_account`; `referral` its optional
 * `referral_token_account`.
 */
const swap = (
  from: string,
  to: string,
  referral: Named,
  parameters: string
) => ({
  program: DAMM_V2,
  accounts: [
    reads(POOL_AUTHORITY), // pool_authority
    writes(POOL), // pool
    writes(from), // input_token_account
    writes(to), // output_token_account
    writes(TOKEN_VAULT), // token_a_vault
    writes(SOL_VAULT), // token_b_vault
    reads(MINT), // token_a_mint
    reads(WRAPPED_SOL), // token_b_mint
    signs(WALLET), // payer
    reads(TOKEN_PROGRAM), // token_a_program
    reads(TOKEN_PROGRAM), // token_b_program
    referral, // referral_token_account
    reads(EVENT_AUTHORITY), // event_authority
    reads(DAMM_V2), // program
  ],
  data: SWAP2 + parameters,
});
/** Anchor's stand-in for an optional account that is left out: the program itself, read-only. */
const NO_REFERRAL = reads(DAMM_V2);

/** The generic marker Jito's block engine reads (jito/tip.ts), never one of Bench's own. */
const MARKER = "jitodontfront111111111111111111111111111111";
/** A large trade's tip: 50,000 lamports to the fourth of Jito's accounts. */
const TIP: TradeProtection = {
  tipLamports: 50_000n,
  tipAccount: JITO_TIP_ACCOUNTS[3],
};
/**
 * The tip as an instruction: the System Program's transfer (instruction 2,
 * then 50,000 as a u64, 0xc350), from the wallet to Jito's account, with
 * the marker read-only besides.
 */
const tipTransfer = {
  program: SYSTEM_PROGRAM,
  accounts: [
    signsAndWrites(WALLET),
    writes(JITO_TIP_ACCOUNTS[3]),
    reads(MARKER),
  ],
  data: "02000000" + "50c3000000000000",
};

/**
 * `SwapParameters2` of the trades below: `amount_0` (what goes in) and
 * `amount_1` (the least it may bring), each a u64 with its lowest byte
 * first, then `swap_mode` as one byte (0, exact in).
 * - 1,500,000,000 is 0x59682f00, 403,333,661 is 0x180a621d.
 * - 413,675,549 is 0x18a8301d, 975,000 is 0x0ee098.
 */
const BUY_PARAMETERS = "002f685900000000" + "1d620a1800000000" + "00";
const SALE_PARAMETERS = "1d30a81800000000" + "98e00e0000000000" + "00";
const sale = {
  side: "sell",
  amountIn: 413_675_549n,
  minimumOut: 975_000n,
} as const;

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

  test("the pool's: its two vaults, and DAMM v2's two authorities", async () => {
    expect(await findPoolAccounts(ref)).toEqual({
      tokenAVault: address(TOKEN_VAULT),
      tokenBVault: address(SOL_VAULT),
      poolAuthority: address(POOL_AUTHORITY),
      eventAuthority: address(EVENT_AUTHORITY),
    });
    // The same accounts the launch created the pool with.
    const launch = await findLaunchAddresses({
      mint: ref.mint,
      dammConfig: address("63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu"),
    });
    expect(launch.pool).toBe(ref.pool);
    expect(await findPoolAccounts(ref)).toEqual({
      tokenAVault: launch.dammTokenAVault,
      tokenBVault: launch.dammTokenBVault,
      poolAuthority: launch.poolAuthority,
      eventAuthority: launch.dammEventAuthority,
    });
    // Another pool of the same token has other vaults and the same authorities.
    const elsewhere = await findPoolAccounts({
      mint: ref.mint,
      pool: address(TOKEN_VAULT),
    });
    expect(elsewhere.tokenAVault).not.toBe(address(TOKEN_VAULT));
    expect(elsewhere.tokenBVault).not.toBe(address(SOL_VAULT));
    expect(elsewhere.poolAuthority).toBe(address(POOL_AUTHORITY));
    expect(elsewhere.eventAuthority).toBe(address(EVENT_AUTHORITY));
  });
});

describe("a buy", () => {
  test("creates both accounts if they are missing, wraps the SOL, swaps it for the token and closes the wrapped-SOL account", async () => {
    expect(await trade({ side: "buy" })).toEqual([
      createAccount(TOKENS, MINT),
      createAccount(WSOL, WRAPPED_SOL),
      wrap("002f685900000000"),
      syncNative,
      // Wrapped SOL in, the token out.
      swap(WSOL, TOKENS, NO_REFERRAL, BUY_PARAMETERS),
      closeAccount(WSOL),
    ]);
  });

  test("wraps exactly what it trades", async () => {
    for (const [amountIn, lamportsHex] of [
      [1n, "0100000000000000"],
      // 0.001 SOL and 100 SOL.
      [1_000_000n, "40420f0000000000"],
      [100_000_000_000n, "00e8764817000000"],
      [(1n << 64n) - 1n, "ffffffffffffffff"],
    ] as const) {
      const instructions = await trade({ side: "buy", amountIn });
      expect(instructions[2]).toEqual(wrap(lamportsHex));
      expect(instructions[4].data).toBe(
        SWAP2 + lamportsHex + "1d620a1800000000" + "00"
      );
    }
  });

  test("never closes the token account, whatever it is told", async () => {
    const expected = await trade({ side: "buy" });
    expect(await trade({ side: "buy", sellsAll: true })).toEqual(expected);
    expect(await trade({ side: "buy", sellsAll: false })).toEqual(expected);
    expect(expected).toHaveLength(6);
    expect(expected).not.toContainEqual(closeAccount(TOKENS));
  });
});

describe("a sale", () => {
  test("creates the wrapped-SOL account if it is missing, swaps the token for SOL and closes the account again", async () => {
    expect(await trade(sale)).toEqual([
      createAccount(WSOL, WRAPPED_SOL),
      // The token in, wrapped SOL out.
      swap(TOKENS, WSOL, NO_REFERRAL, SALE_PARAMETERS),
      closeAccount(WSOL),
    ]);
  });

  test("of everything also closes the token account, after the swap and last", async () => {
    expect(await trade({ ...sale, sellsAll: true })).toEqual([
      createAccount(WSOL, WRAPPED_SOL),
      swap(TOKENS, WSOL, NO_REFERRAL, SALE_PARAMETERS),
      closeAccount(WSOL),
      closeAccount(TOKENS),
    ]);
  });

  test("of a part leaves the token account open", async () => {
    const partial = await trade(sale);
    expect(await trade({ ...sale, sellsAll: false })).toEqual(partial);
    expect(await trade({ ...sale, sellsAll: undefined })).toEqual(partial);
    expect(partial).toHaveLength(3);
    expect(partial).not.toContainEqual(closeAccount(TOKENS));
  });

  test("wraps nothing and creates no token account: there is one, or nothing to sell", async () => {
    for (const sellsAll of [false, true]) {
      const instructions = await trade({ ...sale, sellsAll });
      expect(
        instructions.filter(
          (instruction) => instruction.program === SYSTEM_PROGRAM
        )
      ).toEqual([]);
      expect(instructions).not.toContainEqual(syncNative);
      expect(instructions).not.toContainEqual(createAccount(TOKENS, MINT));
    }
  });
});

describe("a large trade's tip, where large trades go privately", () => {
  test("a buy ends with it, after the wrapped-SOL account is closed: nothing else changes", async () => {
    const plainBuy = await trade({ side: "buy" });
    expect(await trade({ side: "buy", protection: TIP })).toEqual([
      ...plainBuy,
      tipTransfer,
    ]);
  });

  test("a sale ends with it, after its last close", async () => {
    expect(await trade({ ...sale, protection: TIP })).toEqual([
      ...(await trade(sale)),
      tipTransfer,
    ]);
    const everything = await trade({
      ...sale,
      sellsAll: true,
      protection: TIP,
    });
    expect(everything.at(-2)).toEqual(closeAccount(TOKENS));
    expect(everything.at(-1)).toEqual(tipTransfer);
  });

  test("none without a protection", async () => {
    for (const protection of [null, undefined])
      expect(await trade({ side: "buy", protection })).toEqual(
        await trade({ side: "buy" })
      );
  });

  test("is a tip as Jito's own reader takes it: one of its accounts, the amount, the generic marker", async () => {
    for (const tipAccount of JITO_TIP_ACCOUNTS)
      for (const tipLamports of [1_000n, 77_777n, 500_000n]) {
        const instructions = await getTradeInstructions(
          ref,
          order({ side: "buy", protection: { tipAccount, tipLamports } })
        );
        expect(parseTipInstruction(instructions.at(-1)!)).toEqual({
          payer: address(WALLET),
          tipAccount,
          lamports: tipLamports,
        });
      }
  });

  test("a tip to an account that isn't Jito's, or outside a trade's limits, isn't built", async () => {
    await expect(
      getTradeInstructions(
        ref,
        order({
          side: "buy",
          protection: { tipAccount: address(TREASURY), tipLamports: 50_000n },
        })
      )
    ).rejects.toThrow("Not one of Jito's tip accounts");
    // A trade's limits are narrower than a pull's: 0.0005 SOL at the most.
    for (const tipLamports of [
      TRADE_MIN_TIP_LAMPORTS - 1n,
      TRADE_MAX_TIP_LAMPORTS + 1n,
      1_000_000n,
    ])
      await expect(
        getTradeInstructions(
          ref,
          order({ side: "buy", protection: { ...TIP, tipLamports } })
        )
      ).rejects.toThrow("A trade tips between 1000 and 500000 lamports");
  });
});

describe("the referral account", () => {
  test("is named in swap2's optional place, writable, when the caller gives one", async () => {
    const referral = address(REFERRAL);
    expect(await findReferralAccount(address(TREASURY))).toBe(referral);
    const buy = await trade({ side: "buy", referralAccount: referral });
    expect(buy[4]).toEqual(
      swap(WSOL, TOKENS, writes(REFERRAL), BUY_PARAMETERS)
    );
    const sold = await trade({ ...sale, referralAccount: referral });
    expect(sold[1]).toEqual(
      swap(TOKENS, WSOL, writes(REFERRAL), SALE_PARAMETERS)
    );
    // The twelfth of swap2's fourteen accounts, and in no other instruction.
    expect(buy[4].accounts[11]).toEqual(writes(REFERRAL));
    for (const instructions of [buy, sold])
      expect(
        instructions.filter((instruction) =>
          instruction.accounts.some(([account]) => account === REFERRAL)
        )
      ).toHaveLength(1);
  });

  test("is the program itself, read-only, when the caller gives none", async () => {
    const buy = await trade({ side: "buy", referralAccount: null });
    expect(buy[4].accounts[11]).toEqual(NO_REFERRAL);
    const sold = await trade({ ...sale, referralAccount: null });
    expect(sold[1].accounts[11]).toEqual(NO_REFERRAL);
    for (const instructions of [buy, sold])
      expect(JSON.stringify(instructions)).not.toContain(REFERRAL);
  });

  test("changes nothing else in the trade", async () => {
    const without = (instructions: Awaited<ReturnType<typeof trade>>) =>
      instructions.map((instruction) =>
        instruction.program === DAMM_V2
          ? {
              ...instruction,
              accounts: instruction.accounts.filter((_, i) => i !== 11),
            }
          : instruction
      );
    for (const input of [
      { side: "buy" } as const,
      sale,
      { ...sale, sellsAll: true },
    ])
      expect(
        without(await trade({ ...input, referralAccount: address(REFERRAL) }))
      ).toEqual(without(await trade({ ...input, referralAccount: null })));
  });
});

describe("the swap's parameters", () => {
  /** The swap of a trade, and its data after the discriminator. */
  const parametersOf = async (
    input: Partial<TradeInput> & Pick<TradeInput, "side">
  ) => {
    const swaps = (await trade(input)).filter(
      (instruction) => instruction.program === DAMM_V2
    );
    expect(swaps).toHaveLength(1);
    expect(swaps[0].data.startsWith(SWAP2)).toBe(true);
    // 8 bytes of discriminator, two u64 and one u8: 25 bytes.
    expect(swaps[0].data).toHaveLength(50);
    return swaps[0].data.slice(SWAP2.length);
  };

  test("the amount, the minimum, and the mode: exact in", async () => {
    for (const side of ["buy", "sell"] as const) {
      expect(await parametersOf({ side, amountIn: 1n, minimumOut: 1n })).toBe(
        "0100000000000000" + "0100000000000000" + "00"
      );
      // The largest u64 in, 2^63 out at least.
      expect(
        await parametersOf({
          side,
          amountIn: (1n << 64n) - 1n,
          minimumOut: 1n << 63n,
        })
      ).toBe("ffffffffffffffff" + "0000000000000080" + "00");
      // 0x0102030405060708 and 0x1112131415161718: no byte out of place.
      expect(
        await parametersOf({
          side,
          amountIn: 0x0102030405060708n,
          minimumOut: 0x1112131415161718n,
        })
      ).toBe("0807060504030201" + "1817161514131211" + "00");
    }
  });

  test("the minimum is the one the quote gives, to the unit", async () => {
    // quote.test.ts: 2.5% below 413,675,549, rounded up, is 403,333,661.
    expect(minimumOut(413_675_549n)).toBe(403_333_661n);
    expect(
      await parametersOf({
        side: "buy",
        minimumOut: minimumOut(413_675_549n),
      })
    ).toBe(BUY_PARAMETERS);
    // One unit more or less is another trade.
    expect(await parametersOf({ side: "buy", minimumOut: 403_333_660n })).toBe(
      "002f685900000000" + "1c620a1800000000" + "00"
    );
    expect(await parametersOf({ side: "buy", minimumOut: 403_333_662n })).toBe(
      "002f685900000000" + "1e620a1800000000" + "00"
    );
  });

  test("a trade without a minimum, or of nothing, isn't built", async () => {
    const tooMuch = 1n << 64n;
    for (const side of ["buy", "sell"] as const) {
      for (const minimum of [0n, -1n, tooMuch])
        await expect(
          getTradeInstructions(ref, order({ side, minimumOut: minimum }))
        ).rejects.toThrow(RangeError);
      for (const amountIn of [0n, -1n, tooMuch])
        await expect(
          getTradeInstructions(ref, order({ side, amountIn }))
        ).rejects.toThrow(RangeError);
      // The smallest and the largest there are.
      for (const amount of [1n, tooMuch - 1n])
        expect(
          await getTradeInstructions(
            ref,
            order({ side, amountIn: amount, minimumOut: amount })
          )
        ).toHaveLength(side === "buy" ? 6 : 3);
    }
    await expect(
      getTradeInstructions(ref, order({ side: "buy", minimumOut: 0n }))
    ).rejects.toThrow("the least it may bring");
    await expect(
      getTradeInstructions(ref, order({ side: "sell", amountIn: 0n }))
    ).rejects.toThrow("Not an amount to trade");
  });
});

describe("who signs and who pays", () => {
  test("the trader alone signs: every instruction's signer is their wallet, and it is the transaction's only signature", async () => {
    for (const input of [
      order({ side: "buy" }),
      order({ side: "buy", referralAccount: address(REFERRAL) }),
      order(sale),
      order({ ...sale, sellsAll: true }),
      // A large trade's tip is the wallet's too, signed the same way.
      order({ side: "buy", protection: TIP }),
      order({ ...sale, sellsAll: true, protection: TIP }),
    ]) {
      const instructions = await getTradeInstructions(ref, input);
      for (const instruction of instructions)
        for (const account of instruction.accounts ?? []) {
          const signer =
            account.role === AccountRole.READONLY_SIGNER ||
            account.role === AccountRole.WRITABLE_SIGNER;
          expect(signer).toBe(
            account.address === WALLET &&
              // Named a second time, as an owner or a destination, it doesn't sign.
              "signer" in account
          );
          // The same signer everywhere: a wallet asked once.
          if ("signer" in account) expect(account.signer).toBe(trader);
        }
      // In a transaction the trader pays for: one signature, theirs.
      const transaction = compileTransaction(
        pipe(
          createTransactionMessage({ version: 1 }),
          (m) => setTransactionMessageFeePayerSigner(trader, m),
          (m) =>
            setTransactionMessageLifetimeUsingBlockhash(
              {
                blockhash:
                  "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
                lastValidBlockHeight: 1000n,
              },
              m
            ),
          (m) => appendTransactionMessageInstructions(instructions, m)
        )
      );
      expect(Object.keys(transaction.signatures)).toEqual([WALLET]);
      const compiled = getCompiledTransactionMessageDecoder().decode(
        transaction.messageBytes
      );
      expect(compiled.version).toBe(1);
      expect(compiled.header.numSignerAccounts).toBe(1);
      expect(compiled.staticAccounts[0]).toBe(address(WALLET));
    }
  });

  test("no program of Bench's is in a trade, and no account of anyone else's is written", async () => {
    const programs = [
      ASSOCIATED_TOKEN_PROGRAM,
      SYSTEM_PROGRAM,
      TOKEN_PROGRAM,
      DAMM_V2,
    ];
    const written = [WALLET, TOKENS, WSOL, POOL, TOKEN_VAULT, SOL_VAULT];
    for (const input of [
      { side: "buy" } as const,
      sale,
      { ...sale, sellsAll: true },
    ])
      for (const instruction of await trade(input)) {
        expect(programs).toContain(instruction.program);
        for (const [account, role] of instruction.accounts)
          if (role !== "reads" && role !== "signs")
            expect(written).toContain(account);
      }
  });

  test("a tip adds one account written besides the member's and the pool's, Jito's, and the marker only read, both in the tip alone", async () => {
    const written = [
      WALLET,
      TOKENS,
      WSOL,
      POOL,
      TOKEN_VAULT,
      SOL_VAULT,
      JITO_TIP_ACCOUNTS[3],
    ];
    for (const input of [
      { side: "buy", protection: TIP } as const,
      { ...sale, sellsAll: true, protection: TIP },
    ]) {
      const instructions = await trade(input);
      for (const instruction of instructions)
        for (const [account, role] of instruction.accounts) {
          if (role !== "reads" && role !== "signs")
            expect(written).toContain(account);
          if (account === MARKER) expect(role).toBe("reads");
        }
      expect(
        instructions.filter((instruction) =>
          instruction.accounts.some(
            ([account]) =>
              account === JITO_TIP_ACCOUNTS[3] || account === MARKER
          )
        )
      ).toEqual([tipTransfer]);
    }
  });
});

describe("the swap alone, for scripts and tests", () => {
  const input = {
    trader,
    side: "buy",
    amountIn: 1_500_000_000n,
    minimumOut: 403_333_661n,
    referralAccount: null,
  } as const;

  test("is the trade's swap", async () => {
    expect(plain(await getSwap2Instruction(ref, input))).toEqual(
      swap(WSOL, TOKENS, NO_REFERRAL, BUY_PARAMETERS)
    );
    expect(
      plain(
        await getSwap2Instruction(ref, {
          ...input,
          ...sale,
          referralAccount: address(REFERRAL),
        })
      )
    ).toEqual(swap(TOKENS, WSOL, writes(REFERRAL), SALE_PARAMETERS));
  });

  test("takes no minimum and a partial fill, which a trade never does", async () => {
    expect([SWAP_EXACT_IN, SWAP_PARTIAL_FILL]).toEqual([0, 1]);
    const data = async (
      change: Partial<Parameters<typeof getSwap2Instruction>[1]>
    ) => plain(await getSwap2Instruction(ref, { ...input, ...change })).data;
    expect(await data({ minimumOut: 0n })).toBe(
      SWAP2 + "002f685900000000" + "0000000000000000" + "00"
    );
    expect(await data({ mode: SWAP_EXACT_IN })).toBe(SWAP2 + BUY_PARAMETERS);
    expect(await data({ mode: SWAP_PARTIAL_FILL })).toBe(
      SWAP2 + "002f685900000000" + "1d620a1800000000" + "01"
    );
    // A trade is exact in on both sides, with or without a referral account.
    for (const instructions of [
      await trade({ side: "buy" }),
      await trade({ ...sale, sellsAll: true }),
      await trade({ ...sale, referralAccount: address(REFERRAL) }),
    ])
      for (const instruction of instructions)
        if (instruction.program === DAMM_V2)
          expect(instruction.data.endsWith("00")).toBe(true);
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
