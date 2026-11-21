import "server-only";
import type { Address, Signature } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  DLMM_LAUNCH_DISCRIMINATOR,
  LAUNCH_DISCRIMINATOR,
} from "../../generated/bench";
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
 * - **Oldest first, one slot at a time, each slot whole.** A slot's rows are
 *   stored together with the token's cursor, which then names that slot:
 *   everything up to it has been read, and nothing at or below it is read
 *   again. A reading never stops inside a slot, so however many
 *   transactions name the record in one slot, the next reading starts
 *   behind it. A slot without a row (a launch, a payout, other people's
 *   transactions) still moves the cursor. Running twice changes nothing.
 * - **A crowded slot is read as its block.** Up to 16 transactions of one
 *   slot are fetched one by one. More than that, or more than the run has
 *   requests left for, and the slot's whole block is read in one request
 *   instead: every transaction in it that names the record, in the block's
 *   own order. So filling a slot with transactions that name the record
 *   costs whoever does it a fee each, and a reading one request. Where the
 *   node doesn't serve that block (the request fails, or it says it has
 *   none), the slot is fetched one by one after all, if the run kept every
 *   landed entry the list had for it and has requests left for them: a
 *   block the node can't give would otherwise hold the token's reading
 *   there for good.
 * - **The list is the node's, and isn't trusted further than it shows.**
 *   Only an empty page ends it: a node may give fewer entries than asked
 *   for. It must reach back to the cursor's slot, or else to the launch,
 *   which created the record: nothing of Bench's on a live token is older.
 *   A list reaches the launch if its oldest entry is no younger than the
 *   record's `launchedAt` (the node's time for a block can run a second
 *   ahead of the program's clock, so two seconds are allowed), or if its
 *   oldest landed transaction is the launch itself. Where the list gives
 *   no time for its oldest entry, the time of its oldest landed transaction
 *   is held against `launchedAt` in its place: the list's time for it, or,
 *   where the list has none for that one either, the time the node serves
 *   it with. That transaction is the first a reading reads, so it is
 *   looked at as it is read, before anything is stored, and never asked
 *   for twice. A list that ends before the cursor and before the launch,
 *   or repeats itself, is `incomplete`, and nothing is read from it. A
 *   first reading has no cursor, so its list must reach the launch. A
 *   block is held against the list as well: it must hold every transaction
 *   of its slot that the run kept, and as many that name the record as the
 *   list named for that slot, failed ones included. A block that doesn't
 *   is `incomplete` too, and the reading stops there.
 * - **A limit per run.** At most `maxTransactions` requests for
 *   transactions and blocks are made for a token in one run, the oldest
 *   slots first; the result says when more are waiting, and since when.
 *   Only about that many entries of the list are kept in memory, however
 *   long it is. A caller that mustn't page a long list (a visitor's
 *   request) gives `maxListed`: a list with that many unread entries is
 *   left to a reading without it. One that mustn't read whole blocks gives
 *   `maxBlocks`: a slot it would have to read as its block is left the
 *   same way.
 * - **What the result says of the token's pulls.** `pullsUnstored` counts
 *   the pulls the launch record counts that aren't stored, whether or not
 *   the run got to the token's newest transaction, with the latest the
 *   oldest of them can have landed: the caller decides how long that may
 *   last.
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
  /**
   * Every transaction of the block at `slot`, each with its logs and its
   * instructions, in the block's own order; null if the node doesn't serve
   * the block.
   */
  blockTransactions(slot: bigint): Promise<readonly WatchTransaction[] | null>;
};

/** A live token's launch record, as far as the checks read it. */
export type LaunchCounts = {
  /** How many pulls the program counted. */
  pulls: number;
  /** Unix seconds of the last of them, by the program's clock; null before the first. */
  lastPullAt: bigint | null;
  /** Whether a pull's restart is still owed to `reseed`. */
  restartPending: boolean;
  /**
   * Unix seconds of the launch, by the program's clock. The node's time
   * for the launch's block is that, or a second more.
   */
  launchedAt: bigint;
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
  /** The most requests for transactions and blocks one run makes for one token. */
  maxTransactions?: number;
  /**
   * The most entries of the token's list one reading looks at. A list with
   * as many unread ones, or more, is left alone (`unlisted`). Default: no
   * limit.
   */
  maxListed?: number;
  /**
   * The most whole blocks one reading asks for. A slot it would have to
   * read as its block beyond that is left where it is, with everything
   * after it (`more`), for a reading without this limit. A block is every
   * transaction of its slot, megabytes on mainnet: a reading that runs in
   * the process that answers visitors gives 0. Default: no limit.
   */
  maxBlocks?: number;
  /** How many signatures one request asks for. */
  pageSize?: number;
  /**
   * How many of a token's transactions in one slot are still fetched one
   * by one. Default: SLOT_READ_AS_BLOCK_ABOVE. With -1 every slot is read
   * as its block: the two ways must store the same rows, and a check can
   * hold them against each other. So with -1 a slot whose block the node
   * doesn't serve is not fetched one by one in its place: such a check
   * would pass without having read a block.
   */
  slotReadAsBlockAbove?: number;
};

/** The most requests for transactions and blocks one run makes for one token. */
export const MAX_TRANSACTIONS_PER_RUN = 1_000;
/** The most signatures one request may ask for (the RPC's own limit). */
export const SIGNATURES_PER_PAGE = 1000;
/**
 * A slot with more of a token's transactions than this is read as its
 * block, in one request, and not one transaction at a time.
 */
export const SLOT_READ_AS_BLOCK_ABOVE = 16;
/**
 * How many seconds the node's time for a block may be ahead of the
 * program's clock in that block, where a list is held against the launch
 * record's `launchedAt`. On devnet the two were equal or one second apart
 * (docs/docs-index.md, step 8).
 */
export const LAUNCH_CLOCK_SLACK_SECONDS = 2n;
/**
 * The place of the launch record among the accounts of Bench's `launch`
 * instruction (the generated client has the same order; the tests hold the
 * two together).
 */
export const LAUNCH_RECORD_AT = 3;
/** The same in `dlmm_launch`, the launch of a token on DLMM Pro. */
export const DLMM_LAUNCH_RECORD_AT = 4;

/** Bench's instructions that create a launch record, with its place among their accounts. */
const LAUNCHES = [
  { discriminator: LAUNCH_DISCRIMINATOR, recordAt: LAUNCH_RECORD_AT },
  { discriminator: DLMM_LAUNCH_DISCRIMINATOR, recordAt: DLMM_LAUNCH_RECORD_AT },
] as const;

/** Whether a transaction is the one in which Bench's `launch` created `launchRecord`. */
export function createdLaunchRecord(
  transaction: Pick<WatchTransaction, "failed" | "instructions">,
  launchRecord: Address,
  programAddress: Address = BENCH_PROGRAM_ADDRESS
): boolean {
  if (transaction.failed || !transaction.instructions) return false;
  return transaction.instructions.some(
    (instruction) =>
      instruction.programAddress === programAddress &&
      LAUNCHES.some(
        ({ discriminator, recordAt }) =>
          discriminator.every((byte, at) => instruction.data[at] === byte) &&
          instruction.accounts[recordAt] === launchRecord
      )
  );
}

/**
 * Whether a time of the node's is no later than the launch's, by the
 * program's clock and the slack between the two
 * (LAUNCH_CLOCK_SLACK_SECONDS): a list that goes back that far goes back to
 * the launch. Not without both times.
 */
function noLaterThanLaunch(
  blockTime: bigint | null,
  launchedAt: bigint | null
): boolean {
  return (
    blockTime !== null &&
    launchedAt !== null &&
    blockTime <= launchedAt + LAUNCH_CLOCK_SLACK_SECONDS
  );
}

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
  /** Rows this run added for instructions that ran, the `unreadable` ones left out. */
  stored: number;
  /** Transactions this run stored as ones of which it couldn't be told what Bench's program did in them. */
  unreadable: number;
  /**
   * More transactions are waiting than this run read. Failed ones above
   * everything that landed don't count: nothing ran in them, and the
   * cursor passes them.
   */
  more: boolean;
  /**
   * Unix seconds: since when the oldest transaction this run left for the
   * next has been waiting. Its block's time, or, where the list held more
   * than the run kept, the time of the last slot read, which is earlier.
   * null if nothing was left for lack of requests, or of blocks the
   * reading may ask for.
   */
  behindSince: bigint | null;
  /**
   * The token's list held as many unread entries as this reading looks at
   * (`maxListed`), or more: nothing was read, and a reading without that
   * limit has to do it.
   */
  unlisted: boolean;
  /** The node didn't serve a transaction or a block it had listed: the rest waits for the next run. */
  waiting: boolean;
  /**
   * Unix seconds of the transaction the node didn't serve, as its list has
   * it; null if the token isn't waiting, or the list gave no time.
   */
  waitingSince: bigint | null;
  /**
   * The node's list wasn't the whole of the token's new transactions (then
   * nothing was read), or a block it gave didn't hold a transaction its
   * list had named for that slot (then the reading stopped there).
   */
  incomplete: boolean;
  /**
   * How many pulls the launch record counts that aren't stored after this
   * run, and the latest the oldest of them can have landed. 0 and null if
   * the record couldn't be read.
   */
  pullsUnstored: number;
  pullsUnstoredSince: bigint | null;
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
 * The pulls the launch record counts that aren't among a token's stored
 * events: how many, and the latest the oldest of them can have landed.
 *
 * A pull stored with its event has its number. One stored without (its
 * logs were cut off) has none, and stands for one of the numbers not seen.
 * The record can be older than the events, so pulls beyond its count are
 * simply not looked at.
 *
 * Pulls are numbered in the order they landed. So the oldest pull that is
 * missing landed before the next one that is stored, and where none after
 * it is stored, by the record's last pull. That time doesn't move on when
 * the owner pulls again: a pull missing for hours stays missing for hours.
 */
export function pullsNotStored(
  events: readonly StoredTokenEvent[],
  counts: Pick<LaunchCounts, "pulls" | "lastPullAt">
): { count: number; since: bigint | null } {
  const pulls = events.filter((event) => event.kind === "pulled");
  const numbered = new Map<number, StoredTokenEvent>();
  for (const pull of pulls)
    if (pull.pullNumber !== null) numbered.set(pull.pullNumber, pull);
  const missing: number[] = [];
  for (let number = 1; number <= counts.pulls; number++)
    if (!numbered.has(number)) missing.push(number);
  const unnumbered = pulls.filter((event) => event.pullNumber === null).length;
  const count = Math.max(0, missing.length - unnumbered);
  if (count === 0) return { count: 0, since: null };
  // Which of the missing numbers the unnumbered pulls stand for isn't
  // known: the oldest missing number is taken as missing, the careful side.
  let since = counts.lastPullAt;
  for (let number = missing[0] + 1; number <= counts.pulls; number++) {
    const later = numbered.get(number);
    if (later) {
      since = later.blockTime;
      break;
    }
  }
  return { count, since };
}

/** How many pulls the launch record counts that aren't stored (`pullsNotStored`). */
export function unstoredPulls(
  events: readonly StoredTokenEvent[],
  counts: Pick<LaunchCounts, "pulls">
): number {
  return pullsNotStored(events, { ...counts, lastPullAt: null }).count;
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

/** How many entries the list gave for one slot, one after the other, failed ones too. */
type SlotCount = { slot: bigint; listed: number };

/**
 * What a list that ended above the cursor's slot still has to show: that it
 * goes back to the launch. Its oldest landed transaction shows it, as the
 * node serves it.
 */
type ListProof = {
  /** The list's oldest landed transaction: the first one a reading reads. */
  signature: Signature;
  /** Whether that transaction, as the node serves it, shows that the list goes back to the launch. */
  shownBy(transaction: WatchTransaction): boolean;
};

/** A token's transactions that haven't been read. */
type Unread = {
  /** The oldest of them, oldest first: at most as many as were asked to be kept. */
  oldest: WatchSignature[];
  /**
   * How many entries the list had for each slot of `oldest`: the failed
   * ones and the ones that weren't kept are counted too.
   */
  listedIn: Map<bigint, number>;
  /** How many there are in all, failed ones left out. */
  found: number;
  /** The newest entry of the list above the cursor, failed or not; null if there is none. */
  newest: WatchSignature | null;
  /** The newest of them that landed; null if none did. */
  newestLanded: WatchSignature | null;
  /** The node's list ended before the cursor's slot and before the launch, or repeated itself. */
  incomplete: boolean;
  /** The list held more entries above the cursor than the reading looks at. */
  unlisted: boolean;
  /**
   * Where whether the list is whole hangs on its oldest landed transaction:
   * what that one has to show. null where nothing hangs on it.
   */
  unproven: ListProof | null;
};

/**
 * The transactions naming a token's launch record that haven't been read:
 * the ones in slots after the cursor's, failed ones left out.
 *
 * `launchedAt` is what a list that ends above the cursor is held against:
 * "unchecked" where only the count is wanted, and null where the launch
 * record couldn't be read.
 */
async function unreadSignatures(
  deps: Pick<
    TokenEventsDependencies,
    "rpc" | "pageSize" | "maxListed" | "programAddress"
  >,
  launchRecord: Address,
  cursor: { slot: bigint } | null,
  launchedAt: bigint | null | "unchecked",
  keep: number
): Promise<Unread> {
  const pageSize = deps.pageSize ?? SIGNATURES_PER_PAGE;
  const maxListed = deps.maxListed ?? Infinity;
  /** Newest first, as they come: its end holds the oldest. Each with the count of its slot's entries. */
  let kept: { entry: WatchSignature; inSlot: SlotCount }[] = [];
  let found = 0;
  let listed = 0;
  let newest: WatchSignature | null = null;
  let newestLanded: WatchSignature | null = null;
  /** The oldest entry the list has given so far, failed or not, and the oldest that landed. */
  let last: WatchSignature | null = null;
  let lastLanded: WatchSignature | null = null;
  /** The entries given so far for the slot the list is at. */
  let inSlot: SlotCount | null = null;
  const result = (how: {
    incomplete?: boolean;
    unlisted?: boolean;
    unproven?: ListProof;
  }): Unread => {
    const oldest = keep > 0 ? kept.slice(-keep).reverse() : [];
    // A list that comes back to a slot after another one has counted it
    // twice: together the two are what it had for that slot.
    const listedIn = new Map<bigint, number>();
    for (const count of new Set(oldest.map((one) => one.inSlot)))
      listedIn.set(count.slot, (listedIn.get(count.slot) ?? 0) + count.listed);
    return {
      oldest: oldest.map(({ entry }) => entry),
      listedIn,
      found,
      newest,
      newestLanded,
      incomplete: how.incomplete ?? false,
      unlisted: how.unlisted ?? false,
      unproven: how.unproven ?? null,
    };
  };
  /** What a list that ended above the cursor's slot is: whole only if it goes back to the launch. */
  const ended = (): Unread => {
    if (launchedAt === "unchecked") return result({});
    // No younger than the launch, by the node's clock: it goes back that
    // far. The list's time for its oldest entry says so, or, where it gave
    // none for that one, its time for the oldest that landed: the oldest
    // entry is no younger than that.
    const listTime = last?.blockTime ?? lastLanded?.blockTime ?? null;
    if (noLaterThanLaunch(listTime, launchedAt)) return result({});
    if (lastLanded === null) return result({ incomplete: true });
    // Otherwise its oldest landed transaction has to show it, as the node
    // serves it. That one is the first a reading reads: it is looked at
    // there, so no request is made for this alone.
    const launched = launchedAt;
    const untimed = listTime === null;
    const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
    return result({
      unproven: {
        signature: lastLanded.signature,
        shownBy: (transaction) =>
          // It is the launch itself, whatever the clocks say.
          createdLaunchRecord(transaction, launchRecord, programAddress) ||
          // Or the list gave no time for it or for anything older, and the
          // time the node serves it with is no later than the launch's. A
          // time the list did give is not set aside for another.
          (untimed && noLaterThanLaunch(transaction.blockTime, launched)),
      },
    });
  };
  /** The entries pages were asked to come before: one seen twice is a list going in circles. */
  const asked = new Set<Signature>();
  let before: Signature | null = null;
  for (;;) {
    const page = await deps.rpc.signatures(launchRecord, before, pageSize);
    // Only an empty page is the list's end: a node may give fewer than
    // asked for. A list that ends above the cursor's slot is whole only if
    // it goes back to the launch: a node that keeps less history, or lags,
    // ends it earlier.
    if (page.length === 0) return ended();
    for (const entry of page) {
      // At or below the cursor's slot: read already, every slot whole.
      if (cursor && entry.slot <= cursor.slot) return result({});
      if (listed >= maxListed) return result({ unlisted: true });
      listed += 1;
      newest ??= entry;
      last = entry;
      // A slot's entries follow each other in the list. How many it has
      // for a slot, failed or not, is what that slot's block is held
      // against: the run keeps only some of them.
      if (inSlot === null || inSlot.slot !== entry.slot)
        inSlot = { slot: entry.slot, listed: 0 };
      inSlot.listed += 1;
      if (entry.failed) continue;
      newestLanded ??= entry;
      lastLanded = entry;
      found += 1;
      if (keep === 0) continue;
      kept.push({ entry, inSlot });
      // Only the oldest are read in this run: the rest needn't be held.
      if (kept.length > 2 * keep + pageSize) kept = kept.slice(-keep);
    }
    // As many looked at as the reading looks at: no further page is asked
    // for, whatever it would hold.
    if (listed >= maxListed) return result({ unlisted: true });
    before = page[page.length - 1].signature;
    if (asked.has(before)) return result({ incomplete: true });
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
  return (
    await unreadSignatures(deps, token.launchRecord, cursor, "unchecked", 0)
  ).found;
}

/** One slot's unread transactions, as the list gave them, oldest first. */
type SlotEntries = {
  slot: bigint;
  entries: WatchSignature[];
  /**
   * How many entries the list had for the slot in all: the failed ones,
   * and the ones that weren't kept, are counted too.
   */
  listed: number;
  /** False where the list held more than was kept, and these may not be all of the slot's. */
  whole: boolean;
};

/** The kept entries by slot, oldest first. */
function bySlot(unread: Unread): SlotEntries[] {
  const slots: SlotEntries[] = [];
  for (const entry of unread.oldest) {
    const last = slots[slots.length - 1];
    if (last && last.slot === entry.slot) last.entries.push(entry);
    else
      slots.push({
        slot: entry.slot,
        entries: [entry],
        listed: unread.listedIn.get(entry.slot) ?? 0,
        whole: true,
      });
  }
  // The newest slot kept may have lost some of its own to the cut.
  if (unread.found > unread.oldest.length && slots.length > 0)
    slots[slots.length - 1].whole = false;
  return slots;
}

/** A slot's transactions that name the record, in the order they are stored in. */
type SlotRead =
  | { transactions: WatchTransaction[] }
  /** The node didn't serve a transaction, a block or a time it should have. */
  | { waiting: WatchSignature }
  /**
   * The block doesn't hold what the list named for its slot, or the list's
   * oldest landed transaction doesn't show that the list goes back to the
   * launch (`ListProof`).
   */
  | "incomplete";

/**
 * A slot's transactions, fetched one by one in the list's order. `proof`
 * is what the list's oldest landed transaction has to show, if the list
 * hangs on it and this slot holds it.
 */
async function readOneByOne(
  rpc: TokenEventsRpc,
  slot: SlotEntries,
  proof: ListProof | null
): Promise<SlotRead> {
  const transactions: WatchTransaction[] = [];
  for (const entry of slot.entries) {
    const transaction = await rpc.transaction(entry.signature);
    if (!transaction) return { waiting: entry };
    // Before its time is asked after: from a list that isn't whole nothing
    // is read, whatever else is missing.
    if (proof?.signature === entry.signature && !proof.shownBy(transaction))
      return "incomplete";
    const blockTime = transaction.blockTime ?? entry.blockTime;
    if (blockTime === null) return { waiting: entry };
    transactions.push({ ...transaction, blockTime });
  }
  return { transactions };
}

/**
 * A slot's transactions out of its block: every landed one that names the
 * record, in the block's own order, whether or not the list had it. `proof`
 * as for `readOneByOne`.
 */
function readFromBlock(
  block: readonly WatchTransaction[],
  slot: SlotEntries,
  launchRecord: Address,
  proof: ListProof | null
): SlotRead {
  const naming = block.filter((transaction) =>
    transaction.accountKeys.includes(launchRecord)
  );
  // The block is the slot itself: what the list named for it must be in
  // it. The entries the run kept are looked for by name. The others, the
  // failed ones and the ones the run's limit cut off, can only be counted:
  // a block with fewer transactions that name the record than the list had
  // for its slot lacks one of them, and one the limit cut off may be a
  // claim.
  const inBlock = new Map(
    naming.map((transaction) => [transaction.signature, transaction])
  );
  if (
    slot.entries.some((entry) => !inBlock.has(entry.signature)) ||
    naming.length < slot.listed
  )
    return "incomplete";
  if (proof) {
    const oldest = inBlock.get(proof.signature);
    if (!oldest || !proof.shownBy(oldest)) return "incomplete";
  }
  const transactions: WatchTransaction[] = [];
  for (const transaction of naming) {
    if (transaction.failed) continue;
    const blockTime = transaction.blockTime ?? slot.entries[0].blockTime;
    if (blockTime === null) return { waiting: slot.entries[0] };
    transactions.push({ ...transaction, blockTime });
  }
  return { transactions };
}

/** Reads a live token's new transactions into the store. */
export async function syncTokenEvents(
  deps: TokenEventsDependencies,
  token: { mint: Address; launchRecord: Address }
): Promise<TokenSyncReport> {
  const programAddress = deps.programAddress ?? BENCH_PROGRAM_ADDRESS;
  const maxTransactions = deps.maxTransactions ?? MAX_TRANSACTIONS_PER_RUN;
  const maxBlocks = deps.maxBlocks ?? Infinity;
  const asBlockAbove = deps.slotReadAsBlockAbove ?? SLOT_READ_AS_BLOCK_ABOVE;

  // Before the list: whatever the record counts is then in the list too.
  const counts = await deps.launchCounts(token.mint);
  const cursor = await deps.store.cursor(token.mint);
  // One entry more than the run has requests for: the slot that entry is
  // in may be cut short by what is kept, and one by one the run never gets
  // that far.
  const unread = await unreadSignatures(
    deps,
    token.launchRecord,
    cursor,
    counts?.launchedAt ?? null,
    maxTransactions + 1
  );

  const report: TokenSyncReport = {
    found: unread.found,
    read: 0,
    stored: 0,
    unreadable: 0,
    more: unread.unlisted,
    behindSince: null,
    unlisted: unread.unlisted,
    waiting: false,
    waitingSince: null,
    incomplete: unread.incomplete,
    pullsUnstored: 0,
    pullsUnstoredSince: null,
    gaps: [],
  };

  /** Requests made for transactions and blocks, and how many of them were for blocks. */
  let requests = 0;
  let blocks = 0;
  /** The newest slot read whole in this run, and its block's time. */
  let done: { slot: bigint; blockTime: bigint | null } | null = null;
  /** Whether every slot kept was read. */
  let throughKept = true;
  /**
   * What the list's oldest landed transaction still has to show, where the
   * list hangs on it. That transaction is in the first slot read, so the
   * request that reads it is the one that looks at it: the run makes none
   * beyond its limit, and none at all with a limit of 0.
   */
  let proof = unread.unproven;

  // The oldest slot first, each whole, so the cursor never passes a
  // transaction unread. From a list that isn't whole, or wasn't looked
  // through, nothing is read: the cursor would pass what it left out.
  const unusable = unread.incomplete || unread.unlisted;
  const slots = unusable ? [] : bySlot(unread);
  for (const slot of slots) {
    // One by one while they are few and the run has requests for all of
    // them. Otherwise the slot's block, which is one request however many
    // there are: so a slot is always finished once it is begun.
    const asBlock =
      !slot.whole ||
      slot.entries.length > asBlockAbove ||
      slot.entries.length > maxTransactions - requests;
    // No request left, or the slot takes a block and this reading may ask
    // for no more of them: the slot waits for the next reading, with
    // everything after it.
    if (requests >= maxTransactions || (asBlock && blocks >= maxBlocks)) {
      throughKept = false;
      report.more = true;
      report.behindSince = slot.entries[0].blockTime ?? done?.blockTime ?? null;
      break;
    }
    let read: SlotRead;
    if (asBlock) {
      requests += 1;
      blocks += 1;
      let block: readonly WatchTransaction[] | null = null;
      let failure: { error: unknown } | null = null;
      try {
        block = await deps.rpc.blockTransactions(slot.slot);
      } catch (error) {
        failure = { error };
      }
      if (block) {
        read = readFromBlock(block, slot, token.launchRecord, proof);
      } else if (
        // The node doesn't serve the block: its request failed, or it says
        // it has none. One by one after all, where that reads the slot
        // whole too: the run kept every landed entry the list had for it,
        // and has requests left for them. Not where every slot was to be
        // read as its block (`slotReadAsBlockAbove`).
        asBlockAbove >= 0 &&
        slot.whole &&
        slot.entries.length <= maxTransactions - requests
      ) {
        requests += slot.entries.length;
        read = await readOneByOne(deps.rpc, slot, proof);
      } else if (failure) {
        throw failure.error;
      } else {
        read = { waiting: slot.entries[0] };
      }
    } else {
      requests += slot.entries.length;
      read = await readOneByOne(deps.rpc, slot, proof);
    }
    if (read === "incomplete") {
      throughKept = false;
      report.incomplete = true;
      break;
    }
    if ("waiting" in read) {
      throughKept = false;
      report.waiting = true;
      report.waitingSince = read.waiting.blockTime;
      break;
    }
    // The slot that holds the list's oldest landed transaction is read:
    // the list has shown what it had to.
    proof = null;

    const rows: StoredTokenEvent[] = [];
    for (const transaction of read.transactions) {
      // A node that listed it as landed and now says it failed: nothing ran.
      const { actions, unreadable } = transaction.failed
        ? { actions: [], unreadable: false }
        : readBenchActions(transaction, { mint: token.mint, programAddress });
      const at = {
        mint: token.mint,
        signature: transaction.signature,
        slot: slot.slot,
        // Set by the slot's reading: never null here.
        blockTime: transaction.blockTime as bigint,
      };
      actions.forEach((action, ordinal) =>
        rows.push(stored(action, { ...at, ordinal }))
      );
      if (unreadable)
        rows.push({
          ...at,
          ordinal: actions.length,
          kind: "unreadable",
          ...NO_AMOUNTS,
        });
    }
    report.read += read.transactions.length;
    const added = await deps.store.record(
      {
        mint: token.mint,
        signature: slot.entries[slot.entries.length - 1].signature,
        slot: slot.slot,
      },
      rows
    );
    for (const row of added)
      if (row.kind === "unreadable") report.unreadable += 1;
      else report.stored += 1;
    done = {
      slot: slot.slot,
      blockTime:
        read.transactions[0]?.blockTime ?? slot.entries[0].blockTime ?? null,
    };
  }

  if (throughKept && !unusable && unread.newest) {
    const reached = done?.slot ?? cursor?.slot ?? null;
    const above = (entry: WatchSignature | null) =>
      entry !== null && (reached === null || entry.slot > reached);
    if (above(unread.newestLanded)) {
      // The list held more than the run kept, and some of that landed in
      // slots after the last one read: it waits for the next run.
      report.more = true;
      report.behindSince = done?.blockTime ?? null;
    } else if (above(unread.newest)) {
      // Everything that landed was read, and what the list holds above it
      // failed: nothing ran there. The cursor passes it, so the next
      // reading doesn't list it again. That holds where the list held more
      // than the run kept, too: the rest was in the last slot read, which
      // was then read as its block.
      await deps.store.record(
        {
          mint: token.mint,
          signature: unread.newest.signature,
          slot: unread.newest.slot,
        },
        []
      );
    }
  }

  if (!counts) return report;
  const events = await deps.store.events(token.mint);
  const notStored = pullsNotStored(events, counts);
  report.pullsUnstored = notStored.count;
  report.pullsUnstoredSince = notStored.since;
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
