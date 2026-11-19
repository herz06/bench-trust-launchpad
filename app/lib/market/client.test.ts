import { describe, expect, test } from "bun:test";
import {
  fetchLeaderboard,
  fetchLeaderboardValues,
  fetchMarketToken,
  fetchMarketTokens,
  fetchSaleParticipants,
  fetchSolUsdHours,
  fetchTokenConnections,
  fetchTokenHolders,
  MarketRequestError,
  type FetchLike,
} from "./client";
import type {
  LeaderboardPayload,
  LeaderboardRow,
  MarketConnectionsPayload,
  MarketHoldersPayload,
  MarketParticipantsPayload,
  MarketSale,
  MarketToken,
  MarketTokenPayload,
  MarketTokensPayload,
  SolUsdHoursPayload,
} from "./types";

type Call = { path: string; init: RequestInit };

/** Bench's server, as far as the helper asks it: every call is noted and answered by `answer`. */
function bench(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const call = { path, init };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const TOKEN: MarketToken = {
  number: 12,
  mint: "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy",
  pool: "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu",
  price: { usd: null, sol: "0.000002380952380" },
  marketCap: { usd: null, sol: "49.999999999", lamports: "49999999999" },
  trustedWith: { usd: null, sol: "0.000000000", lamports: "0" },
  launchedAt: 1_800_000_600,
  ownerConfirmed: true,
  presaleTokens: "796036174716",
  connections: 3,
  pulls: 0,
  lastPullAt: null,
  restartPending: false,
  atMinimum: true,
  trend: null,
};

/** TT 31's trusted sale, open with 2 SOL in it. */
const SALE: MarketSale = {
  number: 31,
  mint: "849cCUWpMxtXhBiBCpUfCg1jV8wcQ8ocoaBWDPvsR4y",
  phase: "open",
  launched: false,
  committed: { usd: null, sol: "2.000000000", lamports: "2000000000" },
  depositors: 3,
  closedAt: null,
  ownerConfirmed: true,
  startingMarketCap: {
    usd: null,
    sol: "50.000000000",
    lamports: "50000000000",
  },
  projected: {
    marketCap: { usd: null, sol: "54.017617999", lamports: "54017617999" },
    tokens: "796036174716",
  },
};

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as MarketRequestError
  );

describe("the market's numbers in the browser", () => {
  test("every live token: one plain GET, which the browser may answer from its own copy", async () => {
    const answer: MarketTokensPayload = {
      readAt: 1_762_810_835,
      solUsd: null,
      chart: "none",
      tokens: [TOKEN],
    };
    const b = bench(() => json(answer));
    expect(await fetchMarketTokens({ fetch: b.fetch })).toEqual(answer);
    // No body, no header, and no cache mode that would go around the five
    // seconds the server lets an answer be kept.
    expect(b.calls).toEqual([
      { path: "/api/market/tokens", init: { method: "GET" } },
    ]);
  });

  test("one token, by its number", async () => {
    const answer: MarketTokenPayload = {
      readAt: 1_762_810_835,
      solUsd: { usd: 163.42, asOf: 1_762_810_830, stale: false },
      chart: "birdeye",
      token: TOKEN,
      sale: null,
      holders: 3,
      pullHistory: [
        {
          number: 1,
          at: 1_762_800_000,
          signature: "5".repeat(88),
          paid: { sol: "1.989697013", lamports: "1989697013" },
          kept: { sol: "0.000000000", lamports: "0" },
          restartPending: false,
        },
      ],
    };
    const b = bench(() => json(answer));
    expect(await fetchMarketToken(12, { fetch: b.fetch })).toEqual(answer);
    expect(b.calls).toEqual([
      { path: "/api/market/tokens/12", init: { method: "GET" } },
    ]);
    await fetchMarketToken(0, { fetch: b.fetch });
    await fetchMarketToken(4_294_967_295, { fetch: b.fetch });
    expect(b.calls.slice(1).map((call) => call.path)).toEqual([
      "/api/market/tokens/0",
      "/api/market/tokens/4294967295",
    ]);
  });

  test("a token whose trusted sale runs: the sale in the token's place, by the same request", async () => {
    const answer: MarketTokenPayload = {
      readAt: 1_762_810_835,
      stale: false,
      solUsd: null,
      chart: "none",
      token: null,
      sale: SALE,
      holders: null,
      pullHistory: null,
    };
    const b = bench(() => json(answer));
    const market = await fetchMarketToken(31, { fetch: b.fetch });
    expect(market).toEqual(answer);
    expect(b.calls).toEqual([
      { path: "/api/market/tokens/31", init: { method: "GET" } },
    ]);
    // What a page tells the two apart by.
    expect(market.token).toBeNull();
    expect(market.sale?.phase).toBe("open");
  });

  test("a sale's participants, by the token's number: one plain GET", async () => {
    const answer: MarketParticipantsPayload = {
      readAt: 1_762_810_835,
      stale: false,
      total: 2,
      participants: [
        {
          party: { tt: 9 },
          amount: { usd: null, sol: "5.000000000", lamports: "5000000000" },
        },
        {
          party: { wallet: "hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t" },
          amount: {
            usd: "163.420",
            sol: "1.000000000",
            lamports: "1000000000",
          },
        },
      ],
    };
    const b = bench(() => json(answer));
    expect(await fetchSaleParticipants(31, { fetch: b.fetch })).toEqual(answer);
    expect(b.calls).toEqual([
      { path: "/api/market/tokens/31/participants", init: { method: "GET" } },
    ]);
    await fetchSaleParticipants(0, { fetch: b.fetch });
    await fetchSaleParticipants(4_294_967_295, { fetch: b.fetch });
    expect(b.calls.slice(1).map((call) => call.path)).toEqual([
      "/api/market/tokens/0/participants",
      "/api/market/tokens/4294967295/participants",
    ]);
    // A sale nobody has deposited into is an answer like any other.
    const empty = bench(() =>
      json({ readAt: 1_762_810_835, total: 0, participants: [] })
    );
    expect(
      (await fetchSaleParticipants(31, { fetch: empty.fetch })).participants
    ).toEqual([]);
  });

  test("what isn't a token number isn't asked for", async () => {
    const b = bench(() => json({ token: TOKEN }));
    for (const ask of [fetchMarketToken, fetchSaleParticipants]) {
      for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 53, 1e21]) {
        const error = await failure(ask(bad, { fetch: b.fetch }));
        expect(error).toBeInstanceOf(MarketRequestError);
        expect(error).toMatchObject({ code: "bad_request", status: 0 });
      }
      for (const bad of ["12", null, undefined]) {
        const error = await failure(
          ask(bad as unknown as number, { fetch: b.fetch })
        );
        expect(error).toMatchObject({ code: "bad_request", status: 0 });
      }
    }
    expect(b.calls).toHaveLength(0);
  });

  test("a refusal throws with the server's code, message and status", async () => {
    const refusals: Array<[number, string, string]> = [
      [404, "not_found", "No token has this number"],
      [503, "unavailable", "Market data isn't available right now"],
      [400, "bad_request", "Name the token by its number"],
    ];
    for (const [status, code, message] of refusals) {
      const b = bench(() => json({ error: { code, message } }, status));
      for (const ask of [fetchMarketToken, fetchSaleParticipants]) {
        const error = await failure(ask(31, { fetch: b.fetch }));
        expect(error).toBeInstanceOf(MarketRequestError);
        expect(error).toMatchObject({ code, message, status });
        expect(error.name).toBe("MarketRequestError");
      }
    }
    // An error that isn't Bench's own: a proxy's page.
    const proxy = bench(() => new Response("<html>", { status: 502 }));
    expect(
      await failure(fetchMarketTokens({ fetch: proxy.fetch }))
    ).toMatchObject({
      code: "request_failed",
      message: "Bench answered 502",
      status: 502,
    });
  });

  test("no answer, or one that can't be read: request_failed", async () => {
    const down = bench(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(
      await failure(fetchMarketTokens({ fetch: down.fetch }))
    ).toMatchObject({
      code: "request_failed",
      message: "Bench didn't answer",
      status: 0,
    });

    const unreadable: Array<() => Response> = [
      () => new Response("<html>", { status: 200 }),
      () => json(null),
      () => json("tokens"),
      () => json({}),
      () => json({ solUsd: null, chart: "none" }),
      () => json({ tokens: "none" }),
      () => json({ token: TOKEN }),
    ];
    for (const answer of unreadable)
      expect(
        await failure(fetchMarketTokens({ fetch: bench(answer).fetch }))
      ).toMatchObject({
        code: "request_failed",
        message: "Bench's answer can't be read",
        status: 0,
      });
    for (const answer of [
      () => json({ tokens: [TOKEN] }),
      () => json({ token: null }),
      () => json({ token: "TT 12" }),
      // Neither a live token nor a sale, and what claims to be both.
      () => json({ token: null, sale: null }),
      () => json({ token: null, sale: "open" }),
      // A list is neither.
      () => json({ sale: [] }),
      () => json({ token: [TOKEN] }),
      () => json({ token: TOKEN, sale: SALE }),
    ])
      expect(
        await failure(fetchMarketToken(12, { fetch: bench(answer).fetch }))
      ).toMatchObject({ code: "request_failed", status: 0 });
    // A token alone is a live token, as it was before a sale had a place.
    expect(
      await fetchMarketToken(12, {
        fetch: bench(() => json({ token: TOKEN })).fetch,
      })
    ).toEqual({ token: TOKEN } as never);
    for (const answer of [
      () => new Response("<html>", { status: 200 }),
      () => json(null),
      () => json({}),
      () => json({ total: 2 }),
      () => json({ participants: "none" }),
      () => json({ participants: { tt: 9 } }),
      () => json({ trades: [] }),
    ])
      expect(
        await failure(fetchSaleParticipants(31, { fetch: bench(answer).fetch }))
      ).toMatchObject({
        code: "request_failed",
        message: "Bench's answer can't be read",
        status: 0,
      });
  });
});

describe("the leaderboard in the browser", () => {
  const ROW: LeaderboardRow = {
    rank: 1,
    wallet: "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a",
    tt: 9,
    value: { usd: "3000.00", sol: "30.000000000", lamports: "30000000000" },
    trustedWith: null,
  };
  const PAGE: LeaderboardPayload = {
    readAt: 1_800_000_000,
    storedSince: null,
    complete: true,
    solUsd: null,
    total: 1,
    rows: [ROW],
  };

  test("a page: one plain GET with its place in the list", async () => {
    const { fetch, calls } = bench(() => json(PAGE));
    expect(
      await fetchLeaderboard({ offset: 25, limit: 25 }, { fetch })
    ).toEqual(PAGE);
    expect(calls).toEqual([
      {
        path: "/api/market/leaderboard?offset=25&limit=25",
        init: { method: "GET" },
      },
    ]);
  });

  test("the ranking's values: one plain GET that names no wallet", async () => {
    const { fetch, calls } = bench(() =>
      json({ readAt: 1_800_000_000, values: ["30000000000", "5"] })
    );
    expect(await fetchLeaderboardValues({ fetch })).toEqual({
      readAt: 1_800_000_000,
      values: ["30000000000", "5"],
    });
    expect(calls).toEqual([
      { path: "/api/market/leaderboard/values", init: { method: "GET" } },
    ]);
  });

  test("an answer that can't be read: request_failed", async () => {
    for (const body of [
      null,
      {},
      { rows: [] },
      { total: 1 },
      { rows: "x", total: 1 },
    ])
      expect(
        await fetchLeaderboard(
          { offset: 0, limit: 25 },
          { fetch: bench(() => json(body)).fetch }
        ).then(
          () => null,
          (error: unknown) => error
        )
      ).toMatchObject({ code: "request_failed" });
    for (const body of [
      {},
      { values: [] },
      { readAt: 1, values: "5" },
      { readAt: 1, values: [5] },
      { readAt: 1, values: ["-5"] },
      { readAt: 1, values: ["1.5"] },
    ])
      expect(
        await fetchLeaderboardValues({
          fetch: bench(() => json(body)).fetch,
        }).then(
          () => null,
          (error: unknown) => error
        )
      ).toMatchObject({ code: "request_failed" });
  });
});

describe("a live token's holders in the browser", () => {
  const WALLET = "hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t";
  const OTHER = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a";
  const LIST: MarketHoldersPayload = {
    readAt: 1_762_810_835,
    stale: false,
    total: 1_234,
    holders: [
      { party: { tt: 9 }, amount: "796036174716" },
      { party: { wallet: WALLET }, amount: "18446744073709551615" },
      { party: { tt: 0 }, amount: "1" },
    ],
  };

  test("the largest holders of a token, by its number: one plain GET, each a number or a wallet with its tokens", async () => {
    const b = bench(() => json(LIST));
    expect(await fetchTokenHolders(12, { fetch: b.fetch })).toEqual(LIST);
    expect(b.calls).toEqual([
      { path: "/api/market/tokens/12/holders", init: { method: "GET" } },
    ]);
    await fetchTokenHolders(0, { fetch: b.fetch });
    await fetchTokenHolders(4_294_967_295, { fetch: b.fetch });
    expect(b.calls.slice(1).map((call) => call.path)).toEqual([
      "/api/market/tokens/0/holders",
      "/api/market/tokens/4294967295/holders",
    ]);
    // A token nobody holds is an answer like any other.
    const empty = bench(() =>
      json({ readAt: 1_762_810_835, stale: false, total: 0, holders: [] })
    );
    expect(await fetchTokenHolders(12, { fetch: empty.fetch })).toEqual({
      readAt: 1_762_810_835,
      stale: false,
      total: 0,
      holders: [],
    });
  });

  test("only what the route answers reaches the page; a stale that isn't true is false", async () => {
    const b = bench(() =>
      json({
        ...LIST,
        stale: "true",
        owner: OTHER,
        holders: [
          { party: { tt: 9 }, amount: "5", name: "Lena", wallet: OTHER },
          { party: { wallet: WALLET }, amount: "4", handle: "lena" },
        ],
      })
    );
    const answer = await fetchTokenHolders(12, { fetch: b.fetch });
    expect(answer).toEqual({
      readAt: LIST.readAt,
      stale: false,
      total: LIST.total,
      holders: [
        { party: { tt: 9 }, amount: "5" },
        { party: { wallet: WALLET }, amount: "4" },
      ],
    });
    expect(JSON.stringify(answer)).not.toMatch(/Lena|lena|7T4Ja/);
    for (const stale of [undefined, 1, "yes", null])
      expect(
        (
          await fetchTokenHolders(12, {
            fetch: bench(() => json({ ...LIST, stale })).fetch,
          })
        ).stale
      ).toBe(false);
    expect(
      (
        await fetchTokenHolders(12, {
          fetch: bench(() => json({ ...LIST, stale: true })).fetch,
        })
      ).stale
    ).toBe(true);
  });

  test("what isn't a token number isn't asked for", async () => {
    const b = bench(() => json(LIST));
    for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 53, 1e21, "12", null]) {
      const error = await failure(
        fetchTokenHolders(bad as number, { fetch: b.fetch })
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code: "bad_request", status: 0 });
    }
    expect(b.calls).toHaveLength(0);
  });

  test("a refusal throws with the server's code, message and status", async () => {
    for (const [status, code, message] of [
      [404, "not_found", "No live token has this number"],
      [503, "unavailable", "The holders can't be read right now"],
      [400, "bad_request", "Name the token by its number"],
    ] as const) {
      const b = bench(() => json({ error: { code, message } }, status));
      const error = await failure(fetchTokenHolders(31, { fetch: b.fetch }));
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code, message, status });
    }
    const down = bench(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(
      await failure(fetchTokenHolders(12, { fetch: down.fetch }))
    ).toMatchObject({ code: "request_failed", status: 0 });
  });

  test("an answer that isn't such a list is no list: one holder that can't be read makes the whole answer unreadable", async () => {
    const holder = (one: unknown) => ({
      ...LIST,
      holders: [LIST.holders[0], one],
    });
    const unreadable: unknown[] = [
      null,
      "holders",
      [],
      {},
      { readAt: 1, total: 1 },
      { readAt: 1, holders: [] },
      { total: 0, holders: [] },
      { readAt: "1", total: 0, holders: [] },
      { ...LIST, total: -1 },
      { ...LIST, total: 1.5 },
      { ...LIST, total: "1234" },
      { ...LIST, holders: "none" },
      { ...LIST, holders: { tt: 9 } },
      // Holders that aren't holders.
      holder(null),
      holder("TT 9"),
      holder([]),
      holder({ party: { tt: 9 } }),
      holder({ party: { tt: 9 }, amount: 5 }),
      holder({ party: { tt: 9 }, amount: "1.5" }),
      holder({ party: { tt: 9 }, amount: "-1" }),
      holder({ party: { tt: 9 }, amount: "" }),
      holder({ party: { tt: 9 }, amount: "1e9" }),
      holder({ party: { tt: 9 }, amount: " 5" }),
      holder({ party: { tt: 9 }, amount: "1".repeat(21) }),
      // Parties that aren't one of the two.
      holder({ amount: "5" }),
      holder({ party: null, amount: "5" }),
      holder({ party: "TT 9", amount: "5" }),
      holder({ party: {}, amount: "5" }),
      holder({ party: { tt: -1 }, amount: "5" }),
      holder({ party: { tt: 1.5 }, amount: "5" }),
      holder({ party: { tt: "9" }, amount: "5" }),
      holder({ party: { tt: null }, amount: "5" }),
      holder({ party: { wallet: "" }, amount: "5" }),
      holder({ party: { wallet: "7T4J…Vn7a" }, amount: "5" }),
      holder({ party: { wallet: `${WALLET}0` }, amount: "5" }),
      holder({ party: { wallet: 12 }, amount: "5" }),
      // A number never comes with its wallet, nor with anything else.
      holder({ party: { tt: 9, wallet: WALLET }, amount: "5" }),
      holder({ party: { tt: 9, name: "Lena" }, amount: "5" }),
      holder({ party: { wallet: WALLET, handle: "lena" }, amount: "5" }),
    ];
    for (const answer of unreadable)
      expect([
        answer,
        await failure(
          fetchTokenHolders(12, { fetch: bench(() => json(answer)).fetch })
        ),
      ]).toMatchObject([
        answer,
        {
          code: "request_failed",
          message: "Bench's answer can't be read",
          status: 0,
        },
      ]);
    expect(
      await failure(
        fetchTokenHolders(12, {
          fetch: bench(() => new Response("<html>", { status: 200 })).fetch,
        })
      )
    ).toMatchObject({ code: "request_failed", status: 0 });
  });
});

describe("a live token's connections in the browser", () => {
  const LIST: MarketConnectionsPayload = {
    readAt: 1_762_810_835,
    total: 2_345,
    numbers: [0, 3, 9, 41, 4_294_967_295],
  };

  test("who a token's owner is connected with, by its number: one plain GET, their token numbers and how many there are in all", async () => {
    const b = bench(() => json(LIST));
    expect(await fetchTokenConnections(12, { fetch: b.fetch })).toEqual(LIST);
    expect(b.calls).toEqual([
      { path: "/api/market/tokens/12/connections", init: { method: "GET" } },
    ]);
    await fetchTokenConnections(0, { fetch: b.fetch });
    await fetchTokenConnections(4_294_967_295, { fetch: b.fetch });
    expect(b.calls.slice(1).map((call) => call.path)).toEqual([
      "/api/market/tokens/0/connections",
      "/api/market/tokens/4294967295/connections",
    ]);
    // An owner without connections is an answer like any other, and so is
    // a list as long as its total.
    for (const answer of [
      { readAt: 1_762_810_835, total: 0, numbers: [] },
      { readAt: 1_762_810_835, total: 3, numbers: [3, 9, 41] },
      {
        readAt: 1_762_810_835,
        total: 2_000,
        numbers: [...Array(2_000).keys()],
      },
    ])
      expect(
        await fetchTokenConnections(12, {
          fetch: bench(() => json(answer)).fetch,
        })
      ).toEqual(answer);
  });

  test("only the numbers, their count and the time reach the page: nothing else of the answer", async () => {
    const answer = await fetchTokenConnections(12, {
      fetch: bench(() =>
        json({
          ...LIST,
          owner: "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a",
          names: { 3: "Lena" },
          stale: true,
        })
      ).fetch,
    });
    expect(answer).toEqual(LIST);
    expect(Object.keys(answer).sort()).toEqual(["numbers", "readAt", "total"]);
    expect(JSON.stringify(answer)).not.toMatch(/Lena|7T4Ja|stale/);
  });

  test("what isn't a token number isn't asked for", async () => {
    const b = bench(() => json(LIST));
    for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 53, 1e21, "12", null]) {
      const error = await failure(
        fetchTokenConnections(bad as number, { fetch: b.fetch })
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code: "bad_request", status: 0 });
    }
    expect(b.calls).toHaveLength(0);
  });

  test("a refusal throws with the server's code, message and status", async () => {
    for (const [status, code, message] of [
      [
        404,
        "not_found",
        "No live token with a confirmed owner has this number",
      ],
      [503, "unavailable", "The connections can't be read right now"],
      [400, "bad_request", "Name the token by its number"],
    ] as const) {
      const b = bench(() => json({ error: { code, message } }, status));
      const error = await failure(
        fetchTokenConnections(13, { fetch: b.fetch })
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code, message, status });
    }
    const down = bench(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(
      await failure(fetchTokenConnections(12, { fetch: down.fetch }))
    ).toMatchObject({ code: "request_failed", status: 0 });
  });

  test("an answer that isn't such a list is no list: one number that can't be read makes the whole answer unreadable", async () => {
    const numbers = (list: unknown) => ({ ...LIST, numbers: list });
    const unreadable: unknown[] = [
      null,
      "numbers",
      [],
      {},
      { readAt: 1, total: 1 },
      { readAt: 1, numbers: [] },
      { total: 0, numbers: [] },
      { ...LIST, readAt: "1762810835" },
      { ...LIST, readAt: null },
      { ...LIST, total: -1 },
      { ...LIST, total: 1.5 },
      { ...LIST, total: "2345" },
      { ...LIST, total: null },
      { ...LIST, total: 2 ** 53 },
      numbers("0,3,9"),
      numbers({ 0: 3 }),
      numbers(null),
      // Numbers that aren't token numbers.
      numbers([3, -1]),
      numbers([3, 1.5]),
      numbers([3, "9"]),
      numbers([3, null]),
      numbers([3, 2 ** 53]),
      numbers([3, 1e21]),
      numbers([3, true]),
      numbers([3, [9]]),
      numbers([3, { tt: 9 }]),
      numbers([3, { tt: 9, name: "Lena" }]),
      // Out of order, or one number twice.
      numbers([9, 3]),
      numbers([3, 3]),
      numbers([3, 9, 9, 41]),
      numbers([41, 9, 3]),
      // More numbers than connections.
      { readAt: 1_762_810_835, total: 2, numbers: [3, 9, 41] },
      { readAt: 1_762_810_835, total: 0, numbers: [3] },
    ];
    for (const answer of unreadable)
      expect([
        answer,
        await failure(
          fetchTokenConnections(12, { fetch: bench(() => json(answer)).fetch })
        ),
      ]).toMatchObject([
        answer,
        {
          code: "request_failed",
          message: "Bench's answer can't be read",
          status: 0,
        },
      ]);
    expect(
      await failure(
        fetchTokenConnections(12, {
          fetch: bench(() => new Response("<html>", { status: 200 })).fetch,
        })
      )
    ).toMatchObject({ code: "request_failed", status: 0 });
  });
});

describe("SOL's price by the hour in the browser", () => {
  /** 2026-11-18 12:00 UTC, in unix seconds. */
  const NOW_HOUR = 1_795_003_200;
  const H = 3_600;
  const ago = (n: number) => NOW_HOUR - n * H;
  const HOURS: SolUsdHoursPayload = {
    hours: [
      { at: ago(5), usd: 151.25 },
      { at: ago(1), usd: 152 },
    ],
    complete: false,
  };
  /** Bench's server answering each request with the hours named that are at least `over` hours back. */
  const server = (over = 1, complete = true) =>
    bench((call) => {
      const named = new URL(call.path, "http://bench").searchParams
        .get("at")!
        .split(",")
        .map(Number);
      return json({
        hours: named
          .filter((hour) => hour <= ago(over))
          .map((at) => ({ at, usd: 150 + (NOW_HOUR - at) / H })),
        complete,
      });
    });

  test("the hours, oldest first, in one plain GET: the hours named that have a price, and whether that is all", async () => {
    const b = bench(() => json(HOURS));
    expect(
      await fetchSolUsdHours([ago(5), ago(1), ago(0)], { fetch: b.fetch })
    ).toEqual(HOURS);
    expect(b.calls).toEqual([
      {
        path: `/api/market/sol-usd/hours?at=${ago(5)},${ago(1)},${ago(0)}`,
        init: { method: "GET" },
      },
    ]);
  });

  test("more than 200 hours: several requests at once, 200 at the most each, put back together; complete only if every one is", async () => {
    const hours = Array.from({ length: 450 }, (_, i) => ago(450 - i));
    const b = server();
    const answer = await fetchSolUsdHours(hours, { fetch: b.fetch });
    expect(b.calls.map((call) => call.path)).toEqual([
      `/api/market/sol-usd/hours?at=${hours.slice(0, 200).join(",")}`,
      `/api/market/sol-usd/hours?at=${hours.slice(200, 400).join(",")}`,
      `/api/market/sol-usd/hours?at=${hours.slice(400).join(",")}`,
    ]);
    expect(answer.complete).toBe(true);
    expect(answer.hours.map((hour) => hour.at)).toEqual(hours);
    let calls = 0;
    const partly = bench(() => json({ hours: [], complete: ++calls !== 2 }));
    expect(
      (await fetchSolUsdHours(hours, { fetch: partly.fetch })).complete
    ).toBe(false);
  });

  test("no hours: none, complete, and nobody asked; what isn't a list of hours, oldest first, each once, isn't asked for", async () => {
    const b = server();
    expect(await fetchSolUsdHours([], { fetch: b.fetch })).toEqual({
      hours: [],
      complete: true,
    });
    for (const bad of [
      [ago(1), ago(2)],
      [ago(1), ago(1)],
      [ago(1) + 1],
      [0],
      [-H],
      [NaN],
      [`${ago(1)}`],
      [null],
      "3600",
      null,
    ]) {
      const error = await failure(
        fetchSolUsdHours(bad as unknown as number[], { fetch: b.fetch })
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code: "bad_request", status: 0 });
    }
    expect(b.calls).toHaveLength(0);
  });

  test("a refusal throws with the server's code, message and status", async () => {
    for (const [status, code, message] of [
      [400, "bad_request", "An hour that hasn't begun"],
      [503, "unavailable", "SOL's past prices can't be read right now"],
    ] as const) {
      const b = bench(() => json({ error: { code, message } }, status));
      expect(
        await failure(fetchSolUsdHours([ago(1)], { fetch: b.fetch }))
      ).toMatchObject({ code, message, status });
    }
    const down = bench(() => {
      throw new TypeError("Failed to fetch");
    });
    expect(
      await failure(fetchSolUsdHours([ago(1)], { fetch: down.fetch }))
    ).toMatchObject({ code: "request_failed", status: 0 });
  });

  test("only the hours and whether that is all reach the page: nothing else of the answer", async () => {
    const answer = await fetchSolUsdHours([ago(5), ago(1)], {
      fetch: bench(() =>
        json({
          hours: HOURS.hours.map((hour) => ({ ...hour, source: "birdeye" })),
          complete: false,
          key: "secret",
        })
      ).fetch,
    });
    expect(answer).toEqual(HOURS);
    expect(Object.keys(answer).sort()).toEqual(["complete", "hours"]);
    expect(Object.keys(answer.hours[0]).sort()).toEqual(["at", "usd"]);
    expect(JSON.stringify(answer)).not.toMatch(/secret|birdeye/);
  });

  test("an answer that isn't such a list is no list: one hour that can't be read makes the whole answer unreadable", async () => {
    const hours = (list: unknown) => ({ hours: list, complete: true });
    const unreadable: unknown[] = [
      null,
      [],
      "hours",
      {},
      { hours: [] },
      { complete: true },
      { hours: [], complete: "true" },
      { hours: [], complete: null },
      hours(null),
      hours({ 0: { at: ago(1), usd: 152 } }),
      // An hour not asked for.
      hours([{ at: ago(9), usd: 152 }]),
      hours([{ at: `${ago(1)}`, usd: 152 }]),
      // A price that isn't one.
      hours([{ at: ago(1), usd: 0 }]),
      hours([{ at: ago(1), usd: -152 }]),
      hours([{ at: ago(1), usd: "152" }]),
      hours([{ at: ago(1), usd: null }]),
      hours([{ at: ago(1) }]),
      hours([null]),
      hours([[ago(1), 152]]),
      // Out of order, or one hour twice.
      hours([
        { at: ago(1), usd: 152 },
        { at: ago(5), usd: 151 },
      ]),
      hours([
        { at: ago(1), usd: 152 },
        { at: ago(1), usd: 152 },
      ]),
    ];
    for (const answer of unreadable)
      expect([
        answer,
        await failure(
          fetchSolUsdHours([ago(5), ago(1)], {
            fetch: bench(() => json(answer)).fetch,
          })
        ),
      ]).toMatchObject([
        answer,
        {
          code: "request_failed",
          message: "Bench's answer can't be read",
          status: 0,
        },
      ]);
    // Too large to be a number: JSON reads it as Infinity.
    expect(
      await failure(
        fetchSolUsdHours([ago(1)], {
          fetch: bench(
            () =>
              new Response(
                `{"hours":[{"at":${ago(1)},"usd":1e999}],"complete":true}`
              )
          ).fetch,
        })
      )
    ).toMatchObject({ code: "request_failed", status: 0 });
  });
});
