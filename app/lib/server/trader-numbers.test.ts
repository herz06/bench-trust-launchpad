import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findTokenStatePda,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import type { ChainAccount } from "./token-chain";
import {
  createTraderNumbers,
  TRADER_NO_NUMBER_MS,
  TRADER_NUMBERS_KEPT,
} from "./trader-numbers";

const ANNA = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BEN = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const CARL = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const MINT = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;

const stateAddress = async (owner: Address) =>
  (await findTokenStatePda({ owner }))[0];

function tokenState(owner: Address, number: number): ChainAccount {
  return {
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: 1_600_000n,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        owner,
        mint: MINT,
        number,
        phase: SalePhase.Open,
        createdAt: 1_762_700_000n,
        bump: 255,
        tokenVaultBump: 254,
        saleVaultBump: 253,
        presaleTotal: 0n,
        depositors: 0,
        closedAt: 0n,
        reserved: new Uint8Array(44),
      })
    ),
  } as ChainAccount;
}

/** A chain and a database a test fills, which write down what they were asked. */
function world() {
  const chain = new Map<Address, ChainAccount>();
  const members = new Map<string, { tokenNumber: number }>();
  const state = {
    time: 1_762_810_830_000,
    chainReads: [] as Address[][],
    memberReads: [] as string[][],
    chainFails: false,
    membersFail: false,
  };
  const traders = createTraderNumbers({
    async accounts(addresses) {
      state.chainReads.push([...addresses]);
      if (state.chainFails) throw new Error("fetch failed: rpc-secret");
      return addresses.map((address) => chain.get(address) ?? null);
    },
    async membersForWallets(wallets) {
      state.memberReads.push([...wallets]);
      if (state.membersFail) throw new Error("wallets: unreadable");
      return new Map(
        wallets.flatMap((wallet) =>
          members.has(wallet) ? [[wallet, members.get(wallet)!] as const] : []
        )
      );
    },
    now: () => state.time,
  });
  /** `owner` owns token `number` on the chain; in Bench's database they have `recorded`. */
  const give = async (owner: Address, number: number, recorded?: number) => {
    chain.set(await stateAddress(owner), tokenState(owner, number));
    if (recorded !== undefined) members.set(owner, { tokenNumber: recorded });
  };
  return { traders, chain, members, state, give };
}

let logged: ReturnType<typeof spyOn>;
beforeEach(() => {
  logged = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => logged.mockRestore());

describe("the token number of a trader's wallet", () => {
  test("where the chain and Bench's database agree; a wallet without one is absent", async () => {
    const w = world();
    await w.give(ANNA, 9, 9);
    const numbers = await w.traders.numbers([ANNA, BEN, ANNA]);
    expect([...numbers]).toEqual([[ANNA, 9]]);
    // One request for both wallets' token states, and the database is asked
    // only about the wallet the chain names.
    expect(w.state.chainReads).toEqual([
      [await stateAddress(ANNA), await stateAddress(BEN)],
    ]);
    expect(w.state.memberReads).toEqual([[ANNA]]);
  });

  test("a number the chain and the database don't agree on is no number", async () => {
    const w = world();
    // The chain's token 12, a member whose number is 13; and one no member's.
    await w.give(ANNA, 12, 13);
    await w.give(BEN, 14);
    expect((await w.traders.numbers([ANNA, BEN])).size).toBe(0);
  });

  test("an account at the wallet's address counts only if it is the program's token state of that wallet", async () => {
    const w = world();
    w.members.set(ANNA, { tokenNumber: 9 });
    const own = tokenState(ANNA, 9);
    const not: ChainAccount[] = [
      { ...own, owner: BEN },
      { ...own, data: own.data.slice(0, 100) },
      { ...own, data: new Uint8Array(own.data.length) },
      // A token state that names another owner.
      tokenState(BEN, 9),
    ];
    for (const account of not) {
      w.chain.set(await stateAddress(ANNA), account);
      // Each asks again: "none" isn't a number that is kept for good.
      w.state.time += TRADER_NO_NUMBER_MS;
      expect((await w.traders.numbers([ANNA])).size).toBe(0);
    }
    expect(w.state.memberReads).toEqual([]);
  });

  test("a number is kept for good; that a wallet has none, for a minute", async () => {
    const w = world();
    await w.give(ANNA, 9, 9);
    await w.traders.numbers([ANNA, BEN]);
    w.state.time += 10 * 60_000;
    // Anna's number isn't asked for again; Ben's token is looked for again.
    await w.give(BEN, 14, 14);
    expect([...(await w.traders.numbers([ANNA, BEN]))]).toEqual([
      [ANNA, 9],
      [BEN, 14],
    ]);
    expect(w.state.chainReads).toHaveLength(2);
    expect(w.state.chainReads[1]).toEqual([await stateAddress(BEN)]);

    // Within the minute nothing is asked.
    const fresh = world();
    await fresh.traders.numbers([CARL]);
    fresh.state.time += TRADER_NO_NUMBER_MS - 1;
    await fresh.traders.numbers([CARL]);
    expect(fresh.state.chainReads).toHaveLength(1);
    fresh.state.time += 1;
    await fresh.traders.numbers([CARL]);
    expect(fresh.state.chainReads).toHaveLength(2);
  });

  test("a chain or a database that can't be read: no numbers, one fixed line, and asked again next time", async () => {
    const w = world();
    await w.give(ANNA, 9, 9);
    w.state.chainFails = true;
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    w.state.chainFails = false;
    w.state.membersFail = true;
    expect((await w.traders.numbers([ANNA])).size).toBe(0);
    expect(logged.mock.calls).toEqual([
      ["[market] traders: unreadable"],
      ["[market] traders: unreadable"],
    ]);
    w.state.membersFail = false;
    expect([...(await w.traders.numbers([ANNA]))]).toEqual([[ANNA, 9]]);
  });

  test("more wallets than one request names are asked for in several", async () => {
    const w = world();
    // 150 different wallets: any 32 bytes are an address.
    const wallets = Array.from({ length: 150 }, (_, index) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(index + 1))
    );
    expect((await w.traders.numbers(wallets)).size).toBe(0);
    expect(w.state.chainReads.map((read) => read.length)).toEqual([100, 50]);
    expect(TRADER_NUMBERS_KEPT).toBeGreaterThan(150);
  });
});
