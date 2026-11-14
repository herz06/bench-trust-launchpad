import "server-only";
import { z } from "zod";
import type { SolUsdRate } from "../market/types";
import type { BirdeyeGate } from "./birdeye-gate";
import { createCachedRead } from "./cached-read";

/**
 * The SOL/USD rate, from Birdeye's API: the one number of the market data
 * that isn't read from the chain. Bench's pools trade against SOL, so every
 * figure in dollars is its figure in SOL at this rate
 * (app/lib/market/numbers.ts).
 *
 * - **One request per `refreshMs` at the most**, once a minute (decided
 *   2026-11-14), shared by everyone who asks meanwhile, and none unless
 *   somebody asks (cached-read.ts): Birdeye is asked as often with a
 *   thousand visitors as with one.
 * - **Through the server's one way to Birdeye**, when it is given one
 *   (birdeye-gate.ts): the request waits its turn there, behind the live
 *   tokens' trends' (market-trends.ts), so that no two of the server's
 *   requests reach Birdeye within the same second.
 * - **Without a key nothing is fetched**, and there is no rate.
 * - **If Birdeye can't be asked or gives a bad answer**, the last good rate
 *   is served, marked stale, while it is younger than `staleMs`; after that
 *   there is none, and the pages show SOL alone. Nothing is ever shown as
 *   dollars that isn't. A price that Birdeye itself last set longer ago than
 *   `staleMs` is a bad answer too: it answers, but not with today's rate.
 * - **`rate` never rejects.**
 * - **The key goes into the request's header and nowhere else.** A failure
 *   is logged as a code (`[market] sol-usd: timeout`); what Birdeye or the
 *   network said about it is dropped, since it could repeat the key.
 */

/** Wrapped SOL's mint: Birdeye prices SOL under it. */
const SOL_MINT = "So11111111111111111111111111111111111111112";

/** Birdeye's price of one token, here SOL, in dollars. */
export const BIRDEYE_SOL_PRICE_URL = `https://public-api.birdeye.so/defi/price?address=${SOL_MINT}`;

/** How long Birdeye gets to answer. */
export const SOL_USD_TIMEOUT_MS = 10_000;
/** The least time between two requests to Birdeye for the rate: a minute. */
export const SOL_USD_REFRESH_MS = 60_000;
/** How old the last good rate may be served when Birdeye doesn't give a new one. */
export const SOL_USD_STALE_MS = 600_000;

export type { SolUsdRate };

export type SolUsdSource = {
  /** The rate, or null if there is none to show dollars with. Never rejects. */
  rate(): Promise<SolUsdRate | null>;
};

/**
 * The rates taken as SOL's, in dollars per SOL; a price outside them is a bad
 * answer (step 10, part 4), and SOL has never been priced near either. The
 * amounts' arithmetic keeps a rate in whole millionths of a dollar
 * (trade/amounts.ts: typedLamports): the lower the rate, the coarser that
 * is, and below $0.0000005 it rounds to nothing, so that no dollar amount
 * could be typed. At a cent a SOL the rate is still exact to a part in
 * 20,000, and a cent is worth a whole SOL. Far beyond any price SOL has had,
 * the arithmetic would leave the numbers it can hold.
 */
export const SOL_USD_MIN = 0.01;
export const SOL_USD_MAX = 1_000_000;

/** A good answer: `{ success: true, data: { value, updateUnixTime } }` with a price within the bounds above. */
const answerSchema = z.object({
  success: z.literal(true),
  data: z.object({
    /** Dollars per SOL. */
    value: z.number().min(SOL_USD_MIN).max(SOL_USD_MAX),
    /** Unix time of that price, in seconds. */
    updateUnixTime: z.number().int().positive(),
  }),
});

/** Why a request brought no rate. Fixed words and a status: nothing of the request or the answer. */
type Failure =
  "timeout" | "unreachable" | `http_${number}` | "bad_answer" | "old_price";

/** Whether `error` is the request's own time limit running out. */
const timedOut = (error: unknown) =>
  (error as { name?: unknown } | null)?.name === "TimeoutError";

/** One request to Birdeye: the rate, or why there is none. Never throws. */
async function askBirdeye(
  apiKey: string,
  fetchImpl: typeof fetch,
  /** The oldest price that still counts, as unix seconds. */
  notBefore: number
): Promise<Omit<SolUsdRate, "stale"> | Failure> {
  let body: unknown;
  try {
    const response = await fetchImpl(BIRDEYE_SOL_PRICE_URL, {
      headers: {
        "X-API-KEY": apiKey,
        "x-chain": "solana",
        accept: "application/json",
      },
      signal: AbortSignal.timeout(SOL_USD_TIMEOUT_MS),
      cache: "no-store",
      // A redirect would carry the key to wherever it points.
      redirect: "error",
    });
    if (!response.ok) {
      // Unread, the answer would keep its connection busy.
      void response.body?.cancel().catch(() => {});
      return `http_${response.status}`;
    }
    body = await response.json();
  } catch (error) {
    if (timedOut(error)) return "timeout";
    // No answer at all, or one that isn't JSON.
    return error instanceof SyntaxError ? "bad_answer" : "unreachable";
  }
  const answer = answerSchema.safeParse(body);
  if (!answer.success) return "bad_answer";
  if (answer.data.data.updateUnixTime < notBefore) return "old_price";
  return {
    usd: answer.data.data.value,
    asOf: answer.data.data.updateUnixTime,
  };
}

/**
 * The SOL/USD rate for this server. `apiKey` is Birdeye's (BIRDEYE_API_KEY);
 * empty, the source gives no rate and asks nobody.
 */
export function createSolUsdSource(options: {
  apiKey: string;
  /** Default: the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Default: the wall clock. */
  now?: () => number;
  refreshMs?: number;
  staleMs?: number;
  /**
   * The server's one way to Birdeye (birdeye-gate.ts), where the request
   * waits its turn. Default: none, and the request goes at once.
   */
  gate?: BirdeyeGate;
}): SolUsdSource {
  const { apiKey, gate } = options;
  if (!apiKey) return { rate: async () => null };
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now;
  const staleMs = options.staleMs ?? SOL_USD_STALE_MS;
  /** The request, with the oldest price that counts as of when it leaves. */
  const ask = () =>
    askBirdeye(apiKey, fetchImpl, Math.floor((now() - staleMs) / 1000));
  const cache = createCachedRead({
    async read() {
      const answer = await (gate ? gate.run(ask) : ask());
      if (typeof answer !== "string") return answer;
      console.error(`[market] sol-usd: ${answer}`);
      throw new Error(answer);
    },
    refreshMs: options.refreshMs ?? SOL_USD_REFRESH_MS,
    staleMs,
    now,
  });
  return {
    async rate() {
      const cached = await cache.get();
      return cached ? { ...cached.value, stale: cached.stale } : null;
    },
  };
}
