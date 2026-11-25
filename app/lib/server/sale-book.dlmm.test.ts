import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  AMM_DLMM_PRO,
  findDlmmSettingsPda,
  findGlobalPda,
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
  setLaunchAmm,
  writeDlmmSettings,
  writeDlmmWorldSettings,
} from "./test-dlmm-market";
import { writeSettings } from "./test-market";
import { createFakeChain, type FakeChain } from "./test-token-chain";
import type { ChainAccount } from "./token-chain";

/**
 * The launch template a trusted sale is shown with while new launches go to
 * Meteora DLMM Pro (sale-book.ts: `launchTemplate`, and the book's
 * `template`): the starting market cap with DLMM Pro's tick spacing, read
 * from the program's settings and Bench's DLMM Pro settings. While the
 * switch the program still keeps doesn't send new launches to DLMM Pro, or
 * Bench's DLMM Pro settings aren't ready, nothing can launch: no starting
 * market cap shows.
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
  test("while it says DLMM Pro, on settings ready for today's starting market cap: the tick spacing too, from a second request", async () => {
    const w = await world();
    // The switch on DLMM Pro, and its settings ready at tick spacing 32.
    await writeDlmmWorldSettings(w.chain, { startingMarketCap: M0 });
    // The template is all the settings hold, and all a launch asks of them:
    // 143 bytes, with no address of a config of Meteora's among them.
    expect(w.chain.accounts.get(w.dlmmSettings)?.data).toHaveLength(143);
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 32,
    });
    expect(w.asked).toEqual([w.global, w.dlmmSettings]);
    // The spacing the settings have, whatever it is.
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 64,
    });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 64,
    });
  });

  test("no settings, or settings without a template: no starting market cap, and nothing asked of the DLMM Pro settings", async () => {
    const w = await world();
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: null,
    });
    await writeSettings(w.chain, { startingMarketCap: 0n });
    await setLaunchAmm(w.chain, AMM_DLMM_PRO);
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 32,
    });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: null,
    });
    expect(w.asked).toEqual([w.global, w.global]);
  });

  test("a switch that doesn't send new launches to DLMM Pro, or DLMM Pro settings for another starting market cap: nothing can launch, and no starting market cap shows", async () => {
    const w = await world();
    await writeSettings(w.chain, { startingMarketCap: M0 });
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 32,
    });
    // The switch as writeSettings leaves it, not on DLMM Pro: one request.
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: null,
    });
    expect(w.asked).toEqual([w.global]);
    // On DLMM Pro, with settings for another starting market cap: stale.
    await setLaunchAmm(w.chain, AMM_DLMM_PRO);
    await writeDlmmSettings(w.chain, {
      startingMarketCap: 2n * M0,
      tickSpacing: 32,
    });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: null,
    });
    expect(w.asked).toEqual([w.global, w.global, w.dlmmSettings]);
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
    // The admin moves the switch away from DLMM Pro: nothing can launch,
    // which shows a minute after the last read.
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
