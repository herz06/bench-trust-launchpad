import { describe, expect, test } from "bun:test";
import {
  fetchLeaderboard,
  fetchLeaderboardValues,
  fetchMarketToken,
  fetchMarketTokens,
  fetchSaleParticipants,
  MarketRequestError,
  type FetchLike,
} from "./client";
import type {
  LeaderboardPayload,
  LeaderboardRow,
  MarketParticipantsPayload,
  MarketSale,
  MarketToken,
  MarketTokenPayload,
  MarketTokensPayload,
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
