import type { KnownPerson } from "../identity/types";
import { formatPct, money, priceLabel } from "../money";
import type {
  MarketAmount,
  MarketMapPayload,
  MarketToken,
  MarketTokensPayload,
} from "../market/types";
import { tokenLabel, type People } from "../people/join";

/**
 * The Map tab's points and lines for one viewer (docs/README__Bench.md,
 * Map; decided 2026-12-03). Three sources, joined here in the browser:
 *
 * - **the map** (GET /api/me/map, for founders only until the Map opens to
 *   everyone): every token on Bench's list, live or in its trusted sale,
 *   and every connection that may be drawn, by token number. The same for
 *   every founder, and numbers only;
 * - **the live tokens' figures** (GET /api/market/tokens, the Trade page's
 *   5-second data): price, market cap, 24h change and what each owner is
 *   trusted with;
 * - **the people this viewer may see** (app/lib/hooks/use-people.ts): the
 *   public profiles, and for a signed-in member themselves and their
 *   connections. The Trade page's rule: a person is put to a token only
 *   where its owner is confirmed.
 *
 * Every token and every member with a connection is one point, by its
 * number: a live token, a token in its trusted sale, or a member whose
 * token isn't open yet. A point's size follows what its owner is trusted
 * with, its area relative to the largest (a square-root scale): 0 for
 * nothing, for a token in its sale (until it launches, decided 2026-12-03)
 * and for a member without a token, 1 for the largest.
 */

/** What a point stands for. */
export type MapPointKind = "live" | "sale" | "none";

export type MapPoint = {
  /** The n in "TT n". */
  number: number;
  /** A live token, a token in its trusted sale, or a member whose token isn't open yet. */
  kind: MapPointKind;
  /** The token's address; null for a member without a token. */
  mint: string | null;
  /** A live token's figures, as the Trade page has them; null for the others and until they come. */
  token: MarketToken | null;
  /** The person behind the number, where this viewer may see them. */
  person: KnownPerson | null;
  /** From 0 (the smallest circle) to 1 (the largest): the square root of trusted-with over the largest's. */
  size: number;
  /** The signed-in viewer's own point. */
  self: boolean;
  /** "TT 5", or "TT 5 (@lena)" where the viewer may see who it is. */
  label: string;
};

/** A connection between two points, by their numbers, the smaller first. */
export type MapLine = {
  from: number;
  to: number;
  /** One of the signed-in viewer's own connections. */
  mine: boolean;
};

export type MapModel = {
  /** Every point, the lowest number first. */
  points: MapPoint[];
  lines: MapLine[];
  /** How many of the points are tokens, live or in their sale. */
  tokens: number;
  /** How many points there are of each kind: the map's key counts them. */
  counts: Record<MapPointKind, number>;
  /**
   * What the token trusted with the most is trusted with: the largest
   * circle, as the key says. Null where no token on the map is trusted with
   * anything yet, and until the live tokens' figures have come.
   */
  largest: MarketAmount | null;
  /** False where the server had more connections than one answer carries. */
  complete: boolean;
};

/** What `lamports` (a decimal string) is as a number; 0 where it isn't one. */
function amountOf(lamports: string): number {
  const value = Number(lamports);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

export function mapModel(input: {
  map: MarketMapPayload;
  /** The live tokens' figures; null until they come. */
  market: MarketTokensPayload | null;
  people: People;
  /** The signed-in viewer's own token number; null for nobody signed in. */
  viewer: number | null;
}): MapModel {
  const { map, market, people, viewer } = input;
  const listed = new Map(map.tokens.map((token) => [token.number, token]));
  const live = new Map(
    (market?.tokens ?? []).map((token) => [token.number, token])
  );
  // Every token of both lists and every member with a line, once.
  const numbers = new Set<number>([...listed.keys(), ...live.keys()]);
  for (const [from, to] of map.links) {
    numbers.add(from);
    numbers.add(to);
  }

  /** A live token's figures, where the two lists agree that it is this token. */
  const figuresOf = (number: number): MarketToken | null => {
    const token = live.get(number);
    if (!token) return null;
    const onMap = listed.get(number);
    return onMap && onMap.mint !== token.mint ? null : token;
  };

  // The largest trusted-with on the map sets the scale.
  let largest = 0;
  let largestAmount: MarketAmount | null = null;
  for (const number of numbers) {
    const token = figuresOf(number);
    const trusted = token ? amountOf(token.trustedWith.lamports) : 0;
    if (token && trusted > largest) {
      largest = trusted;
      largestAmount = token.trustedWith;
    }
  }

  const points: MapPoint[] = [...numbers]
    .sort((a, b) => a - b)
    .map((number) => {
      const onMap = listed.get(number);
      const token = figuresOf(number);
      const kind: MapPointKind = token
        ? "live"
        : onMap
          ? onMap.live
            ? "live"
            : "sale"
          : "none";
      // A token's owner must be confirmed by every list that has it; a
      // member without a token is the member with that number.
      const confirmed =
        kind === "none" ||
        ((onMap?.ownerConfirmed ?? true) && (token?.ownerConfirmed ?? true));
      const person = confirmed ? (people.get(number) ?? null) : null;
      const trusted = token ? amountOf(token.trustedWith.lamports) : 0;
      return {
        number,
        kind,
        mint: token?.mint ?? onMap?.mint ?? null,
        token,
        person,
        size: largest > 0 ? Math.sqrt(trusted / largest) : 0,
        self: viewer !== null && number === viewer,
        label: tokenLabel(number, person ?? undefined),
      };
    });

  const lines = map.links.map(([from, to]) => ({
    from,
    to,
    mine: viewer !== null && (from === viewer || to === viewer),
  }));

  const counts: Record<MapPointKind, number> = { live: 0, sale: 0, none: 0 };
  for (const point of points) counts[point.kind] += 1;

  return {
    points,
    lines,
    tokens: counts.live + counts.sale,
    counts,
    largest: largestAmount,
    complete: map.complete,
  };
}

/** One figure on a point's card. */
export type MapFigure = {
  label: string;
  value: string;
  /** A change's direction, for its color; none for the others. */
  tone?: "up" | "down";
};

/** What a point's card says (hover-card.tsx). */
export type MapCard = {
  heading: string;
  /** What the point stands for, as the card's pill says it (STATUS_LABEL). */
  status: MapPointKind;
  /** A live token's price, market cap, 24h change and what it is trusted with; null for the others. */
  figures: MapFigure[] | null;
  /** "…" in place of the figures while a live token's haven't come; null otherwise. */
  note: string | null;
  /** The token's address, to copy; null without a token. */
  mint: string | null;
};

/** A point's status in the words of the site's pills (the Connections page's Live and Trusted Sale). */
export const STATUS_LABEL: Record<MapPointKind, string> = {
  live: "Live",
  sale: "Trusted Sale",
  none: "No token yet",
};

/**
 * A point's card, in the Trade page's formats: dollars, SOL where there's
 * no rate, "—" without a 24h figure. A live token's card says what it is
 * trusted with too: the figure its circle's size shows.
 */
export function mapCard(point: MapPoint): MapCard {
  const { token } = point;
  if (point.kind === "live" && token) {
    const change = token.trend?.change24hPct ?? null;
    return {
      heading: point.label,
      status: "live",
      figures: [
        { label: "Price", value: priceLabel(token.price) },
        { label: "Market cap", value: money(token.marketCap) },
        change === null
          ? { label: "24h", value: "—" }
          : {
              label: "24h",
              value: formatPct(change),
              tone: change >= 0 ? "up" : "down",
            },
        { label: "Trusted with", value: money(token.trustedWith) },
      ],
      note: null,
      mint: point.mint,
    };
  }
  return {
    heading: point.label,
    status: point.kind,
    figures: null,
    // The pill says what a token in its sale or a member without a token
    // is; a live token's figures are still on their way.
    note: point.kind === "live" ? "…" : null,
    mint: point.mint,
  };
}
