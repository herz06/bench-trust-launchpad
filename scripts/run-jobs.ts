/**
 * Bench's jobs on their schedule: the process Railway keeps up beside the
 * web server (scripts/lib/job-runner.ts; docs/docs-index.md, step 26).
 *
 *   npm run jobs
 *   npm run jobs -- --only settle-sales
 *
 * On Railway it starts through the key files' script, like every process
 * that signs: `sh scripts/start-with-key-files.sh npm run jobs`. It starts
 * each job as a child with node's own flags (the ones this process was
 * started with: the server's conditions, the TypeScript loader; not the
 * settings file, which this process has read), hands each only the key
 * settings it uses, writes everything a
 * job prints to its own log, and mails what is marked as an alert, and
 * every run that failed or hung, to ALERT_EMAILS (app/lib/server/alerts.ts).
 *
 * It reads the settings once, for the alert mail: with settings that don't
 * parse it ends at once with exit code 1, naming the settings and no value.
 * A stop signal (SIGTERM, SIGINT) starts no new run, gives the runs under
 * way 20 seconds to end, then asks them to, sends what alerts wait, and
 * ends with exit code 0. Exit code 2 for a usage error.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { createServerAlertSender } from "../app/lib/server/alerts-runtime";
import { serverEnv } from "../app/lib/server/env";
import {
  childEnvironment,
  childNodeFlags,
  createJobRunner,
  parseRunJobsArguments,
  RUN_JOBS_USAGE,
  RunJobsUsageError,
  type JobSpec,
  type RunningJob,
} from "./lib/job-runner";

let parsed: ReturnType<typeof parseRunJobsArguments>;
try {
  parsed = parseRunJobsArguments(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof RunJobsUsageError)) throw error;
  console.error(`[jobs] ${error.message}\n\n${RUN_JOBS_USAGE}`);
  process.exit(2);
}
if (parsed.help) {
  console.log(RUN_JOBS_USAGE);
  process.exit(0);
}

/** One run of `job`: node as this process was started, the job's script, and only the job's keys. */
function startRun(job: JobSpec): RunningJob {
  const child = spawn(
    process.execPath,
    [...childNodeFlags(process.execArgv), job.script, ...job.args],
    {
      env: childEnvironment(process.env, job) as NodeJS.ProcessEnv,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );
  const listeners: ((line: string) => void)[] = [];
  for (const stream of [child.stdout, child.stderr])
    createInterface({ input: stream }).on("line", (line) => {
      for (const listener of listeners) listener(line);
    });
  return {
    onLine: (listener) => void listeners.push(listener),
    ended: new Promise((resolve) => {
      // A child that couldn't be started ends here too, with no code.
      child.once("error", () => resolve({ code: null, signal: null }));
      child.once("close", (code, signal) => resolve({ code, signal }));
    }),
    stop: (signal) => void child.kill(signal),
  };
}

let alerts: Awaited<ReturnType<typeof createServerAlertSender>>;
let source: string;
try {
  alerts = await createServerAlertSender(serverEnv, "jobs");
  source = `jobs, ${serverEnv.SOLANA_CLUSTER}`;
} catch (error) {
  // The settings' own message: names and reasons, never a value (env.ts).
  console.error(
    `[jobs] stopped: ${error instanceof Error ? error.message : "the settings can't be read"}`
  );
  process.exit(1);
}
if (!alerts)
  console.log(
    "[jobs] ALERT_EMAILS isn't set: alerts stay in this log, and nothing is mailed"
  );

const runner = createJobRunner(parsed.jobs, {
  spawn: startRun,
  print: (line) => console.log(line),
  alert: (line) => alerts?.note(line),
  report: (subject, lines) => void alerts?.tell(subject, lines),
  source,
});
console.log(`[jobs] started: ${parsed.jobs.map((job) => job.name).join(", ")}`);
runner.start();

let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"] as const)
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    console.log(
      `[jobs] ${signal}: no new run starts; waiting for the runs under way`
    );
    void runner
      .stop()
      .then(() => alerts?.flush())
      .finally(() => {
        console.log("[jobs] stopped");
        process.exit(0);
      });
  });
