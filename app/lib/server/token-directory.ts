import "server-only";
import { createCachedRead } from "./cached-read";
import { within } from "./within";

/**
 * Who is behind each live token, for Bench's server alone, and how many
 * people each owner is connected with (docs/README__Bench.md, Trade;
 * docs/connections-and-approvals.md, Storage rule 6 and Hidden wallets).
 *
 * A token's owner is found the one way the docs allow: the token's state on
 * the chain names its owner's wallet, the wallet's keyed hash finds the
 * member (wallets.ts: membersForWallets). The answer is checked against the
 * member's own row: an owner counts as **confirmed** only if that member's
 * token number is the token's number on the chain. A token whose owner's
 * wallet is no member's, or a member's with another number, is
 * **unconfirmed**: no page names anyone for its number, and it shows no
 * count of connections.
 *
 * Kept in memory and never stored, so per server instance:
 * - who owns what is looked up again at most every 60 seconds, for all live
 *   tokens in one statement per thousand. A token's owner never changes, so
 *   what was found before stands while the database can't be read;
 * - a count of connections is read when its token is first seen, and all of
 *   them again every minute. The counts themselves move only with the
 *   database's 10-minute marks (connections.ts: connectionCounts), so a
 *   count that changes doesn't tell to the minute when its owner connected
 *   with someone, on whichever server it is read;
 * - which owners have pulled is taken from each snapshot of the chain as it
 *   comes, so a pull makes a profile public with the next answer.
 *
 * What is held is a token's number beside a member's internal id: no wallet
 * and no lookup hash stay behind. Neither may be logged or sent anywhere:
 * the handlers send token numbers and counts (market-handlers.ts,
 * people-handlers.ts). What fails is logged as a code, once per failed
 * read.
 */

/** A live token as the chain lists it: its number, its mint and the wallet its token state names as owner. */
export type ListedToken = { number: number; mint: string; owner: string };

/** A live token's numbers, as far as they matter here (market-chain.ts: TokenMarket). */
export type SeenToken = { number: number; mint: string; pulls: number };

/** The owners of the live tokens, as of the last snapshot of the chain. */
export type TokenOwners = {
  /** By a live token's number: its confirmed owner, as a member's internal id. */
  members: ReadonlyMap<number, string>;
  /** The confirmed owners whose token has been pulled at least once: their profile is public for good. */
  pulled: ReadonlySet<string>;
  /** The live tokens whose owner isn't confirmed. Nobody may be named for one of these numbers. */
  unconfirmed: ReadonlySet<number>;
};

export type TokenDirectory = {
  /** The live tokens' owners; null while they can't be told. Never rejects. */
  owners(): Promise<TokenOwners | null>;
  /**
   * By a live token's number: how many people its owner is connected with.
   * A token whose owner isn't confirmed has no entry. Null while no count
   * could be read at all. Never rejects.
   */
  connections(): Promise<ReadonlyMap<number, number> | null>;
};

/** The least time between two lookups of who owns the live tokens. */
export const OWNERS_REFRESH_MS = 60_000;
/**
 * How often every count of connections is read again. What is read moves
 * only every 10 minutes (connections.ts): this is how soon after a mark a
 * server shows it.
 */
export const CONNECTION_COUNTS_REFRESH_MS = 60_000;
/** The least time between two reads of counts, whatever they are for. */
export const CONNECTION_COUNTS_RETRY_MS = 15_000;
/**
 * How long the database gets for one read. The market's numbers wait for
 * the counts: past this they go out without them.
 */
export const DIRECTORY_READ_TIMEOUT_MS = 3_000;

/**
 * Bench's one rule for who owns a listed token (see above), for the
 * directory and the map (market-map.ts): by mint, the token's number as
 * listed and its owner as a member's internal id where the owner is
 * confirmed, else null. Confirmed means that the wallet the token's state
 * names is the wallet of a member (`members`, by wallet) whose token number
 * is this token's.
 *
 * The program gives each number and each wallet one token. A list that says
 * otherwise is no ground to name anyone on: a number or a wallet listed
 * more than once confirms nobody.
 */
export function confirmOwners(
  listed: readonly ListedToken[],
  members: ReadonlyMap<string, { id: string; tokenNumber: number }>
): Map<string, { number: number; memberId: string | null }> {
  const timesListed = new Map<string, number>();
  for (const { number, owner } of listed) {
    for (const key of [`number:${number}`, `owner:${owner}`])
      timesListed.set(key, (timesListed.get(key) ?? 0) + 1);
  }
  const byMint = new Map<string, { number: number; memberId: string | null }>();
  for (const { number, mint, owner } of listed) {
    const member = members.get(owner);
    const confirmed =
      member !== undefined &&
      member.tokenNumber === number &&
      timesListed.get(`number:${number}`) === 1 &&
      timesListed.get(`owner:${owner}`) === 1;
    byMint.set(mint, { number, memberId: confirmed ? member.id : null });
  }
  return byMint;
}

export function createTokenDirectory(deps: {
  /** The server's snapshot of the live tokens; null without one (market-runtime.ts). */
  snapshot(): Promise<{ tokens: readonly SeenToken[] } | null>;
  /** The live tokens as last listed, with their owners' wallets; null without a list. */
  liveTokens(): Promise<readonly ListedToken[] | null>;
  /** The members that wallets belong to, by wallet (wallets.ts). */
  membersForWallets(
    wallets: readonly string[]
  ): Promise<ReadonlyMap<string, { id: string; tokenNumber: number }>>;
  /** How many connections each member has, by member (connections.ts). */
  connectionCounts(
    memberIds: readonly string[]
  ): Promise<ReadonlyMap<string, number>>;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: DIRECTORY_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
}): TokenDirectory {
  const now = deps.now ?? Date.now;
  const readTimeoutMs = deps.readTimeoutMs ?? DIRECTORY_READ_TIMEOUT_MS;

  /**
   * By mint: the token's number as listed, and its owner as a member's id
   * where the owner is confirmed, else null.
   */
  const lookedUp = createCachedRead({
    async read() {
      const listed = await deps.liveTokens();
      // The list's own failure is logged where it is read.
      if (!listed) throw new Error("The live tokens can't be listed");
      let members: ReadonlyMap<string, { id: string; tokenNumber: number }>;
      try {
        members = await within(
          deps.membersForWallets(listed.map(({ owner }) => owner)),
          readTimeoutMs
        );
      } catch (error) {
        console.error("[market] owners: unreadable");
        throw error;
      }
      return confirmOwners(listed, members);
    },
    refreshMs: OWNERS_REFRESH_MS,
    // An owner never changes: what was found stands, however old.
    staleMs: Infinity,
    now: deps.now,
  });

  async function owners(): Promise<TokenOwners | null> {
    const [snapshot, found] = await Promise.all([
      deps.snapshot(),
      lookedUp.get(),
    ]);
    if (!snapshot || !found) return null;
    const members = new Map<number, string>();
    const pulled = new Set<string>();
    const unconfirmed = new Set<number>();
    for (const token of snapshot.tokens) {
      // A token the lookup hasn't seen yet is unconfirmed until it has.
      const entry = found.value.get(token.mint);
      const memberId =
        entry && entry.number === token.number ? entry.memberId : null;
      if (memberId === null) {
        unconfirmed.add(token.number);
        continue;
      }
      members.set(token.number, memberId);
      if (token.pulls > 0) pulled.add(memberId);
    }
    // A number that two tokens of the snapshot claim names nobody.
    for (const number of unconfirmed) {
      const memberId = members.get(number);
      if (memberId === undefined) continue;
      members.delete(number);
      pulled.delete(memberId);
    }
    return { members, pulled, unconfirmed };
  }

  /** By member: their count of connections, as last read. */
  const counts = new Map<string, number>();
  /** When every count was last read. */
  let allReadAt: number | undefined;
  /** When a read of counts last began. */
  let attemptedAt: number | undefined;
  let inFlight: Promise<void> | undefined;

  /**
   * The counts of `memberIds`, read first where that is due: all of them
   * when the last full read is a minute old, otherwise only those of
   * members seen for the first time. One read in flight at a time, and no
   * two reads begin within 15 seconds.
   */
  async function countsOf(
    memberIds: readonly string[]
  ): Promise<ReadonlyMap<string, number> | null> {
    if (!inFlight) {
      const startedAt = now();
      const sinceAll =
        allReadAt === undefined ? Infinity : startedAt - allReadAt;
      // A clock that was set back mustn't keep old counts alive.
      const all = sinceAll >= CONNECTION_COUNTS_REFRESH_MS || sinceAll < 0;
      const wanted = all
        ? memberIds
        : memberIds.filter((id) => !counts.has(id));
      const sinceAttempt =
        attemptedAt === undefined ? Infinity : startedAt - attemptedAt;
      if (
        wanted.length > 0 &&
        (sinceAttempt >= CONNECTION_COUNTS_RETRY_MS || sinceAttempt < 0)
      ) {
        attemptedAt = startedAt;
        inFlight = (async () => {
          try {
            const read = await within(
              deps.connectionCounts(wanted),
              readTimeoutMs
            );
            if (all) {
              counts.clear();
              allReadAt = startedAt;
            }
            for (const id of wanted) counts.set(id, read.get(id) ?? 0);
          } catch {
            console.error("[market] connections: unreadable");
          }
        })().finally(() => {
          inFlight = undefined;
        });
      }
    }
    if (inFlight) await inFlight;
    return allReadAt === undefined ? null : counts;
  }

  return {
    owners,
    async connections() {
      const known = await owners();
      if (!known) return null;
      // No confirmed owner: nothing to count, and nothing to wait for.
      if (known.members.size === 0) return new Map();
      const read = await countsOf([...new Set(known.members.values())]);
      if (!read) return null;
      const byNumber = new Map<number, number>();
      for (const [number, memberId] of known.members) {
        const count = read.get(memberId);
        if (count !== undefined) byNumber.set(number, count);
      }
      return byNumber;
    },
  };
}
