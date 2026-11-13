import "server-only";
import type {
  LeaderboardPayload,
  LeaderboardRow,
  LeaderboardValuesPayload,
  MarketErrorCode,
  MarketErrorPayload,
  SolUsdRate,
} from "../market/types";
import type { RankedWallet } from "./leaderboard";
import type { LeaderboardRead } from "./leaderboard-runtime";
import { amountOf, rateOf } from "./market-handlers";

/**
 * The leaderboard's two public routes (docs/docs-index.md, step 9, part 9):
 *
 *   GET /api/market/leaderboard?offset=&limit=  → a page of the ranking
 *   GET /api/market/leaderboard/values          → what each ranked wallet is worth
 *
 * Like every market route they read no session and answer the same to
 * everyone, so a browser or a CDN may keep them: public chain data, a wallet
 * with its TT number, never a name. Bench is never told which row is the
 * viewer's (decided 2026-11-12): no route answers for one wallet. The
 * viewer's browser works out its own row: its value as My Portfolio counts
 * it, and its place among the values, which everyone gets alike.
 */

/** A page's rows by default, and at the most. */
export const LEADERBOARD_PAGE = 25;
export const LEADERBOARD_PAGE_MOST = 100;
/** How long a browser or a CDN may keep an answer: the ranking is a minute old at the most anyway. */
export const LEADERBOARD_MAX_AGE_SECONDS = 15;

const CACHED = {
  "cache-control": `public, max-age=${LEADERBOARD_MAX_AGE_SECONDS}, s-maxage=${LEADERBOARD_MAX_AGE_SECONDS}`,
};
const NOT_CACHED = { "cache-control": "no-store" };

function errorResponse(status: number, code: MarketErrorCode, message: string) {
  const body: MarketErrorPayload = { error: { code, message } };
  return Response.json(body, { status, headers: NOT_CACHED });
}

export type LeaderboardDependencies = {
  /** The ranking (leaderboard-runtime.ts); null if there is none to serve. Never rejects. */
  ranking(): Promise<LeaderboardRead | null>;
  /** The SOL/USD rate; null if there is none. */
  solUsd(): Promise<SolUsdRate | null>;
};

/** A row as the routes answer it, written out field by field: never anything else. */
function rowOf(row: RankedWallet, solUsd: SolUsdRate | null): LeaderboardRow {
  return {
    rank: row.rank,
    wallet: row.wallet,
    tt: row.tt,
    value: amountOf(row.lamports, solUsd),
    trustedWith:
      row.trustedWithLamports === null
        ? null
        : amountOf(row.trustedWithLamports, solUsd),
  };
}

/** A whole number from 0 up, written the one way there is; null otherwise. */
function count(text: string | null, fallback: number): number | null {
  if (text === null) return fallback;
  if (!/^(0|[1-9][0-9]{0,8})$/.test(text)) return null;
  return Number(text);
}

/** The ranking and the rate: a rate that can't be had only takes the dollars away. */
async function read(
  deps: LeaderboardDependencies
): Promise<{ ranking: LeaderboardRead; solUsd: SolUsdRate | null } | null> {
  const [ranking, solUsd] = await Promise.all([
    deps.ranking(),
    deps.solUsd().catch(() => null),
  ]);
  return ranking ? { ranking, solUsd: rateOf(solUsd) } : null;
}

/** `GET /api/market/leaderboard?offset=&limit=`: the two as the request named them, null where it didn't. */
export async function handleLeaderboard(
  deps: LeaderboardDependencies,
  page: { offset: string | null; limit: string | null }
): Promise<Response> {
  const offset = count(page.offset, 0);
  const limit = count(page.limit, LEADERBOARD_PAGE);
  if (
    offset === null ||
    limit === null ||
    limit < 1 ||
    limit > LEADERBOARD_PAGE_MOST
  )
    return errorResponse(
      400,
      "bad_request",
      `offset is a whole number from 0, limit one from 1 to ${LEADERBOARD_PAGE_MOST}`
    );
  const found = await read(deps);
  if (!found)
    return errorResponse(
      503,
      "unavailable",
      "The leaderboard can't be worked out right now"
    );
  const { ranking, solUsd } = found;
  const body: LeaderboardPayload = {
    readAt: ranking.readAt,
    storedSince: ranking.storedSince,
    complete: ranking.complete,
    solUsd,
    total: ranking.rows.length,
    rows: ranking.rows
      .slice(offset, offset + limit)
      .map((row) => rowOf(row, solUsd)),
  };
  return Response.json(body, { headers: CACHED });
}

/** `GET /api/market/leaderboard/values`: every ranked wallet's worth, the most first, without the wallets. */
export async function handleLeaderboardValues(
  deps: Pick<LeaderboardDependencies, "ranking">
): Promise<Response> {
  const ranking = await deps.ranking();
  if (!ranking)
    return errorResponse(
      503,
      "unavailable",
      "The leaderboard can't be worked out right now"
    );
  const body: LeaderboardValuesPayload = {
    readAt: ranking.readAt,
    values: ranking.rows.map((row) => row.lamports.toString()),
  };
  return Response.json(body, { headers: CACHED });
}
