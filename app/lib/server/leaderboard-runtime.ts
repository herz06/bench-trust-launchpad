import "server-only";
import type { Address } from "@solana/kit";
import { createCachedRead } from "./cached-read";
import type { HoldersRead } from "./holders-book";
import {
  rankWallets,
  type RankedToken,
  type RankedWallet,
  type TokenHolders,
} from "./leaderboard";
import type { TokenMarket } from "./market-chain";
import type { ReadSnapshot } from "./market-handlers";
import type { StoredHolders } from "./token-holders-store";
import { within } from "./within";

/**
 * The leaderboard as this server works it out (leaderboard.ts; docs/
 * docs-index.md, step 9, part 9), from public chain data only:
 *
 * - **the live tokens and their prices:** the market's snapshot;
 * - **their holders:** while there are at most `liveTokensAtMost` live
 *   tokens, from the chain, through the server's holders book (the one a
 *   token's page and part 7's owner list ask: read again only once the pool
 *   has moved), a few tokens at a time; above that, from what the holders
 *   job stored (`npm run index-holders`), with the oldest read's time;
 * - **the deposits:** every ticket above 0 (launch-chain.ts: listDeposits);
 * - **a wallet's TT number:** only where the chain's list of every token
 *   names the wallet as a token's owner (`owners`) and Bench confirms it,
 *   as a trade list does (`confirmedNumbers`, trader-numbers.ts: the
 *   wallet's token state and the member whose number that is agree). The
 *   lists of people go by number, so a page puts a person to a number: that
 *   must only happen for a number that is confirmed theirs. Only the owners
 *   that hold something are asked about.
 *
 * **Worked out at most once a minute, and only while somebody asks**
 * (cached-read.ts): one read in flight, which whoever asks meanwhile waits
 * for, LEADERBOARD_READ_TIMEOUT_MS at the most; the last ranking served
 * while a read fails, for up to ten minutes; after a failed read that left
 * nothing to serve, the next is tried 5 seconds later. A failed read is
 * logged as one fixed line, never with the error's text (it could name the
 * RPC URL). In memory, so per server instance.
 */

/** The least time between two rankings' beginnings. */
export const LEADERBOARD_REFRESH_MS = 60_000;
/** How long the last ranking is served while a new one can't be made. */
export const LEADERBOARD_STALE_MS = 600_000;
/** How soon a ranking is tried again after one failed with none to serve. */
export const LEADERBOARD_RETRY_MS = 5_000;
/** How many tokens' holders are asked of the holders book at once. */
export const LEADERBOARD_HOLDERS_AT_ONCE = 4;
/** How long the deposits, or what the job stored, may take to be read. */
export const LEADERBOARD_SOURCE_TIMEOUT_MS = 10_000;
/**
 * How long one ranking may take in all. The holders book's reads go on
 * past it and are kept, so the next ranking finds them read.
 */
export const LEADERBOARD_READ_TIMEOUT_MS = 30_000;

/** A ranking, with what an answer needs of it. */
export type LeaderboardRead = {
  /** Unix seconds when it began. */
  readAt: number;
  rows: readonly RankedWallet[];
  /** Every live token's holders were read whole, and the snapshot left none out. */
  complete: boolean;
  /** Unix seconds of the oldest stored read the ranking took; null where it read the chain. */
  storedSince: number | null;
};

export type LeaderboardDeps = {
  /** The market's snapshot of every live token; null if there is none. */
  snapshot(): Promise<ReadSnapshot | null>;
  /** Every listed token's owner with its number, as the chain's list has them; null without a list. */
  owners(): Promise<ReadonlyMap<Address, number> | null>;
  /**
   * By wallet: the number of the token it owns, where Bench confirms it
   * (trader-numbers.ts); a wallet without a confirmed one is absent.
   */
  confirmedNumbers(
    wallets: readonly Address[]
  ): Promise<ReadonlyMap<string, number>>;
  /** A live token's holders from the server's holders book; null if there are none to serve. */
  liveHolders(token: TokenMarket): Promise<HoldersRead | null>;
  /** What the holders job stored for these mints (token-holders-store.ts); a mint never stored is absent. */
  storedHolders(
    mints: readonly Address[]
  ): Promise<ReadonlyMap<Address, StoredHolders>>;
  /** Every deposit above 0 in a trusted sale. */
  deposits(): Promise<readonly { depositor: Address; amount: bigint }[]>;
  /** Up to this many live tokens their holders are read from the chain. */
  liveTokensAtMost: number;
  /** Default: the wall clock. */
  now?: () => number;
  /** Default: LEADERBOARD_SOURCE_TIMEOUT_MS. */
  sourceTimeoutMs?: number;
  /** Default: LEADERBOARD_READ_TIMEOUT_MS. */
  readTimeoutMs?: number;
};

/**
 * The TT numbers of the wallets that hold something: where the chain's list
 * names the wallet as an owner and Bench confirms that number for it. A
 * confirmation that can't be had leaves the wallets without one.
 */
async function numbersOf(
  holders: ReadonlyMap<Address, TokenHolders>,
  deposits: readonly { depositor: Address }[],
  owners: ReadonlyMap<Address, number>,
  confirmedNumbers: LeaderboardDeps["confirmedNumbers"]
): Promise<Map<Address, number>> {
  const holding = new Set<Address>();
  for (const read of holders.values())
    for (const { wallet } of read.holders) holding.add(wallet);
  for (const { depositor } of deposits) holding.add(depositor);
  const asked = [...holding].filter((wallet) => owners.has(wallet));
  const numbers = new Map<Address, number>();
  if (asked.length === 0) return numbers;
  const confirmed = await confirmedNumbers(asked).catch(
    () => new Map<string, number>()
  );
  for (const wallet of asked) {
    const number = confirmed.get(wallet);
    if (number !== undefined && owners.get(wallet) === number)
      numbers.set(wallet, number);
  }
  return numbers;
}

/** Each token's holders from the holders book, a few tokens at a time; a token whose holders can't be had is left out. */
async function fromTheChain(
  tokens: readonly TokenMarket[],
  liveHolders: LeaderboardDeps["liveHolders"]
): Promise<Map<Address, TokenHolders>> {
  const holders = new Map<Address, TokenHolders>();
  for (let at = 0; at < tokens.length; at += LEADERBOARD_HOLDERS_AT_ONCE) {
    const batch = tokens.slice(at, at + LEADERBOARD_HOLDERS_AT_ONCE);
    const reads = await Promise.all(
      batch.map((token) => liveHolders(token).catch(() => null))
    );
    reads.forEach((read, index) => {
      if (read) holders.set(batch[index].mint, read);
    });
  }
  return holders;
}

export function createLeaderboard(deps: LeaderboardDeps): {
  /** The ranking (see above); null if there is none to serve. Never rejects. */
  ranking(): Promise<LeaderboardRead | null>;
} {
  const now = deps.now ?? Date.now;
  const sourceTimeoutMs = deps.sourceTimeoutMs ?? LEADERBOARD_SOURCE_TIMEOUT_MS;
  const readTimeoutMs = deps.readTimeoutMs ?? LEADERBOARD_READ_TIMEOUT_MS;

  /** One ranking, from its sources. */
  async function rank(): Promise<LeaderboardRead> {
    const readAt = Math.floor(now() / 1000);
    const [snapshot, owners, deposits] = await Promise.all([
      deps.snapshot(),
      deps.owners(),
      within(deps.deposits(), sourceTimeoutMs),
    ]);
    if (!snapshot) throw new Error("No market snapshot");
    if (!owners) throw new Error("No list of the tokens' owners");
    const live = snapshot.tokens;
    let holders: ReadonlyMap<Address, TokenHolders>;
    let storedSince: number | null = null;
    if (live.length <= deps.liveTokensAtMost)
      holders = await fromTheChain(live, deps.liveHolders);
    else {
      const stored = await within(
        deps.storedHolders(live.map((token) => token.mint)),
        sourceTimeoutMs
      );
      holders = stored;
      for (const { readAt: at } of stored.values()) {
        const seconds = Math.floor(at.getTime() / 1000);
        storedSince =
          storedSince === null ? seconds : Math.min(storedSince, seconds);
      }
    }
    const tokens: RankedToken[] = live.map((token) => ({
      number: token.number,
      mint: token.mint,
      sqrtPrice: token.sqrtPrice,
      trustedWithLamports: token.trustedWithLamports,
    }));
    const { rows, complete } = rankWallets({
      tokens,
      holders,
      deposits,
      owners: await numbersOf(holders, deposits, owners, deps.confirmedNumbers),
    });
    return {
      readAt,
      rows,
      // A live token the snapshot couldn't read counts for nothing here.
      complete: complete && snapshot.leftOut === 0,
      storedSince,
    };
  }

  const cached = createCachedRead<LeaderboardRead>({
    async read() {
      try {
        return await within(rank(), readTimeoutMs);
      } catch (error) {
        console.error("[leaderboard] unreadable");
        throw error;
      }
    },
    refreshMs: LEADERBOARD_REFRESH_MS,
    retryMs: LEADERBOARD_RETRY_MS,
    staleMs: LEADERBOARD_STALE_MS,
    now,
  });
  return {
    async ranking() {
      return (await cached.get())?.value ?? null;
    },
  };
}
