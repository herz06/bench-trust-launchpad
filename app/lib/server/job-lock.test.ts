/**
 * job-lock.ts against a real Postgres, in its own database
 * (bench_test_job_lock), created and dropped here. The locks are taken as
 * the app's own role (bench_app), as a job takes them in production.
 * Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import "./test-env";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import {
  JOB_LOCK_HELD_EXIT_CODE,
  runLocked,
  takeJobLock,
  withJobLock,
} from "./job-lock";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_job_lock";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("a job's lock: one run at a time", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  /** The database as the app's role connects to it. */
  let databaseUrl: string;

  /** How many advisory locks this database holds now. */
  const held = async () =>
    (
      await owner`
        select 1 from pg_locks lock
        where lock.locktype = 'advisory' and lock.granted
          and lock.database = (select oid from pg_database where datname = current_database())`
    ).length;

  /** How many connections this database has now: the tests' own one, and one for every lock held. */
  const connectionsNow = async () =>
    (
      await owner`
        select 1 from pg_stat_activity
        where datname = current_database() and backend_type = 'client backend'`
    ).length;
  /**
   * The same, once it is `expected`, or what it still is two seconds on: a
   * connection that was closed is gone from the server a moment later, not
   * at once, so a count taken right after a close can still include it.
   */
  const connections = async (expected: number) => {
    let count = await connectionsNow();
    for (let tries = 0; tries < 200 && count !== expected; tries++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      count = await connectionsNow();
    }
    return count;
  };

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    // The migrations make the app's role (bench_app).
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    // Every connection from this URL starts as that role (a start-up
    // parameter, like `set role` on a connection of the tests' own).
    url.searchParams.set("role", "bench_app");
    databaseUrl = url.toString();
  }, 60_000);

  afterAll(async () => {
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("the lock's connection is one, and is never ended for its age or for being idle: a run can take an hour", () => {
    // What a test can't wait for (the client's own default ends a
    // connection after 30 to 60 minutes): held as the options it is made with.
    const source = readFileSync(
      fileURLToPath(new URL("./job-lock.ts", import.meta.url)),
      "utf8"
    ).replace(/\s+/g, " ");
    expect(source).toContain(
      "max: 1, max_lifetime: 0, idle_timeout: 0, connect_timeout: 10,"
    );
  });

  test("a job that finds its lock taken ends with a code of its own", () => {
    // 0 is a run that went through, 1 one that failed, 2 a usage error.
    expect(JOB_LOCK_HELD_EXIT_CODE).toBe(3);
  });

  test("the first run takes the lock, as the app's role; a second finds it taken until the first gives it back", async () => {
    // What a connection from this URL is: the app's role, no superuser.
    const probe = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    const [who] = await probe`
      select current_user as role,
        (select rolsuper from pg_roles where rolname = current_user) as super`;
    await probe.end();
    expect(who).toEqual({ role: "bench_app", super: false });

    expect(await connections(1)).toBe(1);
    const first = await takeJobLock("settle-sales", { databaseUrl });
    expect(first).not.toBeNull();
    expect(await held()).toBe(1);
    expect(await connections(2)).toBe(2);
    expect(await takeJobLock("settle-sales", { databaseUrl })).toBeNull();
    // The refused try left no lock and no connection of its own.
    expect(await held()).toBe(1);
    expect(await connections(2)).toBe(2);
    expect(first!.lost()).toBe(false);
    await first!.release();
    expect(await held()).toBe(0);
    // Given back means its connection is ended too: nothing of a run stays behind.
    expect(await connections(1)).toBe(1);
    const second = await takeJobLock("settle-sales", { databaseUrl });
    expect(second).not.toBeNull();
    // Giving it back twice is giving it back.
    await second!.release();
    await second!.release();
    expect(await held()).toBe(0);
    expect(await connections(1)).toBe(1);
  });

  test("each job has a lock of its own", async () => {
    const settle = await takeJobLock("settle-sales", { databaseUrl });
    const index = await takeJobLock("index-tokens", { databaseUrl });
    expect(settle && index).not.toBeNull();
    expect(await held()).toBe(2);
    expect(await takeJobLock("index-tokens", { databaseUrl })).toBeNull();
    await settle!.release();
    await index!.release();
  });

  test("withJobLock runs one at a time: a second beside it runs nothing; the lock goes back when the run ends, or throws", async () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    const runs: string[] = [];
    const first = withJobLock(
      "open-tokens",
      async () => {
        runs.push("first");
        await until;
        return 7;
      },
      { databaseUrl }
    );
    try {
      // Until the first holds it.
      for (let tries = 0; tries < 500 && (await held()) === 0; tries++)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(
        await withJobLock(
          "open-tokens",
          async () => {
            runs.push("second");
          },
          { databaseUrl }
        )
      ).toEqual({ ran: false });
    } finally {
      // Whatever happened above, the first run ends: left running, it would hold its lock for every test after this one.
      release();
    }
    expect(await first).toEqual({ ran: true, result: 7, lockLost: false });
    expect(runs).toEqual(["first"]);
    expect(await held()).toBe(0);

    await expect(
      withJobLock(
        "open-tokens",
        async () => {
          throw new Error("the run failed");
        },
        { databaseUrl }
      )
    ).rejects.toThrow("the run failed");
    expect(await held()).toBe(0);
    expect(
      await withJobLock("open-tokens", async () => "after", { databaseUrl })
    ).toEqual({ ran: true, result: "after", lockLost: false });
  });

  test("a run whose connection is ended from outside has lost its lock, and says so; the next run takes it", async () => {
    const lock = await takeJobLock("index-holders", { databaseUrl });
    expect(lock).not.toBeNull();
    // As a database restart or a dropped connection would: the session ends.
    await owner`
      select pg_terminate_backend(lock.pid)
      from pg_locks lock
      where lock.locktype = 'advisory' and lock.granted
        and lock.database = (select oid from pg_database where datname = current_database())`;
    for (let tries = 0; tries < 500 && !lock!.lost(); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(lock!.lost()).toBe(true);
    expect(await held()).toBe(0);
    const next = await takeJobLock("index-holders", { databaseUrl });
    expect(next).not.toBeNull();
    // The first run's release, late, doesn't take the second run's lock away.
    await lock!.release();
    expect(await held()).toBe(1);
    await next!.release();
  });

  test("runLocked, as a job's script ends: the run's own code; 3 and one plain line where another run holds the lock; a line marked [alert] where the lock was lost", async () => {
    const lines: string[] = [];
    const print = {
      log: (line: string) => lines.push(`log: ${line}`),
      error: (line: string) => lines.push(`error: ${line}`),
    };
    for (const code of [0, 1])
      expect(
        await runLocked("settle-sales", async () => code, {
          databaseUrl,
          print,
        })
      ).toBe(code);
    expect(lines).toEqual([]);

    const holder = await takeJobLock("settle-sales", { databaseUrl });
    let ran = false;
    expect(
      await runLocked(
        "settle-sales",
        async () => {
          ran = true;
          return 0;
        },
        { databaseUrl, print }
      )
    ).toBe(JOB_LOCK_HELD_EXIT_CODE);
    expect(ran).toBe(false);
    expect(lines).toEqual([
      "log: [settle-sales] another run holds the job's lock: nothing done",
    ]);
    await holder!.release();

    lines.length = 0;
    expect(
      await runLocked(
        "settle-sales",
        async () => {
          // The run's lock connection is ended under it.
          await owner`
            select pg_terminate_backend(lock.pid)
            from pg_locks lock
            where lock.locktype = 'advisory' and lock.granted
              and lock.database = (select oid from pg_database where datname = current_database())`;
          for (let tries = 0; tries < 500 && (await held()) > 0; tries++)
            await new Promise((resolve) => setTimeout(resolve, 10));
          await new Promise((resolve) => setTimeout(resolve, 100));
          return 0;
        },
        { databaseUrl, print }
      )
    ).toBe(0);
    expect(lines).toEqual([
      "error: [settle-sales] [alert] the job's lock was lost during the run (its database connection closed): another run may have started beside it",
    ]);
    expect(await held()).toBe(0);
  });

  test("a database that can't be asked: the run doesn't start", async () => {
    const unreachable = new URL(databaseUrl);
    unreachable.password = "not-the-password";
    await expect(
      takeJobLock("settle-sales", { databaseUrl: unreachable.toString() })
    ).rejects.toThrow();
    expect(await held()).toBe(0);
  });
});
