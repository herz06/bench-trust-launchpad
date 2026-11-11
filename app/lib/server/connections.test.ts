/**
 * connections.ts against a real Postgres, in its own database
 * (bench_test_connections), created and dropped here. Needs a superuser URL,
 * and skips without one:
 *   TEST_DATABASE_URL=postgres://postgres:postgres@localhost:5433/postgres npm test
 * Run it on Linux (WSL or CI): database tests hang under Bun on Windows.
 */
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectionRequests, connections, users } from "@bench-network/db";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import "./test-env";
import {
  areConnected,
  CONNECTION_COUNTS_STEP_MINUTES,
  connectionCounts,
  SHARED_CONNECTIONS_LIMIT,
  sharedConnections,
} from "./connections";
import type { Database } from "./db";

const ADMIN_URL = process.env.TEST_DATABASE_URL;
const DATABASE_NAME = "bench_test_connections";
const MIGRATIONS = fileURLToPath(
  new URL("../../../packages/db/migrations", import.meta.url)
);
const run = ADMIN_URL ? describe : describe.skip;

run("connections: who is connected to whom", () => {
  let admin: postgres.Sql;
  let sql: postgres.Sql;
  let database: Database;
  const ids: Record<string, string> = {};

  /** Each member's token number, by handle. */
  const numbers: Record<string, number> = {};

  async function addMember(handle: string) {
    const [row] = await database
      .insert(users)
      .values({ xUserId: `x_${handle}`, xHandle: handle })
      .returning({ id: users.id, tokenNumber: users.tokenNumber });
    ids[handle] = row.id;
    numbers[handle] = row.tokenNumber;
  }

  /** An accepted invite from `from` to `to`, and their connection row (smaller id first). */
  async function connect(from: string, to: string) {
    const [invite] = await database
      .insert(connectionRequests)
      .values({
        fromUserId: ids[from],
        toXUserId: `x_${to}`,
        toXHandle: to,
        status: "accepted",
        respondedAt: new Date(),
      })
      .returning({ id: connectionRequests.id });
    const [userAId, userBId] =
      ids[from] < ids[to] ? [ids[from], ids[to]] : [ids[to], ids[from]];
    await database
      .insert(connections)
      .values({ userAId, userBId, requestId: invite.id });
  }

  beforeAll(async () => {
    admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
    await admin
      .unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin.unsafe(`create database "${DATABASE_NAME}"`).simple();
    const url = new URL(ADMIN_URL!);
    url.pathname = `/${DATABASE_NAME}`;
    sql = postgres(url.toString(), { max: 1, onnotice: () => {} });
    database = drizzle(sql);
    await migrate(database, { migrationsFolder: MIGRATIONS });

    for (const handle of ["lena", "mira", "jonas", "kiko"])
      await addMember(handle);
    // lena invited mira, and kiko invited lena; jonas has no connection.
    await connect("lena", "mira");
    await connect("kiko", "lena");
  }, 60_000);

  afterAll(async () => {
    await sql?.end();
    await admin
      ?.unsafe(`drop database if exists "${DATABASE_NAME}" with (force)`)
      .simple();
    await admin?.end();
  }, 60_000);

  test("a connection works both ways, whoever invited whom", async () => {
    for (const [a, b] of [
      ["lena", "mira"],
      ["mira", "lena"],
      ["kiko", "lena"],
      ["lena", "kiko"],
    ]) {
      expect(await areConnected(ids[a], ids[b], database)).toBe(true);
    }
  });

  test("members without a connection row aren't connected", async () => {
    expect(await areConnected(ids.mira, ids.kiko, database)).toBe(false);
    expect(await areConnected(ids.jonas, ids.lena, database)).toBe(false);
    expect(await areConnected(ids.lena, ids.jonas, database)).toBe(false);
  });

  test("ids in upper case name the same members", async () => {
    expect(
      await areConnected(
        ids.lena.toUpperCase(),
        ids.mira.toUpperCase(),
        database
      )
    ).toBe(true);
  });

  test("never connected to oneself; a malformed or unknown id is no member", async () => {
    expect(await areConnected(ids.lena, ids.lena, database)).toBe(false);
    expect(await areConnected(ids.lena, "not-a-member", database)).toBe(false);
    expect(
      await areConnected("'; drop table users; --", ids.lena, database)
    ).toBe(false);
    expect(
      await areConnected(
        ids.lena,
        "00000000-0000-4000-8000-000000000000",
        database
      )
    ).toBe(false);
  });

  describe("how many connections, and which of them a viewer shares", () => {
    const UNKNOWN = "00000000-0000-4000-8000-000000000000";
    /** A mark after everything these tests wrote: every connection counts. */
    const LATER = new Date(Date.now() + 24 * 60 * 60_000);

    beforeAll(async () => {
      // vera looks. anton, berta and olga are her connections. otto is
      // connected to anton and berta, olga to anton, anton to berta. oskar
      // and fremd are connected to each other and to nobody vera knows.
      //
      // Their ids are given, by their first byte, so that each side of a
      // pair is covered whatever ids a run would draw: a pair is stored
      // smaller id first, and vera's lies between anton's and olga's on the
      // one side and berta's on the other, while berta's is the larger one
      // in every pair of hers.
      for (const [handle, at] of [
        ["vera", "80"],
        ["anton", "10"],
        ["berta", "f0"],
        ["otto", "90"],
        ["olga", "20"],
        ["oskar", "30"],
        ["fremd", "a0"],
      ]) {
        const [row] = await database
          .insert(users)
          .values({
            id: `${at}000000-0000-4000-8000-000000000000`,
            xUserId: `x_${handle}`,
            xHandle: handle,
          })
          .returning({ id: users.id, tokenNumber: users.tokenNumber });
        ids[handle] = row.id;
        numbers[handle] = row.tokenNumber;
      }
      for (const [from, to] of [
        ["vera", "anton"],
        ["berta", "vera"],
        ["vera", "olga"],
        ["anton", "otto"],
        ["otto", "berta"],
        ["olga", "anton"],
        ["anton", "berta"],
        ["oskar", "fremd"],
      ])
        await connect(from, to);
    }, 60_000);

    /** `handles`' token numbers, lowest first. */
    const numbersOf = (...handles: string[]) =>
      handles.map((handle) => numbers[handle]).sort((a, b) => a - b);

    test("the pairs are stored as the tests take them to be: vera on either side, berta always second", async () => {
      const pairs = await sql<{ a: string; b: string }[]>`
        select user_a_id as a, user_b_id as b from connections
        where user_a_id = ${ids.vera} or user_b_id = ${ids.vera}
           or user_a_id = ${ids.berta} or user_b_id = ${ids.berta}`;
      const sides = (handle: string) => ({
        first: pairs.filter((pair) => pair.a === ids[handle]).length,
        second: pairs.filter((pair) => pair.b === ids[handle]).length,
      });
      // vera: first with berta, second with anton and olga.
      expect(sides("vera")).toEqual({ first: 1, second: 2 });
      // berta: second with vera, otto and anton.
      expect(sides("berta")).toEqual({ first: 0, second: 3 });
    });

    test("a count for every member asked about, whichever side of the pair they are stored on", async () => {
      const handles = [
        "vera",
        "anton",
        "berta",
        "otto",
        "olga",
        "oskar",
        "fremd",
        "jonas",
        "lena",
      ];
      const counts = await connectionCounts(
        handles.map((handle) => ids[handle]),
        database,
        LATER
      );
      expect(
        Object.fromEntries(
          handles.map((handle) => [handle, counts.get(ids[handle])])
        )
      ).toEqual({
        vera: 3,
        anton: 4,
        berta: 3,
        otto: 2,
        olga: 2,
        oskar: 1,
        fremd: 1,
        // Without a connection: 0, not absent.
        jonas: 0,
        // lena's two are from the tests above.
        lena: 2,
      });
      expect(counts.size).toBe(handles.length);
    });

    test("an id that names nobody counts 0, one that is no id is left out, and each member is counted once", async () => {
      const counts = await connectionCounts(
        [
          ids.vera,
          ids.vera.toUpperCase(),
          UNKNOWN,
          "not-a-member",
          "'; drop table users; --",
        ],
        database,
        LATER
      );
      expect(counts).toEqual(
        new Map([
          [ids.vera, 3],
          [UNKNOWN, 0],
        ])
      );
      expect(await connectionCounts([], database)).toEqual(new Map());
      expect(await connectionCounts(["not-a-member"], database)).toEqual(
        new Map()
      );
    });

    test("a count moves with the 10-minute mark of the database's clock, not with the connection", async () => {
      expect(CONNECTION_COUNTS_STEP_MINUTES).toBe(10);
      // Everything above was written within this test run: after the last
      // mark, unless the run straddles one. So nothing of it counts yet,
      // except in such a run, which the second half below doesn't mind.
      const [{ since_mark: sinceMark }] = await sql<{ since_mark: number }[]>`
        select extract(epoch from now() - date_bin(interval '10 minutes', now(), timestamptz 'epoch'))::float8 as since_mark`;
      const now = await connectionCounts([ids.vera, ids.anton], database);
      // The run began less than a minute ago: if the last mark is older than
      // that, none of this run's connections is counted.
      if (sinceMark > 60)
        expect(now).toEqual(
          new Map([
            [ids.vera, 0],
            [ids.anton, 0],
          ])
        );

      // Two members who connected well before the last mark, and two who
      // connected after it.
      for (const handle of ["early_a", "early_b", "late_a", "late_b"])
        await addMember(handle);
      const pair = async (a: string, b: string, createdAt: Date | null) => {
        const [invite] = await database
          .insert(connectionRequests)
          .values({
            fromUserId: ids[a],
            toXUserId: `x_${b}`,
            toXHandle: b,
            status: "accepted",
            respondedAt: new Date(),
          })
          .returning({ id: connectionRequests.id });
        const [userAId, userBId] =
          ids[a] < ids[b] ? [ids[a], ids[b]] : [ids[b], ids[a]];
        await database.insert(connections).values({
          userAId,
          userBId,
          requestId: invite.id,
          ...(createdAt ? { createdAt } : {}),
        });
      };
      // 11 minutes ago: before the last mark, whenever this runs.
      await pair("early_a", "early_b", new Date(Date.now() - 11 * 60_000));
      // As a connection is written: at the database's now.
      await pair("late_a", "late_b", null);
      const counted = await connectionCounts(
        ["early_a", "early_b", "late_a", "late_b"].map((h) => ids[h]),
        database
      );
      expect([counted.get(ids.early_a), counted.get(ids.early_b)]).toEqual([
        1, 1,
      ]);
      // Written this instant: not counted until the next mark has passed.
      // (A write in the very microsecond of a mark would count: once in
      // 600 million.)
      expect([counted.get(ids.late_a), counted.get(ids.late_b)]).toEqual([
        0, 0,
      ]);
    });

    test("with the mark given: what was connected up to it counts, to the instant, and nothing after", async () => {
      for (const handle of ["mark_a", "mark_b", "mark_c"])
        await addMember(handle);
      const at = (iso: string) => new Date(iso);
      const pair = async (a: string, b: string, createdAt: Date) => {
        const [invite] = await database
          .insert(connectionRequests)
          .values({
            fromUserId: ids[a],
            toXUserId: `x_${b}`,
            toXHandle: b,
            status: "accepted",
            respondedAt: createdAt,
          })
          .returning({ id: connectionRequests.id });
        const [userAId, userBId] =
          ids[a] < ids[b] ? [ids[a], ids[b]] : [ids[b], ids[a]];
        await database
          .insert(connections)
          .values({ userAId, userBId, requestId: invite.id, createdAt });
      };
      await pair("mark_a", "mark_b", at("2026-11-11T10:03:00Z"));
      await pair("mark_a", "mark_c", at("2026-11-11T10:10:00Z"));
      await pair("mark_b", "mark_c", at("2026-11-11T10:10:00.001Z"));
      const members = ["mark_a", "mark_b", "mark_c"].map((h) => ids[h]);
      const countsAt = async (iso: string) => {
        const counts = await connectionCounts(members, database, at(iso));
        return members.map((id) => counts.get(id));
      };
      expect(await countsAt("2026-11-11T10:00:00Z")).toEqual([0, 0, 0]);
      expect(await countsAt("2026-11-11T10:09:59.999Z")).toEqual([1, 1, 0]);
      // Made exactly at the mark: counted with it.
      expect(await countsAt("2026-11-11T10:10:00Z")).toEqual([2, 1, 1]);
      expect(await countsAt("2026-11-11T10:20:00Z")).toEqual([2, 2, 2]);
    });

    test("which of the viewer's connections are connected to each owner, as their token numbers", async () => {
      const shared = await sharedConnections(
        ids.vera,
        ["otto", "olga", "oskar", "fremd", "anton", "berta", "vera"].map(
          (handle) => ids[handle]
        ),
        database
      );
      expect(shared).toEqual(
        new Map([
          // Both of vera's connections who know otto. vera doesn't know him.
          [ids.otto, numbersOf("anton", "berta")],
          // olga is vera's own connection: anton knows her too. vera herself
          // is never listed.
          [ids.olga, numbersOf("anton")],
          [ids.anton, numbersOf("berta", "olga")],
          [ids.berta, numbersOf("anton")],
          // vera's own token: every one of her connections is connected to her.
          [ids.vera, numbersOf("anton", "berta", "olga")],
          // oskar and fremd: nobody vera is connected to knows them. Absent.
        ])
      );
    });

    test("only the owners asked about, and only through the viewer's own connections", async () => {
      // fremd looks: oskar is their one connection, and knows nobody else.
      expect(
        await sharedConnections(
          ids.fremd,
          [ids.otto, ids.olga, ids.anton, ids.vera],
          database
        )
      ).toEqual(new Map());
      // fremd's own token: oskar is connected to fremd.
      expect(
        await sharedConnections(ids.fremd, [ids.fremd, ids.oskar], database)
      ).toEqual(new Map([[ids.fremd, numbersOf("oskar")]]));
      // otto looks at olga: anton, whom otto is connected to, knows her.
      expect(await sharedConnections(ids.otto, [ids.olga], database)).toEqual(
        new Map([[ids.olga, numbersOf("anton")]])
      );
      // Asked about one owner, the answer holds no other.
      expect(await sharedConnections(ids.vera, [ids.otto], database)).toEqual(
        new Map([[ids.otto, numbersOf("anton", "berta")]])
      );
      // A member without a connection shares none.
      expect(
        await sharedConnections(ids.jonas, [ids.otto, ids.jonas], database)
      ).toEqual(new Map());
    });

    test("ids in upper case name the same members; a malformed or unknown id names nobody", async () => {
      expect(
        await sharedConnections(
          ids.vera.toUpperCase(),
          [ids.otto.toUpperCase()],
          database
        )
      ).toEqual(new Map([[ids.otto, numbersOf("anton", "berta")]]));
      for (const viewer of ["not-a-member", "'; drop table users; --", ""])
        expect(await sharedConnections(viewer, [ids.otto], database)).toEqual(
          new Map()
        );
      expect(await sharedConnections(UNKNOWN, [ids.otto], database)).toEqual(
        new Map()
      );
      expect(
        await sharedConnections(
          ids.vera,
          [UNKNOWN, "not-a-member", "'; drop table users; --"],
          database
        )
      ).toEqual(new Map());
      expect(await sharedConnections(ids.vera, [], database)).toEqual(
        new Map()
      );
      // Nothing was dropped.
      expect(await areConnected(ids.vera, ids.anton, database)).toBe(true);
    });

    test("an answer has a ceiling", () => {
      expect(SHARED_CONNECTIONS_LIMIT).toBe(20_000);
    });
  });
});

describe("connections when the database fails", () => {
  const VIEWER = "11111111-1111-4111-8111-111111111111";
  const OWNER = "22222222-2222-4222-8222-222222222222";
  /** As drizzle fails: the statement and its parameters in the message. */
  const failing = {
    execute: () =>
      Promise.reject(
        Object.assign(
          new Error(`Failed query: select ...\nparams: ${VIEWER},{${OWNER}}`),
          { cause: Object.assign(new Error("refused"), { code: "57P03" }) }
        )
      ),
  } as unknown as Database;

  test("the error names no member: only that the database couldn't be read, and its code", async () => {
    for (const read of [
      () => connectionCounts([OWNER], failing),
      () => sharedConnections(VIEWER, [OWNER], failing),
    ]) {
      const failure = (await read().catch(
        (caught: unknown) => caught
      )) as Error;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe(
        "connections: the database could not be read (57P03)"
      );
      const text = `${failure.message} ${String(failure.cause ?? "")} ${failure.stack ?? ""}`;
      expect(text).not.toContain(VIEWER);
      expect(text).not.toContain(OWNER);
    }
  });
});
