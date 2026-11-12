/**
 * The market's numbers in the browser: every live token's price, market cap
 * and "trusted with", in dollars and in SOL, and a token's trusted sale
 * while it runs, as Bench's server last read them from the chain
 * (app/lib/server/market-handlers.ts).
 *
 *   fetchMarketTokens()           → { readAt, solUsd, chart, tokens }
 *   fetchMarketToken(number)      → { readAt, solUsd, chart, token, sale,
 *                                     holders, pullHistory }
 *   fetchMarketTrades(number)     → { readAt, stale, trades, older }
 *   fetchSaleParticipants(number) → { readAt, total, participants }
 *   fetchLeaderboard(page)        → { readAt, storedSince, complete, solUsd,
 *                                     total, rows }
 *   fetchLeaderboardValues()      → { readAt, values }
 *
 * Whatever Bench refuses or fails at throws `MarketRequestError`: with the
 * server's code ("not_found" for a number no token has, "unavailable"
 * while the server can't read the chain, "gone" for a page of trades that
 * can't be continued), or "request_failed" where Bench gave no answer that
 * can be read.
 *
 * The pages keep these up to date through the hooks in
 * app/lib/hooks/use-market.ts. Fetch is a parameter, so tests pass their
 * own. No server-only code.
 */
import type { FetchLike } from "../trusted-sale/client";
import type {
  LeaderboardPayload,
  LeaderboardValuesPayload,
  MarketParticipantsPayload,
  MarketTokenPayload,
  MarketTokensPayload,
  MarketTradesPayload,
} from "./types";

export type { FetchLike };

export type MarketClientDeps = {
  fetch?: FetchLike;
};

/** Bench refused or failed a request: the server's code and message. */
export class MarketRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number
  ) {
    super(message);
    this.name = "MarketRequestError";
  }
}

const defaultFetch: FetchLike = (input, init) => fetch(input, init);

const unreadable = () =>
  new MarketRequestError("request_failed", "Bench's answer can't be read", 0);

async function get(fetchImpl: FetchLike, path: string): Promise<unknown> {
  let response;
  try {
    // A plain GET: the browser may answer it from its own copy for the five
    // seconds the server lets an answer be kept (its Cache-Control).
    response = await fetchImpl(path, { method: "GET" });
  } catch {
    throw new MarketRequestError("request_failed", "Bench didn't answer", 0);
  }
  const json = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string };
  } | null;
  if (!response.ok) {
    throw new MarketRequestError(
      json?.error?.code ?? "request_failed",
      json?.error?.message ?? `Bench answered ${response.status}`,
      response.status
    );
  }
  if (typeof json !== "object" || json === null) throw unreadable();
  return json;
}

/** Every live token's numbers, by token number. */
export async function fetchMarketTokens(
  deps: MarketClientDeps = {}
): Promise<MarketTokensPayload> {
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    "/api/market/tokens"
  )) as Partial<MarketTokensPayload>;
  if (!Array.isArray(answer.tokens)) throw unreadable();
  return answer as MarketTokensPayload;
}

/** Whether `value` is an object, and no list: what an answer's `token` or `sale` is where it has one. */
const isObject = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * One token, by its number (the n in "TT n"): a live token's numbers
 * (`token`), or, while its trusted sale runs, that sale (`sale`). An answer
 * has one of the two, and null for the other. Throws `MarketRequestError`
 * with "not_found" for a number no token has: the server's list of tokens
 * is up to a minute old, so a token opened since isn't found yet.
 */
export async function fetchMarketToken(
  number: number,
  deps: MarketClientDeps = {}
): Promise<MarketTokenPayload> {
  if (!Number.isSafeInteger(number) || number < 0)
    throw new MarketRequestError("bad_request", "Not a token number", 0);
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    `/api/market/tokens/${number}`
  )) as { token?: unknown; sale?: unknown };
  // A live token or a sale, never both and never neither.
  if (isObject(answer.token) === isObject(answer.sale)) throw unreadable();
  return answer as MarketTokenPayload;
}

/**
 * One page of a live token's trades, the newest first: the newest page, or
 * with `before` (an earlier page's `older`) the page before that one.
 * Throws `MarketRequestError` with "gone" where `before` can't be placed
 * any more: the newest page is then the place to start again.
 */
export async function fetchMarketTrades(
  number: number,
  before: string | null = null,
  deps: MarketClientDeps = {}
): Promise<MarketTradesPayload> {
  if (!Number.isSafeInteger(number) || number < 0)
    throw new MarketRequestError("bad_request", "Not a token number", 0);
  const query = before === null ? "" : `?before=${encodeURIComponent(before)}`;
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    `/api/market/tokens/${number}/trades${query}`
  )) as Partial<MarketTradesPayload>;
  if (!Array.isArray(answer.trades)) throw unreadable();
  return answer as MarketTradesPayload;
}

/**
 * Who has put money into a token's trusted sale while it runs, by the
 * token's number: the largest deposit first, 100 at the most, with how many
 * there are in all. Throws `MarketRequestError` with "not_found" for a
 * token that is live, and for a number no token has.
 */
export async function fetchSaleParticipants(
  number: number,
  deps: MarketClientDeps = {}
): Promise<MarketParticipantsPayload> {
  if (!Number.isSafeInteger(number) || number < 0)
    throw new MarketRequestError("bad_request", "Not a token number", 0);
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    `/api/market/tokens/${number}/participants`
  )) as Partial<MarketParticipantsPayload>;
  if (!Array.isArray(answer.participants)) throw unreadable();
  return answer as MarketParticipantsPayload;
}

/**
 * A page of the leaderboard, the most first: `limit` wallets from `offset`
 * on (25 by default). Public chain data: a wallet with its TT number, never
 * a name (app/lib/server/leaderboard-handlers.ts).
 */
export async function fetchLeaderboard(
  page: { offset: number; limit: number },
  deps: MarketClientDeps = {}
): Promise<LeaderboardPayload> {
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    `/api/market/leaderboard?offset=${page.offset}&limit=${page.limit}`
  )) as Partial<LeaderboardPayload>;
  if (!Array.isArray(answer.rows) || typeof answer.total !== "number")
    throw unreadable();
  return answer as LeaderboardPayload;
}

/**
 * What every ranked wallet is worth, in lamports, the most first, without
 * the wallets: the signed-in viewer's browser finds its own place among them
 * (app/lib/market/leaderboard-rows.ts), so no request names its wallet.
 */
export async function fetchLeaderboardValues(
  deps: MarketClientDeps = {}
): Promise<LeaderboardValuesPayload> {
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    "/api/market/leaderboard/values"
  )) as Partial<LeaderboardValuesPayload>;
  if (
    typeof answer.readAt !== "number" ||
    !Array.isArray(answer.values) ||
    !answer.values.every(
      (value) => typeof value === "string" && /^[0-9]+$/.test(value)
    )
  )
    throw unreadable();
  return answer as LeaderboardValuesPayload;
}
