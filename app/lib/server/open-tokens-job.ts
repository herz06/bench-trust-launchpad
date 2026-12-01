import "server-only";
import type { PayerBudget } from "./payer-budget";
import { PAYER_COSTS } from "./payer-kinds";
import { verifyTokenImage } from "./permanent-storage";
import {
  checkTokenPreflight,
  estimateTokenCreationLamports,
} from "./token-chain";
import type { PrepareOutcome } from "./token-files";
import {
  checkMemberForOpening,
  openToken,
  simulateTokenCreation,
  type CheckOutcome,
  type OpeningDependencies,
  type OpeningFailureKind,
  type OpenOutcome,
} from "./token-opening";

/**
 * The go-live job, which is also the catch-up run (scripts/open-tokens.ts;
 * docs/connections-and-approvals.md §3.4 and §4):
 *
 * - **Dry run:** every member has a wallet; the preflight (Global names our
 *   bench_payer, Metaplex is deployed, the image matches its hash); every
 *   check for each connected member in token-number order (decrypt, chain,
 *   Turnkey); the cost against bench_payer's balance; one simulated
 *   creation. Nothing is uploaded or sent.
 * - **Run:** the same checks for everyone first, and any failure stops the
 *   job before anything is sent. Then the tokens, in token-number order, one
 *   at a time unless `concurrency` says otherwise, never spending more than
 *   `maxLamports`. Idempotent: tokens that exist are read back and skipped,
 *   so a second run continues where one stopped.
 *
 * - **Prepare files** (`runPrepareTokenFiles`): uploads the metadata file of
 *   every member who has finished signing up and has no token yet, unless it
 *   is kept already (token-files.ts), a few at a time, and waits until each
 *   reads back. Sends nothing on-chain and costs nothing. Run before the
 *   go-live run, it spares that run the minutes arweave.net takes to serve a
 *   new file; it also covers members who finished signing up before files
 *   went up at sign-up.
 *
 * - **Catch-up** (`runOpenTokensCatchUp`; docs/docs-index.md, step 26): the
 *   run the jobs' runner starts every 15 minutes. It opens the tokens that
 *   the hook at a connection left unopened (a day's budget reached, a
 *   failure, a server that stopped), and nothing else:
 *   - only the members without a token are looked at: one read of the
 *     connected members' number records, a hundred to a request, says who
 *     they are, so a run with nothing to do costs a few requests however
 *     many members there are;
 *   - every opening is taken from the day's allowance for token openings
 *     first, as the site's own are (payer-budget.ts), on top of the run's
 *     own `--max-sol`; either one reached ends the run, without failure;
 *   - a member whose opening fails is passed over and said, and the others
 *     are opened: the go-live run's "any failure stops the job" would let
 *     one member hold up everyone, every 15 minutes.
 *
 * Output is counts and amounts; a failure names the member's internal id and
 * the failure's kind, never a wallet, mint, URI or signature (§4, Hidden
 * wallets). Preparing files names no member and no number at all.
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** More would only crowd the RPC and Turnkey's shared rate. */
export const MAX_CONCURRENCY = 8;

/** Files uploaded at a time by `--prepare-files` unless `--concurrency` says otherwise: each mostly waits for the gateway. */
export const PREPARE_CONCURRENCY = 4;

export type OpenTokensJobOptions =
  | { mode: "dry-run" }
  | { mode: "run"; maxLamports: bigint; concurrency?: number };

export type OpenTokensCatchUpOptions = {
  mode: "catch-up";
  maxLamports: bigint;
  concurrency?: number;
};

/** What the job does through Turnkey, storage and the chain; `jobOperations` binds the real ones, tests replace them. */
export type JobOperations = {
  /** Global names our bench_payer, Metaplex and SPL Token are there, the image serves its pinned hash. */
  preflight(): Promise<{ ok: true } | { ok: false; problem: string }>;
  check(memberId: string): Promise<CheckOutcome>;
  open(memberId: string): Promise<OpenOutcome>;
  costPerTokenLamports(): Promise<bigint>;
  balanceLamports(): Promise<bigint>;
  simulateOne(): Promise<{ ok: boolean; unitsConsumed: bigint | null }>;
};

export type OpenTokensJobDependencies = JobOperations & {
  /** Members with at least one connection, by token number (ids only). */
  connectedMemberIds(): Promise<string[]>;
  countMembersWithoutWallet(): Promise<number>;
  /** One line of output. */
  print(line: string): void;
};

/** A check or creation that failed: the internal member id and why, nothing else. */
export type JobFailure = {
  memberId: string;
  kind: OpeningFailureKind | "unexpected-error";
};

export type OpenTokensJobReport = {
  mode: "dry-run" | "run";
  /** Everything checked out (dry run), or every token is open (run). */
  ok: boolean;
  /** Why the job stopped before the end. Names no member. */
  stopped?: string;
  membersWithoutWallet: number;
  connected: number;
  /** Passed every check, no token yet. */
  ready: number;
  alreadyOpen: number;
  opened: number;
  failures: JobFailure[];
  costPerTokenLamports?: bigint;
  balanceLamports?: bigint;
  /** Run: what bench_payer's balance went down by. */
  spentLamports?: bigint;
  /** Dry run: the one simulated creation. */
  simulation?: { ok: boolean; unitsConsumed: bigint | null };
};

/** Lamports as SOL, exactly ("0.0192"). */
export function formatSol(lamports: bigint): string {
  const sign = lamports < 0n ? "-" : "";
  const value = lamports < 0n ? -lamports : lamports;
  const whole = value / LAMPORTS_PER_SOL;
  const fraction = (value % LAMPORTS_PER_SOL)
    .toString()
    .padStart(9, "0")
    .replace(/0+$/, "");
  return `${sign}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** The job's operations on one set of opening dependencies (token-opening.ts, token-chain.ts). */
export function jobOperations(opening: OpeningDependencies): JobOperations {
  return {
    async preflight() {
      const chain = await checkTokenPreflight(
        opening.accounts,
        { benchPayer: opening.sender.benchPayer.address },
        opening.programAddress
      );
      if (!chain.ok) return chain;
      try {
        await verifyTokenImage(opening.storage, opening.image);
      } catch {
        return {
          ok: false,
          problem: "the token image isn't served with its pinned SHA-256",
        };
      }
      return { ok: true };
    },
    check: (memberId) => checkMemberForOpening(memberId, opening),
    open: (memberId) => openToken(memberId, opening),
    costPerTokenLamports: () => estimateTokenCreationLamports(opening.accounts),
    async balanceLamports() {
      const account = await opening.accounts.getAccount(
        opening.sender.benchPayer.address
      );
      return account?.lamports ?? 0n;
    },
    simulateOne: () => simulateTokenCreation(opening),
  };
}

/** Runs the job (see above) and reports what it did. Errors it can't attribute to a member stop it, unnamed. */
export async function runOpenTokensJob(
  options: OpenTokensJobOptions,
  deps: OpenTokensJobDependencies
): Promise<OpenTokensJobReport> {
  const report: OpenTokensJobReport = {
    mode: options.mode,
    ok: false,
    membersWithoutWallet: 0,
    connected: 0,
    ready: 0,
    alreadyOpen: 0,
    opened: 0,
    failures: [],
  };
  const say = (line: string) => deps.print(`[open-tokens] ${line}`);
  const stop = (reason: string) => {
    report.stopped = reason;
    say(`stopped: ${reason}`);
    return report;
  };
  /** A step that names no member; its error message is never printed (it could name the RPC). */
  async function step<T>(
    what: string,
    run: () => Promise<T>
  ): Promise<T | undefined> {
    try {
      return await run();
    } catch {
      stop(`${what} failed`);
      return undefined;
    }
  }

  say(
    options.mode === "dry-run"
      ? "dry run: checks only, nothing is uploaded or sent"
      : `run: spending at most ${formatSol(options.maxLamports)} SOL`
  );

  // Every member has a wallet (docs §3.3), checked first.
  const withoutWallet = await step("counting members without a wallet", () =>
    deps.countMembersWithoutWallet()
  );
  if (withoutWallet === undefined) return report;
  report.membersWithoutWallet = withoutWallet;
  say(`members without a wallet: ${withoutWallet}`);
  if (withoutWallet > 0)
    return stop("every member needs a wallet before any token is opened");

  const preflight = await step("the preflight", () => deps.preflight());
  if (!preflight) return report;
  if (!preflight.ok) return stop(`preflight: ${preflight.problem}`);
  say("preflight: ok");

  // Every check, in token-number order, before anything is sent.
  const ids = await step("listing connected members", () =>
    deps.connectedMemberIds()
  );
  if (!ids) return report;
  report.connected = ids.length;
  const ready: string[] = [];
  for (const memberId of ids) {
    let outcome: CheckOutcome;
    try {
      outcome = await deps.check(memberId);
    } catch {
      report.failures.push({ memberId, kind: "unexpected-error" });
      continue;
    }
    if (outcome.status === "ready") ready.push(memberId);
    else if (outcome.status === "already-open") report.alreadyOpen++;
    else report.failures.push({ memberId, kind: outcome.kind });
  }
  report.ready = ready.length;
  say(
    `connected members: ${ids.length} (ready ${ready.length}, already open ${report.alreadyOpen}, failed ${report.failures.length})`
  );
  for (const failure of report.failures)
    say(`check failed: member ${failure.memberId}: ${failure.kind}`);

  const costPerToken = await step("estimating the cost", () =>
    deps.costPerTokenLamports()
  );
  if (costPerToken === undefined) return report;
  const startBalance = await step("reading bench_payer's balance", () =>
    deps.balanceLamports()
  );
  if (startBalance === undefined) return report;
  report.costPerTokenLamports = costPerToken;
  report.balanceLamports = startBalance;
  const cost = costPerToken * BigInt(ready.length);
  say(
    `cost: about ${formatSol(cost)} SOL for ${ready.length} tokens (${formatSol(costPerToken)} each); bench_payer holds ${formatSol(startBalance)} SOL`
  );
  const covered = cost <= startBalance;
  if (!covered) say("bench_payer's balance doesn't cover the cost");

  if (options.mode === "dry-run") {
    const simulation = await step("the simulated creation", () =>
      deps.simulateOne()
    );
    if (!simulation) return report;
    report.simulation = simulation;
    say(
      `one simulated creation: ${simulation.ok ? "ok" : "failed"}${
        simulation.unitsConsumed !== null
          ? ` (${simulation.unitsConsumed} compute units)`
          : ""
      }`
    );
    report.ok = report.failures.length === 0 && simulation.ok && covered;
    return report;
  }

  const { maxLamports } = options;
  const unitCost: bigint = costPerToken;
  const balanceAtStart: bigint = startBalance;
  if (report.failures.length > 0)
    return stop("a check failed, so nothing was sent");
  if (cost > maxLamports)
    return stop(
      `the cost (about ${formatSol(cost)} SOL) is more than --max-sol allows`
    );
  if (!covered) return stop("bench_payer's balance doesn't cover the cost");

  // The tokens, in token-number order; a failure starts nothing new.
  const concurrency = Math.min(
    Math.max(1, options.concurrency ?? 1),
    MAX_CONCURRENCY
  );
  let next = 0;
  let running = 0;
  let halt: string | undefined;
  /** Opens one member's token; a failure halts the job. */
  async function open(memberId: string) {
    let outcome: OpenOutcome;
    try {
      outcome = await deps.open(memberId);
    } catch {
      report.failures.push({ memberId, kind: "unexpected-error" });
      halt ??= "a creation failed";
      return;
    }
    if (outcome.status === "opened") report.opened++;
    else if (outcome.status === "already-open") report.alreadyOpen++;
    else {
      report.failures.push({ memberId, kind: outcome.kind });
      halt ??= "a creation failed";
    }
  }
  async function worker() {
    while (!halt && next < ready.length) {
      const memberId = ready[next++];
      running++;
      try {
        // What's spent so far, plus this creation and every one still running.
        let balance: bigint;
        try {
          balance = await deps.balanceLamports();
        } catch {
          halt ??= "reading bench_payer's balance failed";
          return;
        }
        const reserved = unitCost * BigInt(running);
        if (balanceAtStart - balance + reserved > maxLamports) {
          halt ??= "--max-sol reached";
          return;
        }
        await open(memberId);
      } finally {
        running--;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  for (const failure of report.failures)
    say(`creation failed: member ${failure.memberId}: ${failure.kind}`);
  try {
    report.spentLamports = startBalance - (await deps.balanceLamports());
  } catch {
    // The counts below still hold.
  }
  say(
    `opened ${report.opened}, already open ${report.alreadyOpen}, failed ${report.failures.length}${
      report.spentLamports !== undefined
        ? `; spent ${formatSol(report.spentLamports)} SOL`
        : ""
    }`
  );
  if (halt) return stop(halt);
  report.ok = report.failures.length === 0;
  return report;
}

// ---------------------------------------------------------------- the catch-up

export type CatchUpDependencies = JobOperations & {
  /** Members with at least one connection, by token number: id and number, nothing else (token-members.ts). */
  connectedMembers(): Promise<{ id: string; tokenNumber: number }[]>;
  /** Which of these numbers have their token on-chain (token-chain.ts: tokenNumbersTaken). */
  numbersWithToken(numbers: readonly number[]): Promise<ReadonlySet<number>>;
  /** Whether the day's allowance for token openings was found used up (`catchUpOperations`). */
  dayUsedUp(): boolean;
  /** One line of output. */
  print(line: string): void;
};

export type CatchUpReport = {
  /** No opening failed, and nothing stopped the run. A run that ended at its --max-sol or at the day's allowance is ok. */
  ok: boolean;
  /** Why the run stopped before it had looked at everyone. Names no member. */
  stopped?: string;
  /** Why the run opened no more: its own --max-sol, or the day's allowance for token openings. */
  ended?: "max-sol" | "day-used-up";
  connected: number;
  /** Connected members whose number has no token. */
  withoutToken: number;
  opened: number;
  /** Found open after all: opened between the listing and the member's turn. */
  alreadyOpen: number;
  /** Members whose own amount for the day is used up: tried again tomorrow. */
  heldBack: number;
  failures: JobFailure[];
};

/**
 * The job's operations with every opening taken from the day's allowance
 * for token openings first (payer-budget.ts: `token_opening`), as the site's
 * own openings are (connections-runtime.ts), and whether that allowance was
 * found used up: the budget says which of its two amounts refused, the
 * day's total or the member's own.
 */
export function catchUpOperations(
  opening: OpeningDependencies,
  budget: PayerBudget
): JobOperations & { dayUsedUp(): boolean } {
  let dayUsedUp = false;
  return {
    ...jobOperations({
      ...opening,
      payFor: async (member) => {
        const verdict = await budget.reserve(
          "token_opening",
          member.id,
          PAYER_COSTS.tokenOpening
        );
        if (verdict === "over_day") dayUsedUp = true;
        return verdict === "ok";
      },
    }),
    dayUsedUp: () => dayUsedUp,
  };
}

/** The scheduled catch-up (see the top of this file). Errors it can't attribute to a member stop it, unnamed. */
export async function runOpenTokensCatchUp(
  options: OpenTokensCatchUpOptions,
  deps: CatchUpDependencies
): Promise<CatchUpReport> {
  const report: CatchUpReport = {
    ok: false,
    connected: 0,
    withoutToken: 0,
    opened: 0,
    alreadyOpen: 0,
    heldBack: 0,
    failures: [],
  };
  const say = (line: string) => deps.print(`[open-tokens] ${line}`);
  const stop = (reason: string) => {
    report.stopped = reason;
    say(`stopped: ${reason}`);
    return report;
  };
  /** A step that names no member; its error message is never printed (it could name the RPC). */
  async function step<T>(
    what: string,
    run: () => Promise<T>
  ): Promise<T | undefined> {
    try {
      return await run();
    } catch {
      stop(`${what} failed`);
      return undefined;
    }
  }
  const { maxLamports } = options;
  say(
    `catch-up: spending at most ${formatSol(maxLamports)} SOL, inside the day's allowance for token openings`
  );

  const members = await step("listing connected members", () =>
    deps.connectedMembers()
  );
  if (!members) return report;
  report.connected = members.length;
  const withToken = await step("reading which tokens are open", () =>
    deps.numbersWithToken(members.map((member) => member.tokenNumber))
  );
  if (!withToken) return report;
  const waiting = members.filter(
    (member) => !withToken.has(member.tokenNumber)
  );
  report.withoutToken = waiting.length;
  say(
    `connected members: ${members.length} (token open ${members.length - waiting.length}, without a token ${waiting.length})`
  );
  if (waiting.length === 0) {
    report.ok = true;
    return report;
  }

  // Only now, with something to open: what an opening needs to be in place.
  const preflight = await step("the preflight", () => deps.preflight());
  if (!preflight) return report;
  if (!preflight.ok) return stop(`preflight: ${preflight.problem}`);
  const unitCost = await step("estimating the cost", () =>
    deps.costPerTokenLamports()
  );
  if (unitCost === undefined) return report;
  const balanceAtStart = await step("reading bench_payer's balance", () =>
    deps.balanceLamports()
  );
  if (balanceAtStart === undefined) return report;
  if (balanceAtStart < unitCost)
    return stop("bench_payer's balance doesn't cover one token");

  const concurrency = Math.min(
    Math.max(1, options.concurrency ?? 1),
    MAX_CONCURRENCY
  );
  let next = 0;
  let running = 0;
  /** Openings begun: each counts its cost against --max-sol, whatever the balance says. */
  let begun = 0;
  let halt: string | undefined;
  async function worker() {
    while (!halt && !report.ended && next < waiting.length) {
      // A balance read that lags or lies doesn't let the run go past its
      // cap: the openings begun are counted too.
      let balance: bigint;
      try {
        balance = await deps.balanceLamports();
      } catch {
        halt ??= "reading bench_payer's balance failed";
        return;
      }
      // While the balance was read, another worker may have taken the
      // last member, or ended the run.
      if (halt || report.ended || next >= waiting.length) return;
      // One more opening has to fit by both counts: the openings begun,
      // each at its cost, and what has left bench_payer with what the
      // running ones still may take.
      const byCount = unitCost! * BigInt(begun + 1);
      const byBalance =
        balanceAtStart! - balance + unitCost! * BigInt(running + 1);
      if (byCount > maxLamports || byBalance > maxLamports) {
        report.ended ??= "max-sol";
        return;
      }
      const member = waiting[next++];
      running++;
      begun++;
      try {
        let outcome: OpenOutcome;
        try {
          outcome = await deps.open(member.id);
        } catch {
          // Not this member's failure alone, for all the run can tell.
          report.failures.push({
            memberId: member.id,
            kind: "unexpected-error",
          });
          halt ??= "an opening failed unexpectedly";
          return;
        }
        if (outcome.status === "opened") report.opened++;
        else if (outcome.status === "already-open") report.alreadyOpen++;
        else if (outcome.kind === "over-budget") {
          // Nothing was paid: the opening wasn't begun after all.
          begun--;
          if (deps.dayUsedUp()) report.ended ??= "day-used-up";
          else report.heldBack++;
        } else
          report.failures.push({ memberId: member.id, kind: outcome.kind });
      } finally {
        running--;
      }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  for (const failure of report.failures)
    say(`opening failed: member ${failure.memberId}: ${failure.kind}`);
  say(
    `opened ${report.opened}, already open ${report.alreadyOpen}, held back by their own day's amount ${report.heldBack}, failed ${report.failures.length}`
  );
  if (report.ended === "max-sol")
    say("--max-sol reached: the rest waits for the next run");
  if (report.ended === "day-used-up")
    say(
      "the day's allowance for token openings is used up: the rest waits for tomorrow (UTC)"
    );
  if (halt) return stop(halt);
  report.ok = report.failures.length === 0;
  return report;
}

// ---------------------------------------------------------------- files ahead

export type PrepareTokenFilesOptions = {
  mode: "prepare-files";
  concurrency: number;
};

export type PrepareTokenFilesDependencies = {
  /** Members who have finished signing up, by token number: numbers only (token-members.ts). */
  finishedMemberNumbers(): Promise<number[]>;
  /** Which of these numbers have their token on-chain (token-chain.ts: tokenNumbersTaken). */
  numbersWithToken(numbers: readonly number[]): Promise<ReadonlySet<number>>;
  /** Uploads one number's file unless it is kept already (token-files.ts: prepareTokenFile). */
  prepare(number: number): Promise<PrepareOutcome>;
  /** One line of output. */
  print(line: string): void;
};

export type PrepareTokenFilesReport = {
  /** Every file is kept: uploaded now or already. */
  ok: boolean;
  /** Members who have finished signing up. */
  finished: number;
  /** Of those, the ones whose token exists: no file needed. */
  withToken: number;
  uploaded: number;
  alreadyStored: number;
  failed: number;
};

/** Uploads the files of every finished member without a token (see above). Counts only. */
export async function runPrepareTokenFiles(
  options: PrepareTokenFilesOptions,
  deps: PrepareTokenFilesDependencies
): Promise<PrepareTokenFilesReport> {
  const numbers = await deps.finishedMemberNumbers();
  const withToken = await deps.numbersWithToken(numbers);
  const todo = numbers.filter((number) => !withToken.has(number));
  deps.print(
    `[open-tokens] members who finished signing up: ${numbers.length} (token open ${numbers.length - todo.length}, without a token ${todo.length})`
  );
  let uploaded = 0;
  let alreadyStored = 0;
  let failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < todo.length) {
      const number = todo[next++];
      try {
        if ((await deps.prepare(number)) === "uploaded") uploaded++;
        else alreadyStored++;
      } catch {
        // Counted, never named: the next run uploads it.
        failed++;
      }
    }
  };
  const concurrency = Math.min(
    Math.max(1, options.concurrency),
    MAX_CONCURRENCY
  );
  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  deps.print(
    `[open-tokens] files: uploaded ${uploaded}, already kept ${alreadyStored}, failed ${failed}`
  );
  return {
    ok: failed === 0,
    finished: numbers.length,
    withToken: numbers.length - todo.length,
    uploaded,
    alreadyStored,
    failed,
  };
}

// ---------------------------------------------------------------- the command line

export const OPEN_TOKENS_USAGE = `Opens the tokens of every member with a connection, in token-number order:
the go-live job, and the catch-up run after it.

  npm run open-tokens -- --dry-run
  npm run open-tokens -- --run --max-sol <SOL> [--concurrency <n>]
  npm run open-tokens -- --catch-up --max-sol <SOL> [--concurrency <n>]
  npm run open-tokens -- --prepare-files [--concurrency <n>]

  --dry-run          every check and one simulated creation; uploads and sends nothing
  --run              checks everyone first and stops on any failure, then creates the tokens
  --catch-up         the scheduled run (npm run jobs): looks only at connected members
                     without a token, takes each opening from the day's allowance for
                     token openings, and passes over a member whose opening fails
  --max-sol <SOL>    the most bench_payer may spend (required with --run and --catch-up)
  --prepare-files    uploads the metadata file of every member who finished signing up and
                     has no token, unless it is kept already, and waits until each reads
                     back: before go-live, so that run doesn't wait for arweave.net.
                     Sends nothing on-chain
  --concurrency <n>  creations or uploads at a time, 1 to ${MAX_CONCURRENCY} (default 1 with --run
                     and --catch-up, ${PREPARE_CONCURRENCY} with --prepare-files)

Output is counts only; a failure names the member's internal id.`;

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/** "0.5" SOL as lamports: a positive amount with at most 9 decimals. */
export function parseSol(text: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,9}))?$/.exec(text);
  if (!match) throw new UsageError(`Not an amount of SOL: ${text}`);
  const lamports =
    BigInt(match[1]) * LAMPORTS_PER_SOL +
    BigInt((match[2] ?? "").padEnd(9, "0"));
  if (lamports <= 0n) throw new UsageError("--max-sol must be more than 0");
  return lamports;
}

const CHOOSE_ONE =
  "Choose one of --dry-run, --run, --catch-up and --prepare-files";

/** The command line's options; throws UsageError for anything else. */
export function parseOpenTokensArguments(args: readonly string[]):
  | { help: true }
  | {
      help: false;
      options:
        | OpenTokensJobOptions
        | OpenTokensCatchUpOptions
        | PrepareTokenFilesOptions;
    } {
  let mode: "dry-run" | "run" | "catch-up" | "prepare-files" | undefined;
  let maxSol: string | undefined;
  let concurrency: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2) as [string, string?];
    const value = () => {
      const given = inline ?? args[++i];
      if (given === undefined || given.startsWith("--"))
        throw new UsageError(`${flag} needs a value`);
      return given;
    };
    switch (flag) {
      case "--help":
      case "-h":
        return { help: true };
      case "--dry-run":
      case "--run":
      case "--catch-up":
      case "--prepare-files": {
        const chosen = flag.slice(2) as
          "dry-run" | "run" | "catch-up" | "prepare-files";
        if (mode && mode !== chosen) throw new UsageError(CHOOSE_ONE);
        mode = chosen;
        break;
      }
      case "--max-sol":
        maxSol = value();
        break;
      case "--concurrency":
        concurrency = value();
        break;
      default:
        throw new UsageError(`Unknown argument: ${args[i]}`);
    }
  }
  if (!mode) throw new UsageError(CHOOSE_ONE);
  if (mode === "dry-run") {
    if (maxSol !== undefined || concurrency !== undefined)
      throw new UsageError(
        "--max-sol and --concurrency go with --run and --catch-up"
      );
    return { help: false, options: { mode } };
  }
  const parallelism = (fallback: number) => {
    if (concurrency === undefined) return fallback;
    if (!/^\d+$/.test(concurrency))
      throw new UsageError(`Not a number: ${concurrency}`);
    const parallel = Number(concurrency);
    if (parallel < 1 || parallel > MAX_CONCURRENCY)
      throw new UsageError(`--concurrency must be 1 to ${MAX_CONCURRENCY}`);
    return parallel;
  };
  if (mode === "prepare-files") {
    if (maxSol !== undefined)
      throw new UsageError(
        "--max-sol goes with --run and --catch-up: preparing files sends nothing"
      );
    return {
      help: false,
      options: { mode, concurrency: parallelism(PREPARE_CONCURRENCY) },
    };
  }
  if (maxSol === undefined) throw new UsageError(`--${mode} needs --max-sol`);
  const parallel = parallelism(1);
  return {
    help: false,
    options: { mode, maxLamports: parseSol(maxSol), concurrency: parallel },
  };
}
