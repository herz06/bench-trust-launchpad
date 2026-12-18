import "server-only";
import { HOUR_SECONDS, hourOf } from "../market/hour-rates";
import type { BirdeyeGate } from "./birdeye-gate";
import { isSolUsd } from "./sol-usd";
import type { HoursFailure, HoursSource } from "./sol-usd-hours";

/**
 * SOL's price by the hour from Birdeye's API, for the server's store of them
 * (sol-usd-hours.ts) where MARKET_DATA_SOURCE is `birdeye`. Until 2026-12-14
 * every server asked Birdeye for them.
 *
 * - **The request:** `GET /defi/history_price?address=<wrapped SOL>&
 *   address_type=token&type=1H&time_from=<s>&time_to=<s>`, Birdeye's price
 *   of SOL every hour. A point counts for the hour its time falls in, and an
 *   hour has one price: that of its earliest point. Birdeye's points were
 *   seen on whole hours on 2026-11-18: each stamped at its hour's start, all
 *   720 for a 30-day request. The price is the one at the hour's end.
 * - **Through the server's one way to Birdeye** (birdeye-gate.ts): one
 *   request at a time and 1.1 seconds apart, as its free plan allows.
 * - **What isn't a price is none:** a point without a whole time above 0,
 *   or with a price outside $0.01 to $1,000,000 a SOL (sol-usd.ts), or in
 *   an hour the request didn't ask for, is left out.
 * - **The key goes into the request's header and nowhere else.** What
 *   Birdeye or the network said about a failure is dropped here, since it
 *   could repeat the key.
 */

/** Wrapped SOL's mint: Birdeye prices SOL under it. */
const SOL_MINT = "So11111111111111111111111111111111111111112";

/** Birdeye's price history of one token, here SOL. */
export const BIRDEYE_HISTORY_PRICE_URL =
  "https://public-api.birdeye.so/defi/history_price";

/** How long Birdeye gets to answer one request. */
export const BIRDEYE_TIMEOUT_MS = 10_000;

/**
 * Whether a failure is Birdeye's own or the way there's. A refused key (401)
 * or too many requests (429) fail every request alike, and so most likely do
 * a status from 500, no answer in time, and no connection.
 */
const failsEveryRequest = (failure: HoursFailure): boolean =>
  failure === "timeout" ||
  failure === "unreachable" ||
  failure === "http_401" ||
  failure === "http_429" ||
  /^http_5[0-9]{2}$/.test(failure);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The prices of a good answer, by hour, for the hours `from` to `to`:
 * `{ success: true, data: { items: [{ unixTime, value }, …] } }`. A point
 * counts for the hour its time falls in, and the earliest point of an hour
 * is its price; what isn't a price is left out.
 */
function pricesOf(
  body: unknown,
  from: number,
  to: number
): Map<number, number> | "bad_answer" {
  if (
    !isRecord(body) ||
    body.success !== true ||
    !isRecord(body.data) ||
    !Array.isArray(body.data.items)
  )
    return "bad_answer";
  /** By hour: its earliest point so far. */
  const earliest = new Map<number, { time: number; usd: number }>();
  for (const item of body.data.items) {
    if (!isRecord(item)) continue;
    const time = item.unixTime;
    const usd = item.value;
    if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0)
      continue;
    if (!isSolUsd(usd)) continue;
    const hour = hourOf(time);
    if (hour < from || hour > to) continue;
    const before = earliest.get(hour);
    if (!before || time < before.time) earliest.set(hour, { time, usd });
  }
  return new Map([...earliest].map(([hour, point]) => [hour, point.usd]));
}

/** Whether `error` is the request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** One request to Birdeye: its answer's body, or why there is none. Never throws. */
async function askBirdeye(
  url: string,
  apiKey: string,
  fetchImpl: typeof fetch
): Promise<{ body: unknown } | HoursFailure> {
  try {
    const response = await fetchImpl(url, {
      headers: {
        "X-API-KEY": apiKey,
        "x-chain": "solana",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(BIRDEYE_TIMEOUT_MS),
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

/**
 * SOL's hourly prices from Birdeye. `apiKey` is Birdeye's (BIRDEYE_API_KEY);
 * empty, there is no source.
 */
export function createBirdeyeHours(options: {
  apiKey: string;
  /** The server's one way to Birdeye (birdeye-gate.ts). */
  gate: BirdeyeGate;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
}): HoursSource | null {
  const { apiKey, gate } = options;
  if (!apiKey) return null;
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    async ask(from, to) {
      // To the last second of the last hour: its point and no later one.
      const url = `${BIRDEYE_HISTORY_PRICE_URL}?address=${SOL_MINT}&address_type=token&type=1H&time_from=${from}&time_to=${to + HOUR_SECONDS - 1}`;
      const answer = await gate.run(() => askBirdeye(url, apiKey, fetchImpl));
      return typeof answer === "string"
        ? answer
        : pricesOf(answer.body, from, to);
    },
    failsEveryRequest,
  };
}
