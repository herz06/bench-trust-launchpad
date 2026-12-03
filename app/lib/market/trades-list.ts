import type { MarketPull, MarketTrade, MarketTradesPayload } from "./types";

/**
 * A token's trades as its page lists them, put together from the pages the
 * route gives (app/components/site/token-view.tsx): the newest page, asked
 * for again every few seconds, and the older pages a visitor has loaded
 * below it. Pure, so the page only draws it.
 *
 * New trades come in on top while someone reads further down. The newest
 * page then no longer starts where it did, so the pages are joined by the
 * trades themselves, never by their place: a list has no gap and no trade
 * twice.
 */
export type TradesList = {
  /** The newest first. */
  trades: MarketTrade[];
  /** What to ask the next older page with; null at the list's end. */
  older: string | null;
};

/** What names a trade: its transaction and its place in it. */
export const tradeKey = (trade: MarketTrade): string =>
  `${trade.signature}:${trade.ordinal}`;

/**
 * The list with a newest page that has just been read.
 * - The first page of a list is the list.
 * - A page that reaches into the list puts what is new on top of it.
 * - A page that doesn't (more new trades than a page holds) starts the
 *   list again from the newest: what lay between isn't known.
 * - A page with no trades changes nothing in a list that has some: a
 *   server that is behind is not believed over what was already read.
 */
export function withNewest(
  list: TradesList | null,
  page: Pick<MarketTradesPayload, "trades" | "older">
): TradesList {
  if (!list || list.trades.length === 0)
    return { trades: [...page.trades], older: page.older };
  if (page.trades.length === 0) return list;
  const listed = new Set(list.trades.map(tradeKey));
  const reaches = page.trades.findIndex((trade) => listed.has(tradeKey(trade)));
  if (reaches === -1) return { trades: [...page.trades], older: page.older };
  if (reaches === 0) return list;
  return {
    trades: [...page.trades.slice(0, reaches), ...list.trades],
    older: list.older,
  };
}

/**
 * The list with the next older page below it. `askedWith` is the cursor
 * the page was asked for with: if the list's end is no longer there (the
 * list started again from the newest while the page was on its way), the
 * page belongs to a list that is gone, and isn't put under this one.
 */
export function withOlder(
  list: TradesList,
  askedWith: string,
  page: Pick<MarketTradesPayload, "trades" | "older">
): TradesList {
  if (list.older !== askedWith) return list;
  const listed = new Set(list.trades.map(tradeKey));
  return {
    trades: [
      ...list.trades,
      ...page.trades.filter((trade) => !listed.has(tradeKey(trade))),
    ],
    older: page.older,
  };
}

/**
 * One row of a token's Trades tab: a trade, or a pull by the token's owner
 * (the user, 2026-12-03: "yes a pull row in trades"). A pull isn't a
 * trade, so the trades route doesn't give it (app/lib/server/pool-trades.ts:
 * Bench's own swaps are none); the token's own route does, in
 * `pullHistory`.
 */
export type TradesRow =
  | { kind: "trade"; key: string; at: number | null; trade: MarketTrade }
  | { kind: "pull"; key: string; at: number; pull: MarketPull };

/**
 * The trades with the token's pulls among them, the newest first. A pull
 * goes above the first trade it is newer than, or as new as. One older than
 * every trade listed waits while older trades can still be loaded, and
 * comes at the end once there are none left to load: a pull is never shown
 * out of its place. A trade whose time isn't known stays where the route
 * put it. Null while the trades are being read.
 */
export function rowsWithPulls(
  trades: readonly MarketTrade[] | null,
  pulls: readonly MarketPull[] | null | undefined,
  more: boolean
): TradesRow[] | null {
  if (trades === null) return null;
  const waiting = [...(pulls ?? [])].sort((a, b) => b.at - a.at);
  const pullRow = (pull: MarketPull): TradesRow => ({
    kind: "pull",
    key: `pull:${pull.signature}`,
    at: pull.at,
    pull,
  });
  const rows: TradesRow[] = [];
  let next = 0;
  for (const trade of trades) {
    if (trade.at !== null)
      while (next < waiting.length && waiting[next].at >= trade.at)
        rows.push(pullRow(waiting[next++]));
    rows.push({ kind: "trade", key: tradeKey(trade), at: trade.at, trade });
  }
  if (!more) while (next < waiting.length) rows.push(pullRow(waiting[next++]));
  return rows;
}

/**
 * What a pull took out of the pool for its owner: what it paid into their
 * wallet and what it left them in the token's SOL vault, in lamports; null
 * where neither was read.
 */
export function pullTakenOut(pull: MarketPull): { lamports: string } | null {
  if (pull.paid === null && pull.kept === null) return null;
  const lamports = (amount: MarketPull["paid"]) =>
    amount !== null && /^[0-9]+$/.test(amount.lamports)
      ? BigInt(amount.lamports)
      : 0n;
  return { lamports: (lamports(pull.paid) + lamports(pull.kept)).toString() };
}
