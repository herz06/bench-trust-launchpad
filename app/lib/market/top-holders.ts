import { tokenLabel, type People } from "../people/join";
import { formatTokens } from "../trade/amounts";
import { supplyShareLabel } from "./token-page";
import type { MarketHolder, MarketHoldersPayload } from "./types";

/**
 * A live token's largest holders as its page lists them
 * (app/components/site/top-holders.tsx), worked out in the browser from
 * the public route's answer, which is the same for everyone, and the
 * viewer's lists of people (people/join.ts). Pure, so the page only draws
 * it.
 */

/** One holder as a row of the list. */
export type TopHolderRow = {
  /** What tells the row from the others: the token number, or the wallet. */
  key: string;
  /** The holder's place, 1 for the largest. */
  rank: number;
  /**
   * A token number as the page names it ("TT 12", or "TT 12 (@lena)" where
   * the viewer may see who is behind it), or the bare wallet.
   */
  holder: { label: string } | { wallet: string };
  /** Its share of the fixed supply: "0.12%". */
  share: string;
  /** Its tokens: "1,234,567"; "—" for what is no amount. */
  tokens: string;
};

/**
 * The rows, in the route's order: the largest first. A person is put to a
 * token number only from `people`, which holds only those the viewer may
 * see (their own lists and the public profiles); the route names nobody.
 */
export function topHolderRows(
  holders: readonly MarketHolder[],
  people: People
): TopHolderRow[] {
  return holders.map(({ party, amount }, index) => ({
    key: "tt" in party ? `tt${party.tt}` : party.wallet,
    rank: index + 1,
    holder:
      "tt" in party
        ? { label: tokenLabel(party.tt, people.get(party.tt)) }
        : { wallet: party.wallet },
    share: supplyShareLabel(amount),
    tokens: /^[0-9]+$/.test(amount) ? formatTokens(BigInt(amount)) : "—",
  }));
}

/**
 * "The largest 20 of 1,234 holders are shown.", where the list leaves some
 * of the token's holders out; null where it holds them all.
 */
export function shownOfTotal(
  list: Pick<MarketHoldersPayload, "holders" | "total">
): string | null {
  const shown = list.holders.length;
  if (shown === 0 || list.total <= shown) return null;
  return `The largest ${shown.toLocaleString("en-US")} of ${list.total.toLocaleString("en-US")} holders are shown.`;
}
