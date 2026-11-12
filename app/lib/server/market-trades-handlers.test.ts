import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address, Signature } from "@solana/kit";
import {
  fetchMarketTrades,
  MarketRequestError,
  type FetchLike,
} from "../market/client";
import type { MarketTradesPayload } from "../market/types";
import type { TokenMarket } from "./market-chain";
import { MARKET_MAX_AGE_SECONDS, type ReadSnapshot } from "./market-handlers";
import {
  handleMarketTrades,
  type MarketTradesDependencies,
} from "./market-trades-handlers";
import type { PoolTrade, TradesPage } from "./pool-trades";

const ANNA = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BEN = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const MINT = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;
const POOL = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;
const CURSOR = `${SIGNATURE}:0`;

/** What the handler reads of a snapshot's token: its number, here 12. */
const token = { number: 12, mint: MINT, pool: POOL } as TokenMarket;
const trade = (more: Partial<PoolTrade> = {}): PoolTrade => ({
  signature: SIGNATURE,
  ordinal: 0,
  slot: 400_000_000n,
  blockTime: 1_762_810_830,
  side: "buy",
  lamports: 11_817_359n,
  tokens: 4_883_429_968n,
  sqrtPriceAfter: 5n << 60n,
  trader: ANNA,
  ...more,
});
const page = (more: Partial<TradesPage> = {}): TradesPage => ({
  trades: [trade(), trade({ ordinal: 1, side: "sell", trader: BEN })],
  older: CURSOR,
  readAt: 1_762_810_835,
  stale: false,
  ...more,
});

let asked: string[];
let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  asked = [];
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => spy.mockRestore());

function deps(
  overrides: Partial<MarketTradesDependencies> = {}
): MarketTradesDependencies {
  return {
    snapshot: async () => {
      asked.push("snapshot");
      return { tokens: [token], readAt: 1_762_810_835 } as ReadSnapshot;
    },
    newest: async (of) => {
      asked.push(`newest ${of.number}`);
      return page();
    },
    before: async (of, cursor) => {
      asked.push(`before ${of.number} ${cursor}`);
      return page({ older: null });
    },
    traderNumbers: async (wallets) => {
      asked.push(`numbers ${wallets.length}`);
      return new Map([[ANNA as string, 9]]);
    },
    ...overrides,
  };
}
const body = async (response: Response) =>
  (await response.json()) as MarketTradesPayload & {
    error?: { code: string; message: string };
  };

describe("GET /api/market/tokens/<number>/trades", () => {
  test("the token's newest trades, each with its time, side and amounts, the newest first", async () => {
    const response = await handleMarketTrades("12", null, deps());
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      readAt: 1_762_810_835,
      stale: false,
      trades: [
        {
          signature: SIGNATURE,
          ordinal: 0,
          at: 1_762_810_830,
          side: "buy",
          amount: { sol: "0.011817359", lamports: "11817359" },
          tokens: "4883429968",
          trader: { tt: 9 },
        },
        {
          signature: SIGNATURE,
          ordinal: 1,
          at: 1_762_810_830,
          side: "sell",
          amount: { sol: "0.011817359", lamports: "11817359" },
          tokens: "4883429968",
          trader: { wallet: BEN },
        },
      ],
      older: CURSOR,
    });
    expect(asked).toEqual(["snapshot", "newest 12", "numbers 2"]);
    expect(response.headers.get("cache-control")).toBe(
      `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`
    );
  });

  test("who traded is a token number or a wallet: a number never comes with its wallet, and nothing else of a trader is answered", async () => {
    const response = await handleMarketTrades("12", null, deps());
    const text = await response.clone().text();
    // Anna is TT 9 here: her wallet is nowhere in the answer.
    expect(text).not.toContain(ANNA);
    const answer = await body(response);
    for (const one of answer.trades) {
      expect(Object.keys(one).sort()).toEqual([
        "amount",
        "at",
        "ordinal",
        "side",
        "signature",
        "tokens",
        "trader",
      ]);
      expect(Object.keys(one.trader)).toHaveLength(1);
    }
    // Neither the slot nor the price after the trade follows along.
    expect(text).not.toContain("slot");
    expect(text).not.toContain("sqrtPrice");
  });

  test("numbers that can't be had, or aren't numbers, leave every trader a wallet", async () => {
    const cases: MarketTradesDependencies["traderNumbers"][] = [
      async () => {
        throw new Error("the database is down: rpc-secret");
      },
      async () => new Map(),
      async () => new Map([[ANNA as string, -1]]),
      async () => new Map([[ANNA as string, 1.5]]),
      (async () => ({ [ANNA]: 9 })) as never,
      (async () => null) as never,
    ];
    for (const traderNumbers of cases) {
      const response = await handleMarketTrades(
        "12",
        null,
        deps({ traderNumbers })
      );
      expect(response.status).toBe(200);
      expect((await body(response)).trades.map((one) => one.trader)).toEqual([
        { wallet: ANNA },
        { wallet: BEN },
      ]);
    }
    expect(errors).toEqual([]);
  });

  test("a page before one already had, by the cursor that page gave", async () => {
    const response = await handleMarketTrades("12", CURSOR, deps());
    expect(response.status).toBe(200);
    expect((await body(response)).older).toBeNull();
    expect(asked).toEqual(["snapshot", `before 12 ${CURSOR}`, "numbers 2"]);
  });

  test("a cursor the server can't place any more: 410 gone, not kept by anyone", async () => {
    const response = await handleMarketTrades(
      "12",
      CURSOR,
      deps({ before: async () => null })
    );
    expect(response.status).toBe(410);
    expect((await body(response)).error?.code).toBe("gone");
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  test("the number is digits only and a cursor is what a page gave: anything else is refused before anything is asked", async () => {
    for (const number of ["", "12a", "-1", "1.5", " 12", "0x1f", "１２"])
      expect((await handleMarketTrades(number, null, deps())).status).toBe(400);
    for (const cursor of [
      "",
      "a b",
      "../../etc",
      "x".repeat(129),
      "sig?x=1",
      "<script>",
    ])
      expect((await handleMarketTrades("12", cursor, deps())).status).toBe(400);
    expect(asked).toEqual([]);
  });

  test("a number no live token has: 404, and no trades are asked for", async () => {
    for (const number of ["13", "012", "99999999999999999999999"]) {
      const response = await handleMarketTrades(number, null, deps());
      expect(response.status).toBe(404);
      expect((await body(response)).error?.code).toBe("not_found");
    }
    expect(asked).toEqual(["snapshot", "snapshot", "snapshot"]);
  });

  test("no snapshot, no trades to serve, or anything unexpected: 503 without its message", async () => {
    const cases: Partial<MarketTradesDependencies>[] = [
      { snapshot: async () => null },
      { newest: async () => null },
      {
        newest: async () => {
          throw new Error("getTransaction failed at rpc-secret");
        },
      },
      {
        snapshot: async () => {
          throw new Error("SOLANA_RPC_URL=rpc-secret");
        },
      },
    ];
    for (const overrides of cases) {
      const response = await handleMarketTrades("12", null, deps(overrides));
      expect(response.status).toBe(503);
      const answer = await response.text();
      expect(answer).toContain('"unavailable"');
      expect(answer).not.toContain("rpc-secret");
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    expect(errors).toEqual([
      "[market] trades failed",
      "[market] trades failed",
    ]);
  });

  test("a page that is marked stale says so", async () => {
    const response = await handleMarketTrades(
      "12",
      null,
      deps({ newest: async () => page({ stale: true, trades: [] }) })
    );
    expect(await body(response)).toEqual({
      readAt: 1_762_810_835,
      stale: true,
      trades: [],
      older: CURSOR,
    });
  });
});

describe("the browser's helper against this handler", () => {
  const through =
    (dependencies: MarketTradesDependencies): FetchLike =>
    async (input) => {
      const url = new URL(String(input), "http://bench.test");
      const [, number] = /^\/api\/market\/tokens\/([^/]+)\/trades$/.exec(
        url.pathname
      )!;
      return handleMarketTrades(
        number,
        url.searchParams.get("before"),
        dependencies
      );
    };

  test("the newest page, and the page before it with its cursor", async () => {
    const fetch = through(deps());
    const newest = await fetchMarketTrades(12, null, { fetch });
    expect(newest.trades).toHaveLength(2);
    const older = await fetchMarketTrades(12, newest.older, { fetch });
    expect(older.older).toBeNull();
    expect(asked).toContain(`before 12 ${CURSOR}`);
  });

  test("a refusal reaches the page with the server's code", async () => {
    const fetch = through(deps({ before: async () => null }));
    const error = await fetchMarketTrades(12, CURSOR, { fetch }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(MarketRequestError);
    expect((error as MarketRequestError).code).toBe("gone");
    await expect(fetchMarketTrades(-1)).rejects.toThrow("Not a token number");
  });
});
