import "server-only";
import { verifyTokenImage } from "./permanent-storage";
import {
  checkTokenPreflight,
  estimateTokenCreationLamports,
} from "./token-chain";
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
 * Output is counts and amounts; a failure names the member's internal id and
 * the failure's kind, never a wallet, mint, URI or signature (§4, Hidden
 * wallets).
 */

export const LAMPORTS_PER_SOL = 1_000_000_000n;
/** More would only crowd the RPC and Turnkey's shared rate. */
export const MAX_CONCURRENCY = 8;

export type OpenTokensJobOptions =
  | { mode: "dry-run" }
  | { mode: "run"; maxLamports: bigint; concurrency?: number };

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

// ---------------------------------------------------------------- the command line

export const OPEN_TOKENS_USAGE = `Opens the tokens of every member with a connection, in token-number order:
the go-live job, and the catch-up run after it.

  npm run open-tokens -- --dry-run
  npm run open-tokens -- --run --max-sol <SOL> [--concurrency <n>]

  --dry-run          every check and one simulated creation; uploads and sends nothing
  --run              checks everyone first and stops on any failure, then creates the tokens
  --max-sol <SOL>    the most bench_payer may spend (required with --run)
  --concurrency <n>  creations at a time, 1 to ${MAX_CONCURRENCY} (default 1)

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

/** The command line's options; throws UsageError for anything else. */
export function parseOpenTokensArguments(
  args: readonly string[]
): { help: true } | { help: false; options: OpenTokensJobOptions } {
  let mode: "dry-run" | "run" | undefined;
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
      case "--run": {
        const chosen = flag === "--dry-run" ? "dry-run" : "run";
        if (mode && mode !== chosen)
          throw new UsageError("Choose --dry-run or --run, not both");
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
  if (!mode) throw new UsageError("Choose --dry-run or --run");
  if (mode === "dry-run") {
    if (maxSol !== undefined || concurrency !== undefined)
      throw new UsageError("--max-sol and --concurrency go with --run");
    return { help: false, options: { mode } };
  }
  if (maxSol === undefined) throw new UsageError("--run needs --max-sol");
  let parallel = 1;
  if (concurrency !== undefined) {
    if (!/^\d+$/.test(concurrency))
      throw new UsageError(`Not a number: ${concurrency}`);
    parallel = Number(concurrency);
    if (parallel < 1 || parallel > MAX_CONCURRENCY)
      throw new UsageError(`--concurrency must be 1 to ${MAX_CONCURRENCY}`);
  }
  return {
    help: false,
    options: { mode, maxLamports: parseSol(maxSol), concurrency: parallel },
  };
}
