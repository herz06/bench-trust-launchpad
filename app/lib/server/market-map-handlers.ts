import "server-only";
import { isAddress } from "@solana/kit";
import type {
  MarketErrorCode,
  MarketErrorPayload,
  MarketMapPayload,
  MarketMapToken,
} from "../market/types";
import type { MapRead } from "./market-map";

/**
 * GET /api/market/map (the route file passes the real dependencies; tests
 * pass their own).
 *
 * - Public and read-only, for anyone, signed in or not, and the same for
 *   everyone: no session is read, and nothing is taken from the request.
 * - `{ readAt, tokens, links, complete }`: every token on Bench's list,
 *   live or in its trusted sale, with its number, its address, whether it
 *   is live and whether Bench has confirmed its owner; and every connection
 *   that may be drawn, as the two members' token numbers (market-map.ts).
 *   The live tokens' figures are the market route's
 *   (GET /api/market/tokens): the page joins the two.
 * - **Numbers, never names.** The answer is written out from numbers,
 *   addresses and flags alone: no name, handle, picture, wallet or member's
 *   id of anyone goes with them. Who is behind a number is for the lists of
 *   people to say, to whoever may see it (docs/docs-index.md, step 9: the
 *   two rules for every page).
 * - Read by the server at most every minute (market-map.ts), so a browser or
 *   a CDN may keep an answer for a minute too.
 * - While there is no map to serve: 503 `unavailable`.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged; what shouldn't happen at all is, as a fixed line.
 */

export type MarketMapDependencies = {
  /** The map as the server keeps it (market-map.ts); null while there is none to serve. */
  map(): Promise<MapRead | null>;
};

/** How long a browser or a CDN may keep an answer, in seconds: as long as the server keeps its map before it reads it again. */
export const MAP_MAX_AGE_SECONDS = 60;

const CACHED = {
  "cache-control": `public, max-age=${MAP_MAX_AGE_SECONDS}, s-maxage=${MAP_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

const unavailable = () =>
  errorResponse(503, "unavailable", "The map can't be read right now");

/** A token's number as the route answers it: a whole number from 1. */
const isNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;

/** One token of the read, written out field by field; throws where it isn't one. */
function tokenOf(token: unknown): MarketMapToken {
  const { number, mint, live, ownerConfirmed } = (token ?? {}) as {
    [field in keyof MarketMapToken]?: unknown;
  };
  if (
    !isNumber(number) ||
    typeof mint !== "string" ||
    !isAddress(mint) ||
    typeof live !== "boolean" ||
    typeof ownerConfirmed !== "boolean"
  )
    throw new Error("Not a token of the map");
  return { number, mint, live, ownerConfirmed };
}

/** One line of the read, written out; throws where it isn't two numbers, the smaller first. */
function linkOf(link: unknown): [number, number] {
  if (!Array.isArray(link) || link.length !== 2)
    throw new Error("Not a line of the map");
  const [low, high] = link as unknown[];
  if (!isNumber(low) || !isNumber(high) || low >= high)
    throw new Error("Not a line of the map");
  return [low, high];
}

/** GET /api/market/map (see above). */
export async function handleMarketMap(
  deps: MarketMapDependencies
): Promise<Response> {
  try {
    const read = await deps.map();
    if (!read) return unavailable();
    const { readAt, complete } = read;
    if (
      typeof readAt !== "number" ||
      !Number.isFinite(readAt) ||
      typeof complete !== "boolean" ||
      !Array.isArray(read.tokens) ||
      !Array.isArray(read.links)
    )
      throw new Error("Not a map");
    // Each number once, the lowest first: what the answer promises,
    // whatever the read gave.
    const tokens = read.tokens.map(tokenOf).sort((a, b) => a.number - b.number);
    if (
      tokens.some((token, i) => i > 0 && tokens[i - 1].number === token.number)
    )
      throw new Error("A number on the map twice");
    const links = read.links
      .map(linkOf)
      .sort(([a1, b1], [a2, b2]) => a1 - a2 || b1 - b2);
    if (
      links.some(
        ([low, high], i) =>
          i > 0 && links[i - 1][0] === low && links[i - 1][1] === high
      )
    )
      throw new Error("A line on the map twice");
    const body: MarketMapPayload = { readAt, tokens, links, complete };
    return Response.json(body, { headers: CACHED });
  } catch {
    // The kind of failure only: an error's text could name a member.
    console.error("[market] map failed");
    return unavailable();
  }
}
