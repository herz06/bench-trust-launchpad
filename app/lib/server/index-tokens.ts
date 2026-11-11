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
} from "./validator-blocklist";

/**
 * The job that reads what Bench's own program did on live tokens and checks
 * every pull for front-running (scripts/index-tokens.ts; docs/docs-index.md,
 * step 8; docs/creator-withdrawal-model.md, Pull without warning 7).
 *
 * - **A run** reads every live token's new transactions into the database
 *   (token-events.ts), then checks every stored pull that has no check yet
 *   (pull-watch.ts) and stores the facts it found. A token that can't be
 *   read is counted and passed over; after three in a row the job takes it
 *   for the cluster's problem and reads no more tokens in that run.
 * - **A dry run** says what a run would read and check, and stores nothing.
 * - **A report** prints what waits for a decision, with its evidence.
 *   Nothing on the chain is read for it.
 *
 * What waits for a decision, each until a person has settled it in
 * validator-blocklist.ts. Nothing here edits those lists.
 * - **A finding:** a checked pull whose verdict is `front-run` or `leak
 *   suspected`. A front-run is settled by listing the validator, either
 *   kind by listing the pull as reviewed. A front-run that comes with
 *   enough for a leak in slots that aren't known to be that validator's
 *   stays, as `leak suspected`, once its validator is listed.
 * - **A pull that still can't be checked** an hour after it landed.
 * - **A transaction that wasn't read whole:** an instruction stored without
 *   its amounts, or a transaction of which it can't be told what Bench's
 *   program did in it (program-actions.ts). These come from the database,
 *   so whichever reader stored them, a run and the report show them.
 *
 * What a run alone can see, and says with the token's mint:
 * - a pull the launch record counts that isn't stored an hour after it,
 *   whether or not the token was read to its end;
 * - a transaction the node has listed for more than an hour and doesn't
 *   serve, which keeps everything after it unread;
 * - a list of transactions that wasn't whole, from which nothing is read;
 * - stored restarts that don't match the launch record.
 * Each makes the run not ok. Inside the hour the first two are a node
 * that lags, and only counted.
 *
 * Otherwise a run and a dry run print counts: no signature, validator or
 * wallet. The report prints signatures and validators' identities: all of it
 * public on the chain, and what the person deciding needs. An RPC error's
 * text never reaches the output (the server's RPC URL may carry an API key).
 *
 * It needs the server's RPC and the database, and no key: it sends nothing.
 */

export type IndexOptions = { mode: "dry-run" | "run" | "report" };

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
  restartPending: boolean;
};

export type IndexDependencies = {
  /** Every live token, from the chain. */
  listLiveTokens(): Promise<readonly { mint: Address }[]>;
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
  maxTransactions?: number;
};

/** After this many tokens in a row that can't be read, a run reads no more. */
export const MAX_FAILURES_IN_A_ROW = 3;
/**
 * How long something may wait on the node before it waits for a decision:
 * a pull without a check, a pull the launch record counts that isn't
 * stored, a transaction the node lists and doesn't serve. The node may lag,
 * not for an hour.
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
};

/** The findings nobody has settled yet, oldest first. */
async function openFindings(deps: IndexDependencies): Promise<Finding[]> {
  const reviewed = new Set(deps.reviewed.map(({ signature }) => signature));
  const blocked = new Set(deps.blocklist.map(({ identity }) => identity));
  const findings: Finding[] = [];
  for (const { pull, check } of await deps.store.checks()) {
    if (reviewed.has(pull.signature)) continue;
    const { verdict, outflows, leak } = deps.verdictOf(check, {
      paidLamports: pull.paidLamports ?? 0n,
      keptLamports: pull.keptLamports ?? 0n,
    });
    if (verdict === "noted" || verdict === "clean") continue;
    // A front-run is the pull's own block's validator: once it is listed,
    // the front-run has had its consequence. What left the pool in slots
    // that aren't known to be that validator's hasn't: another validator's,
    // or one that can't be named. That still has to be looked into.
    if (verdict === "front-run" && check.leader && blocked.has(check.leader)) {
      if (leak.length > 0)
        findings.push({
          pull,
          check,
          verdict: "leak suspected",
          outflows: leak,
          leak: [],
        });
      continue;
    }
    findings.push({ pull, check, verdict, outflows, leak });
  }
  return findings;
}

/** The stored pulls without a check that landed more than an hour ago and that nobody has settled. */
async function overduePulls(
  deps: IndexDependencies
): Promise<StoredTokenEvent[]> {
  const reviewed = new Set(deps.reviewed.map(({ signature }) => signature));
  const before = deps.now() - UNCHECKED_GRACE_SECONDS;
  return (await deps.store.uncheckedPulls()).filter(
    (pull) => pull.blockTime < before && !reviewed.has(pull.signature)
  );
}

/** A transaction that wasn't read whole, with its rows that say so. */
type Unread = { signature: Signature; rows: StoredTokenEvent[] };

/** The transactions that weren't read whole and that nobody has settled, oldest first. */
async function unreadTransactions(deps: IndexDependencies): Promise<Unread[]> {
  const reviewed = new Set(deps.reviewed.map(({ signature }) => signature));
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

/** What waits for a decision, from the database alone. */
type Waiting = {
  findings: Finding[];
  overdue: StoredTokenEvent[];
  unread: Unread[];
};

async function waiting(deps: IndexDependencies): Promise<Waiting> {
  return {
    findings: await openFindings(deps),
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
}

/** A line with a count, and under it the mint of each token it counts. */
function printTokens(
  deps: IndexDependencies,
  line: string,
  mints: readonly Address[]
) {
  if (mints.length === 0) return;
  deps.print(`${line}: ${mints.length}`);
  for (const mint of mints) deps.print(`  ${mint}`);
}

// ---------------------------------------------------------------- the three modes

async function dryRun(deps: IndexDependencies): Promise<{ ok: boolean }> {
  deps.print("[index-tokens] dry run: nothing is stored");
  const tokens = await deps.listLiveTokens();
  let unread = 0;
  let withUnread = 0;
  let notFinal = 0;
  let unreadableTokens = 0;
  let failuresInARow = 0;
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
      unreadableTokens += 1;
      failuresInARow += 1;
    }
  }
  deps.print(`live tokens: ${tokens.length}`);
  deps.print(
    `transactions a run would read: ${unread} (in ${count(withUnread, "token")})`
  );
  if (notFinal > 0)
    deps.print(`tokens whose launch isn't final yet: ${notFinal}`);
  if (unreadableTokens > 0)
    deps.print(
      `tokens that couldn't be read: ${unreadableTokens}${failuresInARow >= MAX_FAILURES_IN_A_ROW ? " (stopped after three in a row)" : ""}`
    );
  deps.print(
    `stored pulls a run would check: ${(await deps.store.uncheckedPulls()).length} (and every pull it stores)`
  );
  const waits = await waiting(deps);
  printWaiting(deps, waits);
  return { ok: unreadableTokens === 0 && nothingWaits(waits) };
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
  let unreadableTokens = 0;
  let moreWaiting = 0;
  let nodeBehind = 0;
  let pullsNotStoredYet = 0;
  let failuresInARow = 0;
  /** What makes the run not ok, by token. */
  const pullsMissing: Address[] = [];
  const stalled: Address[] = [];
  const listsNotWhole: Address[] = [];
  const restartsOff: Address[] = [];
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
      if (report.more) moreWaiting += 1;
      if (report.incomplete) listsNotWhole.push(token.mint);
      if (report.waiting) {
        if (overdue(report.waitingSince)) stalled.push(token.mint);
        else nodeBehind += 1;
      }
      if (report.pullsUnstored > 0) {
        if (overdue(report.lastPullAt)) pullsMissing.push(token.mint);
        else pullsNotStoredYet += 1;
      }
      if (report.gaps.includes("restart_mismatch"))
        restartsOff.push(token.mint);
    } catch {
      unreadableTokens += 1;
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
  if (moreWaiting > 0)
    deps.print(
      `tokens with more transactions than one run reads: ${moreWaiting} (run again)`
    );
  if (nodeBehind > 0)
    deps.print(
      `tokens where the node didn't serve a transaction yet: ${nodeBehind} (the next run goes on)`
    );
  if (pullsNotStoredYet > 0)
    deps.print(
      `tokens with a pull the launch record counts that isn't stored yet: ${pullsNotStoredYet} (the next run goes on)`
    );
  if (unreadableTokens > 0)
    deps.print(
      `tokens that couldn't be read: ${unreadableTokens}${failuresInARow >= MAX_FAILURES_IN_A_ROW ? " (stopped after three in a row)" : ""}`
    );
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
    "tokens whose list of transactions the node didn't give whole (nothing was read)",
    listsNotWhole
  );
  printTokens(
    deps,
    "tokens whose stored restarts don't match the launch record",
    restartsOff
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
      unreadableTokens === 0 &&
      pullsMissing.length === 0 &&
      stalled.length === 0 &&
      listsNotWhole.length === 0 &&
      restartsOff.length === 0 &&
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
const reviewedEntry = (signature: Signature) =>
  `    { signature: "${signature}", reason: "<what was found>", since: "<today>" },`;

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

async function report(deps: IndexDependencies): Promise<{ ok: boolean }> {
  const waits = await waiting(deps);
  const { findings, overdue, unread } = waits;
  deps.print(
    `[index-tokens] report: ${count(findings.length, "finding")} waiting for a decision, ${count(overdue.length, "pull")} unchecked for more than an hour, ${count(unread.length, "transaction")} not read whole`
  );
  for (const { pull, check, verdict, outflows, leak } of findings) {
    deps.print("");
    deps.print(`${verdict}: pull ${pull.signature}`);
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
    printOutflows(deps, outflows, check);
    if (leak.length > 0) {
      deps.print(
        "  and in slots inside the window that aren't known to be that validator's, enough to suspect a leak by itself:"
      );
      printOutflows(deps, leak, check);
    }
    if (verdict === "front-run" && check.leader) {
      deps.print(
        `  to list the validator, add to VALIDATOR_BLOCKLIST in ${REVIEWED_FILE}:`
      );
      deps.print(
        `    { identity: "${check.leader}", reason: "front-ran the pull ${pull.signature} (slot ${check.slot})", since: "<today>" },`
      );
      if (leak.length > 0)
        deps.print(
          "  that settles the front-run only: the rest then waits as leak suspected until the pull is listed as reviewed"
        );
      deps.print(
        "  or, if it was looked into and no validator is to be listed, add to REVIEWED_TRANSACTIONS in the same file:"
      );
    } else
      deps.print(
        `  once looked into, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE} to settle it:`
      );
    deps.print(reviewedEntry(pull.signature));
  }
  for (const pull of overdue) {
    deps.print("");
    deps.print(`unchecked: pull ${pull.signature}`);
    deps.print(
      `  token ${pull.mint}, slot ${pull.slot}: a run couldn't check it (it says why); if the node no longer serves its history, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE}:`
    );
    deps.print(reviewedEntry(pull.signature));
  }
  for (const { signature, rows } of unread) {
    deps.print("");
    deps.print(`not read whole: transaction ${signature}`);
    deps.print(`  slot ${rows[0].slot}`);
    for (const row of rows) deps.print(`  ${unreadRow(row)}`);
    deps.print(
      `  its logs were cut off, or don't say what its instructions did; once looked at, add to REVIEWED_TRANSACTIONS in ${REVIEWED_FILE}:`
    );
    deps.print(reviewedEntry(signature));
  }
  return { ok: nothingWaits(waits) };
}

/** Runs the job in one of its three modes. `ok` is the exit code: nothing failed and nothing waits for a decision. */
export async function indexTokens(
  deps: IndexDependencies,
  options: IndexOptions
): Promise<{ ok: boolean }> {
  switch (options.mode) {
    case "dry-run":
      return await dryRun(deps);
    case "run":
      return await run(deps);
    case "report":
      return await report(deps);
  }
}

// ---------------------------------------------------------------- the command line

export const INDEX_TOKENS_USAGE = `Reads what Bench's program did on live tokens into the database (pulls,
restarts, fee claims and collections), and checks every pull for SOL taken
out of its pool just before it.

  npm run index-tokens -- --dry-run
  npm run index-tokens -- --run
  npm run index-tokens -- --report

  --dry-run  says what a run would read and check; stores nothing
  --run      reads every live token's new transactions and checks every pull
             that has no check yet
  --report   prints what waits for a decision, with its evidence

  --check-limit <n>  with --run: the most transactions one pull's check
             reads (default 1000). For a pull that stays unchecked as
             too-many-transactions: its pool was busier than that.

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
 * `checkLimit` is for the watch the job runs on (index-tokens-runtime.ts).
 */
export function parseIndexTokensArguments(
  args: readonly string[]
):
  { help: true } | { help: false; options: IndexOptions; checkLimit?: number } {
  let mode: IndexOptions["mode"] | undefined;
  let checkLimit: number | undefined;
  for (let at = 0; at < args.length; at++) {
    const arg = args[at];
    switch (arg) {
      case "--help":
      case "-h":
        return { help: true };
      case "--check-limit": {
        const value = args[++at] ?? "";
        if (!/^[1-9][0-9]{0,6}$/.test(value))
          throw new IndexUsageError(
            "--check-limit takes a whole number from 1 to 9999999"
          );
        checkLimit = Number(value);
        break;
      }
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
  if (checkLimit !== undefined && mode !== "run")
    throw new IndexUsageError("--check-limit goes with --run");
  return {
    help: false,
    options: { mode },
    ...(checkLimit === undefined ? {} : { checkLimit }),
  };
}
