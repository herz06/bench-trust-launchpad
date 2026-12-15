import { SECRET_RPC_URL } from "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  afterAll,
  afterEach,
  beforeAll,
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
import type {
  MarketLiveTokenPayload,
  MarketParticipantsPayload,
  MarketSale,
  MarketSaleTokenPayload,
  MarketTokensPayload,
} from "../market/types";
import { CLUSTERS, MARKET_DATA_SOURCES } from "./env";
import type { HoldersRead } from "./holders-book";
import { forgetRetiredMints, type SaleSummary } from "./launch-chain";
import {
  handleMarketToken,
  type MarketTokenDependencies,
} from "./market-handlers";
import {
  handleMarketParticipants,
  type MarketParticipantsDependencies,
} from "./market-participants-handlers";
import {
  CHARTS_FOLLOW,
  chartSourceFor,
  HOLDERS_STEP_MS,
  HOLDERS_WAIT_MS,
  holdersMark,
  createHoldersCount,
  createMarketSnapshots,
  createPublicPeople,
  createSaleDependencies,
  createTokenPulls,
  LIVE_TOKENS_REFRESH_MS,
  MARKET_READ_TIMEOUT_MS,
  MARKET_REFRESH_MS,
  MARKET_STALE_MS,
  marketDependencies,
  marketTradesDependencies,
  ownersOf,
  PUBLIC_PEOPLE_REFRESH_MS,
  PUBLIC_PEOPLE_TIMEOUT_MS,
  publicPeopleDependencies,
  PULLS_LISTED,
  READ_BEHIND_INTERVAL_MS,
  READ_BEHIND_LIMITS,
  READ_BEHIND_MAX_BLOCKS,
  READ_BEHIND_MAX_LISTED,
  READ_BEHIND_MAX_TRANSACTIONS,
  solUsdHoursDependencies,
  STORED_PULLS_REFRESH_MS,
  STORED_PULLS_TIMEOUT_MS,
  tradesMark,
} from "./market-runtime";
import {
  createSaleBook,
  createSaleRpc,
  SALE_FIGURES_REFRESH_MS,
  SALE_STALE_MS,
  SALE_TOKENS_KEPT,
  type SaleRpc,
} from "./sale-book";
import {
  addressOf,
  saleMint,
  saleOwner,
  SOL,
  writeSale,
  writeTicket,
  writeTokenState,
} from "./test-market";
import {
  RECORDED_M0,
  RECORDED_PULLS,
  writeDlmmLiveToken,
  writeDlmmWorldSettings,
  type DlmmTestToken,
  type DlmmTestTokenFields,
  type RecordedState,
} from "./test-dlmm-market";
import type { Call } from "../chain/test-runtime";
import {
  dlmmNames,
  landedCalls,
  ranDlmmPull,
  type DlmmNames,
} from "./test-dlmm-actions";
import { createFakeChain, type FakeChain } from "./test-token-chain";
import { createChainHistory } from "./chain-history";
import type { ChainAccount } from "./token-chain";
import { createTraderNumbers } from "./trader-numbers";
import { syncTokenEvents, type TokenEventsRpc } from "./token-events";
import { syncLiveToken } from "./token-events-runtime";
import { createMemoryTokenEventStore } from "./token-events-store";
import type { StoredTokenEvent, WatchTransaction } from "./token-events-types";

/** What the runtime wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

// The scan for retired tokens is kept for the process (launch-chain.ts:
// listRetiredMints): this file starts and ends as a new process would.
beforeAll(() => forgetRetiredMints());
afterAll(() => forgetRetiredMints());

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
      /^(\[market\] (live-tokens: unreadable|snapshot: (unreadable|tokens_left_out)|sales: (unreadable|tokens_left_out)|pulls: (unreadable|reading failed|reading not started)|owners: unreadable|connections: unreadable|people: (unreadable|connections unreadable)|traders: unreadable|participants: unreadable|template: unreadable)|\[trades\] unreadable)$/
    );
  }
});

describe("where each cluster's charts come from", () => {
  test("every cluster is answered for: on mainnet from the source the server's setting names, on devnet and a local chain from nowhere", () => {
    expect(Object.keys(CHARTS_FOLLOW).sort()).toEqual([...CLUSTERS].sort());
    for (const source of MARKET_DATA_SOURCES) {
      expect(chartSourceFor("localnet", source)).toBe("none");
      expect(chartSourceFor("devnet", source)).toBe("none");
      expect(chartSourceFor("mainnet", source)).toBe(source);
    }
  });
});

/** A live token as the listing names it. */
const sale = (token: DlmmTestToken): SaleSummary => ({
  owner: addressOf(5, token.number),
  mint: token.mint,
  number: token.number,
  phase: SalePhase.Live,
  closedAt: 1_800_000_500n,
  presaleTotal: 2n * SOL,
  depositors: 1,
});

/**
 * Moments of the record's pools (test-dlmm-market.ts), each with what the
 * real program's pull from there took, which is "trusted with" there: on
 * the floor, where a pull leaves a pool and nothing is taken (pulls[1]);
 * right after a launch with a trusted sale of 1 SOL (pulls[5]); after a buy
 * of 100 SOL (pulls[6]); after a buy of 10,000 SOL (pulls[7]).
 */
const ON_THE_FLOOR = RECORDED_PULLS[1];
const LAUNCHED = RECORDED_PULLS[5];
const AFTER_100_SOL = RECORDED_PULLS[6];
const AFTER_10_000_SOL = RECORDED_PULLS[7];
/** What the real pull took out of the pool at `state`: "trusted with" there. */
const tookAt = (state: (typeof RECORDED_PULLS)[number]) =>
  BigInt(state.liquidityLamports);

let tokensWritten = 0;
/**
 * TT `number` on DLMM Pro, its pool as the record kept it at `state`
 * (default: right after its launch), under a mint and a pool no other token
 * of the run has, unless `mint` names one. The snapshot keeps each DLMM Pro
 * token's record for good by its mint (market-chain.ts: keptDlmmRecords),
 * so a token written here is read from the start, as a token that launched
 * just now is: its launch record, its DLMM Pro record, then its pool, the
 * pool's two tick arrays and its vault.
 */
async function writeToken(
  chain: FakeChain,
  fields: Omit<DlmmTestTokenFields, "state" | "as"> & {
    state?: (typeof RECORDED_PULLS)[number];
    mint?: Address;
  }
): Promise<DlmmTestToken> {
  const id = ++tokensWritten;
  const state = fields.state ?? LAUNCHED;
  return writeDlmmLiveToken(chain, {
    vaultTokens: BigInt(state.vaultTokens),
    ...fields,
    state,
    as: {
      mint: fields.mint ?? addressOf(0x71, id),
      pool: addressOf(0x72, id),
    },
  });
}

/** A trade on `token`'s pool: its pool and tick arrays as the record kept them at `state`. */
async function trade(
  chain: FakeChain,
  token: DlmmTestToken,
  state: RecordedState
) {
  const moved = createFakeChain();
  await writeDlmmLiveToken(moved, {
    number: token.number,
    state,
    as: { mint: token.mint, pool: token.pool },
  });
  for (const at of [token.pool, token.tickArrayLower, token.tickArrayUpper])
    chain.set(moved.accounts.get(at)!);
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
    live: [] as DlmmTestToken[],
    /** The tokens whose sale isn't over, as the listing answers them. */
    selling: [] as SaleSummary[],
    lists: 0,
    listFails: false,
  };
  const snapshots = createMarketSnapshots({
    reader: chain.reader,
    listSales: async () => {
      state.lists += 1;
      if (state.listFails) throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
      return [...state.live.map(sale), ...state.selling];
    },
    now: () => state.time,
  });
  const { snapshot, liveTokens } = snapshots;
  const numbers = async () =>
    (await snapshot())?.tokens.map((token) => token.number) ?? null;
  return {
    chain,
    state,
    snapshot,
    liveTokens,
    numbers,
    owners: snapshots.owners,
    listedTokens: snapshots.listedTokens,
    sale: snapshots.sale,
    saleFigures: snapshots.saleFigures,
  };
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
      await writeToken(w.chain, { number: 7, state: AFTER_100_SOL }),
      await writeToken(w.chain, { number: 12, state: ON_THE_FLOOR }),
    ];
    // Nothing is read until somebody asks.
    expect(w.state.lists).toBe(0);
    expect(w.chain.requests).toHaveLength(0);

    const first = await w.snapshot();
    expect(first?.tokens.map((token) => token.number)).toEqual([7, 12]);
    expect(w.state.lists).toBe(1);
    // The launch records, the tokens' DLMM Pro records (read once and kept
    // for good), then each token's pool, its tick arrays and its vault.
    expect(w.chain.requests).toHaveLength(3);

    // A thousand visitors within the 5 seconds: the same snapshot, no read.
    w.state.time = start + 4_999;
    for (let i = 0; i < 1_000; i++) expect(await w.snapshot()).toBe(first);
    expect(w.state.lists).toBe(1);
    expect(w.chain.requests).toHaveLength(3);

    // Every 5 seconds the numbers again, without the DLMM Pro records kept
    // from the first; the list not before the minute is over.
    for (let seconds = 5; seconds < 60; seconds += 5) {
      w.state.time = start + seconds * 1_000;
      expect(await w.snapshot()).not.toBe(first);
      expect(await w.snapshot()).toBe(await w.snapshot());
      expect(w.chain.requests).toHaveLength(3 + (seconds / 5) * 2);
      expect(w.state.lists).toBe(1);
    }
    w.state.time = start + 60_000;
    await w.snapshot();
    expect(w.state.lists).toBe(2);
    expect(w.chain.requests).toHaveLength(3 + 12 * 2);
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
    const first = await writeToken(w.chain, { number: 7, state: LAUNCHED });
    w.state.live = [first];
    expect((await w.snapshot())?.tokens[0].trustedWithLamports).toBe(
      tookAt(LAUNCHED)
    );

    // A buy, and another token's launch, two seconds later.
    w.state.time = start + 2_000;
    await trade(w.chain, first, AFTER_100_SOL);
    w.state.live.push(await writeToken(w.chain, { number: 12 }));
    expect((await w.snapshot())?.tokens[0].trustedWithLamports).toBe(
      tookAt(LAUNCHED)
    );

    w.state.time = start + 5_000;
    const next = await w.snapshot();
    expect(next?.tokens[0].trustedWithLamports).toBe(tookAt(AFTER_100_SOL));
    expect(next?.tokens.map((token) => token.number)).toEqual([7]);

    w.state.time = start + 55_000;
    expect(await w.numbers()).toEqual([7]);
    w.state.time = start + 60_000;
    expect(await w.numbers()).toEqual([7, 12]);
    expect(errors).toEqual([]);
  });

  test("one read in flight at a time: those who ask meanwhile wait for it and share it", async () => {
    const chain = createFakeChain();
    const token = await writeToken(chain, { number: 7 });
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
      listSales: async () => {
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
    // The launch record, the DLMM Pro record, the pool's accounts.
    expect(requests).toBe(3);
  });

  test("if the chain can't be read, the last snapshot is served while it is younger than 60 seconds; then there is none", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeToken(w.chain, { number: 7 })];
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
    w.state.live = [await writeToken(w.chain, { number: 7 })];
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
    const token = await writeToken(w.chain, { number: 7 });
    w.state.live = [token];
    await w.snapshot();

    w.state.listFails = true;
    w.state.live.push(await writeToken(w.chain, { number: 12 }));
    w.state.time = start + 60_000;
    await trade(w.chain, token, AFTER_100_SOL);
    const next = await w.snapshot();
    expect(next?.tokens.map(({ number }) => number)).toEqual([7]);
    expect(next?.tokens[0].trustedWithLamports).toBe(tookAt(AFTER_100_SOL));
    expect(w.state.lists).toBe(2);
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);

    // With a list in hand it is tried again a minute later, not with every snapshot.
    w.state.time = start + 115_000;
    await trade(w.chain, token, AFTER_10_000_SOL);
    expect((await w.snapshot())?.tokens[0].trustedWithLamports).toBe(
      tookAt(AFTER_10_000_SOL)
    );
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
    const good = await writeToken(w.chain, { number: 7 });
    const broken = await writeToken(w.chain, { number: 12 });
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
    // A tick array of each pool gone: such a pool is no reading of it.
    w.chain.accounts.delete(good.tickArrayLower);
    w.chain.accounts.delete(broken.tickArrayLower);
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
    if (method === "getAccountInfo") {
      const account = chain.accounts.get(params[0] as Address);
      return { context: { slot: 1 }, value: account ? json(account) : null };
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
  /** TT 31's mint, its sale's and then its live token's: one no other token of the run has. */
  const MINT_31 = addressOf(0x73, 31);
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
  const participantsRoute = async (number: string) => {
    const { GET } =
      await import("@/app/api/market/tokens/[number]/participants/route");
    return GET(
      new Request(
        `http://localhost:3002/api/market/tokens/${number}/participants`
      ),
      { params: Promise.resolve({ number }) }
    );
  };

  test("from the node's accounts to the routes' answers, with the reads the server allows itself", async () => {
    const chain = createFakeChain();
    const node = fakeNode(chain);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(node.impl);
    try {
      at(0);
      // TT 7 after a buy of 100 SOL, TT 12 on its floor, never bought, TT
      // 31's sale still open with 2 SOL in it. New launches go to DLMM Pro,
      // under the template of 100 SOL in pools of tick spacing 32.
      const trusted = await writeToken(chain, {
        number: 7,
        state: AFTER_100_SOL,
        pulls: 1,
        lastPullAt: 1_762_800_000n,
      });
      const fresh = await writeToken(chain, {
        number: 12,
        state: ON_THE_FLOOR,
      });
      writeTokenState(chain, { number: 7, mint: trusted.mint });
      writeTokenState(chain, { number: 12, mint: fresh.mint });
      const selling = await writeSale(chain, {
        number: 31,
        mint: MINT_31,
        presaleTotal: 2n * SOL,
        depositors: 1,
      });
      await writeDlmmWorldSettings(chain);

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

      // The list: found through the node's index, read again directly; every
      // launch record found and read the same way, once for the process, to
      // leave out the retired tokens; then the live tokens' launch records,
      // the tokens' DLMM Pro records, then each token's pool, its two tick
      // arrays and its vault.
      response = await tokensRoute();
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        "public, max-age=5, s-maxage=5"
      );
      const text = await response.text();
      const body = JSON.parse(text) as MarketTokensPayload;
      // No CoinGecko key in the tests' settings: no rate, so no dollars;
      // and a local chain has no charts.
      expect(body.solUsd).toBeNull();
      expect(body.chart).toBe("none");
      expect(body.tokens).toEqual([
        {
          number: 7,
          mint: trusted.mint,
          pool: trusted.pool,
          // The recorded pool's sqrt price, squared.
          price: { usd: null, sol: "0.000018946819890" },
          marketCap: {
            usd: null,
            sol: "397.883217703",
            lamports: "397883217703",
          },
          // What the real program's pull from that pool took.
          trustedWith: {
            usd: null,
            sol: "98.499996249",
            lamports: "98499996249",
          },
          launchedAt: 1_800_000_600,
          presaleTokens: "204796933639",
          // The test's settings name a database nobody answers at: who owns
          // the tokens can't be looked up, so no owner is confirmed and
          // there is no count.
          ownerConfirmed: false,
          connections: null,
          pulls: 1,
          lastPullAt: 1_762_800_000,
          restartPending: false,
          atMinimum: false,
          // A local chain: GeckoTerminal isn't asked, and no token has a trend.
          trend: null,
        },
        {
          number: 12,
          mint: fresh.mint,
          pool: fresh.pool,
          // The floor DLMM Pro's grid puts nearest 100 SOL.
          price: { usd: null, sol: "0.000004762737562" },
          marketCap: {
            usd: null,
            sol: "100.017488818",
            lamports: "100017488818",
          },
          trustedWith: { usd: null, sol: "0.000000000", lamports: "0" },
          launchedAt: 1_800_000_600,
          ownerConfirmed: false,
          presaleTokens: "204796933639",
          connections: null,
          pulls: 0,
          lastPullAt: null,
          restartPending: false,
          atMinimum: true,
          trend: null,
        },
      ]);
      // Logged once, where the lookup failed: not per token or per visitor.
      expect(errors).toEqual(["[market] owners: unreadable"]);
      errors.length = 0;
      expect(methods(node.calls)).toEqual([
        "getProgramAccounts",
        "getMultipleAccounts",
        "getProgramAccounts",
        "getMultipleAccounts",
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
        sale: null,
        // Nobody holds the token on this chain: its holders were read, in
        // one request for every token account of its mint.
        holders: 0,
        // The test's settings name a database nobody answers at: the numbers
        // come all the same, without the list of pulls.
        pullHistory: null,
      });
      expect(methods(node.calls).slice(7)).toEqual(["getProgramAccounts"]);
      expect(errors).toEqual(["[market] pulls: unreadable"]);
      errors.length = 0;
      // A token whose sale is still open isn't live, and has no numbers:
      // its route answers the sale, as the token's own state has it now.
      const TT31_SALE = {
        number: 31,
        mint: selling.mint,
        phase: "open",
        launched: false,
        committed: { usd: null, sol: "2.000000000", lamports: "2000000000" },
        depositors: 1,
        closedAt: null,
        // The database nobody answers at: whose wallet the owner's is
        // can't be told, so the owner isn't confirmed.
        ownerConfirmed: false,
        // The floor's market cap, and where a 2 SOL launch would leave the
        // pool, with what it would buy: DLMM Pro's curve from that floor
        // (the same arithmetic gives the record's nine launches exactly).
        startingMarketCap: {
          usd: null,
          sol: "100.017488818",
          lamports: "100017488818",
        },
        projected: {
          marketCap: {
            usd: null,
            sol: "103.996291032",
            lamports: "103996291032",
          },
          tokens: "405637990298",
        },
      };
      response = await tokenRoute("31");
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        "public, max-age=5, s-maxage=5"
      );
      const selling31 = await response.text();
      expect(JSON.parse(selling31)).toEqual({
        // The sale's figures were read for this answer.
        readAt: body.readAt + 3,
        stale: false,
        solUsd: null,
        chart: "none",
        token: null,
        sale: TT31_SALE,
        holders: null,
        pullHistory: null,
      });
      // Nothing of the owner's wallet, or of the node, is in the answer.
      expect(selling31).not.toContain(selling.owner);
      expect(selling31).not.toContain("api-key");
      // Three requests for it: every listed sale's token state in one,
      // Bench's DLMM Pro settings, which hold the template, and the owner's
      // token state for whoever tells whose wallet that is. No holders: it
      // has none yet.
      expect(methods(node.calls).slice(8).sort()).toEqual([
        "getAccountInfo",
        "getMultipleAccounts",
        "getMultipleAccounts",
      ]);
      expect(errors).toEqual(["[market] traders: unreadable"]);
      errors.length = 0;
      // Asked again within its five seconds, by however many: nothing is read.
      for (let i = 0; i < 20; i++)
        expect((await tokenRoute("31")).status).toBe(200);
      expect(node.calls).toHaveLength(11);
      // A number without a token is the list's to refuse: nothing is read.
      response = await tokenRoute("32");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: { code: "not_found", message: "No token has this number" },
      });
      expect(node.calls).toHaveLength(11);

      // Five seconds on, after a buy of TT 12: the numbers are read again
      // (two requests), the list isn't; and TT 12's holders are read.
      await trade(chain, fresh, LAUNCHED);
      at(5_000);
      const bought = (await (
        await tokenRoute("12")
      ).json()) as MarketLiveTokenPayload;
      expect(bought.token.trustedWith.lamports).toBe(
        tookAt(LAUNCHED).toString()
      );
      expect(bought.token.atMinimum).toBe(false);
      expect(bought.holders).toBe(0);
      expect(methods(node.calls).slice(11)).toEqual([
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getProgramAccounts",
      ]);

      // TT 31 is closed and launches. Until the minute's next list it isn't
      // among the live tokens: its own state says that it launched, and its
      // route still answers its sale, closed.
      const launched = await writeToken(chain, { number: 31, mint: MINT_31 });
      await writeSale(chain, {
        number: 31,
        mint: MINT_31,
        phase: SalePhase.Live,
        presaleTotal: 2n * SOL,
        depositors: 1,
        closedAt: 1_800_000_500n,
      });
      at(55_000);
      response = await tokenRoute("31");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        readAt: body.readAt + 55,
        stale: false,
        solUsd: null,
        chart: "none",
        token: null,
        sale: {
          ...TT31_SALE,
          phase: "closed",
          launched: true,
          closedAt: 1_800_000_500,
        },
        holders: null,
        pullHistory: null,
      });
      // The live tokens' numbers, which are five seconds old (two
      // requests), then the sales' token states again and its owner's
      // token state. The settings aren't a minute old.
      expect(methods(node.calls).slice(14).sort()).toEqual([
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getMultipleAccounts",
      ]);
      at(60_000);
      response = await tokenRoute("31");
      expect(response.status).toBe(200);
      const live31 = (await response.json()) as MarketLiveTokenPayload;
      expect(live31.token.mint).toBe(launched.mint);
      expect(live31.sale).toBeNull();
      // The list of every token twice, the launch records once for the
      // process, and the holders of TT 7, TT 12 and TT 31 once each.
      expect(
        methods(node.calls).filter((method) => method === "getProgramAccounts")
      ).toHaveLength(6);
      // Nothing failed but the database's reads: the list of pulls once for
      // TT 12 and once for TT 31, whose wallet TT 31's owner's is, and the
      // lookup of the tokens' owners, which is tried again after a minute.
      expect(errors).toEqual([
        "[market] pulls: unreadable",
        "[market] traders: unreadable",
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

  test("a token's sale and who is in it, on this server's settings: a flood makes one read of each, and every request waits in the server's line as one reader", async () => {
    // The same server an hour later, with another chain behind its RPC.
    const LATER = 3_600_000;
    const pause = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms));
    const chain = createFakeChain();
    const node = fakeNode(chain);
    /** What the node was asked, in the order the requests left, but the sales' figures. */
    const asked: string[] = [];
    /** How often the sales' token states were read: every listed sale's in one request, beside the line. */
    let figuresReads = 0;
    /** The token state of TT 42, which only the read of every sale's figures names. */
    let otherState: Address | undefined;
    let answerFirst = () => {};
    /** The node takes its time over the first request while this is set. */
    let firstAnswered: Promise<void> | null = null;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      input: string | URL | Request,
      init?: RequestInit
    ) => {
      const call = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
        params: unknown[];
      };
      // A reading that isn't the sale's: an address's transactions.
      if (call.method === "getSignaturesForAddress") {
        asked.push("another reading");
        return new Response(
          JSON.stringify({ jsonrpc: "2.0", id: call.id, result: [] }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      // The sales' figures, read with the live tokens' reader: straight
      // from the node, as the list of every token is.
      if (
        call.method === "getMultipleAccounts" &&
        (call.params[0] as Address[]).includes(otherState!)
      ) {
        figuresReads += 1;
        return node.impl(input, init);
      }
      asked.push(call.method);
      if (firstAnswered && asked.length === 1) await firstAnswered;
      return node.impl(input, init);
    }) as typeof fetch);
    const count = (method: string) =>
      asked.filter((one) => one === method).length;
    try {
      at(LATER);
      // TT 41's sale holds three deposits, TT 42's one. No token is live.
      const sale = await writeSale(chain, {
        number: 41,
        presaleTotal: 8n * SOL + 1_000_000n,
        depositors: 3,
      });
      const other = await writeSale(chain, {
        number: 42,
        presaleTotal: SOL,
        depositors: 1,
      });
      // Another template than the chain above had: 1,000 SOL, in pools of
      // tick spacing 32.
      await writeDlmmWorldSettings(chain, { startingMarketCap: 1_000n * SOL });
      const deposits: [Address, bigint][] = [
        [addressOf(7, 1), 1_000_000n],
        [addressOf(7, 2), 5n * SOL],
        [addressOf(7, 3), 3n * SOL],
      ];
      for (const [depositor, amount] of deposits)
        await writeTicket(chain, { mint: sale.mint, depositor, amount });

      // The list of every token, read as it always was: one search and one
      // read, straight from the node.
      let response = await tokensRoute();
      expect(response.status).toBe(200);
      expect(((await response.json()) as MarketTokensPayload).tokens).toEqual(
        []
      );
      expect(asked).toEqual(["getProgramAccounts", "getMultipleAccounts"]);
      expect(errors).toEqual([]);
      asked.length = 0;
      // From here on, a read that names TT 42's token state is the sales'
      // figures: nothing else asks for it.
      otherState = other.state;

      // A hundred requests at once, for the sale and for who is in it.
      firstAnswered = new Promise<void>((resolve) => {
        answerFirst = resolve;
      });
      const flood = Array.from({ length: 50 }, () => [
        tokenRoute("41"),
        participantsRoute("41"),
      ]).flat();
      for (let tries = 0; tries < 500 && asked.length === 0; tries++)
        await pause(2);
      // While the sale's first request in the line is with the node,
      // something else is asked of the server's line.
      const another = createChainHistory(SECRET_RPC_URL).signatures(
        addressOf(4, 43),
        null,
        5
      );
      await pause(50);
      // Nothing else has left: the line sends one request at a time.
      expect(asked).toHaveLength(1);
      answerFirst();
      firstAnswered = null;
      const answers = await Promise.all(
        (await Promise.all(flood)).map(async (answer) => ({
          status: answer.status,
          text: await answer.text(),
        }))
      );
      await another;

      // The other reading went out second: the sale's remaining requests
      // entered the line one at a time, each once the one before it had
      // been answered, though all of them were asked for before it.
      expect(asked[1]).toBe("another reading");
      // Beside the line, one read of every sale's token state. In it, one
      // read of Bench's DLMM Pro settings, which hold the template, one
      // search for the sale's tickets and one read of what it found, and the
      // owner's token state once: for a hundred requests.
      expect(figuresReads).toBe(1);
      expect(count("getAccountInfo")).toBe(1);
      expect(count("getProgramAccounts")).toBe(1);
      expect(count("getMultipleAccounts")).toBe(2);
      expect(asked).toHaveLength(5);
      // Asked of the server's RPC, and of nothing else.
      expect(new Set(node.calls.map((call) => call.url))).toEqual(
        new Set([SECRET_RPC_URL])
      );

      // Every one of the hundred was answered, each route the same to all.
      for (const answer of answers) expect(answer.status).toBe(200);
      const [saleText, participantsText] = [answers[0].text, answers[1].text];
      for (let at = 0; at < answers.length; at += 2) {
        expect(answers[at].text).toBe(saleText);
        expect(answers[at + 1].text).toBe(participantsText);
      }
      const read = Math.floor((START + LATER) / 1000);
      expect(JSON.parse(saleText)).toEqual({
        readAt: read,
        stale: false,
        solUsd: null,
        chart: "none",
        token: null,
        sale: {
          number: 41,
          mint: sale.mint,
          phase: "open",
          launched: false,
          committed: { usd: null, sol: "8.001000000", lamports: "8001000000" },
          depositors: 3,
          closedAt: null,
          ownerConfirmed: false,
          // The settings' template as they are now, read for this answer:
          // the floor DLMM Pro's grid puts nearest 1,000 SOL.
          startingMarketCap: {
            usd: null,
            sol: "1001.475675319",
            lamports: "1001475675319",
          },
          // DLMM Pro's curve from that floor for the 8.001 SOL after the
          // pool's 1.5% fee: the price the buy would leave, and what it
          // would buy.
          projected: {
            marketCap: {
              usd: null,
              sol: "1017.299663723",
              lamports: "1017299663723",
            },
            tokens: "163966506098",
          },
        },
        holders: null,
        pullHistory: null,
      });
      // The largest deposit first. The database nobody answers at: no
      // depositor's token number is confirmed, so each is a wallet.
      expect(JSON.parse(participantsText)).toEqual({
        readAt: read,
        stale: false,
        total: 3,
        participants: [
          {
            party: { wallet: addressOf(7, 2) },
            amount: { usd: null, sol: "5.000000000", lamports: "5000000000" },
          },
          {
            party: { wallet: addressOf(7, 3) },
            amount: { usd: null, sol: "3.000000000", lamports: "3000000000" },
          },
          {
            party: { wallet: addressOf(7, 1) },
            amount: { usd: null, sol: "0.001000000", lamports: "1000000" },
          },
        ],
      });
      for (const text of [saleText, participantsText]) {
        expect(text).not.toContain(sale.owner);
        expect(text).not.toContain("api-key");
        expect(text).not.toContain("rpc.example.com");
      }
      for (const route of [tokenRoute, participantsRoute])
        expect((await route("41")).headers.get("cache-control")).toBe(
          "public, max-age=5, s-maxage=5"
        );
      // Whose wallet the owner's is couldn't be asked of the database.
      expect(errors).toEqual(["[market] traders: unreadable"]);
      errors.length = 0;

      // Asked again at once, by however many: nothing is read.
      await Promise.all(
        Array.from({ length: 50 }, () => [
          tokenRoute("41"),
          participantsRoute("41"),
        ]).flat()
      );
      expect(asked).toHaveLength(5);
      expect(figuresReads).toBe(1);
      // A live token's participants, and a number without a token, are the
      // list's to refuse: nothing is read for them either.
      response = await participantsRoute("43");
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: {
          code: "not_found",
          message: "No token with this number has a Trusted Sale that runs",
        },
      });
      expect((await participantsRoute("abc")).status).toBe(400);
      expect(asked).toHaveLength(5);
      expect(figuresReads).toBe(1);

      // Five seconds on a deposit has landed: the sales' figures are read
      // again, the participants not yet: their last read began five seconds
      // ago. The list read then is served, marked stale.
      await writeSale(chain, {
        number: 41,
        presaleTotal: 10n * SOL + 1_000_000n,
        depositors: 4,
      });
      await writeTicket(chain, {
        mint: sale.mint,
        depositor: addressOf(7, 4),
        amount: 2n * SOL,
      });
      at(LATER + 5_000);
      const deposited = (await (
        await tokenRoute("41")
      ).json()) as MarketSaleTokenPayload;
      expect(deposited.readAt).toBe(read + 5);
      expect(deposited.stale).toBe(false);
      expect(deposited.sale.committed.lamports).toBe("10001000000");
      expect(deposited.sale.depositors).toBe(4);
      expect(
        (await (
          await participantsRoute("41")
        ).json()) as MarketParticipantsPayload
      ).toMatchObject({ readAt: read, stale: true, total: 3 });
      // The sales' token states, and the owner's once more.
      expect(figuresReads).toBe(2);
      expect(asked.slice(5)).toEqual(["getMultipleAccounts"]);
      // Ten seconds after their last read, the participants too.
      at(LATER + 10_000);
      const joined = (await (
        await participantsRoute("41")
      ).json()) as MarketParticipantsPayload;
      expect(joined.readAt).toBe(read + 10);
      expect(joined.stale).toBe(false);
      expect(joined.total).toBe(4);
      expect(joined.participants.map((one) => one.party)).toEqual([
        { wallet: addressOf(7, 2) },
        { wallet: addressOf(7, 3) },
        { wallet: addressOf(7, 4) },
        { wallet: addressOf(7, 1) },
      ]);
      // The sales' token states, the search for the tickets and the read of
      // what it found, and the four depositors' token states in one
      // request, for whoever tells which Bench token each of their wallets
      // owns: none.
      expect(figuresReads).toBe(3);
      expect(asked.slice(6).sort()).toEqual([
        "getMultipleAccounts",
        "getMultipleAccounts",
        "getProgramAccounts",
      ]);
      expect(count("getProgramAccounts")).toBe(2);
      // Asked again, at the figures it was read at: not read again.
      at(LATER + 25_000);
      expect(
        (await (
          await participantsRoute("41")
        ).json()) as MarketParticipantsPayload
      ).toMatchObject({ readAt: read + 10, stale: false, total: 4 });
      expect(count("getProgramAccounts")).toBe(2);

      // The node goes down. Every sale's figures were read together, so a
      // sale nobody asked for before is served as it was last read, like
      // the one that was, for a minute; a sale whose participants were
      // never read has none to serve.
      node.state.down = true;
      errors.length = 0;
      at(LATER + 30_000);
      response = await tokenRoute("42");
      expect(response.status).toBe(200);
      expect((await response.json()) as MarketSaleTokenPayload).toMatchObject({
        readAt: read + 25,
        stale: true,
        sale: { number: 42, committed: { lamports: "1000000000" } },
      });
      response = await participantsRoute("42");
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const unavailable = await response.text();
      expect(
        (JSON.parse(unavailable) as { error: { code: string } }).error.code
      ).toBe("unavailable");
      expect(unavailable).not.toContain("api-key");
      response = await tokenRoute("41");
      expect(response.status).toBe(200);
      expect((await response.json()) as MarketSaleTokenPayload).toMatchObject({
        readAt: read + 25,
        stale: true,
      });
      // Its participants stand for the figures last read: not stale.
      response = await participantsRoute("41");
      expect(response.status).toBe(200);
      expect(
        (await response.json()) as MarketParticipantsPayload
      ).toMatchObject({ readAt: read + 10, stale: false, total: 4 });
      at(LATER + 84_999);
      expect((await tokenRoute("41")).status).toBe(200);
      at(LATER + 85_000);
      expect((await tokenRoute("41")).status).toBe(503);
      expect((await participantsRoute("41")).status).toBe(503);
      // What failed is logged as a code, once per read, never per visitor.
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join("\n")).not.toContain("api-key");
      const logged = errors.length;
      for (let i = 0; i < 20; i++) {
        await tokenRoute("41");
        await participantsRoute("41");
      }
      expect(errors).toHaveLength(logged);
    } finally {
      fetchSpy.mockRestore();
    }
    // A dozen requests through the server's line, an eighth of a second apart.
  }, 30_000);

  test("this server's dependencies: no CoinGecko key in the tests, so no rate and nobody asked", async () => {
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
    const token = await writeToken(chain, { number: 4 });
    const state = { time: 1_762_810_830_000, hangs: true };
    const { snapshot } = createMarketSnapshots({
      reader: {
        getAccounts: (addresses) =>
          state.hangs
            ? new Promise(() => {})
            : chain.reader.getAccounts(addresses),
      },
      listSales: async () => [sale(token)],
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
      listSales: () => new Promise(() => {}),
      now: () => state.time,
      readTimeoutMs: 20,
    });
    expect(await snapshot()).toBeNull();
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
  });

  test("a read of the sales' figures that doesn't come back in time is a failed read too: nobody waits past it, and five seconds on they are read again", async () => {
    const chain = createFakeChain();
    await writeSale(chain, { number: 31, presaleTotal: SOL });
    const state = { time: 1_762_810_830_000, hangs: true };
    const { saleFigures } = createMarketSnapshots({
      reader: {
        getAccounts: (addresses) =>
          state.hangs
            ? new Promise(() => {})
            : chain.reader.getAccounts(addresses),
      },
      listSales: async () => [selling(31)],
      now: () => state.time,
      readTimeoutMs: 20,
    });
    const started = Date.now();
    expect(await saleFigures("31")).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(errors).toEqual(["[market] sales: unreadable"]);
    state.hangs = false;
    state.time += SALE_FIGURES_REFRESH_MS;
    expect((await saleFigures("31"))?.presaleTotal).toBe(SOL);
  });

  test("the figures' read gets the ten seconds the snapshot gets", () => {
    expect(MARKET_READ_TIMEOUT_MS).toBe(10_000);
    expect(SALE_STALE_MS).toBe(MARKET_STALE_MS);
    expect(SALE_FIGURES_REFRESH_MS).toBe(MARKET_REFRESH_MS);
  });
});

describe("a snapshot says when it was read", () => {
  test("the time its read began, in unix seconds; a stale one keeps its own", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeToken(w.chain, { number: 4 })];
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
    /** An entry of the list: its slot, and what ran in it as Bench's instructions' calls. */
    type Landed = { slot: bigint; ran?: Call[] };
    /** Bench's accounts and the recorded pool's, for DLMM Pro's pull as it ran (test-dlmm-actions.ts). */
    let names: DlmmNames;
    beforeAll(async () => {
      names = await dlmmNames();
    });
    /** The owner's pull, `dlmm_withdraw_all`, with its event in its call to itself. */
    const pullOf = () => ranDlmmPull(names, { mint: MINT_A, pulls: 1 }).call;

    /** A launch record's list, oldest first, behind the reader's RPC; an entry is named by its place. */
    function chain(history: Landed[]) {
      const calls = { signatures: 0, transaction: 0, blocks: 0 };
      const served = (at: number): WatchTransaction => {
        const whole = landedCalls(history[at].ran ?? []);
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
          ran: [pullOf()],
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
        ran: [pullOf()],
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
      const token = await writeToken(accounts, {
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
      await writeToken(w.chain, { number: 7, state: AFTER_100_SOL }),
      await writeToken(w.chain, { number: 12, state: ON_THE_FLOOR }),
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
    w.state.live.push(await writeToken(w.chain, { number: 31 }));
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
    w.state.live = [await writeToken(w.chain, { number: 7 })];
    w.state.time += MARKET_REFRESH_MS;
    expect(await w.liveTokens()).toHaveLength(1);
    w.state.listFails = true;
    w.state.time += 10 * LIVE_TOKENS_REFRESH_MS;
    expect(await w.liveTokens()).toHaveLength(1);
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
  });
});

/** A token whose sale isn't over, as the listing names it. */
const selling = (
  number: number,
  phase: SalePhase = SalePhase.Open
): SaleSummary => ({
  owner: saleOwner(number),
  mint: saleMint(number),
  number,
  phase,
  closedAt: phase === SalePhase.Open ? 0n : 1_800_000_500n,
  presaleTotal: 2n * SOL,
  depositors: 1,
});

describe("every token's owner with its number, for the leaderboard", () => {
  test("from the same list the snapshot reads: the live tokens and those whose sale isn't over", async () => {
    const w = world();
    w.state.live = [await writeToken(w.chain, { number: 7 })];
    w.state.selling = [selling(31), selling(32, SalePhase.Closed)];
    expect(await w.owners()).toEqual(
      new Map([
        [addressOf(5, 7), 7],
        [saleOwner(31), 31],
        [saleOwner(32), 32],
      ])
    );
    await w.snapshot();
    expect(w.state.lists).toBe(1);
  });

  test("without any list: null", async () => {
    const w = world();
    w.state.listFails = true;
    expect(await w.owners()).toBeNull();
    errors.length = 0;
  });

  test("a wallet named as the owner of two tokens, or a number listed twice, gets no number: none that could be another's", () => {
    const [a, b, c, d] = [1, 2, 3, 4].map((seed) => addressOf(9, seed));
    expect(
      ownersOf([
        { owner: a, number: 1 },
        { owner: b, number: 2 },
        { owner: a, number: 3 },
        { owner: c, number: 4 },
        { owner: d, number: 4 },
      ])
    ).toEqual(new Map([[b, 2]]));
    expect(ownersOf([])).toEqual(new Map());
  });
});

describe("every listed token, for the map's read", () => {
  test("from the same list the snapshot reads: each token's number, mint, owner's wallet and whether it is live, nothing else", async () => {
    const w = world();
    const live = await writeToken(w.chain, { number: 7 });
    w.state.live = [live];
    w.state.selling = [selling(31), selling(32, SalePhase.Closed)];
    expect(await w.listedTokens()).toEqual([
      { number: 7, mint: live.mint, owner: addressOf(5, 7), live: true },
      { number: 31, mint: saleMint(31), owner: saleOwner(31), live: false },
      { number: 32, mint: saleMint(32), owner: saleOwner(32), live: false },
    ]);
    await w.snapshot();
    await w.owners();
    expect(w.state.lists).toBe(1);
  });

  test("as the chain lists them: a number listed twice is there twice, for the map's read to refuse", async () => {
    const w = world();
    w.state.selling = [selling(31), { ...selling(31), mint: saleMint(131) }];
    expect((await w.listedTokens())?.map(({ number }) => number)).toEqual([
      31, 31,
    ]);
    // The sale's page names no token for a number listed twice.
    expect(await w.sale("31")).toBeNull();
  });

  test("without any list: null", async () => {
    const w = world();
    w.state.listFails = true;
    expect(await w.listedTokens()).toBeNull();
    errors.length = 0;
  });
});

describe("the tokens whose sale isn't over, for the server alone", () => {
  test("by its number: the token's number, its mint and its owner's wallet, from the same read the snapshot uses", async () => {
    const w = world();
    w.state.live = [await writeToken(w.chain, { number: 7 })];
    w.state.selling = [selling(31), selling(32, SalePhase.Closed)];
    for (const number of [31, 32]) {
      const listed = await w.sale(String(number));
      expect(listed).toEqual({
        number,
        mint: saleMint(number),
        owner: saleOwner(number),
      });
      // Nothing that changes: no phase, no amount, no count. What the
      // sale holds is asked of the token's own state.
      expect(Object.keys(listed!).sort()).toEqual(["mint", "number", "owner"]);
    }
    // A live token's sale is over, and a number without a token has none.
    expect(await w.sale("7")).toBeNull();
    expect(await w.sale("8")).toBeNull();
    // One listing for all of it, with the snapshot and the live tokens.
    await w.snapshot();
    for (let i = 0; i < 100; i++) await w.sale("31");
    expect(w.state.lists).toBe(1);
    // The live tokens are the ones the list has as live, and no other.
    expect((await w.liveTokens())?.map(({ number }) => number)).toEqual([7]);
    expect(await w.numbers()).toEqual([7]);
    // The launch record, the DLMM Pro record and the pool's accounts.
    expect(w.chain.requests).toHaveLength(3);
    expect(errors).toEqual([]);
  });

  test("only a number's own spelling names its token", async () => {
    const w = world();
    w.state.selling = [selling(31), selling(0)];
    expect((await w.sale("31"))?.number).toBe(31);
    expect((await w.sale("0"))?.number).toBe(0);
    for (const not of [
      "031",
      "0031",
      "00",
      " 31",
      "31 ",
      "31\n",
      "+31",
      "31.0",
      "3e1",
      "0x1f",
      "３１",
      "",
      "4294967327",
      "31".repeat(200),
      "number",
      "__proto__",
      "constructor",
    ])
      expect([not, await w.sale(not)]).toEqual([not, null]);
    // What isn't even text.
    for (const not of [31, null, undefined, ["31"]])
      expect(await w.sale(not as unknown as string)).toBeNull();
  });

  test("the list is read again after a minute: a token that was opened shows, one that launched is live", async () => {
    const w = world();
    const start = w.state.time;
    w.state.selling = [selling(31)];
    expect((await w.sale("31"))?.mint).toBe(saleMint(31));
    // TT 32 is opened and TT 31 launches, a few seconds later.
    w.state.selling = [selling(32)];
    w.state.live = [await writeToken(w.chain, { number: 31 })];
    w.state.time = start + LIVE_TOKENS_REFRESH_MS - 1;
    expect(await w.sale("32")).toBeNull();
    expect((await w.sale("31"))?.mint).toBe(saleMint(31));
    expect(await w.liveTokens()).toEqual([]);
    expect(w.state.lists).toBe(1);
    w.state.time = start + LIVE_TOKENS_REFRESH_MS;
    expect((await w.sale("32"))?.owner).toBe(saleOwner(32));
    expect(await w.sale("31")).toBeNull();
    expect((await w.liveTokens())?.map(({ number }) => number)).toEqual([31]);
    expect(await w.numbers()).toEqual([31]);
    expect(w.state.lists).toBe(2);
  });

  test("without any list: none; a list that can't be read again answers on, however old", async () => {
    const w = world();
    w.state.listFails = true;
    expect(await w.sale("31")).toBeNull();
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
    errors.length = 0;

    w.state.listFails = false;
    w.state.selling = [selling(31)];
    w.state.time += MARKET_REFRESH_MS;
    expect((await w.sale("31"))?.number).toBe(31);
    w.state.listFails = true;
    w.state.time += 10 * LIVE_TOKENS_REFRESH_MS;
    // A token's number, mint and owner never change: what is asked of the
    // token's own state says where its sale stands by now.
    expect(await w.sale("31")).toEqual({
      number: 31,
      mint: saleMint(31),
      owner: saleOwner(31),
    });
    expect(errors).toEqual(["[market] live-tokens: unreadable"]);
  });

  test("a number that two token states of the list claim is nobody's", async () => {
    const w = world();
    // The program gives each number one token: a list that says otherwise
    // is no ground to show a sale on.
    w.state.selling = [
      selling(31),
      { ...selling(31), mint: saleMint(77), owner: saleOwner(77) },
      selling(32),
    ];
    expect(await w.sale("31")).toBeNull();
    expect((await w.sale("32"))?.number).toBe(32);
    // A live token's number, claimed by a token whose sale isn't over.
    const both = world();
    both.state.live = [await writeToken(both.chain, { number: 7 })];
    both.state.selling = [
      { ...selling(7), mint: saleMint(78), owner: saleOwner(78) },
    ];
    expect(await both.sale("7")).toBeNull();
    expect(await both.numbers()).toEqual([7]);
  });
});

describe("the sales' figures, for the server alone", () => {
  test("every listed sale's in one read, with the snapshot's reader, at most every 5 seconds, however many ask for however many sales", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeToken(w.chain, { number: 7 })];
    w.state.selling = [selling(31), selling(32, SalePhase.Closed)];
    const open = await writeSale(w.chain, {
      number: 31,
      presaleTotal: 2n * SOL,
      depositors: 1,
    });
    const closed = await writeSale(w.chain, {
      number: 32,
      phase: SalePhase.Closed,
      presaleTotal: 5n * SOL,
      depositors: 2,
      closedAt: 1_762_800_000n,
    });
    // The snapshot reads the live tokens; nothing of a sale until a page
    // asks for one.
    await w.snapshot();
    const before = w.chain.requests.length;
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, (_, at) =>
        w.saleFigures(at % 2 === 0 ? "31" : "32")
      )
    );
    for (const answer of answers) expect(answer?.stale).toBe(false);
    // One request, for both states, in the list's order.
    expect(w.chain.requests.slice(before)).toEqual([
      [open.state, closed.state],
    ]);
    expect(await w.saleFigures("31")).toEqual({
      phase: SalePhase.Open,
      closedAt: 0n,
      presaleTotal: 2n * SOL,
      depositors: 1,
      readAt: start / 1000,
      stale: false,
    });
    expect(await w.saleFigures("32")).toEqual({
      phase: SalePhase.Closed,
      closedAt: 1_762_800_000n,
      presaleTotal: 5n * SOL,
      depositors: 2,
      readAt: start / 1000,
      stale: false,
    });

    // A deposit lands: it shows with the next read, five seconds after the
    // last one began, not before.
    await writeSale(w.chain, {
      number: 31,
      presaleTotal: 3n * SOL,
      depositors: 2,
    });
    w.state.time = start + SALE_FIGURES_REFRESH_MS - 1;
    for (let i = 0; i < 100; i++)
      expect((await w.saleFigures("31"))?.presaleTotal).toBe(2n * SOL);
    expect(w.chain.requests).toHaveLength(before + 1);
    w.state.time = start + SALE_FIGURES_REFRESH_MS;
    expect(await w.saleFigures("31")).toMatchObject({
      presaleTotal: 3n * SOL,
      depositors: 2,
      readAt: (start + SALE_FIGURES_REFRESH_MS) / 1000,
      stale: false,
    });
    expect(w.chain.requests).toHaveLength(before + 2);
    // One list for all of it, the snapshot's.
    expect(w.state.lists).toBe(1);
    expect(errors).toEqual([]);
  });

  test("a number the list has no sale for sets off nothing: no token, a live token, another spelling", async () => {
    const w = world();
    w.state.live = [await writeToken(w.chain, { number: 7 })];
    w.state.selling = [selling(31)];
    await writeSale(w.chain, { number: 31 });
    for (const number of ["99", "7", "031", "", "4294967327", "__proto__"])
      expect(await w.saleFigures(number)).toBeNull();
    expect(w.chain.requests).toEqual([]);
    expect(w.state.lists).toBe(1);
    expect(errors).toEqual([]);
  });

  test("a read that fails: the last figures, marked stale, for a minute from when their read began, then none; one line per failed read, never its text", async () => {
    const w = world();
    const start = w.state.time;
    w.state.selling = [selling(31)];
    await writeSale(w.chain, { number: 31, presaleTotal: SOL, depositors: 1 });
    const good = await w.saleFigures("31");
    expect(good?.stale).toBe(false);

    w.chain.failReads = true;
    w.state.time = start + SALE_FIGURES_REFRESH_MS;
    expect(await w.saleFigures("31")).toEqual({ ...good!, stale: true });
    expect(errors).toEqual(["[market] sales: unreadable"]);
    // A node that is down isn't asked again by every visitor.
    const requests = w.chain.requests.length;
    for (let i = 0; i < 100; i++) await w.saleFigures("31");
    expect(w.chain.requests).toHaveLength(requests);
    expect(errors).toHaveLength(1);

    w.state.time = start + SALE_STALE_MS - 1;
    expect(await w.saleFigures("31")).toEqual({ ...good!, stale: true });
    w.state.time = start + SALE_STALE_MS;
    expect(await w.saleFigures("31")).toBeNull();
    w.state.time = start + 10 * SALE_STALE_MS;
    expect(await w.saleFigures("31")).toBeNull();
    for (const line of errors) expect(line).toBe("[market] sales: unreadable");

    // The chain is back.
    w.chain.failReads = false;
    w.state.time += SALE_FIGURES_REFRESH_MS;
    expect(await w.saleFigures("31")).toMatchObject({
      presaleTotal: SOL,
      stale: false,
    });
  });

  test("figures that could never be read: none, and the read is tried again five seconds later", async () => {
    const w = world();
    const start = w.state.time;
    w.state.selling = [selling(31)];
    await writeSale(w.chain, { number: 31 });
    w.chain.failReads = true;
    expect(await w.saleFigures("31")).toBeNull();
    w.chain.failReads = false;
    w.state.time = start + SALE_FIGURES_REFRESH_MS - 1;
    expect(await w.saleFigures("31")).toBeNull();
    expect(w.chain.requests).toHaveLength(1);
    w.state.time = start + SALE_FIGURES_REFRESH_MS;
    expect((await w.saleFigures("31"))?.depositors).toBe(0);
    expect(errors).toEqual(["[market] sales: unreadable"]);
  });

  test("only the token's own state counts: a sale whose state isn't its token's has no figures, the others are read all the same, and sales left out are noted when their count changes", async () => {
    const w = world();
    const start = w.state.time;
    w.state.selling = [selling(31), selling(32), selling(33)];
    await writeSale(w.chain, { number: 31, presaleTotal: SOL });
    // TT 32's owner holds TT 99's state; TT 33 has none.
    await writeSale(w.chain, { number: 99, owner: saleOwner(32) });
    expect((await w.saleFigures("31"))?.presaleTotal).toBe(SOL);
    expect(await w.saleFigures("32")).toBeNull();
    expect(await w.saleFigures("33")).toBeNull();
    expect(w.chain.requests).toHaveLength(1);
    expect(errors).toEqual(["[market] sales: tokens_left_out"]);
    // The same two again: nothing new to note.
    w.state.time = start + SALE_FIGURES_REFRESH_MS;
    await w.saleFigures("31");
    expect(errors).toHaveLength(1);
    // TT 32's own state: one is left out, which is noted.
    await writeSale(w.chain, { number: 32 });
    w.state.time = start + 2 * SALE_FIGURES_REFRESH_MS;
    expect((await w.saleFigures("32"))?.presaleTotal).toBe(0n);
    expect(errors).toEqual([
      "[market] sales: tokens_left_out",
      "[market] sales: tokens_left_out",
    ]);
    // None left out: nothing to note.
    await writeSale(w.chain, { number: 33 });
    w.state.time = start + 3 * SALE_FIGURES_REFRESH_MS;
    expect(await w.saleFigures("33")).not.toBeNull();
    expect(errors).toHaveLength(2);
  });

  test("a launch: the first read of the figures that shows it has the list and the numbers read again with the next snapshot, not a minute later", async () => {
    const w = world();
    const start = w.state.time;
    w.state.live = [await writeToken(w.chain, { number: 7 })];
    w.state.selling = [selling(31), selling(32)];
    await writeSale(w.chain, { number: 31, presaleTotal: 2n * SOL });
    await writeSale(w.chain, { number: 32 });
    expect(await w.numbers()).toEqual([7]);
    expect((await w.saleFigures("31"))?.phase).toBe(SalePhase.Open);

    // TT 31 launches a second later: its state says so, and its pool is there.
    await writeSale(w.chain, {
      number: 31,
      phase: SalePhase.Live,
      presaleTotal: 2n * SOL,
    });
    w.state.live.push(await writeToken(w.chain, { number: 31 }));
    w.state.selling = [selling(32)];
    w.state.time = start + SALE_FIGURES_REFRESH_MS;
    expect(await w.numbers()).toEqual([7]);
    expect((await w.saleFigures("31"))?.phase).toBe(SalePhase.Live);
    expect(w.state.lists).toBe(1);

    // The very next snapshot has it, though neither the list nor the
    // numbers were due.
    expect(await w.numbers()).toEqual([7, 31]);
    expect(w.state.lists).toBe(2);
    expect(await w.sale("31")).toBeNull();

    // Once: from then on the list is read every minute again.
    for (let at = 2; at <= 12; at++) {
      w.state.time = start + at * SALE_FIGURES_REFRESH_MS;
      await w.numbers();
      await w.saleFigures("32");
    }
    expect(w.state.lists).toBe(2);
    w.state.time = start + SALE_FIGURES_REFRESH_MS + LIVE_TOKENS_REFRESH_MS;
    await w.numbers();
    expect(w.state.lists).toBe(3);
    expect(errors).toEqual([]);
  });

  test("a node whose list still has the launched token as not live: read again with every new read of the figures, every five seconds at the most, until it is live", async () => {
    const w = world();
    const start = w.state.time;
    w.state.selling = [selling(31)];
    await writeSale(w.chain, { number: 31, phase: SalePhase.Live });
    const token = await writeToken(w.chain, { number: 31 });
    await w.saleFigures("31");
    expect(w.state.lists).toBe(1);
    for (let at = 1; at <= 3; at++) {
      // However many ask within the five seconds.
      for (let i = 0; i < 20; i++) {
        expect(await w.numbers()).toEqual([]);
        expect((await w.saleFigures("31"))?.phase).toBe(SalePhase.Live);
      }
      expect(w.state.lists).toBe(1 + at);
      w.state.time = start + at * SALE_FIGURES_REFRESH_MS;
      await w.saleFigures("31");
    }
    w.state.live = [token];
    w.state.selling = [];
    expect(await w.numbers()).toEqual([31]);
    expect(w.state.lists).toBe(5);
    expect(errors).toEqual([]);
  });

  test("a token the list finds between two reads of the figures has none until the next read, five seconds at the most", async () => {
    const w = world();
    const start = w.state.time;
    w.state.selling = [selling(31)];
    await writeSale(w.chain, { number: 31 });
    await w.saleFigures("31");
    // TT 32 is opened. The figures are read once more from the list as it
    // was, a second before the list is a minute old.
    w.state.selling = [selling(31), selling(32)];
    await writeSale(w.chain, { number: 32, presaleTotal: SOL });
    w.state.time = start + LIVE_TOKENS_REFRESH_MS - 1_000;
    await w.saleFigures("31");
    // The list is read again, and finds TT 32; its figures come with the
    // next read.
    w.state.time = start + LIVE_TOKENS_REFRESH_MS;
    expect(await w.sale("32")).not.toBeNull();
    expect(await w.saleFigures("32")).toBeNull();
    w.state.time =
      start + LIVE_TOKENS_REFRESH_MS + SALE_FIGURES_REFRESH_MS - 1_001;
    expect(await w.saleFigures("32")).toBeNull();
    w.state.time =
      start + LIVE_TOKENS_REFRESH_MS + SALE_FIGURES_REFRESH_MS - 1_000;
    expect((await w.saleFigures("32"))?.presaleTotal).toBe(SOL);
    expect(w.state.lists).toBe(2);
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------- what one visitor can set off

describe("what one visitor can set off, asking for every sale in turn", () => {
  /**
   * 201 sales on a fake chain, more than the book keeps, with the server's
   * list of them, its figures and its book put together as on the server;
   * what the chain was asked is counted.
   */
  async function many() {
    const chain = createFakeChain();
    const listed: SaleSummary[] = [];
    for (let number = 1; number <= SALE_TOKENS_KEPT + 1; number++) {
      await writeSale(chain, { number, presaleTotal: SOL, depositors: 1 });
      listed.push(selling(number));
    }
    const state = { time: 1_762_810_830_000 };
    const asked = {
      /** Requests for token states, and how many each named. */
      states: [] as number[],
      /** Participants reads, by mint, and when each began. */
      searches: [] as { mint: Address; at: number }[],
    };
    const now = () => state.time;
    const snapshots = createMarketSnapshots({
      reader: {
        getAccounts: (addresses) => {
          asked.states.push(addresses.length);
          return chain.reader.getAccounts(addresses);
        },
      },
      listSales: async () => listed,
      now,
    });
    const rpc: SaleRpc = {
      async tickets(mint) {
        asked.searches.push({ mint, at: state.time });
        return [];
      },
      launchTemplate: async () => ({
        startingMarketCap: RECORDED_M0,
        dlmmTickSpacing: 32,
      }),
    };
    const sale = createSaleDependencies({
      sale: snapshots.sale,
      saleFigures: snapshots.saleFigures,
      book: createSaleBook({ rpc, now }),
      parties: { numbers: async () => new Map() },
    });
    /** What a sale's page asks for: its figures, and who is in it. */
    const look = async (number: number) => {
      const figures = await sale.saleFigures(String(number));
      if (figures) await sale.saleParticipants(String(number), figures);
      return figures;
    };
    return { state, asked, look };
  }

  test("201 sales asked for in turn, ten rounds, the clock standing still: three requests for every sale's figures, and one participants read", async () => {
    const m = await many();
    for (let round = 0; round < 10; round++)
      for (let number = 1; number <= SALE_TOKENS_KEPT + 1; number++)
        expect((await m.look(number))?.presaleTotal).toBe(SOL);
    // One read of the figures: 100 token states, 100 and 1.
    expect(m.asked.states).toEqual([100, 100, 1]);
    // Within that one second, one participants read began in all.
    expect(m.asked.searches).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  test("the same over a minute and a half: three requests per five seconds for the figures, one participants read a second at the most, and none twice for a sale whose figures stay as they are", async () => {
    const m = await many();
    const start = m.state.time;
    // An ask every 50 milliseconds: 2,010 of them.
    for (let round = 0; round < 10; round++)
      for (let number = 1; number <= SALE_TOKENS_KEPT + 1; number++) {
        m.state.time += 50;
        await m.look(number);
      }
    const elapsed = m.state.time - start;
    expect(elapsed).toBe(100_500);
    // A read of the figures every five seconds at the most, three requests each.
    const reads = Math.floor(elapsed / SALE_FIGURES_REFRESH_MS) + 1;
    expect(m.asked.states.length).toBeLessThanOrEqual(3 * reads);
    expect(m.asked.states.length % 3).toBe(0);
    // At most one participants read began in any second.
    for (let i = 1; i < m.asked.searches.length; i++)
      expect(
        m.asked.searches[i].at - m.asked.searches[i - 1].at
      ).toBeGreaterThanOrEqual(1_000);
    expect(m.asked.searches.length).toBeLessThanOrEqual(elapsed / 1_000 + 1);
    // Nobody deposited: no sale's list was read twice.
    const mints = m.asked.searches.map((one) => one.mint);
    expect(new Set(mints).size).toBe(mints.length);
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------- a token's trusted sale, for its routes

describe("a token's trusted sale, for its routes", () => {
  const START = 1_762_810_830_000;
  /** The nth depositor's wallet. */
  const depositor = (n: number) => addressOf(7, n);

  /**
   * A server's sales over a node behind `fetch` and a database a test
   * fills: its list and the sales' figures, read with the snapshot's
   * reader (the fake chain's own, as on the server it isn't the line), its
   * sale book and the wallets' token numbers on the node, put together as
   * on the server, and the two routes' handlers on top.
   */
  function sales() {
    const chain = createFakeChain();
    const node = fakeNode(chain);
    spies.push(spyOn(globalThis, "fetch").mockImplementation(node.impl));
    const state = {
      time: START,
      /** The tokens as the server's list names them. */
      listed: [] as SaleSummary[],
      /** Bench's members, by wallet: the token number in their own row. */
      members: new Map<string, { tokenNumber: number }>(),
      membersFail: false,
      /** The wallets the database was asked about, one entry per read. */
      memberReads: [] as string[][],
    };
    const now = () => state.time;
    const snapshots = createMarketSnapshots({
      reader: chain.reader,
      listSales: async () => state.listed,
      now,
    });
    // Sent at once: what waits where is the server's wiring to say.
    const rpc = createSaleRpc(SECRET_RPC_URL, (request) =>
      request(new AbortController().signal)
    );
    const sale = createSaleDependencies({
      sale: snapshots.sale,
      saleFigures: snapshots.saleFigures,
      book: createSaleBook({ rpc, now }),
      parties: createTraderNumbers({
        accounts: (addresses) => rpc.accounts(addresses),
        async membersForWallets(wallets) {
          state.memberReads.push([...wallets]);
          if (state.membersFail)
            throw new Error("connect ECONNREFUSED database-secret");
          return new Map(
            wallets.flatMap((wallet) =>
              state.members.has(wallet)
                ? [[wallet, state.members.get(wallet)!] as const]
                : []
            )
          );
        },
        now,
      }),
    });
    const tokenDeps: MarketTokenDependencies = {
      snapshot: snapshots.snapshot,
      solUsd: async () => null,
      chart: () => "none",
      connections: async () => null,
      confirmedOwners: async () => null,
      storedPulls: async () => ({ pulls: [], stored: 0 }),
      readBehind: () => {},
      holders: async () => null,
      chartReady: () => true,
      listedSale: sale.listedSale,
      saleFigures: sale.saleFigures,
      template: sale.template,
      saleOwnerConfirmed: sale.saleOwnerConfirmed,
      trends: async () => new Map(),
      now,
    };
    const participantsDeps: MarketParticipantsDependencies = {
      snapshot: snapshots.snapshot,
      solUsd: async () => null,
      listedSale: sale.listedSale,
      saleFigures: sale.saleFigures,
      saleParticipants: sale.saleParticipants,
      partyNumbers: sale.partyNumbers,
    };
    /**
     * Opens token `number`'s sale: its state on the chain, with 2 SOL in
     * it, and its entry in the list, which knows nothing of the 2 SOL.
     */
    const open = async (number: number) => {
      const written = await writeSale(chain, {
        number,
        presaleTotal: 2n * SOL,
        depositors: 1,
      });
      state.listed.push({
        ...selling(number),
        presaleTotal: 0n,
        depositors: 0,
      });
      return written;
    };
    const tokenOf = (number: number) =>
      handleMarketToken(String(number), tokenDeps);
    /** The token route's answer for `number`: the sale, or the status it refused with. */
    const saleOf = async (number: number) => {
      const response = await tokenOf(number);
      const text = await response.text();
      // Whatever it answers: nothing of the owner's wallet.
      expect(text).not.toContain(saleOwner(number));
      return response.status === 200
        ? (JSON.parse(text) as MarketSaleTokenPayload).sale
        : response.status;
    };
    const participantsOf = (number: number) =>
      handleMarketParticipants(String(number), participantsDeps);
    const methods = () => node.calls.map((call) => call.method);
    return {
      chain,
      node,
      state,
      sale,
      open,
      tokenOf,
      saleOf,
      participantsOf,
      methods,
    };
  }

  test("a sale is the token's own state's, found by the wallet the list names; a handler is given the number and the mint", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    const written = await s.open(31);
    expect(await s.sale.listedSale("31")).toEqual({
      number: 31,
      mint: written.mint,
    });
    // The list says so by itself: nothing was read.
    expect(s.node.calls).toEqual([]);
    expect(s.chain.requests).toEqual([]);
    expect(await s.saleOf(31)).toMatchObject({
      number: 31,
      mint: written.mint,
      phase: "open",
      launched: false,
      // The chain's 2 SOL, not what the list had when it was read.
      committed: { sol: "2.000000000" },
      depositors: 1,
      projected: { tokens: "405637990298" },
    });
    // The token's state, with every listed sale's in one request, beside
    // the line; in it, Bench's DLMM Pro settings, which hold the template,
    // and the owner's token state for whoever tells whose wallet that is.
    expect(s.chain.requests).toEqual([[written.state]]);
    expect(s.methods().sort()).toEqual([
      "getAccountInfo",
      "getMultipleAccounts",
    ]);
    expect(errors).toEqual([]);
  });

  test("the template is the settings' own: without one the sale is answered without a projection, and another one gives another projection", async () => {
    const s = sales();
    await s.open(31);
    // No settings on this chain at all, then settings without a template:
    // nothing can launch, and nothing is projected. The sale's own figures
    // are answered all the same.
    expect(await s.saleOf(31)).toMatchObject({
      committed: { sol: "2.000000000" },
      depositors: 1,
      startingMarketCap: null,
      projected: null,
    });
    await writeDlmmWorldSettings(s.chain, { startingMarketCap: 0n });
    s.state.time += 60_000;
    expect(await s.saleOf(31)).toMatchObject({
      committed: { sol: "2.000000000" },
      startingMarketCap: null,
      projected: null,
    });
    expect(await s.sale.template()).toEqual({ startingMarketCap: null });
    // The admin sets one: TT 15's on devnet, 0.5 SOL, in pools of tick
    // spacing 32.
    await writeDlmmWorldSettings(s.chain, { startingMarketCap: SOL / 2n });
    s.state.time += 60_000;
    expect(await s.sale.template()).toEqual({
      startingMarketCap: 500_000_000n,
      dlmmTickSpacing: 32,
    });
    expect(await s.saleOf(31)).toMatchObject({
      // The floor DLMM Pro's grid puts nearest 0.5 SOL.
      startingMarketCap: { sol: "0.499778639" },
      // DLMM Pro's curve from that floor for the 1.97 SOL that reach the
      // pool: the price the buy would leave, and what it would buy.
      projected: {
        marketCap: { lamports: "12205016467" },
        tokens: "16750489024155",
      },
    });
    // Settings that were never there aren't a failed read: nothing to log.
    expect(errors).toEqual([]);
  });

  test("the owner is confirmed where the wallet the chain names is the wallet of the member whose token number that is", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    await s.open(31);
    s.state.members.set(saleOwner(31), { tokenNumber: 31 });
    expect(await s.saleOf(31)).toMatchObject({ ownerConfirmed: true });
    // Asked of the database for the owner's wallet, and for nothing else.
    expect(s.state.memberReads).toEqual([[saleOwner(31)]]);
    // Confirmed for good: neither the node nor the database is asked for
    // it again, an hour and a hundred answers later.
    const asked = s
      .methods()
      .filter((method) => method === "getMultipleAccounts").length;
    for (let i = 0; i < 100; i++) {
      s.state.time += 36_000;
      expect(await s.saleOf(31)).toMatchObject({ ownerConfirmed: true });
    }
    expect(s.state.memberReads).toHaveLength(1);
    expect(
      s.methods().filter((method) => method === "getMultipleAccounts")
    ).toHaveLength(asked);
    expect(errors).toEqual([]);
  });

  test("a wallet that is no member's confirms nobody; it is looked up again a minute later", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    await s.open(31);
    expect(await s.saleOf(31)).toMatchObject({
      ownerConfirmed: false,
      committed: { sol: "2.000000000" },
    });
    expect(s.state.memberReads).toEqual([[saleOwner(31)]]);
    // Within the minute, however many ask: not again.
    s.state.time += 59_999;
    expect(await s.saleOf(31)).toMatchObject({ ownerConfirmed: false });
    expect(s.state.memberReads).toHaveLength(1);
    // The wallet turns out to be a member's, with this token's number.
    s.state.members.set(saleOwner(31), { tokenNumber: 31 });
    s.state.time += 1;
    expect(await s.saleOf(31)).toMatchObject({ ownerConfirmed: true });
    expect(s.state.memberReads).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  test("a member with another token number confirms nobody", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    await s.open(31);
    await s.open(32);
    // The wallet TT 31's state names belongs to the member whose number is 32.
    s.state.members.set(saleOwner(31), { tokenNumber: 32 });
    // And TT 32's wallet to a member whose number is 31.
    s.state.members.set(saleOwner(32), { tokenNumber: 31 });
    expect(await s.saleOf(31)).toMatchObject({
      ownerConfirmed: false,
      committed: { sol: "2.000000000" },
    });
    expect(await s.saleOf(32)).toMatchObject({ ownerConfirmed: false });
    expect(errors).toEqual([]);
  });

  test("a wallet confirmed to own another token than the list names confirms nobody", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    // The list names TT 31 as this wallet's. The chain has TT 99 at the
    // wallet's own address, and Bench's database agrees that it is theirs.
    await writeSale(s.chain, { number: 99, owner: saleOwner(31) });
    s.state.listed.push(selling(31));
    s.state.members.set(saleOwner(31), { tokenNumber: 99 });
    expect(await s.sale.saleOwnerConfirmed("31")).toBe(false);
    // The wallet's token was looked up, and found: it just isn't this one.
    expect(s.state.memberReads).toEqual([[saleOwner(31)]]);
    // Nor is such a state a reading of TT 31's sale.
    expect(await s.saleOf(31)).toBe(503);
    errors.length = 0;
  });

  test("a database that can't be read confirms nobody, and the chain's figures are answered all the same", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    await s.open(31);
    s.state.members.set(saleOwner(31), { tokenNumber: 31 });
    s.state.membersFail = true;
    const unconfirmed = await s.saleOf(31);
    expect(unconfirmed).toMatchObject({
      ownerConfirmed: false,
      phase: "open",
      committed: { sol: "2.000000000", lamports: "2000000000" },
      depositors: 1,
      startingMarketCap: { lamports: "100017488818" },
      projected: { tokens: "405637990298" },
    });
    // One line, a code: never the error's text.
    expect(errors).toEqual(["[market] traders: unreadable"]);
    // Not asked again for five seconds, whoever asks.
    for (let i = 0; i < 50; i++) await s.saleOf(31);
    expect(s.state.memberReads).toHaveLength(1);
    // The database is back: confirmed with the next read.
    s.state.membersFail = false;
    s.state.time += 5_000;
    // The same figures, read again; only the owner's flag has changed.
    expect(await s.saleOf(31)).toEqual({
      ...(unconfirmed as MarketSale),
      ownerConfirmed: true,
    });
    expect(errors).toHaveLength(1);
  });

  test("a node that can't be asked whose token the wallet owns confirms nobody either", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    await s.open(31);
    // The figures are read; the database fails, so nothing is kept of the owner.
    s.state.membersFail = true;
    expect(await s.saleOf(31)).toMatchObject({ ownerConfirmed: false });
    s.state.membersFail = false;
    s.state.members.set(saleOwner(31), { tokenNumber: 31 });
    // Then the node goes down: the figures in hand are served, and the
    // owner stays unconfirmed, though the database would agree.
    s.node.state.down = true;
    s.chain.failReads = true;
    s.state.time += 5_000;
    expect(await s.saleOf(31)).toMatchObject({
      ownerConfirmed: false,
      committed: { sol: "2.000000000" },
    });
    expect(s.state.memberReads).toHaveLength(1);
    expect(errors.join("\n")).not.toContain("api-key");
    errors.length = 0;
  });

  test("nothing is read, of the node or of the database, for a number the list has no sale for", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    const open = await s.open(31);
    // TT 7 is live: its sale is over.
    const live = await writeToken(s.chain, { number: 7 });
    s.state.listed.push({ ...selling(7, SalePhase.Live), mint: live.mint });
    for (const number of ["99", "031", "7", "", "4294967327"]) {
      expect(await s.sale.listedSale(number)).toBeNull();
      expect(await s.sale.saleFigures(number)).toBeNull();
      expect(
        await s.sale.saleParticipants(number, {
          phase: SalePhase.Open,
          closedAt: 0n,
          presaleTotal: 2n * SOL,
          depositors: 1,
        })
      ).toBeNull();
      expect(await s.sale.saleOwnerConfirmed(number)).toBe(false);
    }
    expect(await s.saleOf(99)).toBe(404);
    expect((await s.participantsOf(99)).status).toBe(404);
    expect(s.node.calls).toEqual([]);
    // The snapshot reads the live token; no sale's state is read.
    expect(s.chain.requests.flat()).not.toContain(open.state);
    expect(s.state.memberReads).toEqual([]);
    // Nothing was begun, so nothing failed.
    expect(errors).toEqual([]);
  });

  test("a participant is a token number where the chain and the database agree, and the bare wallet otherwise; a number never comes with its wallet", async () => {
    const s = sales();
    const sale = await s.open(31);
    const deposits: [number, bigint][] = [
      [1, 5n * SOL],
      [2, 3n * SOL],
      [3, 2n * SOL],
      [4, SOL],
    ];
    for (const [n, amount] of deposits)
      await writeTicket(s.chain, {
        mint: sale.mint,
        depositor: depositor(n),
        amount,
      });
    // The first depositor owns TT 9, by the chain and by Bench's database.
    await writeSale(s.chain, { number: 9, owner: depositor(1) });
    s.state.members.set(depositor(1), { tokenNumber: 9 });
    // The second owns TT 10 on the chain; the database has that wallet's
    // member under another number.
    await writeSale(s.chain, { number: 10, owner: depositor(2) });
    s.state.members.set(depositor(2), { tokenNumber: 11 });
    // The third owns TT 12 on the chain, and is no member.
    await writeSale(s.chain, { number: 12, owner: depositor(3) });
    // The fourth is a member, with a number, and owns no token on the chain.
    s.state.members.set(depositor(4), { tokenNumber: 13 });

    const response = await s.participantsOf(31);
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      readAt: START / 1000,
      stale: false,
      total: 4,
      participants: [
        {
          party: { tt: 9 },
          amount: { usd: null, sol: "5.000000000", lamports: "5000000000" },
        },
        {
          party: { wallet: depositor(2) },
          amount: { usd: null, sol: "3.000000000", lamports: "3000000000" },
        },
        {
          party: { wallet: depositor(3) },
          amount: { usd: null, sol: "2.000000000", lamports: "2000000000" },
        },
        {
          party: { wallet: depositor(4) },
          amount: { usd: null, sol: "1.000000000", lamports: "1000000000" },
        },
      ],
    });
    // The number in the wallet's place, never beside it; and nothing of
    // the sale's owner.
    expect(text).not.toContain(depositor(1));
    expect(text).not.toContain(sale.owner);
    // Whose wallets these are was asked only for the ones the chain names.
    expect(s.state.memberReads).toEqual([
      [depositor(1), depositor(2), depositor(3)],
    ]);
    expect(errors).toEqual([]);

    // With the database down a new depositor's number can't be told: that
    // one is a wallet, and the list stands. Their deposit changes the
    // sale's figures, so its list is read again.
    await writeTicket(s.chain, {
      mint: sale.mint,
      depositor: depositor(5),
      amount: 4n * SOL,
    });
    await writeSale(s.chain, {
      number: 31,
      presaleTotal: 6n * SOL,
      depositors: 2,
    });
    await writeSale(s.chain, { number: 14, owner: depositor(5) });
    s.state.members.set(depositor(5), { tokenNumber: 14 });
    s.state.membersFail = true;
    s.state.time += 60_000;
    const later = (await (
      await s.participantsOf(31)
    ).json()) as MarketParticipantsPayload;
    expect(later.participants.map((one) => one.party)).toEqual([
      { tt: 9 },
      { wallet: depositor(5) },
      { wallet: depositor(2) },
      { wallet: depositor(3) },
      { wallet: depositor(4) },
    ]);
    expect(errors).toEqual(["[market] traders: unreadable"]);
  });

  test("a flood of requests for a sale and for who is in it makes one read of each", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    const sale = await s.open(31);
    for (const n of [1, 2, 3])
      await writeTicket(s.chain, {
        mint: sale.mint,
        depositor: depositor(n),
        amount: BigInt(n) * SOL,
      });
    const answers = await Promise.all(
      Array.from({ length: 200 }, (_, at) =>
        at % 2 === 0 ? s.tokenOf(31) : s.participantsOf(31)
      )
    );
    for (const answer of answers) expect(answer.status).toBe(200);
    const count = (method: string) =>
      s.methods().filter((one) => one === method).length;
    // The sales' token states once, beside the line.
    expect(s.chain.requests).toEqual([[sale.state]]);
    // Bench's DLMM Pro settings, which hold the template, once.
    expect(count("getAccountInfo")).toBe(1);
    // The search for the sale's tickets once.
    expect(count("getProgramAccounts")).toBe(1);
    // The read of the tickets it found, the owner's token state, and the
    // depositors' token states: once each.
    expect(count("getMultipleAccounts")).toBe(3);
    expect(s.node.calls).toHaveLength(5);
    // None of the four wallets owns a token the chain shows for it but the
    // owner's own: the database was asked once, about that one.
    expect(s.state.memberReads).toEqual([[sale.owner]]);
  });

  test("launched since the list was read: the route still answers the sale, closed, and its participants are refused without their tickets being read", async () => {
    const s = sales();
    await writeDlmmWorldSettings(s.chain);
    const sale = await s.open(31);
    await writeTicket(s.chain, {
      mint: sale.mint,
      depositor: depositor(1),
      amount: 2n * SOL,
    });
    expect((await s.participantsOf(31)).status).toBe(200);
    // The owner closes, the launch lands, and the first payouts close
    // their tickets: the list is still the one from before.
    await writeSale(s.chain, {
      number: 31,
      phase: SalePhase.Live,
      presaleTotal: 2n * SOL,
      depositors: 1,
      closedAt: 1_762_810_840n,
    });
    s.state.time += 10_000;
    const searches = s
      .methods()
      .filter((method) => method === "getProgramAccounts").length;
    expect(await s.saleOf(31)).toMatchObject({
      phase: "closed",
      launched: true,
      closedAt: 1_762_810_840,
      committed: { sol: "2.000000000" },
    });
    const refused = await s.participantsOf(31);
    expect(refused.status).toBe(404);
    expect(
      s.methods().filter((method) => method === "getProgramAccounts")
    ).toHaveLength(searches);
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

  test("which of them each live token's owner is connected with: read for the profiles just read, kept with them", async () => {
    const people = [lena];
    const asked: (readonly KnownPerson[])[] = [];
    const kept = createPublicPeople({
      read: async () => people,
      connected: async (read) => {
        asked.push(read);
        return { "31": read.map((person) => person.tokenNumber) };
      },
      now: () => 1_762_810_830_000,
    });
    expect(await kept.people()).toEqual([lena]);
    expect(await kept.connected()).toEqual({ "31": [7] });
    expect(asked).toEqual([[lena]]);

    // Where that second read fails, the profiles go with none: the
    // connections only add pictures to a row.
    const kept2 = createPublicPeople({
      read: async () => people,
      connected: async () => {
        throw new Error("connect ECONNREFUSED database-secret");
      },
    });
    expect(await kept2.people()).toEqual([lena]);
    expect(await kept2.connected()).toEqual({});
    expect(errors).toEqual(["[market] people: connections unreadable"]);
    expect(errors.join("\n")).not.toContain("database-secret");

    // Without a reader of them, none.
    const kept3 = createPublicPeople({ read: async () => people });
    expect(await kept3.connected()).toEqual({});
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
    // A pool's price after a buy of 100 SOL, as the record kept it.
    sqrtPrice: BigInt(AFTER_100_SOL.before.sqrtPrice),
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
    // A pool's price after a buy of 100 SOL, as the record kept it.
    sqrtPrice: BigInt(AFTER_100_SOL.before.sqrtPrice),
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

// ---------------------------------------------------------------- Birdeye

describe("Birdeye and CoinGecko on this server", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** market-runtime.ts without its comments, every run of spaces one space. */
  const runtime = () =>
    readFileSync(path.join(ROOT, "app/lib/server/market-runtime.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+/g, " ");

  test("one source of each in the process, kept on globalThis: all ask CoinGecko, and SOL's hours Birdeye through the one gate where the setting says so", () => {
    // Made on first use in market-runtime.ts, which no unit test runs with
    // a key: what is held here is that there is one gate, kept for the
    // process as the sources are, and that the one Birdeye source left,
    // SOL's hours', is given it.
    const source = runtime();
    expect(source).toContain(
      "const processSources = globalThis as typeof globalThis & {"
    );
    expect(source.match(/\bcreateBirdeyeGate\(/g)).toHaveLength(1);
    expect(source).toContain(
      "function sharedBirdeyeGate(): BirdeyeGate { return (processSources.benchBirdeyeGate ??= createBirdeyeGate()); }"
    );
    expect(source.match(/\bcreateSolUsdSource\(/g)).toHaveLength(1);
    // The SOL/USD rate, from CoinGecko with its key (Birdeye's until
    // 2026-12-02), and not through the gate.
    expect(source).toContain(
      "function sharedSolUsd(): SolUsdSource { return (processSources.benchSolUsd ??= createSolUsdSource({ apiKey: serverEnv.COINGECKO_API_KEY, })); }"
    );
    expect(source.match(/\bcreateMarketTrends\(/g)).toHaveLength(1);
    // GeckoTerminal's figures, with CoinGecko's key, fetched on mainnet
    // and only there (market-trends.ts).
    expect(source).toContain(
      "function sharedTrends(): MarketTrends { return (processSources.benchMarketTrends ??= createMarketTrends({ apiKey: serverEnv.COINGECKO_API_KEY, cluster: serverEnv.SOLANA_CLUSTER, })); }"
    );
    expect(source.match(/\bcreateSolUsdHours\(/g)).toHaveLength(1);
    // SOL's price is the same on every cluster: fetched wherever there is a
    // key. From CoinGecko, unless MARKET_DATA_SOURCE is birdeye.
    expect(source).toContain(
      'function sharedSolUsdHours(): SolUsdHours { return (processSources.benchSolUsdHours ??= createSolUsdHours({ source: serverEnv.MARKET_DATA_SOURCE === "birdeye" ? createBirdeyeHours({ apiKey: serverEnv.BIRDEYE_API_KEY, gate: sharedBirdeyeGate(), }) : createCoinGeckoHours({ apiKey: serverEnv.COINGECKO_API_KEY }), })); }'
    );
    expect(source.match(/\bcreateBirdeyeHours\(/g)).toHaveLength(1);
    expect(source.match(/\bcreateCoinGeckoHours\(/g)).toHaveLength(1);
    expect(source).toContain(
      "export const solUsdHoursDependencies: SolUsdHoursDependencies = { prices: (hours) => sharedSolUsdHours().prices(hours), now: () => Date.now(), };"
    );
    // Made once, given to Birdeye's hours: nothing else waits in it.
    expect(source.match(/\bsharedBirdeyeGate\(\)/g)).toHaveLength(2);
    // Nothing here asks Birdeye or CoinGecko itself.
    expect(source).not.toContain("birdeye.so");
    expect(source).not.toContain("coingecko.com");
  });

  test("the routes' trends are the shared source's, a token's route's as the list's", () => {
    const source = runtime();
    const start = source.indexOf(
      "export const marketDependencies: MarketHandlerDependencies = {"
    );
    expect(start).toBeGreaterThanOrEqual(0);
    const wiring = source.slice(start, source.indexOf(" }; ", start));
    expect(wiring).toContain(
      "trends: async (mints, launches) => sharedTrends().trends(mints, launches),"
    );
    // The chart's source is the cluster's and the setting's.
    expect(wiring).toContain(
      "chart: () => chartSourceFor(serverEnv.SOLANA_CLUSTER, serverEnv.MARKET_DATA_SOURCE),"
    );
    // Whether a new token's chart is there, from the process's one source,
    // with CoinGecko's key.
    expect(source).toContain(
      "return { ...marketDependencies, ...tokenPulls, holders: holdersCount, chartReady: ({ pool, launchedAt }) => sharedFirstCandles().ready(pool, launchedAt),"
    );
    expect(source.match(/\bcreateFirstCandles\(/g)).toHaveLength(1);
    expect(source).toContain(
      "function sharedFirstCandles(): FirstCandles { return (processSources.benchFirstCandles ??= createFirstCandles({ apiKey: serverEnv.COINGECKO_API_KEY, })); }"
    );
  });

  test("on the tests' settings, a local chain and no key: no trends, no rate, nobody asked, one source of each", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("The market fetched something");
    }) as unknown as typeof fetch);
    try {
      const mints = [addressOf(1, 7), addressOf(1, 12)];
      for (let i = 0; i < 3; i++)
        expect((await marketDependencies.trends(mints, new Map())).size).toBe(
          0
        );
      expect(await marketDependencies.solUsd()).toBeNull();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchSpy).not.toHaveBeenCalled();
      const kept = globalThis as typeof globalThis & {
        benchSolUsd?: unknown;
        benchMarketTrends?: unknown;
      };
      const { benchSolUsd: rate, benchMarketTrends: trends } = kept;
      expect(rate).toBeDefined();
      expect(trends).toBeDefined();
      // Asked again: the same ones, not new ones.
      await marketDependencies.trends(mints, new Map());
      await marketDependencies.solUsd();
      expect(kept.benchSolUsd).toBe(rate);
      expect(kept.benchMarketTrends).toBe(trends);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("SOL's hours on the tests' settings, no key: no prices, every answer complete, nobody asked, and one source for the process", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("The market fetched something");
    }) as unknown as typeof fetch);
    try {
      const hour = Math.floor(Date.now() / 3_600_000) * 3_600 - 7_200;
      for (let i = 0; i < 3; i++)
        expect(solUsdHoursDependencies.prices([hour - 3_600, hour])).toEqual({
          hours: [],
          complete: true,
        });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(fetchSpy).not.toHaveBeenCalled();
      const kept = globalThis as typeof globalThis & {
        benchSolUsdHours?: unknown;
      };
      const hours = kept.benchSolUsdHours;
      expect(hours).toBeDefined();
      solUsdHoursDependencies.prices([hour]);
      expect(kept.benchSolUsdHours).toBe(hours);
      // The route's clock is the wall clock.
      const before = Date.now();
      const now = solUsdHoursDependencies.now();
      expect(now).toBeGreaterThanOrEqual(before);
      expect(now).toBeLessThanOrEqual(Date.now());
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
