import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { MAX_SQRT_PRICE } from "../dlmm/program";
import { birdeyeChartUrl } from "../market/birdeye-chart";
import {
  fetchMarketToken,
  fetchMarketTokens,
  MarketRequestError,
  type FetchLike,
} from "../market/client";
import type {
  ChartSource,
  MarketAmount,
  MarketLiveTokenPayload,
  MarketSale,
  MarketSaleTokenPayload,
  MarketTokenPayload,
  MarketTokensPayload,
  MarketTrend,
  SolUsdRate,
} from "../market/types";
import { CLOSE_LAPSE, SalePhase } from "../../generated/bench";
import { readMarketSnapshot } from "./market-chain";
import {
  handleMarketToken,
  handleMarketTokens,
  MARKET_MAX_AGE_SECONDS,
  type MarketTokenDependencies,
  type ReadSnapshot,
  type SaleToken,
} from "./market-handlers";
import type { SaleFiguresRead, SaleTemplate } from "./sale-book";
import {
  RECORDED_M0,
  RECORDED_PULLS,
  writeDlmmLiveToken,
  type DlmmTestToken,
} from "./test-dlmm-market";
import { addressOf, saleMint, saleOwner, SOL } from "./test-market";
import { createFakeChain } from "./test-token-chain";
import type { StoredTokenEvent } from "./token-events-types";

const RATE: SolUsdRate = { usd: 163.42, asOf: 1_762_810_830, stale: false };
/** When the server read the snapshot from the chain. */
const READ_AT = 1_762_810_835;

/**
 * Two tokens on DLMM Pro, each in a pool as the real program left it
 * (test-dlmm-market.ts; anchor/programs/bench/tests/fixtures/dlmm.vectors.json):
 * TT 12 on its floor, the token's starting price, where a pull leaves a
 * pool (pulls[1]); TT 7 after a buy of 100 SOL (pulls[6], before that
 * pull), pulled once before.
 */
const ON_THE_FLOOR = RECORDED_PULLS[1];
const AFTER_100_SOL = RECORDED_PULLS[6];
let fresh: DlmmTestToken;
let trusted: DlmmTestToken;
let snapshot: ReadSnapshot | null;
let solUsd: SolUsdRate | null;
let chart: ChartSource;
/** How many people each token's owner is connected with, by token number; null if Bench can't tell. */
let connections: ReadonlyMap<number, number> | null;
/** The numbers of the tokens whose owner is confirmed; null if Bench can't tell. */
let confirmed: ReadonlySet<number> | null;
/** How many wallets hold each token, by token number; a missing number can't be told. */
let holders: Map<number, number>;
/** The tokens whose holders were asked for. */
let holdersAsked: number[];
/** What Bench has stored of each token, by mint; a missing mint has nothing stored. */
let stored: Map<string, StoredTokenEvent[]>;
/** The tokens whose new events the route had read after its answer. */
let readBehind: string[];
/** Whether GeckoTerminal has a new token's first candle. */
let chartIsReady: boolean;
/** The tokens it was asked for, each as its pool and when it launched. */
let chartAsked: Array<[string, number]>;
/** How often each dependency was asked. */
let asked: { snapshot: number; solUsd: number };
/** The tokens the server's list has as not live, by their number as text. */
let listed: Map<string, SaleToken>;
/** Each of those sales' figures, by the same; a missing one can't be read. */
let figures: Map<string, SaleFiguresRead>;
/** The launch template as Bench's DLMM Pro settings have it; null while they can't be read. */
let template: SaleTemplate | null;
/** The sales whose owner is confirmed, by number as text. */
let confirmedSales: Set<string>;
/** What was asked about a sale, in order. */
let saleAsked: string[];
/** GeckoTerminal's figures as the server keeps them, by mint. */
let trends: ReadonlyMap<string, MarketTrend>;
/** The mints the trends were asked for, one list per answer. */
let trendsAsked: string[][];
/** When each of them launched, as the last answer's request said it. */
let launchesAsked: ReadonlyMap<string, number>;
/** The handlers' clock, in milliseconds. */
let clock: number;
/** What the handlers wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

function deps(
  overrides: Partial<MarketTokenDependencies> = {}
): MarketTokenDependencies {
  return {
    snapshot: async () => {
      asked.snapshot += 1;
      return snapshot;
    },
    solUsd: async () => {
      asked.solUsd += 1;
      return solUsd;
    },
    chart: () => chart,
    connections: async () => connections,
    confirmedOwners: async () => confirmed,
    // As the store answers: the rows it holds, and how many of them are pulls.
    storedPulls: async (mint) => {
      const pulls = stored.get(mint) ?? [];
      return {
        pulls,
        stored: pulls.filter((event) => event.kind === "pulled").length,
      };
    },
    readBehind: (mint) => {
      readBehind.push(mint);
    },
    holders: async (token) => {
      holdersAsked.push(token.number);
      return holders.get(token.number) ?? null;
    },
    chartReady: ({ pool, launchedAt }) => {
      chartAsked.push([pool, launchedAt]);
      return chartIsReady;
    },
    listedSale: async (number) => {
      saleAsked.push(`listed ${number}`);
      return listed.get(number) ?? null;
    },
    saleFigures: async (number) => {
      saleAsked.push(`figures ${number}`);
      return figures.get(number) ?? null;
    },
    template: async () => {
      saleAsked.push("template");
      return template;
    },
    saleOwnerConfirmed: async (number) => {
      saleAsked.push(`owner ${number}`);
      return confirmedSales.has(number);
    },
    trends: async (mints, launches) => {
      trendsAsked.push([...mints]);
      launchesAsked = launches;
      return trends;
    },
    now: () => clock,
    ...overrides,
  };
}

/** A pull as Bench stores it: number `number` of `mint`. */
function storedPull(
  mint: string,
  number: number,
  more: Partial<StoredTokenEvent> = {}
): StoredTokenEvent {
  return {
    mint: mint as StoredTokenEvent["mint"],
    signature: `pull-${number}` as StoredTokenEvent["signature"],
    ordinal: 0,
    kind: "pulled",
    slot: 1_000n + BigInt(number),
    blockTime: 1_762_800_000n,
    pullNumber: number,
    paidLamports: 4_245_343_629n,
    keptLamports: 0n,
    feesLamports: 120_010n,
    benchFeesLamports: 60_005n,
    tokensSold: 2_100n,
    reseedLamports: null,
    restartPending: false,
    ...more,
  };
}

/** TT 7's stored pull as its route lists it. */
const trustedPulls = () => [
  {
    number: 1,
    at: 1_762_800_000,
    signature: "pull-1",
    paid: { sol: "4.245343629", lamports: "4245343629" },
    kept: { sol: "0.000000000", lamports: "0" },
    restartPending: false,
  },
];

beforeEach(async () => {
  const chain = createFakeChain();
  // Each under the mint and pool a test token of its number has, so that
  // no other test's token of the record shares them.
  fresh = await writeDlmmLiveToken(chain, {
    number: 12,
    state: ON_THE_FLOOR,
    vaultTokens: BigInt(ON_THE_FLOOR.vaultTokens),
    as: { mint: addressOf(1, 12), pool: addressOf(2, 12) },
  });
  trusted = await writeDlmmLiveToken(chain, {
    number: 7,
    state: AFTER_100_SOL,
    vaultTokens: BigInt(AFTER_100_SOL.vaultTokens),
    pulls: 1,
    lastPullAt: 1_762_800_000n,
    as: { mint: addressOf(1, 7), pool: addressOf(2, 7) },
  });
  // The snapshot as the chain's reader makes it.
  snapshot = {
    ...(await readMarketSnapshot({
      reader: chain.reader,
      listLiveTokens: async () => [fresh, trusted],
    })),
    readAt: READ_AT,
  };
  solUsd = RATE;
  chart = "none";
  // TT 7's owner has 12 connections, TT 12's has 3. Both owners are confirmed.
  connections = new Map([
    [7, 12],
    [12, 3],
  ]);
  confirmed = new Set([7, 12]);
  // Four wallets hold TT 7, nobody holds TT 12 yet.
  holders = new Map([
    [7, 4],
    [12, 0],
  ]);
  holdersAsked = [];
  // TT 7's one pull is stored; nothing of TT 12.
  stored = new Map([[trusted.mint, [storedPull(trusted.mint, 1)]]]);
  readBehind = [];
  chartIsReady = true;
  chartAsked = [];
  asked = { snapshot: 0, solUsd: 0 };
  // No token's sale runs, unless a test opens one.
  listed = new Map();
  figures = new Map();
  // New launches go to DLMM Pro, in pools of tick spacing 32: the template
  // the record's launches were made under.
  template = { startingMarketCap: RECORDED_M0, dlmmTickSpacing: 32 };
  confirmedSales = new Set();
  saleAsked = [];
  // GeckoTerminal has no figures for either token, unless a test gives some.
  trends = new Map();
  trendsAsked = [];
  launchesAsked = new Map();
  clock = READ_AT * 1000;
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The handlers wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: a fixed line, which names no token and no URL.
  for (const line of errors)
    expect(line).toMatch(/^\[market\] (tokens|token) failed$/);
});

/** TT 7 as the routes answer it at 163.42 dollars a SOL. */
const trustedAnswer = () => ({
  number: 7,
  mint: trusted.mint,
  pool: trusted.pool,
  // The recorded pool's sqrt price, 2,539,147,242,285,326,632 in Q64.64,
  // squared: 0.0000189468 SOL a token, 397.88 SOL for 21,000,000 tokens.
  price: { usd: "0.00309629", sol: "0.000018946819890" },
  marketCap: {
    usd: "65022.1",
    sol: "397.883217703",
    lamports: "397883217703",
  },
  // What a pull would take: what the real program's pull from that pool
  // took, the position's SOL less Meteora's part of the fee on its order.
  trustedWith: {
    usd: "16096.9",
    sol: "98.499996249",
    lamports: "98499996249",
  },
  launchedAt: 1_800_000_600,
  ownerConfirmed: true,
  // What the record's 1 SOL sale bought (launches[3]).
  presaleTokens: "204796933639",
  connections: 12,
  pulls: 1,
  lastPullAt: 1_762_800_000,
  restartPending: false,
  atMinimum: false,
  trend: null,
});

/** TT 12 at the starting price: its floor. */
const freshAnswer = () => ({
  number: 12,
  mint: fresh.mint,
  pool: fresh.pool,
  price: { usd: "0.000778327", sol: "0.000004762737562" },
  // The floor DLMM Pro's price grid puts nearest the template's 100 SOL:
  // 100.017488818 SOL (docs/dlmm-pro.md, section 2, item 1).
  marketCap: {
    usd: "16344.9",
    sol: "100.017488818",
    lamports: "100017488818",
  },
  trustedWith: { usd: "0.00000", sol: "0.000000000", lamports: "0" },
  launchedAt: 1_800_000_600,
  ownerConfirmed: true,
  presaleTokens: "204796933639",
  connections: 3,
  pulls: 0,
  lastPullAt: null,
  restartPending: false,
  atMinimum: true,
  trend: null,
});

/** The same without a rate: the SOL figures as they are, no dollars. */
function withoutDollars<
  T extends {
    price: { usd: unknown };
    marketCap: { usd: unknown };
    trustedWith: { usd: unknown };
  },
>(token: T) {
  return {
    ...token,
    price: { ...token.price, usd: null },
    marketCap: { ...token.marketCap, usd: null },
    trustedWith: { ...token.trustedWith, usd: null },
  };
}

async function errorOf(response: Response) {
  return (await response.json()) as {
    error: { code: string; message: string };
  };
}

describe("GET /api/market/tokens", () => {
  test("every live token by number, each figure in dollars and in SOL", async () => {
    const response = await handleMarketTokens(deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({
      readAt: READ_AT,
      solUsd: { usd: 163.42, asOf: 1_762_810_830, stale: false },
      chart: "none",
      tokens: [trustedAnswer(), freshAnswer()],
    });
    expect(asked).toEqual({ snapshot: 1, solUsd: 1 });
    expect(errors).toEqual([]);
  });

  test("a browser or a CDN may keep an answer five seconds, and no longer", async () => {
    expect(MARKET_MAX_AGE_SECONDS).toBe(5);
    const response = await handleMarketTokens(deps());
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=5, s-maxage=5"
    );
  });

  test("without a rate there are no dollars: solUsd and every usd are null", async () => {
    solUsd = null;
    const response = await handleMarketTokens(deps());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      readAt: READ_AT,
      solUsd: null,
      chart: "none",
      tokens: [withoutDollars(trustedAnswer()), withoutDollars(freshAnswer())],
    });
  });

  test("a stale rate is said to be stale, and the dollars are still its dollars", async () => {
    solUsd = { ...RATE, stale: true };
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(body.solUsd).toEqual({
      usd: 163.42,
      asOf: 1_762_810_830,
      stale: true,
    });
    expect(body.tokens).toEqual([trustedAnswer(), freshAnswer()]);
  });

  test("a rate that can't be had only takes the dollars away, never the answer", async () => {
    const broken: Array<MarketTokenDependencies["solUsd"]> = [
      () => Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      () => {
        throw new Error("BIRDEYE_API_KEY");
      },
      // Not a rate: nothing is multiplied with it.
      async () => ({ ...RATE, usd: 0 }),
      async () => ({ ...RATE, usd: -163.42 }),
      async () => ({ ...RATE, usd: NaN }),
      async () => ({ ...RATE, usd: Infinity }),
    ];
    for (const rate of broken) {
      const response = await handleMarketTokens(deps({ solUsd: rate }));
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        readAt: READ_AT,
        solUsd: null,
        chart: "none",
        tokens: [
          withoutDollars(trustedAnswer()),
          withoutDollars(freshAnswer()),
        ],
      });
    }
    expect(errors).toEqual([]);
  });

  test("only the rate's own three values are passed on", async () => {
    const response = await handleMarketTokens(
      deps({
        solUsd: async () =>
          ({ ...RATE, apiKey: "birdeye-secret-test-key" }) as SolUsdRate,
      })
    );
    const text = await response.text();
    expect(text).not.toContain("birdeye-secret-test-key");
    expect((JSON.parse(text) as MarketTokensPayload).solUsd).toEqual(RATE);
  });

  test("the chart's source is the cluster's", async () => {
    chart = "birdeye";
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(body.chart).toBe("birdeye");
    // What a page builds its chart frame from.
    const [token] = body.tokens;
    expect(birdeyeChartUrl({ mint: token.mint, pool: token.pool })).toStartWith(
      `https://embed.birdeye.so/tv-widget/${trusted.mint}?chain=solana&viewMode=pair&pairAddress=${trusted.pool}&`
    );
  });

  test("no live token yet: an empty list, not an error", async () => {
    snapshot = { tokens: [], leftOut: 0, readAt: READ_AT };
    const response = await handleMarketTokens(deps());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      readAt: READ_AT,
      solUsd: RATE,
      chart: "none",
      tokens: [],
    });
  });

  test("every big number travels as a decimal string, written out in full", async () => {
    // A token at DLMM Pro's highest price (MAX_SQRT_PRICE): no pool gets
    // there, but nothing may turn into an exponent or lose a digit on the
    // way.
    const max = snapshot!.tokens[0];
    snapshot = {
      tokens: [
        {
          ...max,
          sqrtPrice: MAX_SQRT_PRICE,
          marketCapLamports: 387_367_064_988_454_965_950_057_776_930_949_999n,
          trustedWithLamports: (1n << 64n) - 1n,
        },
      ],
      leftOut: 0,
      readAt: READ_AT,
    };
    const response = await handleMarketTokens(deps());
    const text = await response.text();
    const [token] = (JSON.parse(text) as MarketTokensPayload).tokens;
    expect(token.price).toEqual({
      usd: "3014450000000000000",
      sol: "18446050711097703.529776342892403",
    });
    expect(token.marketCap).toEqual({
      usd: "63303500000000000000000000000",
      sol: "387367064988454965950057776.930949999",
      lamports: "387367064988454965950057776930949999",
    });
    expect(token.trustedWith).toEqual({
      usd: "3014570000000",
      sol: "18446744073.709551615",
      lamports: "18446744073709551615",
    });
    expect(text).not.toMatch(/[0-9]e[+-]?[0-9]/i);
  });

  test("an answer names tokens and pools, and nothing about owners or members", async () => {
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(Object.keys(body).sort()).toEqual([
      "chart",
      "readAt",
      "solUsd",
      "tokens",
    ]);
    for (const token of body.tokens) {
      expect(Object.keys(token).sort()).toEqual([
        "atMinimum",
        "connections",
        "lastPullAt",
        "launchedAt",
        "marketCap",
        "mint",
        "number",
        "ownerConfirmed",
        "pool",
        "presaleTokens",
        "price",
        "pulls",
        "restartPending",
        "trend",
        "trustedWith",
      ]);
      expect(Object.keys(token.price).sort()).toEqual(["sol", "usd"]);
      for (const amount of [token.marketCap, token.trustedWith])
        expect(Object.keys(amount).sort()).toEqual(["lamports", "sol", "usd"]);
    }
    const text = JSON.stringify(body);
    for (const token of [fresh, trusted]) {
      expect(text).not.toContain(token.position);
      expect(text).not.toContain(token.launchRecord);
    }
  });

  test("how many people a token's owner is connected with, where Bench can tell; null where it can't", async () => {
    // TT 12's owner isn't confirmed: the directory has no count for it.
    connections = new Map([[7, 12]]);
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(
      body.tokens.map(({ number, connections }) => [number, connections])
    ).toEqual([
      [7, 12],
      [12, null],
    ]);
    // A token's own route says the same.
    for (const [number, count] of [
      ["7", 12],
      ["12", null],
    ] as const) {
      const one = (await (
        await handleMarketToken(number, deps())
      ).json()) as MarketLiveTokenPayload;
      expect(one.token.connections).toBe(count);
    }
    // An owner without a single connection has a count: 0.
    connections = new Map([
      [7, 0],
      [12, 1],
    ]);
    const none = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(none.tokens.map((token) => token.connections)).toEqual([0, 1]);
  });

  test("whether a token's owner is confirmed: true only where the directory says so", async () => {
    // TT 12's owner isn't confirmed: the wallet its state names is no
    // member's, or a member's with another number.
    confirmed = new Set([7]);
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(
      body.tokens.map(({ number, ownerConfirmed }) => [number, ownerConfirmed])
    ).toEqual([
      [7, true],
      [12, false],
    ]);
    for (const [number, expected] of [
      ["7", true],
      ["12", false],
    ] as const) {
      const one = (await (
        await handleMarketToken(number, deps())
      ).json()) as MarketLiveTokenPayload;
      expect(one.token.ownerConfirmed).toBe(expected);
    }
    // The flag says nothing of who: the answer holds no person and no wallet.
    expect(JSON.stringify(body)).not.toMatch(/handle|name|wallet|owner"/i);
  });

  test("a directory that can't be asked confirms nobody, and the numbers come all the same", async () => {
    const broken: Array<MarketTokenDependencies["confirmedOwners"]> = [
      async () => null,
      () => Promise.reject(new Error("connect ECONNREFUSED database-secret")),
      () => {
        throw new Error("DATABASE_URL");
      },
      // Not a set of numbers: nobody is confirmed by it.
      async () => [7, 12] as unknown as ReadonlySet<number>,
      async () => new Set(["7", "12"]) as unknown as ReadonlySet<number>,
    ];
    for (const confirmedOwners of broken) {
      for (const response of [
        await handleMarketTokens(deps({ confirmedOwners })),
        await handleMarketToken("7", deps({ confirmedOwners })),
      ]) {
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("database-secret");
        const body = JSON.parse(text) as
          MarketTokensPayload | MarketLiveTokenPayload;
        const tokens = "tokens" in body ? body.tokens : [body.token];
        expect(tokens[0]).toEqual({
          ...trustedAnswer(),
          ownerConfirmed: false,
        });
      }
    }
    expect(errors).toEqual([]);
  });

  test("counts that can't be had only take themselves away, never the answer", async () => {
    const broken: Array<MarketTokenDependencies["connections"]> = [
      async () => null,
      () => Promise.reject(new Error("connect ECONNREFUSED database-secret")),
      () => {
        throw new Error("DATABASE_URL");
      },
      // Not counts: nothing is shown as one.
      async () =>
        new Map([
          [7, -1],
          [12, 1.5],
        ]),
      async () =>
        new Map([
          [7, NaN],
          [12, Infinity],
        ]),
      async () =>
        new Map([
          [7, "12"],
          [12, null],
        ]) as unknown as ReadonlyMap<number, number>,
    ];
    for (const counts of broken) {
      for (const response of [
        await handleMarketTokens(deps({ connections: counts })),
        await handleMarketToken("7", deps({ connections: counts })),
      ]) {
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("database-secret");
        const body = JSON.parse(text) as
          MarketTokensPayload | MarketLiveTokenPayload;
        const tokens = "tokens" in body ? body.tokens : [body.token];
        for (const token of tokens) expect(token.connections).toBeNull();
        expect(tokens[0]).toEqual({ ...trustedAnswer(), connections: null });
      }
    }
    expect(errors).toEqual([]);
  });

  test("when a token launched, by the program's clock", async () => {
    const chain = createFakeChain();
    const early = await writeDlmmLiveToken(chain, {
      number: 3,
      state: AFTER_100_SOL,
      launchedAt: 1_762_700_000n,
      as: { mint: addressOf(1, 3), pool: addressOf(2, 3) },
    });
    snapshot = {
      ...(await readMarketSnapshot({
        reader: chain.reader,
        listLiveTokens: async () => [early],
      })),
      readAt: READ_AT,
    };
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(body.tokens.map((token) => token.launchedAt)).toEqual([
      1_762_700_000,
    ]);
  });

  test("without a snapshot that is recent enough: 503 unavailable, and nothing is kept", async () => {
    snapshot = null;
    const response = await handleMarketTokens(deps());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: {
        code: "unavailable",
        message: "Market data isn't available right now",
      },
    });
    // The read that failed is logged where it failed, not per visitor.
    expect(errors).toEqual([]);
  });

  test("anything unexpected answers 503 without its message", async () => {
    const failing: Array<Partial<MarketTokenDependencies>> = [
      {
        snapshot: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      {
        snapshot: () => {
          throw new Error(`Invalid server environment: ${SECRET_RPC_URL}`);
        },
      },
      {
        chart: () => {
          throw new Error(`Invalid server environment: ${SECRET_RPC_URL}`);
        },
      },
    ];
    for (const overrides of failing) {
      errors.length = 0;
      const response = await handleMarketTokens(deps(overrides));
      expect(response.status).toBe(503);
      const text = await response.text();
      expect(JSON.parse(text)).toEqual({
        error: {
          code: "unavailable",
          message: "Market data isn't available right now",
        },
      });
      expect(text).not.toContain("api-key");
      expect(text).not.toContain("rpc.example.com");
      expect(errors).toEqual(["[market] tokens failed"]);
    }
  });
});

describe("GET /api/market/tokens/<number>", () => {
  test("one live token by its number", async () => {
    const response = await handleMarketToken("7", deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=5, s-maxage=5"
    );
    expect(await response.json()).toEqual({
      readAt: READ_AT,
      solUsd: { usd: 163.42, asOf: 1_762_810_830, stale: false },
      chart: "none",
      token: trustedAnswer(),
      sale: null,
      holders: 4,
      pullHistory: trustedPulls(),
    });

    chart = "birdeye";
    solUsd = null;
    const other = (await (
      await handleMarketToken("12", deps())
    ).json()) as MarketTokenPayload;
    expect(other).toEqual({
      readAt: READ_AT,
      solUsd: null,
      chart: "birdeye",
      token: withoutDollars(freshAnswer()),
      sale: null,
      holders: 0,
      pullHistory: [],
    });
    // Each token's holders were asked for once, with that token.
    expect(holdersAsked).toEqual([7, 12]);
    expect(errors).toEqual([]);
  });

  test("a token launched moments ago: its chart is on its way until GeckoTerminal has its first candle, then it is there", async () => {
    const chartOf = async (number: string) =>
      (
        (await (
          await handleMarketToken(number, deps())
        ).json()) as MarketTokenPayload
      ).chart;
    chart = "geckoterminal";
    chartIsReady = false;
    expect(await chartOf("12")).toBe("soon");
    chartIsReady = true;
    expect(await chartOf("12")).toBe("geckoterminal");
    // Asked about that token alone: its pool, and when it launched.
    const { pool, launchedAt } = snapshot!.tokens.find(
      (token) => token.number === 12
    )!;
    expect(chartAsked).toEqual([
      [pool, launchedAt],
      [pool, launchedAt],
    ]);
    // Should that fail, the chart is shown.
    const broken = await handleMarketToken(
      "12",
      deps({
        chartReady: () => {
          throw new Error("coingecko-secret");
        },
      })
    );
    expect(((await broken.json()) as MarketTokenPayload).chart).toBe(
      "geckoterminal"
    );
    expect(errors).toEqual([]);
  });

  test("only GeckoTerminal's chart waits: nothing is asked for Birdeye's, for a cluster without charts, or for the list of tokens", async () => {
    chartIsReady = false;
    for (const source of ["none", "birdeye"] as const) {
      chart = source;
      const body = (await (
        await handleMarketToken("12", deps())
      ).json()) as MarketTokenPayload;
      expect(body.chart).toBe(source);
    }
    chart = "geckoterminal";
    const list = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(list.chart).toBe("geckoterminal");
    expect(chartAsked).toEqual([]);
  });

  test("how many wallets hold the token; nothing where that can't be told, and the numbers come all the same", async () => {
    const one = async (overrides: Partial<MarketTokenDependencies> = {}) => {
      const response = await handleMarketToken("7", deps(overrides));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("rpc-secret");
      return JSON.parse(text) as MarketLiveTokenPayload;
    };
    expect((await one()).holders).toBe(4);
    // The holders are asked for with the token as the snapshot has it.
    const seen: unknown[] = [];
    await one({
      holders: async (token) => {
        seen.push([token.number, token.mint, token.pool, token.pulls]);
        return 4;
      },
    });
    expect(seen).toEqual([[7, trusted.mint, trusted.pool, 1]]);

    const untold: Array<MarketTokenDependencies["holders"]> = [
      async () => null,
      () => Promise.reject(new Error("fetch failed: rpc-secret")),
      () => {
        throw new Error("rpc-secret");
      },
      // Not a count: nothing is shown as one.
      async () => -1,
      async () => 2.5,
      async () => NaN,
      async () => "4" as unknown as number,
    ];
    for (const count of untold) {
      const body = await one({ holders: count });
      expect(body.holders).toBeNull();
      expect(body.token).toEqual(trustedAnswer());
      expect(body.pullHistory).toEqual(trustedPulls());
    }
    expect(errors).toEqual([]);
  });

  test("the holders aren't asked for where there is no token to ask about, and the list of every token asks for none", async () => {
    await handleMarketToken("31", deps());
    await handleMarketToken("abc", deps());
    snapshot = null;
    await handleMarketToken("7", deps());
    expect(holdersAsked).toEqual([]);
    snapshot = { tokens: [], leftOut: 0, readAt: READ_AT };
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(JSON.stringify(body)).not.toContain("holders");
    expect(holdersAsked).toEqual([]);
  });

  test("the number is digits only: anything else is refused before the snapshot is asked for", async () => {
    const notNumbers = [
      "",
      "abc",
      "TT7",
      "7a",
      "-7",
      "+7",
      "7.0",
      "7e0",
      "0x7",
      " 7",
      "7 ",
      "7\n",
      "7/8",
      "7?x=1",
      "７",
      "٧",
      "seven",
      trusted.mint,
      "../tokens",
      "%37",
    ];
    for (const bad of notNumbers) {
      const response = await handleMarketToken(bad, deps());
      expect([bad, response.status]).toEqual([bad, 400]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: {
          code: "bad_request",
          message: "Name the token by its number",
        },
      });
    }
    // What isn't even text.
    for (const bad of [undefined, null, 7, ["7"], {}]) {
      const response = await handleMarketToken(
        bad as unknown as string,
        deps()
      );
      expect(response.status).toBe(400);
      expect((await errorOf(response)).error.code).toBe("bad_request");
    }
    expect(asked).toEqual({ snapshot: 0, solUsd: 0 });
    expect(errors).toEqual([]);
  });

  test("a number no live token has: 404 not_found", async () => {
    const unknown = [
      "8",
      "0",
      "31",
      // Only a number's own spelling names its token.
      "07",
      "007",
      "70",
      // Past any token number there can be.
      "4294967296",
      "9007199254740993",
      "7".repeat(400),
    ];
    for (const number of unknown) {
      const response = await handleMarketToken(number, deps());
      expect([number, response.status]).toEqual([number, 404]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: {
          code: "not_found",
          message: "No token has this number",
        },
      });
    }
    expect(errors).toEqual([]);
  });

  test("a token the snapshot left out isn't guessed: not found until it can be read", async () => {
    snapshot = { tokens: [snapshot!.tokens[1]], leftOut: 1, readAt: READ_AT };
    expect((await handleMarketToken("7", deps())).status).toBe(404);
    expect((await handleMarketToken("12", deps())).status).toBe(200);
  });

  test("without a snapshot: 503 unavailable; anything unexpected too, without its message", async () => {
    snapshot = null;
    let response = await handleMarketToken("7", deps());
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: {
        code: "unavailable",
        message: "Market data isn't available right now",
      },
    });
    expect(errors).toEqual([]);

    response = await handleMarketToken(
      "7",
      deps({
        snapshot: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      })
    );
    expect(response.status).toBe(503);
    const text = await response.text();
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
      "unavailable"
    );
    expect(text).not.toContain("api-key");
    expect(errors).toEqual(["[market] token failed"]);
  });

  test("the figures are the pool's own: a pool the real program's pull took 53.131052542 SOL from", async () => {
    // pulls[0], as the pool stood before that pull: its price, the market
    // cap at it, and what the pull took, the position's SOL less Meteora's
    // part of the fee on the pull's own order.
    const pull = RECORDED_PULLS[0];
    const chain = createFakeChain();
    const token = await writeDlmmLiveToken(chain, {
      number: 3,
      state: pull,
      vaultTokens: BigInt(pull.vaultTokens),
      as: { mint: addressOf(1, 3), pool: addressOf(2, 3) },
    });
    snapshot = {
      ...(await readMarketSnapshot({
        reader: chain.reader,
        listLiveTokens: async () => [token],
      })),
      readAt: READ_AT,
    };
    expect(snapshot.tokens[0].sqrtPrice).toBe(BigInt(pull.before.sqrtPrice));
    const body = (await (
      await handleMarketToken("3", deps())
    ).json()) as MarketLiveTokenPayload;
    expect(body.token).toMatchObject({
      number: 3,
      mint: token.mint,
      pool: token.pool,
      restartPending: false,
      atMinimum: false,
    });
    // Its sqrt price, 1,949,328,253,054,228,887 in Q64.64, squared, for
    // 21,000,000 tokens.
    expect(body.token.marketCap).toEqual({
      usd: "38322.6",
      sol: "234.503756757",
      lamports: "234503756757",
    });
    expect(body.token.trustedWith).toEqual({
      usd: "8682.68",
      sol: "53.131052542",
      lamports: "53131052542",
    });
    expect(body.token.price).toEqual({
      usd: "0.00182489",
      sol: "0.000011166845559",
    });
  });
});

describe("a live token's trend, from GeckoTerminal", () => {
  /** TT 7's figures as the server keeps them: all three. */
  const SPARK = [0.2421, 0.2445, 0.247, 0.2499, 0.2512, 0.2638];
  const TRUSTED_TREND: MarketTrend = {
    change24hPct: -1.068,
    volume24hUsd: 6_907_567.98,
    spark7d: SPARK,
  };
  /** TT 12's: a line, and no 24-hour figure GeckoTerminal could give. */
  const FRESH_TREND: MarketTrend = {
    change24hPct: null,
    volume24hUsd: null,
    spark7d: [0.000389, 0.000391],
  };

  const both = async () => {
    const list = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    const one = async (number: string) =>
      (
        (await (
          await handleMarketToken(number, deps())
        ).json()) as MarketLiveTokenPayload
      ).token;
    return {
      list: list.tokens,
      seven: await one("7"),
      twelve: await one("12"),
    };
  };

  test("in the list of every token and in a token's own route, as the server keeps it", async () => {
    trends = new Map([
      [trusted.mint, TRUSTED_TREND],
      [fresh.mint, FRESH_TREND],
    ]);
    const { list, seven, twelve } = await both();
    expect(list).toEqual([
      { ...trustedAnswer(), trend: TRUSTED_TREND },
      { ...freshAnswer(), trend: FRESH_TREND },
    ]);
    expect(seven).toEqual({ ...trustedAnswer(), trend: TRUSTED_TREND });
    expect(twelve).toEqual({ ...freshAnswer(), trend: FRESH_TREND });
    // Each answer asks once, for the snapshot's live tokens: both routes alike.
    expect(trendsAsked).toEqual([
      [trusted.mint, fresh.mint],
      [trusted.mint, fresh.mint],
      [trusted.mint, fresh.mint],
    ]);
    // With when each launched: a new token's are asked for more often.
    expect(launchesAsked).toEqual(
      new Map(
        snapshot!.tokens.map((token) => [token.mint, token.launchedAt] as const)
      )
    );
    expect(errors).toEqual([]);
  });

  test("a token GeckoTerminal has no figures of has no trend", async () => {
    trends = new Map([[trusted.mint, TRUSTED_TREND]]);
    const { list, seven, twelve } = await both();
    expect(list.map((token) => token.trend)).toEqual([TRUSTED_TREND, null]);
    expect(seven.trend).toEqual(TRUSTED_TREND);
    expect(twelve.trend).toBeNull();
  });

  test("trends that can't be had only take themselves away, never the answer", async () => {
    const broken: Array<MarketTokenDependencies["trends"]> = [
      () =>
        Promise.reject(new Error("BIRDEYE_API_KEY birdeye-secret-test-key")),
      () => {
        throw new Error("birdeye-secret-test-key");
      },
      async () => null as unknown as ReadonlyMap<string, MarketTrend>,
      // Not trends by mint: nothing is taken from them.
      async () =>
        ({ [trusted.mint]: TRUSTED_TREND }) as unknown as ReadonlyMap<
          string,
          MarketTrend
        >,
      async () =>
        [[trusted.mint, TRUSTED_TREND]] as unknown as ReadonlyMap<
          string,
          MarketTrend
        >,
      async () =>
        new Map([[trusted.mint, "−1.07%"]]) as unknown as ReadonlyMap<
          string,
          MarketTrend
        >,
    ];
    for (const failing of broken) {
      for (const response of [
        await handleMarketTokens(deps({ trends: failing })),
        await handleMarketToken("7", deps({ trends: failing })),
      ]) {
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("birdeye-secret-test-key");
        const body = JSON.parse(text) as
          MarketTokensPayload | MarketLiveTokenPayload;
        const tokens = "tokens" in body ? body.tokens : [body.token];
        for (const token of tokens) expect(token.trend).toBeNull();
        expect(tokens[0]).toEqual(trustedAnswer());
        expect(body.solUsd).toEqual(RATE);
      }
    }
    // A token's own route loses nothing else: its holders and pulls are there.
    const one = (await (
      await handleMarketToken(
        "7",
        deps({
          trends: () => Promise.reject(new Error("birdeye down")),
        })
      )
    ).json()) as MarketLiveTokenPayload;
    expect(one).toEqual({
      readAt: READ_AT,
      solUsd: RATE,
      chart: "none",
      token: trustedAnswer(),
      sale: null,
      holders: 4,
      pullHistory: trustedPulls(),
    });
    expect(errors).toEqual([]);
  });

  test("only what is a figure is passed on: each field on its own, and a trend without any is none", async () => {
    const cases: Array<[unknown, MarketTrend | null]> = [
      [TRUSTED_TREND, TRUSTED_TREND],
      // A change of 0 and a volume of 0 are figures.
      [
        { change24hPct: 0, volume24hUsd: 0, spark7d: null },
        { change24hPct: 0, volume24hUsd: 0, spark7d: null },
      ],
      [
        { change24hPct: NaN, volume24hUsd: -1, spark7d: SPARK },
        { change24hPct: null, volume24hUsd: null, spark7d: SPARK },
      ],
      [
        { change24hPct: Infinity, volume24hUsd: Infinity, spark7d: SPARK },
        { change24hPct: null, volume24hUsd: null, spark7d: SPARK },
      ],
      [
        { change24hPct: "-1.068", volume24hUsd: "6907567.98", spark7d: SPARK },
        { change24hPct: null, volume24hUsd: null, spark7d: SPARK },
      ],
      // A line is 2 to 42 prices above 0, or none.
      [
        { ...TRUSTED_TREND, spark7d: [0.2421] },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      [
        { ...TRUSTED_TREND, spark7d: Array(43).fill(0.25) },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      [
        { ...TRUSTED_TREND, spark7d: Array(42).fill(0.25) },
        { ...TRUSTED_TREND, spark7d: Array(42).fill(0.25) },
      ],
      [
        { ...TRUSTED_TREND, spark7d: [0.2421, 0] },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      [
        { ...TRUSTED_TREND, spark7d: [0.2421, -0.25] },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      [
        { ...TRUSTED_TREND, spark7d: [0.2421, "0.25"] },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      [
        { ...TRUSTED_TREND, spark7d: [0.2421, NaN] },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      [
        { ...TRUSTED_TREND, spark7d: "0.2421,0.25" },
        { ...TRUSTED_TREND, spark7d: null },
      ],
      // Nothing that is a figure: no trend.
      [{ change24hPct: null, volume24hUsd: null, spark7d: null }, null],
      [{ change24hPct: NaN, volume24hUsd: -5, spark7d: [1] }, null],
      [{}, null],
      [null, null],
      ["-1.07%", null],
      [42, null],
    ];
    for (const [kept, answered] of cases) {
      trends = new Map([[trusted.mint, kept as MarketTrend]]);
      const { list, seven } = await both();
      expect([kept, list[0].trend]).toEqual([kept, answered]);
      expect(seven.trend).toEqual(answered);
    }
  });

  test("a trend is its three figures: whatever else the source gives doesn't follow", async () => {
    trends = new Map([
      [
        trusted.mint,
        {
          ...TRUSTED_TREND,
          apiKey: "birdeye-secret-test-key",
          url: "https://public-api.birdeye.so/defi/history_price?x-api-key=birdeye-secret-test-key",
        } as MarketTrend,
      ],
    ]);
    const response = await handleMarketTokens(deps());
    const text = await response.text();
    expect(text).not.toContain("birdeye-secret-test-key");
    const [token] = (JSON.parse(text) as MarketTokensPayload).tokens;
    expect(Object.keys(token.trend!).sort()).toEqual([
      "change24hPct",
      "spark7d",
      "volume24hUsd",
    ]);
    expect(token.trend).toEqual(TRUSTED_TREND);
  });

  test("they are asked for once the snapshot names the live tokens, and never for a request that is refused first", async () => {
    await handleMarketToken("abc", deps());
    snapshot = null;
    await handleMarketTokens(deps());
    await handleMarketToken("7", deps());
    expect(trendsAsked).toEqual([]);
    snapshot = { tokens: [], leftOut: 0, readAt: READ_AT };
    await handleMarketTokens(deps());
    expect(trendsAsked).toEqual([[]]);
  });
});

describe("a token's pulls, in its own route", () => {
  const pullsOf = async (number: string, overrides = {}) =>
    (
      (await (
        await handleMarketToken(number, deps(overrides))
      ).json()) as MarketLiveTokenPayload
    ).pullHistory;

  test("each stored pull with its time and what it paid, oldest first; other events aren't pulls", async () => {
    stored.set(trusted.mint, [
      // A pull on DLMM Pro never leaves a restart owed.
      storedPull(trusted.mint, 1, { paidLamports: 2_972_994n }),
      // A collection, a claim and a transaction that couldn't be read: not pulls.
      {
        ...storedPull(trusted.mint, 0),
        kind: "fees_collected",
        pullNumber: null,
      },
      {
        ...storedPull(trusted.mint, 0),
        kind: "fees_claimed",
        pullNumber: null,
      },
      { ...storedPull(trusted.mint, 0), kind: "unreadable", pullNumber: null },
      storedPull(trusted.mint, 2, {
        blockTime: 1_762_810_000n,
        paidLamports: 1_000_000_000n,
        keptLamports: 600_000n,
      }),
    ]);
    expect(await pullsOf("7")).toEqual([
      {
        number: 1,
        at: 1_762_800_000,
        signature: "pull-1",
        paid: { sol: "0.002972994", lamports: "2972994" },
        kept: { sol: "0.000000000", lamports: "0" },
        restartPending: false,
      },
      {
        number: 2,
        at: 1_762_810_000,
        signature: "pull-2",
        // What the owner's wallet couldn't take waits for them.
        paid: { sol: "1.000000000", lamports: "1000000000" },
        kept: { sol: "0.000600000", lamports: "600000" },
        restartPending: false,
      },
    ]);
  });

  test("a pull is in SOL only: the dollar rate of that moment isn't kept", async () => {
    const [pull] = (await pullsOf("7"))!;
    expect(Object.keys(pull).sort()).toEqual([
      "at",
      "kept",
      "number",
      "paid",
      "restartPending",
      "signature",
    ]);
    expect(Object.keys(pull.paid!).sort()).toEqual(["lamports", "sol"]);
  });

  test("a pull stored without the program's event is listed all the same, without a number or amounts", async () => {
    stored.set(trusted.mint, [
      storedPull(trusted.mint, 1, {
        signature: "cut-off" as StoredTokenEvent["signature"],
        pullNumber: null,
        paidLamports: null,
        keptLamports: null,
        feesLamports: null,
        benchFeesLamports: null,
        tokensSold: null,
        restartPending: null,
      }),
    ]);
    expect(await pullsOf("7")).toEqual([
      {
        number: null,
        at: 1_762_800_000,
        signature: "cut-off",
        // Not 0: what it paid isn't on record.
        paid: null,
        kept: null,
        restartPending: null,
      },
    ]);
    // It is the pull the chain counts: nothing is left to read.
    expect(readBehind).toEqual([]);
  });

  test("the list is the newest pulls; what is held against the chain is how many are stored", async () => {
    // The store hands out its newest pulls only, with the count of all.
    const newest = (count: number) => ({
      storedPulls: async () => ({
        pulls: [storedPull(trusted.mint, 60)],
        stored: count,
      }),
    });
    expect(await pullsOf("7", newest(60))).toHaveLength(1);
    expect(readBehind).toEqual([]);
    // Fewer stored than the chain counts: read, however long the list is.
    expect(await pullsOf("7", newest(0))).toHaveLength(1);
    expect(readBehind).toEqual([trusted.mint]);
  });

  test("a database that can't be read takes only the list away: the numbers are answered all the same", async () => {
    const response = await handleMarketToken(
      "7",
      deps({
        storedPulls: async () => {
          throw new Error(`connect ECONNREFUSED ${SECRET_RPC_URL}`);
        },
      })
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      readAt: READ_AT,
      solUsd: RATE,
      chart: "none",
      token: trustedAnswer(),
      sale: null,
      holders: 4,
      pullHistory: null,
    });
    // Nothing is read behind an answer that couldn't compare, and the
    // handler logs nothing: the read that failed logs itself.
    expect(readBehind).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("the chain counts a pull that isn't stored: the token's new events are read once the answer is out", async () => {
    // TT 7's launch record counts one pull; nothing of it is stored yet.
    stored.delete(trusted.mint);
    expect(await pullsOf("7")).toEqual([]);
    expect(readBehind).toEqual([trusted.mint]);
  });

  test("with every counted pull stored, or none counted, nothing is read", async () => {
    await pullsOf("7");
    await pullsOf("12");
    expect(readBehind).toEqual([]);
    // More stored than the snapshot counts (it is a few seconds old): nothing either.
    stored.set(trusted.mint, [
      storedPull(trusted.mint, 1),
      storedPull(trusted.mint, 2),
    ]);
    expect(await pullsOf("7")).toHaveLength(2);
    expect(readBehind).toEqual([]);
  });

  test("no token, no list: a number no live token has asks the database nothing", async () => {
    let read = 0;
    const response = await handleMarketToken(
      "99",
      deps({
        storedPulls: async () => {
          read += 1;
          return { pulls: [], stored: 0 };
        },
      })
    );
    expect(response.status).toBe(404);
    expect(read).toBe(0);
    expect(readBehind).toEqual([]);
  });

  test("the list of every token carries no pulls: counts and the last pull's time only", async () => {
    const body = (await (
      await handleMarketTokens(deps())
    ).json()) as MarketTokensPayload;
    expect(JSON.stringify(body)).not.toContain("pullHistory");
    expect(body.tokens[0]).toMatchObject({
      pulls: 1,
      lastPullAt: 1_762_800_000,
    });
  });
});

describe("the browser's helper against these handlers", () => {
  /** `fetch` as a visitor's browser on Bench's page: straight into the handlers. */
  const browserFetch: FetchLike = async (path, init) => {
    // A plain GET: nothing but the path goes to the server.
    expect(init).toEqual({ method: "GET" });
    if (path === "/api/market/tokens") return handleMarketTokens(deps());
    const one = /^\/api\/market\/tokens\/([^/]+)$/.exec(path);
    if (one) return handleMarketToken(decodeURIComponent(one[1]), deps());
    throw new Error(`Not a market route: ${path}`);
  };

  test("every live token, and one by its number, as the page's types say", async () => {
    const all = await fetchMarketTokens({ fetch: browserFetch });
    expect(all).toEqual({
      readAt: READ_AT,
      solUsd: RATE,
      chart: "none",
      tokens: [trustedAnswer(), freshAnswer()],
    });
    const one = await fetchMarketToken(12, { fetch: browserFetch });
    expect(one).toEqual({
      readAt: READ_AT,
      solUsd: RATE,
      chart: "none",
      token: freshAnswer(),
      sale: null,
      holders: 0,
      pullHistory: [],
    });
    // The same token, from the same snapshot, either way.
    expect(one.token).toEqual(all.tokens[1]);
  });

  test("a refusal reaches the page as the helper's error, with the server's code and status", async () => {
    const notLive = await fetchMarketToken(31, { fetch: browserFetch }).catch(
      (caught: unknown) => caught
    );
    expect(notLive).toBeInstanceOf(MarketRequestError);
    expect(notLive).toMatchObject({ code: "not_found", status: 404 });

    snapshot = null;
    for (const request of [
      () => fetchMarketTokens({ fetch: browserFetch }),
      () => fetchMarketToken(7, { fetch: browserFetch }),
    ]) {
      const unavailable = await request().catch((caught: unknown) => caught);
      expect(unavailable).toBeInstanceOf(MarketRequestError);
      expect(unavailable).toMatchObject({ code: "unavailable", status: 503 });
    }
    expect(errors).toEqual([]);
  });
});

// ---------------------------------------------------------------- a token whose trusted sale runs

describe("GET /api/market/tokens/<number>, for a token whose trusted sale runs", () => {
  /** When the server read TT 31's figures from the chain. */
  const FIGURES_AT = READ_AT - 2;
  const CLOSED_AT = 1_762_700_000n;

  /** TT 31's sale as the server's list and its sale book have it. */
  function sell(more: Partial<SaleFiguresRead> = {}, number = 31) {
    listed.set(String(number), { number, mint: saleMint(number) });
    figures.set(String(number), {
      phase: SalePhase.Open,
      closedAt: 0n,
      presaleTotal: SOL,
      depositors: 3,
      readAt: FIGURES_AT,
      stale: false,
      ...more,
    });
  }

  /** A sale as the route answers it under a template: with its starting market cap and its projection. */
  type WithTemplate = MarketSale & {
    startingMarketCap: MarketAmount;
    projected: NonNullable<MarketSale["projected"]>;
  };

  /** TT 31's open sale with 1 SOL in it, as the route answers it at 163.42 dollars a SOL. */
  const openAnswer = (): WithTemplate => ({
    number: 31,
    mint: saleMint(31),
    phase: "open",
    launched: false,
    committed: { usd: "163.420", sol: "1.000000000", lamports: "1000000000" },
    depositors: 3,
    closedAt: null,
    ownerConfirmed: false,
    // Not the settings' 100 SOL: the floor DLMM Pro's price grid puts
    // nearest it.
    startingMarketCap: {
      usd: "16344.9",
      sol: "100.017488818",
      lamports: "100017488818",
    },
    projected: {
      // Where the real program's 1 SOL launch left the pool (launches[3]):
      // its sqrt price, 1,285,595,008,042,976,653, squared.
      marketCap: {
        usd: "16668.4",
        sol: "101.997189372",
        lamports: "101997189372",
      },
      // What that launch bought: 0.98% of the supply.
      tokens: "204796933639",
    },
  });

  const saleOf = async (
    number = "31",
    overrides: Partial<MarketTokenDependencies> = {}
  ) => {
    const response = await handleMarketToken(number, deps(overrides));
    expect(response.status).toBe(200);
    return ((await response.json()) as MarketSaleTokenPayload).sale;
  };

  test("the sale in the token's place: what is committed, by how many, and what the launch would open at", async () => {
    sell();
    const response = await handleMarketToken("31", deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=5, s-maxage=5"
    );
    expect(await response.json()).toEqual({
      // When the sale's own figures were read, not the live tokens' numbers.
      readAt: FIGURES_AT,
      stale: false,
      solUsd: { usd: 163.42, asOf: 1_762_810_830, stale: false },
      chart: "none",
      token: null,
      sale: openAnswer(),
      holders: null,
      pullHistory: null,
    });
    // The list first, then the three things read for it, each once.
    expect(saleAsked[0]).toBe("listed 31");
    expect([...saleAsked].sort()).toEqual(
      ["figures 31", "listed 31", "owner 31", "template"].sort()
    );
    // Nothing of a live token is asked about it.
    expect(holdersAsked).toEqual([]);
    expect(readBehind).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("without a rate there are no dollars; the chart's source is the cluster's, and no candle is asked for", async () => {
    sell();
    solUsd = null;
    chart = "geckoterminal";
    chartIsReady = false;
    const body = (await (
      await handleMarketToken("31", deps())
    ).json()) as MarketSaleTokenPayload;
    expect(body.solUsd).toBeNull();
    expect(body.chart).toBe("geckoterminal");
    expect(chartAsked).toEqual([]);
    const open = openAnswer();
    expect(body.sale).toEqual({
      ...open,
      committed: { ...open.committed, usd: null },
      startingMarketCap: { ...open.startingMarketCap, usd: null },
      projected: {
        ...open.projected,
        marketCap: { ...open.projected.marketCap, usd: null },
      },
    });
  });

  test("with nothing committed the launch would open at the starting market cap, with no tokens bought", async () => {
    sell({ presaleTotal: 0n, depositors: 0 });
    const sale = await saleOf();
    expect(sale.committed).toEqual({
      usd: "0.00000",
      sol: "0.000000000",
      lamports: "0",
    });
    expect(sale.depositors).toBe(0);
    // The floor's market cap itself: the start the page shows.
    expect(sale.projected).toEqual({
      marketCap: sale.startingMarketCap!,
      tokens: "0",
    });
    expect(sale.startingMarketCap?.lamports).toBe("100017488818");
  });

  test("the projection follows what is committed and the template that is set", async () => {
    // The 0.001 SOL minimum, as the real program opened such a sale
    // (launches[0]: its pool's sqrt price after the buy, squared, and the
    // tokens it bought).
    sell({ presaleTotal: 1_000_000n, depositors: 1 });
    expect((await saleOf()).projected).toEqual({
      marketCap: {
        usd: "16345.2",
        sol: "100.019458828",
        lamports: "100019458828",
      },
      tokens: "206811793",
    });
    // Another template: the same 100 SOL in pools of tick spacing 64,
    // whose grid puts the floor at 99.697960348 SOL. A sale of 1 SOL there
    // is the buy of 1 SOL Meteora's SDK quotes from such a floor
    // (sdk-parity.vectors.json, state "fresh" at tick spacing 64: the price
    // after it, squared, and what it hands out).
    template = { startingMarketCap: RECORDED_M0, dlmmTickSpacing: 64 };
    sell({ presaleTotal: SOL });
    const other = await saleOf();
    expect(other.startingMarketCap?.lamports).toBe("99697960348");
    expect(other.projected).toEqual({
      marketCap: {
        usd: "16616.2",
        sol: "101.677691992",
        lamports: "101677691992",
      },
      tokens: "205446879276",
    });
  });

  test("a closed sale: the launch is on its way, and the close's time is said", async () => {
    sell({ phase: SalePhase.Closed, closedAt: CLOSED_AT });
    clock = Number(CLOSED_AT + 30n) * 1000;
    expect(await saleOf()).toEqual({
      ...openAnswer(),
      phase: "closed",
      closedAt: Number(CLOSED_AT),
    });
  });

  test("a close lapses at exactly 7 days by the server's clock: open again from that second", async () => {
    sell({ phase: SalePhase.Closed, closedAt: CLOSED_AT });
    const lapse = Number(CLOSED_AT + CLOSE_LAPSE) * 1000;
    expect(CLOSE_LAPSE).toBe(604_800n);
    // The last millisecond of the 7 days.
    clock = lapse - 1;
    expect((await saleOf()).phase).toBe("closed");
    clock = lapse;
    expect(await saleOf()).toEqual({
      ...openAnswer(),
      phase: "lapsed",
      // Still the close that lapsed: the state keeps it until someone deposits.
      closedAt: Number(CLOSED_AT),
    });
    clock = lapse + 86_400_000;
    expect((await saleOf()).phase).toBe("lapsed");
    // The clock is asked with every answer: the same figures, another day.
    clock = lapse - 86_400_000;
    expect((await saleOf()).phase).toBe("closed");
  });

  test("launched since the list was read: still answered as its sale, closed and launched, until the list has it as live", async () => {
    sell({ phase: SalePhase.Live, closedAt: CLOSED_AT });
    // However long ago the close was: a launched sale never lapses.
    for (const after of [30n, CLOSE_LAPSE, 10n * CLOSE_LAPSE]) {
      clock = Number(CLOSED_AT + after) * 1000;
      const body = (await (
        await handleMarketToken("31", deps())
      ).json()) as MarketSaleTokenPayload;
      expect(body.token).toBeNull();
      expect(body.sale).toEqual({
        ...openAnswer(),
        phase: "closed",
        launched: true,
        closedAt: Number(CLOSED_AT),
      });
    }
    // Closed, lapsed and open sales haven't launched.
    for (const [phase, closedAt] of [
      [SalePhase.Open, 0n],
      [SalePhase.Closed, CLOSED_AT],
      [SalePhase.Closed, CLOSED_AT - 2n * CLOSE_LAPSE],
    ] as const) {
      sell({ phase, closedAt });
      clock = Number(CLOSED_AT + 30n) * 1000;
      expect((await saleOf()).launched).toBe(false);
    }
  });

  test("a phase this server doesn't know is never answered as open: closed, with no close to name", async () => {
    // The sale book can't even read such a state (sale-book.ts). Should
    // one reach the handler all the same, nothing in it may look open.
    for (const unknown of [3, 255, -1]) {
      sell({ phase: unknown as SalePhase });
      clock = Number(CLOSED_AT + 10n * CLOSE_LAPSE) * 1000;
      expect(await saleOf()).toEqual({
        ...openAnswer(),
        phase: "closed",
        closedAt: null,
      });
      sell({ phase: unknown as SalePhase, closedAt: CLOSED_AT });
      expect(await saleOf()).toEqual({
        ...openAnswer(),
        phase: "closed",
        closedAt: Number(CLOSED_AT),
      });
    }
  });

  test("a live token is answered as live, whatever the list says of its number: its sale isn't asked for", async () => {
    sell({}, 7);
    const body = (await (
      await handleMarketToken("7", deps())
    ).json()) as MarketTokenPayload;
    expect(body.token).toEqual(trustedAnswer());
    expect(body.sale).toBeNull();
    expect(saleAsked).toEqual([]);
  });

  test("a number no token has: 404 from the list alone, and nothing is read for it", async () => {
    sell();
    const nobodys = [
      "8",
      "0",
      "32",
      // Only a number's own spelling names its token.
      "031",
      "0031",
      "310",
      // Past any token number there can be.
      "4294967296",
      "9007199254740993",
      "31".repeat(200),
    ];
    for (const number of nobodys) {
      const response = await handleMarketToken(number, deps());
      expect([number, response.status]).toEqual([number, 404]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "not_found", message: "No token has this number" },
      });
    }
    // The list was asked, with the number as it came, and nothing else:
    // not the figures, not the template, not the owner.
    expect(saleAsked).toEqual(nobodys.map((number) => `listed ${number}`));
    expect(errors).toEqual([]);
  });

  test("while the sale's figures, or the program's settings, can't be read at all: 503 unavailable, kept by nobody", async () => {
    sell();
    const unreadable: Array<() => void> = [
      () => figures.delete("31"),
      () => {
        template = null;
      },
    ];
    for (const breakIt of unreadable) {
      sell();
      template = { startingMarketCap: RECORDED_M0, dlmmTickSpacing: 32 };
      breakIt();
      const response = await handleMarketToken("31", deps());
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: {
          code: "unavailable",
          message: "The Trusted Sale can't be read right now",
        },
      });
    }
    // What isn't a template, or a starting market cap, is no reading of the settings.
    for (const not of [
      undefined,
      50_000_000_000,
      "template",
      [RECORDED_M0],
      {},
      { startingMarketCap: undefined },
      { startingMarketCap: 50_000_000_000 },
      { startingMarketCap: "50000000000" },
    ]) {
      const response = await handleMarketToken(
        "31",
        deps({ template: async () => not as unknown as SaleTemplate })
      );
      expect(response.status).toBe(503);
    }
    // The reads that failed are logged where they failed, not per visitor.
    expect(errors).toEqual([]);
  });

  test("settings without a template: the sale is answered, with no starting market cap and nothing projected", async () => {
    sell();
    template = { startingMarketCap: null };
    const response = await handleMarketToken("31", deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(
      "public, max-age=5, s-maxage=5"
    );
    const body = (await response.json()) as MarketSaleTokenPayload;
    expect(body).toMatchObject({ readAt: FIGURES_AT, stale: false });
    expect(body.sale).toEqual({
      ...openAnswer(),
      startingMarketCap: null,
      projected: null,
    });
    // Whatever the figures: with nothing committed, and launched too.
    for (const more of [
      { presaleTotal: 0n, depositors: 0 },
      { phase: SalePhase.Live, closedAt: CLOSED_AT },
    ]) {
      sell(more);
      expect(await saleOf()).toMatchObject({
        startingMarketCap: null,
        projected: null,
      });
    }
    expect(errors).toEqual([]);
  });

  test("figures the read after them failed are still the sale's: answered, with the time they were read, and said to be stale", async () => {
    sell({ stale: true, readAt: READ_AT - 45 });
    const body = (await (
      await handleMarketToken("31", deps())
    ).json()) as MarketSaleTokenPayload;
    expect(body.readAt).toBe(READ_AT - 45);
    expect(body.stale).toBe(true);
    expect(body.sale).toEqual(openAnswer());
    // Only a yes is a yes.
    for (const not of [undefined, "true", 1, null]) {
      sell({ stale: not as unknown as boolean });
      expect(
        (
          (await (await handleMarketToken("31", deps())).json()) as {
            stale: unknown;
          }
        ).stale
      ).toBe(false);
    }
  });

  test("whether the owner is confirmed: true only where Bench says so; the chain's figures come all the same", async () => {
    sell();
    expect((await saleOf()).ownerConfirmed).toBe(false);
    confirmedSales.add("31");
    expect(await saleOf()).toEqual({ ...openAnswer(), ownerConfirmed: true });
    // Asked for the sale's own number.
    expect(saleAsked.filter((one) => one.startsWith("owner"))).toEqual([
      "owner 31",
      "owner 31",
    ]);

    const untold: Array<MarketTokenDependencies["saleOwnerConfirmed"]> = [
      async () => false,
      () => Promise.reject(new Error("connect ECONNREFUSED database-secret")),
      () => {
        throw new Error("DATABASE_URL");
      },
      // Not a yes: nobody is confirmed by it.
      async () => "true" as unknown as boolean,
      async () => 1 as unknown as boolean,
      async () => ({ confirmed: true }) as unknown as boolean,
      async () => null as unknown as boolean,
    ];
    for (const saleOwnerConfirmed of untold) {
      const response = await handleMarketToken(
        "31",
        deps({ saleOwnerConfirmed })
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("database-secret");
      expect((JSON.parse(text) as MarketSaleTokenPayload).sale).toEqual(
        openAnswer()
      );
    }
    expect(errors).toEqual([]);
  });

  test("an answer names the token and its mint, and nothing of its owner or of any member", async () => {
    sell();
    confirmedSales.add("31");
    // Whatever the dependencies know besides: none of it follows.
    const response = await handleMarketToken(
      "31",
      deps({
        listedSale: async () =>
          ({
            number: 31,
            mint: saleMint(31),
            owner: saleOwner(31),
          }) as SaleToken,
        saleFigures: async () =>
          ({
            ...figures.get("31")!,
            owner: saleOwner(31),
            memberId: "member-secret",
          }) as SaleFiguresRead,
      })
    );
    const text = await response.text();
    expect(text).not.toContain(saleOwner(31));
    expect(text).not.toContain("member-secret");
    const body = JSON.parse(text) as MarketSaleTokenPayload;
    expect(Object.keys(body).sort()).toEqual([
      "chart",
      "holders",
      "pullHistory",
      "readAt",
      "sale",
      "solUsd",
      "stale",
      "token",
    ]);
    expect(Object.keys(body.sale).sort()).toEqual([
      "closedAt",
      "committed",
      "depositors",
      "launched",
      "mint",
      "number",
      "ownerConfirmed",
      "phase",
      "projected",
      "startingMarketCap",
    ]);
    const { startingMarketCap, projected } = body.sale as WithTemplate;
    expect(Object.keys(projected).sort()).toEqual(["marketCap", "tokens"]);
    for (const amount of [
      body.sale.committed,
      startingMarketCap,
      projected.marketCap,
    ])
      expect(Object.keys(amount).sort()).toEqual(["lamports", "sol", "usd"]);
    // The flag says nothing of who.
    expect(text).not.toMatch(/handle|name|wallet|owner"/i);
  });

  test("every big number travels as a decimal string, written out in full", async () => {
    // More than any sale will hold: everything a u64 can.
    sell({ presaleTotal: (1n << 64n) - 1n, depositors: 4_294_967_295 });
    const response = await handleMarketToken("31", deps());
    const text = await response.text();
    const sale = (JSON.parse(text) as MarketSaleTokenPayload)
      .sale as WithTemplate;
    expect(sale.committed).toEqual({
      usd: "3014570000000",
      sol: "18446744073.709551615",
      lamports: "18446744073709551615",
    });
    expect(sale.depositors).toBe(4_294_967_295);
    expect(sale.projected.tokens).toMatch(/^[0-9]+$/);
    expect(BigInt(sale.projected.tokens) < 21_000_000_000_000n).toBe(true);
    expect(sale.projected.marketCap.lamports).toMatch(/^[0-9]+$/);
    expect(text).not.toMatch(/[0-9]e[+-]?[0-9]/i);
  });

  test("without a snapshot nothing is answered and the sale isn't asked for; anything unexpected answers 503 without its message", async () => {
    sell();
    snapshot = null;
    let response = await handleMarketToken("31", deps());
    expect(response.status).toBe(503);
    expect(saleAsked).toEqual([]);
    expect(errors).toEqual([]);

    snapshot = { tokens: [], leftOut: 0, readAt: READ_AT };
    const failing: Array<Partial<MarketTokenDependencies>> = [
      {
        listedSale: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      {
        saleFigures: () => {
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        },
      },
      {
        template: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      // A starting market cap no template can have: no projection is made up.
      {
        template: async () => ({
          startingMarketCap: 98_240n * SOL,
          dlmmTickSpacing: 32,
        }),
      },
      {
        template: async () => ({ startingMarketCap: 0n, dlmmTickSpacing: 32 }),
      },
    ];
    for (const overrides of failing) {
      errors.length = 0;
      response = await handleMarketToken("31", deps(overrides));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        "unavailable"
      );
      expect(text).not.toContain("api-key");
      expect(text).not.toContain("rpc.example.com");
      expect(errors).toEqual(["[market] token failed"]);
    }
  });

  test("the browser's helper takes a sale as it takes a live token", async () => {
    sell();
    const browserFetch: FetchLike = async (path, init) => {
      expect(init).toEqual({ method: "GET" });
      const one = /^\/api\/market\/tokens\/([^/]+)$/.exec(path);
      if (one) return handleMarketToken(decodeURIComponent(one[1]), deps());
      throw new Error(`Not a token's route: ${path}`);
    };
    const sale = await fetchMarketToken(31, { fetch: browserFetch });
    expect(sale.token).toBeNull();
    expect(sale.sale).toEqual(openAnswer());
    const live = await fetchMarketToken(7, { fetch: browserFetch });
    expect(live.sale).toBeNull();
    expect(live.token).toEqual(trustedAnswer());
    // Neither: the server's refusal.
    const none = await fetchMarketToken(32, { fetch: browserFetch }).catch(
      (caught: unknown) => caught
    );
    expect(none).toBeInstanceOf(MarketRequestError);
    expect(none).toMatchObject({ code: "not_found", status: 404 });
  });
});
