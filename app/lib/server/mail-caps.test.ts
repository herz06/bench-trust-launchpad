/**
 * mail-caps.ts against a real Postgres, in its own database
 * (bench_test_mail_caps), created and dropped here, as the app's own role
 * (bench_app): each kind's daily cap, counted for every server together
 * (the verification round's N-06). Needs a superuser URL, and skips
 * without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres \
 *     bun test --conditions=react-server ./app/lib/server/mail-caps.test.ts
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
import { createMailCaps } from "./mail-caps";
import { DEFAULT_MAIL_DAILY_CAPS } from "./mail-kinds";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_mail_caps";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

/** A database nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  }
) as Database;

describe("what is answered without a database", () => {
  test("nothing asked, nothing taken: a cap of 0, or no mail", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, closing_soon: 0 },
      untouchable
    );
    expect(await caps.take("closing_soon", 5)).toBe(0);
    expect(await caps.take("code", 0)).toBe(0);
  });
});

run("each kind's daily cap, in the database", () => {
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
    // Several connections, each switched to the app's role, so that counts
    // made at once really are at once.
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
    await owner`truncate table mail_day_counts`;
  });

  const counted = async () =>
    (
      await owner`select kind, sent, day = (now() at time zone 'utc')::date as today from mail_day_counts order by kind`
    ).map((row) => [row.kind, row.sent, row.today]);

  test("the counts are the app's role's own", async () => {
    const [{ who }] = await app`select current_user as who`;
    expect(who).toBe("bench_app");
  });

  test("counts as many as the day's cap has room for, kind by kind, and no more", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, code: 3, closing_soon: 5 },
      appDb
    );
    expect(await caps.take("code", 1)).toBe(1);
    expect(await caps.take("code", 1)).toBe(1);
    expect(await caps.take("code", 5)).toBe(1);
    expect(await caps.take("code", 1)).toBe(0);
    expect(await caps.take("closing_soon", 4)).toBe(4);
    expect(await caps.take("closing_soon", 4)).toBe(1);
    expect(await counted()).toEqual([
      ["closing_soon", 5, true],
      ["code", 3, true],
    ]);
  });

  test("many servers at once never take more than the cap together", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, notice: 7 },
      appDb
    );
    const taken = await Promise.all(
      Array.from({ length: 24 }, () => caps.take("notice", 1))
    );
    expect(taken.reduce((sum, one) => sum + one, 0)).toBe(7);
    expect(await counted()).toEqual([["notice", 7, true]]);
  });

  test("a day is a UTC day by the database's clock: yesterday's count leaves today's room", async () => {
    await owner`insert into mail_day_counts (day, kind, sent)
      values (((now() at time zone 'utc')::date - 1), 'recovery_code', 2)`;
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, recovery_code: 2 },
      appDb
    );
    // The app's own connection in another time zone: the day is UTC's all the same.
    await app`set time zone 'Pacific/Kiritimati'`;
    try {
      expect(await caps.take("recovery_code", 2)).toBe(2);
    } finally {
      await app`reset time zone`;
    }
    const rows = await owner`
      select day = (now() at time zone 'utc')::date as today, sent
      from mail_day_counts where kind = 'recovery_code' order by day`;
    expect(rows.map((row) => [row.today, row.sent])).toEqual([
      [false, 2],
      [true, 2],
    ]);
  });
});
