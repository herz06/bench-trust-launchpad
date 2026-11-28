import "./test-env";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { register } from "../../../instrumentation";
import {
  checkDatabaseRoleAtStart,
  databaseRoleProblems,
  readDatabaseRole,
} from "./server-keys-start";

/**
 * Next's `register()` (instrumentation.ts): the server keys' check at start
 * (server-keys.ts, whose own tests cover what it refuses), on Node.js only,
 * and the database role's in production (the verification round's N-25).
 */

afterEach(() => {
  delete process.env.NEXT_RUNTIME;
});

describe("register()", () => {
  test("on the edge runtime it does nothing", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    process.env.NEXT_RUNTIME = "edge";
    await register();
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  test("on Node.js it checks the keys: the tests' settings name none, which development allows, and the line names no key", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    process.env.NEXT_RUNTIME = "nodejs";
    await register();
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toBe(
      "[server-keys] no bench_payer, no approval key and no uploader key loaded; bench_payer and the approval key each sign only once the program's settings on the chain name it"
    );
    info.mockRestore();
  });
});

describe("the database role at start (N-25)", () => {
  const app = { superuser: false, ownsUsers: false, inBenchApp: true };

  test("the app's role is a member of bench_app, never a superuser or the tables' owner", () => {
    expect(databaseRoleProblems(app)).toEqual([]);
    expect(
      databaseRoleProblems({
        superuser: true,
        ownsUsers: true,
        inBenchApp: true,
      })
    ).toEqual(["is a superuser", "owns the tables (users)"]);
    expect(databaseRoleProblems({ ...app, inBenchApp: false })).toEqual([
      "isn't a member of bench_app",
    ]);
  });

  test("checked in production only; a role refused stops the server; a database that doesn't answer in time doesn't", async () => {
    let asked = 0;
    const read = async () => {
      asked++;
      return app;
    };
    expect(
      await checkDatabaseRoleAtStart({ NODE_ENV: "development" }, read)
    ).toBe("skipped");
    expect(asked).toBe(0);
    expect(
      await checkDatabaseRoleAtStart({ NODE_ENV: "production" }, read)
    ).toBe("checked");
    await expect(
      checkDatabaseRoleAtStart({ NODE_ENV: "production" }, async () => ({
        ...app,
        superuser: true,
      }))
    ).rejects.toThrow(
      "The database connection's role is refused: it is a superuser"
    );
    const error = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        await checkDatabaseRoleAtStart(
          { NODE_ENV: "production" },
          () => new Promise(() => {}),
          20
        )
      ).toBe("unread");
      expect(
        await checkDatabaseRoleAtStart({ NODE_ENV: "production" }, async () => {
          throw new Error("ECONNREFUSED");
        })
      ).toBe("unread");
      expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
        "[start] the database's role couldn't be read: it is checked at the next start",
        "[start] the database's role couldn't be read: it is checked at the next start",
      ]);
    } finally {
      error.mockRestore();
    }
  });

  const ADMIN_URL = process.env.TEST_DATABASE_URL;
  const run = ADMIN_URL ? test : test.skip;
  run(
    "Postgres's word on a connection: the owner is refused, the app's role passes",
    async () => {
      const name = "bench_test_role_check";
      const admin = postgres(ADMIN_URL!, { max: 1, onnotice: () => {} });
      await admin
        .unsafe(`drop database if exists "${name}" with (force)`)
        .simple();
      await admin.unsafe(`create database "${name}"`).simple();
      const url = new URL(ADMIN_URL!);
      url.pathname = `/${name}`;
      const owner = postgres(url.toString(), { max: 1, onnotice: () => {} });
      const appConnection = postgres(url.toString(), {
        max: 1,
        onnotice: () => {},
      });
      try {
        await migrate(drizzle(owner), {
          migrationsFolder: fileURLToPath(
            new URL("../../../packages/db/migrations", import.meta.url)
          ),
        });
        const ownerRole = await readDatabaseRole(drizzle(owner));
        expect(ownerRole.superuser).toBe(true);
        expect(databaseRoleProblems(ownerRole)).toContain("is a superuser");
        await appConnection`set role bench_app`;
        expect(await readDatabaseRole(drizzle(appConnection))).toEqual(app);
      } finally {
        await appConnection.end();
        await owner.end();
        await admin
          .unsafe(`drop database if exists "${name}" with (force)`)
          .simple();
        await admin.end();
      }
    },
    60_000
  );
});
