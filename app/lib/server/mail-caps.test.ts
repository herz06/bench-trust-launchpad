/**
 * mail-caps.ts against a real Postgres, in its own database
 * (bench_test_mail_caps), created and dropped here, as the app's own role
 * (bench_app): each kind's daily cap, and each security kind's share of it
 * per address, counted for every server together (the verification round's
 * N-06; the follow-up round's 05-2, 02-4, 05-1 and 01-7). Needs a superuser
 * URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres \
 *     bun test --conditions=react-server ./app/lib/server/mail-caps.test.ts
 */
import { hkdfSync } from "node:crypto";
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
import { TEST_WALLET_ENCRYPTION_KEY } from "./test-env";
import type { Database } from "./db";
import { addressScope, createMailCaps, mailShareKey } from "./mail-caps";
import { DEFAULT_MAIL_DAILY_CAPS, MAIL_ADDRESS_SHARES } from "./mail-kinds";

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

/** The key the tests' address rows are made under. */
const KEY = Buffer.alloc(32, 9);

describe("what is answered without a database", () => {
  test("nothing asked, nothing taken: a cap of 0, or no mail", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, closing_soon: 0 },
      untouchable
    );
    expect(await caps.take("closing_soon", 5)).toBe(0);
    expect(await caps.take("code", 0)).toBe(0);
  });

  test("a security kind with a cap of 0, or a share of 0, sends nothing and asks nothing", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, code: 0 },
      untouchable,
      { shares: { ...MAIL_ADDRESS_SHARES, notice: 0 }, key: () => KEY }
    );
    expect(await caps.takeFor("code", "lena@mail.example")).toBe("cap");
    expect(await caps.takeFor("notice", "lena@mail.example")).toBe("share");
  });
});

describe("an address's row (the follow-up round's 05-2)", () => {
  test("its scope: a keyed hash of the address, the same in any case or with spaces around it, never the address", () => {
    const scope = addressScope("Lena@Mail.Example", KEY);
    expect(scope).toMatch(/^a\.[A-Za-z0-9_-]{43}$/);
    expect(addressScope("  lena@mail.example ", KEY)).toBe(scope);
    expect(scope.toLowerCase()).not.toContain("lena");
    expect(scope.toLowerCase()).not.toContain("mail.example");
    // Another address, or another key: another row.
    expect(addressScope("mia@mail.example", KEY)).not.toBe(scope);
    expect(addressScope("lena@mail.example", Buffer.alloc(32, 8))).not.toBe(
      scope
    );
  });

  test("its key: derived from WALLET_ENCRYPTION_KEY under a label of its own; none without it", () => {
    expect(mailShareKey()).toEqual(
      Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.from(TEST_WALLET_ENCRYPTION_KEY, "base64"),
          Buffer.alloc(0),
          "bench-mail-share-v1",
          32
        )
      )
    );
    expect(mailShareKey()).not.toEqual(
      Buffer.from(TEST_WALLET_ENCRYPTION_KEY, "base64")
    );
    expect(() => mailShareKey("")).toThrow("WALLET_ENCRYPTION_KEY is not set");
  });
});

run("each kind's daily cap, and each address's share, in the database", () => {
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

  /** Today's rows: kind, scope ("all", or an address's row as "address"), count. */
  const counted = async () =>
    (
      await owner`select kind, scope, sent, day = (now() at time zone 'utc')::date as today
        from mail_day_counts order by kind, scope = 'all' desc, sent desc`
    ).map((row) => [
      row.kind,
      row.scope === "all" ? "all" : "address",
      row.sent,
      row.today,
    ]);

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
      ["closing_soon", "all", 5, true],
      ["code", "all", 3, true],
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
    expect(await counted()).toEqual([["notice", "all", 7, true]]);
  });

  test("a day is a UTC day by the database's clock: yesterday's count leaves today's room", async () => {
    await owner`insert into mail_day_counts (day, kind, scope, sent)
      values (((now() at time zone 'utc')::date - 1), 'recovery_code', 'all', 2)`;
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

  test("one address can't take more than its share of a kind's day; other addresses still get theirs (the follow-up round's 05-2)", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, replacement: 200 },
      appDb,
      { shares: { ...MAIL_ADDRESS_SHARES, replacement: 2 }, key: () => KEY }
    );
    const lena = "lena@mail.example";
    expect(await caps.takeFor("replacement", lena)).toBe("ok");
    expect(await caps.takeFor("replacement", lena)).toBe("ok");
    // Her share is used up, in any case of her address.
    expect(await caps.takeFor("replacement", lena)).toBe("share");
    expect(await caps.takeFor("replacement", " LENA@mail.example")).toBe(
      "share"
    );
    // Everyone else's room is untouched by it.
    expect(await caps.takeFor("replacement", "mia@mail.example")).toBe("ok");
    expect(await caps.takeFor("replacement", "noa@mail.example")).toBe("ok");
    expect(await counted()).toEqual([
      ["replacement", "all", 4, true],
      ["replacement", "address", 2, true],
      ["replacement", "address", 1, true],
      ["replacement", "address", 1, true],
    ]);
  });

  test("the defaults: an address gets 5 codes, 3 lost-passkey codes, 5 replacement mails and 10 notices a day", async () => {
    const caps = createMailCaps(DEFAULT_MAIL_DAILY_CAPS, appDb, {
      key: () => KEY,
    });
    for (const [kind, share] of [
      ["code", 5],
      ["recovery_code", 3],
      ["replacement", 5],
      ["notice", 10],
    ] as const) {
      const verdicts = [];
      for (let n = 0; n <= share; n++)
        verdicts.push(await caps.takeFor(kind, "lena@mail.example"));
      expect(verdicts).toEqual([
        ...Array.from({ length: share }, () => "ok"),
        "share",
      ]);
    }
  });

  test("the kinds stay apart: codes asked for an address, by anyone, take nothing from its lost-passkey codes or its notices", async () => {
    const caps = createMailCaps(DEFAULT_MAIL_DAILY_CAPS, appDb, {
      shares: { code: 1, recovery_code: 1, replacement: 1, notice: 1 },
      key: () => KEY,
    });
    const lena = "lena@mail.example";
    expect(await caps.takeFor("code", lena)).toBe("ok");
    expect(await caps.takeFor("code", lena)).toBe("share");
    expect(await caps.takeFor("recovery_code", lena)).toBe("ok");
    expect(await caps.takeFor("notice", lena)).toBe("ok");
    expect(await caps.takeFor("replacement", lena)).toBe("ok");
  });

  test("the kind's cap still holds for everyone: past it no address gets one, and no address's row is written", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, notice: 3 },
      appDb,
      { shares: { ...MAIL_ADDRESS_SHARES, notice: 2 }, key: () => KEY }
    );
    expect(await caps.takeFor("notice", "a@mail.example")).toBe("ok");
    expect(await caps.takeFor("notice", "a@mail.example")).toBe("ok");
    expect(await caps.takeFor("notice", "b@mail.example")).toBe("ok");
    expect(await caps.takeFor("notice", "c@mail.example")).toBe("cap");
    expect(await caps.takeFor("notice", "a@mail.example")).toBe("cap");
    // Many at once count against the same total (`take`, for many mails).
    expect(await caps.take("notice", 1)).toBe(0);
    expect(await counted()).toEqual([
      ["notice", "all", 3, true],
      ["notice", "address", 2, true],
      ["notice", "address", 1, true],
    ]);
  });

  test("many servers at once never give one address more than its share, nor everyone more than the cap", async () => {
    const caps = createMailCaps(
      { ...DEFAULT_MAIL_DAILY_CAPS, code: 9 },
      appDb,
      { shares: { ...MAIL_ADDRESS_SHARES, code: 4 }, key: () => KEY }
    );
    const one = await Promise.all(
      Array.from({ length: 24 }, () =>
        caps.takeFor("code", "lena@mail.example")
      )
    );
    expect(one.filter((verdict) => verdict === "ok")).toHaveLength(4);
    expect(one.filter((verdict) => verdict === "share")).toHaveLength(20);
    const many = await Promise.all(
      Array.from({ length: 24 }, (_, n) =>
        caps.takeFor("code", `member${n}@mail.example`)
      )
    );
    expect(many.filter((verdict) => verdict === "ok")).toHaveLength(5);
    expect(many.filter((verdict) => verdict === "cap")).toHaveLength(19);
    const [{ sent }] = await owner`
      select sent from mail_day_counts where kind = 'code' and scope = 'all'`;
    expect(sent).toBe(9);
  });

  test("no address is stored: an address's row holds its keyed hash", async () => {
    const caps = createMailCaps(DEFAULT_MAIL_DAILY_CAPS, appDb, {
      key: () => KEY,
    });
    await caps.takeFor("notice", "Lena@Mail.Example");
    // Sorted here, not by the database, whose order of text follows its
    // collation (Postgres 17 in CI sorts "all" before "a.…").
    const rows = await owner`select scope from mail_day_counts`;
    expect(rows.map((row) => row.scope).sort()).toEqual([
      addressScope("lena@mail.example", KEY),
      "all",
    ]);
    const all = JSON.stringify(await owner`select * from mail_day_counts`);
    expect(all.toLowerCase()).not.toContain("lena");
    expect(all.toLowerCase()).not.toContain("mail.example");
  });

  test("an address's rows older than a week are deleted; the kinds' own rows are kept", async () => {
    await owner`insert into mail_day_counts (day, kind, scope, sent) values
      (((now() at time zone 'utc')::date - 8), 'code', 'a.old', 3),
      (((now() at time zone 'utc')::date - 7), 'code', 'a.week', 3),
      (((now() at time zone 'utc')::date - 8), 'code', 'all', 9)`;
    const caps = createMailCaps(DEFAULT_MAIL_DAILY_CAPS, appDb, {
      key: () => KEY,
    });
    expect(await caps.takeFor("code", "lena@mail.example")).toBe("ok");
    // The deletion runs beside the count, once a day per process.
    // Sorted here, not by the database (its collation decides its order).
    const scopes = async () =>
      (
        await owner`select scope from mail_day_counts where day < (now() at time zone 'utc')::date`
      )
        .map((row) => row.scope)
        .sort();
    for (let wait = 0; wait < 50 && (await scopes()).includes("a.old"); wait++)
      await new Promise((done) => setTimeout(done, 20));
    expect(await scopes()).toEqual(["a.week", "all"]);
  });
});
