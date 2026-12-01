/**
 * The token number a sign-up gives, against a real Postgres and the fake
 * Turnkey organization, in its own database (bench_test_signup), created and
 * dropped here. Everything runs as the app's own role (bench_app): a number
 * given to one of Bench's own test accounts is written past the identity
 * column, and what that role may do here it may do in production.
 * Needs a superuser URL, and skips without one:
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
import { users } from "@bench-network/db";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { TEST_TRIAL_X_USER_IDS } from "./test-env";
import {
  TRIAL_TOKEN_NUMBER_MAX,
  TRIAL_TOKEN_NUMBER_MIN,
} from "../trial-tokens";
import type { Database } from "./db";
import { serverEnv } from "./env";
import {
  FAKE_X_CLIENT_ID,
  fakeTurnkeyServer,
  fakeXAuthorizationCode,
  fakeXUserId,
  resetFakeTurnkey,
} from "./fake-turnkey.dev";
import { isNetworkMember } from "./network";
import { signInWithX } from "./signup";
import { pkcePair, testSessionKey } from "./test-turnkey";
import { completeXLogin } from "./x-oauth";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_signup";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("sign-up: the token number a new member gets", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let ownerDb: Database;
  /** Two connections of the app's role: two accounts signing up at once. */
  let app: postgres.Sql;
  let appDb: Database;
  let second: postgres.Sql;
  let secondDb: Database;
  /** A connection that only ever holds the trial numbers' lock, so the owner's stays free to look. */
  let locker: postgres.Sql;
  let lockerDb: Database;
  const turnkey = fakeTurnkeyServer();
  /** Bench's test accounts in these tests: two fake X handles' ids. */
  const TRIAL = ["trial_a", "trial_b", "trial_c"].map(fakeXUserId);

  /** X's part of a sign-in for `handle`: the identity Turnkey gives for it. */
  async function identityOf(handle: string) {
    const pkce = pkcePair();
    return completeXLogin(turnkey, {
      code: fakeXAuthorizationCode({
        handle,
        clientId: FAKE_X_CLIENT_ID,
        redirectUri: serverEnv.X_REDIRECT_URI,
        codeChallenge: pkce.challenge,
        codeChallengeMethod: "S256",
      }),
      codeVerifier: pkce.verifier,
      publicKey: testSessionKey().publicKey,
    });
  }
  /** Signs `handle` in and answers the number its row holds. */
  async function signUp(handle: string, database: Database = appDb) {
    const { userId, isNewUser } = await signInWithX(
      await identityOf(handle),
      turnkey.api,
      database,
      { trialXUserIds: TRIAL }
    );
    const [row] = await ownerDb
      .select({ tokenNumber: users.tokenNumber })
      .from(users)
      .where(eq(users.id, userId));
    return { userId, isNewUser, tokenNumber: row.tokenNumber };
  }
  /** Resolves once `count` connections of this database wait for an advisory lock. */
  async function waitingForLock(count: number) {
    for (let tries = 0; tries < 500; tries++) {
      const [row] = await owner`
        select count(*)::int as waiting from pg_locks
        where locktype = 'advisory' and not granted
          and database = (select oid from pg_database where datname = current_database())`;
      if (row.waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`${count} connections never waited for a lock`);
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
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
    appDb = drizzle(app);
    second = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await second`set role bench_app`;
    secondDb = drizzle(second);
    locker = postgres(url.toString(), { max: 1, onnotice: () => {} });
    lockerDb = drizzle(locker);
  }, 60_000);

  beforeEach(async () => {
    resetFakeTurnkey();
    await ownerDb.execute(sql`set session_replication_role = replica`);
    await ownerDb.execute(
      sql`truncate table connections, connection_requests, sessions, access_requests, wallet_claims, users restart identity cascade`
    );
    await ownerDb.execute(sql`set session_replication_role = default`);
  });

  afterAll(async () => {
    await app?.end();
    await second?.end();
    await locker?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  });

  test("members count up from 1; a test account gets the trial range's next free number, and members' numbering goes on as if it hadn't signed up", async () => {
    expect((await signUp("member_one")).tokenNumber).toBe(1);
    const first = await signUp("trial_a");
    expect(first).toMatchObject({ isNewUser: true, tokenNumber: 99_000_001 });
    expect(first.tokenNumber).toBe(TRIAL_TOKEN_NUMBER_MIN);
    expect((await signUp("member_two")).tokenNumber).toBe(2);
    expect((await signUp("trial_b")).tokenNumber).toBe(99_000_002);
    // The members' sequence never moved for the two trial numbers.
    expect((await signUp("member_three")).tokenNumber).toBe(3);
    // Signing in again changes nobody's number.
    expect(await signUp("trial_a")).toMatchObject({
      isNewUser: false,
      tokenNumber: 99_000_001,
    });
    expect((await signUp("member_one")).tokenNumber).toBe(1);
  });

  test("two test accounts signing up at once get two numbers, one after the other", async () => {
    // Someone holds the trial numbers' lock: both sign-ups reach it and wait.
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let taken!: () => void;
    const lockTaken = new Promise<void>((resolve) => (taken = resolve));
    const holder = lockerDb.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('trial-token-number', 0))`
      );
      taken();
      await held;
    });
    try {
      // Only once the lock is held do the sign-ups start: one that got to
      // the lock first would wait for nobody (as CI's did, where the
      // holder's connection took longer to open than theirs).
      await Promise.race([
        lockTaken,
        holder.then(() => {
          throw new Error("the lock's holder ended before it held the lock");
        }),
      ]);
      const both = Promise.all([
        signUp("trial_a", appDb),
        signUp("trial_b", secondDb),
      ]);
      await waitingForLock(2);
      release();
      const numbers = (await both).map((member) => member.tokenNumber).sort();
      expect(numbers).toEqual([99_000_001, 99_000_002]);
    } finally {
      // Whatever happened above, the lock goes back: a holder left behind
      // keeps every later sign-up, and the tests' own clean-up, waiting.
      release();
      await holder.catch(() => {});
    }
  });

  test("an account that signed up before it was listed keeps the member's number it got", async () => {
    const asMember = await signInWithX(
      await identityOf("trial_c"),
      turnkey.api,
      appDb,
      { trialXUserIds: [] }
    );
    expect(asMember.isNewUser).toBe(true);
    // Listed afterwards: its row, and so its number, stays.
    expect(await signUp("trial_c")).toMatchObject({
      userId: asMember.userId,
      isNewUser: false,
      tokenNumber: 1,
    });
  });

  test("past the range's last number no test account is signed up", async () => {
    await owner`
      insert into users (x_user_id, x_handle, token_number)
      overriding system value values ('x_last', 'last', ${TRIAL_TOKEN_NUMBER_MAX})`;
    await expect(signUp("trial_a")).rejects.toThrow(
      "The trial's token numbers are used up"
    );
    expect(
      await ownerDb
        .select({ id: users.id })
        .from(users)
        .where(eq(users.xUserId, fakeXUserId("trial_a")))
    ).toEqual([]);
    // Members aren't touched by it.
    expect((await signUp("member_one")).tokenNumber).toBe(1);
  });

  test("the list is the settings' own where none is given: an account on TRIAL_X_USER_IDS gets a trial number", async () => {
    // The tests' settings list the fake X accounts of these two handles.
    expect(serverEnv.TRIAL_X_USER_IDS).toEqual(TEST_TRIAL_X_USER_IDS);
    expect(TEST_TRIAL_X_USER_IDS).toEqual(
      ["trial_one", "trial_two"].map(fakeXUserId)
    );
    const { userId } = await signInWithX(
      await identityOf("trial_two"),
      turnkey.api,
      appDb
    );
    const [row] = await ownerDb
      .select({ tokenNumber: users.tokenNumber })
      .from(users)
      .where(eq(users.id, userId));
    expect(row.tokenNumber).toBe(TRIAL_TOKEN_NUMBER_MIN);
  });

  test("a test account is in the network without an invitation, by its number alone; a member without an invitation isn't, listed or not", async () => {
    const trial = await signUp("trial_a");
    const member = await signUp("member_one");
    const xUserIdOf = async (userId: string) => {
      const [row] = await ownerDb
        .select({ xUserId: users.xUserId })
        .from(users)
        .where(eq(users.id, userId));
      return { xUserId: row.xUserId };
    };
    // "trial_a" isn't on the settings' list: its number says what it is.
    expect(serverEnv.TRIAL_X_USER_IDS).not.toContain(fakeXUserId("trial_a"));
    expect(await isNetworkMember(await xUserIdOf(trial.userId), appDb)).toBe(
      true
    );
    expect(await isNetworkMember(await xUserIdOf(member.userId), appDb)).toBe(
      false
    );
    // On the list, with a member's number (signed up before it was listed): a member like any other.
    const early = await signInWithX(
      await identityOf("trial_one"),
      turnkey.api,
      appDb,
      { trialXUserIds: [] }
    );
    expect(serverEnv.TRIAL_X_USER_IDS).toContain(fakeXUserId("trial_one"));
    expect(await isNetworkMember(await xUserIdOf(early.userId), appDb)).toBe(
      false
    );
    // And nobody at all: an X account that never signed up.
    expect(await isNetworkMember({ xUserId: "fake_somebody" }, appDb)).toBe(
      false
    );
  });
});
