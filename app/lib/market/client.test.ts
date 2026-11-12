import { describe, expect, test } from "bun:test";
import {
  fetchMarketToken,
  fetchMarketTokens,
  MarketRequestError,
  type FetchLike,
} from "./client";
import type {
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

  test("what isn't a token number isn't asked for", async () => {
    const b = bench(() => json({ token: TOKEN }));
    for (const bad of [-1, 1.5, NaN, Infinity, 2 ** 53, 1e21]) {
      const error = await failure(fetchMarketToken(bad, { fetch: b.fetch }));
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code: "bad_request", status: 0 });
    }
    for (const bad of ["12", null, undefined]) {
      const error = await failure(
        fetchMarketToken(bad as unknown as number, { fetch: b.fetch })
      );
      expect(error).toMatchObject({ code: "bad_request", status: 0 });
    }
    expect(b.calls).toHaveLength(0);
  });

  test("a refusal throws with the server's code, message and status", async () => {
    const refusals: Array<[number, string, string]> = [
      [404, "not_found", "No live token has this number"],
      [503, "unavailable", "Market data isn't available right now"],
      [400, "bad_request", "Name the token by its number"],
    ];
    for (const [status, code, message] of refusals) {
      const b = bench(() => json({ error: { code, message } }, status));
      const error = await failure(fetchMarketToken(31, { fetch: b.fetch }));
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code, message, status });
      expect(error.name).toBe("MarketRequestError");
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
    ])
      expect(
        await failure(fetchMarketToken(12, { fetch: bench(answer).fetch }))
      ).toMatchObject({ code: "request_failed", status: 0 });
  });
});
