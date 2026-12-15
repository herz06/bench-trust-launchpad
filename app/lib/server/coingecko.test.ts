import "./test-env";
import { describe, expect, spyOn, test } from "bun:test";
import {
  askCoinGecko,
  COINGECKO_ONCHAIN_URL,
  COINGECKO_TIMEOUT_MS,
  COINGECKO_URL,
  failsEveryRequest,
  type CoinGeckoFailure,
} from "./coingecko";

/**
 * One request to CoinGecko, as every source of Bench's that asks it sends
 * it: the key in its header and nowhere else, and a failure as a code. What
 * each source makes of an answer is in its own tests.
 */

const KEY = "coingecko-secret-test-key";
const URL_ASKED = `${COINGECKO_URL}/ping`;

/** `fetch` that answers with what `answer` gives, or throws what it throws. */
const fetching = (answer: () => Response | Promise<Response>) =>
  (async () => answer()) as unknown as typeof fetch;

describe("askCoinGecko", () => {
  test("a GET with the key in its header, ten seconds to answer, never kept and never followed elsewhere; the answer's body", async () => {
    expect(COINGECKO_TIMEOUT_MS).toBe(10_000);
    expect(COINGECKO_URL).toBe("https://pro-api.coingecko.com/api/v3");
    expect(COINGECKO_ONCHAIN_URL).toBe(`${COINGECKO_URL}/onchain`);
    const timeout = spyOn(AbortSignal, "timeout");
    try {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const answer = await askCoinGecko(URL_ASKED, KEY, (async (
        input: string | URL | Request,
        init?: RequestInit
      ) => {
        calls.push({ url: String(input), init });
        return Response.json({ gecko_says: "(V3) To the Moon!" });
      }) as typeof fetch);
      expect(answer).toEqual({ body: { gecko_says: "(V3) To the Moon!" } });
      expect(calls).toHaveLength(1);
      const [{ url, init }] = calls;
      expect(url).toBe(URL_ASKED);
      expect(init?.headers).toEqual({
        "x-cg-pro-api-key": KEY,
        accept: "application/json",
      });
      expect(init?.method).toBeUndefined();
      expect(init?.body).toBeUndefined();
      expect(init?.cache).toBe("no-store");
      expect(init?.redirect).toBe("error");
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect(timeout.mock.calls).toEqual([[10_000]]);
    } finally {
      timeout.mockRestore();
    }
  });

  test("whatever goes wrong is a code, and what was said about it is dropped", async () => {
    const cases: Array<[() => Response | Promise<Response>, string]> = [
      [() => Response.json({ error: KEY }, { status: 401 }), "http_401"],
      [() => new Response(`<html>${KEY}</html>`, { status: 404 }), "http_404"],
      [() => Response.json({}, { status: 429 }), "http_429"],
      [() => new Response("Bad gateway", { status: 502 }), "http_502"],
      [() => new Response(`<html>${KEY}</html>`), "bad_answer"],
      [() => new Response(""), "bad_answer"],
      [
        () => {
          throw new DOMException(`timed out (${KEY})`, "TimeoutError");
        },
        "timeout",
      ],
      [
        () => {
          throw new TypeError(`fetch failed: ${KEY}`);
        },
        "unreachable",
      ],
    ];
    for (const [answer, code] of cases)
      expect(await askCoinGecko(URL_ASKED, KEY, fetching(answer))).toBe(
        code as CoinGeckoFailure
      );
  });

  test("a refused answer is let go unread: its connection is free again", async () => {
    let cancelled = 0;
    const refused = {
      ok: false,
      status: 429,
      body: {
        cancel: async () => {
          cancelled += 1;
          throw new Error("already closed");
        },
      },
    } as unknown as Response;
    expect(
      await askCoinGecko(
        URL_ASKED,
        KEY,
        fetching(() => refused)
      )
    ).toBe("http_429");
    expect(cancelled).toBe(1);
  });
});

test("which failures are CoinGecko's own or the way there's, and which are what was asked for's", () => {
  for (const failure of [
    "timeout",
    "unreachable",
    "http_401",
    "http_403",
    "http_408",
    "http_429",
    "http_500",
    "http_503",
    "http_599",
  ] as const)
    expect(failsEveryRequest(failure)).toBe(true);
  for (const failure of [
    "bad_answer",
    "http_400",
    "http_404",
    "http_422",
  ] as const)
    expect(failsEveryRequest(failure)).toBe(false);
});
