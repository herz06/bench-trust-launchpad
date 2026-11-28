/**
 * Phase 2's database rules against a real Postgres: phase 1's migrations unchanged, the
 * permanence triggers (0006) and the app's role (0007), docs/connections-and-approvals.md,
 * Storage rule 3.
 *
 * Run on Linux (database tests hang under Bun on Windows), with a superuser URL; the test
 * creates and drops its own database:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres bun test src
 * Skipped when TEST_DATABASE_URL is not set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { and, count, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import {
  accessRequests,
  connectionRequests,
  connections,
  sessions,
  users,
  walletClaims,
} from "./schema";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = process.env.TEST_DATABASE_NAME ?? "bench_test_a";
const MIGRATIONS = fileURLToPath(new URL("../migrations", import.meta.url));
const run = ADMIN_URL ? describe : describe.skip;

/** Phase 1's migrations as the live database recorded them (drizzle stores each file's SHA-256). */
const PHASE_1_MIGRATIONS = [
  { tag: "0000_root", when: 1793342621941, sha256: "09e9c3a0e9531d2d810c7c614a786ffb1796f754d34859ff5ecd062bc0aa62d8" },
  { tag: "0001_email_verification", when: 1793364355784, sha256: "626135d502a677d93f5d9515d96e7313ca9d94ba1193c4157e28e120f7c3bd8f" },
  { tag: "0002_user_wallets", when: 1793633070318, sha256: "6cf9303824da686b969ecbd312d65af26936b97b400fa0b50a4ed71097371afe" },
  { tag: "0003_drop_plain_wallet", when: 1793640323951, sha256: "a2f51bb9d694fba4ece1696eb0166f3b24dff9da31080c22cb9380efe5727bbc" },
  { tag: "0004_encrypted_wallet", when: 1793640327027, sha256: "9b823ce26a39a7cc7847a73ed6fe850b1abcf24f899532dba88cd0c49e4069ba" },
  { tag: "0005_wallet_claims", when: 1793646531755, sha256: "3d868ea668315d299d4b4ec61684565627e4d551d4373ddbfffdb99ba86e14e1" },
];

type Journal = { entries: Array<{ idx: number; when: number; tag: string }> };

function readJournal(): Journal {
  return JSON.parse(readFileSync(`${MIGRATIONS}/meta/_journal.json`, "utf8")) as Journal;
}

/** The SQLSTATE and message of a statement that must fail. */
async function failure(statement: () => Promise<unknown>) {
  try {
    await statement();
  } catch (error) {
    const e = error as { code?: string; message?: string; cause?: { code?: string; message?: string } };
    return { code: e.cause?.code ?? e.code, message: e.cause?.message ?? e.message ?? "" };
  }
  throw new Error("The statement was expected to fail");
}

const PERMANENT = "23001"; // restrict_violation, raised by the permanence triggers
// An ON DELETE RESTRICT violation is foreign_key_violation (23503) up to Postgres 17 and
// restrict_violation (23001) from Postgres 18, so tests tell it apart by its message.
const RESTRICT_FOREIGN_KEY = ["23503", "23001"];
const NO_PRIVILEGE = "42501"; // insufficient_privilege

run("Phase 2 database rules", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let app: postgres.Sql;
  let ownerDb: PostgresJsDatabase;
  let appDb: PostgresJsDatabase;

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();

    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
    ownerDb = drizzle(owner);
    await migrate(ownerDb, { migrationsFolder: MIGRATIONS });

    // One connection, switched to the app's role for its whole life.
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    await app`set role bench_app`;
    appDb = drizzle(app);
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await admin?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`).simple();
    await admin?.end();
  }, 60_000);

  beforeEach(async () => {
    // Triggers (the permanence rules included) don't fire in replica mode. Test resets only.
    await owner.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`truncate table connections, connection_requests, sessions, access_requests, wallet_claims, users restart identity cascade`;
    });
  });

  // ---- phase 1's writes, in the shapes phase 1's code sends them -------------------------

  type Db = PostgresJsDatabase;
  type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

  async function lockPair(tx: Tx, xUserIdA: string, xUserIdB: string) {
    const key = [xUserIdA, xUserIdB].sort().join(":");
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`pair:${key}`}, 0))`);
  }

  function orderedPair(userIdA: string, userIdB: string) {
    return userIdA < userIdB
      ? { userAId: userIdA, userBId: userIdB }
      : { userAId: userIdB, userBId: userIdA };
  }

  /** signup.ts: claim the wallet creation, then create the member in a locked transaction. */
  async function signUp(db: Db, handle: string) {
    const xUserId = `x_${handle}`;
    const claimed = await db
      .insert(walletClaims)
      .values({ xUserId })
      .onConflictDoUpdate({
        target: walletClaims.xUserId,
        set: { claimedAt: new Date() },
        where: sql`${walletClaims.claimedAt} < now() - interval '2 minutes'`,
      })
      .returning({ xUserId: walletClaims.xUserId });
    expect(claimed).toHaveLength(1);
    await db.delete(walletClaims).where(eq(walletClaims.xUserId, xUserId));

    return db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`signup:${xUserId}`}, 0))`);
      const [existing] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.xUserId, xUserId))
        .limit(1);
      expect(existing).toBeUndefined();
      const [created] = await tx
        .insert(users)
        .values({
          walletCiphertext: `v1.iv.tag.${handle}`,
          walletLookupHash: `lookup-${handle}`,
          xUserId,
          xHandle: handle,
          xName: handle.toUpperCase(),
          xAvatarUrl: null,
        })
        .returning({ id: users.id, tokenNumber: users.tokenNumber });
      return { id: created.id, xUserId, tokenNumber: created.tokenNumber };
    });
  }

  /** signup.ts: an existing member signs in again. */
  async function signInAgain(db: Db, userId: string, handle: string) {
    await db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({ xHandle: handle, xName: handle, xAvatarUrl: null, lastLoginAt: new Date(), updatedAt: new Date() })
        .where(eq(users.id, userId));
    });
  }

  /** signup.ts: someone without an invite tries to sign up. */
  async function recordAccessRequest(db: Db, xUserId: string) {
    await db
      .insert(accessRequests)
      .values({ xUserId, xHandle: "outsider", xName: null, xAvatarUrl: null })
      .onConflictDoUpdate({
        target: accessRequests.xUserId,
        set: { xHandle: "outsider", attempts: sql`${accessRequests.attempts} + 1`, lastAttemptAt: new Date() },
      });
  }

  /** onboarding.ts: code issued, profile set, a wrong code, then the right one. */
  async function onboard(db: Db, userId: string, handle: string) {
    const now = new Date();
    await db
      .update(users)
      .set({
        pendingEmail: `${handle}@example.com`,
        emailCodeHash: "code-hash",
        emailCodeExpiresAt: new Date(now.getTime() + 600_000),
        emailCodeSentAt: now,
        emailCodeAttempts: 0,
        updatedAt: now,
      })
      .where(and(eq(users.id, userId), isNull(users.onboardedAt)));
    await db
      .update(users)
      .set({ benchHandle: `${handle}_b`, name: handle, updatedAt: new Date() })
      .where(and(eq(users.id, userId), isNull(users.onboardedAt)));
    await db
      .update(users)
      .set({ emailCodeAttempts: sql`${users.emailCodeAttempts} + 1` })
      .where(eq(users.id, userId));
    const updated = await db
      .update(users)
      .set({
        email: `${handle}@example.com`,
        emailVerifiedAt: now,
        onboardedAt: now,
        pendingEmail: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
        emailCodeAttempts: 0,
        updatedAt: now,
      })
      .where(and(eq(users.id, userId), isNull(users.onboardedAt)))
      .returning({ id: users.id });
    expect(updated).toHaveLength(1);
  }

  /** session.ts: create (with cleanup), read, destroy. */
  async function sessionRoundTrip(db: Db, userId: string) {
    const id = createHash("sha256").update(`token-${userId}`).digest("hex");
    await db.insert(sessions).values({ id, userId, expiresAt: new Date(Date.now() + 86_400_000) });
    await db.delete(sessions).where(and(eq(sessions.userId, userId), lt(sessions.expiresAt, new Date())));
    const [row] = await db
      .select({ user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.id, id), gt(sessions.expiresAt, new Date())))
      .limit(1);
    expect(row?.user.id).toBe(userId);
    await db.delete(sessions).where(eq(sessions.id, id));
  }

  /** connections.ts sendInvite: daily count, then the invite. */
  async function invite(db: Db, from: { id: string; xUserId: string }, toXUserId: string) {
    return db.transaction(async (tx) => {
      await lockPair(tx, from.xUserId, toXUserId);
      const [{ sentToday }] = await tx
        .select({ sentToday: count() })
        .from(connectionRequests)
        .where(
          and(
            eq(connectionRequests.fromUserId, from.id),
            gt(connectionRequests.createdAt, new Date(Date.now() - 24 * 60 * 60 * 1000)),
          ),
        );
      expect(sentToday).toBeLessThan(50);
      const [created] = await tx
        .insert(connectionRequests)
        .values({ fromUserId: from.id, toXUserId, toXHandle: toXUserId, toXName: null, toXAvatarUrl: null })
        .returning({ id: connectionRequests.id });
      return created.id;
    });
  }

  /** connections.ts acceptInvite: the connection plus the invite's status, under the pair lock. */
  async function accept(db: Db, me: { id: string; xUserId: string }, requestId: string) {
    return db.transaction(async (tx) => {
      const [found] = await tx
        .select({ request: connectionRequests, senderXUserId: users.xUserId })
        .from(connectionRequests)
        .innerJoin(users, eq(users.id, connectionRequests.fromUserId))
        .where(and(eq(connectionRequests.id, requestId), eq(connectionRequests.toXUserId, me.xUserId)))
        .limit(1);
      expect(found).toBeDefined();
      await lockPair(tx, me.xUserId, found.senderXUserId);
      const [request] = await tx
        .select()
        .from(connectionRequests)
        .where(and(eq(connectionRequests.id, requestId), eq(connectionRequests.status, "pending")))
        .for("update")
        .limit(1);
      expect(request).toBeDefined();
      const now = new Date();
      await tx
        .insert(connections)
        .values({ ...orderedPair(me.id, request.fromUserId), requestId: request.id })
        .onConflictDoNothing();
      await tx
        .update(connectionRequests)
        .set({ status: "accepted", respondedAt: now })
        .where(eq(connectionRequests.id, request.id));
      await tx
        .update(connectionRequests)
        .set({ status: "accepted", respondedAt: now })
        .where(
          and(
            inArray(connectionRequests.status, ["pending", "ignored"]),
            or(
              and(
                eq(connectionRequests.fromUserId, request.fromUserId),
                eq(connectionRequests.toXUserId, me.xUserId),
              ),
              and(
                eq(connectionRequests.fromUserId, me.id),
                eq(connectionRequests.toXUserId, found.senderXUserId),
              ),
            ),
          ),
        );
    });
  }

  /** Two members, connected through an accepted invite (written as the owner). */
  async function connectedPair() {
    const lena = await signUp(ownerDb, "lena");
    const mira = await signUp(ownerDb, "mira");
    const requestId = await invite(ownerDb, lena, mira.xUserId);
    await accept(ownerDb, mira, requestId);
    return { lena, mira, requestId };
  }

  /** An invite in an older status, as rows from before invites became permanent may be. */
  async function legacyInvite(fromUserId: string, toXUserId: string, status: "ignored" | "withdrawn") {
    const [row] = await owner`
      insert into connection_requests (from_user_id, to_x_user_id, to_x_handle, status, responded_at)
      values (${fromUserId}, ${toXUserId}, ${toXUserId}, ${status}, now())
      returning id`;
    return row.id as string;
  }

  // ---- migrations ---------------------------------------------------------------------------

  describe("migrations", () => {
    test("0000 to 0005 are phase 1's files, byte for byte", () => {
      const journal = readJournal();
      for (const [idx, expected] of PHASE_1_MIGRATIONS.entries()) {
        const entry = journal.entries[idx];
        expect({ idx: entry.idx, tag: entry.tag, when: entry.when }).toEqual({
          idx,
          tag: expected.tag,
          when: expected.when,
        });
        const file = readFileSync(`${MIGRATIONS}/${expected.tag}.sql`);
        expect(createHash("sha256").update(file).digest("hex")).toBe(expected.sha256);
      }
    });

    test("phase 2's migrations come after phase 1's, so the live database applies them", () => {
      const journal = readJournal();
      const last = PHASE_1_MIGRATIONS.at(-1)!.when;
      for (const entry of journal.entries.slice(PHASE_1_MIGRATIONS.length)) {
        expect(entry.when).toBeGreaterThan(last);
      }
      expect(journal.entries.map((entry) => entry.tag).slice(6)).toEqual([
        "0006_permanent_connections",
        "0007_app_role",
        "0008_pending_closes",
        "0009_token_events",
        "0010_whole_slot_cursors",
        "0011_onboarding_and_publishing",
        "0012_token_holders",
        "0013_drop_pending_closes",
        "0014_passkeys",
        "0015_token_files",
        "0016_trust_levels",
        "0017_closing_soon",
        "0018_member_rules",
        "0019_one_passkey",
        "0020_daily_budgets",
      ]);
    });

    test("all of them applied to an empty database", async () => {
      const applied = await owner`select hash, created_at from drizzle.__drizzle_migrations order by created_at`;
      const journal = readJournal();
      expect(applied).toHaveLength(journal.entries.length);
      expect(applied.slice(0, 6).map((row) => row.hash)).toEqual(PHASE_1_MIGRATIONS.map((m) => m.sha256));
    });

    test("connections reference members with ON DELETE RESTRICT", async () => {
      const rows = await owner`
        select conname, confdeltype from pg_constraint
        where conrelid = 'connections'::regclass and contype = 'f' and confrelid = 'users'::regclass
        order by conname`;
      expect(rows.map((row) => [row.conname, row.confdeltype])).toEqual([
        ["connections_user_a_id_users_id_fk", "r"],
        ["connections_user_b_id_users_id_fk", "r"],
      ]);
    });
  });

  // ---- permanence, enforced for everyone (the owner included) -------------------------------

  describe("connections are permanent", () => {
    test("no UPDATE, DELETE or TRUNCATE", async () => {
      const { lena } = await connectedPair();
      const update = await failure(() => owner`update connections set created_at = now()`);
      expect(update.code).toBe(PERMANENT);
      expect(update.message).toContain("rows in connections are permanent: UPDATE is not allowed");
      expect((await failure(() => owner`delete from connections`)).code).toBe(PERMANENT);
      expect((await failure(() => owner`delete from connections where user_a_id = ${lena.id} or user_b_id = ${lena.id}`)).code).toBe(PERMANENT);
      expect((await failure(() => owner`truncate table connections`)).code).toBe(PERMANENT);
      expect((await failure(() => owner`truncate table connections cascade`)).code).toBe(PERMANENT);
      const [{ total }] = await owner`select count(*)::int as total from connections`;
      expect(total).toBe(1);
    });

    test("a member with a connection can't be deleted", async () => {
      const { mira } = await connectedPair();
      // Mira accepted the invite and sent none, so only the connection holds her row.
      const deleted = await failure(() => owner`delete from users where id = ${mira.id}`);
      expect(RESTRICT_FOREIGN_KEY).toContain(deleted.code ?? "");
      expect(deleted.message).toContain('foreign key constraint "connections_user_');
    });

    test("a member who sent an invite can't be deleted either", async () => {
      const lena = await signUp(ownerDb, "lena");
      await invite(ownerDb, lena, "x_somebody");
      const deleted = await failure(() => owner`delete from users where id = ${lena.id}`);
      expect(deleted.code).toBe(PERMANENT);
      expect(deleted.message).toContain("rows in connection_requests are permanent");
    });
  });

  describe("invites are permanent", () => {
    test("no DELETE or TRUNCATE", async () => {
      const lena = await signUp(ownerDb, "lena");
      await invite(ownerDb, lena, "x_somebody");
      const deleted = await failure(() => owner`delete from connection_requests`);
      expect(deleted.code).toBe(PERMANENT);
      expect(deleted.message).toContain("rows in connection_requests are permanent: DELETE is not allowed");
      expect((await failure(() => owner`truncate table connection_requests cascade`)).code).toBe(PERMANENT);
    });

    test("no ignore, no withdraw, and an accepted invite stays accepted", async () => {
      const { lena, requestId } = await connectedPair();
      const pending = await invite(ownerDb, lena, "x_somebody");
      for (const status of ["ignored", "withdrawn"]) {
        const changed = await failure(() => owner`update connection_requests set status = ${status}, responded_at = now() where id = ${pending}`);
        expect(changed.code).toBe(PERMANENT);
        expect(changed.message).toContain(`pending to ${status} is not allowed`);
      }
      for (const status of ["pending", "ignored", "withdrawn"]) {
        const changed = await failure(() => owner`update connection_requests set status = ${status} where id = ${requestId}`);
        expect(changed.code).toBe(PERMANENT);
      }
      const withdrawn = await legacyInvite(lena.id, "x_other", "withdrawn");
      expect((await failure(() => owner`update connection_requests set status = 'pending' where id = ${withdrawn}`)).code).toBe(PERMANENT);
    });

    test("only the status changes: who, to whom and when stay as they were", async () => {
      const lena = await signUp(ownerDb, "lena");
      const mira = await signUp(ownerDb, "mira");
      const pending = await invite(ownerDb, lena, "x_somebody");
      const changes = [
        owner`update connection_requests set to_x_user_id = 'x_other' where id = ${pending}`,
        owner`update connection_requests set from_user_id = ${mira.id} where id = ${pending}`,
        owner`update connection_requests set to_x_handle = 'other' where id = ${pending}`,
        owner`update connection_requests set to_x_name = 'Other' where id = ${pending}`,
        owner`update connection_requests set to_x_avatar_url = 'https://example.com/a.png' where id = ${pending}`,
        owner`update connection_requests set created_at = now() - interval '1 day' where id = ${pending}`,
        owner`update connection_requests set id = gen_random_uuid() where id = ${pending}`,
        owner`update connection_requests set responded_at = now() where id = ${pending}`,
      ];
      for (const change of changes) {
        expect((await failure(() => change)).code).toBe(PERMANENT);
      }
      // A no-op update is harmless.
      await owner`update connection_requests set status = status where id = ${pending}`;
    });

    test("accepting works, and invites ignored before phase 2 can come back or be accepted", async () => {
      const lena = await signUp(ownerDb, "lena");
      const pending = await invite(ownerDb, lena, "x_a");
      await owner`update connection_requests set status = 'accepted', responded_at = now() where id = ${pending}`;
      const ignoredA = await legacyInvite(lena.id, "x_b", "ignored");
      await owner`update connection_requests set status = 'pending', responded_at = null where id = ${ignoredA}`;
      const ignoredB = await legacyInvite(lena.id, "x_c", "ignored");
      await owner`update connection_requests set status = 'accepted', responded_at = now() where id = ${ignoredB}`;
      const rows = await owner`select id, status from connection_requests order by to_x_user_id`;
      expect(rows.map((row) => row.status)).toEqual(["accepted", "pending", "accepted"]);
    });
  });

  // ---- the app's role ------------------------------------------------------------------------

  describe("the app's role (bench_app)", () => {
    test("is what the app connection runs as, without superuser rights", async () => {
      const [role] = await app`select current_user as name, (select rolsuper from pg_roles where rolname = current_user) as superuser`;
      expect(role).toEqual({ name: "bench_app", superuser: false });
    });

    test("can't change or remove connections, members or invites", async () => {
      const { lena, requestId } = await connectedPair();
      const forbidden = [
        app`update connections set created_at = now()`,
        app`delete from connections`,
        app`truncate table connections`,
        app`delete from users where id = ${lena.id}`,
        app`truncate table users cascade`,
        app`delete from connection_requests where id = ${requestId}`,
        app`truncate table connection_requests`,
        app`update sessions set expires_at = now()`,
        app`delete from access_requests`,
        app`truncate table wallet_claims`,
        app`select count(*) from drizzle.__drizzle_migrations`,
      ];
      for (const statement of forbidden) {
        expect((await failure(() => statement)).code).toBe(NO_PRIVILEGE);
      }
      const [{ total }] = await owner`select count(*)::int as total from connections`;
      expect(total).toBe(1);
    });

    test("can do everything phase 1's code does", async () => {
      // Sign-up: the identity column hands out token numbers to the app's role too.
      const founder = await signUp(appDb, "founder");
      const lena = await signUp(appDb, "lena");
      const mira = await signUp(appDb, "mira");
      expect([founder.tokenNumber, lena.tokenNumber, mira.tokenNumber]).toEqual([1, 2, 3]);
      await signInAgain(appDb, lena.id, "lena_new");
      await recordAccessRequest(appDb, "x_outsider");
      await recordAccessRequest(appDb, "x_outsider");
      const [outsider] = await appDb.select().from(accessRequests).where(eq(accessRequests.xUserId, "x_outsider"));
      expect(outsider.attempts).toBe(2);

      for (const member of [founder, lena, mira]) {
        await onboard(appDb, member.id, member.xUserId.slice(2));
        await sessionRoundTrip(appDb, member.id);
      }

      // Invites and accepting them, with the pair lock and FOR UPDATE.
      const toLena = await invite(appDb, founder, lena.xUserId);
      await accept(appDb, lena, toLena);
      const toMira = await invite(appDb, lena, mira.xUserId);
      const reverse = await invite(appDb, mira, lena.xUserId);
      await accept(appDb, mira, toMira);
      const statuses = await appDb
        .select({ id: connectionRequests.id, status: connectionRequests.status })
        .from(connectionRequests);
      expect(new Map(statuses.map((row) => [row.id, row.status]))).toEqual(
        new Map([
          [toLena, "accepted"],
          [toMira, "accepted"],
          [reverse, "accepted"],
        ]),
      );
      const [{ total }] = await appDb.select({ total: count() }).from(connections);
      expect(total).toBe(2);

      // Bringing back an invite ignored before invites became permanent.
      const ignored = await legacyInvite(founder.id, mira.xUserId, "ignored");
      await appDb
        .update(connectionRequests)
        .set({ status: "pending", respondedAt: null })
        .where(eq(connectionRequests.id, ignored));
      await accept(appDb, mira, ignored);
      const [{ pairs }] = await appDb.select({ pairs: count() }).from(connections);
      expect(pairs).toBe(3);
    });
  });
});
