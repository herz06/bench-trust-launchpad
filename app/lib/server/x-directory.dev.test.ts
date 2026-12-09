import "./test-env";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import type { Database } from "./db";
import { fakeXUserId } from "./fake-turnkey.dev";
import { XDirectoryError } from "./x-directory";
import {
  createFakeXDirectory,
  FAKE_X_DIRECTORY_KEY,
  fakeLoginHandles,
  fakeXDirectory,
} from "./x-directory.dev";

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url)).toString();

/** The fake login's account for a handle. */
const fake = (handle: string) => ({
  id: `fake_${handle}`,
  handle,
  name: `Fake ${handle}`,
  avatarUrl: null,
  followers: null,
});

/** The members who signed up with the fake login, and how often they were asked for. */
function members(handles: string[]) {
  const state = { handles, asked: 0 };
  return {
    state,
    memberHandles: async () => {
      state.asked += 1;
      return state.handles;
    },
  };
}

/**
 * A database that is none: the app's own query builder in front of a
 * client that notes each statement and answers it with `rows`, or fails.
 */
function fakeDatabase(rows: string[][] | Error) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    options: { parsers: {}, serializers: {} },
    unsafe(sql: string, params: unknown[]) {
      statements.push({ sql, params });
      return {
        values: async () => {
          if (rows instanceof Error) throw rows;
          return rows;
        },
      };
    },
  };
  return {
    statements,
    database: drizzle({ client: client as never }) as unknown as Database,
  };
}

/** What the directory wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The fake directory wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

describe("the fake X login's accounts", () => {
  test("a search waits as long as it is told to, as the real one takes its time; a handle's lookup doesn't wait", async () => {
    const directory = createFakeXDirectory({
      ...members(["dn3"]),
      searchWaitMs: 60,
    });
    let started = performance.now();
    expect(await directory.search("dn")).toEqual(["dn3", "dn"].map(fake));
    expect(performance.now() - started).toBeGreaterThanOrEqual(55);
    started = performance.now();
    expect(await directory.byHandle("dn3")).toEqual(fake("dn3"));
    expect(performance.now() - started).toBeLessThan(55);
  });

  test("every handle is an account, with the id the fake login signs it in under", async () => {
    const m = members(["herz0g"]);
    const directory = createFakeXDirectory(m);
    expect(await directory.byHandle("dn3")).toEqual({
      id: "fake_dn3",
      handle: "dn3",
      name: "Fake dn3",
      avatarUrl: null,
      followers: null,
    });
    expect((await directory.byHandle("dn3"))?.id).toBe(fakeXUserId("dn3"));
    // Whether or not anybody signed up with it, and however it is typed.
    for (const typed of ["herz0g", "@Herz0g", " HERZ0G ", "herz0g\n"])
      expect(await directory.byHandle(typed)).toEqual(fake("herz0g"));
    for (const handle of ["a", "_", "7001", "a_handle_of_15c"])
      expect(await directory.byHandle(handle)).toEqual(fake(handle));
    // Nobody's members are read for it.
    expect(m.state.asked).toBe(0);
    expect(errors).toEqual([]);
  });

  test("what can't be a handle is no account", async () => {
    const directory = createFakeXDirectory(members([]));
    for (const typed of [
      "",
      "@",
      "dn 3",
      "dn.3",
      "dn-3",
      "a_handle_of_16ch",
      "fake_a_handle_16",
    ])
      expect(await directory.byHandle(typed)).toBeNull();
  });
});

describe("a search among the fake accounts", () => {
  test("the members whose handle starts with what was typed, then what was typed itself", async () => {
    const m = members(["dn3", "lena", "dn30", "dna", "adn", "dn_x"]);
    const directory = createFakeXDirectory(m);
    // In the order the members are given; "adn" only holds it, "lena" not at all.
    expect(await directory.search("dn")).toEqual(
      ["dn3", "dn30", "dna", "dn_x", "dn"].map(fake)
    );
    // What was typed is a member's handle: once, where the members have it.
    expect(await directory.search("dn3")).toEqual(["dn3", "dn30"].map(fake));
    expect(await directory.search("dn30")).toEqual([fake("dn30")]);
    // Nobody's handle starts with it: the handle itself, which exists like every other.
    expect(await directory.search("peter")).toEqual([fake("peter")]);
    // As typed with "@", capitals and spaces around it.
    expect(await directory.search(" @DN ")).toEqual(
      ["dn3", "dn30", "dna", "dn_x", "dn"].map(fake)
    );
    // The members are read for every search: nothing is kept.
    expect(m.state.asked).toBe(5);
    m.state.handles = ["dnew"];
    expect(await directory.search("dn")).toEqual(["dnew", "dn"].map(fake));
    expect(errors).toEqual([]);
  });

  test("what was typed is added only if it is a handle", async () => {
    const directory = createFakeXDirectory(members(["dn3", "dn_3"]));
    for (const typed of ["dn 3", "dn.3", "dn-", "a_handle_of_16ch", "lena k"])
      expect(await directory.search(typed)).toEqual([]);
    // A handle of 15 characters is still one.
    expect(await directory.search("a_handle_of_15c")).toEqual([
      fake("a_handle_of_15c"),
    ]);
  });

  test("at most 8: the members first, and what was typed only if there is room", async () => {
    const handles = (count: number) =>
      Array.from({ length: count }, (_, i) => `aa${i}`);
    const cases: Array<[number, string[]]> = [
      [10, handles(8)],
      [9, handles(8)],
      [8, handles(8)],
      [7, [...handles(7), "aa"]],
      [1, ["aa0", "aa"]],
      [0, ["aa"]],
    ];
    for (const [count, expected] of cases) {
      const directory = createFakeXDirectory(members(handles(count)));
      expect(await directory.search("aa")).toEqual(expected.map(fake));
    }
  });

  test("fewer than 2 characters, or more than 50, answer nothing, as the real search does", async () => {
    const m = members(["dn3", "d", "l"]);
    const directory = createFakeXDirectory(m);
    for (const typed of ["", " ", "d", "@d", "l", "d".repeat(51)])
      expect(await directory.search(typed)).toEqual([]);
    // And the members aren't read for it.
    expect(m.state.asked).toBe(0);
  });

  test("members' handles are taken as X writes them: lowercase, none twice, and none that isn't a handle", async () => {
    const directory = createFakeXDirectory(
      members(["DN4", "dn3", "dn3", "@dn5", " dn6 ", "dn 7", "dn.8", "", "dn4"])
    );
    expect(await directory.search("dn")).toEqual(
      ["dn4", "dn3", "dn5", "dn6", "dn"].map(fake)
    );
  });

  test("members that can't be read: unavailable, as when the real lookup fails", async () => {
    const directory = createFakeXDirectory({
      memberHandles: async () => {
        throw new Error("connect ECONNREFUSED postgres://secret@localhost");
      },
    });
    const error = await directory.search("dn").then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(XDirectoryError);
    expect((error as XDirectoryError).reason).toBe("unavailable");
    // A fixed line, and nothing of what the database said.
    expect(errors).toEqual(["[x-directory] dev: the members can't be read"]);
    expect(String((error as Error).stack)).not.toContain("secret");
    // A lookup by handle needs no members, and still answers.
    expect(await directory.byHandle("dn3")).toEqual(fake("dn3"));
  });
});

describe("the fake login's members, from the database", () => {
  test("one statement: the X handles of the rows whose X account id starts with fake_", async () => {
    const { database, statements } = fakeDatabase([
      ["dn3"],
      ["Herz0g"],
      ["lena"],
    ]);
    // Lowercase, in the order the database gives them.
    expect(await fakeLoginHandles(database)).toEqual(["dn3", "herz0g", "lena"]);
    expect(statements).toEqual([
      {
        sql: 'select "x_handle" from "users" where "users"."x_user_id" like $1 order by "users"."x_handle" asc',
        // "fake" and an underscore itself, then anything.
        params: ["fake\\_%"],
      },
    ]);
  });

  test("nobody signed up with the fake login: no handles", async () => {
    const { database, statements } = fakeDatabase([]);
    expect(await fakeLoginHandles(database)).toEqual([]);
    expect(statements).toHaveLength(1);
  });

  test("this server's fake accounts read their members from the database, for every search", async () => {
    const { database, statements } = fakeDatabase([
      ["dn3"],
      ["dn30"],
      ["lena"],
    ]);
    const directory = fakeXDirectory(database);
    expect(await directory.byHandle("dn3")).toEqual(fake("dn3"));
    expect(statements).toHaveLength(0);
    expect(await directory.search("dn")).toEqual(
      ["dn3", "dn30", "dn"].map(fake)
    );
    expect(await directory.search("le")).toEqual(["lena", "le"].map(fake));
    expect(statements).toHaveLength(2);
    expect(errors).toEqual([]);
  });

  test("a database that fails: the search is unavailable, and its error stays out of the log", async () => {
    const { database } = fakeDatabase(
      new Error('password authentication failed for user "secret"')
    );
    const error = await fakeXDirectory(database)
      .search("dn")
      .then(
        () => undefined,
        (thrown: unknown) => thrown
      );
    expect(error).toBeInstanceOf(XDirectoryError);
    expect((error as XDirectoryError).reason).toBe("unavailable");
    expect(errors).toEqual(["[x-directory] dev: the members can't be read"]);
  });
});

describe("the fake accounts and production", () => {
  test("are refused in production", async () => {
    const before = process.env.NODE_ENV;
    const { database, statements } = fakeDatabase([["dn3"]]);
    const refusal = `The fake X accounts (${FAKE_X_DIRECTORY_KEY}) need TURNKEY_FAKE=1 in a dev build`;
    let read: Promise<unknown>;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      expect(() => createFakeXDirectory(members([]))).toThrow(refusal);
      expect(() => fakeXDirectory(database)).toThrow(refusal);
      read = fakeLoginHandles(database).then(
        (handles) => handles,
        (thrown: unknown) => thrown
      );
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
    const refused = await read;
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).message).toBe(refusal);
    // And the database was never asked.
    expect(statements).toHaveLength(0);
  });

  test("their marker is what the production-build check looks for, and only the fake contains it", () => {
    expect(FAKE_X_DIRECTORY_KEY).toBe("bench-fake-x-directory-v1");
    expect(read("scripts/check-production-build.mjs")).toContain(
      `"${FAKE_X_DIRECTORY_KEY}"`
    );
    for (const file of [
      "app/lib/server/x-directory.ts",
      "app/lib/server/outside-runtime.ts",
    ])
      expect(read(file)).not.toContain(FAKE_X_DIRECTORY_KEY);
  });
});
