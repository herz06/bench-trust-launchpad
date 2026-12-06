import "server-only";
import { isAddress } from "@solana/kit";
import type { MarketMapPayload, MarketMapToken } from "../market/types";
import type { MapRead } from "./market-map";

/**
 * GET /api/me/map: the Map's tokens and lines, for founders only until the
 * Map opens to everyone (docs/docs-index.md, step 49). The route file passes
 * the real dependencies (founders-map-runtime.ts); tests pass their own.
 *
 * - **Founders only.** The session is read first, then whether its X
 *   account is a founder's (network.ts: FOUNDER_X_USER_IDS), and only then
 *   the map. Nobody signed in: 401 `signed_out`. A member who isn't a
 *   founder: 404 `not_found`, as if there were no map. Neither asks
 *   anything of the map. Of the session the handler is given the X account
 *   id alone.
 * - **Kept by nobody.** Every answer is `private, no-store`: no browser
 *   cache, proxy or CDN keeps one to hand to someone else.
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
 * - While there is no map to serve, or the session can't be read: 503
 *   `unavailable`.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged, a refusal included; what shouldn't happen at all is, as a fixed
 * line.
 */

/** The map as the server keeps it (market-runtime.ts: marketMapDependencies). */
export type MarketMapDependencies = {
  /** The map as the server keeps it (market-map.ts); null while there is none to serve. */
  map(): Promise<MapRead | null>;
};

export type FoundersMapDependencies = MarketMapDependencies & {
  /** The signed-in member's X account id, from their session; null when nobody is signed in. */
  member(): Promise<{ xUserId: string } | null>;
  /** Whether an X account is a founder's (network.ts). */
  isFounder(xUserId: string): boolean;
};

/** What the route answers instead of the map. */
export type MapErrorPayload = {
  error: { code: "signed_out" | "not_found" | "unavailable"; message: string };
};

const PRIVATE = { "cache-control": "private, no-store" };

function errorResponse(
  status: number,
  code: MapErrorPayload["error"]["code"],
  message: string
) {
  const body: MapErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: PRIVATE });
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

/** The answer from the server's read, written out field by field; throws where the read isn't a map. */
function payloadOf(read: MapRead): MarketMapPayload {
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
  if (tokens.some((token, i) => i > 0 && tokens[i - 1].number === token.number))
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
  return { readAt, tokens, links, complete };
}

/** GET /api/me/map (see above). */
export async function handleFoundersMap(
  deps: FoundersMapDependencies
): Promise<Response> {
  try {
    const member = await deps.member();
    if (!member) return errorResponse(401, "signed_out", "Not signed in");
    if (!deps.isFounder(member.xUserId))
      return errorResponse(404, "not_found", "Not found");
    const read = await deps.map();
    if (!read) return unavailable();
    return Response.json(payloadOf(read), { headers: PRIVATE });
  } catch {
    // The kind of failure only: an error's text could name a member.
    console.error("[market] map failed");
    return unavailable();
  }
}
