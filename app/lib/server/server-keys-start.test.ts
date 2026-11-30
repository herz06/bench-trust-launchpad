import "./test-env";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import postgres from "postgres";
import { generateKeyPairSigner, type SignatureBytes } from "@solana/kit";
import { register } from "../../../instrumentation";
import { createSettleDependencies } from "./launcher-runtime";
import { ServerKeyError } from "./server-keys";
import {
  checkClusterAtStart,
  checkDatabaseRoleAtStart,
  databaseRoleProblems,
  readDatabaseRole,
  readGenesisHash,
  type ClusterCheckSettings,
  type GenesisReader,
} from "./server-keys-start";

/**
 * Next's `register()` (instrumentation.ts): the server keys' check at start
 * (server-keys.ts, whose own tests cover what it refuses), on Node.js only,
 * the database role's in production (the verification round's N-25), and
 * which chain the RPC is (since 2026-11-30).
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

  test("on Node.js it checks the keys: the tests' settings name none, which development allows, and the line names no key; then the chain, where the tests' settings stop it", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    process.env.NEXT_RUNTIME = "nodejs";
    // The tests' settings (test-env.ts) name a local chain and an RPC that
    // isn't on this machine, which is what a process that forgot to name
    // its cluster looks like: it doesn't start, and nothing is asked of
    // that RPC.
    let message = "";
    try {
      await register();
    } catch (error) {
      expect(error).toBeInstanceOf(ServerKeyError);
      message = (error as Error).message;
    }
    expect(message).toBe(
      "SOLANA_CLUSTER is localnet (or isn't set), but an RPC isn't on this machine: name the cluster the RPC is, nothing runs until then"
    );
    // The keys were checked first.
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toBe(
      "[server-keys] no bench_payer, no approval key and no uploader key loaded; bench_payer and the approval key each sign only once the program's settings on the chain name it"
    );
    info.mockRestore();
  });
});

describe("which chain the RPC is, at start (since 2026-11-30)", () => {
  const MAINNET = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  const DEVNET = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
  /** Made-up addresses, each with a made-up key that no line may show. */
  const SERVER_RPC = "https://server-rpc.example.net/?api-key=made-up-key";
  const BROWSER_RPC = "https://browser-rpc.example.org/made-up-path";
  const HERE = "http://127.0.0.1:8899";
  const settings = (
    of: Partial<ClusterCheckSettings> = {}
  ): ClusterCheckSettings => ({
    NODE_ENV: "production",
    SOLANA_CLUSTER: "mainnet",
    SOLANA_RPC_URL: SERVER_RPC,
    PUBLIC_SOLANA_RPC_URL: BROWSER_RPC,
    APP_URL: "https://bench.markets/",
    ...of,
  });
  /** An RPC reader that answers per address, and keeps what it was asked. */
  const reader = (
    answers: Record<string, string | Error | (string | Error)[]>
  ) => {
    const asked: { url: string; origin?: string }[] = [];
    const left = new Map(
      Object.entries(answers).map(([url, answer]) => [
        url,
        Array.isArray(answer) ? [...answer] : [answer],
      ])
    );
    const read: GenesisReader = async (url, options = {}) => {
      asked.push({
        url,
        ...(options.origin ? { origin: options.origin } : {}),
      });
      const queue = left.get(url);
      if (!queue) throw new Error(`no such RPC: ${url}`);
      const answer = queue.length > 1 ? queue.shift()! : queue[0];
      if (answer instanceof Error) throw answer;
      return answer;
    };
    return { read, asked };
  };
  const quick = { waitMs: 50, pauseMs: 0, sleep: async () => {} };
  /** Runs one check, with every line it wrote and what it threw. */
  const check = async (
    of: Partial<ClusterCheckSettings>,
    answers: Record<string, string | Error | (string | Error)[]>,
    options: { browser?: boolean } = {}
  ) => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const rpc = reader(answers);
    let result: string | null = null;
    let thrown: Error | null = null;
    try {
      result = await checkClusterAtStart({
        settings: settings(of),
        read: rpc.read,
        ...quick,
        ...options,
      });
    } catch (caught) {
      thrown = caught as Error;
    }
    const lines = error.mock.calls.map((call) => String(call[0]));
    error.mockRestore();
    // Nothing it says names an RPC: the server's may carry a key.
    for (const text of [...lines, thrown?.message ?? ""]) {
      expect(text).not.toContain("example");
      expect(text).not.toContain("made-up");
      expect(text).not.toContain("127.0.0.1");
    }
    if (thrown) expect(thrown).toBeInstanceOf(ServerKeyError);
    return { result, thrown: thrown?.message ?? null, lines, asked: rpc.asked };
  };

  test("a local chain is on this machine: both RPCs must be here, and nothing is asked", async () => {
    const local = {
      SOLANA_CLUSTER: "localnet" as const,
      NODE_ENV: "development",
    };
    expect(
      await check(
        {
          ...local,
          SOLANA_RPC_URL: HERE,
          PUBLIC_SOLANA_RPC_URL: "http://localhost:8899",
        },
        {}
      )
    ).toEqual({ result: "local", thrown: null, lines: [], asked: [] });
    for (const elsewhere of [
      { SOLANA_RPC_URL: SERVER_RPC, PUBLIC_SOLANA_RPC_URL: HERE },
      { SOLANA_RPC_URL: HERE, PUBLIC_SOLANA_RPC_URL: BROWSER_RPC },
      { SOLANA_RPC_URL: "not a url", PUBLIC_SOLANA_RPC_URL: HERE },
    ])
      for (const NODE_ENV of ["development", "production"]) {
        const outcome = await check(
          { ...local, NODE_ENV, ...elsewhere },
          { [SERVER_RPC]: MAINNET, [BROWSER_RPC]: MAINNET },
          { browser: true }
        );
        expect(outcome.thrown).toBe(
          "SOLANA_CLUSTER is localnet (or isn't set), but an RPC isn't on this machine: name the cluster the RPC is, nothing runs until then"
        );
        expect(outcome.asked).toEqual([]);
      }
  });

  test("mainnet is never on this machine: a local copy of it runs as a local chain", async () => {
    for (const here of [
      { SOLANA_RPC_URL: HERE },
      { PUBLIC_SOLANA_RPC_URL: "http://localhost:8899" },
      { SOLANA_RPC_URL: "http://[::1]:8899", PUBLIC_SOLANA_RPC_URL: HERE },
    ]) {
      const outcome = await check(
        here,
        { [HERE]: MAINNET, [SERVER_RPC]: MAINNET },
        {
          browser: true,
        }
      );
      expect(outcome.thrown).toBe(
        "SOLANA_CLUSTER is mainnet, but an RPC is on this machine: a local copy of mainnet runs as localnet, so nothing of it reaches mainnet's own services"
      );
      expect(outcome.asked).toEqual([]);
    }
  });

  test("mainnet's RPC answers with mainnet's genesis hash, and so does the browser's, asked as Bench's site asks it", async () => {
    // A job serves no browser: it asks its own RPC alone.
    expect(await check({}, { [SERVER_RPC]: MAINNET })).toEqual({
      result: "checked",
      thrown: null,
      lines: [],
      asked: [{ url: SERVER_RPC }],
    });
    // The server asks both.
    expect(
      await check(
        {},
        { [SERVER_RPC]: MAINNET, [BROWSER_RPC]: MAINNET },
        { browser: true }
      )
    ).toEqual({
      result: "checked",
      thrown: null,
      lines: [],
      asked: [
        { url: SERVER_RPC },
        { url: BROWSER_RPC, origin: "https://bench.markets" },
      ],
    });
    // One RPC in both places is asked once.
    expect(
      (
        await check(
          {
            SOLANA_RPC_URL: BROWSER_RPC,
            PUBLIC_SOLANA_RPC_URL: `${BROWSER_RPC}/`,
          },
          { [BROWSER_RPC]: MAINNET },
          { browser: true }
        )
      ).asked
    ).toEqual([{ url: BROWSER_RPC }]);
  });

  test("another chain's answer stops the process, from the server's RPC and from the browser's", async () => {
    for (const [cluster, other] of [
      ["mainnet", DEVNET],
      ["devnet", MAINNET],
      ["mainnet", "11111111111111111111111111111111"],
    ] as const)
      for (const NODE_ENV of [
        "production",
        ...(cluster === "devnet" ? ["development"] : []),
      ]) {
        const right = cluster === "mainnet" ? MAINNET : DEVNET;
        expect(
          (
            await check(
              { SOLANA_CLUSTER: cluster, NODE_ENV },
              { [SERVER_RPC]: other },
              { browser: true }
            )
          ).thrown
        ).toBe(
          `SOLANA_CLUSTER is ${cluster}, but the RPC answers for another chain: nothing runs`
        );
        const browser = await check(
          { SOLANA_CLUSTER: cluster, NODE_ENV },
          { [SERVER_RPC]: right, [BROWSER_RPC]: other },
          { browser: true }
        );
        expect(browser.thrown).toBe(
          `SOLANA_CLUSTER is ${cluster}, but the browser's RPC (PUBLIC_SOLANA_RPC_URL) answers for another chain: nothing runs`
        );
        // A job doesn't ask the browser's RPC, so it runs.
        expect(
          (
            await check(
              { SOLANA_CLUSTER: cluster, NODE_ENV },
              { [SERVER_RPC]: right, [BROWSER_RPC]: other }
            )
          ).result
        ).toBe("checked");
      }
  });

  test("an RPC that doesn't answer: on mainnet and in production three tries, then the process stops; one that answers at the second try is checked", async () => {
    const down = new Error(`connect ECONNREFUSED ${SERVER_RPC}`);
    for (const of of [
      { SOLANA_CLUSTER: "mainnet" as const, NODE_ENV: "production" },
      { SOLANA_CLUSTER: "devnet" as const, NODE_ENV: "production" },
    ]) {
      const outcome = await check(
        of,
        { [SERVER_RPC]: down },
        { browser: true }
      );
      expect(outcome.thrown).toBe(
        "The RPC couldn't be asked which chain it is (3 tries): nothing runs until it is checked"
      );
      expect(outcome.lines).toEqual([
        "[start] the RPC couldn't be asked which chain it is (try 1 of 3)",
        "[start] the RPC couldn't be asked which chain it is (try 2 of 3)",
        "[start] the RPC couldn't be asked which chain it is (try 3 of 3)",
      ]);
      expect(outcome.asked).toEqual([
        { url: SERVER_RPC },
        { url: SERVER_RPC },
        { url: SERVER_RPC },
      ]);
    }
    const late = await check({}, { [SERVER_RPC]: [down, MAINNET] });
    expect(late.result).toBe("checked");
    expect(late.lines).toEqual([
      "[start] the RPC couldn't be asked which chain it is (try 1 of 3)",
    ]);
    // An answer that comes too late is no answer.
    const error = spyOn(console, "error").mockImplementation(() => {});
    await expect(
      checkClusterAtStart({
        settings: settings(),
        read: () => new Promise<string>(() => {}),
        waitMs: 5,
        tries: 2,
        pauseMs: 0,
        sleep: async () => {},
      })
    ).rejects.toThrow("(2 tries)");
    error.mockRestore();
  });

  test("devnet on a dev machine: one try and one line where the RPC doesn't answer, and the process runs; a wrong chain still stops it", async () => {
    const dev = { SOLANA_CLUSTER: "devnet" as const, NODE_ENV: "development" };
    expect(
      await check(dev, { [SERVER_RPC]: new Error("down") }, { browser: true })
    ).toEqual({
      result: "unread",
      thrown: null,
      lines: [
        "[start] the RPC couldn't be asked which chain it is (try 1 of 1)",
      ],
      asked: [{ url: SERVER_RPC }],
    });
    expect((await check(dev, { [SERVER_RPC]: DEVNET })).result).toBe("checked");
    expect((await check(dev, { [SERVER_RPC]: MAINNET })).thrown).toBe(
      "SOLANA_CLUSTER is devnet, but the RPC answers for another chain: nothing runs"
    );
  });

  test("devnet on this machine is a local copy of devnet: nothing is asked, in production too", async () => {
    for (const NODE_ENV of ["development", "production"])
      expect(
        await check(
          {
            SOLANA_CLUSTER: "devnet",
            NODE_ENV,
            SOLANA_RPC_URL: HERE,
            PUBLIC_SOLANA_RPC_URL: HERE,
          },
          { [HERE]: MAINNET },
          { browser: true }
        )
      ).toEqual({ result: "local", thrown: null, lines: [], asked: [] });
  });

  test("the browser's RPC is asked as Bench's site asks it, then plainly: a public endpoint may refuse a site it doesn't know, and its answer counts all the same", async () => {
    const refused = new Error("403: an Origin it doesn't know");
    // It answers only where no site is named: checked, and a wrong chain stops.
    expect(
      await check(
        {},
        { [SERVER_RPC]: MAINNET, [BROWSER_RPC]: [refused, MAINNET] },
        { browser: true }
      )
    ).toEqual({
      result: "checked",
      thrown: null,
      lines: [],
      asked: [
        { url: SERVER_RPC },
        { url: BROWSER_RPC, origin: "https://bench.markets" },
        { url: BROWSER_RPC },
      ],
    });
    expect(
      (
        await check(
          { SOLANA_CLUSTER: "devnet" },
          { [SERVER_RPC]: DEVNET, [BROWSER_RPC]: [refused, MAINNET] },
          { browser: true }
        )
      ).thrown
    ).toBe(
      "SOLANA_CLUSTER is devnet, but the browser's RPC (PUBLIC_SOLANA_RPC_URL) answers for another chain: nothing runs"
    );
  });

  test("the browser's RPC that doesn't answer either way is one line and never a stop: a provider may answer browsers alone", async () => {
    for (const of of [
      {},
      { SOLANA_CLUSTER: "devnet" as const },
      { SOLANA_CLUSTER: "devnet" as const, NODE_ENV: "development" },
    ]) {
      const right = of.SOLANA_CLUSTER === "devnet" ? DEVNET : MAINNET;
      expect(
        await check(
          of,
          { [SERVER_RPC]: right, [BROWSER_RPC]: new Error("403") },
          { browser: true }
        )
      ).toEqual({
        result: "checked",
        thrown: null,
        lines: [
          "[start] the browser's RPC couldn't be asked which chain it is: unchecked",
        ],
        asked: [
          { url: SERVER_RPC },
          { url: BROWSER_RPC, origin: "https://bench.markets" },
          { url: BROWSER_RPC },
        ],
      });
    }
    // A browser's RPC on this machine beside devnet's own isn't asked.
    expect(
      (
        await check(
          { SOLANA_CLUSTER: "devnet", PUBLIC_SOLANA_RPC_URL: HERE },
          { [SERVER_RPC]: DEVNET },
          { browser: true }
        )
      ).asked
    ).toEqual([{ url: SERVER_RPC }]);
  });

  test("asking an RPC: one getGenesisHash request, with Bench's origin where it is the browser's; anything but a hash is no answer", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const answer = (body: unknown, status = 200) =>
      spyOn(globalThis, "fetch").mockImplementation((async (
        url: string,
        init: RequestInit
      ) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(body), { status });
      }) as unknown as typeof fetch);
    let fetching = answer({ jsonrpc: "2.0", id: 1, result: MAINNET });
    try {
      expect(await readGenesisHash(SERVER_RPC)).toBe(MAINNET);
      expect(
        await readGenesisHash(BROWSER_RPC, { origin: "https://bench.markets" })
      ).toBe(MAINNET);
      expect(calls.map((call) => call.url)).toEqual([SERVER_RPC, BROWSER_RPC]);
      expect(calls.map((call) => call.init.method)).toEqual(["POST", "POST"]);
      expect(JSON.parse(String(calls[0].init.body))).toEqual({
        jsonrpc: "2.0",
        id: 1,
        method: "getGenesisHash",
      });
      expect(calls.map((call) => call.init.headers)).toEqual([
        { "content-type": "application/json" },
        { "content-type": "application/json", origin: "https://bench.markets" },
      ]);
      for (const [body, status] of [
        [{ error: { code: -32601 } }, 200],
        [{ result: 7 }, 200],
        [{ result: "short" }, 200],
        [{ result: MAINNET }, 403],
      ] as const) {
        fetching.mockRestore();
        fetching = answer(body, status);
        await expect(readGenesisHash(SERVER_RPC)).rejects.toThrow();
      }
    } finally {
      fetching.mockRestore();
    }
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

  test("checked in production only; a role refused stops the server", async () => {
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
  });

  test("in production a database that doesn't answer in time, try after try, stops the process: it never serves or runs unchecked (the follow-up round's 04-14)", async () => {
    const error = spyOn(console, "error").mockImplementation(() => {});
    const paused: number[] = [];
    const retry = {
      sleep: async (ms: number) => {
        paused.push(ms);
      },
    };
    try {
      // One that never answers: three tries, each given up after its time.
      let asked = 0;
      await expect(
        checkDatabaseRoleAtStart(
          { NODE_ENV: "production" },
          () => {
            asked++;
            return new Promise(() => {});
          },
          20,
          retry
        )
      ).rejects.toThrow(
        "The database connection's role couldn't be read (3 tries): nothing runs until it is checked"
      );
      expect(asked).toBe(3);
      expect(paused).toEqual([1_000, 1_000]);
      // One that refuses the connection: the same.
      await expect(
        checkDatabaseRoleAtStart(
          { NODE_ENV: "production" },
          async () => {
            throw new Error("connect ECONNREFUSED postgres://owner:pw@db");
          },
          20,
          retry
        )
      ).rejects.toThrow(ServerKeyError);
      // A line per try, naming no URL or error.
      expect(error.mock.calls.map((call) => String(call[0]))).toEqual([
        "[start] the database's role couldn't be read (try 1 of 3)",
        "[start] the database's role couldn't be read (try 2 of 3)",
        "[start] the database's role couldn't be read (try 3 of 3)",
        "[start] the database's role couldn't be read (try 1 of 3)",
        "[start] the database's role couldn't be read (try 2 of 3)",
        "[start] the database's role couldn't be read (try 3 of 3)",
      ]);
      // One that answers at the second try is checked, and its role decides.
      let tries = 0;
      expect(
        await checkDatabaseRoleAtStart(
          { NODE_ENV: "production" },
          async () => {
            if (++tries === 1) throw new Error("not yet");
            return app;
          },
          20,
          retry
        )
      ).toBe("checked");
      tries = 0;
      await expect(
        checkDatabaseRoleAtStart(
          { NODE_ENV: "production" },
          async () => {
            if (++tries === 1) throw new Error("not yet");
            return { ...app, ownsUsers: true };
          },
          20,
          retry
        )
      ).rejects.toThrow(
        "The database connection's role is refused: it owns the tables (users)"
      );
    } finally {
      error.mockRestore();
    }
  });

  test("the settle job checks it before anything else: a job whose check fails is never made, and sends nothing (04-14)", async () => {
    /** A payer that never signs here: nothing is sent. */
    const payer = {
      address: (await generateKeyPairSigner()).address,
      sign: async (): Promise<SignatureBytes> => {
        throw new Error("nothing is signed here");
      },
    };
    const refused = new ServerKeyError(
      "The database connection's role is refused: it is a superuser"
    );
    let checked = 0;
    await expect(
      createSettleDependencies({
        benchPayer: payer,
        rpcUrl: "http://127.0.0.1:9",
        print: () => {},
        checkDatabase: async () => {
          checked++;
          throw refused;
        },
      })
    ).rejects.toBe(refused);
    expect(checked).toBe(1);
    const deps = await createSettleDependencies({
      benchPayer: payer,
      rpcUrl: "http://127.0.0.1:9",
      print: () => {},
      checkDatabase: async () => {
        checked++;
      },
    });
    expect(checked).toBe(2);
    expect(typeof deps.listClosedSales).toBe("function");
    // Without one of its own, the job's is the server's: outside production
    // it isn't made (these tests' NODE_ENV is "test").
    expect(
      typeof (
        await createSettleDependencies({
          benchPayer: payer,
          rpcUrl: "http://127.0.0.1:9",
          print: () => {},
        })
      ).listClosedSales
    ).toBe("function");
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
