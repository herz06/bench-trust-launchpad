/**
 * payer-budget.ts against a real Postgres, in its own database
 * (bench_test_payer_budget), created and dropped here, as the app's own
 * role (bench_app): what Bench's payer may pay for members in a day, and
 * the settle job's ceiling for a day (the verification round's N-07).
 * Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres \
 *     bun test --conditions=react-server ./app/lib/server/payer-budget.test.ts
 */
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import {
  createJobDayCeiling,
  createPayerBudget,
  PAYER_ALERT_PREFIX,
} from "./payer-budget";
import { DEFAULT_PAYER_BUDGET } from "./payer-kinds";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_payer_budget";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

const MEMBER = "6b0f3c1e-0000-4000-8000-000000000001";
const OTHER = "6b0f3c1e-0000-4000-8000-000000000002";

run("what Bench's payer may pay in a day, in the database", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let appDb: Database;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    app = postgres(url.toString(), {
      max: 8,
      onnotice: () => {},
      connection: { options: "-c role=bench_app" },
    });
    appDb = drizzle(app) as unknown as Database;
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`truncate table payer_day_spend`;
  });

  /** The day's rows: kind, scope, lamports, and whether the day is today (UTC). */
  const rows = async () =>
    (
      await owner`select kind, scope, lamports::text as lamports,
        day = (now() at time zone 'utc')::date as today
        from payer_day_spend order by kind, scope`
    ).map((row) => [row.kind, row.scope, BigInt(row.lamports), row.today]);

  test("the counts are the app's role's own", async () => {
    const [{ who }] = await app`select current_user as who`;
    expect(who).toBe("bench_app");
  });

  test("a spend is counted for everyone and for the member, while both leave room", async () => {
    const lines: string[] = [];
    const budget = createPayerBudget(
      { ...DEFAULT_PAYER_BUDGET, deposit: { day: 100n, member: 40n } },
      appDb,
      (line) => lines.push(line)
    );
    expect(await budget.reserve("deposit", MEMBER, 25n)).toBe("ok");
    expect(await budget.reserve("deposit", MEMBER, 15n)).toBe("ok");
    // The member's 40 are used up: refused, and nothing counted anywhere.
    expect(await budget.reserve("deposit", MEMBER, 1n)).toBe("over_member");
    expect(await budget.reserve("deposit", OTHER, 40n)).toBe("ok");
    expect(await rows()).toEqual([
      ["deposit", MEMBER, 40n, true],
      ["deposit", OTHER, 40n, true],
      ["deposit", "all", 80n, true],
    ]);
    expect(lines).toEqual([
      "[payer-budget] a member's day is used up: deposit",
    ]);
  });

  test("past the day's total, nobody's is paid: said as an alert; another kind has its own", async () => {
    const lines: string[] = [];
    const budget = createPayerBudget(
      {
        ...DEFAULT_PAYER_BUDGET,
        fee_claim: { day: 30n, member: 30n },
        token_opening: { day: 10n, member: 10n },
      },
      appDb,
      (line) => lines.push(line)
    );
    expect(await budget.reserve("fee_claim", MEMBER, 20n)).toBe("ok");
    expect(await budget.reserve("fee_claim", OTHER, 20n)).toBe("over_day");
    expect(await budget.reserve("fee_claim", OTHER, 10n)).toBe("ok");
    expect(await budget.reserve("token_opening", OTHER, 10n)).toBe("ok");
    expect(lines).toEqual([
      `${PAYER_ALERT_PREFIX} the day's total is reached: fee_claim; nothing more of it is paid until the day is over (UTC)`,
    ]);
    for (const line of lines) {
      expect(line).not.toContain(MEMBER);
      expect(line).not.toContain(OTHER);
    }
  });

  test("many servers at once never pay more than the day's total together", async () => {
    const budget = createPayerBudget(
      { ...DEFAULT_PAYER_BUDGET, deposit: { day: 50n, member: 50n } },
      appDb,
      () => {}
    );
    const members = Array.from(
      { length: 24 },
      (_, i) => `6b0f3c1e-0000-4000-8000-${String(i).padStart(12, "0")}`
    );
    const paid = await Promise.all(
      members.map((member) => budget.reserve("deposit", member, 10n))
    );
    expect(paid.filter((verdict) => verdict === "ok")).toHaveLength(5);
    const [{ lamports }] =
      await owner`select lamports::text as lamports from payer_day_spend where scope = 'all'`;
    expect(BigInt(lamports)).toBe(50n);
  });

  test("days older than a week go; a week's stay", async () => {
    await owner`insert into payer_day_spend (day, kind, scope, lamports) values
      (((now() at time zone 'utc')::date - 8), 'deposit', 'all', 5),
      (((now() at time zone 'utc')::date - 7), 'deposit', 'all', 6)`;
    const budget = createPayerBudget(DEFAULT_PAYER_BUDGET, appDb, () => {});
    await budget.reserve("deposit", MEMBER, 1n);
    // The deletion runs beside the answer.
    await new Promise((resolve) => setTimeout(resolve, 200));
    const left =
      await owner`select ((now() at time zone 'utc')::date - day) as age from payer_day_spend order by day`;
    expect(left.map((row) => Number(row.age))).toEqual([7, 0, 0]);
  });
});

run("the settle job's ceiling for a day, in the database", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let appDb: Database;
  const NAME = `${DATABASE_NAME}_job`;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await migrate(drizzle(owner), { migrationsFolder: MIGRATIONS });
    app = postgres(url.toString(), {
      max: 8,
      onnotice: () => {},
      connection: { options: "-c role=bench_app" },
    });
    appDb = drizzle(app) as unknown as Database;
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`truncate table payer_day_spend`;
  });

  const counted = async () => {
    const [row] =
      await owner`select lamports::text as lamports from payer_day_spend where kind = 'settle_job' and scope = 'job'`;
    return row ? BigInt(row.lamports) : null;
  };

  test("a run sets aside its --max-sol while the day has room, then what is left, then nothing", async () => {
    const day = createJobDayCeiling(5_000n, appDb);
    const first = await day.setAside(2_000n);
    expect(first.granted).toBe(2_000n);
    expect(first.ceiling).toBe(5_000n);
    expect(first.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect((await day.setAside(2_000n)).granted).toBe(2_000n);
    expect((await day.setAside(2_000n)).granted).toBe(1_000n);
    expect((await day.setAside(2_000n)).granted).toBe(0n);
    expect(await counted()).toBe(5_000n);
  });

  test("what a run didn't count goes back to the day it was set aside on", async () => {
    const day = createJobDayCeiling(5_000n, appDb);
    const run1 = await day.setAside(2_000n);
    await day.giveBack(run1.day, 1_500n);
    expect(await counted()).toBe(500n);
    // Another day's give-back changes nothing of today's.
    await day.giveBack("2000-01-01", 400n);
    expect(await counted()).toBe(500n);
    expect((await day.setAside(5_000n)).granted).toBe(4_500n);
  });

  test("runs at once never set aside more than the day's ceiling together", async () => {
    const day = createJobDayCeiling(7_000n, appDb);
    const set = await Promise.all(
      Array.from({ length: 12 }, () => day.setAside(2_000n))
    );
    expect(set.reduce((sum, one) => sum + one.granted, 0n)).toBe(7_000n);
    expect(await counted()).toBe(7_000n);
  });
});
