import "server-only";
import { createHash } from "node:crypto";
import { trustLevels } from "@bench-network/db";
import {
  getAddressEncoder,
  isAddress,
  type Address,
  type ReadonlyUint8Array,
} from "@solana/kit";
import { and, eq, inArray, lt, sql } from "drizzle-orm";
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
 *   already keeps that row, and succeeds only if it opens to the same level
 *   and secret. The seal pins both, so the row is the order's: only the
 *   typed text of the first store is kept. The row's time is renewed
 *   (deleted and inserted again, in one transaction: the app's role has no
 *   UPDATE), since its approval is new.
 * - **Pruned while the sale is open** (`pruneUnused`, the second review's
 *   H-20): a row no ticket holds and that nobody prepared for an hour
 *   (`UNUSED_LEVEL_KEPT_MS`) can't come in any more (an approval lasts 15
 *   minutes at the most), and is deleted. The hour is the database's own
 *   clock's, the one that stamped the row (the verification round's N-16),
 *   never this server's.
 * - **The mint, the seal and the sealed level: nothing else.** No member, no
 *   wallet, no lookup hash (Storage rule 6); the level is sealed to its mint
 *   and seal (trust-level-crypto.ts). A member's own level is answered only
 *   once the seal is checked against their own wallet (`ownTrustLevel`).
 * - **Deleted once the token's payouts are done** (`deleteLevelsOfMint`):
 *   after that the levels are on the chain, in the reveal's events.
 * - **A level that doesn't open is an error, never "not held"** (the second
 *   review's H-18): a reveal that went on without it would refund the order
 *   in full. `TrustLevelUnreadableError` says so. And **a check value**: one
 *   row no order has, for the chain whose fees bench_payer pays
 *   (`checkRowOf`), written by prepare before it stores a level and read
 *   by the launcher before it reveals (`writeCheck`, `readCheck`): a server
 *   with another key, or pointed at another database, is caught before it
 *   reveals anything (launcher.ts).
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

/**
 * A stored level that doesn't open (the second review's H-18): sealed under
 * another key than this server's, or changed. Its text names no seal, mint
 * or level.
 */
export class TrustLevelUnreadableError extends Error {
  constructor() {
    super(
      "A stored trust level doesn't open: this server's key isn't the one it was stored with"
    );
    this.name = "TrustLevelUnreadableError";
  }
}

/**
 * The check value's state in a store, for one chain (`checkRowOf`): kept and
 * opening with this server's key, not kept, or kept and not opening.
 */
export type LevelCheck = "ok" | "missing" | "unreadable";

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
  /**
   * Keeps the check value for the chain whose fees `benchPayer` pays, unless
   * it is kept already (see above). Prepare writes it before it stores an
   * order's level, so a store that holds a chain's levels holds its check
   * value too. Throws if it can't be kept.
   */
  writeCheck(benchPayer: Address): Promise<void>;
  /** Whether the check value for `benchPayer`'s chain is kept here, and opens with this server's key. */
  readCheck(benchPayer: Address): Promise<LevelCheck>;
  /**
   * Deletes the levels of `mint`'s sale that no ticket holds (`held`: the
   * seals its tickets hold, as lower-case hex) and that nobody stored or
   * prepared again in the last UNUSED_LEVEL_KEPT_MS by the store's own
   * clock (see above), at most PRUNED_PER_RUN of them; how many.
   */
  pruneUnused(mint: Address, held: ReadonlySet<string>): Promise<number>;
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
  /** Puts `row` in again as it is, with the time now: deleted and inserted in one transaction. */
  renew(row: Row): Promise<void>;
  /** The seals of `mint` stored more than `keptMs` ago by the store's own clock, at most `limit` of them. */
  storedBefore(mint: string, keptMs: number, limit: number): Promise<string[]>;
  /** Deletes those of `seals` of `mint` still stored more than `keptMs` ago; how many. */
  deleteBefore(
    mint: string,
    seals: readonly string[],
    keptMs: number
  ): Promise<number>;
};

/** `created_at` more than `keptMs` before the database's own `now()` (N-16: one clock, the one that stamped the row). */
const storedLongerThan = (keptMs: number) =>
  lt(
    trustLevels.createdAt,
    sql`now() - make_interval(secs => ${keptMs / 1000})`
  );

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
    async renew(row) {
      await database.transaction(async (tx) => {
        await tx
          .delete(trustLevels)
          .where(
            and(eq(trustLevels.seal, row.seal), eq(trustLevels.mint, row.mint))
          );
        // Renewed at once by another prepare of the same order: its row,
        // as new as this one, stays.
        await tx
          .insert(trustLevels)
          .values(row)
          .onConflictDoNothing({ target: trustLevels.seal });
      });
    },
    async storedBefore(mint, keptMs, limit) {
      const found = await database
        .select({ seal: trustLevels.seal })
        .from(trustLevels)
        .where(and(eq(trustLevels.mint, mint), storedLongerThan(keptMs)))
        .limit(limit);
      return found.map((row) => row.seal);
    },
    async deleteBefore(mint, seals, keptMs) {
      if (seals.length === 0) return 0;
      // The time is asked again: a row renewed meanwhile stays.
      const deleted = await database
        .delete(trustLevels)
        .where(
          and(
            eq(trustLevels.mint, mint),
            inArray(trustLevels.seal, [...seals]),
            storedLongerThan(keptMs)
          )
        )
        .returning({ seal: trustLevels.seal });
      return deleted.length;
    },
  };
}

/**
 * The table's rules in memory: one row per seal; a mint and a seal as the
 * table's checks take them. `times` holds each row's time (`now()`).
 */
function memoryRows(
  rows: Map<string, Row>,
  times: Map<string, number>,
  now: () => number
): Rows {
  return {
    async insert(row) {
      if (!/^[0-9a-f]{64}$/.test(row.seal) || !isAddress(row.mint))
        throw new Error("The table takes no such row");
      if (rows.has(row.seal)) return false;
      rows.set(row.seal, { ...row });
      times.set(row.seal, now());
      return true;
    },
    async renew(row) {
      const kept = rows.get(row.seal);
      if (!kept || kept.mint !== row.mint) return;
      rows.set(row.seal, { ...row });
      times.set(row.seal, now());
    },
    async storedBefore(mint, keptMs, limit) {
      const before = now() - keptMs;
      return [...rows.values()]
        .filter(
          (row) => row.mint === mint && (times.get(row.seal) ?? 0) < before
        )
        .slice(0, limit)
        .map((row) => row.seal);
    },
    async deleteBefore(mint, seals, keptMs) {
      const before = now() - keptMs;
      let count = 0;
      for (const seal of seals) {
        const row = rows.get(seal);
        if (row && row.mint === mint && (times.get(seal) ?? 0) < before) {
          rows.delete(seal);
          times.delete(seal);
          count += 1;
        }
      }
      return count;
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
          times.delete(seal);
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

/** `row`'s level, opened; null if it doesn't open. */
function openedRow(mint: Address, row: Row) {
  try {
    return openTrustLevel({ mint, seal: row.seal }, row.levelCiphertext);
  } catch {
    return null;
  }
}

/** `rows`' level under `seal` in `mint`'s sale, opened; null if there is none, or it doesn't open. */
async function openedIn(rows: Rows, mint: Address, seal: string) {
  const [row] = await rows.find(mint, [seal]);
  return row ? openedRow(mint, row) : null;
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
  const [row] = await rows.find(order.mint, [seal]);
  const stored = row ? openedRow(order.mint, row) : null;
  if (
    !row ||
    !stored ||
    stored.level !== order.level ||
    !sameBytes(stored.secret, order.secret)
  )
    throw new Error("Another trust level is stored under this seal");
  // Its approval is new: the row is kept from the pruning as long as a
  // first store's would be (H-20).
  await rows.renew(row);
}

/**
 * How long a level that no ticket holds is kept after its last prepare
 * (the second review's H-20): an approval lasts 15 minutes at the most
 * (trusted-sale-access.ts), and a node's listing of tickets may lag behind
 * a deposit that just landed. After that, no deposit can bring it in.
 */
export const UNUSED_LEVEL_KEPT_MS = 60 * 60_000;

/** The most rows one pruning looks at: the next one goes on. */
export const PRUNED_PER_RUN = 1_000;

async function pruneIn(
  rows: Rows,
  mint: Address,
  held: ReadonlySet<string>
): Promise<number> {
  if (!isAddress(mint)) throw new Error("Not a token address");
  const stale = await rows.storedBefore(
    mint,
    UNUSED_LEVEL_KEPT_MS,
    PRUNED_PER_RUN
  );
  const unused = stale.filter((seal) => !held.has(seal));
  return await rows.deleteBefore(mint, unused, UNUSED_LEVEL_KEPT_MS);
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
      let opened;
      try {
        opened = openTrustLevel({ mint, seal: row.seal }, row.levelCiphertext);
      } catch {
        // A row that doesn't open isn't "not held" (H-18): another key, or
        // a changed row. Nothing is revealed from this store.
        throw new TrustLevelUnreadableError();
      }
      found.set(row.seal, { level: opened.level, secret: opened.secret });
    }
  return found;
}

// ---------------------------------------------------------------- the check value

/** The label the check value's seal is made from. */
const CHECK_LABEL = "bench-trust-level-check-v1";

/** What the check value holds: level 0 and a secret of zeros, which no order's seal is made from. */
const CHECK_VALUE = {
  level: 0n,
  secret: new Uint8Array(32),
  typed: null,
} as const;

/**
 * Where the check value for the chain whose fees `benchPayer` pays is kept:
 * a row whose mint is bench_payer's address (never a token's mint) and
 * whose seal is `SHA-256("bench-trust-level-check-v1" ‖ bench_payer)`. Tied
 * to bench_payer, so another chain's or another setup's check value
 * doesn't pass for this one's.
 */
export function checkRowOf(benchPayer: Address): {
  mint: Address;
  seal: string;
} {
  return {
    mint: benchPayer,
    seal: createHash("sha256")
      .update(CHECK_LABEL)
      .update(Uint8Array.from(getAddressEncoder().encode(benchPayer)))
      .digest("hex"),
  };
}

async function writeCheckIn(rows: Rows, benchPayer: Address): Promise<void> {
  const { mint, seal } = checkRowOf(benchPayer);
  // Kept already: nothing changes (one row per seal).
  await rows.insert({
    seal,
    mint,
    levelCiphertext: sealTrustLevel({ mint, seal }, { ...CHECK_VALUE }),
  });
}

async function readCheckIn(
  rows: Rows,
  benchPayer: Address
): Promise<LevelCheck> {
  const { mint, seal } = checkRowOf(benchPayer);
  const [row] = await rows.find(mint, [seal]);
  if (!row) return "missing";
  try {
    const opened = openTrustLevel({ mint, seal }, row.levelCiphertext);
    return opened.level === CHECK_VALUE.level &&
      opened.secret.every((byte) => byte === 0)
      ? "ok"
      : "unreadable";
  } catch {
    return "unreadable";
  }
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

/**
 * The store's rules on `rows`. `checksWritten` holds the chains whose check
 * value this process has kept already, so prepare writes it once.
 */
function storeOn(
  rows: Rows,
  checksWritten = new Set<Address>()
): TrustLevelStore {
  return {
    store: (order) => storeIn(rows, order),
    forSeals: (mint, seals) => forSealsIn(rows, mint, seals),
    own: (query) => ownIn(rows, query),
    deleteOfMint: (mint) => rows.deleteOfMint(mint),
    async writeCheck(benchPayer) {
      if (checksWritten.has(benchPayer)) return;
      await writeCheckIn(rows, benchPayer);
      checksWritten.add(benchPayer);
    },
    readCheck: (benchPayer) => readCheckIn(rows, benchPayer),
    pruneUnused: (mint, held) => pruneIn(rows, mint, held),
  };
}

/** The chains whose check value this process has kept in Bench's database. */
const databaseChecksWritten = new Set<Address>();

// ---------------------------------------------------------------- the database

/** The store on Bench's database (the app's role: SELECT, INSERT, DELETE). */
export function databaseTrustLevels(database: Database = db): TrustLevelStore {
  return storeOn(
    databaseRows(database),
    database === db ? databaseChecksWritten : new Set()
  );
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
 * (lower-case hex), for the reveal after the close. A seal with no row is
 * left out: an order not revealed by the deadline is refunded in full. A
 * row that doesn't open throws `TrustLevelUnreadableError` (H-18).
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

/**
 * The store's rules in memory, for tests and local scripts: `rows` is the
 * table, `times` each row's time (milliseconds, from `now`).
 */
export function createMemoryTrustLevels(
  options: { now?: () => number } = {}
): TrustLevelStore & {
  rows: Map<string, Row>;
  times: Map<string, number>;
} {
  const rows = new Map<string, Row>();
  const times = new Map<string, number>();
  return {
    ...storeOn(memoryRows(rows, times, options.now ?? Date.now)),
    rows,
    times,
  };
}
