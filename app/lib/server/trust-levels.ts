import "server-only";
import { trustLevels } from "@bench-network/db";
import { isAddress, type Address, type ReadonlyUint8Array } from "@solana/kit";
import { and, eq, inArray } from "drizzle-orm";
import { sealOf, toHex } from "../trusted-sale/seal";
import { db, type Database } from "./db";
import {
  openTrustLevel,
  sealTrustLevel,
  type TypedLevel,
} from "./trust-level-crypto";

export type { TypedLevel } from "./trust-level-crypto";

/**
 * Each trusted-sale order's hidden trust level, as Bench keeps it
 * (docs/creator-withdrawal-model.md, Presale and launch; step 15): the
 * table of migration 0016, `trust_levels`.
 *
 * - **Stored before Bench signs.** A deposit's approval names the order's
 *   seal, `SHA-256("bench-trust-level-v1" ‖ mint ‖ depositor ‖ level ‖
 *   secret)` (app/lib/trusted-sale/seal.ts). Prepare stores the level, the
 *   secret and what the member typed under that seal first, and signs only
 *   once it is stored (trusted-sale-relay.ts); the relay sends only a
 *   deposit whose seal opens here to the member's own order. So Bench can
 *   reveal every order at the close.
 * - **One row per seal, idempotent.** Storing an order whose seal is stored
 *   already changes nothing, and succeeds only if that row opens to the same
 *   level and secret. The seal pins both, so the row is the order's: only
 *   the typed text of the first store is kept.
 * - **The mint, the seal and the sealed level: nothing else.** No member, no
 *   wallet, no lookup hash (Storage rule 6); the level is sealed to its mint
 *   and seal (trust-level-crypto.ts). A member's own level is answered only
 *   once the seal is checked against their own wallet (`ownTrustLevel`).
 * - **Deleted once the token's payouts are done** (`deleteLevelsOfMint`):
 *   after that the levels are on the chain, in the reveal's events.
 * - Nothing here logs. An error names no seal, mint, level or secret; the
 *   database's own errors can carry what was asked (its parameters), so
 *   callers never log them.
 */

/** An order as Bench stores it before it signs the order's approval. */
export type TrustLevelOrder = {
  mint: Address;
  /** `sealOf(mint, depositor, level, secret)`: what the approval names and the ticket holds. */
  seal: ReadonlyUint8Array;
  /** Lamports; `NO_LIMIT` for an order without one. */
  level: bigint;
  secret: ReadonlyUint8Array;
  typed: TypedLevel | null;
};

/** What Bench reveals of an order: its level and its secret. */
export type RevealableLevel = { level: bigint; secret: Uint8Array };

/** A member's own level, as their view shows it: the lamports it is fixed at, and what they typed. */
export type OwnTrustLevel = { level: bigint; typed: TypedLevel | null };

/** A seal as 32 bytes or as hex (either case). */
export type SealInput = ReadonlyUint8Array | string;

/** Bench's store of the orders' levels: the database (`databaseTrustLevels`) or a test's memory (`createMemoryTrustLevels`). */
export type TrustLevelStore = {
  /** Keeps an order's level under its seal (see above). Throws if it can't be kept. */
  store(order: TrustLevelOrder): Promise<void>;
  /** The levels stored for these seals in `mint`'s sale, by seal (lower-case hex): what Bench reveals. */
  forSeals(
    mint: Address,
    seals: readonly SealInput[]
  ): Promise<Map<string, RevealableLevel>>;
  /** The level under `seal` in `mint`'s sale, if it is `wallet`'s own order; else null. */
  own(query: {
    mint: Address;
    seal: SealInput;
    wallet: Address;
  }): Promise<OwnTrustLevel | null>;
  /** Deletes every level of `mint`'s sale; how many there were. */
  deleteOfMint(mint: Address): Promise<number>;
};

/** The most seals one read asks for in one statement. */
export const SEALS_PER_READ = 1_000;

// ---------------------------------------------------------------- the rows

/** A row of `trust_levels`, as the app writes and reads it. */
type Row = { seal: string; mint: string; levelCiphertext: string };

/** Where the rows are kept. */
type Rows = {
  /** Inserts `row` unless a row has its seal; whether it did. */
  insert(row: Row): Promise<boolean>;
  /** The rows of `mint` among these seals (at most SEALS_PER_READ). */
  find(mint: string, seals: readonly string[]): Promise<Row[]>;
  /** Deletes the rows of `mint`; how many. */
  deleteOfMint(mint: string): Promise<number>;
};

function databaseRows(database: Database): Rows {
  return {
    async insert(row) {
      const inserted = await database
        .insert(trustLevels)
        .values(row)
        .onConflictDoNothing({ target: trustLevels.seal })
        .returning({ seal: trustLevels.seal });
      return inserted.length > 0;
    },
    async find(mint, seals) {
      if (seals.length === 0) return [];
      return database
        .select({
          seal: trustLevels.seal,
          mint: trustLevels.mint,
          levelCiphertext: trustLevels.levelCiphertext,
        })
        .from(trustLevels)
        .where(
          and(eq(trustLevels.mint, mint), inArray(trustLevels.seal, [...seals]))
        );
    },
    async deleteOfMint(mint) {
      const deleted = await database
        .delete(trustLevels)
        .where(eq(trustLevels.mint, mint))
        .returning({ seal: trustLevels.seal });
      return deleted.length;
    },
  };
}

/** The table's rules in memory: one row per seal; a mint and a seal as the table's checks take them. */
function memoryRows(rows: Map<string, Row>): Rows {
  return {
    async insert(row) {
      if (!/^[0-9a-f]{64}$/.test(row.seal) || !isAddress(row.mint))
        throw new Error("The table takes no such row");
      if (rows.has(row.seal)) return false;
      rows.set(row.seal, { ...row });
      return true;
    },
    async find(mint, seals) {
      return seals.flatMap((seal) => {
        const row = rows.get(seal);
        return row && row.mint === mint ? [{ ...row }] : [];
      });
    },
    async deleteOfMint(mint) {
      let count = 0;
      for (const [seal, row] of rows)
        if (row.mint === mint) {
          rows.delete(seal);
          count += 1;
        }
      return count;
    },
  };
}

// ---------------------------------------------------------------- the rules

/** A seal as the table keeps it: 64 lower-case hex digits. Throws for anything that isn't 32 bytes. */
export function sealHexOf(seal: SealInput): string {
  if (typeof seal === "string") {
    if (!/^[0-9a-fA-F]{64}$/.test(seal)) throw new Error("A seal is 32 bytes");
    return seal.toLowerCase();
  }
  if (!(seal instanceof Uint8Array) || seal.length !== 32)
    throw new Error("A seal is 32 bytes");
  return toHex(seal);
}

const sameBytes = (a: ReadonlyUint8Array, b: ReadonlyUint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** `rows`' level under `seal` in `mint`'s sale, opened; null if there is none, or it doesn't open. */
async function openedIn(rows: Rows, mint: Address, seal: string) {
  const [row] = await rows.find(mint, [seal]);
  if (!row) return null;
  try {
    return openTrustLevel({ mint, seal }, row.levelCiphertext);
  } catch {
    return null;
  }
}

async function storeIn(rows: Rows, order: TrustLevelOrder): Promise<void> {
  if (!isAddress(order.mint)) throw new Error("Not a token address");
  const seal = sealHexOf(order.seal);
  const levelCiphertext = sealTrustLevel(
    { mint: order.mint, seal },
    {
      level: order.level,
      secret: Uint8Array.from(order.secret),
      typed: order.typed ?? null,
    }
  );
  if (await rows.insert({ seal, mint: order.mint, levelCiphertext })) return;
  // The seal is stored already: by an earlier prepare of this very order.
  // It counts only as this order, readable, so Bench can still reveal it.
  const stored = await openedIn(rows, order.mint, seal);
  if (
    !stored ||
    stored.level !== order.level ||
    !sameBytes(stored.secret, order.secret)
  )
    throw new Error("Another trust level is stored under this seal");
}

async function forSealsIn(
  rows: Rows,
  mint: Address,
  seals: readonly SealInput[]
): Promise<Map<string, RevealableLevel>> {
  const wanted = [...new Set(seals.map(sealHexOf))];
  const found = new Map<string, RevealableLevel>();
  for (let from = 0; from < wanted.length; from += SEALS_PER_READ)
    for (const row of await rows.find(
      mint,
      wanted.slice(from, from + SEALS_PER_READ)
    )) {
      try {
        const { level, secret } = openTrustLevel(
          { mint, seal: row.seal },
          row.levelCiphertext
        );
        found.set(row.seal, { level, secret });
      } catch {
        // A row that doesn't open can't be revealed: it is left out, as a
        // seal with no row is.
      }
    }
  return found;
}

async function ownIn(
  rows: Rows,
  query: { mint: Address; seal: SealInput; wallet: Address }
): Promise<OwnTrustLevel | null> {
  if (!isAddress(query.mint) || !isAddress(query.wallet)) return null;
  let seal: string;
  try {
    seal = sealHexOf(query.seal);
  } catch {
    return null;
  }
  const stored = await openedIn(rows, query.mint, seal);
  if (!stored) return null;
  // Only the member's own order: the seal of this level and secret for
  // their wallet must be the one asked for.
  const own = await sealOf(
    query.mint,
    query.wallet,
    stored.level,
    stored.secret
  );
  if (toHex(own) !== seal) return null;
  return { level: stored.level, typed: stored.typed };
}

function storeOn(rows: Rows): TrustLevelStore {
  return {
    store: (order) => storeIn(rows, order),
    forSeals: (mint, seals) => forSealsIn(rows, mint, seals),
    own: (query) => ownIn(rows, query),
    deleteOfMint: (mint) => rows.deleteOfMint(mint),
  };
}

// ---------------------------------------------------------------- the database

/** The store on Bench's database (the app's role: SELECT, INSERT, DELETE). */
export function databaseTrustLevels(database: Database = db): TrustLevelStore {
  return storeOn(databaseRows(database));
}

/**
 * Keeps `order`'s level, secret and typed text under its seal, before its
 * approval is signed. Idempotent per seal (see above).
 */
export function storeTrustLevel(
  database: Database,
  order: TrustLevelOrder
): Promise<void> {
  return storeIn(databaseRows(database), order);
}

/**
 * The levels and secrets stored for `seals` in `mint`'s sale, by seal
 * (lower-case hex), for the reveal after the close. A seal with no row, or
 * whose row doesn't open, is left out: an order not revealed by the
 * deadline is refunded in full.
 */
export function levelsForSeals(
  database: Database,
  mint: Address,
  seals: readonly SealInput[]
): Promise<Map<string, RevealableLevel>> {
  return forSealsIn(databaseRows(database), mint, seals);
}

/**
 * The level stored under `seal` in `mint`'s sale, only if
 * `sealOf(mint, wallet, level, secret)` is that seal: `wallet`'s own order.
 * Null for any other seal, a seal with no row, or a row that doesn't open.
 */
export function ownTrustLevel(
  database: Database,
  query: { mint: Address; seal: SealInput; wallet: Address }
): Promise<OwnTrustLevel | null> {
  return ownIn(databaseRows(database), query);
}

/** Deletes every level of `mint`'s sale, once its payouts are done; how many there were. */
export function deleteLevelsOfMint(
  database: Database,
  mint: Address
): Promise<number> {
  return databaseRows(database).deleteOfMint(mint);
}

// ---------------------------------------------------------------- memory

/** The store's rules in memory, for tests and local scripts: `rows` is the table. */
export function createMemoryTrustLevels(): TrustLevelStore & {
  rows: Map<string, Row>;
} {
  const rows = new Map<string, Row>();
  return { ...storeOn(memoryRows(rows)), rows };
}
