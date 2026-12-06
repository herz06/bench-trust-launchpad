import "./test-env";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  fetchMarketMap,
  MarketRequestError,
  type FetchLike,
} from "../market/client";
import type { MarketMapPayload } from "../market/types";
import { isTrialTokenNumber } from "../trial-tokens";
import {
  assembleMap,
  createMarketMap,
  MAP_READ_TIMEOUT_MS,
  MAP_REFRESH_MS,
  MAP_RETRY_MS,
  MAP_STALE_MS,
  type MapListedToken,
  type MapRead,
} from "./market-map";
import {
  handleFoundersMap,
  type FoundersMapDependencies,
  type MarketMapDependencies,
} from "./market-map-handlers";
import { isFounder } from "./network";
import { TEST_FOUNDER_X_USER_ID } from "./test-env";
import { addressOf } from "./test-market";
import { DIRECTORY_READ_TIMEOUT_MS } from "./token-directory";

/**
 * The map (GET /api/me/map): what the server keeps (market-map.ts: which
 * tokens, which lines, what is left out and why), how often it reads it and
 * what it serves while reads fail; who may have it (founders only, until
 * the Map opens to everyone) and that nobody else is answered anything of
 * it; the handler's answer, that nothing of a member but a token number is
 * ever answered, and what a failure answers and logs; how the server wires
 * it; and the browser's helper against the handler.
 *
 * The statement that reads the connections is held against Postgres in
 * connections.test.ts (connectionGraph), and the list the tokens come from
 * in market-runtime.test.ts (listedTokens).
 */

/** Where the tests' clock stands: a whole second, in milliseconds. */
const START = 1_764_756_000_000;

/** Bench's ids for members. Never to be answered. */
const LENA = "11111111-1111-4111-8111-111111111111";
const MIRA = "22222222-2222-4222-8222-222222222222";
const OLGA = "33333333-3333-4333-8333-333333333333";
const OTTO = "44444444-4444-4444-8444-444444444444";
const IDS = [LENA, MIRA, OLGA, OTTO];

/** A token's address, and its owner's wallet, which no answer may name. */
const mintOf = (number: number) => addressOf(1, number);
const walletOf = (number: number) => addressOf(5, number);

/**
 * The list: TT 12 (lena's) and TT 6 (mira's) are live, TT 31 (olga's) is in
 * its trusted sale. TT 13 is live, but the wallet its state names is otto's,
 * whose number is 77: its owner isn't confirmed.
 */
const LISTED: readonly MapListedToken[] = [
  { number: 12, mint: mintOf(12), owner: walletOf(12), live: true },
  { number: 6, mint: mintOf(6), owner: walletOf(6), live: true },
  { number: 31, mint: mintOf(31), owner: walletOf(31), live: false },
  { number: 13, mint: mintOf(13), owner: walletOf(13), live: true },
];
const MEMBERS = new Map([
  [walletOf(12), { id: LENA, tokenNumber: 12 }],
  [walletOf(6), { id: MIRA, tokenNumber: 6 }],
  [walletOf(31), { id: OLGA, tokenNumber: 31 }],
  [walletOf(13), { id: OTTO, tokenNumber: 77 }],
]);
const WALLETS = [...MEMBERS.keys()];

/**
 * The connections, by number: lena with mira, with olga (in her sale) and
 * with 40 (no token yet); olga with 40; 40 with 41 (neither has a token);
 * 13 (unconfirmed) with lena and with 41; lena with a hidden trial number.
 */
const GRAPH = {
  links: [
    [6, 12],
    [12, 13],
    [12, 31],
    [12, 40],
    [12, 99_000_002],
    [13, 41],
    [31, 40],
    [40, 41],
  ] as [number, number][],
  complete: true,
};

/** What a map may say, in full: the lines that may be drawn above. */
const DRAWN: [number, number][] = [
  [6, 12],
  [12, 31],
  [12, 40],
  [31, 40],
  [40, 41],
];

/** The tokens above as the map has them. */
const TOKENS = [
  { number: 6, mint: mintOf(6), live: true, ownerConfirmed: true },
  { number: 12, mint: mintOf(12), live: true, ownerConfirmed: true },
  { number: 13, mint: mintOf(13), live: true, ownerConfirmed: false },
  { number: 31, mint: mintOf(31), live: false, ownerConfirmed: true },
];

/** What else a member's row and their people's lists hold: never to be answered either. */
const PERSON = {
  xUserId: "1234567890123456789",
  xHandle: "lena_on_x",
  benchHandle: "lena_bench",
  name: "Lena Example",
  avatarUrl: "https://pbs.twimg.com/profile_images/1/lena_normal.jpg",
  walletLookupHash: "lookup-hash-of-lenas-wallet",
};

/** That `value` names no member and no wallet, however it is written. */
function namesNobody(value: unknown) {
  const text = JSON.stringify(value);
  for (const secret of [...IDS, ...WALLETS, ...Object.values(PERSON)])
    expect(text).not.toContain(secret);
}

let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The map wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: a fixed line, which names no member, token or URL.
  for (const line of errors)
    expect(["[market] map: unreadable", "[market] map failed"]).toContain(line);
});

// ---------------------------------------------------------------- which tokens, which lines

describe("the map from one read of its sources", () => {
  const assemble = (
    overrides: Partial<Parameters<typeof assembleMap>[0]> = {}
  ) =>
    assembleMap({
      listed: LISTED,
      members: MEMBERS,
      graph: GRAPH,
      hidden: isTrialTokenNumber,
      ...overrides,
    });

  test("every token on the list once, the lowest number first, live or in its sale, with whether its owner is confirmed; nothing else of the owner", () => {
    const map = assemble();
    expect(map.tokens).toEqual(TOKENS);
    namesNobody(map);
  });

  test("every connection by number, also between tokens in their sale and members without a token; none that touches an unconfirmed token or a hidden trial number", () => {
    expect(assemble().links).toEqual(DRAWN);
    // While the trial tokens are shown, a trial number's lines are too.
    expect(assemble({ hidden: () => false }).links).toContainEqual([
      12, 99_000_002,
    ]);
  });

  test("an owner is confirmed by the token directory's rule: the wallet the token's state names is that of the member with this number", () => {
    // Otto's wallet named on TT 13, his number 77: not his. A wallet that is
    // no member's: nobody's.
    const map = assemble({
      listed: [
        ...LISTED,
        { number: 50, mint: mintOf(50), owner: walletOf(50), live: false },
      ],
    });
    expect(map.tokens.find(({ number }) => number === 13)).toEqual(TOKENS[2]);
    expect(map.tokens.find(({ number }) => number === 50)).toEqual({
      number: 50,
      mint: mintOf(50),
      live: false,
      ownerConfirmed: false,
    });
  });

  test("a number listed twice is no token: left out, with its lines; a wallet named on two tokens confirms neither", () => {
    const map = assemble({
      listed: [
        ...LISTED,
        { number: 20, mint: mintOf(20), owner: walletOf(20), live: true },
        { number: 20, mint: mintOf(120), owner: walletOf(120), live: true },
        { number: 21, mint: mintOf(21), owner: walletOf(21), live: true },
        { number: 22, mint: mintOf(22), owner: walletOf(21), live: false },
      ],
      members: new Map([
        ...MEMBERS,
        [walletOf(20), { id: MIRA, tokenNumber: 20 }],
        [walletOf(21), { id: OLGA, tokenNumber: 21 }],
      ]),
      graph: {
        links: [...GRAPH.links, [12, 20], [12, 21], [12, 22], [20, 40]],
        complete: true,
      },
    });
    expect(map.tokens.map(({ number }) => number)).toEqual([
      6, 12, 13, 21, 22, 31,
    ]);
    expect(
      map.tokens.filter(({ number }) => number === 21 || number === 22)
    ).toEqual([
      { number: 21, mint: mintOf(21), live: true, ownerConfirmed: false },
      { number: 22, mint: mintOf(22), live: false, ownerConfirmed: false },
    ]);
    expect(map.links).toEqual(DRAWN);
  });

  test("a hidden trial token on the list is left out too, with its lines", () => {
    const map = assemble({
      listed: [
        ...LISTED,
        {
          number: 99_000_002,
          mint: mintOf(99),
          owner: walletOf(99),
          live: true,
        },
      ],
      members: new Map([
        ...MEMBERS,
        [walletOf(99), { id: OTTO, tokenNumber: 99_000_002 }],
      ]),
    });
    expect(map.tokens).toEqual(TOKENS);
    expect(map.links).toEqual(DRAWN);
  });

  test("a cut list of connections says so", () => {
    expect(assemble().complete).toBe(true);
    expect(assemble({ graph: { ...GRAPH, complete: false } }).complete).toBe(
      false
    );
  });
});

// ---------------------------------------------------------------- as the server keeps it

/**
 * The server's map over sources that count how often they are asked, and a
 * clock that only moves when a test moves it.
 */
function world(options: { readTimeoutMs?: number } = {}) {
  const state = {
    time: START,
    lists: 0,
    lookups: 0,
    graphs: 0,
    listed: LISTED as readonly MapListedToken[] | null,
    graph: GRAPH,
    failing: false,
    /** Holds the database's answer until it resolves. */
    hold: null as Promise<void> | null,
  };
  /** As drizzle fails: the statement and a member's id in the message. */
  const failure = () => new Error(`Failed query: select ...\nparams: ${LENA}`);
  const { map } = createMarketMap({
    listedTokens: async () => {
      state.lists += 1;
      return state.listed;
    },
    membersForWallets: async (wallets) => {
      state.lookups += 1;
      await state.hold;
      if (state.failing) throw failure();
      return new Map(
        [...MEMBERS].filter(([wallet]) => wallets.includes(wallet))
      );
    },
    connectionGraph: async () => {
      state.graphs += 1;
      await state.hold;
      if (state.failing) throw failure();
      return state.graph;
    },
    hidden: isTrialTokenNumber,
    now: () => state.time,
    readTimeoutMs: options.readTimeoutMs,
  });
  return { state, map };
}

describe("the map as the server keeps it", () => {
  test("the times: read again at most every minute; 15 seconds after a failure that left nothing; a map served for 10 minutes while reads fail; 3 seconds for the database", () => {
    expect(MAP_REFRESH_MS).toBe(60_000);
    expect(MAP_RETRY_MS).toBe(15_000);
    expect(MAP_STALE_MS).toBe(10 * 60_000);
    expect(MAP_READ_TIMEOUT_MS).toBe(DIRECTORY_READ_TIMEOUT_MS);
    expect(MAP_READ_TIMEOUT_MS).toBe(3_000);
  });

  test("the map, when its read began in unix seconds, and nothing of an owner but whether they are confirmed", async () => {
    const w = world();
    const map = await w.map();
    expect(map).toEqual({
      readAt: START / 1000,
      tokens: TOKENS,
      links: DRAWN,
      complete: true,
    });
    namesNobody(map);
  });

  test("read when it is first asked for, and again at most every minute, however many ask", async () => {
    const w = world();
    // Nothing is read until somebody asks.
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([0, 0, 0]);
    const first = await w.map();
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([1, 1, 1]);

    // A thousand visitors within the minute: the same map, no read.
    w.state.time = START + MAP_REFRESH_MS - 1;
    for (let i = 0; i < 1_000; i++) expect(await w.map()).toBe(first);
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([1, 1, 1]);

    // A minute on: read again, with what has come since.
    w.state.graph = {
      links: [...GRAPH.links, [41, 42]],
      complete: true,
    };
    w.state.time = START + MAP_REFRESH_MS;
    const second = await w.map();
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([2, 2, 2]);
    expect(second?.readAt).toBe((START + MAP_REFRESH_MS) / 1000);
    expect(second?.links).toEqual([...DRAWN, [41, 42]]);
  });

  test("those who ask at the same time share one read", async () => {
    const w = world();
    let release!: () => void;
    w.state.hold = new Promise((resolve) => (release = resolve));
    const asked = Array.from({ length: 50 }, () => w.map());
    release();
    const maps = await Promise.all(asked);
    expect(new Set(maps).size).toBe(1);
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([1, 1, 1]);
  });

  test("a read that fails: the map before it, for up to 10 minutes from its read, one line per failed read; then none, and 15 seconds on a read again", async () => {
    const w = world();
    const first = await w.map();

    w.state.failing = true;
    w.state.time = START + MAP_STALE_MS - 1;
    expect(await w.map()).toBe(first);
    expect(errors).toEqual(["[market] map: unreadable"]);

    // Ten minutes after its read the map is too old to serve.
    w.state.time = START + MAP_STALE_MS;
    expect(await w.map()).toBeNull();
    // Not read again before 15 seconds have passed since the last read.
    w.state.time = START + MAP_STALE_MS - 1 + MAP_RETRY_MS - 1;
    expect(await w.map()).toBeNull();
    expect(w.state.graphs).toBe(2);
    w.state.time = START + MAP_STALE_MS - 1 + MAP_RETRY_MS;
    expect(await w.map()).toBeNull();
    expect(w.state.graphs).toBe(3);
    expect(errors).toEqual([
      "[market] map: unreadable",
      "[market] map: unreadable",
    ]);

    // The database back: a map again, 15 seconds on.
    w.state.failing = false;
    w.state.time += MAP_RETRY_MS;
    expect((await w.map())?.links).toEqual(DRAWN);
  });

  test("no list of tokens: no map, nothing asked of the database and no line here (the list logs its own); the list asked again 15 seconds on", async () => {
    const w = world();
    w.state.listed = null;
    expect(await w.map()).toBeNull();
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([1, 0, 0]);
    expect(errors).toEqual([]);
    w.state.time = START + MAP_RETRY_MS - 1;
    expect(await w.map()).toBeNull();
    expect(w.state.lists).toBe(1);
    w.state.listed = LISTED;
    w.state.time = START + MAP_RETRY_MS;
    expect((await w.map())?.tokens).toEqual(TOKENS);
    expect([w.state.lists, w.state.lookups, w.state.graphs]).toEqual([2, 1, 1]);
  });

  test("a database that doesn't answer in time: the read counts as failed, and nobody waits past it", async () => {
    const w = world({ readTimeoutMs: 20 });
    // Never answers.
    w.state.hold = new Promise(() => {});
    const began = Date.now();
    expect(await w.map()).toBeNull();
    expect(Date.now() - began).toBeLessThan(2_000);
    expect(errors).toEqual(["[market] map: unreadable"]);
  });
});

// ---------------------------------------------------------------- the route's answer

/** The map as the server keeps it, for the handler. */
const READ: MapRead = {
  readAt: START / 1000,
  tokens: TOKENS,
  links: DRAWN,
  complete: true,
};

/** Asked by the test server's founder (test-env.ts). */
const FOUNDER = { xUserId: TEST_FOUNDER_X_USER_ID };

/**
 * The route's dependencies over a map, asked by `member` (the founder
 * unless a test says otherwise), with the server's own list of founders.
 */
const deps = (
  map: () => Promise<unknown>,
  member: () => Promise<{ xUserId: string } | null> = async () => FOUNDER
): FoundersMapDependencies => ({
  member,
  isFounder: (xUserId) => isFounder(xUserId),
  map: map as MarketMapDependencies["map"],
});

/** Every answer of the route, the map's and every refusal: one viewer's, kept by nobody. */
const PRIVATE = "private, no-store";

describe("who may have the map: founders only, until it opens to everyone", () => {
  /** A map that may not be read: a refusal must come first. */
  const unread = async () => {
    throw new Error("The map was read for someone who may not have it");
  };

  test("founders by X account id, as the server lists them, and nobody else", () => {
    expect(isFounder(TEST_FOUNDER_X_USER_ID)).toBe(true);
    for (const xUserId of [
      "",
      PERSON.xUserId,
      ` ${TEST_FOUNDER_X_USER_ID}`,
      `${TEST_FOUNDER_X_USER_ID},`,
      TEST_FOUNDER_X_USER_ID.toUpperCase(),
      TEST_FOUNDER_X_USER_ID.slice(0, -1),
    ])
      expect({ xUserId, founder: isFounder(xUserId) }).toEqual({
        xUserId,
        founder: false,
      });
  });

  test("nobody signed in: 401, kept by nobody, nothing of the map asked or said, nothing logged", async () => {
    const response = await handleFoundersMap(deps(unread, async () => null));
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe(PRIVATE);
    expect(await response.json()).toEqual({
      error: { code: "signed_out", message: "Not signed in" },
    });
    expect(errors).toEqual([]);
  });

  test("a member who isn't a founder: 404, as if there were no map; kept by nobody, nothing of the map asked or said, nothing logged", async () => {
    for (const member of [
      { xUserId: PERSON.xUserId },
      { xUserId: "" },
      // A handle is no X account id, whatever it says.
      { xUserId: "founder" },
    ]) {
      let asked = 0;
      const response = await handleFoundersMap(
        deps(
          async () => {
            asked += 1;
            return READ;
          },
          async () => member
        )
      );
      expect({ member, status: response.status }).toEqual({
        member,
        status: 404,
      });
      expect(response.headers.get("cache-control")).toBe(PRIVATE);
      expect(await response.json()).toEqual({
        error: { code: "not_found", message: "Not found" },
      });
      expect(asked).toBe(0);
    }
    expect(errors).toEqual([]);
  });

  test("in that order: the session, then whether it is a founder's, then the map; the check is given the X account id alone", async () => {
    const asked: string[] = [];
    const response = await handleFoundersMap({
      member: async () => {
        asked.push("session");
        return FOUNDER;
      },
      isFounder: (...given: unknown[]) => {
        asked.push(`founder ${JSON.stringify(given)}`);
        return isFounder(TEST_FOUNDER_X_USER_ID);
      },
      map: async () => {
        asked.push("map");
        return READ;
      },
    });
    expect(response.status).toBe(200);
    expect(asked).toEqual([
      "session",
      `founder ${JSON.stringify([TEST_FOUNDER_X_USER_ID])}`,
      "map",
    ]);
  });

  test("a session that can't be read: 503, kept by nobody, the map not asked; one fixed line, nothing of the failure", async () => {
    const response = await handleFoundersMap(
      deps(unread, async () => {
        throw new Error(`Failed query: params: ${PERSON.xUserId} ${LENA}`);
      })
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe(PRIVATE);
    const text = await response.text();
    expect(text).not.toContain(LENA);
    expect(text).not.toContain(PERSON.xUserId);
    expect(errors).toEqual(["[market] map failed"]);
  });
});

describe("GET /api/me/map, asked by a founder", () => {
  test("the map as the server keeps it: the tokens by number, the lines by their numbers, kept by nobody", async () => {
    const response = await handleFoundersMap(
      deps(async () => ({
        ...READ,
        tokens: [...READ.tokens].reverse(),
        links: [...READ.links].reverse(),
      }))
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe(PRIVATE);
    expect(await response.json()).toEqual({
      readAt: READ.readAt,
      tokens: TOKENS,
      links: DRAWN,
      complete: true,
    });
  });

  test("numbers, never names: nothing else of the read is answered, whatever it carries besides", async () => {
    const response = await handleFoundersMap(
      deps(async () => ({
        ...READ,
        tokens: READ.tokens.map((token) => ({
          ...token,
          owner: walletOf(token.number),
          memberId: LENA,
          ...PERSON,
        })),
        links: READ.links.map((link) => Object.assign([...link], PERSON)),
        owners: MEMBERS,
        members: IDS,
        people: [{ tokenNumber: 12, ...PERSON }],
        ...PERSON,
      }))
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual([
      "complete",
      "links",
      "readAt",
      "tokens",
    ]);
    for (const token of body.tokens as object[])
      expect(Object.keys(token).sort()).toEqual([
        "live",
        "mint",
        "number",
        "ownerConfirmed",
      ]);
    expect(body.links).toEqual(DRAWN);
    namesNobody(body);
  });

  test("no map to serve: 503 unavailable, kept by nobody, and nothing logged", async () => {
    const response = await handleFoundersMap(deps(async () => null));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe(PRIVATE);
    expect(await response.json()).toEqual({
      error: {
        code: "unavailable",
        message: "The map can't be read right now",
      },
    });
    expect(errors).toEqual([]);
  });

  test("anything that isn't a map answers 503 without its message, as one fixed line", async () => {
    const odd: unknown[] = [
      { ...READ, readAt: Number.NaN },
      { ...READ, complete: "yes" },
      { ...READ, tokens: "6,12" },
      { ...READ, links: null },
      ...[0, -1, 1.5, "12", null].map((number) => ({
        ...READ,
        tokens: [{ ...TOKENS[0], number }],
      })),
      { ...READ, tokens: [{ ...TOKENS[0], mint: "not-an-address" }] },
      { ...READ, tokens: [{ ...TOKENS[0], live: "yes" }] },
      { ...READ, tokens: [{ ...TOKENS[0], ownerConfirmed: undefined }] },
      { ...READ, tokens: [TOKENS[0], TOKENS[0]] },
      ...[[12, 12], [13, 12], [12], [12, 13, 14], "12-13", [12, "13"]].map(
        (link) => ({ ...READ, links: [link] })
      ),
      { ...READ, links: [DRAWN[0], DRAWN[0]] },
    ];
    for (const read of odd) {
      errors.length = 0;
      const response = await handleFoundersMap(deps(async () => read));
      expect({ read, status: response.status }).toEqual({ read, status: 503 });
      expect(response.headers.get("cache-control")).toBe(PRIVATE);
      expect(errors).toEqual(["[market] map failed"]);
    }
    errors.length = 0;
    const thrown = await handleFoundersMap(
      deps(async () => {
        throw new Error(`Failed query: params: ${LENA}`);
      })
    );
    expect(thrown.status).toBe(503);
    const text = await thrown.text();
    expect(text).not.toContain(LENA);
    expect(errors).toEqual(["[market] map failed"]);
  });

  test("over the server's map: what the read keeps is what the route answers", async () => {
    const w = world();
    const response = await handleFoundersMap(deps(w.map));
    expect(await response.json()).toEqual({
      readAt: START / 1000,
      tokens: TOKENS,
      links: DRAWN,
      complete: true,
    });
  });
});

// ---------------------------------------------------------------- how the server wires it

const ROOT = path.resolve(import.meta.dir, "../../..");

/** A source without its comments: what it does, not what it says about itself. */
const codeOf = (file: string) =>
  readFileSync(path.join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

/**
 * Every source the server or a browser could run, tests aside, as paths
 * from the repo's root: the app, the scripts, the packages, the deploy
 * folder, and the root's proxy and instrumentation.
 */
function sourceFiles(): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const name of readdirSync(path.join(ROOT, directory))) {
      if (["node_modules", ".next", "dist", ".wrangler"].includes(name))
        continue;
      const file = `${directory}/${name}`;
      if (statSync(path.join(ROOT, file)).isDirectory()) walk(file);
      else if (/\.(tsx?|m?js)$/.test(name) && !/\.test\.tsx?$/.test(name))
        found.push(file);
    }
  };
  for (const directory of ["app", "scripts", "packages", "deploy"])
    walk(directory);
  return [...found, "proxy.ts", "instrumentation.ts"].sort();
}

describe("the route on this server", () => {
  test("one route serves the map, a member's own: none under /api/market/, which everyone may ask and anyone may keep", () => {
    expect(existsSync(path.join(ROOT, "app/api/me/map/route.ts"))).toBe(true);
    expect(existsSync(path.join(ROOT, "app/api/market/map"))).toBe(false);
  });

  test("the route returns what the handler returns, with this server's dependencies, and nothing of its own", () => {
    const source = codeOf("app/api/me/map/route.ts");
    expect(
      [...source.matchAll(/\breturn\b[^;]*;/g)].map(([statement]) =>
        statement.replace(/\s+/g, " ")
      )
    ).toEqual(["return handleFoundersMap(foundersMapDependencies());"]);
    expect(
      [...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g)].map(
        ([, name]) => name
      )
    ).toEqual(["GET"]);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
  });

  test("its dependencies: the session's X account id alone, the server's list of founders, and the server's one map", () => {
    const source = codeOf("app/lib/server/founders-map-runtime.ts").replace(
      /\s+/g,
      " "
    );
    expect(source).toContain(
      "export function foundersMapDependencies(): FoundersMapDependencies { return { member: async () => { const user = await getSessionUser(); return user === null ? null : { xUserId: user.xUserId }; }, isFounder: (xUserId) => isFounder(xUserId), map: marketMapDependencies().map, }; }"
    );
  });

  test("its tokens are the market's own list, its owners confirmed from the same lookup of wallets, its lines read by connectionGraph, a hidden trial number left out", () => {
    // Made on first use in market-runtime.ts, which no unit test runs with
    // a real database and chain.
    const source = codeOf("app/lib/server/market-runtime.ts").replace(
      /\s+/g,
      " "
    );
    expect(source.match(/\bcreateMarketMap\(/g)).toHaveLength(1);
    expect(source).toContain(
      "export function marketMapDependencies(): MarketMapDependencies { const map = (marketMap ??= createMarketMap({ listedTokens: () => serverMarket().listedTokens(), membersForWallets: (wallets) => membersForWallets(wallets), connectionGraph: () => connectionGraph(), hidden: (number) => serverTrialFilter().hidden && isTrialTokenNumber(number), })); return { map: () => map.map() }; }"
    );
    // The market's one list: the trial filter stands where it is read.
    expect(source).toContain(
      "listSales: async () => serverTrialFilter().sales(await listSales(rpcUrl)),"
    );
  });

  test("the map is read in one place and served from one place: no other source names a part of it", () => {
    // A second reader of the server's map, or a second page drawing it,
    // would hand it out past the founders' check.
    const sources = sourceFiles().map((file) => [file, codeOf(file)] as const);
    expect(sources.length).toBeGreaterThan(100);
    const namedBy = (name: string) =>
      sources
        .filter(([, code]) => new RegExp(`\\b${name}\\b`).test(code))
        .map(([file]) => file);
    expect({
      connectionGraph: namedBy("connectionGraph"),
      assembleMap: namedBy("assembleMap"),
      createMarketMap: namedBy("createMarketMap"),
      marketMapDependencies: namedBy("marketMapDependencies"),
      foundersMapDependencies: namedBy("foundersMapDependencies"),
      handleFoundersMap: namedBy("handleFoundersMap"),
      fetchMarketMap: namedBy("fetchMarketMap"),
      useMarketMap: namedBy("useMarketMap"),
      MapView: namedBy("MapView"),
    }).toEqual({
      connectionGraph: [
        "app/lib/server/connections.ts",
        "app/lib/server/market-map.ts",
        "app/lib/server/market-runtime.ts",
      ],
      assembleMap: ["app/lib/server/market-map.ts"],
      createMarketMap: [
        "app/lib/server/market-map.ts",
        "app/lib/server/market-runtime.ts",
      ],
      marketMapDependencies: [
        "app/lib/server/founders-map-runtime.ts",
        "app/lib/server/market-runtime.ts",
      ],
      foundersMapDependencies: [
        "app/api/me/map/route.ts",
        "app/lib/server/founders-map-runtime.ts",
      ],
      handleFoundersMap: [
        "app/api/me/map/route.ts",
        "app/lib/server/market-map-handlers.ts",
      ],
      fetchMarketMap: [
        "app/lib/hooks/use-market.ts",
        "app/lib/market/client.ts",
      ],
      useMarketMap: [
        "app/components/site/map-view.tsx",
        "app/lib/hooks/use-market.ts",
      ],
      MapView: ["app/(site)/map/page.tsx", "app/components/site/map-view.tsx"],
    });
    // The server's one map is kept in one variable, handed out by
    // marketMapDependencies alone (above).
    expect(
      codeOf("app/lib/server/market-runtime.ts").match(/\bmarketMap\b/g)
    ).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- the browser's helper

describe("the browser's helper against this handler", () => {
  const through =
    (dependencies: FoundersMapDependencies): FetchLike =>
    async (input, init) => {
      // A GET of the one path, which the browser keeps no copy of: nothing
      // else goes to the server.
      expect(init).toEqual({ method: "GET", cache: "no-store" });
      expect(String(input)).toBe("/api/me/map");
      return handleFoundersMap(dependencies);
    };

  test("the map, as the page's types say", async () => {
    const map: MarketMapPayload = await fetchMarketMap({
      fetch: through(deps(async () => READ)),
    });
    expect(map).toEqual({
      readAt: READ.readAt,
      tokens: TOKENS,
      links: DRAWN,
      complete: true,
    });
  });

  test("an answer that isn't a map is refused; the server's refusal keeps its code", async () => {
    const answering =
      (body: unknown, status = 200): FetchLike =>
      async () =>
        Response.json(body, { status });
    for (const body of [
      { ...READ, readAt: "now" },
      { ...READ, complete: undefined },
      { ...READ, tokens: [{ ...TOKENS[0], mint: "x" }] },
      { ...READ, tokens: [{ ...TOKENS[0], number: 0 }] },
      { ...READ, links: [[12, 6]] },
      { ...READ, links: [[6, 12, 13]] },
      { ...READ, links: "6-12" },
    ]) {
      const failure = await fetchMarketMap({ fetch: answering(body) }).catch(
        (caught: unknown) => caught
      );
      expect(failure).toBeInstanceOf(MarketRequestError);
      expect((failure as MarketRequestError).code).toBe("request_failed");
    }
    const refused = (await fetchMarketMap({
      fetch: through(deps(async () => null)),
    }).catch((caught: unknown) => caught)) as MarketRequestError;
    expect(refused).toBeInstanceOf(MarketRequestError);
    expect([refused.code, refused.status]).toEqual(["unavailable", 503]);
  });

  test("anyone but a founder is refused with the server's code, and given nothing of the map", async () => {
    for (const [member, code, status] of [
      [null, "signed_out", 401],
      [{ xUserId: PERSON.xUserId }, "not_found", 404],
    ] as const) {
      const refused = (await fetchMarketMap({
        fetch: through(
          deps(
            async () => READ,
            async () => member
          )
        ),
      }).catch((caught: unknown) => caught)) as MarketRequestError;
      expect(refused).toBeInstanceOf(MarketRequestError);
      expect([refused.code, refused.status]).toEqual([code, status]);
    }
  });

  test("nothing else of an answer reaches the page", async () => {
    const map = await fetchMarketMap({
      fetch: async () =>
        Response.json({
          ...READ,
          owners: IDS,
          tokens: READ.tokens.map((token) => ({ ...token, memberId: LENA })),
        }),
    });
    expect(Object.keys(map).sort()).toEqual([
      "complete",
      "links",
      "readAt",
      "tokens",
    ]);
    namesNobody(map);
  });
});
