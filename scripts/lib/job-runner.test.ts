import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import "../../app/lib/server/test-env";
import {
  childEnvironment,
  childNodeFlags,
  createJobRunner,
  JOBS,
  KEY_SETTINGS,
  nextWeeklyAt,
  parseRunJobsArguments,
  RUN_JOBS_USAGE,
  SHUTDOWN_WAIT_MS,
  STOP_GRACE_MS,
  weeklyLines,
  type JobSpec,
} from "./job-runner";

const MINUTE = 60_000;
/** Tuesday 2026-12-01, 09:00:00 UTC. */
const START = Date.UTC(2026, 11, 1, 9, 0, 0);

const job = (name: string, more: Partial<JobSpec> = {}): JobSpec => ({
  name,
  script: `scripts/${name}.ts`,
  args: ["--run"],
  everyMs: MINUTE,
  timeoutMs: 10 * MINUTE,
  keys: [],
  firstAfterMs: 0,
  ...more,
});

/** A runner on a clock, timers and child processes the test moves. */
function setUp(jobs: JobSpec[], options: { spawnFails?: () => boolean } = {}) {
  const state = { time: START };
  const timers: { at: number; run: () => void; gone: boolean }[] = [];
  const children: {
    job: string;
    startedAt: number;
    emit(line: string): void;
    end(code: number | null, signal?: string | null): Promise<void>;
    stops: string[];
    over: boolean;
  }[] = [];
  const printed: string[] = [];
  const alerted: string[] = [];
  const reports: [string, string[]][] = [];
  const turns = async () => {
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
  };
  const runner = createJobRunner(jobs, {
    spawn(spec) {
      if (options.spawnFails?.()) throw new Error("spawn /secret/path ENOENT");
      const listeners: ((line: string) => void)[] = [];
      let finish!: (how: {
        code: number | null;
        signal: string | null;
      }) => void;
      const child = {
        job: spec.name,
        startedAt: state.time,
        emit: (line: string) => listeners.forEach((listener) => listener(line)),
        async end(code: number | null, signal: string | null = null) {
          child.over = true;
          finish({ code, signal });
          await turns();
        },
        stops: [] as string[],
        over: false,
      };
      children.push(child);
      return {
        onLine: (listener) => void listeners.push(listener),
        ended: new Promise((resolve) => (finish = resolve)),
        stop: (signal) => void child.stops.push(signal),
      };
    },
    now: () => state.time,
    timer(run, ms) {
      const timer = { at: state.time + ms, run, gone: false };
      timers.push(timer);
      return () => {
        timer.gone = true;
      };
    },
    print: (line) => printed.push(line),
    alert: (line) => alerted.push(line),
    report: (subject, lines) => reports.push([subject, lines]),
    source: "jobs, mainnet",
  });
  /** Moves the clock on by `ms`, running the timers that come due, in order. */
  async function pass(ms: number) {
    const until = state.time + ms;
    for (;;) {
      const due = timers
        .filter((timer) => !timer.gone && timer.at <= until)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      due.gone = true;
      state.time = Math.max(state.time, due.at);
      due.run();
      await turns();
    }
    state.time = until;
  }
  const running = (name?: string) =>
    children.filter((child) => !child.over && (!name || child.job === name));
  const starts = (name: string) =>
    children
      .filter((child) => child.job === name)
      .map((child) => (child.startedAt - START) / 1_000);
  return {
    state,
    runner,
    pass,
    children,
    running,
    starts,
    printed,
    alerted,
    reports,
    /** How many timers still wait. */
    armed: () => timers.filter((timer) => !timer.gone).length,
  };
}

describe("Bench's jobs and their schedule", () => {
  test("the four jobs: what each is started with, how often, for how long at the most, and with which keys", () => {
    expect(
      JOBS.map(
        ({ name, script, args, everyMs, timeoutMs, keys, firstAfterMs }) => [
          name,
          [script, ...args].join(" "),
          everyMs / MINUTE,
          timeoutMs / MINUTE,
          keys,
          firstAfterMs / 1_000,
        ]
      )
    ).toEqual([
      [
        "settle-sales",
        "scripts/settle-sales.ts --run --max-sol 2",
        1,
        30,
        ["BENCH_PAYER_KEYPAIR_PATH"],
        0,
      ],
      ["index-tokens", "scripts/index-tokens.ts --run", 5, 30, [], 15],
      ["index-holders", "scripts/index-holders.ts --run", 10, 60, [], 30],
      [
        "open-tokens",
        "scripts/open-tokens.ts --catch-up --max-sol 0.5",
        15,
        60,
        [
          "BENCH_PAYER_KEYPAIR_PATH",
          "METADATA_UPLOADER_KEYPAIR_PATH",
          "TURNKEY_SCRIPT_API_PUBLIC_KEY",
          "TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH",
        ],
        45,
      ],
    ]);
  });

  test("each job gets only its own keys: the others are blanked, not removed, and everything else is passed on", () => {
    const environment = {
      BENCH_PAYER_KEYPAIR_PATH: "/keys/payer.json",
      APPROVAL_SIGNER_KEYPAIR_PATH: "/keys/approval.json",
      METADATA_UPLOADER_KEYPAIR_PATH: "/keys/uploader.json",
      TURNKEY_SCRIPT_API_PUBLIC_KEY: "02abc",
      TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH: "/keys/turnkey.hex",
      TURNKEY_API_PUBLIC_KEY: "03def",
      DATABASE_URL: "postgres://app@db/bench",
      RESEND_API_KEY: "re_key",
      PATH: "/usr/bin",
    };
    const byJob = Object.fromEntries(
      JOBS.map((spec) => [spec.name, childEnvironment(environment, spec)])
    );
    const others = {
      TURNKEY_API_PUBLIC_KEY: "03def",
      DATABASE_URL: "postgres://app@db/bench",
      RESEND_API_KEY: "re_key",
      PATH: "/usr/bin",
    };
    const blank = Object.fromEntries(KEY_SETTINGS.map((name) => [name, ""]));
    // The settle job signs with the payer and nothing else: never the scripts' Turnkey key (04-5).
    expect(byJob["settle-sales"]).toEqual({
      ...others,
      ...blank,
      BENCH_PAYER_KEYPAIR_PATH: "/keys/payer.json",
    });
    // The indexes send nothing: no key at all.
    expect(byJob["index-tokens"]).toEqual({ ...others, ...blank });
    expect(byJob["index-holders"]).toEqual({ ...others, ...blank });
    // The catch-up pays, uploads and asks Turnkey; the approval key is no job's.
    expect(byJob["open-tokens"]).toEqual({
      ...environment,
      APPROVAL_SIGNER_KEYPAIR_PATH: "",
    });
    for (const child of Object.values(byJob))
      expect(child.APPROVAL_SIGNER_KEYPAIR_PATH).toBe("");
    // The runner's own environment isn't changed.
    expect(environment.TURNKEY_SCRIPT_API_PRIVATE_KEY_PATH).toBe(
      "/keys/turnkey.hex"
    );
    // A setting the runner doesn't have is blanked all the same: a settings file can't hand it back.
    expect(childEnvironment({}, JOBS[1])).toEqual(blank);
  });

  test("a run is started with the runner's node flags, without the ones that read a settings file", () => {
    // As `npm run jobs` starts the runner (package.json).
    expect(
      childNodeFlags([
        "--env-file-if-exists=.env.local",
        "--conditions=react-server",
        "--experimental-transform-types",
        "--disable-warning=ExperimentalWarning",
        "--import",
        "./scripts/resolve-ts.mjs",
      ])
    ).toEqual([
      "--conditions=react-server",
      "--experimental-transform-types",
      "--disable-warning=ExperimentalWarning",
      "--import",
      "./scripts/resolve-ts.mjs",
    ]);
    // However the file is named: with `=`, as the next argument, required or not.
    expect(
      childNodeFlags([
        "--env-file",
        ".env.production",
        "--conditions=react-server",
        "--env-file=.env",
        "--env-file-if-exists",
        ".env.local",
        "--import",
        "./scripts/resolve-ts.mjs",
      ])
    ).toEqual([
      "--conditions=react-server",
      "--import",
      "./scripts/resolve-ts.mjs",
    ]);
    expect(childNodeFlags([])).toEqual([]);
  });

  test("each job starts after its own first wait, and then an interval after its last run started", async () => {
    const t = setUp([
      job("fast", { everyMs: MINUTE }),
      job("slow", { everyMs: 5 * MINUTE, firstAfterMs: 15_000 }),
    ]);
    t.runner.start();
    await t.pass(0);
    expect(t.starts("fast")).toEqual([0]);
    expect(t.starts("slow")).toEqual([]);
    await t.pass(15_000);
    expect(t.starts("slow")).toEqual([15]);
    // Each run takes 10 seconds.
    for (let minute = 0; minute < 11; minute++) {
      await t.pass(10_000);
      for (const child of t.running()) await child.end(0);
      await t.pass(50_000);
    }
    expect(t.starts("fast").slice(0, 5)).toEqual([0, 60, 120, 180, 240]);
    expect(t.starts("slow")).toEqual([15, 315, 615]);
    expect(t.printed).toEqual([]);
    expect(t.alerted).toEqual([]);
  });

  test("never two runs of one job at once: a run longer than the interval is followed at once, not overlapped", async () => {
    const t = setUp([job("settle-sales")]);
    t.runner.start();
    await t.pass(0);
    // Its run takes three and a half minutes.
    await t.pass(3.5 * MINUTE);
    expect(t.children).toHaveLength(1);
    await t.children[0].end(0);
    await t.pass(0);
    expect(t.starts("settle-sales")).toEqual([0, 210]);
    // A short one after it: the next start is an interval after this one's.
    await t.pass(5_000);
    await t.children[1].end(0);
    await t.pass(MINUTE);
    expect(t.starts("settle-sales")).toEqual([0, 210, 270]);
    expect(t.running()).toHaveLength(1);
  });

  test("what a run prints goes to the log and to the alerts line by line, unchanged", async () => {
    const t = setUp([job("settle-sales")]);
    t.runner.start();
    await t.pass(0);
    t.children[0].emit("[settle-sales] run: closed sales 2");
    t.children[0].emit(
      "[settle-sales] [alert] reveals that didn't land hold the fill of 1 sale"
    );
    expect(t.printed).toEqual([
      "[settle-sales] run: closed sales 2",
      "[settle-sales] [alert] reveals that didn't land hold the fill of 1 sale",
    ]);
    // The alerts take every line and keep the marked ones (alerts.ts: note).
    expect(t.alerted).toEqual(t.printed);
  });

  test("a run that failed is the runner's own sentence, whatever the run printed: its code, or the signal that ended it", async () => {
    const t = setUp([job("index-tokens")]);
    t.runner.start();
    await t.pass(0);
    t.children[0].emit(
      "[index-tokens] stopped: Error: duplicate key (member@example.com)"
    );
    await t.children[0].end(1);
    expect(t.alerted.at(-1)).toBe(
      "[jobs] [alert] index-tokens: a run failed (exit code 1)"
    );
    expect(t.printed.at(-1)).toBe(t.alerted.at(-1)!);
    await t.pass(MINUTE);
    await t.children[1].end(2);
    expect(t.alerted.at(-1)).toBe(
      "[jobs] [alert] index-tokens: a run failed (exit code 2)"
    );
    await t.pass(MINUTE);
    await t.children[2].end(null, "SIGKILL");
    expect(t.alerted.at(-1)).toBe(
      "[jobs] [alert] index-tokens: a run failed (ended by SIGKILL)"
    );
    await t.pass(MINUTE);
    await t.children[3].end(0);
    expect(t.alerted).toHaveLength(4);
    expect(t.runner.counts().get("index-tokens")).toEqual({
      runs: 4,
      ok: 1,
      failed: 3,
      hung: 0,
      passedOver: 0,
      lastOkAt: START + 3 * MINUTE,
    });
  });

  test("a run that found its lock taken is no failure; a job passed over for longer than a run may take is said once, and anew after a run went through", async () => {
    const t = setUp([job("settle-sales", { timeoutMs: 3 * MINUTE })]);
    t.runner.start();
    await t.pass(0);
    // Someone else's run holds the lock: every run of ours ends with 3 at once.
    for (let minute = 0; minute < 3; minute++) {
      await t.running()[0].end(3);
      expect(t.alerted).toEqual([]);
      await t.pass(MINUTE);
    }
    await t.running()[0].end(3);
    expect(t.alerted).toEqual([
      "[jobs] [alert] settle-sales: another run has held its lock for 3 minutes; no run of this runner's has gone through since",
    ]);
    for (let minute = 0; minute < 5; minute++) {
      await t.pass(MINUTE);
      await t.running()[0].end(3);
    }
    expect(t.alerted).toHaveLength(1);
    // The lock is free again: a run goes through, and the count starts anew.
    await t.pass(MINUTE);
    await t.running()[0].end(0);
    for (let minute = 0; minute < 3; minute++) {
      await t.pass(MINUTE);
      await t.running()[0].end(3);
    }
    expect(t.alerted).toHaveLength(1);
    await t.pass(MINUTE);
    await t.running()[0].end(3);
    expect(t.alerted).toHaveLength(2);
    expect(t.runner.counts().get("settle-sales")).toMatchObject({
      runs: 14,
      ok: 1,
      failed: 0,
      passedOver: 13,
    });
  });

  test("a run that hangs is ended after its limit: said, asked to stop, and made to ten seconds later; the next run follows it", async () => {
    const t = setUp([job("index-holders", { timeoutMs: 10 * MINUTE })]);
    t.runner.start();
    await t.pass(10 * MINUTE - 1);
    expect(t.children[0].stops).toEqual([]);
    expect(t.alerted).toEqual([]);
    await t.pass(1);
    expect(t.alerted).toEqual([
      "[jobs] [alert] index-holders: a run was ended after 10 minutes",
    ]);
    expect(t.children[0].stops).toEqual(["SIGTERM"]);
    await t.pass(STOP_GRACE_MS - 1);
    expect(t.children[0].stops).toEqual(["SIGTERM"]);
    await t.pass(1);
    expect(t.children[0].stops).toEqual(["SIGTERM", "SIGKILL"]);
    expect(t.children).toHaveLength(1);
    await t.children[0].end(null, "SIGKILL");
    // Said once, as hung: not as a failed run too.
    expect(t.alerted).toHaveLength(1);
    await t.pass(0);
    expect(t.children).toHaveLength(2);
    expect(t.runner.counts().get("index-holders")).toMatchObject({
      runs: 1,
      hung: 1,
      failed: 0,
    });
    // A run that stops when asked isn't made to.
    await t.pass(10 * MINUTE);
    expect(t.children[1].stops).toEqual(["SIGTERM"]);
    await t.children[1].end(null, "SIGTERM");
    await t.pass(STOP_GRACE_MS);
    expect(t.children[1].stops).toEqual(["SIGTERM"]);
  });

  test("a run that can't be started is said without the error's text, and tried again an interval later", async () => {
    let fails = true;
    const t = setUp([job("open-tokens", { everyMs: 15 * MINUTE })], {
      spawnFails: () => fails,
    });
    t.runner.start();
    await t.pass(0);
    expect(t.alerted).toEqual([
      "[jobs] [alert] open-tokens: a run couldn't be started",
    ]);
    expect(t.printed.join("\n")).not.toContain("secret");
    fails = false;
    await t.pass(15 * MINUTE - 1);
    expect(t.children).toHaveLength(0);
    await t.pass(1);
    expect(t.children).toHaveLength(1);
  });
});

describe("the weekly mail", () => {
  test("goes out on the next Monday at 08:00 UTC, strictly after now", () => {
    const at = (iso: string) => Date.parse(iso);
    for (const [now, next] of [
      // A Tuesday.
      ["2026-12-01T09:00:00Z", "2026-12-07T08:00:00Z"],
      // A Sunday, just before midnight.
      ["2026-12-06T23:59:59Z", "2026-12-07T08:00:00Z"],
      // A Monday before eight, at eight, and after.
      ["2026-12-07T07:59:59.999Z", "2026-12-07T08:00:00Z"],
      ["2026-12-07T08:00:00Z", "2026-12-14T08:00:00Z"],
      ["2026-12-07T08:00:00.001Z", "2026-12-14T08:00:00Z"],
      // Over a year's end.
      ["2026-12-29T12:00:00Z", "2027-01-04T08:00:00Z"],
    ])
      expect([now, new Date(nextWeeklyAt(at(now))).toISOString()]).toEqual([
        now,
        `${next.slice(0, 19)}.000Z`,
      ]);
  });

  test("says how every job's runs went since the last one, and counts anew from there", async () => {
    const DAY = 24 * 60 * MINUTE;
    const t = setUp([
      // Once a day, from Tuesday 09:00; every other day, from 09:01.
      job("settle-sales", { everyMs: DAY }),
      job("index-tokens", { everyMs: 2 * DAY, firstAfterMs: MINUTE }),
    ]);
    /** Moves on to `until` a minute at a time, ending every run as soon as it has started: the second settle run fails. */
    async function runUntil(until: number) {
      while (t.state.time < until) {
        await t.pass(Math.min(MINUTE, until - t.state.time));
        for (const child of t.running())
          await child.end(
            child.job === "settle-sales" && child.startedAt === START + DAY
              ? 1
              : 0
          );
      }
    }
    t.runner.start();
    const monday = Date.UTC(2026, 11, 7, 8, 0, 0);
    await runUntil(monday - 1);
    expect(t.reports).toEqual([]);
    await runUntil(monday);
    expect(t.reports).toHaveLength(1);
    const [subject, lines] = t.reports[0];
    expect(subject).toBe("Bench jobs (jobs, mainnet): still running");
    expect(lines).toEqual([
      "Bench's jobs are running. Their runs since 2026-12-01 09:00 UTC (this runner started 2026-12-01 09:00 UTC):",
      "",
      "settle-sales: 6 runs, 1 failed, 0 ended as hung, 0 passed over (lock held); last run without failure: 2026-12-06 09:00 UTC",
      "index-tokens: 3 runs, 0 failed, 0 ended as hung, 0 passed over (lock held); last run without failure: 2026-12-05 09:01 UTC",
      "",
      "A failed or hung run was mailed when it happened. This mail comes every Monday at 08:00 UTC: a week without it is a reason to look.",
    ]);
    // The weekly mail is no alert line.
    expect(t.alerted).toEqual([
      "[jobs] [alert] settle-sales: a run failed (exit code 1)",
    ]);
    // Counted anew, and the next one a week later.
    expect(t.runner.counts().size).toBe(0);
    await runUntil(monday + 7 * DAY - 1);
    expect(t.reports).toHaveLength(1);
    await runUntil(monday + 7 * DAY);
    expect(t.reports).toHaveLength(2);
    expect(t.reports[1][1].slice(0, 3)).toEqual([
      "Bench's jobs are running. Their runs since 2026-12-07 08:00 UTC (this runner started 2026-12-01 09:00 UTC):",
      "",
      "settle-sales: 7 runs, 0 failed, 0 ended as hung, 0 passed over (lock held); last run without failure: 2026-12-13 09:00 UTC",
    ]);
  });

  test("a job that never ran, or never without failure, is said so", () => {
    expect(
      weeklyLines(
        [{ name: "open-tokens" }, { name: "index-holders" }],
        new Map([
          [
            "index-holders",
            {
              runs: 1,
              ok: 0,
              failed: 0,
              hung: 1,
              passedOver: 0,
              lastOkAt: null,
            },
          ],
        ]),
        { since: START, startedAt: START, now: START }
      ).slice(2, 4)
    ).toEqual([
      "open-tokens: 0 runs, 0 failed, 0 ended as hung, 0 passed over (lock held); last run without failure: none",
      "index-holders: 1 run, 0 failed, 1 ended as hung, 0 passed over (lock held); last run without failure: none",
    ]);
  });
});

describe("stopping the runner", () => {
  test("no new run starts; the runs under way get twenty seconds, are then asked to stop, and made to ten seconds later", async () => {
    const t = setUp([
      job("settle-sales"),
      job("index-tokens", { firstAfterMs: 30_000 }),
    ]);
    t.runner.start();
    await t.pass(0);
    expect(t.running()).toHaveLength(1);
    let stopped = false;
    const stopping = t.runner.stop().then(() => {
      stopped = true;
    });
    // The second job's first run was still waiting: it never starts.
    await t.pass(SHUTDOWN_WAIT_MS - 1);
    expect(t.children).toHaveLength(1);
    expect(t.children[0].stops).toEqual([]);
    expect(stopped).toBe(false);
    await t.pass(1);
    expect(t.children[0].stops).toEqual(["SIGTERM"]);
    await t.pass(STOP_GRACE_MS);
    expect(t.children[0].stops).toEqual(["SIGTERM", "SIGKILL"]);
    expect(stopped).toBe(false);
    await t.children[0].end(null, "SIGKILL");
    await stopping;
    expect(stopped).toBe(true);
    // A run ended by the stop isn't a failed run, and nothing follows it.
    expect(t.alerted).toEqual([]);
    await t.pass(60 * MINUTE);
    expect(t.children).toHaveLength(1);
  });

  test("a run that ends by itself in time gets no signal; with nothing under way the stop is at once", async () => {
    const t = setUp([job("settle-sales")]);
    t.runner.start();
    await t.pass(0);
    const stopping = t.runner.stop();
    await t.pass(5_000);
    await t.children[0].end(0);
    await stopping;
    await t.pass(SHUTDOWN_WAIT_MS + STOP_GRACE_MS);
    expect(t.children[0].stops).toEqual([]);

    const idle = setUp([job("index-holders", { firstAfterMs: MINUTE })]);
    idle.runner.start();
    // The job's first run and the weekly mail wait.
    expect(idle.armed()).toBe(2);
    await idle.runner.stop();
    // Nothing waits any more: no timer of the runner's keeps the process up.
    expect(idle.armed()).toBe(0);
    await idle.pass(60 * MINUTE);
    expect(idle.children).toEqual([]);
    expect(idle.reports).toEqual([]);
  });
});

describe("the command line", () => {
  test("every job, or the ones --only names, in the order they were named", () => {
    expect(parseRunJobsArguments([])).toEqual({ help: false, jobs: JOBS });
    const names = (args: string[]) => {
      const parsed = parseRunJobsArguments(args);
      return parsed.help ? null : parsed.jobs.map((spec) => spec.name);
    };
    expect(names(["--only", "settle-sales"])).toEqual(["settle-sales"]);
    expect(names(["--only=open-tokens, index-tokens ,index-holders"])).toEqual([
      "open-tokens",
      "index-tokens",
      "index-holders",
    ]);
    expect(parseRunJobsArguments(["--help"])).toEqual({ help: true });
    expect(parseRunJobsArguments(["--only", "settle-sales", "-h"])).toEqual({
      help: true,
    });
  });

  test("refuses anything else", () => {
    for (const args of [
      ["--only"],
      ["--only", ""],
      ["--only", ","],
      ["--only", "--help"],
      ["--only", "settle"],
      ["--only", "settle-sales,settle-sales"],
      ["--only", "settle-sales", "--only", "index-tokens"],
      ["settle-sales"],
      ["--all"],
    ])
      expect(() => parseRunJobsArguments(args)).toThrow();
    expect(() => parseRunJobsArguments(["--only", "settle"])).toThrow(
      "No job is called settle: there are settle-sales, index-tokens, index-holders, open-tokens"
    );
  });

  test("the usage text names every job with its interval and its command", () => {
    for (const line of [
      "  settle-sales   every 1 minute   npm run settle-sales -- --run --max-sol 2",
      "  index-tokens   every 5 minutes  npm run index-tokens -- --run",
      "  index-holders  every 10 minutes npm run index-holders -- --run",
      "  open-tokens    every 15 minutes npm run open-tokens -- --catch-up --max-sol 0.5",
    ])
      expect(RUN_JOBS_USAGE).toContain(line);
  });
});

describe("how the jobs' process and the jobs hang together", () => {
  const ROOT = path.resolve(import.meta.dir, "../..");
  const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");

  test("a host starts node itself, with the flags of `npm run jobs` and no settings file", () => {
    const npm = (
      JSON.parse(read("package.json")) as { scripts: Record<string, string> }
    ).scripts.jobs;
    expect(npm.startsWith("node --env-file-if-exists=.env.local ")).toBe(true);
    const script = read("scripts/start-jobs.sh");
    const lines = script.split("\n").filter((line) => !line.startsWith("#"));
    // The last thing it does: node in the shell's place, so a stop signal reaches it.
    expect(lines.filter(Boolean).at(-1)).toBe(
      `exec ${npm.replace("--env-file-if-exists=.env.local ", "")} "$@"`
    );
    // Nothing in it but comments runs npm.
    expect(lines.join("\n")).not.toContain("npm");
    expect(lines).toContain("set -eu");
  });

  test("every job's script takes the lock under the job's own name, in its run modes", () => {
    for (const { name, script } of JOBS) {
      const source = read(script).replace(/\s+/g, " ");
      expect([name, source.match(/runLocked\(/g)?.length]).toEqual([name, 1]);
      expect([name, source.includes(`runLocked("${name}", `)]).toEqual([
        name,
        true,
      ]);
      // And its lines begin with that name, which the runner's sentences use too.
      expect(source).toContain(`[${name}] stopped: `);
    }
  });

  test("the job scripts' own help, through the host's start script: the real node, the real flags", () => {
    const run = Bun.spawnSync(["sh", "scripts/start-jobs.sh", "--help"], {
      cwd: ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(run.stderr.toString()).toBe("");
    expect(run.exitCode).toBe(0);
    expect(run.stdout.toString().trim()).toBe(RUN_JOBS_USAGE);
    const refused = Bun.spawnSync(
      ["sh", "scripts/start-jobs.sh", "--only", "nothing"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" }
    );
    expect(refused.exitCode).toBe(2);
    expect(refused.stderr.toString()).toContain(
      "[jobs] No job is called nothing: there are settle-sales, index-tokens, index-holders, open-tokens"
    );
  });
});
