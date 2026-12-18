import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { SOL_USD_HOURS_MAX_ASKED } from "../market/hour-rates";
import type { SolUsdHour, SolUsdHoursPayload } from "../market/types";
import { MARKET_MAX_AGE_SECONDS } from "./market-handlers";
import {
  handleSolUsdHours,
  hoursNamed,
  type SolUsdHoursDependencies,
} from "./sol-usd-hours-handlers";

/** The hour the tests are in, 2026-11-18 12:00 UTC, in unix seconds. */
const NOW_HOUR = 1_795_003_200;
const H = 3_600;
/** Half past it, in milliseconds. */
const NOW = NOW_HOUR * 1000 + 30 * 60_000;
/** The hour `n` hours before the tests' hour (−1: the one after it). */
const ago = (n: number) => NOW_HOUR - n * H;
/** SOL's price over the hour `n` hours before the tests' hour, as the fake server keeps it. */
const usd = (n: number) => 150 + n;

let asked: number[][];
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

/** The server's prices: those of the hours that are over, and never complete. */
function deps(
  overrides: Partial<SolUsdHoursDependencies> = {}
): SolUsdHoursDependencies {
  return {
    prices: (hours) => {
      asked.push([...hours]);
      return {
        hours: hours
          .filter((hour) => hour <= ago(1))
          .map((at) => ({ at, usd: usd((NOW_HOUR - at) / H) })),
        complete: false,
      };
    },
    now: () => NOW,
    ...overrides,
  };
}
/** An answer's body: the hours, or what went wrong. */
const body = async (response: Response) =>
  (await response.json()) as Partial<SolUsdHoursPayload> & {
    error?: { code: string; message: string };
  };

describe("GET /api/market/sol-usd/hours", () => {
  test("the hours named that have a price, oldest first, and whether that is all; kept five seconds", async () => {
    const response = await handleSolUsdHours(
      `${ago(3)},${ago(1)},${ago(0)}`,
      deps()
    );
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      hours: [
        { at: ago(3), usd: usd(3) },
        { at: ago(1), usd: usd(1) },
      ],
      complete: false,
    });
    expect(asked).toEqual([[ago(3), ago(1), ago(0)]]);
    expect(MARKET_MAX_AGE_SECONDS).toBe(5);
    expect(response.headers.get("cache-control")).toBe(
      `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`
    );
    // Complete as the server's prices say it; none at all is an answer too.
    const none = await handleSolUsdHours(
      `${ago(1)}`,
      deps({ prices: () => ({ hours: [], complete: true }) })
    );
    expect(none.status).toBe(200);
    expect(await body(none)).toEqual({ hours: [], complete: true });
  });

  test("the current hour, the next and any older one may be named", async () => {
    for (const at of [
      `${ago(0)}`,
      `${ago(-1)}`,
      `${ago(2)},${ago(-1)}`,
      `${ago(100_000)}`,
      "3600",
    ]) {
      const response = await handleSolUsdHours(at, deps());
      expect(response.status).toBe(200);
    }
    expect(asked).toHaveLength(5);
  });

  test("what isn't a list of hours, oldest first, each once: 400, not kept, and nothing is read", async () => {
    const LIST = "Not a list of hours";
    const bad: Array<[string | null, string]> = [
      [null, "Name the hours"],
      ["", "Name the hours"],
      ["abc", LIST],
      [`${ago(1)},`, LIST],
      [`,${ago(1)}`, LIST],
      [`${ago(2)},,${ago(1)}`, LIST],
      [`0${ago(1)}`, LIST],
      ["0", LIST],
      [`-${ago(1)}`, LIST],
      [`+${ago(1)}`, LIST],
      [`${ago(1)}.0`, LIST],
      [`${ago(1)} `, LIST],
      [` ${ago(1)}`, LIST],
      [`${ago(2)} ,${ago(1)}`, LIST],
      [`${ago(2)};${ago(1)}`, LIST],
      [`[${ago(1)}]`, LIST],
      ["1e9", LIST],
      ["0x6AFC2800", LIST],
      ["1".repeat(13), LIST],
      // Not a whole hour.
      [`${ago(1) + 1}`, LIST],
      [`${ago(2)},${ago(1) + 1_800}`, LIST],
      // Newest first, and twice.
      [`${ago(1)},${ago(2)}`, LIST],
      [`${ago(1)},${ago(1)}`, LIST],
      // After the hour that follows the current one.
      [`${ago(-2)}`, "An hour that hasn't begun"],
      [`${ago(1)},${ago(-2)}`, "An hour that hasn't begun"],
      ["999999993600", "An hour that hasn't begun"],
    ];
    for (const [at, message] of bad) {
      const response = await handleSolUsdHours(at, deps());
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await body(response)).toEqual({
        error: { code: "bad_request", message },
      });
    }
    expect(asked).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("200 hours at a time, and no more", async () => {
    expect(SOL_USD_HOURS_MAX_ASKED).toBe(200);
    const hours = Array.from({ length: 201 }, (_, i) => ago(201 - i));
    expect(
      (await handleSolUsdHours(hours.slice(1).join(","), deps())).status
    ).toBe(200);
    const response = await handleSolUsdHours(hours.join(","), deps());
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({
      error: { code: "bad_request", message: "At most 200 hours at a time" },
    });
    expect(asked).toHaveLength(1);
    expect(asked[0]).toHaveLength(200);
  });

  test("which hour is the latest goes by the server's clock: the one after the current one", () => {
    // 12:59:59.999: the current hour is 12, the next 13.
    const before = (NOW_HOUR + H) * 1000 - 1;
    expect(hoursNamed(`${ago(-1)}`, before)).toEqual([ago(-1)]);
    expect(hoursNamed(`${ago(-2)}`, before)).toBe("An hour that hasn't begun");
    // 13:00: 14 is the next one.
    expect(hoursNamed(`${ago(-2)}`, before + 1)).toEqual([ago(-2)]);
  });

  test("what the server's prices give is checked again: the hours named, once, in order, with a price, and nothing else of them", async () => {
    const response = await handleSolUsdHours(
      `${ago(3)},${ago(2)},${ago(1)}`,
      deps({
        prices: () => ({
          hours: [
            { at: ago(3), usd: usd(3), key: "secret" },
            // Not named.
            { at: ago(9), usd: usd(9) },
            // Twice.
            { at: ago(3), usd: 999 },
            { at: ago(2), usd: 0 },
            { at: ago(2), usd: -1 },
            { at: ago(2), usd: NaN },
            { at: ago(2), usd: Infinity },
            { at: ago(2), usd: "152" },
            { at: `${ago(2)}`, usd: usd(2) },
            null,
            { at: ago(1), usd: usd(1) },
            // Out of order.
            { at: ago(2), usd: usd(2) },
          ] as unknown as SolUsdHour[],
          complete: "yes" as unknown as boolean,
        }),
      })
    );
    const text = await response.clone().text();
    expect(text).not.toContain("secret");
    expect(await body(response)).toEqual({
      hours: [
        { at: ago(3), usd: usd(3) },
        { at: ago(1), usd: usd(1) },
      ],
      complete: false,
    });
    for (const odd of [null, {}, { hours: "all", complete: true }])
      expect(
        await body(
          await handleSolUsdHours(
            `${ago(1)}`,
            deps({ prices: () => odd as unknown as SolUsdHoursPayload })
          )
        )
      ).toEqual({ hours: [], complete: odd !== null && "complete" in odd });
  });

  test("should the server's prices throw all the same: 503, not kept, and one fixed line", async () => {
    const response = await handleSolUsdHours(
      `${ago(1)}`,
      deps({
        prices: () => {
          throw new Error("https://rpc.example.com/?api-key=secret-test-key");
        },
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await body(response)).toEqual({
      error: {
        code: "unavailable",
        message: "SOL's past prices can't be read right now",
      },
    });
    expect(errors).toEqual(["[market] sol-usd-hours failed"]);
  });
});

describe("GET /api/market/sol-usd/hours, on this server's settings", () => {
  test("no CoinGecko key in the tests: no prices, every answer complete, and nobody asked; the hours are the first `at`", async () => {
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
      throw new Error("The route fetched something");
    }) as unknown as typeof fetch);
    try {
      const { GET } = await import("@/app/api/market/sol-usd/hours/route");
      const hour = Math.floor(Date.now() / 3_600_000) * H - 2 * H;
      const url = "http://localhost:3002/api/market/sol-usd/hours";
      const response = await GET(new Request(`${url}?at=${hour - H},${hour}`));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe(
        `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`
      );
      expect(await response.json()).toEqual({ hours: [], complete: true });
      // The comma written out is a comma; a second `at` isn't read.
      for (const query of [`?at=${hour - H}%2C${hour}`, `?at=${hour}&at=junk`])
        expect((await GET(new Request(`${url}${query}`))).status).toBe(200);
      for (const query of [
        `?at=junk&at=${hour}`,
        "",
        "?at",
        `?hours=${hour}`,
      ]) {
        const refused = await GET(new Request(`${url}${query}`));
        expect(refused.status).toBe(400);
        expect(
          ((await refused.json()) as { error: { code: string } }).error.code
        ).toBe("bad_request");
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
