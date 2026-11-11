import { SECRET_RPC_URL } from "./test-env";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { getBase58Encoder, type Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type { KnownPerson } from "../identity/types";
import type { MarketTokenPayload, MarketTokensPayload } from "../market/types";
import { CLUSTERS } from "./env";
import type { HoldersRead } from "./holders-book";
import type { SaleSummary } from "./launch-chain";
import {
  CHART_SOURCES,
  HOLDERS_STEP_MS,
  HOLDERS_WAIT_MS,
  holdersMark,
  createHoldersCount,
  createMarketSnapshots,
  createPublicPeople,
  createTokenPulls,
  LIVE_TOKENS_REFRESH_MS,
  MARKET_READ_TIMEOUT_MS,
  MARKET_REFRESH_MS,
  MARKET_STALE_MS,
  marketDependencies,
  marketTradesDependencies,
  PUBLIC_PEOPLE_REFRESH_MS,
  PUBLIC_PEOPLE_TIMEOUT_MS,
  publicPeopleDependencies,
  PULLS_LISTED,
  READ_BEHIND_INTERVAL_MS,
  READ_BEHIND_LIMITS,
  READ_BEHIND_MAX_BLOCKS,
  READ_BEHIND_MAX_LISTED,
  READ_BEHIND_MAX_TRANSACTIONS,
  STORED_PULLS_REFRESH_MS,
  STORED_PULLS_TIMEOUT_MS,
  tradesMark,
} from "./market-runtime";
import {
  addressOf,
  marketPoolData,
  SOL,
  sqrtPriceWith,
  writeLiveToken,
  writeTokenState,
  type MarketTestToken,
} from "./test-market";
import { landed, ranPull, type Ran } from "./test-bench-actions";
import { createFakeChain, type FakeChain } from "./test-token-chain";
import { createChainHistory } from "./chain-history";
import type { ChainAccount } from "./token-chain";
import { syncTokenEvents, type TokenEventsRpc } from "./token-events";
import { syncLiveToken } from "./token-events-runtime";
import { createMemoryTokenEventStore } from "./token-events-store";
import type { StoredTokenEvent, WatchTransaction } from "./token-events-types";

/** What the runtime wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The runtime wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  setSystemTime();
  // Whatever a test did: every line is a code, and none names the RPC.
  for (const line of errors) {
    expect(line).toMatch(
      /^(\[market\] (live-tokens: unreadable|snapshot: (unreadable|tokens_left_out)|pulls: (unreadable|reading failed|reading not started)|owners: unreadable|connections: unreadable|people: unreadable|traders: unreadable)|\[trades\] unreadable)$/
    );
  }
});

describe("where each cluster's charts come from", () => {
  test("every cluster has a source; Birdeye follows neither a local chain nor devnet", () => {
    expect(Object.keys(CHART_SOURCES).sort()).toEqual([...CLUSTERS].sort());
    expect(CHART_SOURCES.localnet).toBe("none");
    expect(CHART_SOURCES.devnet).toBe("none");
  });
});

/** A live token as the listing names it. */
const sale = (token: MarketTestToken): SaleSummary => ({
  owner: addressOf(5, token.number),
  mint: token.mint,
  number: token.number,
  phase: SalePhase.Live,
  closedAt: 1_800_000_500n,
  presaleTotal: 2n * SOL,
  depositors: 1,
});

/** Sets the price of `token`'s pool as `sol` lamports in the position make it. */
function trade(chain: FakeChain, token: MarketTestToken, sol: bigint) {
  chain.set({
    ...chain.accounts.get(token.pool)!,
    data: marketPoolData({ mint: token.mint, sqrtPrice: sqrtPriceWith(sol) }),
  });
}

/**
 * The server's snapshot over a fake chain, a listing that counts how often
 * it is asked, and a clock that only moves when a test moves it.
 */
function world() {
  const chain = createFakeChain();
  const state = {
    time: 1_762_810_830_000,
    /** The live tokens, as the listing answers them. */
    live: [] as MarketTestToken[],
    lists: 0,
    listFails: false,
  };
  const { snapshot, liveTokens } = createMarketSnapshots({
    reader: chain.reader,
    listLiveTokens: async () => {
      state.lists += 1;
      if (state.listFails) throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
      return state.live.map(sale);
    },
    now: () => state.time,
  });
  const numbers = async () =>
    (await snapshot())?.tokens.map((token) => token.number) ?? null;
  return { chain, state, snapshot, liveTokens, numbers };
}

describe("the server's snapshot", () => {
  test("the times: the list every 60 seconds, the numbers every 5, a failed read's snapshot for 60", () => {
    expect(LIVE_TOKENS_REFRESH_MS).toBe(60_000);
    expect(MARKET_REFRESH_MS).toBe(5_000);
    expect(MARKET_STALE_MS).toBe(60_000);
  });

  test("the list of live tokens is read at most every 60 seconds, the numbers at most every 5, however many ask", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [
      await writeLiveToken(w.chain, { number: 7, sol: 10n * SOL }),
      await writeLiveToken(w.chain, { number: 12 }),
    ];
    // Nothing is read until somebody asks.
    expect(w.state.lists).toBe(0);
    expect(w.chain.requests).toHaveLength(0);

    const first = await w.snapshot();
    expect(first?.tokens.map((token) => token.number)).toEqual([7, 12]);
    expect(w.state.lists).toBe(1);
    // The launch records, then the pools with their positions.
    expect(w.chain.requests).toHaveLength(2);

    // A thousand visitors within the 5 seconds: the same snapshot, no read.
    w.state.time = start + 4_999;
    for (let i = 0; i < 1_000; i++) expect(await w.snapshot()).toBe(first);
    expect(w.state.lists).toBe(1);
    expect(w.chain.requests).toHaveLength(2);

    // Every 5 seconds the numbers again; the list not before the minute is over.
    for (let seconds = 5; seconds < 60; seconds += 5) {
      w.state.time = start + seconds * 1_000;
      expect(await w.snapshot()).not.toBe(first);
      expect(await w.snapshot()).toBe(await w.snapshot());
      expect(w.chain.requests).toHaveLength(2 + (seconds / 5) * 2);
      expect(w.state.lists).toBe(1);
    }
    w.state.time = start + 60_000;
    await w.snapshot();
    expect(w.state.lists).toBe(2);
    expect(w.chain.requests).toHaveLength(2 + 12 * 2);
    // And from then on a minute again.
    w.state.time = start + 119_999;
    await w.snapshot();
    expect(w.state.lists).toBe(2);
    w.state.time = start + 125_000;
    await w.snapshot();
    expect(w.state.lists).toBe(3);
  });

  test("a trade shows with the next numbers; a token that launched, once the list is read again", async () => {
    const w = world();
    const start = w.state.time;
    const first = await writeLiveToken(w.chain, { number: 7, sol: SOL });
    w.state.live = [first];
    expect((await w.snapshot())?.tokens[0].trustedWithLamports).toBe(SOL);

    // A buy, and another token's launch, two seconds later.
    w.state.time = start + 2_000;
    trade(w.chain, first, 3n * SOL);
    w.state.live.push(await writeLiveToken(w.chain, { number: 12 }));
    expect((await w.snapshot())?.tokens[0].trustedWithLamports).toBe(SOL);

    w.state.time = start + 5_000;
    const next = await w.snapshot();
    expect(next?.tokens[0].trustedWithLamports).toBe(3n * SOL);
    expect(next?.tokens.map((token) => token.number)).toEqual([7]);

    w.state.time = start + 55_000;
    expect(await w.numbers()).toEqual([7]);
    w.state.time = start + 60_000;
    expect(await w.numbers()).toEqual([7, 12]);
    expect(errors).toEqual([]);
  });

  test("one read in flight at a time: those who ask meanwhile wait for it and share it", async () => {
    const chain = createFakeChain();
    const token = await writeLiveToken(chain, { number: 7, sol: SOL });
    let lists = 0;
    let requests = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let time = 0;
    const { snapshot } = createMarketSnapshots({
      reader: {
        getAccounts: async (addresses) => {
          requests += 1;
          await held;
          return chain.reader.getAccounts(addresses);
        },
      },
      listLiveTokens: async () => {
        lists += 1;
        return [sale(token)];
      },
      now: () => time,
    });
    const asked = Array.from({ length: 50 }, () => snapshot());
    // Later visitors, while the same read is still under way.
    time = 30_000;
    asked.push(snapshot(), snapshot());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lists).toBe(1);
    expect(requests).toBe(1);

    release();
    const snapshots = await Promise.all(asked);
    expect(snapshots[0]?.tokens.map(({ number }) => number)).toEqual([7]);
    for (const one of snapshots) expect(one).toBe(snapshots[0]);
    expect(lists).toBe(1);
    expect(requests).toBe(2);
  });

  test("if the chain can't be read, the last snapshot is served while it is younger than 60 seconds; then there is none", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeLiveToken(w.chain, { number: 7, sol: SOL })];
    const good = await w.snapshot();
    expect(good?.tokens).toHaveLength(1);

    w.chain.failReads = true;
    w.state.time = start + 5_000;
    expect(await w.snapshot()).toBe(good);
    expect(errors).toEqual(["[market] snapshot: unreadable"]);
    // Not read again before the next 5 seconds are over.
    const requests = w.chain.requests.length;
    w.state.time = start + 9_999;
    expect(await w.snapshot()).toBe(good);
    expect(w.chain.requests).toHaveLength(requests);

    w.state.time = start + 59_999;
    expect(await w.snapshot()).toBe(good);
    w.state.time = start + 60_000;
    expect(await w.snapshot()).toBeNull();
    w.state.time = start + 600_000;
    expect(await w.snapshot()).toBeNull();
    // One line per failed read (three by now), and never the error's text.
    expect(errors).toEqual(Array(3).fill("[market] snapshot: unreadable"));

    // The chain is back.
    w.chain.failReads = false;
    w.state.time += 5_000;
    expect(await w.numbers()).toEqual([7]);
  });

  test("with no list at all there is no snapshot, and the list is tried again 5 seconds later", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeLiveToken(w.chain, { number: 7 })];
    w.state.listFails = true;
    expect(await w.snapshot()).toBeNull();
    expect(w.state.lists).toBe(1);
    // The tokens' accounts aren't asked for without a list.
    expect(w.chain.requests).toHaveLength(0);
    w.state.time = start + 4_999;
    expect(await w.snapshot()).toBeNull();
    expect(w.state.lists).toBe(1);
    w.state.time = start + 5_000;
    expect(await w.snapshot()).toBeNull();
    expect(w.state.lists).toBe(2);
    expect(errors).toEqual([
      "[market] live-tokens: unreadable",
      "[market] live-tokens: unreadable",
    ]);

    w.state.listFails = false;
    w.state.time = start + 10_000;
    expect(await w.numbers()).toEqual([7]);
    expect(w.state.lists).toBe(3);
  });

  test("a list that can't be read again doesn't stop the numbers: the tokens listed last are read on", async () => {
    const w = world();
    const start = w.state.time;
    const token = await writeLiveToken(w.chain, { number: 7, sol: SOL });
    w.state.live = [token];
    await w.snapshot();

    w.state.listFails = true;
    w.state.live.push(await writeLiveToken(w.chain, { number: 12 }));
    w.state.time = start + 60_000;
    trade(w.chain, token, 2n * SOL);
    const next = await w.snapshot();
    expect(next?.tokens.map(({ number }) => number)).toEqual([7]);
    expect(next?.tokens[0].trustedWithLamports).toBe(2n * SOL);
    expect(w.state.lists).toBe(2);
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);

    // With a list in hand it is tried again a minute later, not with every snapshot.
    w.state.time = start + 115_000;
    trade(w.chain, token, 4n * SOL);
    expect((await w.snapshot())?.tokens[0].trustedWithLamports).toBe(4n * SOL);
    expect(w.state.lists).toBe(2);
    w.state.time = start + 120_000;
    await w.snapshot();
    expect(w.state.lists).toBe(3);

    // However old the list gets, its tokens' numbers are the chain's.
    w.state.time = start + 24 * 3_600_000;
    expect(await w.numbers()).toEqual([7]);

    w.state.listFails = false;
    w.state.time += 60_000;
    expect(await w.numbers()).toEqual([7, 12]);
  });

  test("tokens a snapshot leaves out are noted when their count changes, not with every read", async () => {
    const w = world();
    const start = w.state.time;
    const good = await writeLiveToken(w.chain, { number: 7 });
    const broken = await writeLiveToken(w.chain, { number: 12 });
    w.state.live = [good, broken];
    const pool = w.chain.accounts.get(broken.pool)!;
    w.chain.accounts.delete(broken.pool);

    for (let read = 0; read < 5; read++) {
      w.state.time = start + read * 5_000;
      const snapshot = await w.snapshot();
      expect(snapshot?.leftOut).toBe(1);
      expect(snapshot?.tokens.map(({ number }) => number)).toEqual([7]);
    }
    expect(errors).toEqual(["[market] snapshot: tokens_left_out"]);

    // Readable again: nothing to note. Then two at once.
    w.chain.set(pool);
    w.state.time = start + 30_000;
    expect((await w.snapshot())?.leftOut).toBe(0);
    expect(errors).toHaveLength(1);
    w.chain.accounts.delete(good.position);
    w.chain.accounts.delete(broken.position);
    w.state.time = start + 35_000;
    expect(await w.snapshot()).toEqual({
      tokens: [],
      leftOut: 2,
      readAt: (start + 35_000) / 1000,
    });
    expect(errors).toEqual([
      "[market] snapshot: tokens_left_out",
      "[market] snapshot: tokens_left_out",
    ]);
  });
});

// ---------------------------------------------------------------- the routes, on this server's settings

type RpcCall = { url: string; method: string };
type RpcFilter =
  { dataSize: number } | { memcmp: { offset: number; bytes: string } };

/**
 * A node behind `fetch`, where the server's RPC URL points: it answers
 * `getProgramAccounts` and `getMultipleAccounts` from `chain`'s accounts the
 * way a node does, and nothing leaves the process. A request for any other
 * address fails the test.
 */
function fakeNode(chain: FakeChain) {
  const calls: RpcCall[] = [];
  const state = { down: false };
  const json = (account: ChainAccount, data: Uint8Array = account.data) => ({
    data: [Buffer.from(data).toString("base64"), "base64"],
    executable: account.executable,
    lamports: Number(account.lamports),
    owner: account.owner,
    rentEpoch: 0,
    space: account.data.length,
  });
  const matches = (filter: RpcFilter, data: Uint8Array) => {
    if ("dataSize" in filter) return data.length === filter.dataSize;
    const { offset, bytes } = filter.memcmp;
    return getBase58Encoder()
      .encode(bytes)
      .every((byte, i) => data[offset + i] === byte);
  };
  const answer = (method: string, params: unknown[]) => {
    if (method === "getProgramAccounts") {
      const [program, config] = params as [
        Address,
        {
          dataSlice?: { offset: number; length: number };
          filters: RpcFilter[];
        },
      ];
      const slice = config.dataSlice;
      return [...chain.accounts.values()]
        .filter(
          (account) =>
            account.owner === program &&
            config.filters.every((filter) => matches(filter, account.data))
        )
        .map((account) => ({
          pubkey: account.address,
          account: json(
            account,
            slice
              ? account.data.subarray(slice.offset, slice.offset + slice.length)
              : account.data
          ),
        }));
    }
    if (method === "getMultipleAccounts") {
      const [addresses] = params as [Address[]];
      return {
        context: { slot: 1 },
        value: addresses.map((wanted) => {
          const account = chain.accounts.get(wanted);
          return account ? json(account) : null;
        }),
      };
    }
    throw new Error(`The market asked the node for ${method}`);
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const call = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    calls.push({ url, method: call.method });
    if (url !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    if (state.down) throw new TypeError(`fetch failed: ${SECRET_RPC_URL}`);
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: call.id,
        result: answer(call.method, call.params),
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
  return { impl, calls, state };
}

describe("GET /api/market/tokens and /api/market/tokens/<number>, on this server's settings", () => {
  // The server keeps one snapshot for the whole process, so this is one
  // story told in order, on a clock the test moves.
  const START = Date.parse("2026-11-10T21:40:30Z");
  const at = (ms: number) => setSystemTime(new Date(START + ms));
  const methods = (calls: RpcCall[]) => calls.map((call) => call.method);
  const tokenRoute = async (number: string) => {
    const { GET } = await import("@/app/api/market/tokens/[number]/route");
    return GET(
      new Request(`http://localhost:3002/api/market/tokens/${number}`),
      {
        params: Promise.resolve({ number }),
      }
    );
  };
  const tokensRoute = async () => {
    const { GET } = await import("@/app/api/market/tokens/route");
    return GET();
  };

  test("from the node's accounts to the routes' answers, with the reads the server allows itself", async () => {
    const chain = createFakeChain();
    const node = fakeNode(chain);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(node.impl);
    try {
      at(0);
      // TT 7 holds 10 SOL, TT 12 was never bought, TT 31's sale is still open.
      const trusted = await writeLiveToken(chain, {
        number: 7,
        sol: 10n * SOL,
        pulls: 1,
        lastPullAt: 1_762_800_000n,
      });
      const fresh = await writeLiveToken(chain, { number: 12 });
      writeTokenState(chain, { number: 7 });
      writeTokenState(chain, { number: 12 });
      writeTokenState(chain, { number: 31, phase: SalePhase.Open });

      // A path that names no number is refused before anything is read.
      let response = await tokenRoute("abc");
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "bad_request",
          message: "Name the token by its number",
        },
      });
      expect(node.calls).toHaveLength(0);

      // The list: found through the node's index, read again directly, then
      // the launch records, then the pools with their positions.
      response = await tokensRoute();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        "public, max-age=5, s-maxage=5"
      );
      const text = await response.text();
      const body = JSON.parse(text) as MarketTokensPayload;
      // No Birdeye key in the tests' settings: no rate, so no dollars; and
      // a local chain has no charts.
      expect(body.solUsd).toBeNull();
      expect(body.chart).toBe("none");
      expect(body.tokens).toEqual([
        {
          number: 7,
          mint: trusted.mint,
          pool: trusted.pool,
          price: { usd: null, sol: "0.000003428571428" },
          marketCap: {
            usd: null,
            sol: "71.999999999",
            lamports: "71999999999",
          },
          trustedWith: {
            usd: null,
            sol: "10.000000000",
            lamports: "10000000000",
          },
          launchedAt: 1_800_000_600,
          presaleTokens: "796036174716",
          // The test's settings name a database nobody answers at: who owns
          // the tokens can't be looked up, so no owner is confirmed and
          // there is no count.
          ownerConfirmed: false,
          connections: null,
          pulls: 1,
          lastPullAt: 1_762_800_000,
          restartPending: false,
          atMinimum: false,
        },
        {
          number: 12,
          mint: fresh.mint,
          pool: fresh.pool,
          price: { usd: null, sol: "0.000002380952380" },
          marketCap: {
            usd: null,
            sol: "49.999999999",
            lamports: "49999999999",
          },
          trustedWith: { usd: null, sol: "0.000000000", lamports: "0" },
          launchedAt: 1_800_000_600,
          ownerConfirmed: false,
          presaleTokens: "796036174716",
          connections: null,
          pulls: 0,
          lastPullAt: null,
          restartPending: false,
          atMinimum: true,
        },
      ]);
      // Logged once, where the lookup failed: not per token or per visitor.
      expect(errors).toEqual(["[market] owners: unreadable"]);
      errors.length = 0;
      expect(methods(node.calls)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getMultipleAccounts",
      ]);
      // Asked of the server's RPC, whose URL and key appear nowhere.
      expect(new Set(node.calls.map((call) => call.url))).toEqual(
        new Set([SECRET_RPC_URL])
      );
      expect(text).not.toContain("api-key");
      expect(text).not.toContain("rpc.example.com");

      // The other route answers from the same snapshot: no further read.
      at(3_000);
      response = await tokenRoute("7");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        readAt: body.readAt,
        solUsd: null,
        chart: "none",
        token: body.tokens[0],
        // Nobody holds the token on this chain: its holders were read, in
        // one request for every token account of its mint.
        holders: 0,
        // The test's settings name a database nobody answers at: the numbers
        // come all the same, without the list of pulls.
        pullHistory: null,
      });
      expect(methods(node.calls).slice(4)).toEqual(["getProgramAccounts"]);
      expect(errors).toEqual(["[market] pulls: unreadable"]);
      errors.length = 0;
      // A token whose sale is still open isn't live, and has no numbers.
      response = await tokenRoute("31");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: {
          code: "not_found",
          message: "No live token has this number",
        },
      });
      // A token that isn't live has no holders to read.
      expect(node.calls).toHaveLength(5);

      // Five seconds on, after a buy of TT 12: the numbers are read again
      // (two requests), the list isn't; and TT 12's holders are read.
      trade(chain, fresh, SOL);
      at(5_000);
      const bought = (await (
        await tokenRoute("12")
      ).json()) as MarketTokenPayload;
      expect(bought.token.trustedWith.lamports).toBe("1000000000");
      expect(bought.token.atMinimum).toBe(false);
      expect(bought.holders).toBe(0);
      expect(methods(node.calls).slice(5)).toEqual([
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getProgramAccounts",
      ]);

      // TT 31 launches: it is live from the minute's next list on.
      const launched = await writeLiveToken(chain, { number: 31, sol: SOL });
      writeTokenState(chain, { number: 31 });
      at(55_000);
      expect((await tokenRoute("31")).status).toBe(404);
      at(60_000);
      response = await tokenRoute("31");
      expect(response.status).toBe(200);
      expect(((await response.json()) as MarketTokenPayload).token.mint).toBe(
        launched.mint
      );
      // The list of live tokens twice, and the holders of TT 7, TT 12 and
      // TT 31 once each.
      expect(
        methods(node.calls).filter((method) => method === "getProgramAccounts")
      ).toHaveLength(5);
      // Nothing failed but the database's reads: the list of pulls once for
      // TT 12 and once for TT 31, and the lookup of the tokens' owners,
      // which is tried again after a minute.
      expect(errors).toEqual([
        "[market] pulls: unreadable",
        "[market] owners: unreadable",
        "[market] pulls: unreadable",
      ]);
      errors.length = 0;

      // The node goes down: the last snapshot for up to a minute, then 503.
      node.state.down = true;
      at(65_000);
      response = await tokensRoute();
      expect(response.status).toBe(200);
      expect(
        ((await response.json()) as MarketTokensPayload).tokens.map(
          (token) => token.number
        )
      ).toEqual([7, 12, 31]);
      at(119_999);
      expect((await tokensRoute()).status).toBe(200);
      at(120_000);
      response = await tokensRoute();
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const unavailable = await response.text();
      expect(JSON.parse(unavailable)).toEqual({
        error: {
          code: "unavailable",
          message: "Market data isn't available right now",
        },
      });
      expect(unavailable).not.toContain("api-key");
      expect((await tokenRoute("7")).status).toBe(503);
      // What failed is logged as a code, once per read, never per visitor.
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join("\n")).not.toContain("api-key");
      const logged = errors.length;
      for (let i = 0; i < 20; i++) await tokensRoute();
      expect(errors).toHaveLength(logged);

      // And back.
      node.state.down = false;
      at(125_000);
      response = await tokensRoute();
      expect(response.status).toBe(200);
      expect(
        ((await response.json()) as MarketTokensPayload).tokens
      ).toHaveLength(3);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("this server's dependencies: no Birdeye key in the tests, so no rate and nobody asked", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("The market fetched something");
    }) as unknown as typeof fetch);
    try {
      expect(await marketDependencies.solUsd()).toBeNull();
      expect(marketDependencies.chart()).toBe("none");
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("a hung node", () => {
  test("the chain gets ten seconds for a read", () => {
    expect(MARKET_READ_TIMEOUT_MS).toBe(10_000);
  });

  test("a read that doesn't come back in time counts as failed: no snapshot, then the next read's", async () => {
    const chain = createFakeChain();
    const token = await writeLiveToken(chain, { number: 4 });
    const state = { time: 1_762_810_830_000, hangs: true };
    const { snapshot } = createMarketSnapshots({
      reader: {
        getAccounts: (addresses) =>
          state.hangs
            ? new Promise(() => {})
            : chain.reader.getAccounts(addresses),
      },
      listLiveTokens: async () => [sale(token)],
      now: () => state.time,
      readTimeoutMs: 20,
    });
    // Nobody waits longer than the limit, and the failure is a code.
    expect(await snapshot()).toBeNull();
    expect(errors).toEqual(["[market] snapshot: unreadable"]);
    // Five seconds on the node answers again.
    state.hangs = false;
    state.time += MARKET_REFRESH_MS;
    expect((await snapshot())?.tokens.map((t) => t.number)).toEqual([4]);
  });

  test("a list of live tokens that doesn't come back in time is a failed read too", async () => {
    const state = { time: 1_762_810_830_000 };
    const { snapshot } = createMarketSnapshots({
      reader: createFakeChain().reader,
      listLiveTokens: () => new Promise(() => {}),
      now: () => state.time,
      readTimeoutMs: 20,
    });
    expect(await snapshot()).toBeNull();
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
  });
});

describe("a snapshot says when it was read", () => {
  test("the time its read began, in unix seconds; a stale one keeps its own", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeLiveToken(w.chain, { number: 4 })];
    expect((await w.snapshot())?.readAt).toBe(start / 1000);
    // The chain can't be read: the last snapshot is served, with its own time.
    w.state.listFails = true;
    w.chain.reader.getAccounts = async () => {
      throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
    };
    w.state.time = start + 20_000;
    expect((await w.snapshot())?.readAt).toBe(start / 1000);
  });
});

describe("a token's pulls on this server", () => {
  const MINT_A = addressOf(9, 1);
  const MINT_B = addressOf(9, 2);
  const pull = (mint: Address, number: number) =>
    ({ mint, kind: "pulled", pullNumber: number }) as StoredTokenEvent;
  /** What the store gives for a token: its newest pulls, and how many it holds. */
  const listOf = (mint: Address) => ({ pulls: [pull(mint, 1)], stored: 1 });

  /** The stored events and the readings over a fake database and a fake chain reader. */
  function pulls() {
    const state = {
      time: 1_762_810_830_000,
      reads: [] as Address[],
      fails: false,
      synced: [] as Address[],
      syncFails: false,
      /** A reading doesn't end before this does. */
      syncWaits: null as Promise<void> | null,
      /** The tasks handed to `after`, to run when the test says so. */
      later: [] as (() => Promise<void>)[],
      afterFails: false,
    };
    const deps = createTokenPulls({
      storedPulls: async (mint) => {
        state.reads.push(mint);
        if (state.fails) throw new Error("connect ECONNREFUSED 127.0.0.1");
        return listOf(mint);
      },
      syncToken: async (mint) => {
        state.synced.push(mint);
        if (state.syncFails) throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        if (state.syncWaits) await state.syncWaits;
      },
      runAfter: (task) => {
        if (state.afterFails) throw new Error("after() outside a request");
        state.later.push(task);
      },
      now: () => state.time,
    });
    const runLater = async () => {
      for (const task of state.later.splice(0)) await task();
    };
    return { state, deps, runLater };
  }

  test("the limits: a token's newest 50 pulls every 5 seconds, within 3; a reading every 15, of 2,000 list entries and 50 requests at most, and of no whole block", () => {
    expect(PULLS_LISTED).toBe(50);
    expect(STORED_PULLS_REFRESH_MS).toBe(5_000);
    expect(STORED_PULLS_TIMEOUT_MS).toBe(3_000);
    expect(READ_BEHIND_INTERVAL_MS).toBe(15_000);
    expect(READ_BEHIND_MAX_TRANSACTIONS).toBe(50);
    expect(READ_BEHIND_MAX_LISTED).toBe(2_000);
    expect(READ_BEHIND_MAX_BLOCKS).toBe(0);
    // What the route hands the reader is these three, and nothing else.
    expect(READ_BEHIND_LIMITS).toEqual({
      maxTransactions: 50,
      maxListed: 2_000,
      maxBlocks: 0,
    });
  });

  describe("a reading, on what anyone can put on a token's list", () => {
    const RECORD = addressOf(9, 3);
    const START = 1_700_000_000n;
    type Landed = { slot: bigint; ran?: Ran[] };

    /** A launch record's list, oldest first, behind the reader's RPC; an entry is named by its place. */
    function chain(history: Landed[]) {
      const calls = { signatures: 0, transaction: 0, blocks: 0 };
      const served = (at: number): WatchTransaction => {
        const whole = landed(history[at].ran ?? []);
        return {
          signature: `t#${at}` as never,
          slot: history[at].slot,
          blockTime: START + history[at].slot,
          failed: false,
          accountKeys: [RECORD],
          preTokenBalances: [],
          postTokenBalances: [],
          ...whole,
        };
      };
      const rpc: TokenEventsRpc = {
        async signatures(_address, before, limit) {
          calls.signatures += 1;
          const from = before
            ? Number((before as string).split("#")[1]) - 1
            : history.length - 1;
          const page = [];
          for (let at = from; at >= 0 && page.length < limit; at--)
            page.push({
              signature: `t#${at}` as never,
              slot: history[at].slot,
              blockTime: START + history[at].slot,
              failed: false,
            });
          return page;
        },
        async transaction(signature) {
          calls.transaction += 1;
          return served(Number((signature as string).split("#")[1]));
        },
        async blockTransactions(slot) {
          calls.blocks += 1;
          return history.flatMap((entry, at) =>
            entry.slot === slot ? [served(at)] : []
          );
        },
      };
      return { rpc, calls };
    }

    /** A launch, then `count` transactions that only name the launch record, then the owner's pull. */
    function flooded(count: number, sameSlot: boolean): Landed[] {
      return [
        { slot: 10n },
        ...Array.from({ length: count }, (_, at) => ({
          slot: sameSlot ? 100n : BigInt(100 + at),
        })),
        {
          slot: BigInt(101 + count),
          ran: [ranPull({ mint: MINT_A, pulls: 1 })],
        },
      ];
    }

    /** The launch record as the chain has it: one pull. */
    const launchCounts = async () => ({
      pulls: 1,
      lastPullAt: START,
      restartPending: false,
      launchedAt: START + 10n,
    });

    /** One reading as the route starts it: within the route's limits. */
    const reading = (
      rpc: TokenEventsRpc,
      store: ReturnType<typeof createMemoryTokenEventStore>
    ) =>
      syncTokenEvents(
        { rpc, store, launchCounts, ...READ_BEHIND_LIMITS },
        { mint: MINT_A, launchRecord: RECORD }
      );

    /** One reading as the job makes it: without them. */
    const jobReading = (
      rpc: TokenEventsRpc,
      store: ReturnType<typeof createMemoryTokenEventStore>
    ) =>
      syncTokenEvents(
        { rpc, store, launchCounts },
        { mint: MINT_A, launchRecord: RECORD }
      );

    test("its requests don't grow with the list: two for 20,000 entries, two for 40,000, and none for what they name", async () => {
      for (const junk of [20_000, 40_000]) {
        const { rpc, calls } = chain(flooded(junk, false));
        const store = createMemoryTokenEventStore();
        expect(await reading(rpc, store)).toMatchObject({
          read: 0,
          unlisted: true,
          more: true,
        });
        expect(calls).toEqual({ signatures: 2, transaction: 0, blocks: 0 });
        // Left to the job: nothing stored, no cursor set.
        expect(await store.cursor(MINT_A)).toBeNull();
      }
    });

    test("a list within its limits is read: 1,900 entries in front of the pull take a few readings of 50 requests each", async () => {
      const { rpc, calls } = chain(flooded(1_900, false));
      const store = createMemoryTokenEventStore();
      let readings = 0;
      while ((await store.pulls(MINT_A, PULLS_LISTED)).stored === 0) {
        const before = calls.transaction + calls.blocks;
        await reading(rpc, store);
        readings += 1;
        expect(calls.transaction + calls.blocks - before).toBeLessThanOrEqual(
          READ_BEHIND_MAX_TRANSACTIONS
        );
        expect(readings).toBeLessThan(60);
      }
      expect(readings).toBe(Math.ceil(1_902 / READ_BEHIND_MAX_TRANSACTIONS));
    });

    test("51 transactions naming the record in one slot: a visitor's readings ask for no block and leave the slot to the job; once the job has read it, the pull is there and they stop", async () => {
      const { rpc, calls } = chain(
        flooded(READ_BEHIND_MAX_TRANSACTIONS + 1, true)
      );
      const store = createMemoryTokenEventStore();
      let clock = 0;
      const tasks: (() => Promise<void>)[] = [];
      let readings = 0;
      const tokenPulls = createTokenPulls({
        storedPulls: (mint) => store.pulls(mint, PULLS_LISTED),
        syncToken: async () => {
          readings += 1;
          return await reading(rpc, store);
        },
        runAfter: (task) => {
          tasks.push(task);
        },
        now: () => clock,
      });
      /** A visitor's page asks every 5 seconds; the chain counts one pull. */
      const watch = async (fromSecond: number, toSecond: number) => {
        for (let second = fromSecond; second < toSecond; second += 5) {
          clock = second * 1_000;
          const { stored } = await tokenPulls.storedPulls(MINT_A);
          if (stored < 1) tokenPulls.readBehind(MINT_A);
          while (tasks.length > 0) await tasks.shift()!();
        }
      };
      await watch(0, 3_600);
      // For an hour, a reading every 15 seconds, and each a small one. The
      // first lists the token's transactions to their end and reads the
      // launch. Every later one lists them down to the launch's slot, which
      // is one request, and stops in front of the crowded slot again: its
      // block is megabytes, and not for the process that answers visitors.
      expect(readings).toBe(3_600 / 15);
      expect(calls).toEqual({ signatures: 241, transaction: 1, blocks: 0 });
      expect((await store.pulls(MINT_A, PULLS_LISTED)).stored).toBe(0);
      expect(await store.cursor(MINT_A)).toMatchObject({ slot: 10n });

      // The job's reading has no such limits: the slot's block, then the pull.
      expect(await jobReading(rpc, store)).toMatchObject({
        stored: 1,
        more: false,
      });
      expect(calls).toEqual({ signatures: 242, transaction: 2, blocks: 1 });
      // The page asks on. The pull is stored, so no reading is started.
      await watch(3_600, 7_200);
      expect(readings).toBe(3_600 / 15);
      expect(calls).toEqual({ signatures: 242, transaction: 2, blocks: 1 });
      expect((await store.pulls(MINT_A, PULLS_LISTED)).stored).toBe(1);
    });

    test("117 slots of 17 transactions in front of a pull, fewer entries than a reading looks at: two requests for the list a reading, and nothing else", async () => {
      const CROWDED = 117;
      const history: Landed[] = [{ slot: 10n }];
      for (let slot = 0; slot < CROWDED; slot++)
        for (let at = 0; at < 17; at++)
          history.push({ slot: BigInt(100 + slot) });
      history.push({
        slot: 1_000n,
        ran: [ranPull({ mint: MINT_A, pulls: 1 })],
      });
      expect(history.length - 1).toBeLessThan(READ_BEHIND_MAX_LISTED);
      const { rpc, calls } = chain(history);
      const store = createMemoryTokenEventStore();
      // The launch was read before somebody filled the slots.
      await store.record(
        { mint: MINT_A, signature: "t#0" as never, slot: 10n },
        []
      );
      for (let readings = 1; readings <= 5; readings++) {
        expect(await reading(rpc, store)).toMatchObject({
          read: 0,
          unlisted: false,
          more: true,
          pullsUnstored: 1,
        });
        // Each one the same: the list, and the first crowded slot left.
        expect(calls).toEqual({
          signatures: 2 * readings,
          transaction: 0,
          blocks: 0,
        });
      }
      expect(await store.cursor(MINT_A)).toMatchObject({ slot: 10n });

      // The job reads every one of the slots as its block, in two runs (a
      // run keeps the oldest 1,001 entries of a list), and stores the pull.
      expect(await jobReading(rpc, store)).toMatchObject({
        stored: 0,
        more: true,
      });
      expect(await jobReading(rpc, store)).toMatchObject({
        stored: 1,
        more: false,
      });
      expect(calls.blocks).toBe(CROWDED);
      expect(calls.transaction).toBe(1);
    });

    test("this server's reading hands the route's limits to the reader: the node is asked for no block", async () => {
      const READING_RPC_URL = "http://offline.invalid/read-behind";
      const accounts = createFakeChain();
      const token = await writeLiveToken(accounts, {
        number: 7,
        pulls: 1,
        lastPullAt: 1_800_000_700n,
      });
      // A node behind `fetch`, where nothing leaves the process: the
      // token's launch record, and a list with 17 transactions that name
      // it in one slot, above the slot read last.
      const listed = [
        ...Array.from({ length: 17 }, (_, at) => ({
          signature: `crowd${at}`,
          slot: 20,
        })),
        { signature: "launch", slot: 10 },
      ].map((entry) => ({
        ...entry,
        err: null,
        memo: null,
        blockTime: 1_800_000_600 + entry.slot,
        confirmationStatus: "finalized",
      }));
      const asked: string[] = [];
      const answer = (method: string, params: unknown[]) => {
        switch (method) {
          case "getAccountInfo": {
            const account = accounts.accounts.get(params[0] as Address);
            return {
              context: { slot: 30 },
              value: account
                ? {
                    data: [
                      Buffer.from(account.data).toString("base64"),
                      "base64",
                    ],
                    executable: account.executable,
                    lamports: Number(account.lamports),
                    owner: account.owner,
                    rentEpoch: 0,
                    space: account.data.length,
                  }
                : null,
            };
          }
          case "getSignaturesForAddress":
            return listed;
          case "getBlock":
            return {
              blockHeight: 19,
              blockTime: 1_800_000_620,
              blockhash: "11111111111111111111111111111111",
              parentSlot: 19,
              previousBlockhash: "11111111111111111111111111111111",
              transactions: [],
            };
          default:
            throw new Error(`The reading asked the node for ${method}`);
        }
      };
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
        input: string | URL | Request,
        init?: RequestInit
      ) => {
        if (String(input) !== READING_RPC_URL)
          throw new Error("A request left for somewhere else");
        const call = JSON.parse(String(init?.body)) as {
          id: unknown;
          method: string;
          params: unknown[];
        };
        asked.push(call.method);
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: call.id,
            result: answer(call.method, call.params),
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }) as typeof fetch);
      try {
        const store = createMemoryTokenEventStore();
        await store.record(
          { mint: token.mint, signature: "launch" as never, slot: 10n },
          []
        );
        // As the route starts it (`marketTokenDependencies`).
        expect(
          await syncLiveToken(token.mint, {
            rpcUrl: READING_RPC_URL,
            store,
            ...READ_BEHIND_LIMITS,
          })
        ).toMatchObject({ found: 17, read: 0, more: true, unlisted: false });
        expect(asked).toEqual(["getAccountInfo", "getSignaturesForAddress"]);

        // The same reading without the route's limits asks for the slot's
        // block: it is the limits that keep it from this process.
        asked.length = 0;
        await syncLiveToken(token.mint, { rpcUrl: READING_RPC_URL, store });
        expect(asked).toEqual([
          "getAccountInfo",
          "getSignaturesForAddress",
          "getBlock",
        ]);
      } finally {
        fetchSpy.mockRestore();
      }
    });
  });

  test("a database that hangs doesn't hold the answer: past its time the read counts as failed", async () => {
    const state = { time: 1_762_810_830_000, hangs: true };
    const deps = createTokenPulls({
      storedPulls: (mint) =>
        state.hangs ? new Promise(() => {}) : Promise.resolve(listOf(mint)),
      syncToken: async () => {},
      runAfter: () => {},
      now: () => state.time,
      storedPullsTimeoutMs: 20,
    });
    await expect(deps.storedPulls(MINT_A)).rejects.toThrow();
    expect(errors).toEqual(["[market] pulls: unreadable"]);
    state.hangs = false;
    state.time += STORED_PULLS_REFRESH_MS;
    expect(await deps.storedPulls(MINT_A)).toEqual(listOf(MINT_A));
  });

  test("a token's stored events are read from the database at most every 5 seconds, however many ask; each token for itself", async () => {
    const { state, deps } = pulls();
    for (let i = 0; i < 100; i++)
      expect(await deps.storedPulls(MINT_A)).toEqual(listOf(MINT_A));
    expect(state.reads).toEqual([MINT_A]);
    await deps.storedPulls(MINT_B);
    expect(state.reads).toEqual([MINT_A, MINT_B]);
    state.time += STORED_PULLS_REFRESH_MS - 1;
    await deps.storedPulls(MINT_A);
    expect(state.reads).toHaveLength(2);
    state.time += 1;
    await deps.storedPulls(MINT_A);
    expect(state.reads).toEqual([MINT_A, MINT_B, MINT_A]);
  });

  test("those who ask at the same time share one read", async () => {
    const { state, deps } = pulls();
    await Promise.all(
      Array.from({ length: 20 }, () => deps.storedPulls(MINT_A))
    );
    expect(state.reads).toEqual([MINT_A]);
  });

  test("a database that can't be read: no list, one line, and it isn't asked again before the 5 seconds are over", async () => {
    const { state, deps } = pulls();
    await deps.storedPulls(MINT_A);
    state.time += STORED_PULLS_REFRESH_MS;
    state.fails = true;
    // Not the list from before: a list that can't be read again is none.
    await expect(deps.storedPulls(MINT_A)).rejects.toThrow();
    await expect(deps.storedPulls(MINT_A)).rejects.toThrow();
    expect(state.reads).toHaveLength(2);
    expect(errors).toEqual(["[market] pulls: unreadable"]);
    // And back, once it can be read again.
    state.fails = false;
    state.time += STORED_PULLS_REFRESH_MS;
    expect(await deps.storedPulls(MINT_A)).toEqual(listOf(MINT_A));
  });

  test("a reading runs after the answer, not in it", async () => {
    const { state, deps, runLater } = pulls();
    deps.readBehind(MINT_A);
    expect(state.synced).toEqual([]);
    expect(state.later).toHaveLength(1);
    await runLater();
    expect(state.synced).toEqual([MINT_A]);
  });

  test("a token's reading is started at most every 15 seconds, however many ask; each token for itself", async () => {
    const { state, deps, runLater } = pulls();
    for (let i = 0; i < 100; i++) deps.readBehind(MINT_A);
    deps.readBehind(MINT_B);
    await runLater();
    expect(state.synced).toEqual([MINT_A, MINT_B]);
    state.time += READ_BEHIND_INTERVAL_MS - 1;
    deps.readBehind(MINT_A);
    await runLater();
    expect(state.synced).toHaveLength(2);
    state.time += 1;
    deps.readBehind(MINT_A);
    await runLater();
    expect(state.synced).toEqual([MINT_A, MINT_B, MINT_A]);
  });

  test("a reading that fails is one line without the error's text, and the next one is started as usual", async () => {
    const { state, deps, runLater } = pulls();
    state.syncFails = true;
    deps.readBehind(MINT_A);
    await runLater();
    expect(errors).toEqual(["[market] pulls: reading failed"]);
    state.syncFails = false;
    state.time += READ_BEHIND_INTERVAL_MS;
    deps.readBehind(MINT_A);
    await runLater();
    expect(state.synced).toEqual([MINT_A, MINT_A]);
  });

  test("a reading that can't be started doesn't break the answer", () => {
    const { state, deps } = pulls();
    state.afterFails = true;
    expect(() => deps.readBehind(MINT_A)).not.toThrow();
    expect(errors).toEqual(["[market] pulls: reading not started"]);
    expect(state.synced).toEqual([]);
  });

  test("a clock that was set back doesn't stop the readings", async () => {
    const { state, deps, runLater } = pulls();
    deps.readBehind(MINT_A);
    await runLater();
    state.time -= 3_600_000;
    deps.readBehind(MINT_A);
    await runLater();
    expect(state.synced).toEqual([MINT_A, MINT_A]);
  });

  test("one reading of a token at a time: one that outlasts the 15 seconds isn't joined by a second", async () => {
    const { state, deps } = pulls();
    let finish = () => {};
    state.syncWaits = new Promise<void>((resolve) => (finish = resolve));
    deps.readBehind(MINT_A);
    const first = state.later.splice(0).map((task) => task());
    expect(state.synced).toEqual([MINT_A]);
    // Long past the interval, and it still runs: nothing is started.
    state.time += 10 * READ_BEHIND_INTERVAL_MS;
    for (let i = 0; i < 100; i++) deps.readBehind(MINT_A);
    expect(state.later).toEqual([]);
    // Another token's reading is its own.
    deps.readBehind(MINT_B);
    expect(state.later).toHaveLength(1);
    // Once it has ended, the next request starts one again.
    finish();
    await Promise.all(first);
    deps.readBehind(MINT_A);
    expect(state.later).toHaveLength(2);
  });

  test("a reading that failed, or couldn't be started, doesn't block the next", async () => {
    const { state, deps, runLater } = pulls();
    state.syncFails = true;
    deps.readBehind(MINT_A);
    await runLater();
    state.afterFails = true;
    state.time += READ_BEHIND_INTERVAL_MS;
    deps.readBehind(MINT_A);
    state.syncFails = false;
    state.afterFails = false;
    state.time += READ_BEHIND_INTERVAL_MS;
    deps.readBehind(MINT_A);
    await runLater();
    expect(state.synced).toEqual([MINT_A, MINT_A]);
  });
});

describe("the live tokens with their owners, for the server alone", () => {
  test("the list as the chain gives it, from the same read the snapshot uses", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [
      await writeLiveToken(w.chain, { number: 7, sol: 10n * SOL }),
      await writeLiveToken(w.chain, { number: 12 }),
    ];
    const listed = await w.liveTokens();
    expect(
      listed?.map(({ number, mint, owner }) => ({ number, mint, owner }))
    ).toEqual(
      w.state.live.map((token) => ({
        number: token.number,
        mint: token.mint,
        owner: addressOf(5, token.number),
      }))
    );
    expect(w.state.lists).toBe(1);
    // The snapshot is read from that list: no second listing.
    await w.snapshot();
    for (let i = 0; i < 100; i++) await w.liveTokens();
    expect(w.state.lists).toBe(1);
    // And a snapshot's tokens carry no owner.
    const text = JSON.stringify((await w.snapshot())?.tokens, (_, value) =>
      typeof value === "bigint" ? value.toString() : value
    );
    for (const token of w.state.live)
      expect(text).not.toContain(addressOf(5, token.number));

    // The list is read again after a minute, whoever asks first.
    w.state.live.push(await writeLiveToken(w.chain, { number: 31 }));
    w.state.time = start + LIVE_TOKENS_REFRESH_MS - 1;
    expect(await w.liveTokens()).toHaveLength(2);
    w.state.time = start + LIVE_TOKENS_REFRESH_MS;
    expect(await w.liveTokens()).toHaveLength(3);
    expect(w.state.lists).toBe(2);
    expect(await w.numbers()).toEqual([7, 12, 31]);
    expect(w.state.lists).toBe(2);
  });

  test("without any list: null, and the list that was read last while it can't be read again", async () => {
    const w = world();
    w.state.listFails = true;
    expect(await w.liveTokens()).toBeNull();
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
    errors.length = 0;

    w.state.listFails = false;
    w.state.live = [await writeLiveToken(w.chain, { number: 7 })];
    w.state.time += MARKET_REFRESH_MS;
    expect(await w.liveTokens()).toHaveLength(1);
    w.state.listFails = true;
    w.state.time += 10 * LIVE_TOKENS_REFRESH_MS;
    expect(await w.liveTokens()).toHaveLength(1);
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
  });
});

describe("the public profiles the server keeps", () => {
  const lena: KnownPerson = {
    tokenNumber: 7,
    xHandle: "lena",
    benchHandle: "lena.bench",
    name: "Lena",
    avatarUrl: null,
    relation: "pulled",
  };
  const mira: KnownPerson = { ...lena, tokenNumber: 12, xHandle: "mira" };

  function profiles() {
    const state = {
      time: 1_762_810_830_000,
      people: [lena] as KnownPerson[],
      reads: 0,
      fails: false,
      hangs: false,
    };
    const kept = createPublicPeople({
      read: async () => {
        state.reads += 1;
        if (state.hangs) return new Promise<KnownPerson[]>(() => {});
        if (state.fails)
          throw new Error("connect ECONNREFUSED database-secret");
        return state.people;
      },
      now: () => state.time,
      readTimeoutMs: 50,
    });
    return { state, kept };
  }

  test("the times: read at most every 15 seconds, and the database gets three", () => {
    expect(PUBLIC_PEOPLE_REFRESH_MS).toBe(15_000);
    expect(PUBLIC_PEOPLE_TIMEOUT_MS).toBe(3_000);
  });

  test("read at most every 15 seconds, however many ask", async () => {
    const { state, kept } = profiles();
    const start = state.time;
    expect(state.reads).toBe(0);
    const answers = await Promise.all(
      Array.from({ length: 100 }, () => kept.people())
    );
    for (const answer of answers) expect(answer).toEqual([lena]);
    expect(state.reads).toBe(1);

    // mira publishes her profile: listed with the next read.
    state.people = [lena, mira];
    state.time = start + PUBLIC_PEOPLE_REFRESH_MS - 1;
    for (let i = 0; i < 100; i++) expect(await kept.people()).toEqual([lena]);
    expect(state.reads).toBe(1);
    state.time = start + PUBLIC_PEOPLE_REFRESH_MS;
    expect(await kept.people()).toEqual([lena, mira]);
    expect(state.reads).toBe(2);
  });

  test("a read that fails: the last list for a minute, then none; logged once per read, as a code", async () => {
    const { state, kept } = profiles();
    const start = state.time;
    await kept.people();
    state.fails = true;
    state.time = start + PUBLIC_PEOPLE_REFRESH_MS;
    expect(await kept.people()).toEqual([lena]);
    expect(errors).toEqual(["[market] people: unreadable"]);
    for (let i = 0; i < 50; i++) await kept.people();
    expect(errors).toHaveLength(1);
    state.time = start + MARKET_STALE_MS - 1;
    expect(await kept.people()).toEqual([lena]);
    state.time = start + MARKET_STALE_MS;
    expect(await kept.people()).toBeNull();
    expect(errors.join("\n")).not.toContain("database-secret");
    // And back.
    state.fails = false;
    state.time += PUBLIC_PEOPLE_REFRESH_MS;
    expect(await kept.people()).toEqual([lena]);
  });

  test("a database that hangs counts as failed after the timeout", async () => {
    const { state, kept } = profiles();
    state.hangs = true;
    const started = Date.now();
    expect(await kept.people()).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(errors).toEqual(["[market] people: unreadable"]);
  });

  test("this server's own: neither a node nor a database in the tests, so no list, and only codes in the log", async () => {
    // The server's RPC answers nothing here, and nothing else is asked.
    const asked: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      input: unknown
    ) => {
      asked.push(String(input));
      return Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`));
    }) as unknown as typeof fetch);
    try {
      expect(await publicPeopleDependencies.people()).toBeNull();
      expect(new Set(asked)).toEqual(new Set([SECRET_RPC_URL]));
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join("\n")).not.toContain("api-key");
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("a token's holders, for its route", () => {
  const token = {
    number: 7,
    mint: addressOf(1, 7),
    pool: addressOf(2, 7),
    sqrtPrice: sqrtPriceWith(10n * SOL),
    pulls: 1,
    unpaidTickets: 0,
  };
  const START = 1_762_810_830_000;

  test("the times: two seconds for the count, five minutes between reads nothing else asks for", () => {
    expect(HOLDERS_WAIT_MS).toBe(2_000);
    expect(HOLDERS_STEP_MS).toBe(300_000);
  });

  test("the mark changes with a trade, a pull, a payout and every five minutes, and with nothing else", () => {
    const mark = holdersMark(token, START);
    // The same token at the same time: the same mark.
    expect(holdersMark({ ...token }, START)).toBe(mark);
    // Within the same five minutes it stands.
    const stepStart = Math.floor(START / HOLDERS_STEP_MS) * HOLDERS_STEP_MS;
    expect(holdersMark(token, stepStart)).toBe(mark);
    expect(holdersMark(token, stepStart + HOLDERS_STEP_MS - 1)).toBe(mark);
    // It changes with each of the four.
    const changed = [
      holdersMark({ ...token, sqrtPrice: token.sqrtPrice + 1n }, START),
      holdersMark({ ...token, pulls: 2 }, START),
      holdersMark({ ...token, unpaidTickets: 1 }, START),
      holdersMark(token, stepStart + HOLDERS_STEP_MS),
      holdersMark(token, stepStart - 1),
    ];
    for (const other of changed) expect(other).not.toBe(mark);
    // And each change gives a mark of its own: none passes for another.
    expect(new Set([mark, ...changed]).size).toBe(changed.length + 1);
    // A pull that ends at the very price an earlier read saw still shows.
    expect(holdersMark({ ...token, pulls: 2 }, START)).not.toBe(
      holdersMark({ ...token, pulls: 1 }, START)
    );
  });

  /** A book that answers `read` and writes down what it was asked. */
  function book(read: () => Promise<HoldersRead | null>) {
    const asked: Array<{ mint: string; pool: string; moved: bigint }> = [];
    return {
      asked,
      book: {
        holders: (of: { mint: Address; pool: Address; moved: bigint }) => {
          asked.push(of);
          return read();
        },
      },
    };
  }
  const held = (count: number, stale = false): HoldersRead => ({
    holders: [],
    count,
    cut: false,
    readAt: 1_762_810_830,
    stale,
  });
  const market = { ...token } as Parameters<
    ReturnType<typeof createHoldersCount>
  >[0];

  test("the count from the book, asked with the token's mint, pool and mark", async () => {
    const { asked, book: holders } = book(async () => held(4));
    const count = createHoldersCount({ book: holders, now: () => START });
    expect(await count(market)).toBe(4);
    expect(asked).toEqual([
      { mint: token.mint, pool: token.pool, moved: holdersMark(token, START) },
    ]);
    // Holders the book could only serve from before a failed read still count.
    const stale = book(async () => held(3, true));
    expect(
      await createHoldersCount({ book: stale.book, now: () => START })(market)
    ).toBe(3);
  });

  test("no count where the book has none, fails, or takes too long: never an error", async () => {
    const none = book(async () => null);
    expect(await createHoldersCount({ book: none.book })(market)).toBeNull();
    const failing = book(() =>
      Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`))
    );
    expect(await createHoldersCount({ book: failing.book })(market)).toBeNull();
    const throwing = {
      holders: () => {
        throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
      },
    };
    expect(await createHoldersCount({ book: throwing })(market)).toBeNull();
    // A node that hangs: the numbers don't wait for it.
    const hanging = book(() => new Promise<HoldersRead | null>(() => {}));
    const started = Date.now();
    expect(
      await createHoldersCount({ book: hanging.book, waitMs: 50 })(market)
    ).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(errors).toEqual([]);
  });
});

describe("a token's trades, for its route", () => {
  const token = {
    number: 7,
    mint: addressOf(1, 7),
    pool: addressOf(2, 7),
    sqrtPrice: sqrtPriceWith(10n * SOL),
    feesTaken: 5n << 100n,
    pulls: 1,
  };

  test("the mark changes with the fees the pool has taken, with its price and with a pull, and with nothing else", () => {
    const mark = tradesMark(token);
    expect(tradesMark({ ...token })).toBe(mark);
    const others = [
      // A trade and the same back: the price is where it was, the fees aren't.
      tradesMark({ ...token, feesTaken: token.feesTaken + 1n }),
      tradesMark({ ...token, sqrtPrice: token.sqrtPrice + 1n }),
      tradesMark({ ...token, sqrtPrice: token.sqrtPrice - 1n }),
      tradesMark({ ...token, pulls: 2 }),
      tradesMark({ ...token, pulls: 0 }),
      // The three don't run into each other: the largest price there is,
      // the most pulls, and fees that fill their 256 bits.
      tradesMark({ ...token, sqrtPrice: token.sqrtPrice + 1n, pulls: 0 }),
      tradesMark({ ...token, sqrtPrice: (1n << 128n) - 1n }),
      tradesMark({ ...token, pulls: 0xffff_ffff }),
      tradesMark({ ...token, feesTaken: (1n << 256n) - 1n }),
      tradesMark({ feesTaken: 0n, sqrtPrice: 1n << 127n, pulls: 0 }),
      tradesMark({ feesTaken: 1n, sqrtPrice: 0n, pulls: 0 }),
    ];
    expect(new Set([mark, ...others]).size).toBe(12);
    // Each of the three has its own bits: no two tokens that differ in one
    // bit of one of them share a mark.
    const none = { feesTaken: 0n, sqrtPrice: 0n, pulls: 0 };
    const single = [
      ...Array.from({ length: 256 }, (_, bit) =>
        tradesMark({ ...none, feesTaken: 1n << BigInt(bit) })
      ),
      ...Array.from({ length: 128 }, (_, bit) =>
        tradesMark({ ...none, sqrtPrice: 1n << BigInt(bit) })
      ),
      ...Array.from({ length: 32 }, (_, bit) =>
        tradesMark({ ...none, pulls: 2 ** bit })
      ),
    ];
    expect(new Set(single).size).toBe(256 + 128 + 32);
    // No clock: the same token is the same mark whenever it is asked.
    setSystemTime(new Date(Date.parse("2027-01-01T00:00:00Z")));
    expect(tradesMark(token)).toBe(mark);
  });

  // Stands before the test of a node that can't be reached: after a read
  // that failed, the traders' numbers rest for 5 seconds.
  test("on this server's settings, the traders' token states wait in the server's line with the trades, as the same reader", async () => {
    /** What the node was asked, in the order the requests left. */
    const asked: string[] = [];
    let commitment: unknown;
    let answerFirst = () => {};
    const firstAnswered = new Promise<void>((resolve) => {
      answerFirst = resolve;
    });
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      expect(String(input)).toBe(SECRET_RPC_URL);
      const call = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
        params: [unknown, { commitment?: string }?];
      };
      const states = call.method === "getMultipleAccounts";
      asked.push(states ? "token states" : String(call.params[0]));
      if (states) commitment = call.params[1]?.commitment;
      // The node takes its time over the first request.
      if (asked.length === 1) await firstAnswered;
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: call.id,
          // No trades on the list, and no account at any address.
          result: states
            ? {
                context: { slot: 1 },
                value: (call.params[0] as unknown[]).map(() => null),
              }
            : [],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch);
    const pause = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    try {
      const deps = marketTradesDependencies();
      const traded = {
        ...token,
        mint: addressOf(1, 51),
        pool: addressOf(2, 51),
      };
      const others = addressOf(4, 53);
      const trades = deps.newest(traded as Parameters<typeof deps.newest>[0]);
      for (let tries = 0; tries < 500 && asked.length === 0; tries++)
        await pause(2);
      // While the trades' request is with the node: a page's traders are
      // asked for, and then something else of the line.
      const numbers = deps.traderNumbers([addressOf(3, 51)]);
      await pause(50);
      const other = createChainHistory(SECRET_RPC_URL).signatures(
        others,
        null,
        5
      );
      await pause(50);
      // Neither has left: the line sends one request at a time.
      expect(asked).toEqual([traded.pool]);
      answerFirst();
      expect((await numbers).size).toBe(0);
      expect((await trades)?.trades).toEqual([]);
      await other;
      // The token states were asked behind the other reading, though they
      // were asked for before it: their request entered the line only once
      // the trades' request before it had been answered.
      expect(asked).toEqual([traded.pool, others, "token states"]);
      // As final, as the trades are: the RPC library leaves "finalized"
      // out of a request, since it is what a node answers with unasked.
      expect(commitment).toBeUndefined();
      expect(errors).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("on this server's settings, a node that can't be reached costs the trades and the numbers, and nothing rejects", async () => {
    const calls: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      calls.push(
        `${String(input) === SECRET_RPC_URL ? "rpc" : "elsewhere"} ${
          (JSON.parse(String(init?.body)) as { method: string }).method
        }`
      );
      throw new TypeError(`fetch failed: ${SECRET_RPC_URL}`);
    }) as unknown as typeof fetch);
    try {
      const deps = marketTradesDependencies();
      const asked = token as Parameters<typeof deps.newest>[0];
      expect(await deps.newest(asked)).toBeNull();
      // A cursor of a list this server never read names nothing: no request.
      expect(await deps.before(asked, `${"2".repeat(88)}:0`)).toBeNull();
      expect((await deps.traderNumbers([addressOf(3, 7)])).size).toBe(0);
      // The trades are asked of the pool's list, the numbers of the
      // traders' token states: both of this server's RPC, and nothing else.
      expect(calls).toEqual([
        "rpc getSignaturesForAddress",
        "rpc getMultipleAccounts",
      ]);
      expect(errors).toEqual([
        "[trades] unreadable",
        "[market] traders: unreadable",
      ]);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("on this server's settings, every token's trades wait in the server's line as one reader", async () => {
    /** The addresses whose lists the node was asked for, in the order the requests left. */
    const asked: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const call = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
        params: [string];
      };
      expect(call.method).toBe("getSignaturesForAddress");
      asked.push(call.params[0]);
      // Nothing names the address yet.
      return new Response(
        JSON.stringify({ jsonrpc: "2.0", id: call.id, result: [] }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch);
    try {
      const deps = marketTradesDependencies();
      const first = {
        ...token,
        mint: addressOf(1, 41),
        pool: addressOf(2, 41),
      };
      const second = {
        ...token,
        mint: addressOf(1, 42),
        pool: addressOf(2, 42),
      };
      const others = addressOf(4, 43);
      // Two tokens' trades are asked for, then something else of the line.
      const reads = [
        deps.newest(first as Parameters<typeof deps.newest>[0]),
        deps.newest(second as Parameters<typeof deps.newest>[0]),
      ];
      const other = createChainHistory(SECRET_RPC_URL).signatures(
        others,
        null,
        5
      );
      const [a, b] = await Promise.all(reads);
      await other;
      expect([a?.trades, b?.trades]).toEqual([[], []]);
      // The other reading isn't behind both: the two tokens' requests
      // entered the line one at a time.
      expect(asked).toHaveLength(3);
      expect(asked.indexOf(others)).toBeLessThan(asked.indexOf(second.pool));
      expect(asked.indexOf(first.pool)).toBeLessThan(
        asked.indexOf(second.pool)
      );
      expect(errors).toEqual([]);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
