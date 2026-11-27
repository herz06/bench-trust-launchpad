/**
 * A trade's instructions on a token whose pool is on DLMM Pro
 * (trade-instructions.ts), held against what is written out here by hand:
 * DLMM Pro's `swap` with its accounts in the order and with the roles of
 * its interface file (anchor/idls/dlmm_pro.json), each pool account as the
 * program's own test recorded it against mainnet's DLMM Pro
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json: tokens[]), and
 * the member's token account as the Token program derives it and the
 * trade's own wrapped-SOL account as the System Program does (an address
 * with a seed); around it, what that account and a private trade's tip
 * need, as app/lib/trade/instructions.ts wraps a swap: the whole trade
 * written out by hand (below). No network:
 *   bun test --conditions=react-server app/lib/amm/trade-instructions.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  fillTransactionMessageProvisoryResourceLimits,
  getAddressDecoder,
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getTransactionSize,
  getTransactionSizeLimit,
  getProgramDerivedAddress,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import idl from "../../../anchor/idls/dlmm_pro.json";
import { quoteBuy } from "../dlmm/quote";
import { stateNamed, poolNamed } from "../dlmm/test-pools";
import {
  JITO_TIP_ACCOUNTS,
  parseTipInstruction,
  TRADE_MAX_TIP_LAMPORTS,
  TRADE_MIN_TIP_LAMPORTS,
} from "../jito/tip";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import { type TradeInput } from "../trade/instructions";
import type { TradeProtection } from "../trade/protection";
import { minimumOut } from "../trade/quote";
import { findReferralAccount } from "../trade/referral";
import {
  DLMM_RECORD,
  recordedBenchPool,
  recordedToken,
} from "../trade/test-dlmm-pools";
import { getTradeInstructionsFor } from "./trade-instructions";
import { venueOf } from "./venue";

const U64_MAX = (1n << 64n) - 1n;
const DLMM_PRO = address("dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n");
/** A wallet standing in for a member's; devnet's referral account. */
const trader = createNoopSigner(
  address("GBA9Vags2ze3QMNBL5FoomXwKmAqXmQfXuhmBr51uAC7")
);
const REFERRAL = address("4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin");

/** `life` with its price in the floor's tick array, past it, and on a crossed floor. */
const LIFE = recordedToken("life");
const BELOW = recordedBenchPool(DLMM_RECORD.trades[5]);
const PAST = recordedBenchPool(DLMM_RECORD.trades[6]);
const CROSSED = recordedBenchPool(DLMM_RECORD.trades[23]);
const venue = venueOf({ mint: LIFE.mint, pool: LIFE.pool, amm: 1 });

/**
 * The trade's own wrapped-SOL account (the second review's H-04): a seed as
 * the page draws one (16 hexadecimal digits), and the rent it is opened
 * with, a token account's at mainnet's rate.
 */
const SEED = "00c0ffee15bad5ee";
const RENT = 2_039_280n;

/**
 * An address with a seed, worked out by hand as the System Program does:
 * sha256 of the base, the seed and the program that will own the account.
 */
const withSeed = (base: Address | string, seed: string, owner: Address) =>
  getAddressDecoder().decode(
    createHash("sha256")
      .update(Uint8Array.from(getAddressEncoder().encode(address(base))))
      .update(seed)
      .update(Uint8Array.from(getAddressEncoder().encode(owner)))
      .digest()
  );

/** `swap` as the interface file has it: its discriminator, and each account's name and roles. */
const swapOfIdl = idl.instructions.find((entry) => entry.name === "swap")!;

/** The member's associated token account for the token, and the trade's own wrapped-SOL account. */
async function memberAccounts(mint: Address) {
  const [tokens] = await findAssociatedTokenPda({
    owner: trader.address,
    mint,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return {
    tokens,
    wsol: withSeed(trader.address, SEED, TOKEN_PROGRAM_ADDRESS),
  };
}

/**
 * The swap's accounts written out: name, address and role, in the
 * interface file's order, then the tick arrays.
 */
async function expectedSwap(
  token: ReturnType<typeof recordedToken>,
  side: "buy" | "sell",
  tickArrays: readonly Address[],
  options: { referral?: Address; extension?: boolean } = {}
) {
  const { tokens, wsol } = await memberAccounts(token.mint);
  const named: Record<string, Address> = {
    pool: token.pool,
    pool_authority: address("FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru"),
    // The program in an optional account's place: Anchor's "none".
    tick_array_bitmap_extension: options.extension
      ? token.bitmapExtension
      : DLMM_PRO,
    reserve_x: token.reserveX,
    reserve_y: token.reserveY,
    user_token_in: side === "buy" ? wsol : tokens,
    user_token_out: side === "buy" ? tokens : wsol,
    referral: options.referral ?? DLMM_PRO,
    token_x_mint: token.mint,
    token_y_mint: WSOL_MINT_ADDRESS,
    oracle: token.oracle,
    user: trader.address,
    token_x_program: TOKEN_PROGRAM_ADDRESS,
    token_y_program: TOKEN_PROGRAM_ADDRESS,
    memo_program: address("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"),
    event_authority: address("6D8NF9HL6eTrheURXz9fLvrL1L7Uzfy5JAA2bCAUEN13"),
    program: DLMM_PRO,
  };
  const role = (account: (typeof swapOfIdl.accounts)[number]) => {
    const left =
      "optional" in account &&
      account.optional &&
      named[account.name] === DLMM_PRO;
    if ("signer" in account && account.signer)
      return AccountRole.READONLY_SIGNER;
    return "writable" in account && account.writable && !left
      ? AccountRole.WRITABLE
      : AccountRole.READONLY;
  };
  return [
    ...swapOfIdl.accounts.map((account) => ({
      address: named[account.name],
      role: role(account),
    })),
    ...tickArrays.map((one) => ({ address: one, role: AccountRole.WRITABLE })),
  ];
}

/** An instruction's accounts as address and role, its signer dropped. */
const accountsOf = (instruction: Instruction) =>
  (instruction.accounts ?? []).map(({ address, role }) => ({ address, role }));

const order = (
  input: Partial<TradeInput> & Pick<TradeInput, "side">
): TradeInput => ({
  trader,
  amountIn: 1_500_000_000n,
  minimumOut: 403_333_661n,
  referralAccount: null,
  wsol: { seed: SEED, rent: RENT },
  ...input,
});

/** The swap's data: its discriminator, the amount, the least it may bring, and no transfer-hook slices. */
const swapData = (amountIn: bigint, minimumOut: bigint) =>
  Uint8Array.from([
    ...swapOfIdl.discriminator,
    ...getU64Encoder().encode(amountIn),
    ...getU64Encoder().encode(minimumOut),
    ...getU32Encoder().encode(0),
  ]);

describe("a buy on DLMM Pro", () => {
  test("wherever the price stands, its swap names the floor's tick array, then the top's", async () => {
    // Below the arrays' boundary, past it (where Meteora's SDK names the
    // top's alone, and a sale landing first would get that refused), and
    // on a floor a sale crossed.
    for (const pool of [BELOW, PAST, CROSSED]) {
      const built = await getTradeInstructionsFor(
        venue,
        pool,
        order({ side: "buy" })
      );
      const swap = built[4];
      expect(swap.programAddress).toBe(DLMM_PRO);
      expect(accountsOf(swap)).toEqual(
        await expectedSwap(LIFE, "buy", [
          LIFE.floorTickArray,
          LIFE.topTickArray,
        ])
      );
      expect(swap.data).toEqual(swapData(1_500_000_000n, 403_333_661n));
    }
    expect(PAST.tickCurrent).toBeGreaterThan(BELOW.tickCurrent);
    expect(CROSSED.tickCurrent).toBe(CROSSED.floor.tick - 1);
  });
});

describe("a sale on DLMM Pro", () => {
  test("its swap names what Meteora's SDK names: the floor's tick array, from below the boundary and past it", async () => {
    for (const pool of [BELOW, PAST]) {
      const built = await getTradeInstructionsFor(
        venue,
        pool,
        order({ side: "sell", amountIn: 1_000_000n })
      );
      // The trade's wrapped-SOL account's three, then the swap.
      expect(built).toHaveLength(5);
      expect(accountsOf(built[3])).toEqual(
        await expectedSwap(LIFE, "sell", [LIFE.floorTickArray])
      );
      expect(built[3].data).toEqual(swapData(1_000_000n, 403_333_661n));
    }
  });

  test("from a pool bought empty: the top's tick array, then the floor's", async () => {
    const empty = poolNamed("one-token-bought-empty");
    const state = stateNamed("one-token-bought-empty");
    const built = await getTradeInstructionsFor(
      venueOf({ mint: empty.mint, pool: empty.address, amm: 1 }),
      empty,
      order({ side: "sell", amountIn: 10n })
    );
    expect(built[3].accounts!.slice(17).map(({ address }) => address)).toEqual(
      [state.topTickArrayAddress, state.floorTickArrayAddress].map((one) =>
        address(one)
      )
    );
  });
});

describe("what a DLMM Pro trade can carry", () => {
  test("the referral account, writable in its place where the trade names one; changes nothing else", async () => {
    const without = await getTradeInstructionsFor(
      venue,
      BELOW,
      order({ side: "buy" })
    );
    const named = await getTradeInstructionsFor(
      venue,
      BELOW,
      order({ side: "buy", referralAccount: REFERRAL })
    );
    expect(accountsOf(named[4])).toEqual(
      await expectedSwap(
        LIFE,
        "buy",
        [LIFE.floorTickArray, LIFE.topTickArray],
        { referral: REFERRAL }
      )
    );
    expect(named.filter((_, at) => at !== 4)).toEqual(
      without.filter((_, at) => at !== 4)
    );
  });

  test("the pool's bitmap extension, named where the pool says it has one, and only there", async () => {
    // The pool with a stranger's extension, as it stood before its pull.
    const token = recordedToken("calls-with-extension");
    const withIt = recordedBenchPool(
      (
        DLMM_RECORD.calls as {
          token: string;
          instruction: string;
          pool?: string;
        }[]
      ).find(
        (call) =>
          call.token === token.name && call.instruction === "dlmm_withdraw_all"
      ) as unknown as Parameters<typeof recordedBenchPool>[0]
    );
    expect(withIt.bitmapExtensionInitialized).toBeTrue();
    const venueWithIt = venueOf({ mint: token.mint, pool: token.pool, amm: 1 });
    for (const side of ["buy", "sell"] as const) {
      const built = await getTradeInstructionsFor(
        venueWithIt,
        withIt,
        order({ side })
      );
      expect(accountsOf(built[side === "buy" ? 4 : 3])).toEqual(
        await expectedSwap(
          token,
          side,
          side === "buy"
            ? [token.floorTickArray, token.topTickArray]
            : [token.floorTickArray],
          { extension: true }
        )
      );
    }
    // `life`'s pool has none: the program in its place, read-only.
    expect(BELOW.bitmapExtensionInitialized).toBeFalse();
    const built = await getTradeInstructionsFor(
      venue,
      BELOW,
      order({ side: "buy" })
    );
    expect(built[4].accounts![2]).toEqual({
      address: DLMM_PRO,
      role: AccountRole.READONLY,
    });
  });
});

describe("what isn't built", () => {
  test("a trade of nothing, or without at least one unit asked back", async () => {
    await expect(
      getTradeInstructionsFor(
        venue,
        BELOW,
        order({ side: "buy", amountIn: 0n })
      )
    ).rejects.toThrow(new RangeError("Not an amount to trade"));
    await expect(
      getTradeInstructionsFor(
        venue,
        BELOW,
        order({ side: "buy", amountIn: U64_MAX + 1n })
      )
    ).rejects.toThrow(new RangeError("Not an amount to trade"));
    for (const side of ["buy", "sell"] as const)
      await expect(
        getTradeInstructionsFor(venue, BELOW, order({ side, minimumOut: 0n }))
      ).rejects.toThrow(new RangeError("A trade names the least it may bring"));
  });

  test("a pool that isn't the token's own on DLMM Pro: another token's pool, or this pool under another mint", async () => {
    const other = recordedBenchPool(DLMM_RECORD.launches[0]);
    for (const side of ["buy", "sell"] as const) {
      // Another token's DLMM Pro pool.
      await expect(
        getTradeInstructionsFor(venue, other, order({ side }))
      ).rejects.toThrow("The pool isn't the token's own pool on DLMM Pro");
      // This pool, for a token the launch record pairs with another mint.
      await expect(
        getTradeInstructionsFor(
          venueOf({ mint: other.mint, pool: LIFE.pool, amm: 1 }),
          BELOW,
          order({ side })
        )
      ).rejects.toThrow("The pool isn't the token's own pool on DLMM Pro");
    }
    // The token's own: built.
    expect(
      await getTradeInstructionsFor(venue, BELOW, order({ side: "buy" }))
    ).toHaveLength(6);
  });
});

// ------------------------------------------- a DLMM Pro trade, written out by hand

/*
 * The whole trade, each instruction written out by hand: which
 * instructions, in which order, each account with its role, and every byte
 * of data. The swap is held against DLMM Pro's interface file
 * (anchor/idls/dlmm_pro.json, `swap`), the pool's accounts as the
 * program's own test recorded them for `life`, and what is around it
 * against what the System, Token and Associated Token programs read.
 */

const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const ASSOCIATED_TOKEN_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
const POOL_AUTHORITY = "FSUXyUKbTJ4A5Ccz5M6Uo4J2myc3RsDKTPU9vZwyeXru";
const EVENT_AUTHORITY = "6D8NF9HL6eTrheURXz9fLvrL1L7Uzfy5JAA2bCAUEN13";
const MEMO_PROGRAM = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
/** The wallet that trades, and Bench's treasury, whose wrapped-SOL account is the referral account. */
const WALLET = "GBA9Vags2ze3QMNBL5FoomXwKmAqXmQfXuhmBr51uAC7";
const TREASURY = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR";

/** A wallet's associated token account for `mint`, from the Associated Token program's own seeds. */
const associated = async (wallet: string, mint: string) =>
  (
    await getProgramDerivedAddress({
      programAddress: address(ASSOCIATED_TOKEN_PROGRAM),
      seeds: [wallet, TOKEN_PROGRAM, mint].map((part) =>
        getAddressEncoder().encode(address(part))
      ),
    })
  )[0] as string;
/** The trader's account of `life`'s token, and the trade's own wrapped-SOL account. */
const TOKENS = await associated(WALLET, LIFE.mint);
const WSOL = withSeed(WALLET, SEED, address(TOKEN_PROGRAM)) as string;
/** The trader's associated wrapped-SOL account, which no trade names any more. */
const ASSOCIATED_WSOL = await associated(WALLET, WRAPPED_SOL);

const hex = (bytes: ArrayLike<number>) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
/** A u64, lowest byte first, as hex. */
const u64 = (value: bigint) => hex(getU64Encoder().encode(value));

/** `swap`'s discriminator in the interface file. */
const SWAP = hex(swapOfIdl.discriminator);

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

/** `life`'s trade on its pool with the price in the floor's tick array, as plain values. */
const trade = async (input: Partial<TradeInput> & Pick<TradeInput, "side">) =>
  (await getTradeInstructionsFor(venue, BELOW, order(input))).map(plain);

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

/**
 * The System Program's instruction 2, Transfer, from the wallet to the
 * trade's account: a u32, then the lamports as a u64, lowest byte first.
 * The rent, and for a buy what it spends.
 */
const fund = (lamports: bigint) => ({
  program: SYSTEM_PROGRAM,
  accounts: [signsAndWrites(WALLET), writes(WSOL)],
  data: `02000000${u64(lamports)}`,
});

/**
 * The System Program's instruction 9, AllocateWithSeed, of the trade's
 * account: a u32, the base (the wallet), the seed as a u64 length and its
 * bytes, the space (165, a token account's) as a u64, and the owner (the
 * Token program). The wallet signs as the base.
 */
const allocate = {
  program: SYSTEM_PROGRAM,
  accounts: [writes(WSOL), signs(WALLET)],
  data:
    "09000000" +
    hex(getAddressEncoder().encode(address(WALLET))) +
    u64(BigInt(SEED.length)) +
    Buffer.from(SEED).toString("hex") +
    u64(165n) +
    hex(getAddressEncoder().encode(address(TOKEN_PROGRAM))),
};

/**
 * The Token program's instruction 18, InitializeAccount3: the account, for
 * wrapped SOL, held by the wallet (its address after the tag). Everything
 * in it above its rent is then wrapped SOL: no SyncNative.
 */
const initialize = {
  program: TOKEN_PROGRAM,
  accounts: [writes(WSOL), reads(WRAPPED_SOL)],
  data: "12" + hex(getAddressEncoder().encode(address(WALLET))),
};

/** How the trade's own account opens: with `lamports`, allocated, initialized. */
const open = (lamports: bigint) => [fund(lamports), allocate, initialize];

/** The Token program's instruction 9, CloseAccount: everything in the account goes to the wallet. */
const closeAccount = (account: string) => ({
  program: TOKEN_PROGRAM,
  accounts: [writes(account), writes(WALLET), signs(WALLET)],
  data: "09",
});

/** What a buy's swap names after its own accounts: the floor's tick array, then the top's. */
const BUY_ARRAYS = [LIFE.floorTickArray, LIFE.topTickArray];
/** What a sale's names from below the arrays' boundary: the floor's. */
const SALE_ARRAYS = [LIFE.floorTickArray];

/**
 * `swap`, its accounts in the interface file's order, then the tick arrays
 * it walks. `from` and `to` are the file's `user_token_in` and
 * `user_token_out`; `referral` its optional `referral`.
 */
const swap = (
  from: string,
  to: string,
  referral: Named,
  parameters: string,
  tickArrays: readonly string[]
) => ({
  program: DLMM_PRO as string,
  accounts: [
    writes(LIFE.pool), // pool
    reads(POOL_AUTHORITY), // pool_authority
    reads(DLMM_PRO), // tick_array_bitmap_extension: the pool has none
    writes(LIFE.reserveX), // reserve_x
    writes(LIFE.reserveY), // reserve_y
    writes(from), // user_token_in
    writes(to), // user_token_out
    referral, // referral
    reads(LIFE.mint), // token_x_mint
    reads(WRAPPED_SOL), // token_y_mint
    writes(LIFE.oracle), // oracle
    signs(WALLET), // user
    reads(TOKEN_PROGRAM), // token_x_program
    reads(TOKEN_PROGRAM), // token_y_program
    reads(MEMO_PROGRAM), // memo_program
    reads(EVENT_AUTHORITY), // event_authority
    reads(DLMM_PRO), // program
    ...tickArrays.map(writes),
  ],
  data: SWAP + parameters,
});
/** Anchor's stand-in for an optional account that is left out: the program itself, read-only. */
const NO_REFERRAL = reads(DLMM_PRO);
/** Devnet's referral account: the treasury's wrapped-SOL account. */
const REFERRAL_ACCOUNT = REFERRAL as string;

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
 * `swap`'s parameters for the trades below: the amount in and the least it
 * may bring, each a u64 with its lowest byte first, then the length of the
 * transfer-hook slices as a u32 (0: a Bench token has no hook).
 * - 1,500,000,000 is 0x59682f00, 403,333,661 is 0x180a621d.
 * - 413,675,549 is 0x18a8301d, 975,000 is 0x0ee098.
 */
const BUY_PARAMETERS = "002f685900000000" + "1d620a1800000000" + "00000000";
const SALE_PARAMETERS = "1d30a81800000000" + "98e00e0000000000" + "00000000";
const sale = {
  side: "sell",
  amountIn: 413_675_549n,
  minimumOut: 975_000n,
} as const;

describe("a DLMM Pro trade, written out by hand", () => {
  test("the trade's own wrapped-SOL account is the System Program's address with the seed, owned by the Token program; another seed, another account", async () => {
    expect(SEED).toHaveLength(16);
    // The address the swap names is worked out by hand from the wallet,
    // the seed and the Token program (above), never the associated one.
    expect(WSOL).not.toBe(ASSOCIATED_WSOL);
    const other = await getTradeInstructionsFor(
      venue,
      BELOW,
      order({ side: "buy", wsol: { seed: "ffffffffffffffff", rent: RENT } })
    );
    const otherAccount = withSeed(
      WALLET,
      "ffffffffffffffff",
      address(TOKEN_PROGRAM)
    );
    expect(otherAccount).not.toBe(WSOL);
    expect(other[4].accounts![5].address).toBe(otherAccount);
  });

  describe("a buy", () => {
    test("creates the token account if it is missing, opens its own wrapped-SOL account with the SOL in it, swaps it for the token and closes that account", async () => {
      expect(SWAP).toBe("f8c69e91e17587c8");
      expect(await trade({ side: "buy" })).toEqual([
        createAccount(TOKENS, LIFE.mint),
        ...open(RENT + 1_500_000_000n),
        // Wrapped SOL in, the token out.
        swap(WSOL, TOKENS, NO_REFERRAL, BUY_PARAMETERS, BUY_ARRAYS),
        closeAccount(WSOL),
      ]);
    });

    test("wraps exactly what it trades, on top of the rent", async () => {
      for (const [amountIn, lamportsHex] of [
        [1n, "0100000000000000"],
        // 0.001 SOL and 100 SOL.
        [1_000_000n, "40420f0000000000"],
        [100_000_000_000n, "00e8764817000000"],
        // The most a buy can wrap: the account's rent on top fills a u64.
        [(1n << 64n) - 1n - RENT, u64((1n << 64n) - 1n - RENT)],
      ] as const) {
        const instructions = await trade({ side: "buy", amountIn });
        expect(instructions[1]).toEqual(fund(RENT + amountIn));
        expect(instructions[4].data).toBe(
          SWAP + lamportsHex + "1d620a1800000000" + "00000000"
        );
      }
      // One lamport more, and what the account would open with isn't a u64.
      await expect(
        trade({ side: "buy", amountIn: (1n << 64n) - RENT })
      ).rejects.toThrow(RangeError);
    });

    test("never closes the token account, whatever it is told", async () => {
      const expected = await trade({ side: "buy" });
      expect(await trade({ side: "buy", sellsAll: true })).toEqual(expected);
      expect(await trade({ side: "buy", sellsAll: false })).toEqual(expected);
      expect(expected).toHaveLength(6);
      expect(expected).not.toContainEqual(closeAccount(TOKENS));
    });
  });

  test("a sale from the member's other account of the token sells from it, and a sale of everything closes it; a buy pays into the associated one all the same (round 2 of the second review's H-04)", async () => {
    const OTHER_ACCOUNT = withSeed(
      WALLET,
      LIFE.mint.slice(0, 32),
      address(TOKEN_PROGRAM)
    ) as string;
    const from = address(OTHER_ACCOUNT);
    expect(await trade({ ...sale, tokenAccount: from })).toEqual([
      ...open(RENT),
      swap(OTHER_ACCOUNT, WSOL, NO_REFERRAL, SALE_PARAMETERS, SALE_ARRAYS),
      closeAccount(WSOL),
    ]);
    expect(
      await trade({ ...sale, tokenAccount: from, sellsAll: true })
    ).toEqual([
      ...open(RENT),
      swap(OTHER_ACCOUNT, WSOL, NO_REFERRAL, SALE_PARAMETERS, SALE_ARRAYS),
      closeAccount(WSOL),
      closeAccount(OTHER_ACCOUNT),
    ]);
    expect(await trade({ side: "buy", tokenAccount: from })).toEqual(
      await trade({ side: "buy" })
    );
  });

  test("no trade names the member's associated wrapped-SOL account: a close authority someone else set on it can't stop one (the second review's H-04)", async () => {
    for (const input of [
      { side: "buy" } as const,
      { side: "buy", referralAccount: REFERRAL } as const,
      sale,
      { ...sale, sellsAll: true },
      { side: "buy", protection: TIP } as const,
    ])
      for (const instruction of await trade(input))
        expect(instruction.accounts.map(([account]) => account)).not.toContain(
          ASSOCIATED_WSOL
        );
  });

  describe("a sale", () => {
    test("opens its own wrapped-SOL account with the rent, swaps the token for SOL into it and closes it", async () => {
      expect(await trade(sale)).toEqual([
        ...open(RENT),
        // The token in, wrapped SOL out.
        swap(TOKENS, WSOL, NO_REFERRAL, SALE_PARAMETERS, SALE_ARRAYS),
        closeAccount(WSOL),
      ]);
    });

    test("of everything also closes the token account, after the swap and last", async () => {
      expect(await trade({ ...sale, sellsAll: true })).toEqual([
        ...open(RENT),
        swap(TOKENS, WSOL, NO_REFERRAL, SALE_PARAMETERS, SALE_ARRAYS),
        closeAccount(WSOL),
        closeAccount(TOKENS),
      ]);
      // A sale of a part: the same, without the last close.
      expect(await trade({ ...sale, sellsAll: false })).toEqual([
        ...open(RENT),
        swap(TOKENS, WSOL, NO_REFERRAL, SALE_PARAMETERS, SALE_ARRAYS),
        closeAccount(WSOL),
      ]);
    });

    test("of a part leaves the token account open", async () => {
      const partial = await trade(sale);
      expect(await trade({ ...sale, sellsAll: false })).toEqual(partial);
      expect(await trade({ ...sale, sellsAll: undefined })).toEqual(partial);
      expect(partial).toHaveLength(5);
      expect(partial).not.toContainEqual(closeAccount(TOKENS));
    });

    test("wraps nothing but the rent its own account borrows, and creates no token account: there is one, or nothing to sell", async () => {
      for (const sellsAll of [false, true]) {
        const instructions = await trade({ ...sale, sellsAll });
        expect(
          instructions.filter(
            (instruction) => instruction.program === SYSTEM_PROGRAM
          )
        ).toEqual([fund(RENT), allocate]);
        expect(instructions).not.toContainEqual(
          createAccount(TOKENS, LIFE.mint)
        );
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
      for (const side of ["buy", "sell"] as const)
        for (const tipAccount of JITO_TIP_ACCOUNTS)
          for (const tipLamports of [1_000n, 77_777n, 500_000n]) {
            const instructions = await getTradeInstructionsFor(
              venue,
              BELOW,
              order({ side, protection: { tipAccount, tipLamports } })
            );
            // Last, and the System Program's: never part of the swap.
            expect(instructions.at(-1)!.programAddress).toBe(
              address(SYSTEM_PROGRAM)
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
        getTradeInstructionsFor(
          venue,
          BELOW,
          order({
            side: "buy",
            protection: {
              tipAccount: address(TREASURY),
              tipLamports: 50_000n,
            },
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
          getTradeInstructionsFor(
            venue,
            BELOW,
            order({ side: "buy", protection: { ...TIP, tipLamports } })
          )
        ).rejects.toThrow("A trade tips between 1000 and 500000 lamports");
    });
  });

  describe("the referral account", () => {
    test("is named in the swap's optional place, writable, when the caller gives one", async () => {
      expect(await findReferralAccount(address(TREASURY))).toBe(REFERRAL);
      const buy = await trade({ side: "buy", referralAccount: REFERRAL });
      expect(buy[4]).toEqual(
        swap(WSOL, TOKENS, writes(REFERRAL_ACCOUNT), BUY_PARAMETERS, BUY_ARRAYS)
      );
      const sold = await trade({ ...sale, referralAccount: REFERRAL });
      expect(sold[3]).toEqual(
        swap(
          TOKENS,
          WSOL,
          writes(REFERRAL_ACCOUNT),
          SALE_PARAMETERS,
          SALE_ARRAYS
        )
      );
      // The eighth of the swap's own accounts, and in no other instruction.
      expect(buy[4].accounts[7]).toEqual(writes(REFERRAL_ACCOUNT));
      for (const instructions of [buy, sold])
        expect(
          instructions.filter((instruction) =>
            instruction.accounts.some(
              ([account]) => account === REFERRAL_ACCOUNT
            )
          )
        ).toHaveLength(1);
    });

    test("is the program itself, read-only, when the caller gives none", async () => {
      const buy = await trade({ side: "buy", referralAccount: null });
      expect(buy[4].accounts[7]).toEqual(NO_REFERRAL);
      const sold = await trade({ ...sale, referralAccount: null });
      expect(sold[3].accounts[7]).toEqual(NO_REFERRAL);
      for (const instructions of [buy, sold])
        expect(JSON.stringify(instructions)).not.toContain(REFERRAL_ACCOUNT);
    });

    test("changes nothing else in the trade", async () => {
      const without = (instructions: Awaited<ReturnType<typeof trade>>) =>
        instructions.map((instruction) =>
          instruction.program === DLMM_PRO
            ? {
                ...instruction,
                accounts: instruction.accounts.filter((_, i) => i !== 7),
              }
            : instruction
        );
      for (const input of [
        { side: "buy" } as const,
        sale,
        { ...sale, sellsAll: true },
      ])
        expect(
          without(await trade({ ...input, referralAccount: REFERRAL }))
        ).toEqual(without(await trade({ ...input, referralAccount: null })));
    });
  });

  describe("the swap's parameters", () => {
    /** The swap of a trade, and its data after the discriminator. */
    const parametersOf = async (
      input: Partial<TradeInput> & Pick<TradeInput, "side">
    ) => {
      const swaps = (await trade(input)).filter(
        (instruction) => instruction.program === DLMM_PRO
      );
      expect(swaps).toHaveLength(1);
      expect(swaps[0].data.startsWith(SWAP)).toBe(true);
      // 8 bytes of discriminator, two u64 and one u32: 28 bytes.
      expect(swaps[0].data).toHaveLength(56);
      return swaps[0].data.slice(SWAP.length);
    };

    test("the amount, the minimum, and no transfer-hook slices: the swap fills all of it or fails", async () => {
      for (const side of ["buy", "sell"] as const) {
        expect(await parametersOf({ side, amountIn: 1n, minimumOut: 1n })).toBe(
          "0100000000000000" + "0100000000000000" + "00000000"
        );
        // The largest u64 in, 2^63 out at least (with no rent on top of a
        // buy's, which would make its account's lamports more than a u64).
        expect(
          await parametersOf({
            side,
            amountIn: (1n << 64n) - 1n,
            minimumOut: 1n << 63n,
            wsol: { seed: SEED, rent: 0n },
          })
        ).toBe("ffffffffffffffff" + "0000000000000080" + "00000000");
        // 0x0102030405060708 and 0x1112131415161718: no byte out of place.
        expect(
          await parametersOf({
            side,
            amountIn: 0x0102030405060708n,
            minimumOut: 0x1112131415161718n,
          })
        ).toBe("0807060504030201" + "1817161514131211" + "00000000");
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
      expect(
        await parametersOf({ side: "buy", minimumOut: 403_333_660n })
      ).toBe("002f685900000000" + "1c620a1800000000" + "00000000");
      expect(
        await parametersOf({ side: "buy", minimumOut: 403_333_662n })
      ).toBe("002f685900000000" + "1e620a1800000000" + "00000000");
      // On this pool, the minimum of DLMM Pro's own quote for the buy.
      const quoted = quoteBuy(BELOW, 1_500_000_000n)!.amountOut;
      expect(
        await parametersOf({ side: "buy", minimumOut: minimumOut(quoted) })
      ).toBe("002f685900000000" + u64(minimumOut(quoted)) + "00000000");
    });

    test("a trade without a minimum, or of nothing, isn't built", async () => {
      const tooMuch = 1n << 64n;
      for (const side of ["buy", "sell"] as const) {
        for (const minimum of [0n, -1n, tooMuch])
          await expect(
            getTradeInstructionsFor(
              venue,
              BELOW,
              order({ side, minimumOut: minimum })
            )
          ).rejects.toThrow(RangeError);
        for (const amountIn of [0n, -1n, tooMuch])
          await expect(
            getTradeInstructionsFor(venue, BELOW, order({ side, amountIn }))
          ).rejects.toThrow(RangeError);
        // The smallest and the largest there are: a buy's with the rent of
        // its own account on top.
        for (const amount of [1n, tooMuch - 1n - (side === "buy" ? RENT : 0n)])
          expect(
            await getTradeInstructionsFor(
              venue,
              BELOW,
              order({ side, amountIn: amount, minimumOut: amount })
            )
          ).toHaveLength(side === "buy" ? 6 : 5);
      }
      await expect(
        getTradeInstructionsFor(
          venue,
          BELOW,
          order({ side: "buy", minimumOut: 0n })
        )
      ).rejects.toThrow("the least it may bring");
      await expect(
        getTradeInstructionsFor(
          venue,
          BELOW,
          order({ side: "sell", amountIn: 0n })
        )
      ).rejects.toThrow("Not an amount to trade");
    });
  });

  describe("who signs and who pays", () => {
    test("the trader alone signs: every instruction's signer is their wallet, and it is the transaction's only signature", async () => {
      for (const input of [
        order({ side: "buy" }),
        order({ side: "buy", referralAccount: REFERRAL }),
        order(sale),
        order({ ...sale, sellsAll: true }),
        // A large trade's tip is the wallet's too, signed the same way.
        order({ side: "buy", protection: TIP }),
        order({ ...sale, sellsAll: true, protection: TIP }),
      ]) {
        const instructions = await getTradeInstructionsFor(venue, BELOW, input);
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
        DLMM_PRO,
      ];
      // The member's wallet and token account, the trade's own wrapped-SOL
      // account, and the pool's own: its reserves, its oracle and the tick
      // arrays the swap walks.
      const written = [
        WALLET,
        TOKENS,
        WSOL,
        LIFE.pool,
        LIFE.reserveX,
        LIFE.reserveY,
        LIFE.oracle,
        LIFE.floorTickArray,
        LIFE.topTickArray,
      ];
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
        LIFE.pool,
        LIFE.reserveX,
        LIFE.reserveY,
        LIFE.oracle,
        LIFE.floorTickArray,
        LIFE.topTickArray,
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

  test("a token on DLMM Pro: DLMM Pro's swap, wrapped as written out above, for a buy and for a sale, with and without what a trade can carry", async () => {
    const buy = (referral: Named) => [
      createAccount(TOKENS, LIFE.mint),
      ...open(RENT + 1_500_000_000n),
      swap(WSOL, TOKENS, referral, BUY_PARAMETERS, BUY_ARRAYS),
      closeAccount(WSOL),
    ];
    const sold = (referral: Named) => [
      ...open(RENT),
      swap(TOKENS, WSOL, referral, SALE_PARAMETERS, SALE_ARRAYS),
      closeAccount(WSOL),
    ];
    const cases: [
      Partial<TradeInput> & Pick<TradeInput, "side">,
      Awaited<ReturnType<typeof trade>>,
    ][] = [
      [{ side: "buy" }, buy(NO_REFERRAL)],
      [
        { side: "buy", referralAccount: REFERRAL },
        buy(writes(REFERRAL_ACCOUNT)),
      ],
      [sale, sold(NO_REFERRAL)],
      [
        { ...sale, referralAccount: REFERRAL, sellsAll: true },
        [...sold(writes(REFERRAL_ACCOUNT)), closeAccount(TOKENS)],
      ],
      [{ side: "buy", protection: TIP }, [...buy(NO_REFERRAL), tipTransfer]],
    ];
    for (const [input, expected] of cases)
      expect(await trade(input)).toEqual(expected);
  });
});

/** A trade's largest transaction (below), in bytes: a buy's, and a sale of everything's. */
const BUY_WORST_BYTES = 1_086;
const SALE_WORST_BYTES = 1_018;

describe("a trade's size (the second review's H-04: its own wrapped-SOL account in three instructions)", () => {
  /**
   * The largest a trade gets: a pool with a bitmap extension (the swap
   * names it), a referral account, a private trade's tip, and the longest
   * seed there is. In the version 1 message the page sends (send.ts), with
   * the resource limits it sets.
   */
  test("every trade fits a version 1 transaction, and a legacy packet's 1,232 bytes too", async () => {
    const token = recordedToken("calls-with-extension");
    const pool = recordedBenchPool(
      (
        DLMM_RECORD.calls as {
          token: string;
          instruction: string;
          pool?: string;
        }[]
      ).find(
        (call) =>
          call.token === token.name && call.instruction === "dlmm_withdraw_all"
      ) as unknown as Parameters<typeof recordedBenchPool>[0]
    );
    expect(pool.bitmapExtensionInitialized).toBeTrue();
    const at = venueOf({ mint: token.mint, pool: token.pool, amm: 1 });
    const sizes: number[] = [];
    for (const input of [
      { side: "buy" } as const,
      { side: "sell", sellsAll: true } as const,
    ]) {
      const instructions = await getTradeInstructionsFor(
        at,
        pool,
        order({
          ...input,
          referralAccount: REFERRAL,
          protection: {
            tipAccount: JITO_TIP_ACCOUNTS[0],
            tipLamports: 500_000n,
          },
          wsol: { seed: "f".repeat(32), rent: RENT },
        })
      );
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
          (m) => appendTransactionMessageInstructions(instructions, m),
          (m) => fillTransactionMessageProvisoryResourceLimits(m)
        )
      );
      const size = getTransactionSize(transaction);
      expect(size).toBeLessThanOrEqual(getTransactionSizeLimit(transaction));
      expect(size).toBeLessThanOrEqual(1_232);
      sizes.push(size);
    }
    // Written down: a buy's and a sale of everything's worst case.
    expect(sizes).toEqual([BUY_WORST_BYTES, SALE_WORST_BYTES]);
  });
});
