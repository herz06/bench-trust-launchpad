import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findDlmmSettingsPda,
  findGlobalPda,
  getDlmmSettingsEncoder,
} from "../../generated/bench";
import type { PacedSender } from "./chain-history";
import {
  createSaleBook,
  createSaleRpc,
  SALE_TEMPLATE_REFRESH_MS,
  type SaleRpc,
  type SaleTemplate,
} from "./sale-book";
import {
  RECORDED_M0,
  writeDlmmSettings,
  writeDlmmWorldSettings,
} from "./test-dlmm-market";
import { createFakeChain, rentFor, type FakeChain } from "./test-token-chain";
import type { ChainAccount } from "./token-chain";

/**
 * The launch template a trusted sale is shown with while new launches go to
 * Meteora DLMM Pro (sale-book.ts: `launchTemplate`, and the book's
 * `template`): the starting market cap with DLMM Pro's tick spacing, read
 * from Bench's DLMM Pro settings, which are the only template. Without a
 * template there, nothing can launch: no starting market cap shows.
 */

/** What the book wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

/**
 * A node behind `fetch`, answering `getAccountInfo` from `chain`'s accounts
 * as a node does, and writing down which account each request asked for.
 * Nothing leaves the process.
 */
function fakeNode(chain: FakeChain) {
  const asked: Address[] = [];
  const json = (account: ChainAccount) => ({
    data: [Buffer.from(account.data).toString("base64"), "base64"],
    executable: account.executable,
    lamports: Number(account.lamports),
    owner: account.owner,
    rentEpoch: 0,
    space: account.data.length,
  });
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    const call = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: [Address, unknown];
    };
    if (call.method !== "getAccountInfo")
      throw new Error(`The template asked the node for ${call.method}`);
    asked.push(call.params[0]);
    const account = chain.accounts.get(call.params[0]);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: call.id,
        result: { context: { slot: 1 }, value: account ? json(account) : null },
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
  return { impl, asked };
}

/** A chain, a node in front of it, and the sale's RPC on it. */
async function world() {
  const chain = createFakeChain();
  const node = fakeNode(chain);
  spies.push(spyOn(globalThis, "fetch").mockImplementation(node.impl));
  const send: PacedSender = (request) => request(new AbortController().signal);
  const [global] = await findGlobalPda();
  const [dlmmSettings] = await findDlmmSettingsPda();
  return {
    chain,
    asked: node.asked,
    rpc: createSaleRpc(SECRET_RPC_URL, send),
    global,
    dlmmSettings,
  };
}

/** 100 SOL, the template the record's DLMM Pro launches were made at. */
const M0 = RECORDED_M0;

describe("the launch template, while new launches go to DLMM Pro", () => {
  test("Bench's DLMM Pro settings, in one request: their starting market cap and their tick spacing", async () => {
    const w = await world();
    // Launches open, and the settings' template at tick spacing 32.
    await writeDlmmWorldSettings(w.chain, { startingMarketCap: M0 });
    // The template is all the settings hold, and all a launch asks of them:
    // 143 bytes, with no address of a config of Meteora's among them.
    expect(w.chain.accounts.get(w.dlmmSettings)?.data).toHaveLength(143);
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 32,
    });
    expect(w.asked).toEqual([w.dlmmSettings]);
    // The spacing the settings have, whatever it is.
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 64,
    });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 64,
    });
    // And the starting market cap the settings have: there is no other.
    await writeDlmmSettings(w.chain, {
      startingMarketCap: 2n * M0,
      tickSpacing: 32,
    });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: 2n * M0,
      dlmmTickSpacing: 32,
    });
    expect(w.asked).not.toContain(w.global);
  });

  test("no settings, or settings without a template: no starting market cap", async () => {
    const w = await world();
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: null,
    });
    // An account of the program's that holds no template.
    const blank = Uint8Array.from(
      getDlmmSettingsEncoder().encode({
        startingMarketCap: 0n,
        tickSpacing: 0,
        floorTick: 0,
        topTick: 0,
        floorSqrtPrice: 0n,
        targetIncreaseBps: 0n,
        feeSqrtPriceStepBps: 0,
        orderLamports: 0n,
        orderSaleTokens: 0n,
        floorArrayIndex: 0,
        topArrayIndex: 0,
        bump: 255,
        poolConfig: "11111111111111111111111111111111" as Address,
        reserved: new Uint8Array(32),
      })
    );
    w.chain.set({
      address: w.dlmmSettings,
      owner: BENCH_PROGRAM_ADDRESS,
      lamports: rentFor(blank.length),
      executable: false,
      data: blank,
    });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: null,
    });
    expect(w.asked).toEqual([w.dlmmSettings, w.dlmmSettings]);
  });
});

describe("the book's template", () => {
  test("from the RPC's launch template where it has one: with the tick spacing, once a minute for everyone, as before", async () => {
    const state = {
      time: 1_762_810_830_000,
      template: { startingMarketCap: M0, dlmmTickSpacing: 32 } as SaleTemplate,
      asked: { launchTemplate: 0 },
    };
    const rpc: SaleRpc = {
      tickets: async () => [],
      async launchTemplate() {
        state.asked.launchTemplate += 1;
        return state.template;
      },
    };
    const book = createSaleBook({ rpc, now: () => state.time });
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, () => book.template())
    );
    for (const answer of answers)
      expect(answer).toStrictEqual({
        startingMarketCap: M0,
        dlmmTickSpacing: 32,
      });
    expect(state.asked).toEqual({ launchTemplate: 1 });
    // What one asker gets is theirs: changing it changes nobody else's.
    (answers[0] as { dlmmTickSpacing: number }).dlmmTickSpacing = 1;
    expect(await book.template()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 32,
    });
    // The template is gone from the settings: nothing can launch, which
    // shows a minute after the last read.
    state.template = { startingMarketCap: null };
    expect(await book.template()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 32,
    });
    state.time += SALE_TEMPLATE_REFRESH_MS;
    expect(await book.template()).toStrictEqual({ startingMarketCap: null });
    expect(state.asked).toEqual({ launchTemplate: 2 });
    expect(errors).toEqual([]);
  });

  test("over the RPC on the chain: the template with DLMM Pro's tick spacing; a node that can't be reached, none", async () => {
    const w = await world();
    await writeDlmmWorldSettings(w.chain, { startingMarketCap: M0 });
    expect(await createSaleBook({ rpc: w.rpc }).template()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 32,
    });
    const failing: SaleRpc = {
      ...w.rpc,
      launchTemplate: () =>
        Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
    };
    expect(await createSaleBook({ rpc: failing }).template()).toBeNull();
    expect(errors).toEqual(["[market] template: unreadable"]);
  });
});
