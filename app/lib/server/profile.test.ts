/**
 * profile.ts against a real Postgres, in its own database
 * (bench_test_profile), created and dropped here: publishing a profile sets
 * `users.profile_published_at` once (migration 0011's trigger keeps it as it
 * is from then on), as the app's own role (bench_app), which has only the
 * rights the app uses. And the publish route through its real dependencies
 * (profile-runtime.ts) on that database: who may publish is read from the
 * same rows. Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres \
 *     bun test --conditions=react-server ./app/lib/server/profile.test.ts
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 *
 * What the module refuses before it asks the database anything is tested
 * first, and runs either way.
 */
import { fileURLToPath } from "node:url";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { connectionRequests, users } from "@bench-network/db";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import { TERMS_VERSION } from "../onboarding/terms";
import type { Database } from "./db";
import { acceptTerms } from "./onboarding";
import { publishProfile } from "./profile";
import { handlePublishProfile } from "./profile-handlers";
import { profileDependencies } from "./profile-runtime";
import { TEST_APP_ORIGIN, TEST_FOUNDER_X_USER_ID } from "./test-env";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_profile";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

/** A member's id that no member has. */
const NOBODY = "00000000-0000-4000-8000-000000000000";

type Row = typeof users.$inferSelect;
type Statement = { query: string; params: unknown[] };

/** A database that nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  }
) as Database;

describe("what is refused without a database", () => {
  test("an id that can't be a member's is nobody's, and never reaches Postgres", async () => {
    for (const id of [
      "",
      "lena",
      "0b5e1c1e-0000-4000-8000-00000000000",
      "0b5e1c1e-0000-4000-8000-0000000000011",
      "0b5e1c1e-0000-4000-8000-000000000001' or true --",
      " 0b5e1c1e-0000-4000-8000-000000000001",
      undefined as unknown as string,
      42 as unknown as string,
    ])
      expect(await publishProfile(id, untouchable)).toBeNull();
  });
});

run("publishing a profile, against Postgres", () => {
  let databaseUrl: string;
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let ownerDb: Database;
  /** A connection that holds a lock while a test looks at who waits for it. */
  let holder: postgres.Sql;
  /** Connections of the app's role: two, for two publishes at once. */
  let appDb: Database;
  let secondDb: Database;
  const clients: postgres.Sql[] = [];
  /** Every statement the module sent through a connection of the app's role. */
  const statements: Statement[] = [];
  /** A member no test touches: whatever the others do, their row stays as it is. */
  let bystander: { id: string; row: Row };
  let errors: string[];
  let spy: ReturnType<typeof spyOn>;

  /** A connection of the app's role (bench_app) that notes its statements. */
  async function appDatabase(): Promise<Database> {
    const client = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    await client`set role bench_app`;
    clients.push(client);
    return drizzle(client, {
      logger: {
        logQuery: (query, params) => statements.push({ query, params }),
      },
    });
  }

  /** A member as signing up leaves them, with a wallet that nothing here may read. */
  async function addMember(
    handle: string,
    more: Partial<typeof users.$inferInsert> = {}
  ): Promise<string> {
    const [row] = await ownerDb
      .insert(users)
      .values({
        xHandle: handle,
        xName: `${handle} on X`,
        walletCiphertext: `v1.sealed-wallet-of-${handle}`,
        walletLookupHash: `lookup-hash-of-${handle}`,
        benchHandle: handle,
        name: `${handle} K.`,
        email: `${handle}@example.com`,
        ...more,
        xUserId: more.xUserId ?? `x_${handle}`,
      })
      .returning({ id: users.id });
    return row.id;
  }

  /** A member who can publish: signed up, the terms accepted as they stand, and invited by someone. */
  async function setUpMember(handle: string): Promise<string> {
    const id = await addMember(handle, { onboardedAt: new Date() });
    await acceptTerms(id, TERMS_VERSION, ownerDb);
    await invite(id);
    return id;
  }

  /** An invitation to `memberId`'s X account, from the bystander: it puts them in the network. */
  async function invite(memberId: string) {
    const [{ xUserId, xHandle }] = await ownerDb
      .select({ xUserId: users.xUserId, xHandle: users.xHandle })
      .from(users)
      .where(eq(users.id, memberId));
    await ownerDb.insert(connectionRequests).values({
      fromUserId: bystander.id,
      toXUserId: xUserId,
      toXHandle: xHandle,
    });
  }

  async function rowOf(memberId: string): Promise<Row> {
    const [row] = await ownerDb
      .select()
      .from(users)
      .where(eq(users.id, memberId));
    return row;
  }

  /** When a member's profile was published, to the microsecond, as text; null while private. */
  async function publishedAt(memberId: string): Promise<string | null> {
    const [row] = await owner`
      select profile_published_at::text as at from users where id = ${memberId}`;
    return row.at as string | null;
  }

  /** The database's own clock, in milliseconds. */
  async function databaseNow(): Promise<number> {
    // As a number: drizzle has this client hand times over as text.
    const [row] = await owner`
      select (extract(epoch from clock_timestamp()) * 1000)::float8 as at`;
    return Number(row.at);
  }

  /** The statements a call sent through the app's role, as text. */
  const sentBy = async (call: () => Promise<unknown>) => {
    const from = statements.length;
    await call();
    return statements.slice(from).map(({ query }) => query);
  };

  /** Resolves once `count` connections of this database wait for a lock. */
  async function waiting(count: number) {
    for (let tries = 0; tries < 400; tries++) {
      const [row] = await owner`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      if (row.waiting >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error(`Fewer than ${count} connections waited for a lock`);
  }

  /** Holds `memberId`'s row locked, as a step of theirs that is still on its way, until it is let go. */
  async function rowInFlight(memberId: string) {
    let letGo!: () => void;
    const until = new Promise<void>((resolve) => (letGo = resolve));
    let held!: () => void;
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const ended = holder.begin(async (tx) => {
      await tx`select id from users where id = ${memberId} for update`;
      held();
      await until;
    });
    await isHeld;
    return {
      release: async () => {
        letGo();
        await ended;
      },
    };
  }

  /** A publish request from Bench's own page. */
  const request = () =>
    new Request(`${TEST_APP_ORIGIN}/api/profile/publish`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: TEST_APP_ORIGIN },
      body: "{}",
    });

  /** The route, as `memberId`'s session asks it, through this server's real dependencies on the app's role. */
  async function route(memberId: string) {
    const response = await handlePublishProfile(
      request(),
      profileDependencies({
        database: appDb,
        sessionUser: async () => {
          const row = await rowOf(memberId);
          return {
            id: row.id,
            xUserId: row.xUserId,
            onboardedAt: row.onboardedAt,
          };
        },
      })
    );
    return {
      status: response.status,
      cache: response.headers.get("cache-control"),
      body: (await response.json()) as Record<string, unknown>,
    };
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    databaseUrl = url.toString();
    owner = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    ownerDb = drizzle(owner);
    await migrate(ownerDb, { migrationsFolder: MIGRATIONS });
    holder = postgres(databaseUrl, { max: 1, onnotice: () => {} });
    appDb = await appDatabase();
    secondDb = await appDatabase();

    const id = await addMember("bystander", { onboardedAt: new Date() });
    await acceptTerms(id, TERMS_VERSION, ownerDb);
    bystander = { id, row: await rowOf(id) };
  }, 60_000);

  beforeEach(() => {
    errors = [];
    spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.join(" "));
    });
  });

  afterEach(async () => {
    spy.mockRestore();
    // Nothing of another member's row changes, whatever a test did.
    expect(await rowOf(bystander.id)).toEqual(bystander.row);
  });

  afterAll(async () => {
    // With a time limit: a test that failed may have left someone waiting.
    for (const client of clients) await client.end({ timeout: 5 });
    await holder?.end({ timeout: 5 });
    await owner?.end({ timeout: 5 });
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("the module runs as the app's role, which is no superuser", async () => {
    for (const client of clients) {
      const [role] = await client`
        select current_user as name,
          (select rolsuper from pg_roles where rolname = current_user) as superuser`;
      expect(role).toEqual({ name: "bench_app", superuser: false });
    }
    expect(clients).toHaveLength(2);
  });

  describe("the statement", () => {
    test("a private profile is published at the database's own time, and nothing else of the row changes", async () => {
      const lena = await addMember("lena");
      const mira = await addMember("mira");
      const miraBefore = await rowOf(mira);
      const before = await rowOf(lena);
      expect(before.profilePublishedAt).toBeNull();

      const from = await databaseNow();
      const at = await publishProfile(lena, appDb);
      const to = await databaseNow();

      expect(at).toBeInstanceOf(Date);
      // The database's clock, not this process's: within the statement's moment.
      expect(at!.getTime()).toBeGreaterThanOrEqual(from - 1);
      expect(at!.getTime()).toBeLessThanOrEqual(to + 1);
      const after = await rowOf(lena);
      expect(after.profilePublishedAt?.getTime()).toBe(at!.getTime());
      expect({
        ...after,
        profilePublishedAt: before.profilePublishedAt,
      }).toEqual(before);
      // Another member's row is untouched, theirs still private.
      expect(await rowOf(mira)).toEqual(miraBefore);
      expect(await publishedAt(mira)).toBeNull();
    });

    test("one update that names the member and a profile that is still private, and nothing more", async () => {
      const lena = await addMember("lena_statements");
      const sent = await sentBy(() => publishProfile(lena, appDb));
      expect(sent).toHaveLength(1);
      expect(sent[0]).toMatch(
        /^update "users" set "profile_published_at" = now\(\) where \("users"\."id" = \$1 and "users"\."profile_published_at" is null\) returning "profile_published_at"$/
      );
    });

    test("publishing again keeps the first time to the microsecond, and answers it", async () => {
      const lena = await addMember("lena_again");
      const first = await publishProfile(lena, appDb);
      const stored = await publishedAt(lena);
      const row = await rowOf(lena);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const sent = await sentBy(async () => {
        expect((await publishProfile(lena, appDb))?.getTime()).toBe(
          first!.getTime()
        );
      });
      // The update finds nothing to do; only then is the time read.
      expect(sent).toHaveLength(2);
      expect(sent[0]).toStartWith('update "users"');
      expect(sent[1]).toStartWith('select "profile_published_at" from "users"');
      expect(await publishedAt(lena)).toBe(stored);
      expect(await rowOf(lena)).toEqual(row);
      // From the other connection too, and from the owner's role.
      expect((await publishProfile(lena, secondDb))?.getTime()).toBe(
        first!.getTime()
      );
      expect((await publishProfile(lena, ownerDb))?.getTime()).toBe(
        first!.getTime()
      );
      expect(await publishedAt(lena)).toBe(stored);
    });

    test("an id no member has: nobody, and nothing is written", async () => {
      await addMember("lena_nobody");
      const everyRow = () =>
        owner`select id, profile_published_at::text as at from users order by id`;
      const before = await everyRow();
      const sent = await sentBy(async () => {
        expect(await publishProfile(NOBODY, appDb)).toBeNull();
      });
      // The update found no row, and the read found none either.
      expect(sent).toHaveLength(2);
      expect(await everyRow()).toEqual(before);
    });

    test("two publishes of one member at once: both answer the one time that was set", async () => {
      const lena = await addMember("lena_at_once");
      const busy = await rowInFlight(lena);
      const both = Promise.all([
        publishProfile(lena, appDb),
        publishProfile(lena, secondDb),
      ]);
      // Both updates wait for the row, then one sets the time and the other finds it set.
      await waiting(2);
      await busy.release();
      const [first, second] = await both;
      expect(first).toBeInstanceOf(Date);
      expect(second?.getTime()).toBe(first!.getTime());
      const stored = await rowOf(lena);
      expect(stored.profilePublishedAt?.getTime()).toBe(first!.getTime());
    });

    test("the trigger keeps a published time from the app's role too: nothing here is the only guard", async () => {
      const lena = await addMember("lena_trigger");
      await publishProfile(lena, appDb);
      const stored = await publishedAt(lena);
      const refused = await appDb
        .update(users)
        .set({ profilePublishedAt: null })
        .where(eq(users.id, lena))
        .then(
          () => null,
          (error: unknown) => error
        );
      expect(refused).toBeInstanceOf(Error);
      expect(await publishedAt(lena)).toBe(stored);
    });
  });

  describe("the route through its real dependencies", () => {
    test("a member who has signed up, accepted the terms and is in the network publishes: the answer is the stored time in Unix seconds, private", async () => {
      const lena = await setUpMember("route_lena");
      const answer = await route(lena);
      const stored = (await rowOf(lena)).profilePublishedAt;
      expect(stored).toBeInstanceOf(Date);
      expect(answer).toEqual({
        status: 200,
        cache: "private, no-store",
        body: { publishedAt: Math.floor(stored!.getTime() / 1000) },
      });
      // Again: the same time, nothing changed.
      const row = await rowOf(lena);
      expect(await route(lena)).toEqual(answer);
      expect(await rowOf(lena)).toEqual(row);
      expect(errors).toEqual([]);
    });

    test("a founder publishes without an invitation", async () => {
      const founder = await addMember("route_founder", {
        onboardedAt: new Date(),
        xUserId: TEST_FOUNDER_X_USER_ID,
      });
      await acceptTerms(founder, TERMS_VERSION, ownerDb);
      expect((await route(founder)).status).toBe(200);
      expect(await publishedAt(founder)).not.toBeNull();
    });

    test("who isn't set up or isn't in the network is refused, and nothing of their row changes", async () => {
      // Signed up and invited, but accepted only an older text of the terms.
      const noTerms = await addMember("route_no_terms", {
        onboardedAt: new Date(),
      });
      await invite(noTerms);
      await owner`
        insert into terms_acceptances (user_id, version)
        values (${noTerms}, ${`${TERMS_VERSION}-before`})`;
      // Accepted the terms and invited, but hasn't finished signing up.
      const unfinished = await addMember("route_unfinished");
      await acceptTerms(unfinished, TERMS_VERSION, ownerDb);
      await invite(unfinished);
      // Set up, but nobody has invited them.
      const outsider = await addMember("route_outsider", {
        onboardedAt: new Date(),
      });
      await acceptTerms(outsider, TERMS_VERSION, ownerDb);

      for (const [memberId, code] of [
        [noTerms, "not_set_up"],
        [unfinished, "not_set_up"],
        [outsider, "not_in_network"],
      ] as const) {
        const before = await rowOf(memberId);
        const answer = await route(memberId);
        expect({ code: answer.body.error, status: answer.status }).toEqual({
          code: expect.objectContaining({ code }),
          status: 403,
        });
        expect(answer.cache).toBe("private, no-store");
        expect(await rowOf(memberId)).toEqual(before);
      }
    });
  });
});
