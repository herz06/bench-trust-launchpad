import { SECRET_RPC_URL } from "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  fetchTokenConnections,
  MarketRequestError,
  type FetchLike,
} from "../market/client";
import type {
  MarketConnectionsPayload,
  MarketTokensPayload,
} from "../market/types";
import { CONNECTION_NUMBERS_LISTED } from "./connections";
import type { TokenMarket } from "./market-chain";
import {
  handleMarketConnections,
  type ConnectionsRead,
  type MarketConnectionsDependencies,
} from "./market-connections-handlers";
import {
  handleMarketTokens,
  MARKET_MAX_AGE_SECONDS,
  type MarketHandlerDependencies,
} from "./market-handlers";
import {
  CONNECTION_LIST_REFRESH_MS,
  CONNECTION_LIST_RETRY_MS,
  CONNECTION_LIST_STALE_MS,
  CONNECTION_LIST_TIMEOUT_MS,
  CONNECTION_LISTS_KEPT,
  createConnectionLists,
} from "./market-runtime";
import { RECORDED_PULLS } from "./test-dlmm-market";
import { addressOf, SOL } from "./test-market";
import {
  CONNECTION_COUNTS_REFRESH_MS,
  CONNECTION_COUNTS_RETRY_MS,
  createTokenDirectory,
  DIRECTORY_READ_TIMEOUT_MS,
  type TokenOwners,
} from "./token-directory";

/**
 * GET /api/market/tokens/<number>/connections with its dependencies
 * injected: the numbers, their order, the cut at 2,000 and the total; that
 * nothing of a member but a token number is ever answered; every refusal,
 * with nothing read beyond it; what a failure answers and logs. Then the
 * lists as the server keeps them (market-runtime.ts: createConnectionLists),
 * the route over the server's real token directory beside the market's own
 * route (the same confirmation, the same count), how the server wires it,
 * and the browser's helper against the handler.
 *
 * The statement itself is held against Postgres in connections.test.ts.
 */

/** Where the tests' clock stands: a whole second, in milliseconds. */
const START = 1_762_810_830_000;
/** When the server read the list from its database. */
const READ_AT = START / 1000;

/** Bench's ids for two members: TT 12's owner and TT 6's. Never to be answered. */
const LENA = "11111111-1111-4111-8111-111111111111";
const MIRA = "22222222-2222-4222-8222-222222222222";
/** Their wallets, which the server knows and no answer may name. */
const LENA_WALLET = addressOf(5, 12);
const MIRA_WALLET = addressOf(5, 6);

/**
 * TT 12 (lena's) and TT 6 (mira's) are live, their owners confirmed; TT 13
 * is live, its owner not confirmed; TT 31's trusted sale runs, so it isn't
 * among the live tokens at all.
 */
const OWNERS: TokenOwners = {
  members: new Map([
    [12, LENA],
    [6, MIRA],
  ]),
  pulled: new Set([MIRA]),
  unconfirmed: new Set([13]),
};

let owners: TokenOwners | null;
/** By member: their list, as the server keeps it. */
let lists: Map<string, ConnectionsRead | null>;
/** What the handler asked, in order. */
let asked: string[];
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  owners = OWNERS;
  lists = new Map([
    [LENA, { readAt: READ_AT, total: 3, numbers: [3, 9, 41] }],
    [MIRA, { readAt: READ_AT, total: 0, numbers: [] }],
  ]);
  asked = [];
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The handler wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: a fixed line, which names no member, token or URL.
  for (const line of errors)
    expect([
      "[market] connections failed",
      "[market] connection-lists: unreadable",
      "[market] owners: unreadable",
      "[market] connections: unreadable",
    ]).toContain(line);
});

function deps(
  overrides: Partial<MarketConnectionsDependencies> = {}
): MarketConnectionsDependencies {
  return {
    owners: async () => {
      asked.push("owners");
      return owners;
    },
    connectionNumbers: async (memberId) => {
      asked.push(`numbers ${memberId}`);
      return lists.get(memberId) ?? null;
    },
    ...overrides,
  };
}

const body = async (response: Response) =>
  (await response.json()) as MarketConnectionsPayload & {
    error?: { code: string; message: string };
  };

const CACHED = `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`;

describe("GET /api/market/tokens/<number>/connections", () => {
  test("the token numbers of everyone the owner is connected with, the lowest first, and how many there are in all", async () => {
    const response = await handleMarketConnections("12", deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe(CACHED);
    expect(MARKET_MAX_AGE_SECONDS).toBe(5);
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      total: 3,
      numbers: [3, 9, 41],
    });
    // Who owns TT 12, then that member's list: each once, in that order.
    expect(asked).toEqual(["owners", `numbers ${LENA}`]);
    expect(errors).toEqual([]);
  });

  test("an owner without connections: an empty list and a total of 0, not an error", async () => {
    const response = await handleMarketConnections("6", deps());
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      total: 0,
      numbers: [],
    });
    expect(asked).toEqual(["owners", `numbers ${MIRA}`]);
  });

  test("numbers, never names: nothing of the owner or of anyone else follows, whatever the dependencies know besides", async () => {
    const response = await handleMarketConnections(
      "12",
      deps({
        owners: async () =>
          ({
            ...OWNERS,
            wallets: new Map([[12, LENA_WALLET]]),
            names: new Map([[12, "Lena Example"]]),
          }) as TokenOwners,
        connectionNumbers: async (memberId) =>
          ({
            readAt: READ_AT,
            total: 3,
            numbers: [3, 9, 41],
            memberId,
            owner: {
              name: "Lena Example",
              handle: "lena",
              wallet: LENA_WALLET,
            },
            people: [
              { tokenNumber: 3, name: "Mira Example", wallet: MIRA_WALLET },
            ],
          }) as ConnectionsRead,
      })
    );
    expect(response.status).toBe(200);
    const text = await response.clone().text();
    for (const secret of [
      LENA,
      MIRA,
      LENA_WALLET,
      MIRA_WALLET,
      "Lena",
      "Mira",
      "lena",
    ])
      expect(text).not.toContain(secret);
    expect(text).not.toMatch(/name|handle|wallet|owner|member|people/i);
    const answer = await body(response);
    expect(Object.keys(answer).sort()).toEqual(["numbers", "readAt", "total"]);
    for (const number of answer.numbers) expect(typeof number).toBe("number");
    expect(answer).toEqual({ readAt: READ_AT, total: 3, numbers: [3, 9, 41] });
  });

  test("each number once, the lowest first, whatever order the list came in", async () => {
    lists.set(LENA, { readAt: READ_AT, total: 5, numbers: [41, 3, 9, 3, 0] });
    const answer = await body(await handleMarketConnections("12", deps()));
    expect(answer.numbers).toEqual([0, 3, 9, 41]);
    // In numeric order, not as text: 100 after 99.
    lists.set(LENA, { readAt: READ_AT, total: 3, numbers: [100, 99, 1000] });
    expect(
      (await body(await handleMarketConnections("12", deps()))).numbers
    ).toEqual([99, 100, 1000]);
  });

  test("2,000 at the most, the lowest; `total` counts them all", async () => {
    expect(CONNECTION_NUMBERS_LISTED).toBe(2_000);
    // 2,500 numbers in no order, of 2,600 connections.
    const given = Array.from({ length: 2_500 }, (_, n) => (n * 7_919) % 2_500);
    lists.set(LENA, { readAt: READ_AT, total: 2_600, numbers: given });
    const answer = await body(await handleMarketConnections("12", deps()));
    expect(answer.total).toBe(2_600);
    expect(answer.numbers).toEqual(Array.from({ length: 2_000 }, (_, n) => n));
    // Exactly 2,000: all of them.
    lists.set(LENA, {
      readAt: READ_AT,
      total: 2_000,
      numbers: given.filter((n) => n >= 500),
    });
    const all = await body(await handleMarketConnections("12", deps()));
    expect(all.total).toBe(2_000);
    expect(all.numbers).toEqual(
      Array.from({ length: 2_000 }, (_, n) => n + 500)
    );
  });

  test("the number is digits only: anything else is refused before anything is asked", async () => {
    for (const bad of [
      "",
      "abc",
      "TT12",
      "12a",
      "-12",
      "+12",
      "12.0",
      "1e1",
      "0x1f",
      " 12",
      "12 ",
      "12\n",
      "12/connections",
      "12?x=1",
      "１２",
      "../12",
      "%31%32",
    ]) {
      const response = await handleMarketConnections(bad, deps());
      expect([bad, response.status]).toEqual([bad, 400]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "bad_request", message: "Name the token by its number" },
      });
    }
    for (const bad of [undefined, null, 12, ["12"], {}])
      expect(
        (await handleMarketConnections(bad as unknown as string, deps())).status
      ).toBe(400);
    expect(asked).toEqual([]);
  });

  test("no live token with a confirmed owner has the number: 404 from the owners alone, and nothing is read for it", async () => {
    for (const number of [
      // TT 13 is live, and Bench hasn't confirmed whose it is.
      "13",
      // TT 31's trusted sale runs: it isn't live.
      "31",
      "0",
      "7",
      // Only a number's own spelling names its token.
      "012",
      "0012",
      "06",
      "120",
      // Past any token number there can be.
      "4294967296",
      "9007199254740993",
      "12".repeat(200),
    ]) {
      asked.length = 0;
      const response = await handleMarketConnections(number, deps());
      expect([number, response.status]).toEqual([number, 404]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: {
          code: "not_found",
          message: "No live token with a confirmed owner has this number",
        },
      });
      // Nobody's list is read.
      expect(asked).toEqual(["owners"]);
    }
    expect(errors).toEqual([]);
  });

  test("while the owners can't be told, or there is no list to serve: 503 unavailable, kept by nobody", async () => {
    const cases: Array<[() => void, string, string[]]> = [
      [
        () => {
          owners = null;
        },
        "Market data isn't available right now",
        ["owners"],
      ],
      [
        () => {
          lists.set(LENA, null);
        },
        "The connections can't be read right now",
        ["owners", `numbers ${LENA}`],
      ],
    ];
    for (const [breakIt, message, askedFor] of cases) {
      breakIt();
      asked.length = 0;
      const response = await handleMarketConnections("12", deps());
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "unavailable", message },
      });
      expect(asked).toEqual(askedFor);
      owners = OWNERS;
    }
    // Where the database fails, it is logged where it is read, not per visitor.
    expect(errors).toEqual([]);
  });

  test("anything unexpected answers 503 without its message, as one fixed line", async () => {
    const read = (fields: Record<string, unknown>) => ({
      connectionNumbers: async () =>
        ({
          readAt: READ_AT,
          total: 3,
          numbers: [3, 9, 41],
          ...fields,
        }) as unknown as ConnectionsRead,
    });
    const failing: Partial<MarketConnectionsDependencies>[] = [
      {
        owners: () =>
          Promise.reject(new Error(`owners of ${LENA_WALLET}: ${LENA}`)),
      },
      {
        owners: () => {
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        },
      },
      {
        connectionNumbers: () =>
          Promise.reject(new Error(`Failed query\nparams: ${LENA}`)),
      },
      {
        connectionNumbers: () => {
          throw new Error(`Failed query\nparams: ${LENA}`);
        },
      },
      // Owners that aren't.
      { owners: async () => ({}) as TokenOwners },
      // Lists that aren't.
      { connectionNumbers: async () => ({ total: 3 }) as never },
      read({ numbers: undefined }),
      read({ numbers: "3,9,41" }),
      read({ numbers: { 0: 3 } }),
      read({ numbers: [3, "9", 41] }),
      read({ numbers: [3, -9, 41] }),
      read({ numbers: [3, 9.5, 41] }),
      read({ numbers: [3, NaN, 41] }),
      read({ numbers: [3, 2 ** 53, 41] }),
      read({ numbers: [3, null, 41] }),
      read({ numbers: [3, { tt: 9, name: "Lena Example" }, 41] }),
      read({ total: -1 }),
      read({ total: 3.5 }),
      read({ total: "3" }),
      read({ total: NaN }),
      read({ total: undefined }),
      read({ readAt: "1762810830" }),
      read({ readAt: NaN }),
      read({ readAt: Infinity }),
      read({ readAt: undefined }),
      // More numbers than connections.
      read({ total: 2 }),
    ];
    for (const overrides of failing) {
      errors.length = 0;
      const response = await handleMarketConnections("12", deps(overrides));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        "unavailable"
      );
      for (const secret of [LENA, LENA_WALLET, "secret-test-key", "Lena"])
        expect(text).not.toContain(secret);
      expect(errors).toEqual(["[market] connections failed"]);
    }
  });
});

// ---------------------------------------------------------------- the lists the server keeps

describe("an owner's list as the server keeps it", () => {
  /** A database of lists a test changes as it goes, and a clock that only moves when a test moves it. */
  function server(readTimeoutMs?: number) {
    const state = {
      time: START,
      /** Each read, by the member it was for. */
      reads: [] as string[],
      fails: false,
      hangs: false,
      /** By member: their numbers. */
      numbers: new Map<string, number[]>([
        [LENA, [3, 9, 41]],
        [MIRA, []],
      ]),
    };
    const list = createConnectionLists({
      read: async (memberId) => {
        state.reads.push(memberId);
        if (state.hangs) return new Promise(() => {});
        if (state.fails) throw new Error(`Failed query\nparams: ${memberId}`);
        const numbers = state.numbers.get(memberId) ?? [];
        return { total: numbers.length, numbers: [...numbers] };
      },
      now: () => state.time,
      readTimeoutMs,
    });
    return { state, list };
  }

  test("the times: read again at most every minute, as the counts are; 15 seconds after a failure that left nothing; a list served for 10 minutes while reads fail; 3 seconds for the database; 1,000 lists kept", () => {
    expect(CONNECTION_LIST_REFRESH_MS).toBe(60_000);
    expect(CONNECTION_LIST_REFRESH_MS).toBe(CONNECTION_COUNTS_REFRESH_MS);
    expect(CONNECTION_LIST_RETRY_MS).toBe(15_000);
    expect(CONNECTION_LIST_RETRY_MS).toBe(CONNECTION_COUNTS_RETRY_MS);
    expect(CONNECTION_LIST_STALE_MS).toBe(10 * 60_000);
    expect(CONNECTION_LIST_TIMEOUT_MS).toBe(3_000);
    expect(CONNECTION_LIST_TIMEOUT_MS).toBe(DIRECTORY_READ_TIMEOUT_MS);
    expect(CONNECTION_LISTS_KEPT).toBe(1_000);
  });

  test("the list, when its read began in unix seconds, and nothing else of what the read gave", async () => {
    const state = { time: START + 999 };
    const list = createConnectionLists({
      read: async (memberId) => {
        // The read takes two seconds.
        state.time += 2_000;
        return {
          total: 3,
          numbers: [3, 9, 41],
          memberId,
          name: "Lena Example",
        } as never;
      },
      now: () => state.time,
    });
    expect(await list(LENA)).toEqual({
      readAt: READ_AT,
      total: 3,
      numbers: [3, 9, 41],
    });
  });

  test("an owner's list is read when it is first asked for, and again at most every minute, however many ask; each owner for itself", async () => {
    const { state, list } = server();
    for (let i = 0; i < 100; i++)
      expect(await list(LENA)).toEqual({
        readAt: READ_AT,
        total: 3,
        numbers: [3, 9, 41],
      });
    expect(state.reads).toEqual([LENA]);
    expect(await list(MIRA)).toEqual({
      readAt: READ_AT,
      total: 0,
      numbers: [],
    });
    expect(state.reads).toEqual([LENA, MIRA]);
    // A connection is made: nobody sees it before the minute is over.
    state.numbers.set(LENA, [3, 9, 41, 50]);
    state.time += CONNECTION_LIST_REFRESH_MS - 1;
    expect((await list(LENA))?.total).toBe(3);
    expect(state.reads).toHaveLength(2);
    state.time += 1;
    expect(await list(LENA)).toEqual({
      readAt: (START + CONNECTION_LIST_REFRESH_MS) / 1000,
      total: 4,
      numbers: [3, 9, 41, 50],
    });
    expect(state.reads).toEqual([LENA, MIRA, LENA]);
    expect(errors).toEqual([]);
  });

  test("those who ask at the same time share one read", async () => {
    const { state, list } = server();
    const answers = await Promise.all(
      Array.from({ length: 20 }, () => list(LENA))
    );
    expect(state.reads).toEqual([LENA]);
    for (const answer of answers) expect(answer?.numbers).toEqual([3, 9, 41]);
  });

  test("a read that fails: the list from before, for up to 10 minutes from its read, one line per failed read; then none, and 15 seconds on a read again", async () => {
    const { state, list } = server();
    const before = await list(LENA);
    state.fails = true;
    state.time += CONNECTION_LIST_REFRESH_MS;
    expect(await list(LENA)).toEqual(before);
    expect(errors).toEqual(["[market] connection-lists: unreadable"]);
    // Not read again before the minute is over.
    state.time += CONNECTION_LIST_REFRESH_MS - 1;
    expect(await list(LENA)).toEqual(before);
    expect(state.reads).toHaveLength(2);
    state.time += 1;
    expect(await list(LENA)).toEqual(before);
    expect(state.reads).toHaveLength(3);
    expect(errors).toHaveLength(2);
    // Ten minutes after the list was read: none to serve.
    state.time = START + CONNECTION_LIST_STALE_MS;
    expect(await list(LENA)).toBeNull();
    expect(state.reads).toHaveLength(4);
    // With nothing to serve, the next read 15 seconds later.
    state.fails = false;
    state.time += CONNECTION_LIST_RETRY_MS - 1;
    expect(await list(LENA)).toBeNull();
    expect(state.reads).toHaveLength(4);
    state.time += 1;
    expect(await list(LENA)).toEqual({
      readAt:
        (START + CONNECTION_LIST_STALE_MS + CONNECTION_LIST_RETRY_MS) / 1000,
      total: 3,
      numbers: [3, 9, 41],
    });
    // Every line was the code alone.
    expect(errors).toEqual([
      "[market] connection-lists: unreadable",
      "[market] connection-lists: unreadable",
      "[market] connection-lists: unreadable",
    ]);
  });

  test("a first read that fails: none, and the next is tried 15 seconds later; one that throws before it begins is a failed read too", async () => {
    const { state, list } = server();
    state.fails = true;
    expect(await list(LENA)).toBeNull();
    state.time += CONNECTION_LIST_RETRY_MS - 1;
    expect(await list(LENA)).toBeNull();
    expect(state.reads).toEqual([LENA]);
    state.time += 1;
    state.fails = false;
    expect((await list(LENA))?.numbers).toEqual([3, 9, 41]);
    expect(state.reads).toEqual([LENA, LENA]);
    const throwing = createConnectionLists({
      read: () => {
        throw new Error(`Failed query\nparams: ${LENA}`);
      },
    });
    expect(await throwing(LENA)).toBeNull();
    expect(errors).toEqual([
      "[market] connection-lists: unreadable",
      "[market] connection-lists: unreadable",
    ]);
  });

  test("a database that doesn't answer in time: the read counts as failed, and nobody waits past it", async () => {
    const { state, list } = server(20);
    const before = await list(LENA);
    state.hangs = true;
    state.time += CONNECTION_LIST_REFRESH_MS;
    expect(await list(LENA)).toEqual(before);
    // An owner without a list from before: none.
    expect(await list(MIRA)).toBeNull();
    expect(errors).toEqual([
      "[market] connection-lists: unreadable",
      "[market] connection-lists: unreadable",
    ]);
  });

  test("1,000 owners' lists at the most: the one asked for longest ago goes first, and is read anew when it is asked for again", async () => {
    const { state, list } = server();
    const member = (n: number) =>
      `${n.toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`;
    for (let n = 0; n <= CONNECTION_LISTS_KEPT; n++) await list(member(n));
    expect(state.reads).toHaveLength(CONNECTION_LISTS_KEPT + 1);
    // member(0) went when member(1000) came; member(1) is the oldest now,
    // and asking for it puts it at the back.
    state.reads.length = 0;
    await list(member(1));
    await list(member(CONNECTION_LISTS_KEPT));
    expect(state.reads).toEqual([]);
    await list(member(0));
    expect(state.reads).toEqual([member(0)]);
    // member(0) took member(2)'s place, not member(1)'s.
    await list(member(1));
    expect(state.reads).toEqual([member(0)]);
    await list(member(2));
    expect(state.reads).toEqual([member(0), member(2)]);
  });
});

// ---------------------------------------------------------------- beside the market's own route

describe("the route over the server's token directory, beside the market's own route", () => {
  /** A live token's numbers as the market's snapshot has them. */
  const tokenMarket = (number: number): TokenMarket => ({
    number,
    mint: addressOf(1, number),
    pool: addressOf(2, number),
    // A pool's price after a buy of 100 SOL, as the record kept it.
    sqrtPrice: BigInt(RECORDED_PULLS[6].before.sqrtPrice),
    feesTaken: 0n,
    marketCapLamports: 60n * SOL,
    trustedWithLamports: 10n * SOL,
    launchedAt: 1_762_810_000,
    presaleTokens: 40_000_000_000n,
    unpaidTickets: 0,
    pulls: 0,
    lastPullAt: null,
    restartPending: false,
    atMinimum: false,
  });

  /** A 10-minute mark of the database's clock: the last one at `ms`. */
  const markAt = (ms: number) => Math.floor(ms / 600_000) * 600_000;

  /**
   * One server over one database: members with a token number each, live
   * tokens with the wallet the chain names as their owner, connections
   * with the time they were made, and a clock that only moves when a test
   * moves it. The token directory is the real one, as the runtime makes it
   * (market-runtime.ts: serverMarket); the counts and the lists are counted
   * from the same connections up to the database's last 10-minute mark, as
   * connections.ts counts them.
   */
  function world() {
    const state = {
      // Two minutes after a mark.
      time: markAt(START) + 2 * 60_000,
      /** By wallet: the member, with the token number in their row. */
      members: new Map<string, { id: string; tokenNumber: number }>(),
      /** The live tokens: number, and the wallet the chain names as owner. */
      live: [] as { number: number; owner: string }[],
      /** Every connection, with when it was made. */
      pairs: [] as { a: string; b: string; at: number }[],
    };
    const memberIdOf = (name: string) =>
      `${Buffer.from(name).toString("hex").padEnd(8, "0").slice(0, 8)}-0000-4000-8000-000000000000`;
    const numberOf = new Map<string, number>();
    function member(name: string, tokenNumber: number) {
      const id = memberIdOf(name);
      state.members.set(`wallet-of-${name}`, { id, tokenNumber });
      numberOf.set(id, tokenNumber);
      return id;
    }
    function connect(a: string, b: string, at = state.time) {
      state.pairs.push({ a: memberIdOf(a), b: memberIdOf(b), at });
    }
    /** Whom `id` is connected with up to the database's last mark. */
    const upToMark = (id: string) =>
      state.pairs
        .filter(
          (pair) =>
            (pair.a === id || pair.b === id) && pair.at <= markAt(state.time)
        )
        .map((pair) => (pair.a === id ? pair.b : pair.a));

    const directory = createTokenDirectory({
      snapshot: async () => ({
        tokens: state.live.map(({ number }) => ({
          number,
          mint: addressOf(1, number),
          pulls: 0,
        })),
      }),
      liveTokens: async () =>
        state.live.map(({ number, owner }) => ({
          number,
          mint: addressOf(1, number),
          owner,
        })),
      membersForWallets: async (wallets) =>
        new Map(
          wallets.flatMap((wallet) => {
            const found = state.members.get(wallet);
            return found ? [[wallet, found] as const] : [];
          })
        ),
      connectionCounts: async (ids) =>
        new Map(ids.map((id) => [id, upToMark(id).length])),
      now: () => state.time,
    });
    const connectionNumbers = createConnectionLists({
      read: async (id) => {
        const numbers = upToMark(id)
          .map((other) => numberOf.get(other)!)
          .sort((a, b) => a - b);
        return { total: numbers.length, numbers };
      },
      now: () => state.time,
    });
    // As the runtime wires the market's routes (market-runtime.ts:
    // marketDependencies) and this one (marketConnectionsDependencies).
    const market: MarketHandlerDependencies = {
      snapshot: async () => ({
        tokens: state.live.map(({ number }) => tokenMarket(number)),
        leftOut: 0,
        readAt: Math.floor(state.time / 1000),
      }),
      solUsd: async () => null,
      chart: () => "none",
      connections: () => directory.connections(),
      async confirmedOwners() {
        const known = await directory.owners();
        return known ? new Set(known.members.keys()) : null;
      },
      trends: async () => new Map(),
    };
    const route: MarketConnectionsDependencies = {
      owners: () => directory.owners(),
      connectionNumbers,
    };
    /** Every live token as the market's route answers it. */
    async function tokens() {
      const response = await handleMarketTokens(market);
      return ((await response.json()) as MarketTokensPayload).tokens;
    }
    /** This route's answer for a token: its status, and the list where there is one. */
    async function list(number: number) {
      const response = await handleMarketConnections(String(number), route);
      return {
        status: response.status,
        list:
          response.status === 200
            ? ((await response.json()) as MarketConnectionsPayload)
            : null,
      };
    }
    /** Each live token as the market's route answers it, and as this route does. */
    async function both() {
      return Promise.all(
        (await tokens()).map(async (token) => ({
          number: token.number,
          ownerConfirmed: token.ownerConfirmed,
          connections: token.connections,
          ...(await list(token.number)),
        }))
      );
    }
    return { state, member, connect, tokens, list, both };
  }

  test("the same confirmation as `ownerConfirmed`: a list where the market's route confirms the owner, and none anywhere else", async () => {
    const { state, member, connect, both } = world();
    member("lena", 12);
    member("mira", 6);
    // A member whose row says another number than the chain's token.
    member("odd", 99);
    member("anna", 3);
    member("bob", 9);
    state.live.push(
      { number: 12, owner: "wallet-of-lena" },
      { number: 6, owner: "wallet-of-mira" },
      { number: 13, owner: "wallet-of-odd" },
      // A wallet that is no member's.
      { number: 14, owner: "wallet-of-nobody" }
    );
    connect("lena", "anna", START - 60 * 60_000);
    connect("bob", "lena", START - 30 * 60_000);
    connect("odd", "anna", START - 30 * 60_000);
    const rows = await both();
    expect(
      rows.map(({ number, ownerConfirmed, status }) => ({
        number,
        ownerConfirmed,
        status,
      }))
    ).toEqual([
      { number: 12, ownerConfirmed: true, status: 200 },
      { number: 6, ownerConfirmed: true, status: 200 },
      { number: 13, ownerConfirmed: false, status: 404 },
      { number: 14, ownerConfirmed: false, status: 404 },
    ]);
    expect(rows[0].list?.numbers).toEqual([3, 9]);
    expect(rows[1].list).toMatchObject({ total: 0, numbers: [] });
  });

  test("the list's total is the token's count: both counted up to the database's last 10-minute mark, both read again every minute", async () => {
    const { state, member, connect, both } = world();
    member("lena", 12);
    member("anna", 3);
    member("bob", 9);
    member("carl", 41);
    state.live.push({ number: 12, owner: "wallet-of-lena" });
    connect("lena", "anna", START - 60 * 60_000);
    connect("bob", "lena", START - 30 * 60_000);
    const agree = async (numbers: number[]) => {
      const [row] = await both();
      expect(row.connections).toBe(numbers.length);
      expect(row.list).toMatchObject({ total: numbers.length, numbers });
    };
    await agree([3, 9]);

    // carl connects: not before the next mark, on either.
    const mark = markAt(state.time) + 10 * 60_000;
    connect("carl", "lena");
    state.time += 3 * 60_000;
    await agree([3, 9]);
    state.time = mark - 10_000;
    await agree([3, 9]);

    // Past the mark, each moves when it is read again: within the minute.
    // Read 10 seconds before the mark, neither is read again 50 seconds
    // after it, and both are 51 seconds after it.
    state.time = mark + 50_000 - 1;
    await agree([3, 9]);
    state.time = mark + 50_000;
    await agree([3, 9, 41]);
  });

  test("within the minute after a mark, a list and a count read on either side of it can differ; once both are read after it they agree", async () => {
    const { state, member, connect, tokens, list } = world();
    member("lena", 12);
    member("anna", 3);
    member("carl", 41);
    state.live.push({ number: 12, owner: "wallet-of-lena" });
    connect("lena", "anna", START - 60 * 60_000);
    const mark = markAt(state.time) + 10 * 60_000;
    connect("carl", "lena");
    const count = async () => (await tokens())[0].connections;
    const total = async () => (await list(12)).list?.total;
    // Both read 70 seconds before the mark.
    state.time = mark - 70_000;
    expect([await count(), await total()]).toEqual([1, 1]);
    // The market's route alone is asked 5 seconds before the mark: its count
    // is a minute old, and is read again, before the mark.
    state.time = mark - 5_000;
    expect(await count()).toBe(1);
    // 10 seconds after the mark the list is 80 seconds old and is read
    // again, with carl; the count is 15 seconds old and isn't.
    state.time = mark + 10_000;
    expect([await count(), await total()]).toEqual([1, 2]);
    // 55 seconds after the mark the count is a minute old: read again too.
    state.time = mark + 55_000;
    expect([await count(), await total()]).toEqual([2, 2]);
    expect((await list(12)).list?.numbers).toEqual([3, 41]);
  });
});

// ---------------------------------------------------------------- how the server wires it

const ROOT = path.resolve(import.meta.dir, "../../..");

/** A source without its comments: what it does, not what it says about itself. */
const codeOf = (file: string) =>
  readFileSync(path.join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

describe("the route on this server", () => {
  test("the route returns what the handler returns, with this server's dependencies, and nothing of its own", () => {
    const source = codeOf(
      "app/api/market/tokens/[number]/connections/route.ts"
    );
    expect(
      [...source.matchAll(/\breturn\b[^;]*;/g)].map(([statement]) =>
        statement.replace(/\s+/g, " ")
      )
    ).toEqual([
      "return handleMarketConnections(number, marketConnectionsDependencies());",
    ]);
    expect(
      [...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g)].map(
        ([, name]) => name
      )
    ).toEqual(["GET"]);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
  });

  test("its owners are the token directory's, the one that says `ownerConfirmed` and counts the connections; its lists are read by connectionNumbers", () => {
    // Made on first use in market-runtime.ts, which no unit test runs with
    // a real database: what is held here is that the route is given the
    // owners of the same directory the market's routes confirm owners and
    // count connections with, and lists read by the statement that counts
    // up to the same mark (connections.test.ts).
    const source = codeOf("app/lib/server/market-runtime.ts").replace(
      /\s+/g,
      " "
    );
    expect(source.match(/\bcreateTokenDirectory\(/g)).toHaveLength(1);
    expect(source).toContain(
      "connections: () => serverMarket().directory.connections(),"
    );
    expect(source).toContain(
      "async confirmedOwners() { const owners = await serverMarket().directory.owners();"
    );
    expect(source).toContain(
      "export function tokenOwners(): Promise<TokenOwners | null> { return serverMarket().directory.owners(); }"
    );
    expect(source).toContain(
      "export function marketConnectionsDependencies(): MarketConnectionsDependencies { connectionLists ??= createConnectionLists({ read: (memberId) => connectionNumbers(memberId), }); return { owners: tokenOwners, connectionNumbers: connectionLists }; }"
    );
  });
});

// ---------------------------------------------------------------- the browser's helper

describe("the browser's helper against this handler", () => {
  const through =
    (dependencies: MarketConnectionsDependencies): FetchLike =>
    async (input, init) => {
      // A plain GET: nothing but the path goes to the server.
      expect(init).toEqual({ method: "GET" });
      const [, number] = /^\/api\/market\/tokens\/([^/]+)\/connections$/.exec(
        String(input)
      )!;
      return handleMarketConnections(number, dependencies);
    };

  test("an owner's connections, as the page's types say", async () => {
    lists.set(LENA, { readAt: READ_AT, total: 4, numbers: [41, 9, 3, 100] });
    expect(await fetchTokenConnections(12, { fetch: through(deps()) })).toEqual(
      { readAt: READ_AT, total: 4, numbers: [3, 9, 41, 100] }
    );
    expect(await fetchTokenConnections(6, { fetch: through(deps()) })).toEqual({
      readAt: READ_AT,
      total: 0,
      numbers: [],
    });
  });

  test("2,000 numbers of 2,600 are an answer the helper reads", async () => {
    lists.set(LENA, {
      readAt: READ_AT,
      total: 2_600,
      numbers: Array.from({ length: 2_600 }, (_, n) => 2_600 - n),
    });
    const answer = await fetchTokenConnections(12, {
      fetch: through(deps()),
    });
    expect(answer.total).toBe(2_600);
    expect(answer.numbers).toHaveLength(2_000);
    expect(answer.numbers[0]).toBe(1);
    expect(answer.numbers[1_999]).toBe(2_000);
  });

  test("a refusal reaches the page as the helper's error, with the server's code and status", async () => {
    const fetch = through(deps());
    for (const [number, code, status] of [
      [13, "not_found", 404],
      [31, "not_found", 404],
    ] as const) {
      const error = await fetchTokenConnections(number, { fetch }).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code, status });
    }
    lists.set(LENA, null);
    const unavailable = await fetchTokenConnections(12, { fetch }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(unavailable).toMatchObject({ code: "unavailable", status: 503 });
    expect(errors).toEqual([]);
  });
});
