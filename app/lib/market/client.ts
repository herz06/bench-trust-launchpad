/**
 * The market's numbers in the browser: every live token's price, market cap
 * and "trusted with", in dollars and in SOL, as Bench's server last read
 * them from the chain (app/lib/server/market-handlers.ts).
 *
 *   fetchMarketTokens()        → { readAt, solUsd, chart, tokens }
 *   fetchMarketToken(number)   → { readAt, solUsd, chart, token, pullHistory }
 *   fetchMarketTrades(number)  → { readAt, stale, trades, older }
 *
 * Whatever Bench refuses or fails at throws `MarketRequestError`: with the
 * server's code ("not_found" for a number no live token has, "unavailable"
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

/**
 * One live token's numbers, by its number (the n in "TT n"). Throws
 * `MarketRequestError` with "not_found" while the token isn't live.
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
  )) as Partial<MarketTokenPayload>;
  if (typeof answer.token !== "object" || answer.token === null)
    throw unreadable();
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
