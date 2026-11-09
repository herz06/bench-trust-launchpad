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
import { areConnected } from "./connections";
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

  async function addMember(handle: string) {
    const [row] = await database
      .insert(users)
      .values({ xUserId: `x_${handle}`, xHandle: handle })
      .returning({ id: users.id });
    ids[handle] = row.id;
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
});
