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
  endMemberSessions,
  endOtherSessions,
  findSessionUser,
  insertSession,
  replaceSessions,
  sessionEpochOf,
  sessionIdOf,
  sessionMacOf,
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
    // The epochs refuse deletes, for every role: cleared as a replica does. Test resets only.
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from session_epochs`;
    });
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

  /** A row of the `sessions` table as the app's role reads it: what a copy of it can take. */
  type Row = {
    id: string;
    user_id: string;
    expires_at: Date;
    mac: string | null;
  };
  const rowsOf = async (userId: string): Promise<Row[]> =>
    // Drizzle's client hands timestamps over as text.
    (
      await clients[0]<
        (Omit<Row, "expires_at"> & { expires_at: string })[]
      >`select id, user_id, expires_at, mac from sessions where user_id = ${userId}`
    ).map((row) => ({ ...row, expires_at: new Date(row.expires_at) }));
  /** As whoever has the app's database password: a row taken out, and one put in its place. */
  async function replaceRow(id: string, row: Omit<Row, "id">) {
    await clients[0]`delete from sessions where id = ${id}`;
    await clients[0]`
      insert into sessions (id, user_id, expires_at, mac)
      values (${id}, ${row.user_id}, ${row.expires_at.toISOString()}, ${row.mac})`;
  }

  test("a real keyed id copied onto another member's row opens no session: the row's MAC binds it to its member (the passkey review's finding 1)", async () => {
    // The writer signs up as an ordinary member and gets a session of their own.
    const [{ id: mallory }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-mallory', 'mallory') returning id`;
    const own = await insertSession(mallory, new Date(Date.now() + DAY), appDb);
    const lenas = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    expect((await findSessionUser(own, appDb))?.id).toBe(mallory);
    // As the app's role they read their own row's id, delete it, and insert it again as Lena's:
    // with their own MAC, with Lena's own session's MAC, and with none.
    const [mine] = await rowsOf(mallory);
    const [hers] = await rowsOf(member);
    for (const mac of [mine.mac, hers.mac, null]) {
      await replaceRow(mine.id, {
        user_id: member,
        expires_at: new Date(Date.now() + 30 * DAY),
        mac,
      });
      expect(await findSessionUser(own, appDb)).toBeNull();
    }
    // Lena's own session is hers alone, and the writer's row put back as it was is the writer's.
    expect((await findSessionUser(lenas, appDb))?.id).toBe(member);
    await replaceRow(mine.id, mine);
    expect((await findSessionUser(own, appDb))?.id).toBe(mallory);
  });

  test("an expiry extended the same way opens no session either: the MAC binds the row to its expiry", async () => {
    const token = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    const [row] = await rowsOf(member);
    expect(row.mac).toBe(sessionMacOf(row.id, member, row.expires_at, 0));
    for (const expiresAt of [
      new Date(Date.now() + 10 * 365 * DAY),
      new Date(row.expires_at.getTime() + 1),
      new Date(row.expires_at.getTime() - 1),
    ]) {
      await replaceRow(row.id, { ...row, expires_at: expiresAt });
      expect(await findSessionUser(token, appDb)).toBeNull();
    }
    await replaceRow(row.id, row);
    expect((await findSessionUser(token, appDb))?.id).toBe(member);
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
    // It got its MAC in the move: bound to its member and expiry from then on.
    expect(row.mac).toBe(
      sessionMacOf(sessionIdOf(before.token), member, before.expiresAt, 0)
    );
    // From then on it is a keyed session like any other.
    expect((await findSessionUser(before.token, appDb))?.id).toBe(member);
    expect(await ids()).toEqual([sessionIdOf(before.token)]);
    const [{ id: mallory }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-mallory', 'mallory') returning id`;
    const [moved] = await rowsOf(member);
    await replaceRow(moved.id, { ...moved, user_id: mallory });
    expect(await findSessionUser(before.token, appDb)).toBeNull();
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

  test("a first use whose session another request moved between its two looks still finds the member", async () => {
    // The race the test above met now and then in CI (2026-11-30, #114): a
    // request looks for the keyed row and finds none; before it looks at the
    // list of old sessions, another request moves the session (its delete
    // takes it off the list too), so the list says "not an old session"
    // while the keyed row is there. Here the list is held locked, so the
    // request waits between its two looks exactly, while the move commits.
    const before = await sessionFromBefore();
    const id = sessionIdOf(before.token);
    let found: ReturnType<typeof findSessionUser> | undefined;
    await owner.begin(async (tx) => {
      await tx`lock table unkeyed_sessions in access exclusive mode`;
      found = findSessionUser(before.token, appDb);
      for (let waited = 0; ; waited += 10) {
        const [{ waiting }] = await admin`
          select count(*)::int as waiting from pg_stat_activity
          where datname = ${DATABASE_NAME} and wait_event_type = 'Lock'`;
        if (waiting > 0) break;
        if (waited > 5_000) throw new Error("the request never waited");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      // The other request's move, as rekeyUnkeyedSession makes it.
      const [taken] = await tx`
        delete from sessions where id = ${sha256(before.token)}
        returning user_id, expires_at, created_at`;
      await tx`
        insert into sessions (id, user_id, expires_at, created_at, mac)
        values (${id}, ${taken.user_id}, ${taken.expires_at}, ${taken.created_at},
                ${sessionMacOf(id, member, before.expiresAt, 0)})`;
    });
    expect((await found)?.id).toBe(member);
    expect(await ids()).toEqual([id]);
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

  // The lookup's own part of a bar: barred_at set and cleared here by hand. A lift through
  // member-bar.ts also deletes what was written in the moment of the bar (member-bar.test.ts).
  test("a barred member's sessions count for nothing, keyed or from before, while barred_at is set", async () => {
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

  // ---- N-24: what the member ended stays ended ---------------------------------------------------

  test("a session the member signed out of, put back as it was, opens nothing (the verification round's N-24)", async () => {
    const token = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    const [row] = await rowsOf(member);
    await deleteSession(token, appDb);
    expect(await sessionEpochOf(appDb, member)).toBe(1);
    // As whoever has the app's database password and kept a copy of the row.
    await clients[0]`
      insert into sessions (id, user_id, expires_at, mac)
      values (${row.id}, ${row.user_id}, ${row.expires_at.toISOString()}, ${row.mac})`;
    expect(await findSessionUser(token, appDb)).toBeNull();
    // The epoch can't be put back either: the database refuses it, for the app's role too.
    await expect(
      clients[0]`update session_epochs set epoch = 0 where user_id = ${member}`.then(
        () => "written"
      )
    ).rejects.toThrow("only grows");
    await expect(
      clients[0]`delete from session_epochs where user_id = ${member}`.then(
        () => "deleted"
      )
    ).rejects.toThrow("permission denied");
  });

  test("a sign-in ends the member's other sessions for good, and its own opens", async () => {
    const earlier = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    const [old] = await rowsOf(member);
    const fresh = await replaceSessions(
      member,
      new Date(Date.now() + 2 * DAY),
      appDb
    );
    expect((await findSessionUser(fresh, appDb))?.id).toBe(member);
    expect(await findSessionUser(earlier, appDb)).toBeNull();
    await replaceRow(old.id, old);
    expect(await findSessionUser(earlier, appDb)).toBeNull();
    expect((await findSessionUser(fresh, appDb))?.id).toBe(member);
  });

  test("ending the others keeps the one asked for, with its id, expiry and start, under the new epoch", async () => {
    const kept = await insertSession(member, new Date(Date.now() + DAY), appDb);
    const other = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    const [before] = (await rowsOf(member)).filter(
      (row) => row.id === sessionIdOf(kept)
    );
    const [otherRow] = (await rowsOf(member)).filter(
      (row) => row.id === sessionIdOf(other)
    );
    await appDb.transaction((tx) =>
      endOtherSessions(tx, member, sessionIdOf(kept))
    );
    expect((await findSessionUser(kept, appDb))?.id).toBe(member);
    expect(await findSessionUser(other, appDb)).toBeNull();
    const [after] = await rowsOf(member);
    expect([after.id, after.expires_at.getTime()]).toEqual([
      before.id,
      before.expires_at.getTime(),
    ]);
    expect(after.mac).toBe(sessionMacOf(after.id, member, after.expires_at, 1));
    await replaceRow(otherRow.id, otherRow);
    expect(await findSessionUser(other, appDb)).toBeNull();
    // Another member's session id names nothing kept here.
    const [{ id: mallory }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-mallory', 'mallory') returning id`;
    const hers = await insertSession(
      mallory,
      new Date(Date.now() + DAY),
      appDb
    );
    await appDb.transaction((tx) =>
      endOtherSessions(tx, member, sessionIdOf(hers))
    );
    expect(await findSessionUser(kept, appDb)).toBeNull();
    expect((await findSessionUser(hers, appDb))?.id).toBe(mallory);
  });

  test("ending every session of a member's leaves another member's as it was", async () => {
    const lenas = await insertSession(
      member,
      new Date(Date.now() + DAY),
      appDb
    );
    const [{ id: mallory }] =
      await owner`insert into users (x_user_id, x_handle) values ('x-mallory', 'mallory') returning id`;
    const hers = await insertSession(
      mallory,
      new Date(Date.now() + DAY),
      appDb
    );
    expect(await appDb.transaction((tx) => endMemberSessions(tx, member))).toBe(
      1
    );
    expect(await findSessionUser(lenas, appDb)).toBeNull();
    expect((await findSessionUser(hers, appDb))?.id).toBe(mallory);
    expect([
      await sessionEpochOf(appDb, member),
      await sessionEpochOf(appDb, mallory),
    ]).toEqual([1, 0]);
  });

  test("a cookie that can't be a token names no session", async () => {
    for (const token of [undefined, "", "x".repeat(201)])
      expect(await findSessionUser(token, appDb)).toBeNull();
  });
});
