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
 *   fetchTokenHolders(number)     → { readAt, stale, total, holders }
 *   fetchTokenConnections(number) → { readAt, total, numbers }
 *   fetchMarketMap()              → { readAt, tokens, links, complete },
 *                                   for founders only until the Map opens
 *   fetchLeaderboard(page)        → { readAt, storedSince, complete, solUsd,
 *                                     total, rows }
 *   fetchLeaderboardValues()      → { readAt, values }
 *   fetchSolUsdHours(hours)       → { hours, complete }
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
import { isAddress } from "@solana/kit";
import type { FetchLike } from "../trusted-sale/client";
import { HOUR_SECONDS, SOL_USD_HOURS_MAX_ASKED } from "./hour-rates";
import type {
  LeaderboardPayload,
  LeaderboardValuesPayload,
  MarketConnectionsPayload,
  MarketHolder,
  MarketHoldersPayload,
  MarketMapPayload,
  MarketMapToken,
  MarketParticipantsPayload,
  MarketTokenPayload,
  MarketTokensPayload,
  MarketTradesPayload,
  SolUsdHour,
  SolUsdHoursPayload,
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

async function get(
  fetchImpl: FetchLike,
  path: string,
  init: RequestInit = { method: "GET" }
): Promise<unknown> {
  let response;
  try {
    // A plain GET: the browser may answer it from its own copy for the five
    // seconds the server lets an answer be kept (its Cache-Control).
    response = await fetchImpl(path, init);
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

/** A count as the routes answer it: a whole number from 0. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** An amount of base units as the routes write it: digits, in full. */
const BASE_UNITS = /^[0-9]{1,20}$/;

/**
 * One holder as the holders route answers it, written out field by field;
 * null where it isn't one. Its party is a token number or a wallet's
 * address, one of the two: a number never comes with its wallet.
 */
function holderOf(value: unknown): MarketHolder | null {
  if (!isObject(value)) return null;
  const { party, amount } = value as { party?: unknown; amount?: unknown };
  if (typeof amount !== "string" || !BASE_UNITS.test(amount)) return null;
  if (!isObject(party) || Object.keys(party as object).length !== 1)
    return null;
  const { tt, wallet } = party as { tt?: unknown; wallet?: unknown };
  if (isCount(tt)) return { party: { tt }, amount };
  if (typeof wallet === "string" && isAddress(wallet))
    return { party: { wallet }, amount };
  return null;
}

/**
 * A live token's largest holders, by its number (the n in "TT n"): 20 at
 * the most, the largest first, with how many hold it in all. Each is a
 * token number or a bare wallet, never a name: who is behind a number is
 * for the lists of people to say (app/lib/people/join.ts). Throws
 * `MarketRequestError` with "not_found" for a number no live token has
 * (one whose trusted sale runs among them), and with "request_failed" for
 * an answer that isn't such a list: one holder that can't be read makes
 * the whole answer unreadable.
 */
export async function fetchTokenHolders(
  number: number,
  deps: MarketClientDeps = {}
): Promise<MarketHoldersPayload> {
  if (!Number.isSafeInteger(number) || number < 0)
    throw new MarketRequestError("bad_request", "Not a token number", 0);
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    `/api/market/tokens/${number}/holders`
  )) as { [field in keyof MarketHoldersPayload]?: unknown };
  const holders = Array.isArray(answer.holders)
    ? answer.holders.map(holderOf)
    : null;
  if (
    typeof answer.readAt !== "number" ||
    !Number.isFinite(answer.readAt) ||
    !isCount(answer.total) ||
    holders === null ||
    holders.some((holder) => holder === null)
  )
    throw unreadable();
  // Written out field by field: nothing else of the answer reaches a page.
  return {
    readAt: answer.readAt,
    stale: answer.stale === true,
    total: answer.total,
    holders: holders as MarketHolder[],
  };
}

/**
 * Who a live token's owner is connected with, by the token's number (the n
 * in "TT n"): their token numbers, the lowest first, 2,000 at the most, and
 * how many there are in all (`total`, the token's `connections`). Numbers
 * only, never a name: who is behind a number is for the lists of people to
 * say (app/lib/people/join.ts). Throws `MarketRequestError` with
 * "not_found" for a number no live token whose owner Bench has confirmed
 * has, and with "request_failed" for an answer that isn't such a list:
 * each number a whole number from 0, each once and in order, and no more of
 * them than `total`. One that can't be read makes the whole answer
 * unreadable.
 */
export async function fetchTokenConnections(
  number: number,
  deps: MarketClientDeps = {}
): Promise<MarketConnectionsPayload> {
  if (!Number.isSafeInteger(number) || number < 0)
    throw new MarketRequestError("bad_request", "Not a token number", 0);
  const answer = (await get(
    deps.fetch ?? defaultFetch,
    `/api/market/tokens/${number}/connections`
  )) as { [field in keyof MarketConnectionsPayload]?: unknown };
  const { readAt, total, numbers } = answer;
  if (
    typeof readAt !== "number" ||
    !Number.isFinite(readAt) ||
    !isCount(total) ||
    !Array.isArray(numbers) ||
    numbers.length > total ||
    !numbers.every(
      (tt: unknown, index) =>
        isCount(tt) && (index === 0 || numbers[index - 1] < tt)
    )
  )
    throw unreadable();
  // Written out field by field: nothing else of the answer reaches a page.
  return { readAt, total, numbers: [...(numbers as number[])] };
}

/** A token number as the map answers it: a whole number from 1. */
const isTokenNumber = (value: unknown): value is number =>
  isCount(value) && value >= 1;

/** One token of the map, written out field by field; null where it isn't one. */
function mapTokenOf(value: unknown): MarketMapToken | null {
  if (!isObject(value)) return null;
  const { number, mint, live, ownerConfirmed } = value as {
    [field in keyof MarketMapToken]?: unknown;
  };
  if (
    !isTokenNumber(number) ||
    typeof mint !== "string" ||
    !isAddress(mint) ||
    typeof live !== "boolean" ||
    typeof ownerConfirmed !== "boolean"
  )
    return null;
  return { number, mint, live, ownerConfirmed };
}

/**
 * The map: every token on Bench's list, live or in its trusted sale, and
 * every connection that may be drawn, as pairs of token numbers
 * (app/lib/server/market-map-handlers.ts). Numbers, never names: who is
 * behind a number is for the lists of people to say. For founders only
 * until the Map opens to everyone: anyone else is refused ("signed_out",
 * "not_found"), and no answer is kept, in the browser either.
 */
export async function fetchMarketMap(
  deps: MarketClientDeps = {}
): Promise<MarketMapPayload> {
  const answer = (await get(deps.fetch ?? defaultFetch, "/api/me/map", {
    method: "GET",
    cache: "no-store",
  })) as {
    [field in keyof MarketMapPayload]?: unknown;
  };
  const { readAt, tokens, links, complete } = answer;
  if (
    typeof readAt !== "number" ||
    !Number.isFinite(readAt) ||
    typeof complete !== "boolean" ||
    !Array.isArray(tokens) ||
    !Array.isArray(links)
  )
    throw unreadable();
  const written = tokens.map(mapTokenOf);
  if (written.some((token) => token === null)) throw unreadable();
  const lines: [number, number][] = [];
  for (const link of links as unknown[]) {
    if (!Array.isArray(link) || link.length !== 2) throw unreadable();
    const [low, high] = link as unknown[];
    if (!isTokenNumber(low) || !isTokenNumber(high) || low >= high)
      throw unreadable();
    lines.push([low, high]);
  }
  // Written out field by field: nothing else of the answer reaches a page.
  return {
    readAt,
    tokens: written as MarketMapToken[],
    links: lines,
    complete,
  };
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

/** Whether `value` names an hour: its start, in unix seconds, above 0. */
const isHourStart = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isSafeInteger(value) &&
  value > 0 &&
  value % HOUR_SECONDS === 0;

/**
 * One answer of the SOL hours route to a request for `asked`, written out
 * field by field; null where it isn't one: each hour one of those asked,
 * once and in order, with a finite price above 0, and whether the answer
 * is complete.
 */
function solUsdHoursOf(
  answer: unknown,
  asked: readonly number[]
): SolUsdHoursPayload | null {
  if (!isObject(answer)) return null;
  const { hours, complete } = answer as { hours?: unknown; complete?: unknown };
  if (!Array.isArray(hours) || typeof complete !== "boolean") return null;
  const named = new Set(asked);
  const found: SolUsdHour[] = [];
  for (const hour of hours) {
    if (!isObject(hour)) return null;
    const { at, usd } = hour as { at?: unknown; usd?: unknown };
    if (typeof at !== "number" || !named.has(at)) return null;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0)
      return null;
    if (found.length > 0 && at <= found[found.length - 1].at) return null;
    found.push({ at, usd });
  }
  return { hours: found, complete };
}

/**
 * SOL's price in dollars over each of `hours` (their starts, in unix
 * seconds, oldest first, each once) that Bench's server has from Birdeye
 * (app/lib/server/sol-usd-hours.ts), oldest first, and whether that is all
 * it will have of them for now (`complete`): while it isn't, the server is
 * fetching the rest, or an hour isn't over yet, and a page asks again
 * (app/lib/hooks/use-market.ts: useSolUsdHours). More hours than one
 * request may name (200) are asked for in several, at once. No hours: none,
 * complete, and nobody is asked. Throws `MarketRequestError` with
 * "bad_request" for what isn't such a list, without asking, and with
 * "request_failed" for an answer that isn't one: one hour that can't be
 * read makes the whole answer unreadable.
 */
export async function fetchSolUsdHours(
  hours: readonly number[],
  deps: MarketClientDeps = {}
): Promise<SolUsdHoursPayload> {
  if (
    !Array.isArray(hours) ||
    !hours.every(
      (hour, index) =>
        isHourStart(hour) && (index === 0 || hours[index - 1] < hour)
    )
  )
    throw new MarketRequestError("bad_request", "Not a list of hours", 0);
  const fetchImpl = deps.fetch ?? defaultFetch;
  const parts: number[][] = [];
  for (let i = 0; i < hours.length; i += SOL_USD_HOURS_MAX_ASKED)
    parts.push(hours.slice(i, i + SOL_USD_HOURS_MAX_ASKED));
  const answers = await Promise.all(
    parts.map(async (part) => {
      const answer = solUsdHoursOf(
        await get(fetchImpl, `/api/market/sol-usd/hours?at=${part.join(",")}`),
        part
      );
      if (!answer) throw unreadable();
      return answer;
    })
  );
  return {
    hours: answers.flatMap((answer) => answer.hours),
    complete: answers.every((answer) => answer.complete),
  };
}
