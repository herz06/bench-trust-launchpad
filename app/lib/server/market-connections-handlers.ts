import "server-only";
import type {
  MarketConnectionsPayload,
  MarketErrorCode,
  MarketErrorPayload,
} from "../market/types";
import { CONNECTION_NUMBERS_LISTED } from "./connections";
import { MARKET_MAX_AGE_SECONDS } from "./market-handlers";
import type { TokenOwners } from "./token-directory";

/**
 * GET /api/market/tokens/<number>/connections (the route file passes the
 * real dependencies; tests pass their own).
 *
 * - Public and read-only, for anyone: who a live token's owner is connected
 *   with, by token number (decided 2026-11-14). No session is read, and
 *   nothing is taken from the request but the token's number in the path.
 * - `{ readAt, total, numbers }`: the token numbers of the people the owner
 *   is connected with, the lowest first, 2,000 at the most; `total` how
 *   many there are in all; `readAt` when the server read them from its
 *   database, in Unix seconds.
 * - **Numbers, never names.** The answer is written out from the numbers
 *   and their count alone: no name, handle, picture, wallet or member's id
 *   of anyone goes with them, the owner's included. The owner is asked for
 *   by Bench's own id, which stays on the server. Who is behind a number is
 *   for the lists of people to say, to whoever may see it
 *   (docs/docs-index.md, step 9: the two rules for every page).
 * - **The same count as the token's `connections`:** the list is counted up
 *   to the same 10-minute mark of the database's clock
 *   (connections.ts: connectionNumbers), and each server reads it again at
 *   most every minute, as it reads the counts (market-runtime.ts:
 *   createConnectionLists). So `total` is the token's count once both have
 *   been read since the same mark.
 * - **Only where Bench has confirmed the owner,** by the same directory
 *   that says `ownerConfirmed` on the market routes (token-directory.ts:
 *   owners): the token is live, and the wallet its state names is the
 *   wallet of the member whose token number this is. The number is digits
 *   only: else 400 `bad_request`. No live token with that number (none at
 *   all, or one whose trusted sale still runs), or one whose owner isn't
 *   confirmed: 404 `not_found`, and nothing is read for it.
 * - While the owners can't be told, or there is no list to serve: 503
 *   `unavailable`.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged; what shouldn't happen at all is, as a fixed line.
 */

/** An owner's connections as the server last read them (market-runtime.ts: createConnectionLists). */
export type ConnectionsRead = {
  /** Unix time, in seconds, when the read began. */
  readAt: number;
  /** How many people the owner is connected with, up to the mark. */
  total: number;
  /** Their token numbers, the lowest first, `CONNECTION_NUMBERS_LISTED` at the most. */
  numbers: readonly number[];
};

export type MarketConnectionsDependencies = {
  /**
   * The live tokens' owners, as the server's token directory last told
   * them (token-directory.ts); null while they can't be told.
   */
  owners(): Promise<TokenOwners | null>;
  /**
   * A member's connections, by Bench's id for them, as the server keeps
   * them (market-runtime.ts: createConnectionLists); null while there are
   * none to serve.
   */
  connectionNumbers(memberId: string): Promise<ConnectionsRead | null>;
};

const CACHED = {
  "cache-control": `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

const unavailable = () =>
  errorResponse(503, "unavailable", "The connections can't be read right now");

/** A token's number as a path names it: digits, and nothing else. */
const TOKEN_NUMBER = /^[0-9]+$/;

/** A count or a token number as the route answers it: a whole number from 0. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * The confirmed owner of the live token with this number, as Bench's id
 * for them; undefined where there is none. Compared as text, as the other
 * market routes do: "012" and digits too many to be a number are no
 * token's number.
 */
function ownerOf(owners: TokenOwners, number: string): string | undefined {
  const asked = Number(number);
  if (!Number.isSafeInteger(asked) || asked.toString() !== number)
    return undefined;
  return owners.members.get(asked);
}

/**
 * GET /api/market/tokens/<number>/connections (see above). `number` is the
 * path's segment as it came.
 */
export async function handleMarketConnections(
  number: string,
  deps: MarketConnectionsDependencies
): Promise<Response> {
  if (typeof number !== "string" || !TOKEN_NUMBER.test(number))
    return errorResponse(400, "bad_request", "Name the token by its number");
  try {
    const owners = await deps.owners();
    if (!owners)
      return errorResponse(
        503,
        "unavailable",
        "Market data isn't available right now"
      );
    // Only the live tokens whose owner is confirmed are in `members`: a
    // token whose sale runs, or whose owner isn't confirmed, has no entry.
    const memberId = ownerOf(owners, number);
    if (memberId === undefined)
      return errorResponse(
        404,
        "not_found",
        "No live token with a confirmed owner has this number"
      );

    const read = await deps.connectionNumbers(memberId);
    if (!read) return unavailable();
    const { readAt, total, numbers } = read;
    if (
      typeof readAt !== "number" ||
      !Number.isFinite(readAt) ||
      !isCount(total) ||
      !Array.isArray(numbers) ||
      !numbers.every(isCount)
    )
      throw new Error("Not a list of connections");
    // Each number once, the lowest first, cut at the ceiling: what the
    // answer promises, whatever the read gave.
    const unique = [...new Set(numbers)].sort((a, b) => a - b);
    if (unique.length > total)
      throw new Error("More connections listed than counted");
    // Written out: nothing else of the read, or of the owner, follows.
    const body: MarketConnectionsPayload = {
      readAt,
      total,
      numbers: unique.slice(0, CONNECTION_NUMBERS_LISTED),
    };
    return Response.json(body, { headers: CACHED });
  } catch {
    // The kind of failure only: an error's text could name a member.
    console.error("[market] connections failed");
    return unavailable();
  }
}
