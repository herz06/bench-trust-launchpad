import "server-only";
import {
  pullCheckOutflows,
  pullChecks,
  tokenEventCursors,
  tokenEvents,
} from "@bench-network/db";
import type { Address, Signature } from "@solana/kit";
import {
  and,
  asc,
  count,
  desc,
  eq,
  inArray,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import { db, type Database } from "./db";
import type {
  PullCheck,
  PullOutflow,
  StoredTokenEvent,
  TokenEventCursor,
  TokenEventKind,
  TokenEventStore,
} from "./token-events-types";

/**
 * Where Bench's own events and the pull checks are kept: the tables of
 * migration 0009 (docs/connections-and-approvals.md, Storage).
 *
 * - `token_events`: one row per pull, finished restart, fee claim and
 *   collection, and one for a transaction of which it can't be told what
 *   Bench's program did in it. `token_event_cursors`: per token, the slot
 *   up to which its transactions have been read, every slot whole.
 * - `pull_checks` and `pull_check_outflows`: each checked pull and the
 *   transactions that took SOL out of its pool before it.
 * - Every row is a token's: one transaction can hold instructions for
 *   several tokens, so a row is named by its mint and its transaction, and
 *   a check by its pull's transaction and its mint.
 * - Copies of public chain data, and nothing else: no wallet, no member, no
 *   lookup hash. A row names its transaction; whoever signed it is found on
 *   the chain.
 * - Rows are only ever added (the app's role can't change or delete them);
 *   a cursor only moves forward.
 * - Two readers can store one slot at the same moment. A row the other has
 *   stored is left as it is, and a step that Postgres refuses because of
 *   the other (over a pull's number, or to end a deadlock) is tried once
 *   more.
 * - However many rows one step stores, a statement carries at most 1,000 of
 *   them: Postgres takes 65,535 parameters a statement, and a slot or a
 *   check can hold more rows than that allows.
 */

/** The most rows one INSERT carries (the widest row here has 15 columns). */
export const ROWS_PER_INSERT = 1_000;

/** `rows` in pieces of at most `ROWS_PER_INSERT`, each with the place of its first row. */
function pieces<Row>(rows: readonly Row[]): { from: number; rows: Row[] }[] {
  const all: { from: number; rows: Row[] }[] = [];
  for (let from = 0; from < rows.length; from += ROWS_PER_INSERT)
    all.push({ from, rows: rows.slice(from, from + ROWS_PER_INSERT) });
  return all;
}

/** What Postgres says of a statement it refused, as postgres.js names it. */
type Refusal = { code?: unknown; constraint_name?: unknown };

/**
 * Whether an error is a refusal of Postgres's that `is` holds for: the error
 * itself, or the one behind it (drizzle wraps what postgres.js throws).
 */
function refused(error: unknown, is: (refusal: Refusal) => boolean): boolean {
  for (let at = error, depth = 0; at && depth < 5; depth++) {
    if (is(at as Refusal)) return true;
    at = (at as { cause?: unknown }).cause;
  }
  return false;
}

/**
 * Whether an error is Postgres refusing a second row with a token's pull
 * number. Two readers that store the same pull at the same moment can meet
 * there before they meet on the row's own key.
 */
const isPullNumberTaken = (error: unknown): boolean =>
  refused(
    error,
    ({ code, constraint_name: constraint }) =>
      code === "23505" && constraint === "token_events_pull_number_unique"
  );

/**
 * Whether an error is Postgres ending a deadlock by refusing this step. Two
 * readers that store one slot's rows in different orders can each wait for
 * a row the other has put in: Postgres then refuses one of them, and the
 * other stores the slot.
 */
const isDeadlock = (error: unknown): boolean =>
  refused(error, ({ code }) => code === "40P01");

const seconds = (date: Date): bigint =>
  BigInt(Math.floor(date.getTime() / 1000));
const date = (unixSeconds: bigint): Date =>
  new Date(Number(unixSeconds) * 1000);

type EventRow = typeof tokenEvents.$inferSelect;
type CheckRow = typeof pullChecks.$inferSelect;
type OutflowRow = typeof pullCheckOutflows.$inferSelect;

function toEvent(row: EventRow): StoredTokenEvent {
  return {
    mint: row.mint as Address,
    signature: row.signature as Signature,
    ordinal: row.ordinal,
    kind: row.kind as TokenEventKind,
    slot: row.slot,
    blockTime: seconds(row.blockTime),
    pullNumber: row.pullNumber,
    paidLamports: row.paidLamports,
    keptLamports: row.keptLamports,
    feesLamports: row.feesLamports,
    benchFeesLamports: row.benchFeesLamports,
    tokensSold: row.tokensSold,
    reseedLamports: row.reseedLamports,
    restartPending: row.restartPending,
  };
}

function toOutflow(row: OutflowRow): PullOutflow {
  return {
    signature: row.signature as Signature,
    slot: row.slot,
    blockTime: row.blockTime ? seconds(row.blockTime) : null,
    txIndex: row.txIndex,
    leader: row.leader as Address | null,
    solOutLamports: row.solOutLamports,
    tokenDelta: row.tokenDelta,
  };
}

function toCheck(row: CheckRow, outflows: PullOutflow[]): PullCheck {
  return {
    pullSignature: row.pullSignature as Signature,
    mint: row.mint as Address,
    slot: row.slot,
    txIndex: row.txIndex,
    leader: row.leader as Address | null,
    windowStartSlot: row.windowStartSlot,
    contextStartTime: seconds(row.contextStartTime),
    outflows,
  };
}

/** Oldest first: by slot, then by place in the block, where that is known. */
function oldestFirst(outflows: PullOutflow[]): PullOutflow[] {
  return outflows.sort((a, b) =>
    a.slot !== b.slot
      ? a.slot < b.slot
        ? -1
        : 1
      : (a.txIndex ?? 0) - (b.txIndex ?? 0)
  );
}

/** What names a check: its pull's transaction and its token. */
const checkKey = (signature: string, mint: string) => `${signature}:${mint}`;

/**
 * Whether a row is one a person has to look at: an `unreadable` one, or an
 * event stored without its amounts. Every event of the program carries the
 * fees it took or, for a restart, the lamports it brought, so a row without
 * that is one whose event wasn't read.
 */
export function isFlagged(event: StoredTokenEvent): boolean {
  switch (event.kind) {
    case "unreadable":
      return true;
    case "reseeded":
      return event.reseedLamports === null;
    case "pulled":
    case "fees_claimed":
    case "fees_collected":
      return event.feesLamports === null;
  }
}

/**
 * The first of the rows for each transaction and token, in the order given:
 * two pulls of one token in one transaction share one check.
 */
function onePerTransaction<Row>(
  rows: readonly Row[],
  pull: (row: Row) => StoredTokenEvent
): Row[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = checkKey(pull(row).signature, pull(row).mint);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The store on Bench's database. */
export function createTokenEventStore(
  database: Database = db
): TokenEventStore {
  /** Oldest first: a slot's rows are stored together, a microsecond apart in the order they were read in, so within a slot the time a row was stored at is that order. */
  const oldest = [
    asc(tokenEvents.slot),
    asc(tokenEvents.createdAt),
    asc(tokenEvents.signature),
    asc(tokenEvents.ordinal),
  ];
  return {
    async cursor(mint) {
      const [row] = await database
        .select()
        .from(tokenEventCursors)
        .where(eq(tokenEventCursors.mint, mint))
        .limit(1);
      return row
        ? {
            mint: row.mint as Address,
            signature: row.signature as Signature,
            slot: row.slot,
          }
        : null;
    },

    async record(cursor, events) {
      const store = () =>
        database.transaction(async (tx) => {
          const added = new Set<string>();
          for (const { from, rows } of pieces(events)) {
            const stored = await tx
              .insert(tokenEvents)
              .values(
                rows.map((event, at) => ({
                  ...event,
                  blockTime: date(event.blockTime),
                  // One step's rows share its time: each is put a
                  // microsecond after the one before, which keeps the
                  // order they were given in.
                  createdAt: sql`now() + ${from + at}::integer * interval '1 microsecond'`,
                }))
              )
              // The same row read again is left as it is. Anything else
              // that collides (a second pull with a token's pull number)
              // is an error, not something to pass over.
              .onConflictDoNothing({
                target: [
                  tokenEvents.mint,
                  tokenEvents.signature,
                  tokenEvents.ordinal,
                ],
              })
              .returning({
                signature: tokenEvents.signature,
                ordinal: tokenEvents.ordinal,
              });
            for (const row of stored)
              added.add(`${row.signature}:${row.ordinal}`);
          }
          await tx
            .insert(tokenEventCursors)
            .values(cursor)
            .onConflictDoUpdate({
              target: tokenEventCursors.mint,
              set: {
                signature: cursor.signature,
                slot: cursor.slot,
                updatedAt: sql`now()`,
              },
              // Never back.
              setWhere: sql`${tokenEventCursors.slot} <= ${cursor.slot}`,
            });
          return events.filter((event) =>
            added.has(`${event.signature}:${event.ordinal}`)
          );
        });
      try {
        return await store();
      } catch (error) {
        // Another reader was storing the same rows, and Postgres refused
        // this step whole: over a pull's number, or to end a deadlock. One
        // more try finds the rows the other reader stored and leaves them
        // as they are. What the second try fails with stands: a second
        // pull with that number fails again, and a deadlock can come
        // again while the other reader is still storing (seen only with
        // slots of more rows than one statement carries). Nothing of this
        // step is stored then; the other reader stores the slot.
        if (!isPullNumberTaken(error) && !isDeadlock(error)) throw error;
        return await store();
      }
    },

    async events(mint) {
      const rows = await database
        .select()
        .from(tokenEvents)
        .where(eq(tokenEvents.mint, mint))
        .orderBy(...oldest);
      return rows.map(toEvent);
    },

    async pulls(mint, limit) {
      const pulled = and(
        eq(tokenEvents.mint, mint),
        eq(tokenEvents.kind, "pulled")
      );
      const newest = await database
        .select()
        .from(tokenEvents)
        .where(pulled)
        .orderBy(
          desc(tokenEvents.slot),
          desc(tokenEvents.createdAt),
          desc(tokenEvents.signature),
          desc(tokenEvents.ordinal)
        )
        .limit(limit);
      const [{ stored }] = await database
        .select({ stored: count() })
        .from(tokenEvents)
        .where(pulled);
      return { pulls: newest.reverse().map(toEvent), stored };
    },

    async flagged() {
      const rows = await database
        .select()
        .from(tokenEvents)
        .where(
          or(
            eq(tokenEvents.kind, "unreadable"),
            and(
              eq(tokenEvents.kind, "reseeded"),
              isNull(tokenEvents.reseedLamports)
            ),
            and(
              inArray(tokenEvents.kind, [
                "pulled",
                "fees_claimed",
                "fees_collected",
              ]),
              isNull(tokenEvents.feesLamports)
            )
          )
        )
        .orderBy(...oldest);
      return rows.map(toEvent);
    },

    async uncheckedPulls() {
      const rows = await database
        .select({ event: tokenEvents })
        .from(tokenEvents)
        .leftJoin(
          pullChecks,
          and(
            eq(pullChecks.pullSignature, tokenEvents.signature),
            eq(pullChecks.mint, tokenEvents.mint)
          )
        )
        .where(
          and(eq(tokenEvents.kind, "pulled"), isNull(pullChecks.pullSignature))
        )
        .orderBy(...oldest);
      return onePerTransaction(rows, ({ event }) => toEvent(event)).map(
        ({ event }) => toEvent(event)
      );
    },

    async recordCheck(check) {
      await database.transaction(async (tx) => {
        const stored = await tx
          .insert(pullChecks)
          .values({
            pullSignature: check.pullSignature,
            mint: check.mint,
            slot: check.slot,
            txIndex: check.txIndex,
            leader: check.leader,
            windowStartSlot: check.windowStartSlot,
            contextStartTime: date(check.contextStartTime),
          })
          .onConflictDoNothing({
            target: [pullChecks.pullSignature, pullChecks.mint],
          })
          .returning({ pullSignature: pullChecks.pullSignature });
        // A pull already checked keeps its first check, outflows included.
        if (stored.length === 0) return;
        // A busy pool's check can hold more outflows than one statement
        // takes: in pieces, all of them or none.
        for (const { rows } of pieces(check.outflows))
          await tx.insert(pullCheckOutflows).values(
            rows.map((outflow) => ({
              pullSignature: check.pullSignature,
              mint: check.mint,
              signature: outflow.signature,
              slot: outflow.slot,
              blockTime:
                outflow.blockTime === null ? null : date(outflow.blockTime),
              txIndex: outflow.txIndex,
              leader: outflow.leader,
              solOutLamports: outflow.solOutLamports,
              tokenDelta: outflow.tokenDelta,
            }))
          );
      });
    },

    async checks() {
      const rows = await database
        .select({ check: pullChecks, pull: tokenEvents })
        .from(pullChecks)
        .innerJoin(
          tokenEvents,
          and(
            eq(tokenEvents.signature, pullChecks.pullSignature),
            eq(tokenEvents.mint, pullChecks.mint),
            eq(tokenEvents.kind, "pulled")
          )
        )
        .orderBy(
          asc(pullChecks.slot),
          asc(pullChecks.txIndex),
          asc(pullChecks.mint),
          asc(tokenEvents.ordinal)
        );
      const outflows = await database.select().from(pullCheckOutflows);
      const byCheck = new Map<string, PullOutflow[]>();
      for (const row of outflows) {
        const key = checkKey(row.pullSignature, row.mint);
        const list = byCheck.get(key) ?? [];
        list.push(toOutflow(row));
        byCheck.set(key, list);
      }
      return onePerTransaction(rows, ({ pull }) => toEvent(pull)).map(
        ({ check, pull }) => ({
          pull: toEvent(pull),
          check: toCheck(
            check,
            oldestFirst(
              byCheck.get(checkKey(check.pullSignature, check.mint)) ?? []
            )
          ),
        })
      );
    },
  };
}

/**
 * The same rules in memory, for tests and the end-to-end test, which run
 * without a database. Never wired into the app.
 */
export function createMemoryTokenEventStore(): TokenEventStore {
  /** In the order they were stored. */
  const events: StoredTokenEvent[] = [];
  const cursors = new Map<Address, TokenEventCursor>();
  /** By `checkKey`. */
  const checks = new Map<string, PullCheck>();
  const copy = <T>(value: T): T => structuredClone(value);
  const bySlot = (a: { slot: bigint }, b: { slot: bigint }) =>
    a.slot === b.slot ? 0 : a.slot < b.slot ? -1 : 1;
  const sameRow = (a: StoredTokenEvent, b: StoredTokenEvent) =>
    a.mint === b.mint && a.signature === b.signature && a.ordinal === b.ordinal;
  /** A stable sort: stored order within a slot. */
  const oldest = (rows: StoredTokenEvent[]) => rows.map(copy).sort(bySlot);

  return {
    async cursor(mint) {
      const cursor = cursors.get(mint);
      return cursor ? { ...cursor } : null;
    },

    async record(cursor, added) {
      // Checked before anything is stored: all of a slot or nothing.
      for (const event of added) {
        if (event.pullNumber === null) continue;
        const taken = events.find(
          (stored) =>
            stored.mint === event.mint &&
            stored.pullNumber === event.pullNumber &&
            !sameRow(stored, event)
        );
        if (taken)
          throw new Error(
            "a token's pull number is stored once (token_events_pull_number_unique)"
          );
      }
      const fresh = added.filter(
        (event) => !events.some((stored) => sameRow(stored, event))
      );
      for (const event of fresh) events.push(copy(event));
      const current = cursors.get(cursor.mint);
      if (!current || current.slot <= cursor.slot)
        cursors.set(cursor.mint, { ...cursor });
      return fresh.map(copy);
    },

    async events(mint) {
      return oldest(events.filter((event) => event.mint === mint));
    },

    async pulls(mint, limit) {
      const pulls = oldest(
        events.filter((event) => event.mint === mint && event.kind === "pulled")
      );
      return {
        pulls: limit > 0 ? pulls.slice(-limit) : [],
        stored: pulls.length,
      };
    },

    async flagged() {
      return oldest(events.filter(isFlagged));
    },

    async uncheckedPulls() {
      return onePerTransaction(
        oldest(
          events.filter(
            (event) =>
              event.kind === "pulled" &&
              !checks.has(checkKey(event.signature, event.mint))
          )
        ),
        (event) => event
      );
    },

    async recordCheck(check) {
      const key = checkKey(check.pullSignature, check.mint);
      if (!checks.has(key)) checks.set(key, copy(check));
    },

    async checks() {
      return [...checks.values()]
        .flatMap((check) => {
          const pull = events.find(
            (event) =>
              event.kind === "pulled" &&
              event.signature === check.pullSignature &&
              event.mint === check.mint
          );
          return pull ? [{ pull: copy(pull), check: copy(check) }] : [];
        })
        .sort(
          (a, b) =>
            bySlot(a.check, b.check) || a.check.txIndex - b.check.txIndex
        );
    },
  };
}
