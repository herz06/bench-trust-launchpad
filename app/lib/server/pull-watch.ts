import "server-only";
import type { Address, Signature } from "@solana/kit";
import type {
  ParsedLogs,
  PullCheck,
  PullOutflow,
  PullToCheck,
  PullWatchRpc,
  WatchTokenBalance,
  WatchTransaction,
} from "./token-events-types";

/**
 * Watches a pull for front-running (docs/creator-withdrawal-model.md, Pull
 * without warning 7): did anyone take SOL out of the token's pool just before
 * the owner did? Whoever knew of a pull in advance could sell first, and that
 * SOL would be missing from the owner's payout.
 *
 * Two steps, so that the facts are stored and the judgement isn't:
 * - `checkPull` reads from the chain what left the pool's SOL vault before
 *   the pull, when, and in whose block.
 * - `pullVerdict` judges those facts. Where it draws its lines can change
 *   later without the chain being read again.
 *
 * What is looked at:
 * - **The pull's own slot**, read as a whole block, so nothing in it can be
 *   missed. The validator that produced that block could put a sell of its
 *   own before the pull.
 * - **The window:** the 151 blocks before the pull's, as long as its
 *   blockhash can have lived. A pull that came through Bench didn't exist
 *   before that, so a sell in there, in another validator's block, means the
 *   pull leaked somewhere else.
 * - **The context:** the 10 minutes before the pull. An earlier attempt that
 *   expired leaves no trace on the chain, but it was seen on its way.
 *
 * A check says nothing before the node's answers are proven complete. The
 * window and the context are read from the SOL vault's own transaction
 * list, and the vault's amount after each transaction must be its amount
 * before the next one, without a gap: from a transaction older than
 * everything looked at, or from the vault's creation, up to the pull.
 * Whatever the chain or the node is missing makes the pull "unchecked", with
 * the reason: it is tried again later, and never reported as clean.
 *
 * Anyone can name the SOL vault in a transaction of their own without
 * touching what it holds: as one more account of a plain transfer, say.
 * Such a transaction shows no amount of the vault, neither before nor after
 * it, and is passed over. It doesn't keep a pull from being checked, it is
 * no part of the chain of amounts, and the chain never starts from it.
 *
 * Anyone can also send so many of them that the list can't be read within
 * the check's limits. Before the window that only shortens the context.
 * Where it keeps the list from being read through the window, the window is
 * read block by block instead, like the pull's own slot: however many
 * transactions name the vault, none can be hidden in a block that is read
 * whole. A pull that didn't come through Bench has no window, and so no
 * blocks to read instead: it stays unchecked until the caller raises the
 * check's limit. More transactions are then fetched and more entries of the
 * list looked at, so however many such transactions there are, a limit
 * large enough reads past them.
 *
 * Nothing here logs, and an RPC error is passed on as it is: the caller keeps
 * its text out of every answer and log (the server's RPC URL may carry an API
 * key).
 */

/**
 * How many blocks a recent blockhash is valid for: Solana's rule. A
 * transaction can land only in the 151 blocks after the one whose blockhash
 * it names. Blocks, not slots: a skipped slot has no block, so skipped slots
 * stretch it.
 *
 * A pull that came through Bench runs on a recent blockhash: the relay lets
 * nothing ride along with it (pull-relay.ts), so it can't advance a durable
 * nonce. Its bytes can't have existed before the 151st block before its own.
 */
export const BLOCKHASH_LIFETIME_BLOCKS = 151;

/**
 * How far back the context reaches, in seconds: 10 minutes, Bench's own
 * choice. An attempt whose blockhash ran out leaves no trace on the chain,
 * but it was seen on its way, and an owner whose pull didn't land tries
 * again within minutes. So what left the pool in that time is kept and
 * shown, though by itself it proves nothing about the pull that landed.
 */
export const PULL_CONTEXT_SECONDS = 600n;

/**
 * How many slots back the window's start is looked for: about 11 hours'
 * worth. A local chain that forks a cluster starts at the cluster's slot,
 * not at 0, so a chain shorter than 151 blocks can't be told by reaching
 * slot 0. If the 151 blocks aren't found this far back, the earliest block
 * found counts as the chain's first.
 */
export const WINDOW_SEARCH_SLOTS = 100_000n;

/**
 * The most transactions one check fetches from the SOL vault's transaction
 * list, unless the caller names another number
 * (`PullWatchOptions.maxTransactions`). An entry of the list that failed,
 * or that is of the pull's own slot, is never fetched and costs nothing.
 *
 * As many again may be fetched for their logs: the transactions that came
 * out of a block and took SOL out, in the pull's own slot and in the window
 * where it was read block by block. That allowance is its own, however much
 * of the list was read. It goes to the ones closest to the pull first, and
 * a transaction it doesn't reach is excused nothing. So one check fetches
 * at most twice this many transactions.
 *
 * Where the list's limit is reached decides what follows (`checkPull`).
 * Before the window, with something read there to start the chain from, the
 * check stands with a shorter context. Otherwise the window is read block
 * by block, at most 151 blocks, and only then. A pull without a window has
 * no blocks to fall back on and is "unchecked". A caller that meets a busy
 * pool can raise the limit, and the most entries of the list looked at
 * rises with it (SIGNATURES_LISTED_PER_TRANSACTION_READ).
 */
export const MAX_TRANSACTIONS_READ = 1_000;

/**
 * The most entries of the SOL vault's transaction list one check looks at,
 * where it may fetch MAX_TRANSACTIONS_READ transactions or fewer. A check
 * that may fetch more looks at more
 * (SIGNATURES_LISTED_PER_TRANSACTION_READ): this is the least the limit
 * ever is.
 *
 * Every entry of every page counts, also one the node has given before: so
 * a node that keeps giving entries it gave already can't keep a check going
 * forever, and neither can a list full of failed transactions, which are
 * never fetched. A page without a single new entry ends the reading at
 * once. Either way what follows is what follows from reaching the limit on
 * transactions fetched: a shorter context, the window read block by block,
 * or "unchecked" for a pull without a window.
 */
export const MAX_SIGNATURES_LISTED = 50_000;

/**
 * How many entries of the list a check looks at for each transaction it may
 * fetch from it: for the default's 1,000 transactions that is
 * MAX_SIGNATURES_LISTED. So the one limit a caller can raise
 * (`PullWatchOptions.maxTransactions`) raises both.
 *
 * A number of entries that nothing raised would keep a pull without a
 * window unchecked for good. A failed transaction that names the vault
 * costs 5,000 lamports to send and is never fetched: behind more of them
 * than that number, the limit on transactions fetched is never reached, and
 * raising it would change nothing.
 */
export const SIGNATURES_LISTED_PER_TRANSACTION_READ = 50;

/**
 * How many entries of the SOL vault's transaction list are asked for at a
 * time: the most a node gives.
 */
export const SIGNATURE_PAGE_SIZE = 1_000;

/**
 * Where a verdict's lines are drawn. They are Bench's own judgement of what
 * "sells that look like front-running" are (docs/creator-withdrawal-model.md,
 * Pull without warning 7), not facts of the chain. A check stores the facts
 * and not the verdict, so the lines can move and every pull be judged again.
 *
 * A share is what an outflow took of what there was to take: the outflow
 * over the outflow plus what the pull then paid the owner and left for them.
 * It is given in basis points: 100 is 1%.
 */
export type PullThresholds = {
  /**
   * "front-run": the outflows in the pull's own slot and in the earlier
   * slots inside the window led by the same validator, or by one that can't
   * be told, come to at least this many lamports together…
   */
  frontRunLamports: bigint;
  /** …or to at least this share. */
  frontRunShareBps: bigint;
  /** "leak suspected": one outflow inside the window of at least this share… */
  leakShareBps: bigint;
  /**
   * …or all the window's outflows together of at least this share. Beside a
   * front-run, the same two lines judge by themselves the window's outflows
   * that aren't known to be the pull's own validator's.
   */
  leakTotalShareBps: bigint;
};

/**
 * - 0.01 SOL or 1% in the slots of the pull's own validator: low, because
 *   that validator is the one that can put a sell of its own before the
 *   pull. 0.01 SOL keeps dust out, and 1% still catches a sell before a
 *   small pull. Its outflows count together, so a sell made in pieces is
 *   no smaller than one made at once.
 * - The same low lines where a validator can't be told, the one of the
 *   pull's block or the one of an outflow's slot: it may have been the
 *   pull's own, so its outflows count with that validator's. Not knowing
 *   never makes a verdict milder.
 * - 5% for one outflow and 10% for all together in the rest of the window:
 *   higher, because holders sell at any time, and a minute's ordinary
 *   selling shouldn't read as a leak. Beside a front-run, these lines judge
 *   by itself whatever left the pool in a slot that isn't known to be the
 *   pull's own validator's: another validator's slot, or one whose
 *   validator can't be told. So a front-run never hides a leak. An outflow
 *   that only may have been the pull's validator's counts on both sides:
 *   not knowing is the careful side both ways.
 */
export const PULL_THRESHOLDS: PullThresholds = {
  frontRunLamports: 10_000_000n,
  frontRunShareBps: 100n,
  leakShareBps: 500n,
  leakTotalShareBps: 1_000n,
};

export type PullWatchDependencies = {
  rpc: PullWatchRpc;
  /**
   * Bench's events for `mint` in a transaction that was fetched, with its
   * logs or without them. Whoever provides it reads DAMM v2's instructions'
   * events from Bench's own call frames in the logs only, and DLMM Pro's
   * from the program's calls to itself among the instructions, which
   * nothing cuts off; it holds them against the instructions that ran in
   * the transaction, and a collection whose logs were cut off may come with
   * what its own transfers moved instead (program-actions.ts:
   * benchEventsOf). A transaction without logs in which a DAMM v2
   * instruction ran for the token must come back unreadable, whatever its
   * transfers say: such a one excuses nothing.
   */
  benchEvents(
    transaction: WatchTransaction,
    mint: Address
  ): Promise<ParsedLogs>;
  /** Bench's payer: the fee payer of every pull that came through Bench's relay. */
  benchPayer: Address;
};

export type PullWatchOptions = {
  /**
   * The most transactions the check fetches from the SOL vault's
   * transaction list. Default: MAX_TRANSACTIONS_READ.
   *
   * The most entries of the list it looks at follows from it:
   * SIGNATURES_LISTED_PER_TRANSACTION_READ for each transaction, and never
   * fewer than MAX_SIGNATURES_LISTED. So a larger number here raises both
   * limits, and a smaller one lowers only the first.
   */
  maxTransactions?: number;
};

/**
 * Why a pull couldn't be checked. It says what the chain or the node didn't
 * give, never anything about the pull.
 */
export type PullUncheckedReason =
  /**
   * The node doesn't serve a block the check reads whole: the pull's own,
   * or one of the window's where the window is read block by block.
   */
  | "block-unavailable"
  /** The block of the pull's slot doesn't hold its transaction. */
  | "pull-not-in-block"
  /** The block holds it as a failed transaction, which pulled nothing. */
  | "pull-failed"
  /** The node doesn't serve a transaction the check has to read. */
  | "transaction-unavailable"
  /**
   * A vault's amount is missing where it can't be: the node gave no token
   * amounts for a transaction that names the SOL vault; the SOL vault's
   * amount is shown before a transaction and not after it, or not before
   * one that didn't create it (the pull among them); or an outflow names
   * the token vault without its amount on both sides.
   */
  | "balance-missing"
  /** The SOL vault's amounts don't follow from one transaction to the next: one is missing. */
  | "vault-chain-broken"
  /**
   * The SOL vault's transaction list ended before anything older than the
   * time looked at, and not at the vault's creation: the node doesn't have
   * all of it.
   */
  | "history-incomplete"
  /**
   * A limit kept the SOL vault's transaction list from being read far
   * enough, the one on transactions fetched or the one on entries looked
   * at, and the pull has no window whose blocks could be read instead.
   * `PullWatchOptions.maxTransactions` raises both limits.
   */
  | "too-many-transactions";

export type PullCheckResult =
  { checked: PullCheck } | { unchecked: PullUncheckedReason };

/**
 * A token account's amounts before and after a transaction; an amount is
 * undefined where the transaction has no balance entry for the account.
 * "not named" if the account isn't among the transaction's accounts, "not
 * given" if the node gave no list of balances, which says nothing.
 */
function amountsOf(
  transaction: WatchTransaction,
  account: Address
):
  | { pre: bigint | undefined; post: bigint | undefined }
  | "not named"
  | "not given" {
  const index = transaction.accountKeys.indexOf(account);
  if (index < 0) return "not named";
  const { preTokenBalances, postTokenBalances } = transaction;
  if (!preTokenBalances || !postTokenBalances) return "not given";
  const amount = (balances: readonly WatchTokenBalance[]) =>
    balances.find((balance) => balance.accountIndex === index)?.amount;
  return { pre: amount(preTokenBalances), post: amount(postTokenBalances) };
}

/** One transaction of the SOL vault, as a link in the chain of its amounts. */
type Link = {
  signature: Signature;
  slot: bigint;
  blockTime: bigint | null;
  /**
   * Its place in its block, where it came out of a block: the pull's own,
   * or one of the window's where the window was read block by block. null
   * where it came from the SOL vault's transaction list, which doesn't say.
   */
  txIndex: number | null;
  /** False for one that is read only to start the chain from: what it took isn't looked at. */
  judged: boolean;
  /**
   * The SOL vault's amount before it. null if it shows none: a token account
   * has no amount before the transaction that creates it.
   */
  pre: bigint | null;
  post: bigint;
  /** Its accounts and balances; its logs too, unless it came out of a block. */
  transaction: WatchTransaction;
};

/**
 * A transaction that names the SOL vault, as a link in the chain of its
 * amounts.
 *
 * - null if it shows no amount of the vault, neither before nor after it:
 *   it can't have moved the vault, and is passed over. A node records token
 *   amounts only for a transaction that names a token program, and only for
 *   the accounts that are token accounts at that moment. So a plain
 *   transfer that lists the vault shows none, and neither does a
 *   transaction from before the vault existed.
 * - "balance-missing" if the vault's amounts can't be told: the node gave
 *   no balances, it gave the transaction without the vault among its
 *   accounts, or the vault's amount is shown before the transaction and not
 *   after it.
 *
 * An amount after the transaction and none before it is the vault's
 * creation.
 */
function linkOf(
  transaction: WatchTransaction,
  solVault: Address,
  place: Pick<Link, "signature" | "slot" | "blockTime" | "txIndex" | "judged">
): Link | "balance-missing" | null {
  const amounts = amountsOf(transaction, solVault);
  if (amounts === "not named" || amounts === "not given")
    return "balance-missing";
  if (amounts.post === undefined)
    return amounts.pre === undefined ? null : "balance-missing";
  return {
    ...place,
    pre: amounts.pre ?? null,
    post: amounts.post,
    transaction,
  };
}

/** Whether the SOL vault held less after the transaction than before it. */
const tookSol = (link: Link): link is Link & { pre: bigint } =>
  link.pre !== null && link.post < link.pre;

/**
 * The links among a block's transactions, in the block's own order: every
 * transaction that didn't fail and names the SOL vault, unless it is passed
 * over (`linkOf`). Each has its place among `transactions`, which start at
 * the block's first, and each is judged. "balance-missing" if the vault's
 * amounts can't be told for one of them.
 */
function blockLinks(
  transactions: readonly WatchTransaction[],
  solVault: Address,
  block: { slot: bigint; blockTime: bigint | null }
): Link[] | "balance-missing" {
  const links: Link[] = [];
  for (let index = 0; index < transactions.length; index++) {
    const transaction = transactions[index];
    if (transaction.failed || !transaction.accountKeys.includes(solVault))
      continue;
    const link = linkOf(transaction, solVault, {
      signature: transaction.signature,
      slot: block.slot,
      blockTime: block.blockTime,
      txIndex: index,
      judged: true,
    });
    if (link === "balance-missing") return "balance-missing";
    if (link) links.push(link);
  }
  return links;
}

/**
 * Walks the chain of amounts back through `links`, which are in the
 * ledger's order: the last one must leave the SOL vault holding `expected`,
 * and each one before it what the next one found.
 *
 * Gives what the vault must hold after the next older transaction: null
 * once a link shows no amount before it, which only the vault's creation
 * does. A link older than that is "balance-missing"; one that doesn't fit
 * is "vault-chain-broken".
 */
function chainBack(
  links: readonly Link[],
  expected: bigint | null
): { expected: bigint | null } | { unchecked: PullUncheckedReason } {
  for (let i = links.length - 1; i >= 0; i--) {
    if (expected === null) return { unchecked: "balance-missing" };
    if (links[i].post !== expected) return { unchecked: "vault-chain-broken" };
    expected = links[i].pre;
  }
  return { expected };
}

/** A pull's window: the slot it starts at, and how many blocks the node counted in it. */
type Window = { startSlot: bigint; blocks: number };

/**
 * The window before the block in `slot`: it starts at the slot of the 151st
 * block before that one. Skipped slots have no block, so more slots are
 * asked for than blocks are needed: twice as many first, then twice as many
 * again, until the blocks are found. On a chain that has fewer before
 * `slot`, it starts at the earliest block there is, and at `slot` itself if
 * there is none.
 */
async function findWindow(rpc: PullWatchRpc, slot: bigint): Promise<Window> {
  const lowest = slot > WINDOW_SEARCH_SLOTS ? slot - WINDOW_SEARCH_SLOTS : 0n;
  let earliest = slot;
  let missing = BLOCKHASH_LIFETIME_BLOCKS;
  let span = BigInt(2 * BLOCKHASH_LIFETIME_BLOCKS);
  let end = slot - 1n;
  while (end >= lowest) {
    const start = end - span + 1n > lowest ? end - span + 1n : lowest;
    const slots = await rpc.blockSlots(start, end);
    if (slots.length >= missing)
      return {
        startSlot: slots[slots.length - missing],
        blocks: BLOCKHASH_LIFETIME_BLOCKS,
      };
    if (slots.length > 0) earliest = slots[0];
    missing -= slots.length;
    end = start - 1n;
    span *= 2n;
  }
  return { startSlot: earliest, blocks: BLOCKHASH_LIFETIME_BLOCKS - missing };
}

/** What was read of the SOL vault's transactions from before the pull's slot. */
type Earlier = {
  /** The links, in the order they were read. */
  links: Link[];
  /**
   * Whether there is a slot the chain starts from. If not, the list ended
   * first, and must have ended at the vault's creation.
   */
  anchored: boolean;
  /**
   * From when on everything was read: the context's start, or a later time
   * if a limit cut the context short.
   */
  contextStartTime: bigint;
};

/**
 * Reads the SOL vault's transactions from before the pull's slot, paging
 * its list back from the pull, newest first:
 * - everything inside the window and the context, to be judged;
 * - and behind that the newest slot that has a link, read whole, only to
 *   start the chain of amounts from.
 *
 * A listed transaction is fetched before anything is decided on it: only
 * the transaction itself shows whether it is a link at all (`linkOf`). One
 * that is passed over is neither judged nor what the chain starts from.
 * Otherwise anyone could park a transfer that names the vault just behind
 * the context, and the oldest transaction judged would follow from nothing.
 *
 * Failed transactions aren't fetched: they change no amount. Neither are
 * those of the pull's own slot, which its block shows.
 *
 * Two limits: `budget` transactions fetched, and
 * SIGNATURES_LISTED_PER_TRANSACTION_READ times as many entries of the list
 * looked at, never fewer than MAX_SIGNATURES_LISTED. What follows depends
 * on where the entry is at which one of them is reached:
 * - **Inside the window,** or anywhere for a pull that has no window (its
 *   whole context is judged as one): the list can't check the pull, which
 *   is "too-many-transactions". A check that left part of the window out
 *   would say nothing. `checkPull` then reads the window's blocks, if the
 *   pull has a window.
 * - **Before the window:** the check stands, and its context is cut short.
 *   What was read of that entry's slot is dropped, because the slot isn't
 *   whole. The oldest slot left that lies before the window becomes the one
 *   the chain starts from, and the context starts one second after that
 *   slot's block: from then on everything was read. If no slot before the
 *   window is left, the list can't check the pull either.
 */
async function readEarlier(
  rpc: PullWatchRpc,
  pull: PullToCheck,
  scope: { windowStartSlot: bigint | null; contextStartTime: bigint },
  budget: number
): Promise<Earlier | { unchecked: PullUncheckedReason }> {
  const links: Link[] = [];
  const seen = new Set<Signature>();
  /** The slot the chain starts from, once a link older than everything looked at has shown up. */
  let anchorSlot: bigint | null = null;
  let listed = 0;
  let fetched = 0;
  // The most entries looked at follows the budget, so that raising the one
  // raises the other, and is never fewer than MAX_SIGNATURES_LISTED. A
  // comparison, not Math.max: a budget that is no number (NaN) leaves the
  // least in place, where Math.max would give a limit nothing ever reaches.
  const inProportion = budget * SIGNATURES_LISTED_PER_TRANSACTION_READ;
  const mostListed =
    inProportion > MAX_SIGNATURES_LISTED ? inProportion : MAX_SIGNATURES_LISTED;

  /** What was read, with nothing judged in the slot the chain starts from. */
  const finished = (
    kept: readonly Link[],
    startSlot: bigint | null,
    contextStartTime: bigint
  ): Earlier => ({
    links: kept.map((link) =>
      link.slot === startSlot ? { ...link, judged: false } : link
    ),
    anchored: startSlot !== null,
    contextStartTime,
  });

  /** The reading ends at a list entry of `slot`: a limit was reached there, or the list stopped moving on. */
  const stoppedAt = (
    slot: bigint
  ): Earlier | { unchecked: PullUncheckedReason } => {
    const { windowStartSlot } = scope;
    if (windowStartSlot === null || slot >= windowStartSlot)
      return { unchecked: "too-many-transactions" };
    // Only the slots newer than that entry's were read whole.
    const whole = links.filter((link) => link.slot > slot);
    let startSlot: bigint | null = null;
    for (const link of whole)
      if (startSlot === null || link.slot < startSlot) startSlot = link.slot;
    // A slot of the window can't start the chain: it has to be judged.
    if (startSlot === null || startSlot >= windowStartSlot)
      return { unchecked: "too-many-transactions" };
    // Every later block is of a later slot, so everything from the next
    // second on was read. Never earlier than the context was asked for, and
    // as it was asked for if that block's time isn't known.
    const blockTime =
      whole.find((link) => link.slot === startSlot && link.blockTime !== null)
        ?.blockTime ?? null;
    return finished(
      whole,
      startSlot,
      blockTime !== null && blockTime + 1n > scope.contextStartTime
        ? blockTime + 1n
        : scope.contextStartTime
    );
  };

  let before = pull.signature;
  for (;;) {
    const page = await rpc.signaturesBefore(
      pull.solVault,
      before,
      SIGNATURE_PAGE_SIZE
    );
    // Only an empty page is the list's end: a node may give fewer than asked for.
    if (page.length === 0)
      return finished(links, anchorSlot, scope.contextStartTime);
    // A page without one new entry: the node's list isn't moving on, and
    // asking again would bring the same until the limit is reached.
    if (page.every((entry) => seen.has(entry.signature)))
      return stoppedAt(page[0].slot);
    for (const entry of page) {
      // The slot the chain starts from is complete.
      if (anchorSlot !== null && entry.slot < anchorSlot)
        return finished(links, anchorSlot, scope.contextStartTime);
      if (listed >= mostListed) return stoppedAt(entry.slot);
      listed += 1;
      if (seen.has(entry.signature)) continue;
      seen.add(entry.signature);
      if (entry.failed || entry.slot >= pull.slot) continue;
      if (fetched >= budget) return stoppedAt(entry.slot);
      fetched += 1;
      const transaction = await rpc.transaction(entry.signature);
      if (!transaction) return { unchecked: "transaction-unavailable" };
      // Inside the context by its time (an unknown time counts as inside), or
      // inside the window by its slot: the window is the longer of the two
      // where blocks are slow.
      const inside =
        entry.blockTime === null ||
        entry.blockTime >= scope.contextStartTime ||
        (scope.windowStartSlot !== null && entry.slot >= scope.windowStartSlot);
      const link = linkOf(transaction, pull.solVault, {
        signature: entry.signature,
        slot: entry.slot,
        blockTime: transaction.blockTime ?? entry.blockTime,
        txIndex: null,
        judged: inside,
      });
      if (link === "balance-missing") return { unchecked: "balance-missing" };
      // Passed over: it is no link, so the chain can't start from it either.
      if (!link) continue;
      if (anchorSlot === null && !inside) anchorSlot = entry.slot;
      links.push(link);
    }
    before = page[page.length - 1].signature;
  }
}

/** The window, read block by block. */
type WindowBlocks = {
  /** The links of its blocks, in the ledger's order. */
  links: Link[];
  /** The validator that produced each of its blocks, by slot. */
  leaders: Map<bigint, Address | null>;
  /** The time of its first block; null if the node doesn't say it, or the window has no block. */
  startTime: bigint | null;
};

/**
 * Reads the window as whole blocks, the way the pull's own slot is read:
 * every block from the window's start up to the pull's, oldest first, and
 * in each one every transaction that didn't fail and names the SOL vault
 * (`blockLinks`).
 *
 * A check falls back on this where the SOL vault's transaction list can't
 * be read through the window within its limits. A transaction can't be
 * hidden in a block that is read whole, however many others name the vault
 * around it. It costs one block read for each block of the window, 151 at
 * most, so it is done only then.
 *
 * The node counted the window's blocks when the window's start was found.
 * If it now lists another number of them, or not the same first one, or
 * doesn't serve one it lists, the window can't be read whole:
 * "block-unavailable".
 */
async function readWindow(
  rpc: PullWatchRpc,
  pull: PullToCheck,
  window: Window
): Promise<WindowBlocks | { unchecked: PullUncheckedReason }> {
  const links: Link[] = [];
  const leaders = new Map<bigint, Address | null>();
  let startTime: bigint | null = null;
  // No block before the pull's own: the window has none to read.
  if (window.blocks === 0) return { links, leaders, startTime };
  const slots = await rpc.blockSlots(window.startSlot, pull.slot - 1n);
  if (slots.length !== window.blocks || slots[0] !== window.startSlot)
    return { unchecked: "block-unavailable" };
  for (let i = 0; i < slots.length; i++) {
    const block = await rpc.block(slots[i]);
    if (!block) return { unchecked: "block-unavailable" };
    if (i === 0) startTime = block.blockTime;
    leaders.set(slots[i], block.leader);
    const found = blockLinks(block.transactions, pull.solVault, {
      slot: slots[i],
      blockTime: block.blockTime,
    });
    if (found === "balance-missing") return { unchecked: "balance-missing" };
    links.push(...found);
  }
  return { links, leaders, startTime };
}

/** The links slot by slot, the newest slot first. */
function bySlotNewestFirst(links: readonly Link[]): Link[][] {
  const slots = new Map<bigint, Link[]>();
  for (const link of links) {
    const slot = slots.get(link.slot);
    if (slot) slot.push(link);
    else slots.set(link.slot, [link]);
  }
  return [...slots.entries()]
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .map(([, slot]) => slot);
}

/**
 * One slot's links in the order they ran, worked out from their amounts: each
 * starts where the one before it ended, and the last one ends at `end`. A
 * transaction list's order inside a slot isn't the ledger's. null if no
 * order uses every link: one is missing.
 *
 * Amounts can repeat inside a slot (a sell, then a buy of the same size), so
 * picking any link that fits can run into a dead end. This is Hierholzer's
 * algorithm, walking back from `end`: a walk that gets stuck is finished
 * first, and the links left over are fitted in on the way out.
 */
function orderByChain(links: readonly Link[], end: bigint): Link[] | null {
  const endingAt = new Map<bigint, Link[]>();
  for (const link of links) {
    const same = endingAt.get(link.post);
    if (same) same.push(link);
    else endingAt.set(link.post, [link]);
  }
  const ordered: Link[] = [];
  const walk: { amount: bigint | null; link: Link | null }[] = [
    { amount: end, link: null },
  ];
  while (walk.length > 0) {
    const here = walk[walk.length - 1];
    const previous =
      here.amount === null ? undefined : endingAt.get(here.amount)?.pop();
    if (previous) {
      walk.push({ amount: previous.pre, link: previous });
    } else {
      walk.pop();
      if (here.link) ordered.push(here.link);
    }
  }
  if (ordered.length !== links.length) return null;
  for (let i = 0; i < ordered.length; i++) {
    const next = i + 1 < ordered.length ? ordered[i + 1].pre : end;
    if (ordered[i].post !== next) return null;
  }
  return ordered;
}

/**
 * What Bench's own instructions took out of the pool's SOL vault in a
 * transaction, by its events for this token: a fee claim or a collection
 * takes exactly its `feesClaimed`, a restart exactly its `lamports`. "pull"
 * if the transaction is the owner's own pull, which takes everything.
 *
 * `claim_fees`, `collect_fees` and `reseed` can be sent by anyone and called
 * by another program, so one of them in a transaction excuses only its own
 * lamports, not a sell next to it. A transaction that wasn't fetched and one
 * whose events can't be read excuse nothing. One the node gave without logs
 * is read all the same: a DLMM Pro instruction's event is the program's
 * call to itself among the instructions, which the logs don't hold, while
 * a DAMM v2 instruction's is in the logs, so there it can't be read
 * (`deps.benchEvents`).
 */
async function takenByBench(
  deps: PullWatchDependencies,
  transaction: WatchTransaction | null,
  mint: Address
): Promise<bigint | "pull"> {
  if (!transaction) return 0n;
  const { events, readable } = await deps.benchEvents(transaction, mint);
  if (!readable) return 0n;
  let lamports = 0n;
  for (const event of events) {
    if (event.mint !== mint) continue;
    switch (event.kind) {
      case "pulled":
        return "pull";
      case "reseeded":
        lamports += event.lamports;
        break;
      case "fees_claimed":
      case "fees_collected":
        lamports += event.feesClaimed;
        break;
    }
  }
  return lamports;
}

/**
 * Reads what left the pool's SOL vault before `pull`: in its own slot, in
 * the window before it and in the context before that.
 *
 * - **The pull's own slot** is read as a block. The pull is found by its
 *   signature; every transaction before it that names the SOL vault and
 *   didn't fail is looked at, with its amounts from the block. Those after
 *   the pull don't matter.
 * - **The window** starts at the 151st block before the pull's, if Bench's
 *   payer paid for the pull. Otherwise the pull didn't come through Bench and
 *   nothing is known of how long it existed: the window is null.
 * - **Earlier transactions** come from the SOL vault's transaction list,
 *   paged back from the pull through the window and the context, and one
 *   slot further: that slot's transactions aren't judged, the chain of
 *   amounts starts from them (`readEarlier`).
 * - **A transaction that names the SOL vault and shows no amount of it,**
 *   neither before nor after, can't have moved it and is passed over,
 *   wherever it is (`linkOf`). The pull itself must show the amount it
 *   found.
 * - **The chain:** in the ledger's order, each transaction must find the SOL
 *   vault as the one before left it, and so must the pull. A list's order
 *   inside a slot isn't trusted: there the amounts give the order. A list
 *   that ends before anything older than the context must end at the vault's
 *   creation.
 * - **The list's limits:** `options.maxTransactions` transactions fetched
 *   (default: MAX_TRANSACTIONS_READ), and
 *   SIGNATURES_LISTED_PER_TRANSACTION_READ times as many entries looked at,
 *   never fewer than MAX_SIGNATURES_LISTED. Reached before the window with
 *   something read there to start the chain from, they cut the context
 *   short: `contextStartTime` then says from when on everything was read
 *   (`readEarlier`).
 * - **The window, block by block:** where a limit keeps the list from being
 *   read through the window, the window's blocks are read whole instead,
 *   like the pull's own (`readWindow`). The chain then runs through them in
 *   the blocks' own order and ends at the window's oldest transaction:
 *   blocks that were read whole need nothing older to vouch for them.
 *   Nothing before the window is read then, and the block before the
 *   window's first one usually shares that block's second: blocks are about
 *   400 ms apart. So `contextStartTime` is one second after the time of the
 *   window's first block: from then on everything was read. It is never
 *   earlier than the context reaches and never later than the pull's own
 *   time, and it is the pull's own time if that block's isn't known: no
 *   context at all.
 *   A pull without a window has no blocks to fall back on, its context
 *   being 10 minutes of them: it stays unchecked until the caller raises
 *   the limits far enough for the list to be read.
 * - **An outflow** is a transaction after which the SOL vault held less,
 *   beyond what Bench's own events in it account for (`takenByBench`). The
 *   owner's own earlier pull is none. Each carries the validator that led
 *   its slot: its block's, where it came out of a block, and otherwise
 *   asked for once per slot.
 * - **Logs:** a block gives none, so a transaction that came out of one and
 *   took SOL out is fetched for them. These fetches have an allowance of
 *   their own, as large as the list's and whatever the list used of its
 *   own. It goes to the ones closest to the pull first, so the pull's own
 *   slot is served before the window. A transaction it doesn't reach is
 *   excused nothing: it counts in full.
 *
 * Never throws for something the chain or the node is missing: that is
 * `unchecked`. An RPC error is passed on as it is.
 */
export async function checkPull(
  deps: PullWatchDependencies,
  pull: PullToCheck,
  options: PullWatchOptions = {}
): Promise<PullCheckResult> {
  const { rpc } = deps;
  const budget = options.maxTransactions ?? MAX_TRANSACTIONS_READ;

  // The pull's own slot.
  const block = await rpc.block(pull.slot);
  if (!block) return { unchecked: "block-unavailable" };
  const txIndex = block.transactions.findIndex(
    (transaction) => transaction.signature === pull.signature
  );
  if (txIndex < 0) return { unchecked: "pull-not-in-block" };
  const pullTransaction = block.transactions[txIndex];
  if (pullTransaction.failed) return { unchecked: "pull-failed" };
  const found = amountsOf(pullTransaction, pull.solVault);
  if (typeof found === "string" || found.pre === undefined)
    return { unchecked: "balance-missing" };
  const held = found.pre;
  const sameSlot = blockLinks(
    block.transactions.slice(0, txIndex),
    pull.solVault,
    { slot: pull.slot, blockTime: pull.blockTime }
  );
  if (sameSlot === "balance-missing") return { unchecked: "balance-missing" };

  // The window and the context. A pull came through Bench if Bench's payer
  // signed it: since step 10 the owner pays the pull's fee, and Bench's payer
  // signs only to lend the rent of its wrapped-SOL account. (Before, it was
  // the fee payer, the first signer, as on devnet's earlier pulls.)
  const signers = pullTransaction.accountKeys.slice(
    0,
    pullTransaction.signerCount ?? 1
  );
  const window = signers.includes(deps.benchPayer)
    ? await findWindow(rpc, pull.slot)
    : null;
  const windowStartSlot = window ? window.startSlot : null;
  const contextReach = pull.blockTime - PULL_CONTEXT_SECONDS;

  // The earlier transactions, from the SOL vault's transaction list.
  const listed = await readEarlier(
    rpc,
    pull,
    { windowStartSlot, contextStartTime: contextReach },
    budget
  );

  /** The earlier links in the ledger's order, once they chain up to the pull. */
  let earlier: Link[];
  let contextStartTime: bigint;
  const leaders = new Map<bigint, Address | null>([[pull.slot, block.leader]]);
  if ("unchecked" in listed) {
    // Only a limit is answered by reading blocks, and only a window is few
    // enough of them.
    if (listed.unchecked !== "too-many-transactions" || !window) return listed;
    const read = await readWindow(rpc, pull, window);
    if ("unchecked" in read) return read;
    // The chain, walked back from the pull through its own slot and the
    // window, in the blocks' own order. It ends at the window's oldest
    // link: blocks read whole need nothing older to vouch for them.
    const chained = chainBack([...read.links, ...sameSlot], held);
    if ("unchecked" in chained) return chained;
    earlier = read.links;
    for (const [slot, leader] of read.leaders) leaders.set(slot, leader);
    // Nothing before the window was read, and the block before the window's
    // first usually shares that block's second: blocks are about 400 ms
    // apart. Every later block is of a later slot, so everything from the
    // next second on was read, and the context starts there. Never earlier
    // than the context reaches, and never later than the pull's own time:
    // that is no context at all, as where that block's time isn't known.
    const afterFirstBlock =
      read.startTime === null ? pull.blockTime : read.startTime + 1n;
    contextStartTime =
      afterFirstBlock > pull.blockTime
        ? pull.blockTime
        : afterFirstBlock > contextReach
          ? afterFirstBlock
          : contextReach;
  } else {
    // The chain, walked back from the pull: through its own slot in the
    // block's order, then slot by slot through the list's.
    const own = chainBack(sameSlot, held);
    if ("unchecked" in own) return own;
    let expected = own.expected;
    const slots: Link[][] = [];
    for (const slot of bySlotNewestFirst(listed.links)) {
      if (expected === null) return { unchecked: "balance-missing" };
      const ordered = orderByChain(slot, expected);
      if (!ordered) return { unchecked: "vault-chain-broken" };
      expected = ordered[0].pre;
      slots.push(ordered);
    }
    // Nothing older to start from: then the oldest one read must have created the vault.
    if (!listed.anchored && expected !== null)
      return { unchecked: "history-incomplete" };
    earlier = slots.reverse().flat();
    contextStartTime = listed.contextStartTime;
  }

  // The outflows, oldest first.
  const links = [...earlier, ...sameSlot];
  const outflows: PullOutflow[] = [];
  // A block gives no logs: a transaction that came out of one and took SOL
  // out is fetched for them. That has an allowance of its own, whatever
  // the list used of its own, and it goes to the ones closest to the pull
  // first: the pull's own slot is served before the window.
  const fromBlocks = links.filter(
    (link) => link.txIndex !== null && link.judged && tookSol(link)
  );
  const fetchedForLogs = new Set(
    fromBlocks.slice(Math.max(0, fromBlocks.length - budget))
  );
  for (const link of links) {
    if (!link.judged || !tookSol(link)) continue;
    // A transaction of the list was fetched with its logs. One out of a
    // block is fetched for them if the allowance reaches it. If not,
    // nothing of it is excused: the careful side.
    let withLogs: WatchTransaction | null = link.transaction;
    if (link.txIndex !== null) {
      withLogs = null;
      if (fetchedForLogs.has(link)) {
        withLogs = await rpc.transaction(link.signature);
        if (!withLogs) return { unchecked: "transaction-unavailable" };
      }
    }
    const bench = await takenByBench(deps, withLogs, pull.mint);
    if (bench === "pull") continue;
    const solOutLamports = link.pre - link.post - bench;
    if (solOutLamports <= 0n) continue;
    // 0 where the token vault isn't among the accounts: nothing moved it.
    let tokenDelta = 0n;
    const tokens = amountsOf(link.transaction, pull.tokenVault);
    if (tokens !== "not named") {
      if (
        tokens === "not given" ||
        tokens.pre === undefined ||
        tokens.post === undefined
      )
        return { unchecked: "balance-missing" };
      tokenDelta = tokens.post - tokens.pre;
    }
    if (!leaders.has(link.slot))
      leaders.set(link.slot, await rpc.leader(link.slot));
    outflows.push({
      signature: link.signature,
      slot: link.slot,
      blockTime: link.blockTime,
      txIndex: link.txIndex,
      leader: leaders.get(link.slot) ?? null,
      solOutLamports,
      tokenDelta,
    });
  }

  return {
    checked: {
      pullSignature: pull.signature,
      mint: pull.mint,
      slot: pull.slot,
      txIndex,
      leader: block.leader,
      windowStartSlot,
      contextStartTime,
      outflows,
    },
  };
}

/** What a check comes to, and the outflows behind it, oldest first. */
export type PullVerdict = {
  /**
   * - "front-run": SOL left the pool in the pull's own slot before it, or in
   *   an earlier slot inside the window that the pull's own validator led,
   *   or may have led: a slot whose validator can't be told counts as its
   *   own. That validator goes on Bench's list (validator-blocklist.ts).
   * - "leak suspected": SOL left the pool inside the window, in other
   *   validators' slots: the pull was known somewhere else, which must be
   *   investigated.
   * - "noted": SOL left the pool before the pull, and nothing of it crosses
   *   a line. Whatever left it in the context before the window is never
   *   more than this.
   * - "clean": no SOL left the pool in the time looked at.
   */
  verdict: "front-run" | "leak suspected" | "noted" | "clean";
  /** The outflows the verdict rests on. */
  outflows: PullOutflow[];
  /**
   * Beside a front-run: the window's outflows that aren't known to be the
   * pull's own validator's, if by themselves they are a suspected leak. A
   * front-run and a leak are two findings, and the first must not hide the
   * second: listing the validator settles the one and not the other.
   *
   * An outflow that counts towards the front-run only because a validator
   * can't be told is judged here as well, so it can be in `outflows` and in
   * `leak`. That is meant: it may have been the pull's validator's or
   * another's, and not knowing is the careful side both ways.
   *
   * Empty for every other verdict.
   */
  leak: PullOutflow[];
};

/**
 * Judges a check: pure, from the stored facts alone.
 *
 * `pull` is the `PullToCheck` or the stored `pulled` event: what the pull
 * paid the owner and what it left for them is what there was to take once
 * the outflows had happened. An amount that isn't there counts as 0, which
 * makes every share larger.
 *
 * - **"front-run"** if the outflows of the pull's own validator inside the
 *   window come together to at least `frontRunLamports` or at least
 *   `frontRunShareBps`. Behind it: those outflows.
 *   - An outflow is known to be that validator's if it is in the pull's own
 *     slot, or in an earlier slot that the validator of the pull's block
 *     led, both of them known.
 *   - A validator that can't be told is judged on the careful side, as if
 *     it had been the pull's own. An outflow whose slot's validator is
 *     unknown counts with that validator's. If the validator of the pull's
 *     block is unknown, every outflow inside the window does.
 *   - `leak` then holds the window's outflows that aren't known to be that
 *     validator's, if by themselves they are a suspected leak, judged by
 *     the next point's two lines: those of other validators' slots, and
 *     those that only count towards the front-run because a validator
 *     can't be told. Such an outflow can be in `outflows` and in `leak`:
 *     not knowing is the careful side both ways. `leak` is empty if they
 *     are no leak, and for every other verdict.
 * - Otherwise **"leak suspected"** if all the window's outflows together are
 *   at least `leakTotalShareBps` (behind it: all of them), or one of them is
 *   at least `leakShareBps` (behind it: each one that is).
 * - Otherwise **"noted"** if there is any outflow at all (behind it: all of
 *   them), and **"clean"** if there is none. What left the pool in the
 *   context before the window is never more than noted.
 *
 * A check whose window is null (the pull didn't come through Bench, so
 * nothing bounds how long it existed) has the whole context for its window.
 */
export function pullVerdict(
  check: PullCheck,
  pull: { paidLamports: bigint | null; keptLamports: bigint | null },
  thresholds: PullThresholds = PULL_THRESHOLDS
): PullVerdict {
  const received = (pull.paidLamports ?? 0n) + (pull.keptLamports ?? 0n);
  const shareAtLeast = (lamports: bigint, bps: bigint) =>
    lamports * 10_000n >= bps * (lamports + received);
  const sum = (outflows: readonly PullOutflow[]) =>
    outflows.reduce((total, outflow) => total + outflow.solOutLamports, 0n);

  /** Of `outflows`, the ones a suspected leak rests on: all of them if together they cross its line, else each that does by itself. */
  const leaking = (outflows: readonly PullOutflow[]): PullOutflow[] => {
    const together = sum(outflows);
    if (together > 0n && shareAtLeast(together, thresholds.leakTotalShareBps))
      return [...outflows];
    return outflows.filter((outflow) =>
      shareAtLeast(outflow.solOutLamports, thresholds.leakShareBps)
    );
  };

  const inWindow = check.outflows.filter(
    (outflow) =>
      check.windowStartSlot === null || outflow.slot >= check.windowStartSlot
  );

  /** In the pull's own slot, or in a slot of the same validator, both known. */
  const knownOfPullValidator = (outflow: PullOutflow) =>
    outflow.slot === check.slot ||
    (check.leader !== null && outflow.leader === check.leader);
  // What left the pool in the blocks of the pull's own validator: together,
  // so that a sell made in pieces counts as one. A validator that can't be
  // told may have been that one.
  const byValidator = inWindow.filter(
    (outflow) =>
      knownOfPullValidator(outflow) ||
      check.leader === null ||
      outflow.leader === null
  );
  const taken = sum(byValidator);
  if (
    taken > 0n &&
    (taken >= thresholds.frontRunLamports ||
      shareAtLeast(taken, thresholds.frontRunShareBps))
  )
    return {
      verdict: "front-run",
      outflows: byValidator,
      // It may as well have been another validator's: whatever isn't known
      // to be the pull's own is judged for a leak too.
      leak: leaking(
        inWindow.filter((outflow) => !knownOfPullValidator(outflow))
      ),
    };

  const leak = leaking(inWindow);
  if (leak.length > 0)
    return { verdict: "leak suspected", outflows: leak, leak: [] };

  return check.outflows.length > 0
    ? { verdict: "noted", outflows: [...check.outflows], leak: [] }
    : { verdict: "clean", outflows: [], leak: [] };
}
