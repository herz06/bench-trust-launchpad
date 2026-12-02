import type { KnownPerson } from "../identity/types";
import { formatSol, formatUsd } from "../money";
import { handleOf, tokenLabel, type People } from "../people/join";
import type { MarketAmount, MarketToken } from "./types";

/**
 * The Trade page's list, worked out in the browser from what the routes
 * give: the live tokens' numbers (the same for everyone), and who the viewer
 * may see behind them (people/join.ts). Pure, so the page only draws it.
 */

/** How the list is cut and ordered. */
export type TradeFilter = "trending" | "mcap" | "new" | "public" | "anon";

export type TradeRow = {
  token: MarketToken;
  /** "TT 12", or "TT 12 (@lena)" where the viewer may see the owner. */
  label: string;
  /** Who is behind the token, where the viewer may see them. */
  owner: KnownPerson | null;
  /** The owner has pulled this token's liquidity at least once: the red circle, for good. */
  pulled: boolean;
  /**
   * The viewer's own connections among the owner's connections, and first
   * of all the viewer themselves where they are one of them (the user,
   * 2026-12-02: "I should see myself as a connection of another person").
   */
  mutual: KnownPerson[];
  /**
   * The public profiles among the owner's connections that `mutual` doesn't
   * hold, lowest number first (the user, 2026-12-02: "public profiles (like
   * scootlesai) should be visible there with image"). The row draws them
   * after `mutual`, by their picture.
   */
  publicConnections: KnownPerson[];
};

const lamports = (amount: MarketAmount) => BigInt(amount.lamports);

/** The largest market cap first; the lower number first where two are equal. */
function byMarketCap(a: MarketToken, b: MarketToken): number {
  const [capA, capB] = [lamports(a.marketCap), lamports(b.marketCap)];
  if (capA !== capB) return capA > capB ? -1 : 1;
  return a.number - b.number;
}

/** Dollars traded in the last 24 hours, where GeckoTerminal has a figure (types.ts: MarketTrend). */
const volumeOf = (token: MarketToken): number | null => {
  const volume = token.trend?.volume24hUsd;
  return typeof volume === "number" && Number.isFinite(volume) && volume >= 0
    ? volume
    : null;
};

/**
 * Trending (decided 2026-11-14): the most traded in the last 24 hours
 * first. Tokens without a 24h figure (all of them on devnet, where the
 * server asks GeckoTerminal nothing) come after those with one, by market
 * cap.
 */
function byVolume(a: MarketToken, b: MarketToken): number {
  const [volumeA, volumeB] = [volumeOf(a), volumeOf(b)];
  if (volumeA !== null && volumeB !== null && volumeA !== volumeB)
    return volumeB - volumeA;
  if ((volumeA === null) !== (volumeB === null))
    return volumeA === null ? 1 : -1;
  return byMarketCap(a, b);
}

/** The newest launch first; the lower number first where two are equal. */
function byLaunch(a: MarketToken, b: MarketToken): number {
  return b.launchedAt - a.launchedAt || a.number - b.number;
}

/**
 * Whether a token answers a search: its number ("12", "TT 12", "tt12"), or
 * a part of the handle or name of its owner, where the viewer may see them.
 * A search never finds an owner the viewer may not see.
 */
function matches(
  token: MarketToken,
  owner: KnownPerson | null,
  search: string
): boolean {
  const query = search.trim().toLowerCase();
  if (query === "") return true;
  const number = /^(?:tt\s*)?([0-9]+)$/.exec(query);
  if (number) return token.number === Number(number[1]);
  if (!owner) return false;
  const text = query.replace(/^@/, "");
  return [handleOf(owner), owner.xHandle, owner.name ?? ""].some((field) =>
    field.toLowerCase().includes(text)
  );
}

/**
 * Who is behind a token, live or in its trusted sale, for this viewer: the
 * person the lists hold for its number, and only where the market answer
 * says the token's owner is confirmed. The lists go by number, and one that the page still holds
 * from before a token was live can't know whose that token turned out to
 * be on the chain: the token's own answer does.
 */
export function ownerOf(
  token: Pick<MarketToken, "number" | "ownerConfirmed">,
  people: People
): KnownPerson | null {
  return token.ownerConfirmed ? (people.get(token.number) ?? null) : null;
}

export function tradeRows(input: {
  tokens: readonly MarketToken[];
  people: People;
  /** The numbers of the tokens whose owner's profile everyone may see. */
  publicNumbers: ReadonlySet<number>;
  /** By token number: the numbers of the viewer's connections connected to its owner. */
  mutual: Readonly<Record<string, readonly number[]>>;
  /** By token number: the numbers of the public profiles connected to its owner. */
  publicConnected?: Readonly<Record<string, readonly number[]>>;
  filter: TradeFilter;
  search: string;
}): TradeRow[] {
  const { tokens, people, publicNumbers, mutual, filter, search } = input;
  const publicConnected = input.publicConnected ?? {};
  // The viewer's own entry, where the lists hold one: a member's own
  // people name them first (people-handlers.ts).
  const self =
    [...people.values()].find((person) => person.relation === "self") ?? null;
  return tokens
    .filter((token) => {
      if (filter === "public")
        return token.ownerConfirmed && publicNumbers.has(token.number);
      if (filter === "anon") return ownerOf(token, people) === null;
      return true;
    })
    .filter((token) => matches(token, ownerOf(token, people), search))
    .sort(
      filter === "new"
        ? byLaunch
        : filter === "trending"
          ? byVolume
          : byMarketCap
    )
    .map((token) => {
      const owner = ownerOf(token, people);
      // Whose connections they are is the owner's: none for a token
      // whose owner isn't confirmed.
      const theirs = (
        token.ownerConfirmed ? (mutual[String(token.number)] ?? []) : []
      ).flatMap((number) => {
        const person = people.get(number);
        return person ? [person] : [];
      });
      // A viewer connected with the owner is one of the owner's
      // connections: drawn first, by their own picture.
      const mine =
        self && owner?.relation === "connection"
          ? [self, ...theirs.filter((person) => person !== self)]
          : theirs;
      const drawn = new Set(mine.map((person) => person.tokenNumber));
      const publicConnections = (
        token.ownerConfirmed
          ? (publicConnected[String(token.number)] ?? [])
          : []
      ).flatMap((number) => {
        const person = drawn.has(number) ? undefined : people.get(number);
        if (person) drawn.add(number);
        return person ? [person] : [];
      });
      return {
        token,
        label: tokenLabel(token.number, owner ?? undefined),
        owner,
        pulled: token.pulls > 0,
        mutual: mine,
        publicConnections,
      };
    });
}

/**
 * The Trade page's "24h volume" tile: the dollars traded in the last 24
 * hours over every token that has a figure; "—" where none has (devnet).
 */
export function volumeTotalLabel(tokens: readonly MarketToken[]): string {
  const volumes = tokens.flatMap((token) => {
    const volume = volumeOf(token);
    return volume === null ? [] : [volume];
  });
  return volumes.length === 0
    ? "—"
    : formatUsd(volumes.reduce((sum, volume) => sum + volume, 0));
}

/**
 * Several amounts as one figure for a tile: in dollars where every one of
 * them has a dollar figure, in SOL otherwise.
 */
export function totalLabel(amounts: readonly MarketAmount[]): string {
  const everyOneInDollars = amounts.every((amount) => amount.usd !== null);
  if (everyOneInDollars)
    return formatUsd(
      amounts.reduce((sum, amount) => sum + Number(amount.usd), 0)
    );
  return formatSol(amounts.reduce((sum, amount) => sum + lamports(amount), 0n));
}
