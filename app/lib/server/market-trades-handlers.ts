import "server-only";
import type { Address } from "@solana/kit";
import { lamportsToSol } from "../market/numbers";
import type {
  MarketErrorCode,
  MarketErrorPayload,
  MarketTrade,
  MarketTradesPayload,
} from "../market/types";
import type { TokenMarket } from "./market-chain";
import { MARKET_MAX_AGE_SECONDS, type ReadSnapshot } from "./market-handlers";
import type { TradesPage } from "./pool-trades";

/**
 * GET /api/market/tokens/<number>/trades, and with `?before=<cursor>` the
 * page before one already had (the route file passes the real
 * dependencies; tests pass their own).
 *
 * - Public and read-only, for anyone: a live token's trades as the chain
 *   has them (pool-trades.ts), 25 a page, the newest first. No session is
 *   read, and nothing is taken from the request but the token's number and
 *   the cursor.
 * - **Who traded is a token number or a wallet, never a name.** A trader
 *   whose wallet owns a Bench token, by the chain and by Bench's own record
 *   of whose wallet it is, is given as that token's number, without the
 *   wallet (trader-numbers.ts). Any other is the wallet that signed, as the
 *   chain shows it. Who is behind a number is for the lists of people to
 *   say, to whoever may see it (docs/docs-index.md, step 9).
 * - The number is digits only, and a cursor is what an earlier page gave:
 *   else 400 `bad_request`. No live token with that number: 404
 *   `not_found`. A cursor this server can't place any more (it started
 *   again, or the list did): 410 `gone`, and the page asks for the newest
 *   again.
 * - Without a snapshot, or without any trades to serve: 503 `unavailable`.
 * - Amounts are in SOL only: the dollar rate of a past moment isn't kept.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged; what shouldn't happen at all is, as a fixed line.
 */
export type MarketTradesDependencies = {
  /** The server's snapshot of every live token; null if it has none that is recent enough. */
  snapshot(): Promise<ReadSnapshot | null>;
  /** The token's newest trades (pool-trades.ts); null if there are none to serve. */
  newest(token: TokenMarket): Promise<TradesPage | null>;
  /** The trades before `cursor`; null if the cursor is none of this token's. */
  before(token: TokenMarket, cursor: string): Promise<TradesPage | null>;
  /**
   * By wallet: the number of the Bench token it owns, where that is
   * confirmed (trader-numbers.ts). It may reject: every trader is a wallet
   * then.
   */
  traderNumbers(
    wallets: readonly Address[]
  ): Promise<ReadonlyMap<string, number>>;
};

const CACHED = {
  "cache-control": `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

/** A token's number as a path names it: digits, and nothing else. */
const TOKEN_NUMBER = /^[0-9]+$/;
/**
 * What a cursor may look like before the reader is asked about it: letters,
 * digits and a colon, not too many. The reader knows its own cursors and
 * checks each (pool-trades.ts); this only keeps anything else from
 * reaching it.
 */
const CURSOR = /^[0-9A-Za-z:]{1,128}$/;

/** A count as the route answers it: a whole number from 0. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * GET /api/market/tokens/<number>/trades (see above). `number` is the
 * path's segment as it came, `before` the query's value or null.
 */
export async function handleMarketTrades(
  number: string,
  before: string | null,
  deps: MarketTradesDependencies
): Promise<Response> {
  if (typeof number !== "string" || !TOKEN_NUMBER.test(number))
    return errorResponse(400, "bad_request", "Name the token by its number");
  if (before !== null && (typeof before !== "string" || !CURSOR.test(before)))
    return errorResponse(400, "bad_request", "Not a page of trades");
  try {
    const snapshot = await deps.snapshot();
    if (!snapshot)
      return errorResponse(
        503,
        "unavailable",
        "Market data isn't available right now"
      );
    // Compared as text, as the token's own route does.
    const token = snapshot.tokens.find(
      (candidate) => candidate.number.toString() === number
    );
    if (!token)
      return errorResponse(404, "not_found", "No live token has this number");

    const page =
      before === null
        ? await deps.newest(token)
        : await deps.before(token, before);
    if (!page)
      return before === null
        ? errorResponse(
            503,
            "unavailable",
            "The trades can't be read right now"
          )
        : errorResponse(
            410,
            "gone",
            "This page of trades is gone: ask for the newest again"
          );

    const wallets = [...new Set(page.trades.map((trade) => trade.trader))];
    const numbers = await Promise.resolve()
      .then(() => deps.traderNumbers(wallets))
      .catch(() => null);
    const trades: MarketTrade[] = page.trades.map((trade) => {
      const tt = numbers instanceof Map ? numbers.get(trade.trader) : undefined;
      return {
        signature: trade.signature,
        ordinal: trade.ordinal,
        at: trade.blockTime,
        side: trade.side,
        amount: {
          sol: lamportsToSol(trade.lamports),
          lamports: trade.lamports.toString(),
        },
        tokens: trade.tokens.toString(),
        // The number in the wallet's place, never beside it.
        trader: isCount(tt) ? { tt } : { wallet: trade.trader },
      };
    });
    const body: MarketTradesPayload = {
      readAt: page.readAt,
      stale: page.stale,
      trades,
      older: page.older,
    };
    return Response.json(body, { headers: CACHED });
  } catch {
    console.error("[market] trades failed");
    return errorResponse(
      503,
      "unavailable",
      "The trades can't be read right now"
    );
  }
}
