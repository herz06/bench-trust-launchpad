/**
 * session.ts against a real Postgres, as the app's role (bench_app), in its
 * own database (bench_test_sessions), created and dropped here: keyed
 * session ids (the second review's H-31), the sessions stored before them
 * (migration 0018's `unkeyed_sessions`), and a barred member. Needs a
 * superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import { sessions, users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import type { Database } from "./db";
import {
  deleteSession,
  findSessionUser,
  insertSession,
  sessionIdOf,
  unkeyedSessionIdOf,
} from "./session";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_sessions";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

const DAY = 24 * 60 * 60 * 1000;
const sha256 = (token: string) =>
  createHash("sha256").update(token).digest("hex");

run("Bench sessions against Postgres", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let ownerDb: Database;
  /** Connections of the app's role: one, and four more for requests at once. */
  let appDb: Database;
  const crowd: Database[] = [];
  const clients: postgres.Sql[] = [];
  let member: string;

  async function appDatabase(url: string): Promise<Database> {
    const client = postgres(url, { max: 1, onnotice: () => {} });
    await client`set role bench_app`;
    clients.push(client);
    return drizzle(client);
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    ownerDb = drizzle(owner);
    await migrate(ownerDb, { migrationsFolder: MIGRATIONS });
    appDb = await appDatabase(url.toString());
    for (let i = 0; i < 4; i++) crowd.push(await appDatabase(url.toString()));
  }, 60_000);

  afterAll(async () => {
    for (const client of clients) await client.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    await owner`delete from sessions`;
    await owner`delete from users`;
    [{ id: member }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-lena', 'lena') returning id`;
  });

  /**
   * A session as phase 1 and phase 2 stored them before keyed ids: its
   * token's SHA-256, and (`listed`) on migration 0018's list, as every
   * session there when it ran is.
   */
  async function sessionFromBefore(
    options: { listed?: boolean; expiresAt?: Date } = {}
  ) {
    const token = `token-${Math.random().toString(36).slice(2)}`;
    const expiresAt = options.expiresAt ?? new Date(Date.now() + DAY);
    const createdAt = new Date("2026-11-20T08:00:00.000Z");
    await owner`
      insert into sessions (id, user_id, expires_at, created_at)
      values (${sha256(token)}, ${member}, ${expiresAt.toISOString()}, ${createdAt.toISOString()})`;
    if (options.listed ?? true)
      await owner`insert into unkeyed_sessions (id) values (${sha256(token)})`;
    return { token, expiresAt, createdAt };
  }

  const ids = async () =>
    (await owner`select id from sessions order by id`).map((row) => row.id);
  const listed = async () =>
    (await owner`select id from unkeyed_sessions`).map((row) => row.id);

  test("a new session's id is its token's keyed hash: the row holds neither the token nor its SHA-256", async () => {
    const token = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    expect(await ids()).toEqual([sessionIdOf(token)]);
    expect(sessionIdOf(token)).toStartWith("k1.");
    expect(sessionIdOf(token)).not.toContain(sha256(token));
    expect(sessionIdOf(token)).not.toContain(token);
    expect(unkeyedSessionIdOf(token)).toBe(sha256(token));
    expect((await findSessionUser(token, appDb))?.id).toBe(member);
  });

  test("a row written into the database without the key opens no session", async () => {
    // As whoever got the app's database password: rows for tokens of their own.
    for (const [token, id] of [
      ["planted-1", sha256("planted-1")],
      ["planted-2", "planted-2"],
      ["planted-3", `k1.${"A".repeat(43)}`],
    ]) {
      await appDb
        .insert(sessions)
        .values({ id, userId: member, expiresAt: new Date(Date.now() + DAY) });
      expect(await findSessionUser(token, appDb)).toBeNull();
    }
    // The list of sessions from before takes nothing from the app's role.
    await expect(
      clients[0]`insert into unkeyed_sessions (id) values (${sha256("planted-1")})`.then(
        () => "written"
      )
    ).rejects.toThrow("permission denied");
  });

  test("a session from before keyed ids works, and is stored again under its keyed id, with its member, expiry and start", async () => {
    const before = await sessionFromBefore();
    expect((await findSessionUser(before.token, appDb))?.id).toBe(member);
    expect(await ids()).toEqual([sessionIdOf(before.token)]);
    expect(await listed()).toEqual([]);
    const [row] = await ownerDb
      .select()
      .from(sessions)
      .where(eq(sessions.id, sessionIdOf(before.token)));
    expect(row.userId).toBe(member);
    expect(row.expiresAt.getTime()).toBe(before.expiresAt.getTime());
    expect(row.createdAt.getTime()).toBe(before.createdAt.getTime());
    // From then on it is a keyed session like any other.
    expect((await findSessionUser(before.token, appDb))?.id).toBe(member);
    expect(await ids()).toEqual([sessionIdOf(before.token)]);
  });

  test("first uses at once move it once, and each of them finds the member", async () => {
    const before = await sessionFromBefore();
    const found = await Promise.all(
      [appDb, ...crowd].map((database) =>
        findSessionUser(before.token, database)
      )
    );
    expect(found.map((user) => user?.id)).toEqual(Array(5).fill(member));
    expect(await ids()).toEqual([sessionIdOf(before.token)]);
    expect(await listed()).toEqual([]);
  });

  test("an old-form session that 0018 didn't list opens nothing, and stays as it was", async () => {
    // Phase 1 still writes these until phase 2 replaces it: they don't carry over.
    const unlisted = await sessionFromBefore({ listed: false });
    expect(await findSessionUser(unlisted.token, appDb)).toBeNull();
    expect(await ids()).toEqual([sha256(unlisted.token)]);
  });

  test("an expired session from before finds nobody and isn't moved", async () => {
    const expired = await sessionFromBefore({
      expiresAt: new Date(Date.now() - 1_000),
    });
    expect(await findSessionUser(expired.token, appDb)).toBeNull();
    expect(await ids()).toEqual([sha256(expired.token)]);
  });

  test("signing out ends a session in either form, and leaves nothing behind", async () => {
    const before = await sessionFromBefore();
    await deleteSession(before.token, appDb);
    expect(await ids()).toEqual([]);
    expect(await listed()).toEqual([]);
    expect(await findSessionUser(before.token, appDb)).toBeNull();
    const keyed = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    await deleteSession(keyed, appDb);
    expect(await ids()).toEqual([]);
  });

  test("a barred member's sessions count for nothing, keyed or from before, until the bar is lifted", async () => {
    const keyed = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    const before = await sessionFromBefore();
    await ownerDb
      .update(users)
      .set({ barredAt: new Date() })
      .where(eq(users.id, member));
    expect(await findSessionUser(keyed, appDb)).toBeNull();
    expect(await findSessionUser(before.token, appDb)).toBeNull();
    await ownerDb
      .update(users)
      .set({ barredAt: null })
      .where(eq(users.id, member));
    expect((await findSessionUser(keyed, appDb))?.id).toBe(member);
    expect((await findSessionUser(before.token, appDb))?.id).toBe(member);
  });

  test("a cookie that can't be a token names no session", async () => {
    for (const token of [undefined, "", "x".repeat(201)])
      expect(await findSessionUser(token, appDb)).toBeNull();
  });
});
