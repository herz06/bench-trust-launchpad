import "server-only";
import postgres from "postgres";
import { serverEnv } from "./env";

/**
 * One run of a job at a time, for certain (docs/docs-index.md, step 26).
 *
 * The jobs' runner never starts a job while its last run is still going
 * (scripts/lib/job-runner.ts), but that holds only inside one runner. A
 * second runner (a deploy that starts the new one before the old one has
 * gone), or a person running a job by hand, would start a second run beside
 * it. So every job takes a lock in the database before it does anything in
 * a run mode, and a run that finds it taken does nothing and ends with exit
 * code 3 (`JOB_LOCK_HELD_EXIT_CODE`).
 *
 * - **A session's advisory lock, on a connection of its own.** It is held
 *   for as long as that connection lives and is released when it ends,
 *   however the process ends: a run that crashes leaves nothing behind to
 *   clear. The connection is kept open for the whole run (no lifetime, no
 *   idle limit: the app's own pool ends its connections after 30 to 60
 *   minutes), and it is no part of the job's pool.
 * - **It needs a plain connection to Postgres.** Through a pooler that
 *   hands each statement to whichever server connection is free, a
 *   session's lock doesn't belong to the job: to be confirmed for
 *   production's DATABASE_URL at go-live.
 * - **If the connection is lost during a run** the lock is gone with it,
 *   and another run could start. Nothing can take it back, so the run says
 *   so afterwards (`lost`), in a line marked `[alert]`. The settle job's
 *   own guards stand on their own: what it sets aside of the day is counted
 *   in the database, and what it sends is safe to send again.
 * - **Dry runs and reports take no lock:** they change nothing.
 */

/** The exit code of a job that found its lock taken and did nothing. */
export const JOB_LOCK_HELD_EXIT_CODE = 3;

export type JobLock = {
  /** Gives the lock back and ends its connection. Never throws. */
  release(): Promise<void>;
  /** Whether the connection was lost while the lock was held: it wasn't held to the end. */
  lost(): boolean;
};

/** The name a job's lock is taken under. */
const lockName = (job: string) => `bench-job:${job}`;

/**
 * Takes the lock of `job`, or answers null where another run holds it.
 * Rejects where the database can't be asked: the run then doesn't start.
 */
export async function takeJobLock(
  job: string,
  options: {
    /** Default: the server's DATABASE_URL. */
    databaseUrl?: string;
  } = {}
): Promise<JobLock | null> {
  let released = false;
  let lost = false;
  const sql = postgres(options.databaseUrl ?? serverEnv.DATABASE_URL, {
    // One connection, kept for as long as the lock is.
    max: 1,
    max_lifetime: 0,
    idle_timeout: 0,
    connect_timeout: 10,
    onnotice: () => {},
    onclose: () => {
      if (!released) lost = true;
    },
  });
  const end = async () => {
    released = true;
    await sql.end({ timeout: 5 }).catch(() => {});
  };
  try {
    const [row] = await sql<{ taken: boolean }[]>`
      select pg_try_advisory_lock(hashtextextended(${lockName(job)}, 0)) as taken`;
    if (!row?.taken) {
      await end();
      return null;
    }
  } catch (error) {
    await end();
    throw error;
  }
  return {
    async release() {
      if (released) return;
      // Ending the session gives the lock back whether this succeeds or not.
      if (!lost)
        await sql`select pg_advisory_unlock(hashtextextended(${lockName(job)}, 0))`.catch(
          () => {}
        );
      await end();
    },
    lost: () => lost,
  };
}

/**
 * Runs `run` while holding the lock of `job`. `ran: false` where another
 * run holds it: nothing is run. `lockLost` says the lock's connection was
 * lost during the run (see above).
 */
export async function withJobLock<T>(
  job: string,
  run: () => Promise<T>,
  options: { databaseUrl?: string } = {}
): Promise<{ ran: true; result: T; lockLost: boolean } | { ran: false }> {
  const lock = await takeJobLock(job, options);
  if (!lock) return { ran: false };
  try {
    const result = await run();
    return { ran: true, result, lockLost: lock.lost() };
  } finally {
    await lock.release();
  }
}

/**
 * A job's run under its lock, as its script ends: the run's own exit code;
 * `JOB_LOCK_HELD_EXIT_CODE`, with one plain line, where another run holds
 * the lock; and one line marked `[alert]` where the lock was lost while the
 * run went on. `job` is the job's name as its lines begin (`settle-sales`).
 * Rejects where the lock can't be asked for, or the run rejects.
 */
export async function runLocked(
  job: string,
  run: () => Promise<number>,
  options: {
    databaseUrl?: string;
    /** Default: the console. */
    print?: { log(line: string): void; error(line: string): void };
  } = {}
): Promise<number> {
  const print = options.print ?? console;
  const locked = await withJobLock(job, run, options);
  if (!locked.ran) {
    print.log(`[${job}] another run holds the job's lock: nothing done`);
    return JOB_LOCK_HELD_EXIT_CODE;
  }
  if (locked.lockLost)
    print.error(
      `[${job}] [alert] the job's lock was lost during the run (its database connection closed): another run may have started beside it`
    );
  return locked.result;
}
