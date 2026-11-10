/**
 * pending-closes.ts: the same rules in memory (every OS) and against a real
 * Postgres as the app's role, in its own database
 * (bench_test_pending_closes_app), created and dropped here. The database
 * part needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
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
  createMemoryPendingCloseStore,
  createPendingCloseStore,
  type PendingCloseStore,
} from "./pending-closes";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_pending_closes_app";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);

const NONCE_A = "NonceAccountA1111111111111111111111111111111";
const NONCE_B = "NonceAccountB1111111111111111111111111111111";

/** The table's rules, whichever store keeps them. */
function rules(store: () => PendingCloseStore) {
  test("the first claim of a nonce account wins; a second is refused and changes nothing", async () => {
    expect(
      await store().claim({ nonceAccount: NONCE_A, transaction: "first" })
    ).toBe(true);
    expect(
      await store().claim({ nonceAccount: NONCE_A, transaction: "second" })
    ).toBe(false);
    // The very same close claimed twice is refused too: the row is there.
    expect(
      await store().claim({ nonceAccount: NONCE_A, transaction: "first" })
    ).toBe(false);
    expect(await store().find(NONCE_A)).toMatchObject({
      nonceAccount: NONCE_A,
      transaction: "first",
    });
    // Another nonce account is another claim.
    expect(
      await store().claim({ nonceAccount: NONCE_B, transaction: "second" })
    ).toBe(true);
  });

  test("a row holds the nonce account, the transaction and when it was made", async () => {
    const before = Date.now();
    await store().claim({ nonceAccount: NONCE_A, transaction: "first" });
    const row = await store().find(NONCE_A);
    expect(Object.keys(row!).sort()).toEqual([
      "createdAt",
      "nonceAccount",
      "transaction",
    ]);
    expect(row!.createdAt).toBeInstanceOf(Date);
    // The database's clock may differ a little from this process's.
    expect(Math.abs(row!.createdAt.getTime() - before)).toBeLessThan(60_000);
    expect(await store().find(NONCE_B)).toBeNull();
  });

  test("the list is every row, oldest first", async () => {
    expect(await store().list()).toEqual([]);
    await store().claim({ nonceAccount: NONCE_B, transaction: "older" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await store().claim({ nonceAccount: NONCE_A, transaction: "newer" });
    expect(
      (await store().list()).map((row) => [row.nonceAccount, row.transaction])
    ).toEqual([
      [NONCE_B, "older"],
      [NONCE_A, "newer"],
    ]);
  });

  test("a release removes the row only while it holds that transaction", async () => {
    await store().claim({ nonceAccount: NONCE_A, transaction: "first" });
    // Someone who read another transaction there removes nothing.
    expect(
      await store().release({ nonceAccount: NONCE_A, transaction: "second" })
    ).toBe(false);
    expect(
      await store().release({ nonceAccount: NONCE_B, transaction: "first" })
    ).toBe(false);
    expect(await store().list()).toHaveLength(1);

    expect(
      await store().release({ nonceAccount: NONCE_A, transaction: "first" })
    ).toBe(true);
    expect(await store().find(NONCE_A)).toBeNull();
    expect(
      await store().release({ nonceAccount: NONCE_A, transaction: "first" })
    ).toBe(false);
  });

  test("a released nonce account can be claimed again, and a late release of the old claim leaves the new one", async () => {
    const old = { nonceAccount: NONCE_A, transaction: "first" };
    await store().claim(old);
    await store().release(old);
    expect(
      await store().claim({ nonceAccount: NONCE_A, transaction: "second" })
    ).toBe(true);
    expect(await store().release(old)).toBe(false);
    expect((await store().find(NONCE_A))?.transaction).toBe("second");
  });

  test("of many claims at once exactly one wins", async () => {
    const claims = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        store().claim({ nonceAccount: NONCE_A, transaction: `close ${i}` })
      )
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    const [row] = await store().list();
    expect(row.transaction).toBe(`close ${claims.indexOf(true)}`);
  });
}

describe("pending closes, in memory", () => {
  let store: PendingCloseStore;
  beforeEach(() => {
    store = createMemoryPendingCloseStore();
  });
  rules(() => store);

  test("its clock can be given", async () => {
    const at = new Date("2026-11-10T00:00:00Z");
    const fixed = createMemoryPendingCloseStore(() => at);
    await fixed.claim({ nonceAccount: NONCE_A, transaction: "first" });
    expect((await fixed.find(NONCE_A))?.createdAt).toEqual(at);
  });

  test("what it hands out is a copy: changing it changes no row", async () => {
    await store.claim({ nonceAccount: NONCE_A, transaction: "first" });
    (await store.find(NONCE_A))!.transaction = "changed";
    (await store.list())[0].transaction = "changed";
    expect((await store.find(NONCE_A))?.transaction).toBe("first");
  });
});

const run = ADMIN_URL ? describe : describe.skip;

run("pending closes, in the database, as the app's role", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let store: PendingCloseStore;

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

    // Several connections, each of them the app's role from its first
    // statement on: the store must work with exactly bench_app's rights.
    app = postgres(url.toString(), {
      max: 4,
      onnotice: () => {},
      connection: { role: "bench_app" },
    });
    const database: Database = drizzle(app);
    store = createPendingCloseStore(database);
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
    await owner`truncate table pending_closes`;
  });

  test("the store's connections run as bench_app, without superuser rights", async () => {
    const roles = await Promise.all(
      Array.from(
        { length: 8 },
        () =>
          app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`
      )
    );
    for (const [role] of roles)
      expect({ ...role }).toEqual({ name: "bench_app", superuser: false });
  });

  rules(() => store);

  test("the rows are the table's: what the store claims is what the database holds", async () => {
    await store.claim({ nonceAccount: NONCE_A, transaction: "first" });
    const rows = await owner`select * from pending_closes`;
    expect(rows.map((row) => Object.keys(row).sort())).toEqual([
      ["created_at", "nonce_account", "transaction"],
    ]);
    expect(rows[0].nonce_account).toBe(NONCE_A);
    expect(rows[0].transaction).toBe("first");
    // And the other way round.
    await owner`insert into pending_closes (nonce_account, transaction) values (${NONCE_B}, 'second')`;
    expect((await store.find(NONCE_B))?.transaction).toBe("second");
  });
});
