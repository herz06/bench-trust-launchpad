import "server-only";
import type { Address, Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { readBenchActions } from "./program-actions";
import type {
  BenchAction,
  StoredTokenEvent,
  TokenEventStore,
  WatchSignature,
  WatchTransaction,
} from "./token-events-types";

/**
 * Reads what Bench's own program did on a live token into the database
 * (docs/docs-index.md, step 8): its pulls, the restarts `reseed` finished,
 * its fee claims and Bench's collections.
 *
 * - **Where they are found.** Every instruction of Bench's on a live token
 *   names the token's launch record (`["launch", mint]`), and trades don't.
 *   So the launch record's own list of transactions is a short list per
 *   token. Anyone can name the record in a transaction of their own, which
 *   costs a read here and stores nothing: a row stands for an instruction
 *   of Bench's that ran (program-actions.ts).
 * - **Finalized only.** Nothing stored is ever rolled back, so nothing has
 *   to be taken back either.
 * - **Oldest first, one transaction at a time.** Each transaction's rows
 *   are stored together with the token's cursor, which then names it. A
 *   launch, a payout or somebody else's transaction stores no row and still
 *   moves the cursor, so it isn't read again. Running twice changes
 *   nothing.
 * - **The list is the node's, and isn't trusted further than it shows.**
 *   Only an empty page ends it: a node may give fewer entries than asked
 *   for. With a cursor it must reach back to the cursor's slot; a list that
 *   ends before that, or repeats itself, is `incomplete`, and nothing is
 *   read from it. Inside one slot its order isn't taken for the ledger's:
 *   whatever shares the cursor's slot is read again, which stores nothing
 *   twice.
 * - **A cap per run.** At most `maxTransactions` are read for a token in
 *   one run, the oldest first; the result says when more are waiting. Only
 *   that many entries of the list are kept in memory, however long it is.
 * - **What the result says of the token's pulls.** `pullsUnstored` counts
 *   the pulls the launch record counts that aren't stored, whether or not
 *   the run got to the token's newest transaction, with the time of the
 *   record's last pull: the caller decides how long that may last.
 * - **A check once a token is read to its newest transaction:** the
 *   restarts still owed match the record's flag. A failed check is a gap:
 *   something Bench's program did isn't in the database. The record can
 *   move while the transactions are read, so a gap counts only if the
 *   record read again afterwards shows it too.
 *
 * Nothing here logs. An RPC error is passed on as it is: the caller keeps
 * its text out of every answer and log (the server's RPC URL may carry an
 * API key).
 */

/** What the reader asks the server's RPC, all of it finalized; tests replace it. */
export type TokenEventsRpc = {
  /**
   * The transactions naming `address`, newest first: those before `before`,
   * or the newest ones if it is null. At most `limit`.
   */
  signatures(
    address: Address,
    before: Signature | null,
    limit: number
  ): Promise<readonly WatchSignature[]>;
  /**
   * A transaction with its logs and its instructions; null if the node
   * doesn't serve it yet.
   */
  transaction(signature: Signature): Promise<WatchTransaction | null>;
};

/** A live token's launch record, as far as the checks read it. */
export type LaunchCounts = {
  /** How many pulls the program counted. */
  pulls: number;
  /** Unix seconds of the last of them, by the program's clock; null before the first. */
  lastPullAt: bigint | null;
  /** Whether a pull's restart is still owed to `reseed`. */
  restartPending: boolean;
};

export type TokenEventsDependencies = {
  rpc: TokenEventsRpc;
  store: TokenEventStore;
  /**
   * The token's launch record, finalized, as it is when asked; null if it
   * can't be read. Asked before the token's transactions are listed, and
   * once more if a check fails.
   */
  launchCounts(mint: Address): Promise<LaunchCounts | null>;
  programAddress?: Address;
  /** The most transactions read for one token in one run. */
  maxTransactions?: number;
  /** How many signatures one request asks for. */
  pageSize?: number;
};

/** The most transactions read for one token in one run. */
export const MAX_TRANSACTIONS_PER_RUN = 1_000;
/** The most signatures one request may ask for (the RPC's own limit). */
export const SIGNATURES_PER_PAGE = 1000;

/** What a token's stored events don't account for. */
export type EventGap =
  /** The launch record counts a pull that isn't stored. */
  | "pull_missing"
  /** A restart is owed where the stored events say none is, or the other way round. */
  | "restart_mismatch";

export type TokenSyncReport = {
  /** Transactions waiting to be read when the run began (failed ones left out). */
  found: number;
  /** Transactions read in this run. */
  read: number;
  /** Rows stored in this run for instructions that ran, the `unreadable` ones left out. */
  stored: number;
  /** Transactions of which it couldn't be told what Bench's program did in them. */
  unreadable: number;
  /** More transactions are waiting than one run reads. */
  more: boolean;
  /** The node didn't serve a transaction it had listed: the rest waits for the next run. */
  waiting: boolean;
  /**
   * Unix seconds of the transaction the node didn't serve, as its list has
   * it; null if the token isn't waiting, or the list gave no time.
   */
  waitingSince: bigint | null;
  /** The node's list wasn't the whole of the token's new transactions: nothing was read. */
  incomplete: boolean;
  /**
   * How many pulls the launch record counts that aren't stored after this
   * run, and when the record's last pull was. 0 and null if the record
   * couldn't be read.
   */
  pullsUnstored: number;
  lastPullAt: bigint | null;
  /** Empty unless the token was read to its newest transaction and a check failed. */
  gaps: EventGap[];
};

const NO_AMOUNTS = {
  pullNumber: null,
  paidLamports: null,
  keptLamports: null,
  feesLamports: null,
  benchFeesLamports: null,
  tokensSold: null,
  reseedLamports: null,
  restartPending: null,
};

type Place = {
  mint: Address;
  signature: Signature;
  ordinal: number;
  slot: bigint;
  blockTime: bigint;
};

/** The row for an instruction that ran: with its event's amounts, or without any. */
function stored(action: BenchAction, at: Place): StoredTokenEvent {
  const row: StoredTokenEvent = { ...at, kind: action.kind, ...NO_AMOUNTS };
  const { event } = action;
  if (!event) return row;
  switch (event.kind) {
    case "pulled":
      return {
        ...row,
        pullNumber: event.pulls,
        paidLamports: event.paid,
        keptLamports: event.kept,
        feesLamports: event.feesClaimed,
        benchFeesLamports: event.benchFees,
        tokensSold: event.tokensSold,
        restartPending: event.restartPending,
      };
    case "reseeded":
      return {
        ...row,
        tokensSold: event.tokensSold,
        reseedLamports: event.lamports,
      };
    case "fees_claimed":
      return {
        ...row,
        paidLamports: event.paid,
        feesLamports: event.feesClaimed,
        benchFeesLamports: event.benchFees,
      };
    case "fees_collected":
      return {
        ...row,
        keptLamports: event.kept,
        feesLamports: event.feesClaimed,
        benchFeesLamports: event.benchFees,
      };
  }
}

/**
 * How many pulls the launch record counts that aren't among a token's
 * stored events.
 *
 * A pull stored with its event has its number. One stored without (its
 * logs were cut off) has none, and stands for one of the numbers not seen.
 * The record can be older than the events, so pulls beyond its count are
 * simply not looked at.
 */
export function unstoredPulls(
  events: readonly StoredTokenEvent[],
  counts: Pick<LaunchCounts, "pulls">
): number {
  const pulls = events.filter((event) => event.kind === "pulled");
  const numbers = new Set(pulls.map((event) => event.pullNumber));
  let missing = 0;
  for (let number = 1; number <= counts.pulls; number++)
    if (!numbers.has(number)) missing += 1;
  const unnumbered = pulls.filter((event) => event.pullNumber === null).length;
  return Math.max(0, missing - unnumbered);
}

/**
 * What the stored events of a token leave unaccounted for, against its
 * launch record.
 *
 * The record can be older than the events (a pull finalized in between), so
 * pulls beyond its count are no gap, and with them the flag isn't compared.
 * Nor is it where a pull was stored without its event: whether that pull
 * left its restart to `reseed` isn't known.
 */
export function eventGaps(
  events: readonly StoredTokenEvent[],
  counts: Pick<LaunchCounts, "pulls" | "restartPending">
): EventGap[] {
  if (unstoredPulls(events, counts) > 0) return ["pull_missing"];
  const pulls = events.filter((event) => event.kind === "pulled");
  if (
    pulls.length !== counts.pulls ||
    pulls.some((event) => event.restartPending === null)
  )
    return [];
  // Every pull whose restart was left to `reseed`, less the restarts
  // `reseed` finished: what is still owed.
  const owed =
    pulls.filter((event) => event.restartPending).length -
    events.filter((event) => event.kind === "reseeded").length;
  return owed === (counts.restartPending ? 1 : 0) ? [] : ["restart_mismatch"];
}

/** A token's transactions that haven't been read. */
type Unread = {
  /** The oldest of them, oldest first: at most as many as one run reads. */
  oldest: WatchSignature[];
  /** How many there are in all, failed ones left out. */
  found: number;
  /** The node's list ended before the cursor's slot, or repeated itself. */
  incomplete: boolean;
};

/**
 * The transactions naming a token's launch record that haven't been read:
 * newer than the cursor's slot or sharing it, failed ones left out.
 */
async function unreadSignatures(
  deps: Pick<TokenEventsDependencies, "rpc" | "pageSize">,
  launchRecord: Address,
  cursor: { signature: Signature; slot: bigint } | null,
  keep: number
): Promise<Unread> {
  const pageSize = deps.pageSize ?? SIGNATURES_PER_PAGE;
  /** Newest first, as they come: its end holds the oldest. */
  let kept: WatchSignature[] = [];
  let found = 0;
  /** Whether the list got back to where the token was read to. */
  let reachedCursor = cursor === null;
  const result = (incomplete: boolean): Unread => ({
    oldest: kept.slice(-keep).reverse(),
    found,
    incomplete,
  });
  /** The entries pages were asked to come before: one seen twice is a list going in circles. */
  const asked = new Set<Signature>();
  let before: Signature | null = null;
  for (;;) {
    const page = await deps.rpc.signatures(launchRecord, before, pageSize);
    // Only an empty page is the list's end: a node may give fewer than
    // asked for. A list that ends above the cursor is missing what lies
    // between.
    if (page.length === 0) return result(!reachedCursor);
    for (const entry of page) {
      // Below the cursor's slot: read already. The slot is the stop that
      // holds even if the node no longer lists the cursor's transaction.
      if (cursor && entry.slot < cursor.slot) return result(false);
      if (cursor && entry.signature === cursor.signature) {
        reachedCursor = true;
        continue;
      }
      if (entry.failed) continue;
      found += 1;
      if (keep === 0) continue;
      kept.push(entry);
      // Only the oldest are read in this run: the rest needn't be held.
      if (kept.length > 2 * keep + pageSize) kept = kept.slice(-keep);
    }
    before = page[page.length - 1].signature;
    if (asked.has(before)) return result(true);
    asked.add(before);
  }
}

/**
 * How many of a token's own transactions wait to be read, without reading
 * or storing any: for a dry run.
 */
export async function countUnreadTransactions(
  deps: Pick<TokenEventsDependencies, "rpc" | "store" | "pageSize">,
  token: { mint: Address; launchRecord: Address }
): Promise<number> {
  const cursor = await deps.store.cursor(token.mint);
  return (await unreadSignatures(deps, token.launchRecord, cursor, 0)).found;
}

/** Reads a live token's new transactions into the store. */
export async function syncTokenEvents(
  deps: TokenEventsDependencies,
  token: { mint: Address; launchRecord: Address }
): Promise<TokenSyncReport> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const maxTransactions = deps.maxTransactions ?? MAX_TRANSACTIONS_PER_RUN;

  // Before the list: whatever the record counts is then in the list too.
  const counts = await deps.launchCounts(token.mint);
  const cursor = await deps.store.cursor(token.mint);
  const unread = await unreadSignatures(
    deps,
    token.launchRecord,
    cursor,
    maxTransactions
  );

  const report: TokenSyncReport = {
    found: unread.found,
    read: 0,
    stored: 0,
    unreadable: 0,
    more: unread.found > unread.oldest.length,
    waiting: false,
    waitingSince: null,
    incomplete: unread.incomplete,
    pullsUnstored: 0,
    lastPullAt: counts?.lastPullAt ?? null,
    gaps: [],
  };

  // The oldest first, so the cursor never passes a transaction unread. From
  // a list that isn't whole nothing is read: the cursor would pass what the
  // list left out.
  for (const entry of unread.incomplete ? [] : unread.oldest) {
    const transaction = await deps.rpc.transaction(entry.signature);
    const blockTime = transaction?.blockTime ?? entry.blockTime;
    if (!transaction || blockTime === null) {
      report.waiting = true;
      report.waitingSince = entry.blockTime;
      break;
    }
    report.read += 1;
    // A node that listed it as landed and now says it failed: nothing ran.
    const { actions, unreadable } = transaction.failed
      ? { actions: [], unreadable: false }
      : readBenchActions(transaction, { mint: token.mint, programAddress });
    const at = {
      mint: token.mint,
      signature: entry.signature,
      slot: entry.slot,
      blockTime,
    };
    const rows = actions.map((action, ordinal) =>
      stored(action, { ...at, ordinal })
    );
    report.stored += rows.length;
    if (unreadable) {
      rows.push({
        ...at,
        ordinal: rows.length,
        kind: "unreadable",
        ...NO_AMOUNTS,
      });
      report.unreadable += 1;
    }
    await deps.store.record(
      { mint: token.mint, signature: entry.signature, slot: entry.slot },
      rows
    );
  }

  if (!counts) return report;
  const events = await deps.store.events(token.mint);
  report.pullsUnstored = unstoredPulls(events, counts);
  // Only a token read to its newest transaction can be checked.
  if (report.more || report.waiting || report.incomplete) return report;
  const gaps = eventGaps(events, counts);
  if (gaps.length > 0) {
    // The record as it is now: a restart finished, or a pull landed, while
    // the transactions were read.
    const now = await deps.launchCounts(token.mint);
    const still = now ? eventGaps(events, now) : gaps;
    report.gaps = gaps.filter((gap) => still.includes(gap));
  }
  return report;
}
