import "server-only";
import { pendingCloses } from "@bench-network/db";
import { and, asc, eq } from "drizzle-orm";
import { db, type Database } from "./db";

/**
 * Owners' signed `close_sale` transactions that Bench is still resending: the
 * `pending_closes` table (docs/creator-withdrawal-model.md, Launch
 * reliability, item 1; migration 0008).
 *
 * - One row per durable nonce account in use: its address and the fully
 *   signed transaction, as base64 wire bytes. Nothing else, and no member id:
 *   the transaction is all the resend needs.
 * - The primary key is the claim. The relay inserts the row before it first
 *   sends the transaction, so one transaction holds a nonce account at a
 *   time, and a restart loses nothing.
 * - A row is never changed. It is deleted when its transaction has landed or
 *   can't land anymore, and only while it still holds the transaction the
 *   caller read, so nobody removes a claim made after theirs.
 *
 * Callers never log a row: the transaction names its owner's wallet.
 */

export type PendingClose = {
  /** The durable nonce account the transaction uses. */
  nonceAccount: string;
  /** The fully signed transaction, as base64 wire bytes. */
  transaction: string;
  createdAt: Date;
};

/** A nonce account and the transaction that holds it. */
export type PendingCloseClaim = Pick<
  PendingClose,
  "nonceAccount" | "transaction"
>;

/** The table's four operations; tests and the end-to-end test use the in-memory one. */
export type PendingCloseStore = {
  /** Claims the nonce account for the transaction. False if any transaction holds it already. */
  claim(claim: PendingCloseClaim): Promise<boolean>;
  /** The row holding `nonceAccount`, or null. */
  find(nonceAccount: string): Promise<PendingClose | null>;
  /** Every row, oldest first. */
  list(): Promise<PendingClose[]>;
  /** Deletes the row if it still holds exactly this transaction. True if it went. */
  release(claim: PendingCloseClaim): Promise<boolean>;
};

/** The store on Bench's database (the app's role may select, insert and delete here, nothing else). */
export function createPendingCloseStore(
  database: Database = db
): PendingCloseStore {
  return {
    async claim({ nonceAccount, transaction }) {
      const claimed = await database
        .insert(pendingCloses)
        .values({ nonceAccount, transaction })
        .onConflictDoNothing({ target: pendingCloses.nonceAccount })
        .returning({ nonceAccount: pendingCloses.nonceAccount });
      return claimed.length === 1;
    },
    async find(nonceAccount) {
      const [row] = await database
        .select()
        .from(pendingCloses)
        .where(eq(pendingCloses.nonceAccount, nonceAccount))
        .limit(1);
      return row ?? null;
    },
    async list() {
      return await database
        .select()
        .from(pendingCloses)
        .orderBy(asc(pendingCloses.createdAt), asc(pendingCloses.nonceAccount));
    },
    async release({ nonceAccount, transaction }) {
      const released = await database
        .delete(pendingCloses)
        .where(
          and(
            eq(pendingCloses.nonceAccount, nonceAccount),
            eq(pendingCloses.transaction, transaction)
          )
        )
        .returning({ nonceAccount: pendingCloses.nonceAccount });
      return released.length === 1;
    },
  };
}

/**
 * The same rules in memory, for tests and the end-to-end test, which run
 * without a database. Never wired into the app: its rows don't survive a
 * restart, which is what the table is for.
 */
export function createMemoryPendingCloseStore(
  now: () => Date = () => new Date()
): PendingCloseStore {
  const rows = new Map<string, PendingClose>();
  return {
    async claim({ nonceAccount, transaction }) {
      if (rows.has(nonceAccount)) return false;
      rows.set(nonceAccount, { nonceAccount, transaction, createdAt: now() });
      return true;
    },
    async find(nonceAccount) {
      const row = rows.get(nonceAccount);
      return row ? { ...row } : null;
    },
    async list() {
      return [...rows.values()]
        .map((row) => ({ ...row }))
        .sort(
          (a, b) =>
            a.createdAt.getTime() - b.createdAt.getTime() ||
            (a.nonceAccount < b.nonceAccount ? -1 : 1)
        );
    },
    async release({ nonceAccount, transaction }) {
      if (rows.get(nonceAccount)?.transaction !== transaction) return false;
      return rows.delete(nonceAccount);
    },
  };
}
