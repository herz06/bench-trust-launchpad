import type { MarketTrade, MarketTradesPayload } from "./types";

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
