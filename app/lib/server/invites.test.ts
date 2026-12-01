/**
 * invites.ts against a real Postgres, in its own database
 * (bench_test_invites), created and dropped here. Everything the module
 * does runs as the app's own role (bench_app), which may not change or
 * remove a connection or an invite: what works here works in production.
 * Needs a superuser URL, and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectionRequests, connections, users } from "@bench-network/db";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { CLOSING_SOON_SECONDS } from "../closing-soon/types";
import { isTrialTokenNumber } from "../trial-tokens";
import {
  CONNECTIONS_MOST_ROWS,
  CONNECTIONS_PAGE_SIZE,
} from "../connections/screen";
import { TEST_TRIAL_X_USER_IDS } from "./test-env";
import { pressClosingSoon } from "./closing-soon";
import type { Database } from "./db";
import {
  acceptInvite,
  assertInvitesLeft,
  CONNECTIONS_MAX_ROWS,
  CONNECTIONS_PAGE,
  connectionsOverview,
  DAILY_INVITE_LIMIT,
  InviteError,
  listSize,
  sendInvite,
  type Invitee,
  type InviteMember,
} from "./invites";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_invites";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("invites: sending, accepting, and what the page lists", () => {
  let admin: postgres.Sql;
  let owner: postgres.Sql;
  let ownerDb: Database;
  /** Two connections of the app's role: two members acting at once. */
  let app: postgres.Sql;
  let appDb: Database;
  let second: postgres.Sql;
  let secondDb: Database;
  const members: Record<string, InviteMember & { tokenNumber: number }> = {};

  /** A member whose X account id is `x_<handle>`, unless `more` names another. */
  async function addMember(
    handle: string,
    more: Partial<typeof users.$inferInsert> = {}
  ) {
    const xUserId = more.xUserId ?? `x_${handle}`;
    const [row] = await ownerDb
      .insert(users)
      .values({ xHandle: handle, ...more, xUserId })
      .returning({ id: users.id, tokenNumber: users.tokenNumber });
    members[handle] = { id: row.id, xUserId, tokenNumber: row.tokenNumber };
    return members[handle];
  }
  /** The X account a lookup of `handle` gives. */
  const account = (handle: string, id = `x_${handle}`): Invitee => ({
    id,
    handle,
    name: `The ${handle}`,
    avatarUrl: `https://pbs.twimg.com/${handle}_normal.jpg`,
  });
  /** Why a call was refused. */
  const refusal = async (call: Promise<unknown>) => {
    const error = await call.then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(InviteError);
    return [(error as InviteError).code, (error as InviteError).status];
  };
  const invitesBetween = (from: string, toXUserId: string) =>
    ownerDb
      .select()
      .from(connectionRequests)
      .where(
        and(
          eq(connectionRequests.fromUserId, members[from].id),
          eq(connectionRequests.toXUserId, toXUserId)
        )
      );
  const pairsOf = async (a: string, b: string) => {
    const [userAId, userBId] =
      members[a].id < members[b].id
        ? [members[a].id, members[b].id]
        : [members[b].id, members[a].id];
    return ownerDb
      .select()
      .from(connections)
      .where(
        and(eq(connections.userAId, userAId), eq(connections.userBId, userBId))
      );
  };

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

    for (const handle of ["lena", "mira", "jonas", "kiko", "otto", "busy"])
      await addMember(handle);
  }, 60_000);

  afterAll(async () => {
    await app?.end();
    await second?.end();
    await owner?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("the module runs as the app's role, which is no superuser", async () => {
    const [role] = await app`select current_user as name`;
    expect(role.name).toBe("bench_app");
  });

  describe("sending", () => {
    test("an invite is addressed to the X account's id, and keeps the account as it looked", async () => {
      const sent = await sendInvite(members.lena, account("newcomer"), {
        database: appDb,
      });
      const [row] = await invitesBetween("lena", "x_newcomer");
      expect(row).toMatchObject({
        id: sent.requestId,
        fromUserId: members.lena.id,
        toXUserId: "x_newcomer",
        toXHandle: "newcomer",
        toXName: "The newcomer",
        toXAvatarUrl: "https://pbs.twimg.com/newcomer_normal.jpg",
        status: "pending",
        respondedAt: null,
      });
      // Nobody on Bench to mail.
      expect(sent.mailTo).toBeNull();
    });

    test("a member with a confirmed email is mailed; one whose address is unconfirmed isn't", async () => {
      await addMember("confirmed", {
        email: "confirmed@example.com",
        emailVerifiedAt: new Date(),
      });
      await addMember("unconfirmed", { pendingEmail: "typed@example.com" });
      expect(
        (
          await sendInvite(members.lena, account("confirmed"), {
            database: appDb,
          })
        ).mailTo
      ).toBe("confirmed@example.com");
      expect(
        (
          await sendInvite(members.lena, account("unconfirmed"), {
            database: appDb,
          })
        ).mailTo
      ).toBeNull();
      // An address on the row that its owner never confirmed gets no mail either.
      await addMember("neverconfirmed", { email: "never@example.com" });
      expect(
        (
          await sendInvite(members.lena, account("neverconfirmed"), {
            database: appDb,
          })
        ).mailTo
      ).toBeNull();
    });

    test("not to oneself, not twice, and not to a connection", async () => {
      expect(
        await refusal(
          sendInvite(members.lena, account("lena"), { database: appDb })
        )
      ).toEqual(["self", 400]);
      expect(
        await refusal(
          sendInvite(members.lena, account("newcomer"), { database: appDb })
        )
      ).toEqual(["already_invited", 409]);
      expect(await invitesBetween("lena", "x_newcomer")).toHaveLength(1);

      const invite = await sendInvite(members.lena, account("mira"), {
        database: appDb,
      });
      await acceptInvite(members.mira, invite.requestId, { database: appDb });
      // Whoever of the two asks.
      expect(
        await refusal(
          sendInvite(members.lena, account("mira"), { database: appDb })
        )
      ).toEqual(["already_connected", 409]);
      expect(
        await refusal(
          sendInvite(members.mira, account("lena"), { database: appDb })
        )
      ).toEqual(["already_connected", 409]);
    });

    test("someone who has invited me is not invited back: their invite is the one to accept", async () => {
      await sendInvite(members.jonas, account("kiko"), { database: appDb });
      expect(
        await refusal(
          sendInvite(members.kiko, account("jonas"), { database: appDb })
        )
      ).toEqual(["they_invited_you", 409]);
      expect(await invitesBetween("kiko", "x_jonas")).toHaveLength(0);
    });

    test("an invite I ignored in phase 1 is brought back when I invite its sender", async () => {
      // As phase 1 left it: ignored, with the time it was answered.
      const [ignored] = await ownerDb
        .insert(connectionRequests)
        .values({
          fromUserId: members.otto.id,
          toXUserId: "x_kiko",
          toXHandle: "kiko",
          status: "ignored",
          respondedAt: new Date(),
        })
        .returning({ id: connectionRequests.id });
      expect(
        await refusal(
          sendInvite(members.kiko, account("otto"), { database: appDb })
        )
      ).toEqual(["they_invited_you", 409]);
      const [row] = await ownerDb
        .select()
        .from(connectionRequests)
        .where(eq(connectionRequests.id, ignored.id));
      expect([row.status, row.respondedAt]).toEqual(["pending", null]);
    });

    test(`${DAILY_INVITE_LIMIT} invites in 24 hours, and the next a day later`, async () => {
      const start = new Date("2026-11-01T12:00:00Z");
      const at = (minutes: number) => () =>
        new Date(start.getTime() + minutes * 60_000);
      for (let n = 0; n < DAILY_INVITE_LIMIT; n++)
        await sendInvite(members.busy, account(`guest${n}`), {
          database: appDb,
          now: at(n),
        });
      expect(
        await refusal(
          sendInvite(members.busy, account(`guest${DAILY_INVITE_LIMIT}`), {
            database: appDb,
            now: at(DAILY_INVITE_LIMIT),
          })
        )
      ).toEqual(["daily_limit", 429]);
      // The first invite is 24 hours old, to the minute: one more may go.
      await sendInvite(members.busy, account(`guest${DAILY_INVITE_LIMIT}`), {
        database: appDb,
        now: at(24 * 60),
      });
      expect(
        await refusal(
          sendInvite(members.busy, account(`guest${DAILY_INVITE_LIMIT + 1}`), {
            database: appDb,
            now: at(24 * 60),
          })
        )
      ).toEqual(["daily_limit", 429]);
    });

    test(`whether an invite is left today can be asked first: not past ${DAILY_INVITE_LIMIT} in 24 hours, and again once the first is a day old`, async () => {
      const member = await addMember("counted");
      const start = new Date("2026-11-03T09:00:00Z");
      const at = (minutes: number) => () =>
        new Date(start.getTime() + minutes * 60_000);
      const left = (minutes: number) =>
        assertInvitesLeft(member.id, { database: appDb, now: at(minutes) });
      // Nothing sent yet.
      await left(0);
      for (let n = 0; n < DAILY_INVITE_LIMIT - 1; n++)
        await sendInvite(member, account(`visitor${n}`), {
          database: appDb,
          now: at(n),
        });
      // One short of the limit: one is left.
      await left(DAILY_INVITE_LIMIT);
      await sendInvite(member, account(`visitor${DAILY_INVITE_LIMIT - 1}`), {
        database: appDb,
        now: at(DAILY_INVITE_LIMIT - 1),
      });
      const refused = await left(DAILY_INVITE_LIMIT).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(refused).toBeInstanceOf(InviteError);
      expect(refused).toMatchObject({
        code: "daily_limit",
        status: 429,
        message: `You can send up to ${DAILY_INVITE_LIMIT} invites a day. Try again tomorrow.`,
      });
      // A minute before the first is a day old: still none. Then one.
      expect(await refusal(left(24 * 60 - 1))).toEqual(["daily_limit", 429]);
      await left(24 * 60);
      // Asking stores nothing.
      expect(
        await ownerDb
          .select({ id: connectionRequests.id })
          .from(connectionRequests)
          .where(eq(connectionRequests.fromUserId, member.id))
      ).toHaveLength(DAILY_INVITE_LIMIT);
    });

    test("invites sent at once can't pass the day's limit: one sender's count and invite are one step", async () => {
      const member = await addMember("hurried");
      const start = new Date("2026-11-04T09:00:00Z");
      const at = (minutes: number) => () =>
        new Date(start.getTime() + minutes * 60_000);
      for (let n = 0; n < DAILY_INVITE_LIMIT - 1; n++)
        await sendInvite(member, account(`rushed${n}`), {
          database: appDb,
          now: at(n),
        });
      // Someone holds the sender's lock: both invites, to two accounts,
      // must wait for it. One that didn't would count 49 and go through.
      const key = `sender:${member.id}`;
      await owner`select pg_advisory_lock(hashtextextended(${key}, 0))`;
      const sending = Promise.allSettled([
        sendInvite(member, account("rushed_a"), {
          database: appDb,
          now: at(DAILY_INVITE_LIMIT),
        }),
        sendInvite(member, account("rushed_b"), {
          database: secondDb,
          now: at(DAILY_INVITE_LIMIT),
        }),
      ]);
      try {
        await waitingForLock(2);
      } finally {
        await owner`select pg_advisory_unlock(hashtextextended(${key}, 0))`;
      }
      const results = await sending;
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      const failed = results.find((result) => result.status === "rejected");
      expect((failed as PromiseRejectedResult).reason).toMatchObject({
        code: "daily_limit",
        status: 429,
      });
      expect(
        await ownerDb
          .select({ id: connectionRequests.id })
          .from(connectionRequests)
          .where(eq(connectionRequests.fromUserId, member.id))
      ).toHaveLength(DAILY_INVITE_LIMIT);
    });

    test("a handle that changed owner: the old invite stays with the old account, a new one goes to the new", async () => {
      // @moved belonged to X account 1001 when lena invited it.
      await sendInvite(members.lena, account("moved", "1001"), {
        database: appDb,
      });
      // The handle is another account's now: a lookup gives 2002.
      await sendInvite(members.lena, account("moved", "2002"), {
        database: appDb,
      });
      expect(await invitesBetween("lena", "1001")).toHaveLength(1);
      expect(await invitesBetween("lena", "2002")).toHaveLength(1);
      // Each account, once it joins, sees its own invite and not the other's.
      const first = await addMember("moved_first", { xUserId: "1001" });
      const later = await addMember("moved_later", { xUserId: "2002" });
      for (const member of [first, later]) {
        const page = await connectionsOverview(
          member,
          { received: 10, sent: 10, connected: 10 },
          appDb
        );
        expect(page.received).toHaveLength(1);
        expect(page.received[0].from.xHandle).toBe("lena");
      }
      const mine = await ownerDb
        .select({ id: connectionRequests.id })
        .from(connectionRequests)
        .where(eq(connectionRequests.toXUserId, "1001"));
      // Only the account it was sent to can accept it.
      expect(
        await refusal(acceptInvite(later, mine[0].id, { database: appDb }))
      ).toEqual(["not_found", 404]);
      await acceptInvite(first, mine[0].id, { database: appDb });
    });
  });

  describe("accepting", () => {
    test("connects the two for good, and says who the other is", async () => {
      const [invite] = await invitesBetween("jonas", "x_kiko");
      const accepted = await acceptInvite(members.kiko, invite.id, {
        database: appDb,
        now: () => new Date("2026-11-02T08:00:00Z"),
      });
      expect(accepted).toEqual({ otherMemberId: members.jonas.id });
      const pairs = await pairsOf("jonas", "kiko");
      expect(pairs).toHaveLength(1);
      expect(pairs[0].requestId).toBe(invite.id);
      expect(pairs[0].createdAt.toISOString()).toBe("2026-11-02T08:00:00.000Z");
      const [row] = await invitesBetween("jonas", "x_kiko");
      expect(row.status).toBe("accepted");
      expect(row.respondedAt?.toISOString()).toBe("2026-11-02T08:00:00.000Z");
    });

    test("an invite that is accepted, isn't mine, or isn't one: no longer available", async () => {
      const [accepted] = await invitesBetween("jonas", "x_kiko");
      const [toNewcomer] = await invitesBetween("lena", "x_newcomer");
      for (const [member, id] of [
        [members.kiko, accepted.id],
        // Addressed to another X account: not even its sender can accept it.
        [members.mira, toNewcomer.id],
        [members.lena, toNewcomer.id],
        [members.kiko, "00000000-0000-4000-8000-000000000000"],
        [members.kiko, "not-an-id"],
        [members.kiko, "'; drop table users; --"],
        [members.kiko, ""],
      ] as const)
        expect(
          await refusal(acceptInvite(member, id, { database: appDb }))
        ).toEqual(["not_found", 404]);
      expect(await pairsOf("jonas", "kiko")).toHaveLength(1);
    });

    test("a barred sender's invite (the verification round's N-26): no longer available, not listed or counted; the bar lifted, it is back as it was", async () => {
      const sender = await addMember("barred_sender");
      const invited = await addMember("barred_invitee");
      const { requestId } = await sendInvite(
        sender,
        account("barred_invitee"),
        { database: appDb }
      );
      const bar = (at: Date | null) =>
        ownerDb
          .update(users)
          .set({ barredAt: at })
          .where(eq(users.id, sender.id));
      await bar(new Date());
      const page = await connectionsOverview(
        invited,
        { received: 1_000, sent: 1_000, connected: 1_000 },
        appDb
      );
      expect(page.totals.received).toBe(0);
      expect(page.received).toEqual([]);
      expect(
        await refusal(acceptInvite(invited, requestId, { database: appDb }))
      ).toEqual(["not_found", 404]);
      expect(await pairsOf("barred_sender", "barred_invitee")).toHaveLength(0);
      const [still] = await invitesBetween("barred_sender", "x_barred_invitee");
      expect(still.status).toBe("pending");

      await bar(null);
      const back = await connectionsOverview(
        invited,
        { received: 1_000, sent: 1_000, connected: 1_000 },
        appDb
      );
      expect(back.totals.received).toBe(1);
      expect(
        await acceptInvite(invited, requestId, { database: appDb })
      ).toEqual({ otherMemberId: sender.id });
    });

    test("a bar and an accept don't cross: an accept that comes while the bar is being written waits for it, and is refused", async () => {
      const sender = await addMember("bar_racer");
      const invited = await addMember("bar_racer_invitee");
      const { requestId } = await sendInvite(
        sender,
        account("bar_racer_invitee"),
        { database: appDb }
      );
      const url = new URL(ADMIN_URL!);
      url.pathname = `/${DATABASE_NAME}`;
      const barring = postgres(url.toString(), { max: 1, onnotice: () => {} });
      // The app's one connection: the accept runs on it.
      const [{ pid: appPid }] = await app`select pg_backend_pid() as pid`;
      let commit!: () => void;
      const committed = new Promise<void>((resolve) => (commit = resolve));
      let locked!: () => void;
      const rowLocked = new Promise<void>((resolve) => (locked = resolve));
      // As member-bar.ts bars: the row locked, the bar written, then commit.
      const barred = barring.begin(async (sql) => {
        await sql`select id from users where id = ${sender.id} for update`;
        await sql`update users set barred_at = now() where id = ${sender.id}`;
        locked();
        await committed;
      });
      try {
        await rowLocked;
        const accepting = acceptInvite(invited, requestId, {
          database: appDb,
        }).then(
          () => null,
          (thrown: unknown) => thrown
        );
        // The accept waits on the sender's row (a row's lock is waited for
        // as its writer's transaction id, which names no database).
        for (let tries = 0; ; tries++) {
          const [row] = await owner`
            select count(*)::int as waiting from pg_locks
            where not granted and pid = ${appPid}`;
          if (row.waiting > 0) break;
          if (tries > 500) throw new Error("The accept never waited");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        commit();
        await barred;
        const error = await accepting;
        expect(error).toBeInstanceOf(InviteError);
        expect((error as InviteError).code).toBe("not_found");
        expect(await pairsOf("bar_racer", "bar_racer_invitee")).toHaveLength(0);
      } finally {
        commit();
        await barred.catch(() => undefined);
        await barring.end();
      }
    }, 20_000);

    test("an invite that phase 1 left ignored or withdrawn can't be accepted: only one that is pending", async () => {
      const sender = await addMember("gone_quiet");
      const invited = await addMember("late_reader");
      for (const status of ["ignored", "withdrawn"] as const) {
        const [invite] = await ownerDb
          .insert(connectionRequests)
          .values({
            fromUserId: sender.id,
            toXUserId: invited.xUserId,
            toXHandle: "late_reader",
            status,
            respondedAt: new Date(),
          })
          .returning({ id: connectionRequests.id });
        expect(
          await refusal(acceptInvite(invited, invite.id, { database: appDb }))
        ).toEqual(["not_found", 404]);
        const [row] = await ownerDb
          .select({ status: connectionRequests.status })
          .from(connectionRequests)
          .where(eq(connectionRequests.id, invite.id));
        expect(row.status).toBe(status);
      }
      expect(await pairsOf("gone_quiet", "late_reader")).toEqual([]);
    });

    test("two accepts of one invite at once leave one connection", async () => {
      const invite = await sendInvite(members.otto, account("jonas"), {
        database: appDb,
      });
      const results = await Promise.allSettled([
        acceptInvite(members.jonas, invite.requestId, { database: appDb }),
        acceptInvite(members.jonas, invite.requestId, {
          database: secondDb,
        }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      const failed = results.find((result) => result.status === "rejected");
      expect((failed as PromiseRejectedResult).reason).toBeInstanceOf(
        InviteError
      );
      expect(await pairsOf("otto", "jonas")).toHaveLength(1);
    });

    test("two invites that crossed are both closed by one accept", async () => {
      // As phase 1 could leave them: each invited the other.
      const [fromOtto] = await ownerDb
        .insert(connectionRequests)
        .values({
          fromUserId: members.otto.id,
          toXUserId: "x_busy",
          toXHandle: "busy",
        })
        .returning({ id: connectionRequests.id });
      await ownerDb.insert(connectionRequests).values({
        fromUserId: members.busy.id,
        toXUserId: "x_otto",
        toXHandle: "otto",
      });
      await acceptInvite(members.busy, fromOtto.id, { database: appDb });
      expect(await pairsOf("otto", "busy")).toHaveLength(1);
      const [theirs] = await invitesBetween("otto", "x_busy");
      const [mine] = await invitesBetween("busy", "x_otto");
      expect([theirs.status, mine.status]).toEqual(["accepted", "accepted"]);
      // The other one can't make a second connection.
      expect(
        await refusal(acceptInvite(members.otto, mine.id, { database: appDb }))
      ).toEqual(["not_found", 404]);
    });

    test("two invites that crossed, accepted from both sides at once: one connection, and neither accept is left hanging on the other", async () => {
      // Each accept locks its own invite and then closes the other one. In
      // the wrong order the two would wait for each other until the
      // database ends one of them: the lock on the pair comes first.
      for (const round of [1, 2, 3]) {
        const a = await addMember(`cross_a${round}`);
        const b = await addMember(`cross_b${round}`);
        const [fromA] = await ownerDb
          .insert(connectionRequests)
          .values({
            fromUserId: a.id,
            toXUserId: b.xUserId,
            toXHandle: `cross_b${round}`,
          })
          .returning({ id: connectionRequests.id });
        const [fromB] = await ownerDb
          .insert(connectionRequests)
          .values({
            fromUserId: b.id,
            toXUserId: a.xUserId,
            toXHandle: `cross_a${round}`,
          })
          .returning({ id: connectionRequests.id });
        const results = await Promise.allSettled([
          acceptInvite(a, fromB.id, { database: appDb }),
          acceptInvite(b, fromA.id, { database: secondDb }),
        ]);
        // One goes through. The other does too, or finds its invite closed
        // by the first: never anything else.
        expect(
          results.filter((result) => result.status === "fulfilled").length
        ).toBeGreaterThanOrEqual(1);
        for (const result of results)
          if (result.status === "rejected") {
            expect(result.reason).toBeInstanceOf(InviteError);
            expect((result.reason as InviteError).code).toBe("not_found");
          }
        expect(
          await pairsOf(`cross_a${round}`, `cross_b${round}`)
        ).toHaveLength(1);
        const both = [
          ...(await invitesBetween(`cross_a${round}`, b.xUserId)),
          ...(await invitesBetween(`cross_b${round}`, a.xUserId)),
        ];
        expect(both.map((invite) => invite.status)).toEqual([
          "accepted",
          "accepted",
        ]);
      }
    });

    test("two invites sent to each other at once: one stands", async () => {
      const a = await addMember("left");
      const b = await addMember("right");
      const results = await Promise.allSettled([
        sendInvite(a, account("right"), { database: appDb }),
        sendInvite(b, account("left"), { database: secondDb }),
      ]);
      expect(results.map((result) => result.status).sort()).toEqual([
        "fulfilled",
        "rejected",
      ]);
      const between = [
        ...(await invitesBetween("left", "x_right")),
        ...(await invitesBetween("right", "x_left")),
      ];
      // The one that stands is open, and the other was told to accept it.
      expect(between.map((invite) => invite.status)).toEqual(["pending"]);
      const failed = results.find((result) => result.status === "rejected");
      expect((failed as PromiseRejectedResult).reason).toMatchObject({
        code: "they_invited_you",
        status: 409,
      });
    });
  });

  describe("Bench's own test accounts for the trial launch", () => {
    /** A member with a token number of the trial range, as a listed account gets at sign-up. */
    async function addTrialMember(
      handle: string,
      tokenNumber: number,
      xUserId = `x_${handle}`
    ) {
      const [row] = await owner`
        insert into users (x_user_id, x_handle, token_number)
        overriding system value values (${xUserId}, ${handle}, ${tokenNumber})
        returning id`;
      members[handle] = { id: row.id as string, xUserId, tokenNumber };
      return members[handle];
    }
    const sent = (from: string, to: Invitee, trialXUserIds?: string[]) =>
      sendInvite(members[from], to, { database: appDb, trialXUserIds });

    // Connections can never be removed, so the rule is held where they are made.
    test("they connect only with each other: an invite to or from anyone else is never sent", async () => {
      await addTrialMember("trialone", 99_000_001);
      await addTrialMember("trialtwo", 99_000_002);
      await addMember("nelly");

      // A test account invites a member; a member invites a test account.
      expect(await refusal(sent("trialone", account("nelly")))).toEqual([
        "not_invitable",
        403,
      ]);
      expect(await refusal(sent("nelly", account("trialone")))).toEqual([
        "not_invitable",
        403,
      ]);
      expect(await invitesBetween("trialone", "x_nelly")).toEqual([]);
      expect(await invitesBetween("nelly", "x_trialone")).toEqual([]);

      // Two test accounts: sent, accepted, connected, like any two members.
      const invite = await sent("trialone", account("trialtwo"));
      await acceptInvite(members.trialtwo, invite.requestId, {
        database: appDb,
      });
      expect(await pairsOf("trialone", "trialtwo")).toHaveLength(1);
    });

    test("an X account that hasn't signed up is on the side the settings' list puts it: there its number will come from", async () => {
      const [listed] = TEST_TRIAL_X_USER_IDS;
      await addMember("norah");
      // A member invites a listed account; a test account invites one that isn't listed.
      expect(
        await refusal(sent("norah", account("benchtest", listed)))
      ).toEqual(["not_invitable", 403]);
      expect(await refusal(sent("trialone", account("stranger")))).toEqual([
        "not_invitable",
        403,
      ]);
      // The other way round both go out: a test account to a listed one, a member to anyone else.
      expect(
        (await sent("trialone", account("benchtest", listed))).requestId
      ).toBeString();
      expect((await sent("norah", account("stranger"))).requestId).toBeString();
      // The list is the setting's: with nobody on it, the same account is invited like anyone.
      expect(
        (await sent("nelly", account("benchtest", listed), [])).requestId
      ).toBeString();
    });

    test("what says who is a test account is the token number: an account that left the list stays one, and a member who was put on it stays a member", async () => {
      const [listed, alsoListed] = TEST_TRIAL_X_USER_IDS;
      // A trial number, and not on the list (any more).
      await addTrialMember("offlist", 99_000_003);
      expect(await refusal(sent("nelly", account("offlist")))).toEqual([
        "not_invitable",
        403,
      ]);
      expect(await refusal(sent("offlist", account("nelly")))).toEqual([
        "not_invitable",
        403,
      ]);
      expect(
        (await sent("offlist", account("trialtwo"))).requestId
      ).toBeString();
      // A member's number, and on the list: signed up before it was listed.
      await addMember("early", { xUserId: alsoListed });
      expect(isTrialTokenNumber(members.early.tokenNumber)).toBe(false);
      expect((await sent("early", account("nelly"))).requestId).toBeString();
      expect(await refusal(sent("early", account("trialtwo")))).toEqual([
        "not_invitable",
        403,
      ]);
      expect(
        await refusal(sent("trialtwo", account("early", alsoListed)))
      ).toEqual(["not_invitable", 403]);
      expect(listed).not.toBe(alsoListed);
    });

    test("an invite that crosses the line once its receiver has signed up can't be accepted, either way", async () => {
      // Sent while its receiver had no number: a member's to an account
      // that then got a trial number, and a test account's to one that
      // then got a member's.
      await addMember("mona");
      await addTrialMember("late", 99_000_004);
      await addMember("plain");
      const [fromMember] = await ownerDb
        .insert(connectionRequests)
        .values({
          fromUserId: members.mona.id,
          toXUserId: "x_late",
          toXHandle: "late",
        })
        .returning({ id: connectionRequests.id });
      const [fromTrial] = await ownerDb
        .insert(connectionRequests)
        .values({
          fromUserId: members.trialone.id,
          toXUserId: "x_plain",
          toXHandle: "plain",
        })
        .returning({ id: connectionRequests.id });
      expect(
        await refusal(
          acceptInvite(members.late, fromMember.id, { database: appDb })
        )
      ).toEqual(["not_found", 404]);
      expect(
        await refusal(
          acceptInvite(members.plain, fromTrial.id, { database: appDb })
        )
      ).toEqual(["not_found", 404]);
      expect(await pairsOf("mona", "late")).toEqual([]);
      expect(await pairsOf("trialone", "plain")).toEqual([]);
      // Both invites stand as they were: nothing was written.
      for (const { id } of [fromMember, fromTrial]) {
        const [row] = await ownerDb
          .select({ status: connectionRequests.status })
          .from(connectionRequests)
          .where(eq(connectionRequests.id, id));
        expect(row.status).toBe("pending");
      }
    });
  });

  describe("what the Connections page lists", () => {
    const everything = { received: 1_000, sent: 1_000, connected: 1_000 };

    test("invites received show who sent them, and nothing of their token or their Bench account", async () => {
      await ownerDb
        .update(users)
        .set({
          benchHandle: "lena.b",
          name: "Lena B",
          xName: "Lena on X",
          xAvatarUrl: "https://pbs.twimg.com/lena_normal.jpg",
          email: "lena@example.com",
        })
        .where(eq(users.id, members.lena.id));
      const guest = await addMember("newcomer");
      const page = await connectionsOverview(guest, everything, appDb);
      expect(page.totals).toEqual({ received: 1, sent: 0, connected: 0 });
      expect(page.received).toHaveLength(1);
      // Who sent it: the picture, the name and the X handle (decided
      // 2026-11-27). Not their token's number, nor their Bench handle.
      expect(page.received[0].from).toEqual({
        xHandle: "lena",
        name: "Lena B",
        avatarUrl: "https://pbs.twimg.com/lena_200x200.jpg",
      });
      expect(Object.keys(page.received[0]).sort()).toEqual([
        "at",
        "from",
        "requestId",
      ]);
      expect(JSON.stringify(page.received)).not.toContain("tokenNumber");
      expect(JSON.stringify(page.received)).not.toContain("lena.b");
      expect(JSON.stringify(page)).not.toContain("lena@example.com");
      expect(JSON.stringify(page)).not.toContain(members.lena.id);
    });

    test("invites sent show the account as it was when invited, and nothing of who it is on Bench", async () => {
      const page = await connectionsOverview(members.lena, everything, appDb);
      const toNewcomer = page.sent.find((row) => row.to.xHandle === "newcomer");
      expect(toNewcomer?.to).toEqual({
        xHandle: "newcomer",
        name: "The newcomer",
        avatarUrl: "https://pbs.twimg.com/newcomer_200x200.jpg",
      });
      // The newcomer has joined since: their token number isn't the sender's to see.
      expect(JSON.stringify(page.sent)).not.toContain("tokenNumber");
      expect(JSON.stringify(page.sent)).not.toContain(members.newcomer.id);
      // Accepted invites are no longer among them.
      expect(page.sent.some((row) => row.to.xHandle === "mira")).toBe(false);
      expect(page.totals.sent).toBe(page.sent.length);
    });

    test("connections show the other person, whoever invited whom, the newest first", async () => {
      const lena = await connectionsOverview(members.lena, everything, appDb);
      expect(lena.connected.map((row) => row.person.xHandle).sort()).toEqual([
        "mira",
        "moved_first",
      ]);
      const times = lena.connected.map((row) => row.at);
      expect([...times].sort((a, b) => b - a)).toEqual(times);
      const mira = await connectionsOverview(members.mira, everything, appDb);
      expect(mira.connected.map((row) => row.person.tokenNumber)).toEqual([
        members.lena.tokenNumber,
      ]);
      expect(mira.totals).toEqual({ received: 0, sent: 0, connected: 1 });
    });

    test("an invite ignored in phase 1 still waits for its sender, and shows nothing to the invited", async () => {
      const sender = await addMember("patient");
      const invited = await addMember("ignorer");
      await ownerDb.insert(connectionRequests).values({
        fromUserId: sender.id,
        toXUserId: invited.xUserId,
        toXHandle: "ignorer",
        status: "ignored",
        respondedAt: new Date(),
      });
      const theirs = await connectionsOverview(sender, everything, appDb);
      expect(theirs.sent.map((row) => row.to.xHandle)).toEqual(["ignorer"]);
      const mine = await connectionsOverview(invited, everything, appDb);
      expect(mine.received).toEqual([]);
      expect(mine.totals.received).toBe(0);
    });

    test("a person is shown by the name they chose, or by the one X gave where they chose none", async () => {
      const reader = await addMember("reader");
      await addMember("chose", { name: "Chosen Name", xName: "X Name" });
      await addMember("didnt", { xName: "Only X Name" });
      await addMember("nameless");
      for (const sender of ["chose", "didnt", "nameless"])
        await sendInvite(members[sender], account("reader"), {
          database: appDb,
        });
      const overview = await connectionsOverview(reader, everything, appDb);
      expect(
        Object.fromEntries(
          overview.received.map((row) => [row.from.xHandle, row.from.name])
        )
      ).toEqual({
        chose: "Chosen Name",
        didnt: "Only X Name",
        nameless: null,
      });
    });

    test("a list holds one page unless more is asked for, and its total says how many there are", async () => {
      const first = await connectionsOverview(
        members.busy,
        { received: 0, sent: 0, connected: 0 },
        appDb
      );
      expect(first.sent).toHaveLength(CONNECTIONS_PAGE);
      expect(first.totals.sent).toBe(DAILY_INVITE_LIMIT + 1);
      // More than a page, fewer than were sent (the day's limit and one).
      const asked = CONNECTIONS_PAGE + 5;
      expect(asked).toBeLessThan(DAILY_INVITE_LIMIT + 1);
      const more = await connectionsOverview(
        members.busy,
        { received: 10, sent: asked, connected: 10 },
        appDb
      );
      expect(more.sent).toHaveLength(asked);
      // The same rows first, then the next ones: the newest first.
      expect(more.sent.slice(0, CONNECTIONS_PAGE)).toEqual(first.sent);
      expect(more.sent[0].to.xHandle).toBe(`guest${DAILY_INVITE_LIMIT}`);
      // Whatever is asked for, a list has an upper bound.
      for (const asked of [-5, 1.5, Number.NaN, 1e9]) {
        const page = await connectionsOverview(
          members.busy,
          { received: asked, sent: asked, connected: asked },
          appDb
        );
        expect(page.sent.length).toBeGreaterThanOrEqual(CONNECTIONS_PAGE);
        expect(page.sent.length).toBeLessThanOrEqual(DAILY_INVITE_LIMIT + 1);
      }
    });

    test("a connection who is closing soon carries until when, while it shows; an invite's sender never does", async () => {
      const watcher = await addMember("watcher");
      const closer = await addMember("closer");
      const quiet = await addMember("quiet");
      const asker = await addMember("asker");
      for (const other of [closer, quiet]) {
        const { requestId } = await sendInvite(other, account("watcher"), {
          database: appDb,
        });
        await acceptInvite(watcher, requestId, { database: appDb });
      }
      // An invite that waits: its sender isn't a connection.
      await sendInvite(asker, account("watcher"), { database: appDb });
      const at = new Date("2026-11-27T10:00:00.750Z");
      await pressClosingSoon(closer.id, at, appDb);
      await pressClosingSoon(asker.id, at, appDb);
      // Rounded up to the second: a page counts it as over only once a press is taken again.
      const until = Math.ceil(
        (at.getTime() + CLOSING_SOON_SECONDS * 1000) / 1000
      );

      const listed = async (now: Date) => {
        const page = await connectionsOverview(watcher, everything, appDb, now);
        return {
          connected: Object.fromEntries(
            page.connected.map((row) => [
              row.person.xHandle,
              row.closingSoonUntil,
            ])
          ),
          received: page.received,
        };
      };
      const soon = await listed(new Date(at.getTime() + 60_000));
      expect(soon.connected).toEqual({ closer: until, quiet: null });
      // The sender of the invite that waits pressed too: nothing of it is listed.
      expect(soon.received.map((row) => row.from.xHandle)).toEqual(["asker"]);
      expect(Object.keys(soon.received[0]).sort()).toEqual([
        "at",
        "from",
        "requestId",
      ]);
      expect(JSON.stringify(soon.received)).not.toContain("closingSoon");
      expect(JSON.stringify(soon.received)).not.toContain(String(until));
      // Up to the signal's last millisecond, and not from then on.
      const window = CLOSING_SOON_SECONDS * 1000;
      expect(
        (await listed(new Date(at.getTime() + window - 1))).connected
      ).toEqual({
        closer: until,
        quiet: null,
      });
      expect((await listed(new Date(at.getTime() + window))).connected).toEqual(
        {
          closer: null,
          quiet: null,
        }
      );
      // The closer's own list says nothing of their own signal.
      const own = await connectionsOverview(
        closer,
        everything,
        appDb,
        new Date(at.getTime() + 60_000)
      );
      expect(own.connected.map((row) => row.closingSoonUntil)).toEqual([null]);
    });

    test("a connection whose circle shows comes first, so that it is on the first page whatever the list's length", async () => {
      const crowded = await addMember("crowded");
      const oldest = await addMember("oldest");
      const join = async (other: InviteMember, at: Date) => {
        const { requestId } = await sendInvite(other, account("crowded"), {
          database: appDb,
          now: () => at,
        });
        await acceptInvite(crowded, requestId, {
          database: appDb,
          now: () => at,
        });
      };
      const start = Date.UTC(2026, 10, 1);
      await join(oldest, new Date(start));
      for (let n = 1; n <= CONNECTIONS_PAGE + 2; n++)
        await join(await addMember(`newer${n}`), new Date(start + n * 60_000));
      const firstPage = async (now: Date) =>
        (
          await connectionsOverview(
            crowded,
            { received: 0, sent: 0, connected: 0 },
            appDb,
            now
          )
        ).connected.map((row) => row.person.xHandle);

      const before = await firstPage(new Date(start + 3_600_000));
      expect(before).toHaveLength(CONNECTIONS_PAGE);
      expect(before).not.toContain("oldest");
      expect(before[0]).toBe(`newer${CONNECTIONS_PAGE + 2}`);

      const pressed = new Date(start + 3_600_000);
      await pressClosingSoon(oldest.id, pressed, appDb);
      const during = await firstPage(new Date(pressed.getTime() + 60_000));
      expect(during[0]).toBe("oldest");
      // The rest keep their order, the newest first.
      expect(during.slice(1)).toEqual(before.slice(0, CONNECTIONS_PAGE - 1));

      // Once the signal has ended, it goes back to its place.
      const window = CLOSING_SOON_SECONDS * 1000;
      expect(await firstPage(new Date(pressed.getTime() + window))).toEqual(
        before
      );
    });
  });
});

describe("how many rows of a list are read", () => {
  test("what was asked for, between one page and the most rows; anything that is no count is one page", () => {
    expect(listSize(CONNECTIONS_PAGE)).toBe(CONNECTIONS_PAGE);
    expect(listSize(30)).toBe(30);
    expect(listSize(CONNECTIONS_MAX_ROWS)).toBe(CONNECTIONS_MAX_ROWS);
    // No request reads more than this, whatever it asks for.
    expect(listSize(CONNECTIONS_MAX_ROWS + 1)).toBe(CONNECTIONS_MAX_ROWS);
    expect(listSize(1e9)).toBe(CONNECTIONS_MAX_ROWS);
    for (const asked of [0, 1, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY])
      expect(listSize(asked)).toBe(CONNECTIONS_PAGE);
    expect(CONNECTIONS_MAX_ROWS).toBe(1_000);
  });

  test("the page counts with the server's numbers: a page of rows, and the most rows", () => {
    // The page works out from these what "Load more" can still bring.
    expect(CONNECTIONS_PAGE_SIZE).toBe(CONNECTIONS_PAGE);
    expect(CONNECTIONS_MOST_ROWS).toBe(CONNECTIONS_MAX_ROWS);
  });
});
