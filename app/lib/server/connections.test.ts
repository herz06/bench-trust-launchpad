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
  CONNECTION_GRAPH_LIMIT,
  CONNECTION_NUMBERS_LISTED,
  connectionCounts,
  connectionGraph,
  connectionNumbers,
  publicConnections,
  SHARED_CONNECTIONS_LIMIT,
  sharedConnections,
} from "./connections";
import type { Database } from "./db";
import { CONNECTIONS_SHOWN } from "../people/shown-connections";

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

    test("which public profiles an owner is connected with: their numbers, lowest first, either side of the pair", async () => {
      // anton and berta have public profiles. otto is connected to both,
      // olga to anton, vera to both, anton to berta; fremd only to oskar.
      const publics = [ids.anton, ids.berta];
      const owners = [ids.otto, ids.olga, ids.vera, ids.anton, ids.fremd];
      expect(await publicConnections(publics, owners, database, LATER)).toEqual(
        // By the owners' ids, as the statement orders them.
        new Map([
          [ids.anton, numbersOf("berta")],
          [ids.olga, numbersOf("anton")],
          [ids.vera, numbersOf("anton", "berta")],
          [ids.otto, numbersOf("anton", "berta")],
        ])
      );
    });

    test("the lowest few public profiles of each owner, as many as a row draws", async () => {
      const publics = [ids.anton, ids.berta];
      const owners = [ids.otto, ids.olga, ids.vera, ids.anton];
      // One a row: each owner keeps the lowest of theirs.
      expect(
        await publicConnections(publics, owners, database, LATER, 1)
      ).toEqual(
        new Map([
          [ids.anton, numbersOf("berta")],
          [ids.olga, numbersOf("anton")],
          [ids.vera, numbersOf("anton", "berta").slice(0, 1)],
          [ids.otto, numbersOf("anton", "berta").slice(0, 1)],
        ])
      );
      // As many as a row draws unless asked otherwise.
      expect(CONNECTIONS_SHOWN).toBe(5);
      expect(await publicConnections(publics, owners, database, LATER)).toEqual(
        await publicConnections(publics, owners, database, LATER, 5)
      );
    });

    test("public profiles by the public mark: none before the connections were made, and none to ask for", async () => {
      const publics = [ids.anton, ids.berta];
      const owners = [ids.otto, ids.vera];
      expect(
        await publicConnections(publics, owners, database, new Date(0))
      ).toEqual(new Map());
      expect(await publicConnections([], owners, database, LATER)).toEqual(
        new Map()
      );
      expect(await publicConnections(publics, [], database, LATER)).toEqual(
        new Map()
      );
      // An id that isn't one, or names nobody, is nobody.
      expect(
        await publicConnections(
          ["not-a-member", UNKNOWN],
          [ids.otto, "'; drop table users; --"],
          database,
          LATER
        )
      ).toEqual(new Map());
      expect(await areConnected(ids.otto, ids.anton, database)).toBe(true);
    });

    describe("who an owner is connected with, by token number", () => {
      /** A member's list as the statement gives it, and nothing else. */
      const listOf = (handle: string, asOf?: Date) =>
        connectionNumbers(ids[handle], database, asOf);

      /** An accepted invite and its connection, made at `createdAt` (the database's now if null). */
      async function connectAt(a: string, b: string, createdAt: Date | null) {
        const [invite] = await database
          .insert(connectionRequests)
          .values({
            fromUserId: ids[a],
            toXUserId: `x_${b}`,
            toXHandle: b,
            status: "accepted",
            respondedAt: createdAt ?? new Date(),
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
      }

      test("every connection's token number, the lowest first, whichever side of the pair the owner is stored on; never the owner's own", async () => {
        for (const [handle, connected] of [
          // vera: first in the pair with berta, second with anton and olga.
          ["vera", ["anton", "berta", "olga"]],
          // berta: second in every pair of hers.
          ["berta", ["vera", "otto", "anton"]],
          ["anton", ["vera", "otto", "olga", "berta"]],
          ["otto", ["anton", "berta"]],
          ["olga", ["vera", "anton"]],
          ["oskar", ["fremd"]],
          ["fremd", ["oskar"]],
          // Whoever invited whom.
          ["lena", ["mira", "kiko"]],
          ["mira", ["lena"]],
        ] as const) {
          const list = await listOf(handle, LATER);
          expect({ handle, list }).toEqual({
            handle,
            list: {
              total: connected.length,
              numbers: numbersOf(...connected),
            },
          });
          expect(list.numbers).not.toContain(numbers[handle]);
        }
      });

      test("the list's total is the member's count, and the list has them all", async () => {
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
          "mira",
          "kiko",
        ];
        const counts = await connectionCounts(
          handles.map((handle) => ids[handle]),
          database,
          LATER
        );
        for (const handle of handles) {
          const list = await listOf(handle, LATER);
          expect({ handle, total: list.total }).toEqual({
            handle,
            total: counts.get(ids[handle])!,
          });
          expect(list.numbers).toHaveLength(list.total);
        }
      });

      test("a member without a connection, and an id that names nobody: none, and a total of 0; ids in upper case name the same members", async () => {
        expect(await listOf("jonas", LATER)).toEqual({ total: 0, numbers: [] });
        expect(await connectionNumbers(UNKNOWN, database, LATER)).toEqual({
          total: 0,
          numbers: [],
        });
        expect(
          await connectionNumbers(ids.vera.toUpperCase(), database, LATER)
        ).toEqual({
          total: 3,
          numbers: numbersOf("anton", "berta", "olga"),
        });
        for (const id of ["not-a-member", "'; drop table users; --", ""])
          expect(await connectionNumbers(id, database, LATER)).toEqual({
            total: 0,
            numbers: [],
          });
        // Nothing was dropped.
        expect((await listOf("vera", LATER)).total).toBe(3);
      });

      test("with the mark given: what was connected up to it is listed, to the instant, and nothing after; the count says the same at every mark", async () => {
        for (const handle of ["list_a", "list_b", "list_c", "list_d"])
          await addMember(handle);
        const at = (iso: string) => new Date(iso);
        await connectAt("list_a", "list_b", at("2026-11-11T10:03:00Z"));
        await connectAt("list_c", "list_a", at("2026-11-11T10:10:00Z"));
        await connectAt("list_a", "list_d", at("2026-11-11T10:10:00.001Z"));
        await connectAt("list_b", "list_c", at("2026-11-11T10:19:59Z"));
        const members = ["list_a", "list_b", "list_c", "list_d"];
        const listsAt = async (iso: string) => {
          const lists: Record<string, number[]> = {};
          const counts = await connectionCounts(
            members.map((handle) => ids[handle]),
            database,
            at(iso)
          );
          for (const handle of members) {
            const list = await listOf(handle, at(iso));
            expect(list.total).toBe(counts.get(ids[handle])!);
            expect(list.numbers).toHaveLength(list.total);
            lists[handle] = list.numbers;
          }
          return lists;
        };
        expect(await listsAt("2026-11-11T10:00:00Z")).toEqual({
          list_a: [],
          list_b: [],
          list_c: [],
          list_d: [],
        });
        expect(await listsAt("2026-11-11T10:09:59.999Z")).toEqual({
          list_a: numbersOf("list_b"),
          list_b: numbersOf("list_a"),
          list_c: [],
          list_d: [],
        });
        // Made exactly at the mark: listed with it. A thousandth after it: not.
        expect(await listsAt("2026-11-11T10:10:00Z")).toEqual({
          list_a: numbersOf("list_b", "list_c"),
          list_b: numbersOf("list_a"),
          list_c: numbersOf("list_a"),
          list_d: [],
        });
        expect(await listsAt("2026-11-11T10:20:00Z")).toEqual({
          list_a: numbersOf("list_b", "list_c", "list_d"),
          list_b: numbersOf("list_a", "list_c"),
          list_c: numbersOf("list_a", "list_b"),
          list_d: numbersOf("list_a"),
        });
      });

      test("at the database's own mark: a connection made 11 minutes ago is listed, one made now is not, and the count agrees", async () => {
        expect(CONNECTION_COUNTS_STEP_MINUTES).toBe(10);
        for (const handle of ["own_a", "own_b", "own_c"])
          await addMember(handle);
        // 11 minutes ago: before the last mark, whenever this runs.
        await connectAt("own_a", "own_b", new Date(Date.now() - 11 * 60_000));
        // As a connection is written: at the database's now, after the last
        // mark. (Only a mark in the milliseconds between this write and the
        // reads below would list it.)
        await connectAt("own_c", "own_a", null);
        const list = await listOf("own_a");
        const counts = await connectionCounts(
          ["own_a", "own_c"].map((handle) => ids[handle]),
          database
        );
        expect(list).toEqual({ total: 1, numbers: numbersOf("own_b") });
        expect(counts.get(ids.own_a)).toBe(1);
        expect(await listOf("own_c")).toEqual({ total: 0, numbers: [] });
        expect(counts.get(ids.own_c)).toBe(0);
        // Once the mark has passed, both have it.
        expect(await listOf("own_c", LATER)).toEqual({
          total: 1,
          numbers: numbersOf("own_a"),
        });
      });

      test("2,000 at the most: the lowest numbers, and the total counts them all", async () => {
        expect(CONNECTION_NUMBERS_LISTED).toBe(2_000);
        // In the middle of the ids: the others' are drawn at random, so the
        // crowd's owner is stored first in about half of the pairs and second
        // in the rest.
        const [owner] = await database
          .insert(users)
          .values({
            id: "7f000000-0000-4000-8000-000000000000",
            xUserId: "x_crowd",
            xHandle: "crowd",
          })
          .returning({ id: users.id, tokenNumber: users.tokenNumber });
        ids.crowd = owner.id;
        numbers.crowd = owner.tokenNumber;
        const many = CONNECTION_NUMBERS_LISTED + 1;
        const rows = await database
          .insert(users)
          .values(
            Array.from({ length: many }, (_, n) => ({
              xUserId: `x_crowd_${n}`,
              xHandle: `crowd_${n}`,
            }))
          )
          .returning({ id: users.id, tokenNumber: users.tokenNumber });
        const invites = await database
          .insert(connectionRequests)
          .values(
            rows.map((_, n) => ({
              fromUserId: ids.crowd,
              toXUserId: `x_crowd_${n}`,
              toXHandle: `crowd_${n}`,
              status: "accepted" as const,
              respondedAt: new Date(),
            }))
          )
          .returning({ id: connectionRequests.id });
        await database.insert(connections).values(
          rows.map((row, n) => {
            const [userAId, userBId] =
              row.id < ids.crowd ? [row.id, ids.crowd] : [ids.crowd, row.id];
            return { userAId, userBId, requestId: invites[n].id };
          })
        );
        // Both sides of the pair are among them.
        const first = rows.filter((row) => row.id > ids.crowd).length;
        expect(first).toBeGreaterThan(0);
        expect(first).toBeLessThan(many);
        const all = rows.map((row) => row.tokenNumber).sort((a, b) => a - b);
        const list = await listOf("crowd", LATER);
        expect(list.total).toBe(many);
        expect(list.numbers).toEqual(all.slice(0, CONNECTION_NUMBERS_LISTED));
        expect(
          (await connectionCounts([ids.crowd], database, LATER)).get(ids.crowd)
        ).toBe(many);
        // Each of them has the crowd's owner as their one connection.
        expect(await connectionNumbers(rows[0].id, database, LATER)).toEqual({
          total: 1,
          numbers: [numbers.crowd],
        });
      });
    });
  });

  describe("every connection by token number, for the map", () => {
    /**
     * Connections made in 2001, before every other connection here (made
     * now, or in November 2026): a mark in 2001 counts these alone.
     */
    const at = (iso: string) => new Date(`2001-01-01T${iso}Z`);

    /** An accepted invite and its connection, made at `createdAt` (the database's now if null). */
    async function pairAt(a: string, b: string, createdAt: Date | null) {
      const [invite] = await database
        .insert(connectionRequests)
        .values({
          fromUserId: ids[a],
          toXUserId: `x_${b}`,
          toXHandle: b,
          status: "accepted",
          respondedAt: createdAt ?? new Date(),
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
    }

    /** The pair of two members' numbers, the smaller first. */
    const pairOf = (a: string, b: string): [number, number] =>
      numbers[a] < numbers[b]
        ? [numbers[a], numbers[b]]
        : [numbers[b], numbers[a]];

    beforeAll(async () => {
      for (const handle of ["map_a", "map_b", "map_c", "map_d", "map_e"])
        await addMember(handle);
      // Made in an order that isn't the numbers': map_a's number is the
      // lowest, map_e's the highest. Whoever invited whom, and whichever
      // id came first in the stored pair.
      await pairAt("map_c", "map_d", at("10:01:00"));
      await pairAt("map_b", "map_a", at("10:02:00"));
      await pairAt("map_e", "map_b", at("10:03:00"));
      await pairAt("map_a", "map_d", at("10:04:00"));
      // At the next mark, to the instant, and a thousandth after it.
      await pairAt("map_c", "map_e", at("10:10:00"));
      await pairAt("map_e", "map_d", at("10:10:00.001"));
    }, 60_000);

    test("each pair as the two numbers, the smaller first, ordered by the numbers and never by when it was made", async () => {
      expect(CONNECTION_GRAPH_LIMIT).toBe(20_000);
      expect(await connectionGraph(database, at("10:09:59.999"))).toEqual({
        links: [
          pairOf("map_a", "map_b"),
          pairOf("map_a", "map_d"),
          pairOf("map_b", "map_e"),
          pairOf("map_c", "map_d"),
        ],
        complete: true,
      });
    });

    test("up to the mark, to the instant, and nothing after it; nothing before the first", async () => {
      expect(await connectionGraph(database, at("10:00:00"))).toEqual({
        links: [],
        complete: true,
      });
      const atMark = await connectionGraph(database, at("10:10:00"));
      expect(atMark.links).toContainEqual(pairOf("map_c", "map_e"));
      expect(atMark.links).not.toContainEqual(pairOf("map_d", "map_e"));
      expect(atMark.links).toHaveLength(5);
      const later = await connectionGraph(database, at("10:20:00"));
      expect(later.links).toContainEqual(pairOf("map_d", "map_e"));
      expect(later.links).toHaveLength(6);
    });

    test("the lowest pairs up to the limit; complete only where none is left out", async () => {
      const all = (await connectionGraph(database, at("10:20:00"))).links;
      expect(await connectionGraph(database, at("10:20:00"), 4)).toEqual({
        links: all.slice(0, 4),
        complete: false,
      });
      expect(await connectionGraph(database, at("10:20:00"), 6)).toEqual({
        links: all,
        complete: true,
      });
      expect(await connectionGraph(database, at("10:20:00"), 0)).toEqual({
        links: [],
        complete: false,
      });
    });

    test("at the database's own mark: a connection made 11 minutes ago is drawn, one made now is not, and the counts agree", async () => {
      for (const handle of ["map_f", "map_g", "map_h"]) await addMember(handle);
      await pairAt("map_f", "map_g", new Date(Date.now() - 11 * 60_000));
      await pairAt("map_h", "map_f", null);
      const { links, complete } = await connectionGraph(database);
      expect(complete).toBe(true);
      expect(links).toContainEqual(pairOf("map_f", "map_g"));
      expect(links).not.toContainEqual(pairOf("map_f", "map_h"));
      const counts = await connectionCounts(
        ["map_f", "map_g", "map_h"].map((handle) => ids[handle]),
        database
      );
      for (const handle of ["map_f", "map_g", "map_h"])
        expect(
          links.filter((link) => link.includes(numbers[handle])).length
        ).toBe(counts.get(ids[handle])!);
      // Every pair: two numbers, the smaller first, in the order of the
      // numbers, each pair once.
      for (const [index, [low, high]] of links.entries()) {
        expect(low).toBeLessThan(high);
        if (index > 0) {
          const [lastLow, lastHigh] = links[index - 1];
          expect(lastLow < low || (lastLow === low && lastHigh < high)).toBe(
            true
          );
        }
      }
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
      () => connectionNumbers(OWNER, failing),
      () => connectionGraph(failing),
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

  test("an owner's list: an id that is no id isn't sent, and an answer that isn't numbers is no list", async () => {
    let asked = 0;
    const counting = {
      execute: async () => {
        asked += 1;
        return [];
      },
    } as unknown as Database;
    for (const id of [
      "not-a-member",
      "'; drop table users; --",
      "",
      `${OWNER} `,
    ])
      expect(await connectionNumbers(id, counting)).toEqual({
        total: 0,
        numbers: [],
      });
    expect(asked).toBe(0);
    expect(await connectionNumbers(OWNER, counting)).toEqual({
      total: 0,
      numbers: [],
    });
    expect(asked).toBe(1);
    for (const row of [
      { number: "12", total: 1 },
      { number: 12, total: "1" },
      { number: null, total: 1 },
      { total: 1 },
    ]) {
      const odd = { execute: async () => [row] } as unknown as Database;
      const failure = (await connectionNumbers(OWNER, odd).catch(
        (caught: unknown) => caught
      )) as Error;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe(
        "connections: the numbers could not be read"
      );
      expect(failure.message).not.toContain(OWNER);
    }
  });

  test("the map's pairs: two numbers each and nothing else of a row; a row that isn't two numbers is no list", async () => {
    const answering = (rows: object[]) =>
      ({ execute: async () => rows }) as unknown as Database;
    expect(
      await connectionGraph(
        answering([
          { low: 3, high: 9, x_handle: "lena", id: OWNER },
          { low: 4, high: 5 },
        ])
      )
    ).toEqual({
      links: [
        [3, 9],
        [4, 5],
      ],
      complete: true,
    });
    for (const row of [
      { low: "3", high: 9 },
      { low: 3, high: null },
      { low: 3 },
      { number: 3, total: 1 },
    ]) {
      const failure = (await connectionGraph(answering([row])).catch(
        (caught: unknown) => caught
      )) as Error;
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toBe("connections: the pairs could not be read");
    }
    // A limit that isn't one never reaches Postgres.
    let asked = 0;
    const counting = {
      execute: async () => {
        asked += 1;
        return [];
      },
    } as unknown as Database;
    for (const limit of [-1, 1.5, Number.NaN, Infinity])
      await expect(connectionGraph(counting, undefined, limit)).rejects.toThrow(
        "connections: not a limit"
      );
    expect(asked).toBe(0);
  });
});
