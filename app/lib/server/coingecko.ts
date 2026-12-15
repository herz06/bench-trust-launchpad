import "server-only";

/**
 * One request to CoinGecko's API, with the key of Bench's plan
 * (COINGECKO_API_KEY). Its on-chain part is GeckoTerminal's data. Asked with
 * it: the live tokens' trends (market-trends.ts), whether GeckoTerminal has
 * a new pool's first candle (first-candles.ts), and SOL's price by the hour
 * (coingecko-hours.ts). The SOL/USD rate has a request of its own
 * (sol-usd.ts).
 *
 * The key goes into the request's header and nowhere else, and a failure is
 * a code: what CoinGecko or the network said about it is dropped here, since
 * it could repeat the key.
 */

/** CoinGecko's API, for the keys of its paid plans. */
export const COINGECKO_URL = "https://pro-api.coingecko.com/api/v3";
/** Its on-chain part, where the same keys reach GeckoTerminal's figures. */
export const COINGECKO_ONCHAIN_URL = `${COINGECKO_URL}/onchain`;
/** How long CoinGecko gets to answer one request. */
export const COINGECKO_TIMEOUT_MS = 10_000;

/** Why a request brought nothing. Fixed words and a status: nothing of the request or the answer. */
export type CoinGeckoFailure =
  "timeout" | "unreachable" | `http_${number}` | "bad_answer";

/**
 * Whether a failure is CoinGecko's own or the way there's, rather than what
 * was asked for's: the next request would fail as well. A refused key (401),
 * refused access (403, CoinGecko's firewall), a request CoinGecko found too
 * slow (408) and too many requests (429) fail every request alike, and so
 * most likely do a status from 500, no answer in time, and no connection.
 */
export const failsEveryRequest = (failure: CoinGeckoFailure): boolean =>
  failure === "timeout" ||
  failure === "unreachable" ||
  failure === "http_401" ||
  failure === "http_403" ||
  failure === "http_408" ||
  failure === "http_429" ||
  /^http_5[0-9]{2}$/.test(failure);

/** Whether `error` is the request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** One request to CoinGecko: its answer's body, or why there is none. Never throws. */
export async function askCoinGecko(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<{ body: unknown } | CoinGeckoFailure> {
  try {
    const response = await fetchImpl(url, {
      headers: {
        "x-cg-pro-api-key": apiKey,
        accept: "application/json",
      },
      signal: AbortSignal.timeout(COINGECKO_TIMEOUT_MS),
      cache: "no-store",
      // A redirect would carry the key to wherever it points.
      redirect: "error",
    });
    if (!response.ok) {
      // Unread, the answer would keep its connection busy.
      void response.body?.cancel().catch(() => {});
      return `http_${response.status}`;
    }
    return { body: await response.json() };
  } catch (error) {
    if (timedOut(error)) return "timeout";
    // No answer at all, or one that isn't JSON.
    return error instanceof SyntaxError ? "bad_answer" : "unreachable";
  }
}
