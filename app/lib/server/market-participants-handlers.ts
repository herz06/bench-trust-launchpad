import "server-only";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type {
  MarketErrorCode,
  MarketErrorPayload,
  MarketParticipant,
  MarketParticipantsPayload,
  SolUsdRate,
} from "../market/types";
import {
  amountOf,
  MARKET_MAX_AGE_SECONDS,
  rateOf,
  type MarketSaleDependencies,
  type ReadSnapshot,
} from "./market-handlers";
import type { SaleFigures, SaleParticipantsRead } from "./sale-book";

/**
 * GET /api/market/tokens/<number>/participants (the route file passes the
 * real dependencies; tests pass their own).
 *
 * - Public and read-only, for anyone: who has put money into a token's
 *   trusted sale while it runs, as the chain has it (sale-book.ts): the
 *   tickets of its mint that hold a deposit, the largest first, 100 at the
 *   most, with how many there are in all. No session is read, and nothing
 *   is taken from the request but the token's number in the path.
 * - `{ readAt, stale, total, participants }`. `readAt` is when the list was
 *   read. It is read again only once the sale's figures have changed, so
 *   it can be old and still the sale's as it is. `stale` says that a newer
 *   list is due and isn't in: its read failed, or hasn't begun yet (the
 *   server begins one such read a second, of all sales together).
 * - **A participant is a token number or a wallet, never a name.** A
 *   depositor whose wallet owns a Bench token, by the chain and by Bench's
 *   own record of whose wallet it is, is given as that token's number,
 *   without the wallet (trader-numbers.ts). Any other is the wallet that
 *   deposited, as the chain shows it. Who is behind a number is for the
 *   lists of people to say, to whoever may see it (docs/docs-index.md,
 *   step 9). Nothing of the token's owner is answered.
 * - For a token whose sale runs: open, closed with the launch on its way,
 *   or lapsed. The number is digits only: else 400 `bad_request`. A live
 *   token, and a number no token has: 404 `not_found` (the participants of
 *   a launched sale come with a later part). A token is live here as soon
 *   as its own state says so, which can be up to a minute before the
 *   server's list does: its tickets are being paid out and closed by then.
 * - Without a snapshot, the sale's figures or its participants: 503
 *   `unavailable`.
 * - Every amount comes in SOL and in dollars at the server's SOL/USD rate;
 *   without a rate every `usd` is null.
 *
 * Errors answer `{ error: { code, message } }`. Nothing a visitor does is
 * logged; what shouldn't happen at all is, as a fixed line.
 */
export type MarketParticipantsDependencies = MarketSaleDependencies & {
  /** The server's snapshot of every live token; null if it has none that is recent enough. */
  snapshot(): Promise<ReadSnapshot | null>;
  /** The SOL/USD rate; null if there is none. It may reject: no dollars then. */
  solUsd(): Promise<SolUsdRate | null>;
  /**
   * That sale's participants as they stand at `figures`, the sale's figures
   * this route was given (sale-book.ts); null while none can be served,
   * and for a number the list has no sale for.
   */
  saleParticipants(
    number: string,
    figures: SaleFigures
  ): Promise<SaleParticipantsRead | null>;
  /**
   * By wallet: the number of the Bench token it owns, where that is
   * confirmed (trader-numbers.ts). It may reject: every participant is a
   * wallet then.
   */
  partyNumbers(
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

const notFound = () =>
  errorResponse(
    404,
    "not_found",
    "No token with this number has a Trusted Sale that runs"
  );
const unavailable = () =>
  errorResponse(503, "unavailable", "The participants can't be read right now");

/** A token's number as a path names it: digits, and nothing else. */
const TOKEN_NUMBER = /^[0-9]+$/;

/** A count as the route answers it: a whole number from 0. */
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * GET /api/market/tokens/<number>/participants (see above). `number` is the
 * path's segment as it came.
 */
export async function handleMarketParticipants(
  number: string,
  deps: MarketParticipantsDependencies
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
    // Compared as text, as the token's own route does. A live token's sale
    // is over, and the list has no sale for a number without a token:
    // neither sets off a read.
    if (
      snapshot.tokens.some(
        (candidate) => candidate.number.toString() === number
      )
    )
      return notFound();
    if (!(await deps.listedSale(number))) return notFound();

    // What the token's own state says now: the list can be a minute old.
    // Once it says live the sale is over, whenever it was closed.
    const figures = await deps.saleFigures(number);
    if (!figures) return unavailable();
    if (figures.phase === SalePhase.Live) return notFound();

    // At the figures just read: the list is read again only where they
    // have changed since it was.
    const read = await deps.saleParticipants(number, figures);
    if (!read) return unavailable();

    const wallets = read.participants.map((participant) => participant.wallet);
    const [numbers, solUsd] = await Promise.all([
      Promise.resolve()
        .then(() => deps.partyNumbers(wallets))
        .catch(() => null),
      Promise.resolve()
        .then(() => deps.solUsd())
        .catch(() => null),
    ]);
    const rate = rateOf(solUsd);
    const participants: MarketParticipant[] = read.participants.map(
      ({ wallet, lamports }) => {
        const tt = numbers instanceof Map ? numbers.get(wallet) : undefined;
        return {
          // The number in the wallet's place, never beside it.
          party: isCount(tt) ? { tt } : { wallet },
          amount: amountOf(lamports, rate),
        };
      }
    );
    const body: MarketParticipantsPayload = {
      readAt: read.readAt,
      stale: read.stale === true,
      total: read.total,
      participants,
    };
    return Response.json(body, { headers: CACHED });
  } catch {
    console.error("[market] participants failed");
    return unavailable();
  }
}
