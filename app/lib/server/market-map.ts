import "server-only";
import { createCachedRead } from "./cached-read";
import {
  confirmOwners,
  DIRECTORY_READ_TIMEOUT_MS,
  type ListedToken,
} from "./token-directory";
import { within } from "./within";

/**
 * The map as the server keeps it, for GET /api/me/map
 * (market-map-handlers.ts; docs/README__Bench.md, Map): every token on
 * Bench's list, live or in its trusted sale, and every connection between
 * members, by token number, also between two tokens still in their sale
 * (decided 2026-12-03, docs/connections-and-approvals.md §1, item 2); names
 * stay private. Until the Map opens to everyone, only founders are given
 * it (decided 2026-12-06): the route checks, not this read, which is the
 * same for all of them and holds nothing of any viewer.
 *
 * - **The tokens** are the market's own list (market-runtime.ts:
 *   listedTokens), which leaves out Bench's hidden trial tokens. Each
 *   token's owner is confirmed by the token directory's one rule
 *   (token-directory.ts: confirmOwners): the wallet its state names is the
 *   wallet of the member whose token number this is.
 * - **The lines** are the connections up to the public 10-minute mark, as
 *   pairs of the two members' token numbers (connections.ts:
 *   connectionGraph). A number that no token has is a member whose token
 *   isn't open yet. Left out: a line that touches a hidden trial number,
 *   and one that touches a token whose owner isn't confirmed. Such a token
 *   is drawn without lines, as its Trade row has no people: its number may
 *   not be anyone's.
 * - A number that the list has more than once is no one token: it is left
 *   out, with its lines.
 *
 * Read when it is first asked for and again at most every minute, however
 * many ask, with one read in flight: the list is the market's (read once a
 * minute anyway), then the owners' wallets and the connections from the
 * database, 3 seconds for both. A read that fails is logged as one line,
 * never with its error's text, and the map before it is served for up to
 * 10 minutes from its read: tokens and connections are never removed, so it
 * can only lack the newest. With nothing to serve, the next read is tried
 * 15 seconds later.
 *
 * What it keeps of a member is their token number: the owners' wallets and
 * Bench's ids for them stay inside the read.
 */

/** A token on the server's list, live or in its sale, with its owner's wallet (market-runtime.ts: listedTokens). */
export type MapListedToken = ListedToken & { live: boolean };

/** A token as the map has it: nothing of its owner but whether Bench has confirmed them. */
export type MapToken = {
  number: number;
  mint: string;
  /** Whether the list has it as live: up to a minute old. */
  live: boolean;
  ownerConfirmed: boolean;
};

/** The map as the server keeps it. */
export type MapRead = {
  /** Unix time, in seconds, when the read began. */
  readAt: number;
  /** Every token on the list, the lowest number first, each number once. */
  tokens: readonly MapToken[];
  /** The lines that may be drawn: pairs of token numbers, the smaller first, in the order of the numbers. */
  links: readonly (readonly [number, number])[];
  /** False where the database had more pairs than one read takes (connections.ts: CONNECTION_GRAPH_LIMIT). */
  complete: boolean;
};

/** The least time between two reads of the map: as for the counts of connections, whose mark it is counted up to. */
export const MAP_REFRESH_MS = 60_000;
/** After a read that failed and left no map to serve, the next one. */
export const MAP_RETRY_MS = 15_000;
/** How long a map is served while the reads after it fail, from when it was read. */
export const MAP_STALE_MS = 10 * 60_000;
/** How long the database gets for one read: as long as for the counts. */
export const MAP_READ_TIMEOUT_MS = DIRECTORY_READ_TIMEOUT_MS;

/**
 * The map from one read of its sources (see above). `members` is by wallet,
 * as wallets.ts finds them; `hidden` says which numbers are Bench's hidden
 * trial tokens'.
 */
export function assembleMap(input: {
  listed: readonly MapListedToken[];
  members: ReadonlyMap<string, { id: string; tokenNumber: number }>;
  graph: {
    links: readonly (readonly [number, number])[];
    complete: boolean;
  };
  hidden(number: number): boolean;
}): Omit<MapRead, "readAt"> {
  const owners = confirmOwners(input.listed, input.members);
  const timesNumbered = new Map<number, number>();
  for (const { number } of input.listed)
    timesNumbered.set(number, (timesNumbered.get(number) ?? 0) + 1);
  const tokens: MapToken[] = [];
  /** The numbers on the list whose owner isn't confirmed: no line may touch them. */
  const unconfirmed = new Set<number>();
  for (const { number, mint, live } of input.listed) {
    if (input.hidden(number)) continue;
    const owner = owners.get(mint);
    const ownerConfirmed =
      owner !== undefined && owner.number === number && owner.memberId !== null;
    if (!ownerConfirmed) unconfirmed.add(number);
    if (timesNumbered.get(number) !== 1) continue;
    // Written out: nothing of the owner goes on.
    tokens.push({ number, mint, live, ownerConfirmed });
  }
  tokens.sort((a, b) => a.number - b.number);
  const drawn = (number: number) =>
    !input.hidden(number) && !unconfirmed.has(number);
  const links = input.graph.links
    .filter(([low, high]) => drawn(low) && drawn(high))
    .map(([low, high]) => [low, high] as const);
  return { tokens, links, complete: input.graph.complete };
}

/** The server's map over its sources (see above); tests pass their own. `map` never rejects. */
export function createMarketMap(deps: {
  /** Every token on the market's list, with its owner's wallet; null without a list (market-runtime.ts). */
  listedTokens(): Promise<readonly MapListedToken[] | null>;
  /** The members that wallets belong to, by wallet (wallets.ts). */
  membersForWallets(
    wallets: readonly string[]
  ): Promise<ReadonlyMap<string, { id: string; tokenNumber: number }>>;
  /** Every connection up to the public mark, by token number (connections.ts: connectionGraph). */
  connectionGraph(): Promise<{
    links: readonly (readonly [number, number])[];
    complete: boolean;
  }>;
  /** Whether a number is a hidden trial token's (trial-filter.ts). */
  hidden(number: number): boolean;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: MAP_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): { map(): Promise<MapRead | null> } {
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? MAP_READ_TIMEOUT_MS;
  const kept = createCachedRead({
    async read() {
      const readAt = Math.floor(now() / 1000);
      const listed = await deps.listedTokens();
      // The list's own failure is logged where it is read.
      if (!listed) throw new Error("The tokens can't be listed");
      try {
        const [members, graph] = await within(
          Promise.all([
            deps.membersForWallets(listed.map(({ owner }) => owner)),
            deps.connectionGraph(),
          ]),
          readTimeoutMs
        );
        return {
          readAt,
          ...assembleMap({ listed, members, graph, hidden: deps.hidden }),
        };
      } catch (error) {
        console.error("[market] map: unreadable");
        throw error;
      }
    },
    refreshMs: MAP_REFRESH_MS,
    retryMs: MAP_RETRY_MS,
    staleMs: MAP_STALE_MS,
    now: deps.now,
  });
  return {
    async map() {
      return (await kept.get())?.value ?? null;
    },
  };
}
