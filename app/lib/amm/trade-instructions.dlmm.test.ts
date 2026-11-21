/**
 * A trade's instructions on a token whose pool is on DLMM Pro
 * (trade-instructions.ts), held against what is written out here by hand:
 * DLMM Pro's `swap` with its accounts in the order and with the roles of
 * its interface file (anchor/idls/dlmm_pro.json), each pool account as the
 * program's own test recorded it against mainnet's DLMM Pro
 * (anchor/programs/bench/tests/fixtures/dlmm.vectors.json: tokens[]), and
 * the member's two accounts as the Token program derives them; around it
 * exactly what a DAMM v2 trade has around its swap
 * (app/lib/trade/instructions.ts). No network:
 *   bun test --conditions=react-server app/lib/amm/trade-instructions.dlmm.test.ts
 */
import { describe, expect, test } from "bun:test";
import { findAssociatedTokenPda } from "@solana-program/token";
import {
  AccountRole,
  address,
  createNoopSigner,
  getU32Encoder,
  getU64Encoder,
  type Address,
  type Instruction,
} from "@solana/kit";
import idl from "../../../anchor/idls/dlmm_pro.json";
import { stateNamed, poolNamed } from "../dlmm/test-pools";
import { JITO_TIP_ACCOUNTS } from "../jito/tip";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import { getTradeInstructions, type TradeInput } from "../trade/instructions";
import {
  DLMM_RECORD,
  recordedBenchPool,
  recordedToken,
} from "../trade/test-dlmm-pools";
import { RECORDED_POOLS } from "../trade/test-pools";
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

/** `swap` as the interface file has it: its discriminator, and each account's name and roles. */
const swapOfIdl = idl.instructions.find((entry) => entry.name === "swap")!;

/** The member's associated token accounts for the token and for wrapped SOL. */
async function memberAccounts(mint: Address) {
  const of = async (one: Address) =>
    (
      await findAssociatedTokenPda({
        owner: trader.address,
        mint: one,
        tokenProgram: TOKEN_PROGRAM_ADDRESS,
      })
    )[0];
  return { tokens: await of(mint), wsol: await of(WSOL_MINT_ADDRESS) };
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

  test("around the swap, exactly what a DAMM v2 buy has around its own: the two accounts made where missing, the SOL wrapped, the wrapped SOL closed", async () => {
    const input = order({ side: "buy" });
    const built = await getTradeInstructionsFor(venue, BELOW, input);
    const damm = await getTradeInstructions(
      { mint: LIFE.mint, pool: LIFE.pool },
      input
    );
    expect(built).toHaveLength(6);
    expect(damm).toHaveLength(6);
    for (const at of [0, 1, 2, 3, 5]) expect(built[at]).toEqual(damm[at]);
    // The member alone signs, in the swap too.
    const signer = built[4].accounts!.find(
      (account) => account.role === AccountRole.READONLY_SIGNER
    );
    expect(signer && "signer" in signer && signer.signer).toBe(trader);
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
      expect(built).toHaveLength(3);
      expect(accountsOf(built[1])).toEqual(
        await expectedSwap(LIFE, "sell", [LIFE.floorTickArray])
      );
      expect(built[1].data).toEqual(swapData(1_000_000n, 403_333_661n));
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
    expect(built[1].accounts!.slice(17).map(({ address }) => address)).toEqual(
      [state.topTickArrayAddress, state.floorTickArrayAddress].map((one) =>
        address(one)
      )
    );
  });

  test("around the swap, exactly what a DAMM v2 sale has: the wrapped-SOL account made and closed, and with a sale of everything the token account closed last", async () => {
    for (const sellsAll of [false, true]) {
      const input = order({ side: "sell", sellsAll });
      const built = await getTradeInstructionsFor(venue, PAST, input);
      const damm = await getTradeInstructions(
        { mint: LIFE.mint, pool: LIFE.pool },
        input
      );
      expect(built).toHaveLength(sellsAll ? 4 : 3);
      expect(built.length).toBe(damm.length);
      for (const [at, instruction] of built.entries())
        if (at !== 1) expect(instruction).toEqual(damm[at]);
    }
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
      expect(accountsOf(built[side === "buy" ? 4 : 1])).toEqual(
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

  test("a private trade's tip, last, as on DAMM v2", async () => {
    const protection = {
      tipLamports: 25_000n,
      tipAccount: JITO_TIP_ACCOUNTS[0],
    };
    for (const side of ["buy", "sell"] as const) {
      const input = order({ side, protection });
      const built = await getTradeInstructionsFor(venue, PAST, input);
      const damm = await getTradeInstructions(
        { mint: LIFE.mint, pool: LIFE.pool },
        input
      );
      expect(built.at(-1)).toEqual(damm.at(-1));
      expect(built.at(-1)!.programAddress).not.toBe(DLMM_PRO);
    }
  });
});

describe("what isn't built", () => {
  test("a trade of nothing, or without at least one unit asked back, as on DAMM v2", async () => {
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

  test("a pool that isn't the token's own on DLMM Pro, and a DAMM v2 pool where the token is on DLMM Pro, or the other way round", async () => {
    const other = recordedBenchPool(DLMM_RECORD.launches[0]);
    // Another token's DLMM Pro pool, or this pool under another mint.
    await expect(
      getTradeInstructionsFor(venue, other, order({ side: "buy" }))
    ).rejects.toThrow("isn't the token's own pool");
    await expect(
      getTradeInstructionsFor(
        venueOf({ mint: other.mint, pool: LIFE.pool, amm: 1 }),
        BELOW,
        order({ side: "buy" })
      )
    ).rejects.toThrow("isn't the token's own pool");
    // A DAMM v2 pool for a token on DLMM Pro.
    await expect(
      getTradeInstructionsFor(venue, RECORDED_POOLS[0], order({ side: "buy" }))
    ).rejects.toThrow("isn't the token's own pool");
    // A DLMM Pro pool for a token on DAMM v2.
    await expect(
      getTradeInstructionsFor(
        venueOf({ mint: LIFE.mint, pool: LIFE.pool, amm: 0 }),
        BELOW,
        order({ side: "buy" })
      )
    ).rejects.toThrow("isn't the token's own pool");
  });
});
