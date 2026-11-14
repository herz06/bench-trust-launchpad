import "server-only";
import type { Address } from "@solana/kit";
import type {
  MarketErrorCode,
  MarketErrorPayload,
  MarketHolder,
  MarketHoldersPayload,
} from "../market/types";
import type { HoldersRead } from "./holders-book";
import type { TokenMarket } from "./market-chain";
import { MARKET_MAX_AGE_SECONDS, type ReadSnapshot } from "./market-handlers";

/**
 * GET /api/market/tokens/<number>/holders (the route file passes the real
 * dependencies; tests pass their own).
 *
 * - Public and read-only, for anyone: a live token's largest holders as the
 *   chain has them. They come from the server's holders book
 *   (holders-book.ts), asked with the same mark as a token's route counts
 *   its holders with (market-runtime.ts: createTokenHolders), so a token's
 *   page and its list of holders set off each read of the chain once
 *   between them. No session is read, and nothing is taken from the
 *   request but the token's number in the path.
 * - `{ readAt, stale, total, holders }`: the largest 20, the largest first
 *   (equal amounts in the order of the wallets' addresses, as the book
 *   keeps them); `total` how many wallets hold the token in all, the
 *   figure the token's route answers as `holders`; `readAt` when they were
 *   read, in Unix seconds; `stale` that the read after them failed, so
 *   they are the last that could be read, at most 10 minutes old. A holder
 *   is a wallet with what it holds over all its token accounts of the
 *   mint: the token's own vaults and its pool are none.
 * - **A holder is a token number or a wallet, never a name.** A wallet that
 *   owns a Bench token, by the chain and by Bench's own record of whose
 *   wallet it is, is given as that token's number, without the wallet
 *   (trader-numbers.ts, as for a sale's participants and the owner's own
 *   list of holders); any other as the wallet. Who is behind a number is
 *   for the lists of people to say, to whoever may see it
 *   (docs/docs-index.md, step 9: the two rules for every page). The amount
 *   is the token's base units, as a decimal string.
 * - The number is digits only: else 400 `bad_request`. No live token with
 *   that number (none at all, or one whose trusted sale still runs): 404
 *   `not_found`, and nothing is read for it.
 * - Without a snapshot, or without holders to serve: 503 `unavailable`.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged; what shouldn't happen at all is, as a fixed line.
 */
export type MarketHoldersDependencies = {
  /** The server's snapshot of every live token; null if it has none that is recent enough. */
  snapshot(): Promise<ReadSnapshot | null>;
  /**
   * The token's holders from the server's holders book, asked with the
   * token's mark (market-runtime.ts: createTokenHolders); null while there
   * are none to serve.
   */
  holders(token: TokenMarket): Promise<HoldersRead | null>;
  /**
   * By wallet: the number of the Bench token it owns, where that is
   * confirmed (trader-numbers.ts). It may reject: every holder is a wallet
   * then.
   */
  partyNumbers(
    wallets: readonly Address[]
  ): Promise<ReadonlyMap<string, number>>;
};

/** The most holders an answer lists: the largest. */
export const MARKET_HOLDERS_LISTED = 20;

const CACHED = {
  "cache-control": `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

const unavailable = () =>
  errorResponse(503, "unavailable", "The holders can't be read right now");

/** A token's number as a path names it: digits, and nothing else. */
const TOKEN_NUMBER = /^[0-9]+$/;

/** A count as the route answers it: a whole number from 0. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * GET /api/market/tokens/<number>/holders (see above). `number` is the
 * path's segment as it came.
 */
export async function handleMarketHolders(
  number: string,
  deps: MarketHoldersDependencies
): Promise<Response> {
  if (typeof number !== "string" || !TOKEN_NUMBER.test(number))
    return errorResponse(400, "bad_request", "Name the token by its number");
  try {
    const snapshot = await deps.snapshot();
    if (!snapshot)
      return errorResponse(
        503,
        "unavailable",
        "Market data isn't available right now"
      );
    // Compared as text, as the token's own route does. A token whose sale
    // runs isn't among the live ones: nothing is read for it.
    const token = snapshot.tokens.find(
      (candidate) => candidate.number.toString() === number
    );
    if (!token)
      return errorResponse(404, "not_found", "No live token has this number");

    const read = await deps.holders(token);
    if (!read) return unavailable();

    // The book keeps them the largest first.
    const listed = read.holders.slice(0, MARKET_HOLDERS_LISTED);
    const numbers = await Promise.resolve()
      .then(() => deps.partyNumbers(listed.map((holder) => holder.wallet)))
      .catch(() => null);
    const holders: MarketHolder[] = listed.map(({ wallet, amount }) => {
      const tt = numbers instanceof Map ? numbers.get(wallet) : undefined;
      return {
        // The number in the wallet's place, never beside it.
        party: isCount(tt) ? { tt } : { wallet },
        amount: amount.toString(),
      };
    });
    const body: MarketHoldersPayload = {
      readAt: read.readAt,
      stale: read.stale === true,
      total: read.count,
      holders,
    };
    return Response.json(body, { headers: CACHED });
  } catch {
    // The kind of failure only: an error's text can name the RPC URL.
    console.error("[market] holders failed");
    return unavailable();
  }
}
