/**
 * The jobs on a schedule (docs/docs-index.md, step 26): what
 * scripts/run-jobs.ts runs, without the process around it, so that tests
 * drive it with a clock and child processes of their own.
 *
 * Railway starts a scheduled job every five minutes at the most, and may
 * start one while the last is still going. The settle job runs every
 * minute, one run at a time, so the jobs get a process of their own that
 * stays up and starts each job as a child on its interval:
 *
 * - **Never two runs of one job at once.** A job's next run starts an
 *   interval after its last one started, and not before that one has
 *   ended. Each job also takes a lock in the database (job-lock.ts), which
 *   holds against a second runner and a run by hand: a run that finds it
 *   taken ends with exit code 3, which is no failure here; a job passed
 *   over that way for longer than a run may take is said once.
 * - **A run that hangs is ended** after its limit (SIGTERM, then SIGKILL)
 *   and said.
 * - **What a run prints goes to this process's log unchanged,** and every
 *   line that carries an alert's marker to the alert mail (alerts.ts). A
 *   run that failed, was ended or keeps being passed over is the runner's
 *   own fixed sentence, marked `[alert]`: nothing of an error's text is
 *   mailed, since it can quote data.
 * - **Each job gets only its own keys.** The key settings a job doesn't
 *   use are blanked in its environment (`childEnvironment`): the scripts'
 *   Turnkey key, which reads every member's record, never reaches the
 *   settle job (the follow-up round's 04-5).
 * - **Once a week a "still running" mail** says how the runs went
 *   (decided 2026-12-01): Mondays at 08:00 UTC, from whichever runner is up
 *   then. A week without it is a reason to look.
 *
 * Nothing here reads the settings or a key: scripts/run-jobs.ts hands in
 * how a child is started, where lines go and who is told.
 */
import { JOB_LOCK_HELD_EXIT_CODE } from "../../app/lib/server/job-lock";

const MINUTE = 60_000;

export type JobSpec = {
  /** Its name in the runner's lines and mails, as the job's own lines begin: "settle-sales". */
  name: string;
  /** The job's script, from the repository's root. */
  script: string;
  /** What the script is started with. */
  args: readonly string[];
  /** A run starts this long after the last one started, and never while one is going. */
  everyMs: number;
  /** A run that takes longer is ended and said. */
  timeoutMs: number;
  /** The key settings this job uses (of `KEY_SETTINGS`): every other one is blanked for it. */
  keys: readonly KeySetting[];
  /** When its first run starts, after the runner did: the jobs don't all start in the same second. */
  firstAfterMs: number;
};

/**
 * The settings that name a key file, and the scripts' Turnkey key's public
 * half, which the settings take only together with its file (env.ts).
 */
export const KEY_SETTINGS = [
  "BENCH_PAYER_KEYPAIR_PATH",
  "APPROVAL_SIGNER_KEYPAIR_PATH",
  "METADATA_UPLOADER_KEYPAIR_PATH",
  "TURNKEY_SCRIPT_API_PUBLIC_KEY",
  "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH",
] as const;
export type KeySetting = (typeof KEY_SETTINGS)[number];

/**
 * Bench's jobs, and how often each runs:
 * - the settle job every minute (decided 2026-11-28), 2 SOL a run at the
 *   most as before, under its own daily ceiling;
 * - the token index every 5 minutes: a token's page already reads its own
 *   pulls when they are asked for, so the job only has to keep up;
 * - the holder index every 10 minutes: one heavy read per live token, and
 *   only used above the leaderboard's limit of live tokens;
 * - the token catch-up every 15 minutes, 0.5 SOL a run at the most (about
 *   26 tokens), inside the day's allowance for token openings (decided
 *   2026-12-01).
 * A run's limit is generous: a settle run pays out a sale of thousands of
 * depositors, and the indexes and the catch-up grow with Bench.
 */
export const JOBS: readonly JobSpec[] = [
  {
    name: "settle-sales",
    script: "scripts/settle-sales.ts",
    args: ["--run", "--max-sol", "2"],
    everyMs: MINUTE,
    timeoutMs: 30 * MINUTE,
    keys: ["BENCH_PAYER_KEYPAIR_PATH"],
    firstAfterMs: 0,
  },
  {
    name: "index-tokens",
    script: "scripts/index-tokens.ts",
    args: ["--run"],
    everyMs: 5 * MINUTE,
    timeoutMs: 30 * MINUTE,
    keys: [],
    firstAfterMs: 15_000,
  },
  {
    name: "index-holders",
    script: "scripts/index-holders.ts",
    args: ["--run"],
    everyMs: 10 * MINUTE,
    timeoutMs: 60 * MINUTE,
    keys: [],
    firstAfterMs: 30_000,
  },
  {
    name: "open-tokens",
    script: "scripts/open-tokens.ts",
    args: ["--catch-up", "--max-sol", "0.5"],
    everyMs: 15 * MINUTE,
    timeoutMs: 60 * MINUTE,
    keys: [
      "BENCH_PAYER_KEYPAIR_PATH",
      "METADATA_UPLOADER_KEYPAIR_PATH",
      "TURNKEY_SCRIPT_API_PUBLIC_KEY",
      "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH",
    ],
    firstAfterMs: 45_000,
  },
];

/** How long a run that was asked to stop gets before it is made to. */
export const STOP_GRACE_MS = 10_000;
/** How long the runs under way get to end by themselves when the runner is stopped, before they are asked to. */
export const SHUTDOWN_WAIT_MS = 20_000;

/**
 * The environment a job's run gets: the runner's own, with every key
 * setting the job doesn't use blanked. Blanked, not removed: a variable
 * that is set, even to nothing, is never filled in from a settings file
 * afterwards.
 */
export function childEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  job: Pick<JobSpec, "keys">
): Record<string, string | undefined> {
  const child = { ...environment };
  for (const setting of KEY_SETTINGS)
    if (!job.keys.includes(setting)) child[setting] = "";
  return child;
}

/**
 * Node's flags for a job's run: the runner's own (the server's conditions,
 * the TypeScript loader), without the ones that read a settings file. The
 * runner has read `.env.local` where there is one, and a run gets its
 * settings from the runner's environment alone: read again, the file would
 * hand a job the keys that were blanked for it, and where there is none
 * node says so on every run.
 */
export function childNodeFlags(flags: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < flags.length; i++) {
    const flag = flags[i];
    if (/^--env-file(-if-exists)?=/.test(flag)) continue;
    if (flag === "--env-file" || flag === "--env-file-if-exists") {
      // Its value is the next argument.
      i++;
      continue;
    }
    kept.push(flag);
  }
  return kept;
}

/** A run under way. */
export type RunningJob = {
  /** Calls `listener` with every line the run prints, from either stream. */
  onLine(listener: (line: string) => void): void;
  /** How it ended: its exit code, or the signal that ended it. Never rejects. */
  ended: Promise<{ code: number | null; signal: string | null }>;
  /** Asks the run to stop (SIGTERM), or makes it (SIGKILL). */
  stop(signal: "SIGTERM" | "SIGKILL"): void;
};

/** How a job's runs went since the last weekly mail. */
export type JobCount = {
  runs: number;
  /** Ended with exit code 0. */
  ok: number;
  /** Ended with another code, or by a signal the runner didn't send. */
  failed: number;
  /** Ended by the runner after the job's limit. */
  hung: number;
  /** Did nothing: another run held the job's lock. */
  passedOver: number;
  /** When a run last ended with exit code 0; null if none has. */
  lastOkAt: number | null;
};

export type RunnerDependencies = {
  /** Starts one run of `job`. */
  spawn(job: JobSpec): RunningJob;
  /** Default: the wall clock. */
  now?: () => number;
  /** A timer that can be taken back. Default: `setTimeout`. */
  timer?: (run: () => void, ms: number) => () => void;
  /** One line for this process's log. */
  print(line: string): void;
  /** One line for the alert mail (alerts.ts: `note` takes the marked ones). */
  alert(line: string): void;
  /** The weekly mail: its subject and its lines. */
  report(subject: string, lines: string[]): void;
  /** Which process and chain this is, for the weekly mail: "jobs, mainnet". */
  source: string;
};

const emptyCount = (): JobCount => ({
  runs: 0,
  ok: 0,
  failed: 0,
  hung: 0,
  passedOver: 0,
  lastOkAt: null,
});

/** "2026-12-01 08:15 UTC". */
const utc = (at: number) =>
  `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** "30 minutes", "1 minute", "45 seconds". */
function span(ms: number): string {
  if (ms < MINUTE) {
    const seconds = Math.round(ms / 1_000);
    return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  }
  const minutes = Math.round(ms / MINUTE);
  return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
}

/** The next Monday 08:00 UTC after `now`. */
export function nextWeeklyAt(now: number): number {
  const day = new Date(now);
  const at = Date.UTC(
    day.getUTCFullYear(),
    day.getUTCMonth(),
    day.getUTCDate(),
    8
  );
  // Monday is day 1.
  const untilMonday = (1 - day.getUTCDay() + 7) % 7;
  const monday = at + untilMonday * 24 * 60 * MINUTE;
  return monday > now ? monday : monday + 7 * 24 * 60 * MINUTE;
}

/** The weekly mail's lines for `counts`, taken since `since` by a runner started at `startedAt`. */
export function weeklyLines(
  jobs: readonly Pick<JobSpec, "name">[],
  counts: ReadonlyMap<string, JobCount>,
  times: { since: number; startedAt: number; now: number }
): string[] {
  const lines = [
    `Bench's jobs are running. Their runs since ${utc(times.since)} (this runner started ${utc(times.startedAt)}):`,
    "",
  ];
  for (const { name } of jobs) {
    const count = counts.get(name) ?? emptyCount();
    lines.push(
      `${name}: ${count.runs} ${count.runs === 1 ? "run" : "runs"}, ${count.failed} failed, ${count.hung} ended as hung, ${count.passedOver} passed over (lock held); last run without failure: ${
        count.lastOkAt === null ? "none" : utc(count.lastOkAt)
      }`
    );
  }
  lines.push(
    "",
    "A failed or hung run was mailed when it happened. This mail comes every Monday at 08:00 UTC: a week without it is a reason to look."
  );
  return lines;
}

export type JobRunner = {
  /** Starts the schedule. */
  start(): void;
  /**
   * Stops it: no new run starts; the runs under way get `SHUTDOWN_WAIT_MS`
   * to end, are then asked to stop, and then made to. Resolves once none
   * is left.
   */
  stop(): Promise<void>;
  /** How each job's runs went since the last weekly mail. */
  counts(): ReadonlyMap<string, JobCount>;
};

export function createJobRunner(
  jobs: readonly JobSpec[],
  deps: RunnerDependencies
): JobRunner {
  const now = deps.now ?? Date.now;
  const timer =
    deps.timer ??
    ((run: () => void, ms: number) => {
      const handle = setTimeout(run, ms);
      return () => clearTimeout(handle);
    });
  const startedAt = now();
  let countsSince = startedAt;
  let counts = new Map<string, JobCount>();
  const countOf = (name: string) => {
    let count = counts.get(name);
    if (!count) counts.set(name, (count = emptyCount()));
    return count;
  };
  /** By job: the run under way. */
  const running = new Map<string, RunningJob>();
  /** By job: since when every run has been passed over; and whether that was said. */
  const passedOverSince = new Map<string, { at: number; said: boolean }>();
  /** Every timer that waits, to take back at a stop. */
  const waiting = new Set<() => void>();
  let stopping = false;

  /** A timer that is forgotten once it ran, and taken back at a stop. */
  function after(ms: number, run: () => void): () => void {
    const cancel = timer(() => {
      waiting.delete(cancel);
      run();
    }, ms);
    waiting.add(cancel);
    return () => {
      waiting.delete(cancel);
      cancel();
    };
  }

  /** The runner's own sentence: to the log, and to the alert mail. */
  function say(line: string) {
    deps.print(line);
    deps.alert(line);
  }

  function begin(job: JobSpec) {
    if (stopping || running.has(job.name)) return;
    const began = now();
    let child: RunningJob;
    try {
      child = deps.spawn(job);
    } catch {
      // The error's text could quote a path or a setting: the kind only.
      countOf(job.name).runs += 1;
      countOf(job.name).failed += 1;
      say(`[jobs] [alert] ${job.name}: a run couldn't be started`);
      after(job.everyMs, () => begin(job));
      return;
    }
    running.set(job.name, child);
    child.onLine((line) => {
      deps.print(line);
      deps.alert(line);
    });
    let hung = false;
    let cancelKill: (() => void) | null = null;
    const cancelLimit = after(job.timeoutMs, () => {
      hung = true;
      say(
        `[jobs] [alert] ${job.name}: a run was ended after ${span(job.timeoutMs)}`
      );
      child.stop("SIGTERM");
      cancelKill = after(STOP_GRACE_MS, () => child.stop("SIGKILL"));
    });
    void child.ended.then(({ code, signal }) => {
      cancelLimit();
      cancelKill?.();
      running.delete(job.name);
      const count = countOf(job.name);
      count.runs += 1;
      if (hung) count.hung += 1;
      else if (code === 0) {
        count.ok += 1;
        count.lastOkAt = now();
      } else if (code === JOB_LOCK_HELD_EXIT_CODE) count.passedOver += 1;
      else if (!stopping) {
        count.failed += 1;
        say(
          `[jobs] [alert] ${job.name}: a run failed (${
            code === null
              ? `ended by ${signal ?? "a signal"}`
              : `exit code ${code}`
          })`
        );
      }
      // Passed over run after run: someone else's run holds the lock for
      // longer than a run may take.
      if (code === JOB_LOCK_HELD_EXIT_CODE && !hung) {
        const since = passedOverSince.get(job.name) ?? {
          at: began,
          said: false,
        };
        passedOverSince.set(job.name, since);
        if (!since.said && now() - since.at >= job.timeoutMs) {
          since.said = true;
          say(
            `[jobs] [alert] ${job.name}: another run has held its lock for ${span(job.timeoutMs)}; no run of this runner's has gone through since`
          );
        }
      } else passedOverSince.delete(job.name);
      if (stopping) return;
      after(Math.max(0, began + job.everyMs - now()), () => begin(job));
    });
  }

  function weekly() {
    const at = now();
    deps.report(
      `Bench jobs (${deps.source}): still running`,
      weeklyLines(jobs, counts, { since: countsSince, startedAt, now: at })
    );
    counts = new Map();
    countsSince = at;
    // Never at once again, whatever the clock says: a mail a minute at the most.
    after(Math.max(MINUTE, nextWeeklyAt(at) - at), weekly);
  }

  return {
    start() {
      for (const job of jobs) after(job.firstAfterMs, () => begin(job));
      after(nextWeeklyAt(startedAt) - startedAt, weekly);
    },
    async stop() {
      stopping = true;
      for (const cancel of [...waiting]) cancel();
      waiting.clear();
      const left = [...running.values()];
      if (left.length === 0) return;
      const all = Promise.all(left.map((child) => child.ended));
      const cancelAsk = timer(() => {
        for (const child of running.values()) child.stop("SIGTERM");
      }, SHUTDOWN_WAIT_MS);
      const cancelMake = timer(() => {
        for (const child of running.values()) child.stop("SIGKILL");
      }, SHUTDOWN_WAIT_MS + STOP_GRACE_MS);
      await all;
      cancelAsk();
      cancelMake();
    },
    counts: () => counts,
  };
}

export const RUN_JOBS_USAGE = `Runs Bench's jobs on their schedule, each as a child process, one run of a
job at a time, until it is stopped:

  npm run jobs
  npm run jobs -- --only settle-sales
  npm run jobs -- --only index-tokens,index-holders,open-tokens

${JOBS.map(
  (job) =>
    `  ${job.name.padEnd(14)} every ${span(job.everyMs).padEnd(10)} ${[
      "npm run",
      job.name,
      "--",
      ...job.args,
    ].join(" ")}`
).join("\n")}

  --only <names>   only these jobs, separated by commas: for a service of its
                   own per job, each with its own keys

Every line a job prints goes to this process's log. Lines marked [alert],
[turnkey-alert], [payer-alert] or [mail-alert], and every run that failed or
hung, are mailed to ALERT_EMAILS; once a week a mail says the jobs are
still running.`;

export class RunJobsUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunJobsUsageError";
  }
}

/** The command line's jobs; throws RunJobsUsageError for anything else. */
export function parseRunJobsArguments(
  args: readonly string[],
  jobs: readonly JobSpec[] = JOBS
): { help: true } | { help: false; jobs: readonly JobSpec[] } {
  let only: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s, 2) as [string, string?];
    switch (flag) {
      case "--help":
      case "-h":
        return { help: true };
      case "--only": {
        const given = inline ?? args[++i];
        if (given === undefined || given.startsWith("--"))
          throw new RunJobsUsageError("--only needs the jobs' names");
        if (only !== undefined)
          throw new RunJobsUsageError("--only is given once");
        only = given;
        break;
      }
      default:
        throw new RunJobsUsageError(`Unknown argument: ${args[i]}`);
    }
  }
  if (only === undefined) return { help: false, jobs };
  const names = only
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0)
    throw new RunJobsUsageError("--only needs the jobs' names");
  const chosen: JobSpec[] = [];
  for (const name of names) {
    const job = jobs.find((candidate) => candidate.name === name);
    if (!job)
      throw new RunJobsUsageError(
        `No job is called ${name}: there are ${jobs.map((j) => j.name).join(", ")}`
      );
    if (chosen.includes(job))
      throw new RunJobsUsageError(`${name} is named twice`);
    chosen.push(job);
  }
  return { help: false, jobs: chosen };
}
