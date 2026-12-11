/**
 * The swap instruction against Meteora's SDK and against DLMM Pro's
 * interface file. For made-up Bench pools in several states,
 * spike/scripts/22-dlmm-vectors.ts had the SDK's own client build the swap
 * (pool.swap) and wrote it down (sdk-parity.vectors.json); the instruction
 * built here for the same trade must be the same, account by account and
 * byte by byte. Then the accounts' order and roles against the interface
 * file itself. No network:
 *   bun test --conditions=react-server app/lib/dlmm
 *
 * That the program fills swaps built this way exactly as quoted is for the
 * end-to-end tests, on a local chain.
 */
import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  createNoopSigner,
  type Instruction,
} from "@solana/kit";
import { TOKEN_PROGRAM_ADDRESS, WSOL_MINT_ADDRESS } from "../launch-addresses";
import { findTraderAccounts } from "../trade/instructions";
import {
  findDlmmBitmapExtensionAddress,
  findDlmmOracleAddress,
  findDlmmTickArrayAddress,
} from "./addresses";
import { swapTickArraysOf } from "./pool";
import { DLMM_PRO_PROGRAM_ADDRESS, SWAP_DISCRIMINATOR } from "./program";
import { getDlmmSwapInstruction } from "./swap";
import { INTERFACE_FILE, structLayout } from "./test-interface";
import { VECTORS, key, poolNamed, toHex } from "./test-pools";

const TRADER = address("GUC7b3Lo2dzXpDx2wA9hccJ5xZZMgsadDkPdMih8TsNC");
const REFERRAL = address("8JFFpPqHagJ52oPZ5M5QsWRVkhJMp3UJmSgKxw4bcJd2");

/** An instruction's accounts as the vectors write them. */
const accountsOf = (instruction: Instruction) =>
  (instruction.accounts ?? []).map((account) => ({
    address: account.address as string,
    signer:
      account.role === AccountRole.READONLY_SIGNER ||
      account.role === AccountRole.WRITABLE_SIGNER,
    writable:
      account.role === AccountRole.WRITABLE ||
      account.role === AccountRole.WRITABLE_SIGNER,
  }));

describe("the swap as Meteora's SDK builds it", () => {
  test("the vectors hold buys and sales, with and without a referral account, a bitmap extension, one tick array and two", () => {
    const swaps = VECTORS.swapInstructions;
    expect(swaps.length).toBeGreaterThan(8);
    expect(new Set(swaps.map((swap) => swap.side))).toEqual(
      new Set(["buy", "sell"])
    );
    expect(swaps.some((swap) => swap.referral !== "")).toBe(true);
    expect(swaps.some((swap) => swap.referral === "")).toBe(true);
    expect(
      swaps.some((swap) => swap.state === "with-the-bitmap-extension")
    ).toBe(true);
    // 17 accounts of its own, then the tick arrays.
    expect(new Set(swaps.map((swap) => swap.accounts.length))).toEqual(
      new Set([18, 19])
    );
    expect(new Set(swaps.map((swap) => swap.tickSpacing))).toEqual(
      new Set([32, 64])
    );
  });

  test("every swap: the same program, accounts, roles and data", async () => {
    for (const vector of VECTORS.swapInstructions) {
      const pool = poolNamed(vector.state, vector.tickSpacing);
      const instruction = await getDlmmSwapInstruction(pool, {
        trader: createNoopSigner(key(vector.user)),
        side: vector.side as "buy" | "sell",
        amountIn: BigInt(vector.amountIn),
        minimumOut: BigInt(vector.minimumOut),
        referralAccount: vector.referral === "" ? null : key(vector.referral),
      });
      const at = `${vector.state}/${vector.tickSpacing} ${vector.side}`;
      expect({
        at,
        programAddress: instruction.programAddress as string,
        data: toHex(new Uint8Array(instruction.data ?? [])),
        accounts: accountsOf(instruction),
      }).toEqual({
        at,
        programAddress: vector.programAddress,
        data: vector.data,
        accounts: vector.accounts,
      });
    }
  });
});

describe("the swap against the interface file", () => {
  const swap = INTERFACE_FILE.instructions.find(
    (instruction) => instruction.name === "swap"
  )!;
  const listed = swap.accounts as {
    name: string;
    writable?: boolean;
    signer?: boolean;
    optional?: boolean;
    address?: string;
  }[];
  const pool = poolNamed("fresh");
  const build = (
    set: Partial<Parameters<typeof getDlmmSwapInstruction>[1]> = {},
    of = pool
  ) =>
    getDlmmSwapInstruction(of, {
      trader: createNoopSigner(TRADER),
      side: "buy",
      amountIn: 1_000_000_000n,
      minimumOut: 199_000_000n,
      referralAccount: REFERRAL,
      ...set,
    });

  test("its accounts are the file's, in the file's order, each with the file's role", async () => {
    const instruction = await build();
    const accounts = accountsOf(instruction);
    expect(listed.map((account) => account.name)).toEqual([
      "pool",
      "pool_authority",
      "tick_array_bitmap_extension",
      "reserve_x",
      "reserve_y",
      "user_token_in",
      "user_token_out",
      "referral",
      "token_x_mint",
      "token_y_mint",
      "oracle",
      "user",
      "token_x_program",
      "token_y_program",
      "memo_program",
      "event_authority",
      "program",
    ]);
    const trader = await findTraderAccounts(TRADER, pool.mint);
    const named: Record<string, string> = {
      pool: pool.address,
      // No bitmap extension in this pool: the program itself stands in.
      tick_array_bitmap_extension: DLMM_PRO_PROGRAM_ADDRESS,
      reserve_x: pool.reserveX,
      reserve_y: pool.reserveY,
      // A buy pays wrapped SOL and is paid tokens.
      user_token_in: trader.wsol,
      user_token_out: trader.tokens,
      referral: REFERRAL,
      token_x_mint: pool.mint,
      token_y_mint: WSOL_MINT_ADDRESS,
      oracle: await findDlmmOracleAddress(pool.address),
      user: TRADER,
      token_x_program: TOKEN_PROGRAM_ADDRESS,
      token_y_program: TOKEN_PROGRAM_ADDRESS,
      program: DLMM_PRO_PROGRAM_ADDRESS,
    };
    listed.forEach((account, i) => {
      const built = accounts[i];
      // An address the file fixes, or the one the trade names.
      if (account.address) expect(built.address).toBe(account.address);
      else if (account.name !== "event_authority")
        expect(`${account.name}: ${built.address}`).toBe(
          `${account.name}: ${named[account.name]}`
        );
      expect(`${account.name} signs: ${built.signer}`).toBe(
        `${account.name} signs: ${account.signer ?? false}`
      );
      // An optional account that is left out is the program, read only.
      const left =
        account.optional && built.address === DLMM_PRO_PROGRAM_ADDRESS;
      expect(`${account.name} writable: ${built.writable}`).toBe(
        `${account.name} writable: ${left ? false : (account.writable ?? false)}`
      );
    });
    // Then the tick arrays, writable: the floor's and the top's.
    const tickArrays = accounts.slice(listed.length);
    expect(tickArrays).toEqual(
      await Promise.all(
        [pool.floor.tickArrayIndex, pool.top.tickArrayIndex].map(
          async (index) => ({
            address: (await findDlmmTickArrayAddress(
              pool.address,
              index
            )) as string,
            signer: false,
            writable: true,
          })
        )
      )
    );
    // Only the trader signs, and their signer rides on the account.
    expect(accounts.filter((account) => account.signer)).toHaveLength(1);
    const user = (instruction.accounts ?? [])[11] as { signer?: unknown };
    expect(user.signer).toBeDefined();
  });

  test("its data: the discriminator, the amount, the least to bring, and no transfer hook accounts", async () => {
    const instruction = await build();
    const data = new Uint8Array(instruction.data ?? []);
    expect(data).toHaveLength(28);
    expect([...data.subarray(0, 8)]).toEqual([...SWAP_DISCRIMINATOR]);
    const view = new DataView(data.buffer, data.byteOffset);
    expect(view.getBigUint64(8, true)).toBe(1_000_000_000n);
    expect(view.getBigUint64(16, true)).toBe(199_000_000n);
    // An empty list: its length, a u32.
    expect(view.getUint32(24, true)).toBe(0);
    // The arguments the file gives the instruction, in its order.
    expect(swap.args.map((arg) => arg.name)).toEqual([
      "parameters",
      "remaining_accounts_info",
    ]);
    expect(
      structLayout("SwapExactInParameters").fields.map((field) => [
        field.path,
        field.offset,
        field.kind,
      ])
    ).toEqual([
      ["inputAmount", 0, "u64"],
      ["minimumOutputAmount", 8, "u64"],
    ]);
  });

  test("a sale runs the other way, and names the floor's tick array alone", async () => {
    const after = poolNamed("after-10-sol");
    const accounts = accountsOf(await build({ side: "sell" }, after));
    const trader = await findTraderAccounts(TRADER, after.mint);
    expect(accounts[5].address).toBe(trader.tokens);
    expect(accounts[6].address).toBe(trader.wsol);
    expect(accounts.slice(17)).toEqual([
      {
        address: (await findDlmmTickArrayAddress(
          after.address,
          after.floor.tickArrayIndex
        )) as string,
        signer: false,
        writable: true,
      },
    ]);
  });

  test("without a referral account the program stands in, read only", async () => {
    const accounts = accountsOf(await build({ referralAccount: null }));
    expect(accounts[7]).toEqual({
      address: DLMM_PRO_PROGRAM_ADDRESS,
      signer: false,
      writable: false,
    });
  });

  test("the bitmap extension is named if and only if the pool says it has one", async () => {
    const without = poolNamed("after-10-sol");
    const withOne = poolNamed("with-the-bitmap-extension");
    expect(without.bitmapExtensionInitialized).toBe(false);
    expect(withOne.bitmapExtensionInitialized).toBe(true);
    expect(accountsOf(await build({}, without))[2]).toEqual({
      address: DLMM_PRO_PROGRAM_ADDRESS,
      signer: false,
      writable: false,
    });
    expect(accountsOf(await build({}, withOne))[2]).toEqual({
      address: (await findDlmmBitmapExtensionAddress(
        withOne.address
      )) as string,
      signer: false,
      writable: true,
    });
  });

  test("the tick arrays are the ones the pool's state asks for, unless others are named", async () => {
    // Above the floor's tick array a buy names the top's alone.
    const above = poolNamed("past-the-floor-array");
    expect(swapTickArraysOf(above, "buy")).toEqual([above.top.tickArrayIndex]);
    expect(accountsOf(await build({}, above))).toHaveLength(18);
    // Naming both, as a buy below does, is the caller's choice.
    const both = accountsOf(
      await build(
        {
          tickArrayIndexes: [
            above.floor.tickArrayIndex,
            above.top.tickArrayIndex,
          ],
        },
        above
      )
    );
    expect(both).toHaveLength(19);
    expect(both.slice(17).map((account) => account.address)).toEqual([
      await findDlmmTickArrayAddress(above.address, above.floor.tickArrayIndex),
      await findDlmmTickArrayAddress(above.address, above.top.tickArrayIndex),
    ]);
  });

  test("no amount of nothing, and none that isn't a u64", async () => {
    const U64_MAX = (1n << 64n) - 1n;
    for (const amountIn of [0n, -1n, U64_MAX + 1n])
      await expect(build({ amountIn })).rejects.toThrow(RangeError);
    for (const minimumOut of [-1n, U64_MAX + 1n])
      await expect(build({ minimumOut })).rejects.toThrow(RangeError);
    // A least amount of nothing is a swap the program takes: a member's
    // trade never asks for it (../trade/quote.ts: minimumOut).
    const data = new Uint8Array((await build({ minimumOut: 0n })).data ?? []);
    expect([...data.subarray(16, 24)]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    const most = new Uint8Array(
      (await build({ amountIn: U64_MAX })).data ?? []
    );
    expect([...most.subarray(8, 16)]).toEqual(Array(8).fill(255));
  });
});
