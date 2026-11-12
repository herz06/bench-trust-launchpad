import "server-only";
import { tokenHolderReads, tokenHolders } from "@bench-network/db";
import type { Address } from "@solana/kit";
import { asc, desc, eq, inArray, sql } from "drizzle-orm";
import { db, type Database } from "./db";
import type { Holder } from "./holders-book";

/**
 * Where the job that keeps every live token's holders (index-holders.ts)
 * puts them, and where the leaderboard reads them once there are more live
 * tokens than it reads on demand: the tables of migration 0012
 * (docs/connections-and-approvals.md, Storage).
 *
 * - `token_holders`: per token, each wallet that holds it and the base units
 *   it holds, as a token's page counts them (holders-book.ts).
 *   `token_holder_reads`: per token, when its holders were read, how many
 *   the read kept and whether it had to leave some out (`cut`).
 * - Chain data only: a mint, a wallet, an amount. No member and no lookup
 *   hash next to a wallet (Storage 6).
 * - **A read replaces a token's holders whole**, in one transaction with
 *   the token's read row: whoever reads a token gets the holders of one
 *   read, never rows of two. A replace that fails part-way leaves what was
 *   stored before as it was.
 * - Two replaces of one token at once: the token's read row is written
 *   first, so the second waits there until the first is done, then
 *   replaces it whole. Replaces of different tokens touch different rows.
 *   So nothing here can deadlock, and nothing is tried again.
 * - A token's holders come out the largest first, equal amounts in the
 *   order of their wallets' addresses as text: the order `holdersOf` gives
 *   them in.
 * - What the tables can't hold is refused, and nothing changes: a wallet
 *   twice for one token, an amount of 0 or less (a wallet that holds
 *   nothing is no holder), an amount above 2^63 - 1 (a Postgres bigint), a
 *   read time that is no time.
 * - However many holders a token has, a statement carries at most 1,000 of
 *   them, and a read asks for at most 1,000 tokens at a time: Postgres takes
 *   65,535 parameters a statement.
 * - An error can carry what it was asked to store, wallets included (the
 *   database's own text, and the query's parameters): never log it.
 */

/** What is stored of one token: when its holders were read, the largest first, and whether the read had to leave some out. */
export type StoredHolders = {
  readAt: Date;
  holders: readonly Holder[];
  cut: boolean;
};

export type TokenHoldersStore = {
  /** Replaces one mint's holders and its read row in one transaction: what was stored for the mint before is gone, or nothing changed. */
  replace(mint: Address, read: StoredHolders): Promise<void>;
  /** What is stored for these mints; a mint never stored is absent. */
  read(mints: readonly Address[]): Promise<ReadonlyMap<Address, StoredHolders>>;
};

/** The most holders one INSERT carries (three columns each). */
export const ROWS_PER_INSERT = 1_000;
/** The most tokens one read asks for in one statement. */
export const MINTS_PER_READ = 1_000;
/** The most a holder's amount can be: a Postgres bigint's largest value. */
export const MAX_STORED_AMOUNT = 2n ** 63n - 1n;

/** `items` in pieces of at most `size`. */
function pieces<Item>(items: readonly Item[], size: number): Item[][] {
  const all: Item[][] = [];
  for (let from = 0; from < items.length; from += size)
    all.push(items.slice(from, from + size));
  return all;
}

/**
 * The largest first; equal amounts in the order of the wallets' addresses as
 * text, compared by their characters' codes, as `holdersOf` orders them.
 */
function largestFirst(a: Holder, b: Holder): number {
  if (a.amount !== b.amount) return a.amount > b.amount ? -1 : 1;
  return a.wallet < b.wallet ? -1 : a.wallet > b.wallet ? 1 : 0;
}

/** The store on Bench's database. */
export function createTokenHoldersStore(
  database: Database = db
): TokenHoldersStore {
  return {
    async replace(mint, read) {
      const holders = read.holders.length;
      await database.transaction(async (tx) => {
        // The token's read row first: a second replace of this token waits
        // here until this one is done, so the two never mix their rows.
        await tx
          .insert(tokenHolderReads)
          .values({ mint, readAt: read.readAt, holders, cut: read.cut })
          .onConflictDoUpdate({
            target: tokenHolderReads.mint,
            set: { readAt: read.readAt, holders, cut: read.cut },
          });
        await tx.delete(tokenHolders).where(eq(tokenHolders.mint, mint));
        for (const rows of pieces(read.holders, ROWS_PER_INSERT))
          await tx
            .insert(tokenHolders)
            .values(
              rows.map(({ wallet, amount }) => ({ mint, wallet, amount }))
            );
      });
    },

    async read(mints) {
      const wanted = [...new Set(mints)];
      const found = new Map<
        Address,
        { readAt: Date; holders: Holder[]; cut: boolean }
      >();
      for (const some of pieces(wanted, MINTS_PER_READ)) {
        // One statement for a token's read row and its holders: they are of
        // one moment, so a replace that lands meanwhile is seen whole or not
        // at all.
        const rows = await database
          .select({
            mint: tokenHolderReads.mint,
            readAt: tokenHolderReads.readAt,
            cut: tokenHolderReads.cut,
            wallet: tokenHolders.wallet,
            amount: tokenHolders.amount,
          })
          .from(tokenHolderReads)
          .leftJoin(tokenHolders, eq(tokenHolders.mint, tokenHolderReads.mint))
          .where(inArray(tokenHolderReads.mint, some))
          .orderBy(
            asc(tokenHolderReads.mint),
            desc(tokenHolders.amount),
            // By the characters' codes, as holdersOf compares: a database
            // collated by a language's rules puts "a" before "B".
            sql`${tokenHolders.wallet} collate "C"`
          );
        for (const row of rows) {
          const mint = row.mint as Address;
          let stored = found.get(mint);
          if (!stored) {
            stored = { readAt: row.readAt, holders: [], cut: row.cut };
            found.set(mint, stored);
          }
          // A token read with no holders has one row, without a holder.
          if (row.wallet !== null && row.amount !== null)
            stored.holders.push({
              wallet: row.wallet as Address,
              amount: row.amount,
            });
        }
      }
      // In the order asked for.
      return new Map(
        wanted.flatMap((mint) => {
          const stored = found.get(mint);
          return stored ? [[mint, stored] as const] : [];
        })
      );
    },
  };
}

/**
 * Throws, before anything changes, if the tables couldn't hold these
 * holders: as the database refuses them (token_holders' key and checks).
 */
function refuseWhatTheTablesCantHold(read: StoredHolders) {
  if (Number.isNaN(read.readAt.getTime()))
    throw new Error("token_holder_reads: a read time that is no time");
  const wallets = new Set<Address>();
  for (const { wallet, amount } of read.holders) {
    if (wallets.has(wallet))
      throw new Error(
        "token_holders: a wallet holds a token once (token_holders_mint_wallet_pk)"
      );
    wallets.add(wallet);
    if (amount <= 0n)
      throw new Error(
        "token_holders: a holder holds more than 0 (token_holders_amount_positive)"
      );
    if (amount > MAX_STORED_AMOUNT)
      throw new Error("token_holders: an amount out of a bigint's range");
  }
}

/**
 * The same rules in memory, for tests, which run without a database. Never
 * wired into the app.
 */
export function createMemoryTokenHoldersStore(): TokenHoldersStore {
  const stored = new Map<Address, StoredHolders>();
  const copy = (read: StoredHolders) => ({
    readAt: new Date(read.readAt.getTime()),
    holders: read.holders.map((holder) => ({ ...holder })),
    cut: read.cut,
  });
  return {
    async replace(mint, read) {
      refuseWhatTheTablesCantHold(read);
      const kept = copy(read);
      kept.holders.sort(largestFirst);
      stored.set(mint, kept);
    },

    async read(mints) {
      const found = new Map<Address, StoredHolders>();
      for (const mint of mints) {
        const read = stored.get(mint);
        if (read && !found.has(mint)) found.set(mint, copy(read));
      }
      return found;
    },
  };
}
