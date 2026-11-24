import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  AMM_DAMM_V2,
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
} from "./test-dlmm-market";
import { SOL, writeSettings } from "./test-market";
import { createFakeChain, type FakeChain } from "./test-token-chain";
import type { ChainAccount } from "./token-chain";

/**
 * The launch template a trusted sale is shown with while new launches go to
 * Meteora DLMM Pro (sale-book.ts: `launchTemplate`, and the book's
 * `template`): the starting market cap with DLMM Pro's tick spacing, read
 * from the program's settings and Bench's DLMM Pro settings. While launches
 * go to DAMM v2 the template is what it was before DLMM Pro, and so are the
 * requests; sale-book.test.ts holds those.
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
  test("while the switch says DAMM v2: the starting market cap alone, from one request, whatever the DLMM Pro settings are", async () => {
    const w = await world();
    await writeSettings(w.chain, { startingMarketCap: M0 });
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: M0,
    });
    // Ready DLMM Pro settings change nothing until the switch moves.
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 32,
    });
    await setLaunchAmm(w.chain, AMM_DAMM_V2);
    expect(await w.rpc.launchTemplate()).toStrictEqual({
      startingMarketCap: M0,
    });
    expect(w.asked).toEqual([w.global, w.global]);
  });

  test("while it says DLMM Pro, on settings ready for today's starting market cap: the tick spacing too, from a second request", async () => {
    const w = await world();
    await writeSettings(w.chain, { startingMarketCap: M0 });
    await setLaunchAmm(w.chain, AMM_DLMM_PRO);
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 32,
    });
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
    // The starting market cap alone stays what it always was: one request.
    w.asked.length = 0;
    expect(await w.rpc.startingMarketCap()).toBe(M0);
    expect(w.asked).toEqual([w.global]);
  });

  test("while it says DLMM Pro on settings that aren't ready, no launch runs at all: the template is DAMM v2's, as before the switch", async () => {
    const unready: Record<string, (chain: FakeChain) => Promise<unknown>> = {
      "no DLMM Pro settings": async () => {},
      // The admin set another starting market cap since: the template has
      // to be set again (`DlmmTemplateStale`).
      "a template for another starting market cap": (chain) =>
        writeDlmmSettings(chain, {
          startingMarketCap: 50n * SOL,
          tickSpacing: 32,
        }),
    };
    for (const [what, write] of Object.entries(unready)) {
      const w = await world();
      await writeSettings(w.chain, { startingMarketCap: M0 });
      await setLaunchAmm(w.chain, AMM_DLMM_PRO);
      await write(w.chain);
      expect([what, await w.rpc.launchTemplate()]).toStrictEqual([
        what,
        { startingMarketCap: M0 },
      ]);
      expect([what, w.asked]).toEqual([what, [w.global, w.dlmmSettings]]);
      for (const spy of spies.splice(1)) spy.mockRestore();
    }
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
});

describe("the book's template", () => {
  test("from the RPC's launch template where it has one: with the tick spacing, once a minute for everyone, as before", async () => {
    const state = {
      time: 1_762_810_830_000,
      template: { startingMarketCap: M0, dlmmTickSpacing: 32 } as SaleTemplate,
      asked: { launchTemplate: 0, startingMarketCap: 0 },
    };
    const rpc: SaleRpc = {
      tickets: async () => [],
      async startingMarketCap() {
        state.asked.startingMarketCap += 1;
        return state.template.startingMarketCap;
      },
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
    expect(state.asked).toEqual({ launchTemplate: 1, startingMarketCap: 0 });
    // What one asker gets is theirs: changing it changes nobody else's.
    answers[0]!.dlmmTickSpacing = 1;
    expect(await book.template()).toStrictEqual({
      startingMarketCap: M0,
      dlmmTickSpacing: 32,
    });
    // The admin moves the switch back: it shows a minute after the last read.
    state.template = { startingMarketCap: M0 };
    expect((await book.template())?.dlmmTickSpacing).toBe(32);
    state.time += SALE_TEMPLATE_REFRESH_MS;
    expect(await book.template()).toStrictEqual({ startingMarketCap: M0 });
    expect(state.asked).toEqual({ launchTemplate: 2, startingMarketCap: 0 });
    expect(errors).toEqual([]);
  });

  test("over the RPC on the chain: the template with DLMM Pro's tick spacing; a node that can't be reached, none", async () => {
    const w = await world();
    await writeSettings(w.chain, { startingMarketCap: M0 });
    await setLaunchAmm(w.chain, AMM_DLMM_PRO);
    await writeDlmmSettings(w.chain, {
      startingMarketCap: M0,
      tickSpacing: 32,
    });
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

  test("an RPC without a launch template: the starting market cap alone, as before DLMM Pro", async () => {
    const rpc: SaleRpc = {
      tickets: async () => [],
      startingMarketCap: async () => 500_000_000n,
    };
    expect(await createSaleBook({ rpc }).template()).toStrictEqual({
      startingMarketCap: 500_000_000n,
    });
  });
});
