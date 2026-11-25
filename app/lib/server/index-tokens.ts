import "server-only";
import type { Address, Signature } from "@solana/kit";
import { formatSol } from "./launcher";
import {
  countUnreadTransactions,
  syncTokenEvents,
  type TokenEventsRpc,
} from "./token-events";
import type {
  PullCheck,
  PullOutflow,
  PullToCheck,
  StoredTokenEvent,
  TokenEventStore,
} from "./token-events-types";
import type {
  BlockedValidator,
  ReviewedTransaction,
  Settled,
} from "./validator-blocklist";

/**
 * The job that reads what Bench's own program did on live tokens and checks
 * every pull for front-running (scripts/index-tokens.ts; docs/docs-index.md,
 * step 8; docs/creator-withdrawal-model.md, Pull without warning 7).
 *
 * - **A run** reads every live token's new transactions into the database
 *   (token-events.ts), then checks every stored pull that has no check yet
 *   (pull-watch.ts) and stores the facts it found. A token that can't be
 *   read is counted, named by its mint and passed over; after three in a
 *   row the job takes it for the cluster's problem and reads no more tokens
 *   in that run.
 * - **A dry run** says what a run would read and check, and stores nothing.
 *   It names a token that can't be read the same way.
 * - **A report** prints what waits for a decision, with its evidence. Of
 *   the chain it reads only which tokens are retired (below), so it works
 *   while the RPC is down: it then says so, and leaves none of the rows out.
 *
 * A retired token (app/lib/amm/venue.ts) isn't among the live tokens, and
 * what the database holds of it waits for nothing: its stored pulls aren't
 * checked, and its findings, its unchecked pulls and its transactions that
 * weren't read whole are left out of every mode (`retiredMints`).
 *
 * What waits for a decision, each until a person has settled it in
 * validator-blocklist.ts. Nothing here edits those lists.
 * - **A finding:** a checked pull whose verdict is `front-run` or `leak
 *   suspected`. A front-run is settled by listing the validator, either
 *   kind by listing the pull as reviewed for that kind. A front-run that
 *   comes with enough for a leak in slots that aren't known to be that
 *   validator's stays, as `leak suspected`, once the front-run is settled.
 *   Listing a validator settles the front-runs up to the day it was
 *   listed: a pull front-run by it after that day reached a validator
 *   Bench sends no pull to, and is a finding of its own. An entry whose
 *   `since` names no day of the calendar, or a day that hasn't begun by
 *   UTC, settles nothing.
 * - **A pull that still can't be checked** an hour after it landed.
 * - **A transaction that wasn't read whole:** an instruction stored without
 *   its amounts, or a transaction of which it can't be told what Bench's
 *   program did in it (program-actions.ts). These come from the database,
 *   so whichever reader stored them, a run and the report show them.
 * A reviewed entry settles the kinds it names and no other: a pull listed
 * because its amounts weren't read still shows a front-run found later.
 *
 * What a run alone can see, and says with the token's mint:
 * - a pull the launch record counts that isn't stored an hour after it
 *   landed, whether or not the token was read to its end;
 * - a transaction the node has listed for more than an hour and doesn't
 *   serve, which keeps everything after it unread;
 * - transactions that have waited for more than an hour because a run
 *   reads only so many (`--read-limit` raises that);
 * - a list of transactions that wasn't whole, from which nothing is read.
 * Each makes the run not ok. Inside the hour the first three are a node
 * that lags or a token that is being caught up, and only counted.
 *
 * Not a finding, and counted all the same: a pull before which SOL left
 * its pool without it amounting to one (`noted`). `--report --noted` lists
 * those with what left.
 *
 * Otherwise a run and a dry run print counts: no signature, validator or
 * wallet. The report prints signatures and validators' identities: all of it
 * public on the chain, and what the person deciding needs. An RPC error's
 * text never reaches the output (the server's RPC URL may carry an API key).
 *
 * It needs the server's RPC and the database, and no key: it sends nothing.
 */

export type IndexOptions = {
  mode: "dry-run" | "run" | "report";
  /** With "report": also list the pulls whose verdict is `noted`. */
  noted?: boolean;
};

/** A pull's verdict, worked out from its stored check (pull-watch.ts). */
export type PullVerdictName =
  "front-run" | "leak suspected" | "noted" | "clean";

/** A live token's launch record, finalized, as far as the job reads it. */
export type LiveLaunch = {
  /** The launch record's own address: every instruction of Bench's on the token names it. */
  address: Address;
  pool: Address;
  pulls: number;
  /** Unix seconds of the last pull, by the program's clock; null before the first. */
  lastPullAt: bigint | null;
  /** Unix seconds of the launch, by the program's clock. */
  launchedAt: bigint;
};

export type IndexDependencies = {
  /** Every live token, from the chain: the retired ones aren't among them. */
  listLiveTokens(): Promise<readonly { mint: Address }[]>;
  /** The retired tokens' mints, from the chain (launch-chain.ts: listRetiredMints). */
  retiredMints(): Promise<ReadonlySet<Address>>;
  /**
   * A live token's launch record, finalized. "not-final" if the token is
   * live and its launch isn't final yet, seconds after it: the next run
   * reads it. null if it can't be read.
   */
  launchRecord(mint: Address): Promise<LiveLaunch | "not-final" | null>;
  /** A pool's token vault and wrapped-SOL vault; null if the pool can't be read. */
  poolVaults(
    pool: Address
  ): Promise<{ tokenVault: Address; solVault: Address } | null>;
  rpc: TokenEventsRpc;
  store: TokenEventStore;
  /** Checks one pull (pull-watch.ts): the facts, or why it couldn't be checked yet. */
  checkPull(
    pull: PullToCheck
  ): Promise<{ checked: PullCheck } | { unchecked: string }>;
  /**
   * The verdict of a stored check, the outflows behind it, and for a
   * front-run the window's outflows that aren't known to be the pull's own
   * validator's, where they are enough for a leak by themselves.
   */
  verdictOf(
    check: PullCheck,
    pull: { paidLamports: bigint; keptLamports: bigint }
  ): {
    verdict: PullVerdictName;
    outflows: readonly PullOutflow[];
    leak: readonly PullOutflow[];
  };
  /** The validators Bench sends no pull to, and the transactions someone has settled. */
  blocklist: readonly BlockedValidator[];
  reviewed: readonly ReviewedTransaction[];
  /** Unix seconds. */
  now(): bigint;
  print(line: string): void;
  programAddress?: Address;
  /** The most requests for transactions and blocks a run makes for one token (token-events.ts). */
  maxTransactions?: number;
};

/** After this many tokens in a row that can't be read, a run reads no more. */
export const MAX_FAILURES_IN_A_ROW = 3;
/**
 * How long something may wait before it waits for a decision: a pull
 * without a check, a pull the launch record counts that isn't stored, a
 * transaction the node lists and doesn't serve, transactions a run left
 * for the next. The node may lag and a token may be behind, not for an hour.
 */
export const UNCHECKED_GRACE_SECONDS = 3_600n;

const count = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Whether the validator of the pull's block, or of a slot with an outflow inside its window, couldn't be told. */
function validatorUnknown(check: PullCheck): boolean {
  return (
    check.leader === null ||
    check.outflows.some(
      (outflow) =>
        outflow.leader === null &&
        (check.windowStartSlot === null ||
          outflow.slot >= check.windowStartSlot)
    )
  );
}

/** A checked pull that waits for a decision. */
type Finding = {
  pull: StoredTokenEvent;
  check: PullCheck;
  verdict: Exclude<PullVerdictName, "noted" | "clean">;
  outflows: readonly PullOutflow[];
  /** With a front-run: the window's outflows that aren't known to be the pull's own validator's, enough for a leak by themselves. */
  leak: readonly PullOutflow[];
  /**
   * With a front-run whose validator is on the list all the same: the
   * entry's `since`, and whether it names a day (`endOfDay`). If it does,
   * the pull landed after that day; if not, the entry settles nothing.
   */
  listed: { since: string; namesADay: boolean } | null;
};

/** A checked pull before which SOL left its pool without it amounting to a finding. */
type Noted = {
  pull: StoredTokenEvent;
  check: PullCheck;
  outflows: readonly PullOutflow[];
};

/** The transactions someone has settled a thing of the kind `what` for. */
const settledFor = (deps: IndexDependencies, what: Settled) =>
  new Set(
    deps.reviewed
      .filter(({ settles }) => settles.includes(what))
      .map(({ signature }) => signature)
  );

/**
 * Unix seconds of the end of the day a list entry names (UTC); null if it
 * names none, which settles nothing. `now` is unix seconds.
 *
 * An entry says the day its validator was listed, so a day that hasn't
 * begun by UTC names none either: it would settle whatever that validator
 * front-runs until that day is over.
 */
function endOfDay(day: string, now: bigint): bigint | null {
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(day)) return null;
  const start = Date.parse(`${day}T00:00:00Z`);
  // A day the calendar doesn't have is read as a later one that it has
  // ("2027-02-30" as March 2): only a day that reads back as itself is one.
  if (Number.isNaN(start) || new Date(start).toISOString().slice(0, 10) !== day)
    return null;
  const begins = BigInt(start / 1000);
  return begins > now ? null : begins + 86_400n;
}

/** The findings nobody has settled yet and the pulls that are `noted`, each oldest first. */
async function readChecks(
  deps: IndexDependencies
): Promise<{ findings: Finding[]; noted: Noted[] }> {
  const frontRunReviewed = settledFor(deps, "front-run");
  const leakReviewed = settledFor(deps, "leak suspected");
  const listed = new Map(
    deps.blocklist.map(({ identity, since }) => [identity, since])
  );
  const now = deps.now();
  const findings: Finding[] = [];
  const noted: Noted[] = [];
  for (const { pull, check } of await deps.store.checks()) {
    const { verdict, outflows, leak } = deps.verdictOf(check, {
      paidLamports: pull.paidLamports ?? 0n,
      keptLamports: pull.keptLamports ?? 0n,
    });
    if (verdict === "clean") continue;
    if (verdict === "noted") {
      noted.push({ pull, check, outflows });
      continue;
    }
    if (verdict === "leak suspected") {
      if (!leakReviewed.has(pull.signature))
        findings.push({ pull, check, verdict, outflows, leak, listed: null });
      continue;
    }
    // A front-run is the pull's own block's validator. Listing it is the
    // front-run's consequence, for the pulls up to that day: a pull it
    // front-ran afterwards reached a validator Bench sends no pull to, and
    // somebody has to learn of that.
    const since = check.leader ? (listed.get(check.leader) ?? null) : null;
    const listedUntil = since === null ? null : endOfDay(since, now);
    const settled =
      frontRunReviewed.has(pull.signature) ||
      (listedUntil !== null && pull.blockTime < listedUntil);
    if (!settled) {
      findings.push({
        pull,
        check,
        verdict,
        outflows,
        leak,
        listed:
          since === null ? null : { since, namesADay: listedUntil !== null },
      });
      continue;
    }
    // What left the pool in slots that aren't known to be that validator's
    // isn't settled with the front-run: another validator's, or one that
    // can't be named. That still has to be looked into.
    if (leak.length > 0 && !leakReviewed.has(pull.signature))
      findings.push({
        pull,
        check,
        verdict: "leak suspected",
        outflows: leak,
        leak: [],
        listed: null,
      });
  }
  return { findings, noted };
}

/** The stored pulls without a check that landed more than an hour ago and that nobody has settled. */
async function overduePulls(
  deps: IndexDependencies
): Promise<StoredTokenEvent[]> {
  const reviewed = settledFor(deps, "unchecked");
  const before = deps.now() - UNCHECKED_GRACE_SECONDS;
  return (await deps.store.uncheckedPulls()).filter(
    (pull) => pull.blockTime < before && !reviewed.has(pull.signature)
  );
}

/** A transaction that wasn't read whole, with its rows that say so. */
type Unread = { signature: Signature; rows: StoredTokenEvent[] };

/** The transactions that weren't read whole and that nobody has settled, oldest first. */
async function unreadTransactions(deps: IndexDependencies): Promise<Unread[]> {
  const reviewed = settledFor(deps, "not read whole");
  const bySignature = new Map<Signature, Unread>();
  for (const row of await deps.store.flagged()) {
    if (reviewed.has(row.signature)) continue;
    const known = bySignature.get(row.signature);
    if (known) known.rows.push(row);
    else
      bySignature.set(row.signature, { signature: row.signature, rows: [row] });
  }
  return [...bySignature.values()];
}

/** What waits for a decision, and what is only noted, from the database alone. */
type Waiting = {
  findings: Finding[];
  overdue: StoredTokenEvent[];
  unread: Unread[];
  /** Waits for nothing: counted, and listed on request. */
  noted: Noted[];
};

async function waiting(deps: IndexDependencies): Promise<Waiting> {
  return {
    ...(await readChecks(deps)),
    overdue: await overduePulls(deps),
    unread: await unreadTransactions(deps),
  };
}

const nothingWaits = ({ findings, overdue, unread }: Waiting) =>
  findings.length + overdue.length + unread.length === 0;

function printWaiting(deps: IndexDependencies, waits: Waiting) {
  const { findings, overdue, unread } = waits;
  const frontRuns = findings.filter(
    ({ verdict }) => verdict === "front-run"
  ).length;
  deps.print(
    `findings waiting for a decision: ${findings.length} (front-run ${frontRuns}, leak suspected ${findings.length - frontRuns})`
  );
  deps.print(
    `pulls that couldn't be checked for more than an hour: ${overdue.length}`
  );
  deps.print(`transactions that weren't read whole: ${unread.length}`);
  if (!nothingWaits(waits))
    deps.print("  npm run index-tokens -- --report shows them");
  printNoted(deps, waits);
}

/** The count of what is only noted: it waits for nothing. */
function printNoted(deps: IndexDependencies, { noted }: Waiting) {
  if (noted.length > 0)
    deps.print(
      `pulls before which SOL left their pool without it amounting to a finding: ${noted.length} (--report --noted lists them)`
    );
}

/** A line with a count, and under it the mint of each token it counts. */
function printTokens(
  deps: IndexDependencies,
  line: string,
  mints: readonly Address[],
  /** What the line says after its count. */
  note = ""
) {
  if (mints.length === 0) return;
  deps.print(`${line}: ${mints.length}${note}`);
  for (const mint of mints) deps.print(`  ${mint}`);
}

/**
 * The tokens that couldn't be read, each by its mint: which token it is
 * says where to look. Why it couldn't be read stays out: an RPC error's
 * text may hold the server's RPC URL.
 */
function printUnreadable(
  deps: IndexDependencies,
  mints: readonly Address[],
  failuresInARow: number
) {
  printTokens(
    deps,
    "tokens that couldn't be read",
    mints,
    failuresInARow >= MAX_FAILURES_IN_A_ROW
      ? " (stopped after three in a row)"
      : ""
  );
}

// ---------------------------------------------------------------- the three modes

async function dryRun(deps: IndexDependencies): Promise<{ ok: boolean }> {
  deps.print("[index-tokens] dry run: nothing is stored");
  const tokens = await deps.listLiveTokens();
  let unread = 0;
  let withUnread = 0;
  let notFinal = 0;
  let failuresInARow = 0;
  const unreadable: Address[] = [];
  for (const token of tokens) {
    if (failuresInARow >= MAX_FAILURES_IN_A_ROW) break;
    try {
      const launch = await deps.launchRecord(token.mint);
      if (!launch) throw new Error("no launch record");
      failuresInARow = 0;
      if (launch === "not-final") {
        notFinal += 1;
        continue;
      }
      const found = await countUnreadTransactions(deps, {
        mint: token.mint,
        launchRecord: launch.address,
      });
      unread += found;
      if (found > 0) withUnread += 1;
    } catch {
      unreadable.push(token.mint);
      failuresInARow += 1;
    }
  }
  deps.print(`live tokens: ${tokens.length}`);
  deps.print(
    `transactions a run would read: ${unread} (in ${count(withUnread, "token")})`
  );
  if (notFinal > 0)
    deps.print(`tokens whose launch isn't final yet: ${notFinal}`);
  printUnreadable(deps, unreadable, failuresInARow);
  deps.print(
    `stored pulls a run would check: ${(await deps.store.uncheckedPulls()).length} (and every pull it stores)`
  );
  const waits = await waiting(deps);
  printWaiting(deps, waits);
  return { ok: unreadable.length === 0 && nothingWaits(waits) };
}

async function run(deps: IndexDependencies): Promise<{ ok: boolean }> {
  deps.print("[index-tokens] run");
  const tokens = await deps.listLiveTokens();
  const launches = new Map<Address, LiveLaunch | "not-final" | null>();
  const launchOf = async (mint: Address) => {
    if (!launches.has(mint)) launches.set(mint, await deps.launchRecord(mint));
    return launches.get(mint) ?? null;
  };
  const overdue = (since: bigint | null) =>
    since === null || since < deps.now() - UNCHECKED_GRACE_SECONDS;

  // ---- the events
  const totals = { read: 0, stored: 0 };
  let tokensRead = 0;
  let notFinal = 0;
  let catchingUp = 0;
  let nodeBehind = 0;
  let pullsNotStoredYet = 0;
  let failuresInARow = 0;
  /** What makes the run not ok, by token. */
  const unreadable: Address[] = [];
  const pullsMissing: Address[] = [];
  const stalled: Address[] = [];
  const behind: Address[] = [];
  const listsNotWhole: Address[] = [];
  for (const token of tokens) {
    if (failuresInARow >= MAX_FAILURES_IN_A_ROW) break;
    try {
      const launch = await launchOf(token.mint);
      if (!launch) throw new Error("no launch record");
      failuresInARow = 0;
      if (launch === "not-final") {
        notFinal += 1;
        continue;
      }
      // The record read above, before the token's transactions are listed;
      // if a check fails, as it is by then.
      let asked = false;
      const report = await syncTokenEvents(
        {
          rpc: deps.rpc,
          store: deps.store,
          launchCounts: async () => {
            if (!asked) {
              asked = true;
              return launch;
            }
            const again = await deps.launchRecord(token.mint);
            return again && again !== "not-final" ? again : null;
          },
          programAddress: deps.programAddress,
          maxTransactions: deps.maxTransactions,
        },
        { mint: token.mint, launchRecord: launch.address }
      );
      tokensRead += 1;
      totals.read += report.read;
      totals.stored += report.stored;
      // A run always gets through at least one more slot, so a token with
      // more than one run reads is behind, not stuck: for an hour that is
      // catching up, after it somebody has to know.
      if (report.more) {
        if (overdue(report.behindSince)) behind.push(token.mint);
        else catchingUp += 1;
      }
      if (report.incomplete) listsNotWhole.push(token.mint);
      if (report.waiting) {
        if (overdue(report.waitingSince)) stalled.push(token.mint);
        else nodeBehind += 1;
      }
      if (report.pullsUnstored > 0) {
        if (overdue(report.pullsUnstoredSince)) pullsMissing.push(token.mint);
        else pullsNotStoredYet += 1;
      }
    } catch {
      unreadable.push(token.mint);
      failuresInARow += 1;
    }
  }
  deps.print(`live tokens: ${tokens.length}, read: ${tokensRead}`);
  deps.print(
    `transactions read: ${totals.read}, events stored: ${totals.stored}`
  );
  if (notFinal > 0)
    deps.print(
      `tokens whose launch isn't final yet: ${notFinal} (the next run reads them)`
    );
  if (catchingUp > 0)
    deps.print(
      `tokens with more transactions than one run reads: ${catchingUp} (run again)`
    );
  if (nodeBehind > 0)
    deps.print(
      `tokens where the node didn't serve a transaction yet: ${nodeBehind} (the next run goes on)`
    );
  if (pullsNotStoredYet > 0)
    deps.print(
      `tokens with a pull the launch record counts that isn't stored yet: ${pullsNotStoredYet} (the next run goes on)`
    );
  printUnreadable(deps, unreadable, failuresInARow);
  printTokens(
    deps,
    "tokens with a pull the launch record counts that isn't stored after an hour",
    pullsMissing
  );
  printTokens(
    deps,
    "tokens where the node hasn't served a listed transaction for an hour",
    stalled
  );
  printTokens(
    deps,
    "tokens with transactions that have waited for more than an hour to be read (run again; --read-limit raises what one run reads)",
    behind
  );
  printTokens(
    deps,
    "tokens whose list of transactions the node didn't give whole, or whose block didn't hold what the list named (reading stopped there)",
    listsNotWhole
  );

  // ---- the pulls
  let checked = 0;
  const unchecked = new Map<string, number>();
  const vaults = new Map<
    Address,
    { tokenVault: Address; solVault: Address } | null
  >();
  for (const pull of await deps.store.uncheckedPulls()) {
    let reason: string;
    try {
      const found = await launchOf(pull.mint);
      const launch = found === "not-final" ? null : found;
      if (launch && !vaults.has(launch.pool))
        vaults.set(launch.pool, await deps.poolVaults(launch.pool));
      const pool = launch ? vaults.get(launch.pool) : null;
      if (!launch || !pool) reason = "pool-unreadable";
      else {
        const result = await deps.checkPull({
          signature: pull.signature,
          slot: pull.slot,
          blockTime: pull.blockTime,
          mint: pull.mint,
          tokenVault: pool.tokenVault,
          solVault: pool.solVault,
          // A pull stored without its amounts counts as having paid
          // nothing, which makes every share of an outflow larger.
          paidLamports: pull.paidLamports ?? 0n,
          keptLamports: pull.keptLamports ?? 0n,
        });
        if ("checked" in result) {
          // A stored check stays as it is, so a validator the node can't
          // name yet would stay unknown for good, and an unknown validator
          // is judged as if it were the pull's own. A young pull waits for
          // the node instead; an old one is stored as far as it is known.
          if (
            validatorUnknown(result.checked) &&
            pull.blockTime >= deps.now() - UNCHECKED_GRACE_SECONDS
          ) {
            reason = "validator-unknown";
          } else {
            await deps.store.recordCheck(result.checked);
            checked += 1;
            continue;
          }
        } else reason = result.unchecked;
      }
    } catch {
      reason = "failed";
    }
    unchecked.set(reason, (unchecked.get(reason) ?? 0) + 1);
  }
  const notChecked = [...unchecked.values()].reduce((sum, n) => sum + n, 0);
  deps.print(`pulls checked: ${checked}`);
  if (notChecked > 0)
    deps.print(
      `pulls that couldn't be checked yet: ${notChecked} (${[...unchecked]
        .map(([reason, n]) => `${reason} ${n}`)
        .join(", ")}); the next run tries again`
    );

  const waits = await waiting(deps);
  printWaiting(deps, waits);
  return {
    ok:
      unreadable.length === 0 &&
      pullsMissing.length === 0 &&
      stalled.length === 0 &&
      behind.length === 0 &&
      listsNotWhole.length === 0 &&
      nothingWaits(waits),
  };
}

/** Where an outflow sat against its pull. */
function placeOf(outflow: PullOutflow, check: PullCheck): string {
  if (outflow.slot === check.slot) return "the pull's own slot, before it";
  const earlier = check.slot - outflow.slot;
  const inside =
    check.windowStartSlot === null || outflow.slot >= check.windowStartSlot;
  return `${earlier} ${earlier === 1n ? "slot" : "slots"} earlier, ${
    inside ? "inside the window" : "before the window"
  }`;
}

function printOutflows(
  deps: IndexDependencies,
  outflows: readonly PullOutflow[],
  check: PullCheck
) {
  for (const outflow of outflows)
    deps.print(
      `  ${outflow.signature}: took ${formatSol(outflow.solOutLamports)} SOL, ${
        outflow.tokenDelta > 0n
          ? "a sell"
          : outflow.tokenDelta < 0n
            ? "liquidity withdrawn"
            : "no tokens moved"
      }, ${placeOf(outflow, check)}, validator ${outflow.leader ?? "unknown"}`
    );
}

const REVIEWED_FILE = "app/lib/server/validator-blocklist.ts";
const reviewedEntry = (signature: Signature, settles: readonly Settled[]) =>
  `    { signature: "${signature}", settles: [${settles
    .map((what) => `"${what}"`)
    .join(", ")}], reason: "<what was found>", since: "<today>" },`;

/** A stored row that wasn't read whole, in words. */
function unreadRow(row: StoredTokenEvent): string {
  const what = {
    pulled: "a pull",
    reseeded: "a restart",
    fees_claimed: "a fee claim",
    fees_collected: "a collection",
  } as const;
  return row.kind === "unreadable"
    ? `token ${row.mint}: what Bench's program did in it can't be told`
    : `token ${row.mint}: ${what[row.kind]} stored without its amounts`;
}

/** A checked pull's own lines: its token, its place, what it paid, its validator and its window. */
function printPull(
  deps: IndexDependencies,
  pull: StoredTokenEvent,
  check: PullCheck
) {
  deps.print(
    `  token ${pull.mint}, slot ${check.slot}, place ${check.txIndex} in its block, paid ${
      pull.paidLamports === null
        ? "an amount that wasn't read (it counts as nothing)"
        : `${formatSol(pull.paidLamports)} SOL`
    }`
  );
  deps.print(
    `  produced by validator ${check.leader ?? "unknown"}; window ${
      check.windowStartSlot === null
        ? "unknown (the pull didn't come through Bench)"
        : `from slot ${check.windowStartSlot}`
    }`
  );
}

async function report(
  deps: IndexDependencies,
  options: IndexOptions
): Promise<{ ok: boolean }> {
  const waits = await waiting(deps);
  const { findings, overdue, unread, noted } = waits;
  deps.print(
    `[index-tokens] report: ${count(findings.length, "finding")} waiting for a decision, ${count(overdue.length, "pull")} unchecked for more than an hour, ${count(unread.length, "transaction")} not read whole`
  );
  for (const { pull, check, verdict, outflows, leak, listed } of findings) {
    deps.print("");
    deps.print(`${verdict}: pull ${pull.signature}`);
    printPull(deps, pull, check);
    printOutflows(deps, outflows, check);
    if (leak.length > 0) {
      deps.print(
        "  and in slots inside the window that aren't known to be that validator's, enough to suspect a leak by itself:"
      );
      printOutflows(deps, leak, check);
    }
    if (verdict === "front-run" && listed?.namesADay) {
      // The list didn't keep this pull away from the validator: that is the
      // finding, and listing it again settles nothing.
      deps.print(
        `  that validator has been on VALIDATOR_BLOCKLIST since ${listed.since}, and this pull landed after that day: it reached a validator Bench sends no pull to`
      );
      deps.print(
        `  once looked into, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE} to settle it:`
      );
    } else if (verdict === "front-run" && listed) {
      // An entry that doesn't say since when, or says a day that is still
      // to come, settles nothing.
      deps.print(
        `  that validator is on VALIDATOR_BLOCKLIST in ${REVIEWED_FILE}, but its "since" names no day (YYYY-MM-DD, and not after today by UTC): with a day, the entry settles the pulls it front-ran up to that day`
      );
      deps.print(
        "  or, if this pull was looked into by itself, add to REVIEWED_TRANSACTIONS in the same file:"
      );
    } else if (verdict === "front-run" && check.leader) {
      deps.print(
        `  to list the validator, add to VALIDATOR_BLOCKLIST in ${REVIEWED_FILE}:`
      );
      deps.print(
        `    { identity: "${check.leader}", reason: "front-ran the pull ${pull.signature} (slot ${check.slot})", since: "<today>" },`
      );
      deps.print(
        "  or, if it was looked into and no validator is to be listed, add to REVIEWED_TRANSACTIONS in the same file:"
      );
    } else
      deps.print(
        `  once looked into, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE} to settle it:`
      );
    deps.print(reviewedEntry(pull.signature, [verdict]));
    if (verdict === "front-run" && leak.length > 0)
      deps.print(
        '  either settles the front-run only: the rest then waits as leak suspected, until an entry in REVIEWED_TRANSACTIONS for this pull names "leak suspected"'
      );
  }
  for (const pull of overdue) {
    deps.print("");
    deps.print(`unchecked: pull ${pull.signature}`);
    deps.print(
      `  token ${pull.mint}, slot ${pull.slot}: a run couldn't check it (it says why); if the node no longer serves its history, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE}:`
    );
    deps.print(reviewedEntry(pull.signature, ["unchecked"]));
  }
  for (const { signature, rows } of unread) {
    deps.print("");
    deps.print(`not read whole: transaction ${signature}`);
    deps.print(`  slot ${rows[0].slot}`);
    for (const row of rows) deps.print(`  ${unreadRow(row)}`);
    deps.print(
      `  its logs were cut off, or don't say what its instructions did; once looked at, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE}:`
    );
    deps.print(reviewedEntry(signature, ["not read whole"]));
  }
  if (options.noted) {
    // Not findings: nothing here waits for a decision or changes the exit code.
    for (const { pull, check, outflows } of noted) {
      deps.print("");
      deps.print(`noted: pull ${pull.signature}`);
      printPull(deps, pull, check);
      printOutflows(deps, outflows, check);
    }
  } else if (noted.length > 0) {
    deps.print("");
    printNoted(deps, waits);
  }
  return { ok: nothingWaits(waits) };
}

/**
 * The store as the job reads it: the rows a person may have to look at
 * (`checks`, `uncheckedPulls`, `flagged`) without those of the tokens in
 * `retired`, which wait for nothing.
 */
function withoutRetired(
  store: TokenEventStore,
  retired: ReadonlySet<Address>
): TokenEventStore {
  const current = <Row>(rows: Row[], mintOf: (row: Row) => Address) =>
    rows.filter((row) => !retired.has(mintOf(row)));
  return {
    cursor: (mint) => store.cursor(mint),
    record: (cursor, events) => store.record(cursor, events),
    events: (mint) => store.events(mint),
    pulls: (mint, limit) => store.pulls(mint, limit),
    recordCheck: (check) => store.recordCheck(check),
    flagged: async () => current(await store.flagged(), (row) => row.mint),
    uncheckedPulls: async () =>
      current(await store.uncheckedPulls(), (pull) => pull.mint),
    checks: async () => current(await store.checks(), ({ pull }) => pull.mint),
  };
}

/** Runs the job in one of its three modes. `ok` is the exit code: nothing failed and nothing waits for a decision. */
export async function indexTokens(
  deps: IndexDependencies,
  options: IndexOptions
): Promise<{ ok: boolean }> {
  // A run and a dry run read the chain anyway: there, retired tokens that
  // can't be told fail the job as the live tokens would. The report reads
  // nothing else there, and goes on with every row.
  let retired: ReadonlySet<Address>;
  if (options.mode !== "report") retired = await deps.retiredMints();
  else
    try {
      retired = await deps.retiredMints();
    } catch {
      retired = new Set();
      deps.print(
        "[index-tokens] which tokens are retired can't be read now: their rows are shown too"
      );
    }
  const job = { ...deps, store: withoutRetired(deps.store, retired) };
  switch (options.mode) {
    case "dry-run":
      return await dryRun(job);
    case "run":
      return await run(job);
    case "report":
      return await report(job, options);
  }
}

// ---------------------------------------------------------------- the command line

export const INDEX_TOKENS_USAGE = `Reads what Bench's program did on live tokens into the database (pulls, fee
claims and collections), and checks every pull for SOL taken out of its pool
just before it.

  npm run index-tokens -- --dry-run
  npm run index-tokens -- --run
  npm run index-tokens -- --report

  --dry-run  says what a run would read and check; stores nothing
  --run      reads every live token's new transactions and checks every pull
             that has no check yet
  --report   prints what waits for a decision, with its evidence; reads
             nothing on the chain but which tokens are retired

  --read-limit <n>   with --run: the most requests for transactions and
             blocks a run makes for one token (default 1000). For a token
             whose transactions have waited for more than an hour.
  --check-limit <n>  with --run: the most transactions one pull's check
             reads (default 1000). It looks at 50 entries of the pool's
             list for each, and never at fewer than 50000. For a pull that
             stays unchecked as too-many-transactions: its pool was busier
             than that.
  --noted            with --report: also lists the pulls before which SOL
             left their pool without it amounting to a finding.

A run and a dry run print counts, and the mint of a token whose reading needs
a person. The report prints signatures and validators' identities, which are
public on the chain. The exit code is 0 when nothing failed and nothing waits
for a decision, 1 otherwise, 2 for a usage error.`;

export class IndexUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IndexUsageError";
  }
}

/**
 * The command line's options; throws IndexUsageError for anything else.
 * `readLimit` is for the reader and `checkLimit` for the watch the job
 * runs on (index-tokens-runtime.ts).
 */
export function parseIndexTokensArguments(args: readonly string[]):
  | { help: true }
  | {
      help: false;
      options: IndexOptions;
      readLimit?: number;
      checkLimit?: number;
    } {
  let mode: IndexOptions["mode"] | undefined;
  let readLimit: number | undefined;
  let checkLimit: number | undefined;
  let noted = false;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    switch (arg) {
      case "--help":
      case "-h":
        return { help: true };
      case "--read-limit":
      case "--check-limit": {
        const value = args[++at] ?? "";
        if (!/^[1-9][0-9]{0,6}$/.test(value))
          throw new IndexUsageError(
            `${arg} takes a whole number from 1 to 9999999`
          );
        if (arg === "--read-limit") readLimit = Number(value);
        else checkLimit = Number(value);
        break;
      }
      case "--noted":
        noted = true;
        break;
      case "--dry-run":
      case "--run":
      case "--report": {
        const chosen = arg.slice(2) as IndexOptions["mode"];
        if (mode && mode !== chosen)
          throw new IndexUsageError(
            "Choose one of --dry-run, --run and --report"
          );
        mode = chosen;
        break;
      }
      default:
        throw new IndexUsageError(`Unknown argument: ${arg}`);
    }
  }
  if (!mode) throw new IndexUsageError("Choose --dry-run, --run or --report");
  if (readLimit !== undefined && mode !== "run")
    throw new IndexUsageError("--read-limit goes with --run");
  if (checkLimit !== undefined && mode !== "run")
    throw new IndexUsageError("--check-limit goes with --run");
  if (noted && mode !== "report")
    throw new IndexUsageError("--noted goes with --report");
  return {
    help: false,
    options: noted ? { mode, noted } : { mode },
    ...(readLimit === undefined ? {} : { readLimit }),
    ...(checkLimit === undefined ? {} : { checkLimit }),
  };
}
