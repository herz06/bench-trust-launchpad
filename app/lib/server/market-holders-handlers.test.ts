import { SECRET_RPC_URL } from "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  fetchTokenHolders,
  MarketRequestError,
  type FetchLike,
} from "../market/client";
import type { MarketHoldersPayload } from "../market/types";
import {
  createHoldersBook,
  findOwnTokenAccounts,
  type HoldersBook,
  type HoldersRead,
  type TokenAccountOfMint,
} from "./holders-book";
import type { TokenMarket } from "./market-chain";
import { MARKET_MAX_AGE_SECONDS, type ReadSnapshot } from "./market-handlers";
import {
  handleMarketHolders,
  MARKET_HOLDERS_LISTED,
  type MarketHoldersDependencies,
} from "./market-holders-handlers";
import {
  createHoldersCount,
  createTokenHolders,
  holdersMark,
} from "./market-runtime";
import { RECORDED_PULLS } from "./test-dlmm-market";
import { addressOf, SOL } from "./test-market";

/**
 * GET /api/market/tokens/<number>/holders with its dependencies injected:
 * the rows, their parties and amounts, the cut at 20 and the total; every
 * refusal, with nothing asked beyond it; what a failure answers and logs.
 * Then the holders through the server's real holders book, as the runtime
 * wires it (market-runtime.ts: createTokenHolders), and the browser's
 * helper against the handler.
 */

/** Where the tests' clock stands: a whole second, in milliseconds. */
const START = 1_762_810_830_000;
/** When the server read the holders from the chain. */
const READ_AT = START / 1000;

/** TT 12 is live; TT 6 is live too; TT 31's trusted sale runs. */
const MINT = addressOf(1, 12);
const POOL = addressOf(2, 12);
const TOKEN: TokenMarket = {
  number: 12,
  mint: MINT,
  pool: POOL,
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
};
const OTHER: TokenMarket = {
  ...TOKEN,
  number: 6,
  mint: addressOf(1, 6),
  pool: addressOf(2, 6),
};

/** The nth holder's wallet. */
const wallet = (n: number) => addressOf(6, n);

/** Holders as the book gives them: the largest first. */
const held = (
  holders: Array<[Address, bigint]>,
  more: Partial<HoldersRead> = {}
): HoldersRead => ({
  holders: holders.map(([holder, amount]) => ({ wallet: holder, amount })),
  count: holders.length,
  cut: false,
  readAt: READ_AT,
  stale: false,
  ...more,
});

let snapshot: ReadSnapshot | null;
let read: HoldersRead | null;
/** By wallet: the number of the token it is confirmed to own. */
let numbers: Map<string, number>;
/** What the handler asked, in order. */
let asked: string[];
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  snapshot = { tokens: [OTHER, TOKEN], leftOut: 0, readAt: READ_AT };
  read = held([
    [wallet(1), 9_000_000_000n],
    [wallet(2), 5_000_000_000n],
    [wallet(3), 1n],
  ]);
  // The first holder owns TT 9; the other two own no Bench token.
  numbers = new Map([[wallet(1), 9]]);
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
  // Whatever a test did: a fixed line, which names no token, wallet or URL.
  for (const line of errors)
    expect(["[market] holders failed", "[holders] unreadable"]).toContain(line);
});

function deps(
  overrides: Partial<MarketHoldersDependencies> = {}
): MarketHoldersDependencies {
  return {
    snapshot: async () => {
      asked.push("snapshot");
      return snapshot;
    },
    holders: async (token) => {
      asked.push(`holders ${token.number} ${token.mint}`);
      return read;
    },
    partyNumbers: async (wallets) => {
      asked.push(`numbers ${wallets.length}`);
      return numbers;
    },
    ...overrides,
  };
}

const body = async (response: Response) =>
  (await response.json()) as MarketHoldersPayload & {
    error?: { code: string; message: string };
  };

const CACHED = `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`;

describe("GET /api/market/tokens/<number>/holders", () => {
  test("the token's largest holders, the largest first: each a token number or a wallet, its tokens in base units, and how many hold it in all", async () => {
    const response = await handleMarketHolders("12", deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe(CACHED);
    expect(MARKET_MAX_AGE_SECONDS).toBe(5);
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      stale: false,
      total: 3,
      holders: [
        // A wallet that owns a confirmed Bench token: its number, without the wallet.
        { party: { tt: 9 }, amount: "9000000000" },
        { party: { wallet: wallet(2) }, amount: "5000000000" },
        { party: { wallet: wallet(3) }, amount: "1" },
      ],
    });
    // The snapshot, the holders of the token with that number (the whole
    // token, which its mark is made of), and whose wallets they are: each
    // once, in that order.
    expect(asked).toEqual(["snapshot", `holders 12 ${MINT}`, "numbers 3"]);
    expect(errors).toEqual([]);
  });

  test("a holder is a token number or a wallet: a number never comes with its wallet, and nothing of anyone's name is answered", async () => {
    const response = await handleMarketHolders(
      "12",
      deps({
        // Whatever the dependencies know besides: none of it follows.
        snapshot: async () =>
          ({
            tokens: [{ ...TOKEN, owner: addressOf(5, 12) }],
            leftOut: 0,
            readAt: READ_AT,
          }) as never,
        holders: async () =>
          ({
            ...read!,
            holders: read!.holders.map((one) => ({
              ...one,
              account: addressOf(7, 1),
              memberId: "member-secret",
              name: "Lena Example",
              handle: "lena",
            })),
          }) as HoldersRead,
      })
    );
    const text = await response.clone().text();
    // TT 9's wallet is nowhere in the answer; the bare wallets are.
    expect(text).not.toContain(wallet(1));
    expect(text).toContain(wallet(2));
    // Nor is the token's owner, an account's address or anything of a member.
    expect(text).not.toContain(addressOf(5, 12));
    expect(text).not.toContain(addressOf(7, 1));
    expect(text).not.toContain("member-secret");
    expect(text).not.toContain("Lena");
    expect(text).not.toMatch(/handle|name|owner|member/i);
    const answer = await body(response);
    expect(Object.keys(answer).sort()).toEqual([
      "holders",
      "readAt",
      "stale",
      "total",
    ]);
    for (const one of answer.holders) {
      expect(Object.keys(one).sort()).toEqual(["amount", "party"]);
      expect(Object.keys(one.party)).toHaveLength(1);
    }
  });

  test("numbers that can't be had, or aren't numbers, leave every holder a wallet; 0 is a number like any other", async () => {
    const cases: MarketHoldersDependencies["partyNumbers"][] = [
      async () => {
        throw new Error(`the database is down: ${SECRET_RPC_URL}`);
      },
      () => {
        throw new Error("DATABASE_URL");
      },
      async () => new Map(),
      async () => new Map([[wallet(1) as string, -1]]),
      async () => new Map([[wallet(1) as string, 1.5]]),
      async () => new Map([[wallet(1) as string, NaN]]),
      async () => new Map([[wallet(1) as string, "9" as unknown as number]]),
      (async () => ({ [wallet(1)]: 9 })) as never,
      (async () => null) as never,
    ];
    for (const partyNumbers of cases) {
      const response = await handleMarketHolders("12", deps({ partyNumbers }));
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("secret-test-key");
      expect(
        (JSON.parse(text) as MarketHoldersPayload).holders.map(
          (one) => one.party
        )
      ).toEqual([
        { wallet: wallet(1) },
        { wallet: wallet(2) },
        { wallet: wallet(3) },
      ]);
    }
    numbers = new Map([[wallet(3), 0]]);
    expect(
      (await body(await handleMarketHolders("12", deps()))).holders.map(
        (one) => one.party
      )
    ).toEqual([{ wallet: wallet(1) }, { wallet: wallet(2) }, { tt: 0 }]);
    expect(errors).toEqual([]);
  });

  test("20 at the most, the largest; `total` counts them all; the numbers are asked for the 20 alone", async () => {
    // The book keeps 10,000 at the most, and says how many there are.
    read = held(
      Array.from(
        { length: 150 },
        (_, n) => [wallet(n), BigInt(1_000 - n)] as [Address, bigint]
      ),
      { count: 12_345, cut: true }
    );
    const seen: (readonly Address[])[] = [];
    const answer = await body(
      await handleMarketHolders(
        "12",
        deps({
          partyNumbers: async (wallets) => {
            seen.push(wallets);
            return new Map([[wallet(19), 4]]);
          },
        })
      )
    );
    expect(MARKET_HOLDERS_LISTED).toBe(20);
    expect(answer.total).toBe(12_345);
    expect(answer.holders).toHaveLength(20);
    expect(answer.holders.map((one) => one.amount)).toEqual(
      Array.from({ length: 20 }, (_, n) => String(1_000 - n))
    );
    expect(answer.holders[19].party).toEqual({ tt: 4 });
    expect(seen).toEqual([read.holders.slice(0, 20).map((one) => one.wallet)]);
    // Fewer than 20: all of them, and the count says so.
    read = held([[wallet(1), 7n]]);
    const one = await body(await handleMarketHolders("12", deps()));
    expect(one.total).toBe(1);
    expect(one.holders).toHaveLength(1);
  });

  test("a token nobody holds: an empty list and a total of 0, not an error", async () => {
    read = held([]);
    const response = await handleMarketHolders("12", deps());
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      stale: false,
      total: 0,
      holders: [],
    });
  });

  test("holders the book could only serve from before a failed read: answered with the time they were read, and said to be stale; only a yes is a yes", async () => {
    read = { ...read!, readAt: READ_AT - 400, stale: true };
    const answer = await body(await handleMarketHolders("12", deps()));
    expect(answer.readAt).toBe(READ_AT - 400);
    expect(answer.stale).toBe(true);
    expect(answer.holders).toHaveLength(3);
    for (const not of [undefined, "true", 1, null]) {
      read = { ...read!, stale: not as unknown as boolean };
      expect((await body(await handleMarketHolders("12", deps()))).stale).toBe(
        false
      );
    }
  });

  test("every amount travels as a decimal string, written out in full", async () => {
    read = held([[wallet(1), (1n << 64n) - 1n]]);
    const response = await handleMarketHolders("12", deps());
    const text = await response.text();
    expect((JSON.parse(text) as MarketHoldersPayload).holders[0].amount).toBe(
      "18446744073709551615"
    );
    expect(text).not.toMatch(/[0-9]e[+-]?[0-9]/i);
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
      "12/holders",
      "12?x=1",
      "１２",
      "../12",
      "%31%32",
    ]) {
      const response = await handleMarketHolders(bad, deps());
      expect([bad, response.status]).toEqual([bad, 400]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "bad_request", message: "Name the token by its number" },
      });
    }
    for (const bad of [undefined, null, 12, ["12"], {}])
      expect(
        (await handleMarketHolders(bad as unknown as string, deps())).status
      ).toBe(400);
    expect(asked).toEqual([]);
  });

  test("a number no live token has, a token whose trusted sale runs among them: 404 from the snapshot alone, and nothing is read for it", async () => {
    for (const number of [
      // TT 31's trusted sale runs: it has no holders yet, and isn't live.
      "31",
      "0",
      "13",
      // Only a number's own spelling names its token.
      "012",
      "0012",
      "120",
      "06",
      // Past any token number there can be.
      "4294967296",
      "9007199254740993",
      "12".repeat(200),
    ]) {
      asked.length = 0;
      const response = await handleMarketHolders(number, deps());
      expect([number, response.status]).toEqual([number, 404]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "not_found", message: "No live token has this number" },
      });
      // Neither the holders nor whose wallets they are.
      expect(asked).toEqual(["snapshot"]);
    }
    // The other live token is answered for itself.
    asked.length = 0;
    expect((await handleMarketHolders("6", deps())).status).toBe(200);
    expect(asked).toContain(`holders 6 ${addressOf(1, 6)}`);
    expect(errors).toEqual([]);
  });

  test("without a snapshot, or without holders to serve: 503 unavailable, kept by nobody", async () => {
    const cases: Array<[() => void, string, string[]]> = [
      [
        () => {
          snapshot = null;
        },
        "Market data isn't available right now",
        ["snapshot"],
      ],
      [
        () => {
          read = null;
        },
        "The holders can't be read right now",
        ["snapshot", `holders 12 ${MINT}`],
      ],
    ];
    for (const [breakIt, message, askedFor] of cases) {
      const before = { snapshot, read };
      breakIt();
      asked.length = 0;
      const response = await handleMarketHolders("12", deps());
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "unavailable", message },
      });
      expect(asked).toEqual(askedFor);
      ({ snapshot, read } = before);
    }
    // A book that has nothing to serve logs where it reads, not per visitor.
    expect(errors).toEqual([]);
  });

  test("anything unexpected answers 503 without its message, as one fixed line", async () => {
    const failing: Partial<MarketHoldersDependencies>[] = [
      {
        snapshot: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      {
        holders: () => {
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        },
      },
      {
        holders: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      // A read that isn't one.
      { holders: async () => ({ count: 3 }) as never },
      {
        holders: async () =>
          ({ ...read!, holders: [{ wallet: wallet(1) }] }) as never,
      },
    ];
    for (const overrides of failing) {
      errors.length = 0;
      const response = await handleMarketHolders("12", deps(overrides));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        "unavailable"
      );
      expect(text).not.toContain("secret-test-key");
      expect(text).not.toContain("rpc.example.com");
      expect(errors).toEqual(["[market] holders failed"]);
    }
  });
});

// ---------------------------------------------------------------- through the server's holders book

describe("a token's holders from the server's holders book", () => {
  /** Two wallets that hold the same: the one whose address comes first as text is listed first. */
  const [EVEN_A, EVEN_B] = [wallet(40), wallet(41)].sort();

  /** The mint's token accounts on the chain, the token's own among them. */
  async function accountsOnChain(): Promise<TokenAccountOfMint[]> {
    const own = await findOwnTokenAccounts({ mint: MINT, pool: POOL });
    return [
      // The pool's token vault, Bench's token vault and payout vault, and
      // the pool's two reward vaults: whoever their owner is, no holders.
      ...own.map((address, n) => ({
        address,
        owner: addressOf(9, n),
        amount: 20_000_000_000_000n - BigInt(n),
      })),
      { address: addressOf(7, 1), owner: wallet(1), amount: 300n },
      { address: addressOf(7, 2), owner: wallet(2), amount: 700n },
      // A wallet's second account of the mint adds to its first.
      { address: addressOf(7, 3), owner: wallet(1), amount: 600n },
      // An emptied account stays on the chain until it is closed: no holder.
      { address: addressOf(7, 4), owner: wallet(3), amount: 0n },
      { address: addressOf(7, 5), owner: EVEN_B, amount: 50n },
      { address: addressOf(7, 6), owner: EVEN_A, amount: 50n },
    ];
  }

  test("the pool's and Bench's own accounts are no holders; a wallet's accounts add up; equal amounts in the order of the wallets' addresses", async () => {
    const own = await findOwnTokenAccounts({ mint: MINT, pool: POOL });
    expect(own).toHaveLength(6);
    const book = createHoldersBook({
      rpc: { tokenAccountsOfMint: () => accountsOnChain() },
      now: () => START,
    });
    const response = await handleMarketHolders(
      "12",
      deps({
        holders: createTokenHolders({ book, now: () => START }),
        partyNumbers: async () => new Map([[wallet(2), 9]]),
      })
    );
    const text = await response.clone().text();
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      stale: false,
      total: 4,
      holders: [
        { party: { wallet: wallet(1) }, amount: "900" },
        { party: { tt: 9 }, amount: "700" },
        { party: { wallet: EVEN_A }, amount: "50" },
        { party: { wallet: EVEN_B }, amount: "50" },
      ],
    });
    // Neither the token's own accounts nor whoever owns them.
    for (const [n, address] of own.entries()) {
      expect(text).not.toContain(address);
      expect(text).not.toContain(addressOf(9, n));
    }
    expect(text).not.toContain(wallet(3));
  });

  test("from more than 20 wallets, the 20 largest, with the count of all", async () => {
    const book = createHoldersBook({
      rpc: {
        tokenAccountsOfMint: async () =>
          Array.from({ length: 45 }, (_, n) => ({
            address: addressOf(8, n),
            owner: wallet(n),
            // In no order: the book puts the largest first.
            amount: BigInt(((n * 17) % 45) + 1),
          })),
      },
      now: () => START,
    });
    const answer = await body(
      await handleMarketHolders(
        "12",
        deps({
          holders: createTokenHolders({ book, now: () => START }),
          partyNumbers: async () => new Map(),
        })
      )
    );
    expect(answer.total).toBe(45);
    expect(answer.holders.map((one) => one.amount)).toEqual(
      Array.from({ length: 20 }, (_, n) => String(45 - n))
    );
  });

  test("asked with the mark a token's route counts with: the token's page and its list of holders set off one read between them", async () => {
    let reads = 0;
    const marks: bigint[] = [];
    const book = createHoldersBook({
      rpc: {
        tokenAccountsOfMint: async () => {
          reads += 1;
          return accountsOnChain();
        },
      },
      now: () => START,
    });
    const watched: HoldersBook = {
      holders: (token) => {
        marks.push(token.moved);
        return book.holders(token);
      },
    };
    const list = createTokenHolders({ book: watched, now: () => START });
    const count = createHoldersCount({ book: watched, now: () => START });
    expect(await count(TOKEN)).toBe(4);
    expect((await list(TOKEN))?.count).toBe(4);
    expect(reads).toBe(1);
    expect(marks).toEqual([
      holdersMark(TOKEN, START),
      holdersMark(TOKEN, START),
    ]);
  });

  test("the book is asked with the token's mint, pool and mark; where it has nothing, fails or throws there are no holders, never an error", async () => {
    const asks: unknown[] = [];
    const answering = (answer: () => Promise<HoldersRead | null>) =>
      createTokenHolders({
        book: {
          holders: (token) => {
            asks.push(token);
            return answer();
          },
        },
        now: () => START,
      });
    expect(await answering(async () => read)(TOKEN)).toBe(read);
    expect(asks).toEqual([
      { mint: MINT, pool: POOL, moved: holdersMark(TOKEN, START) },
    ]);
    expect(await answering(async () => null)(TOKEN)).toBeNull();
    expect(
      await answering(() =>
        Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`))
      )(TOKEN)
    ).toBeNull();
    const throwing = createTokenHolders({
      book: {
        holders: () => {
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        },
      },
    });
    expect(await throwing(TOKEN)).toBeNull();
    // And the route says it can't read them right now.
    const response = await handleMarketHolders(
      "12",
      deps({ holders: throwing })
    );
    expect(response.status).toBe(503);
    expect(errors).toEqual([]);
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
    const source = codeOf("app/api/market/tokens/[number]/holders/route.ts");
    expect(
      [...source.matchAll(/\breturn\b[^;]*;/g)].map(([statement]) =>
        statement.replace(/\s+/g, " ")
      )
    ).toEqual([
      "return handleMarketHolders(number, marketHoldersDependencies());",
    ]);
    expect(
      [...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g)].map(
        ([, name]) => name
      )
    ).toEqual(["GET"]);
    expect(/\bResponse\b/.test(source)).toBe(false);
    expect(source).toContain('export const dynamic = "force-dynamic";');
  });

  test("its holders come from the server's one holders book, and the token numbers from the sales' reading", () => {
    // Made on first use in market-runtime.ts, which no unit test runs with
    // a real node: what is held here is that the route is given the one
    // book a token's route counts from, and the reading of token numbers a
    // sale's participants and an owner's list are given.
    const source = codeOf("app/lib/server/market-runtime.ts");
    expect(source.match(/\bcreateHoldersBook\(/g)).toHaveLength(1);
    const start = source.indexOf("export function marketHoldersDependencies()");
    expect(start).toBeGreaterThanOrEqual(0);
    const wiring = source
      .slice(start, source.indexOf("\n}\n", start))
      .replace(/\s+/g, " ");
    expect(wiring).toContain(
      "tokenHolders ??= createTokenHolders({ book: serverHoldersBook() });"
    );
    expect(wiring).toContain(
      "return { snapshot: marketDependencies.snapshot, holders: tokenHolders, partyNumbers: serverSales().partyNumbers, };"
    );
  });
});

// ---------------------------------------------------------------- the browser's helper

describe("the browser's helper against this handler", () => {
  const through =
    (dependencies: MarketHoldersDependencies): FetchLike =>
    async (input, init) => {
      // A plain GET: nothing but the path goes to the server.
      expect(init).toEqual({ method: "GET" });
      const [, number] = /^\/api\/market\/tokens\/([^/]+)\/holders$/.exec(
        String(input)
      )!;
      return handleMarketHolders(number, dependencies);
    };

  test("a token's holders, as the page's types say", async () => {
    const answer = await fetchTokenHolders(12, { fetch: through(deps()) });
    expect(answer).toEqual({
      readAt: READ_AT,
      stale: false,
      total: 3,
      holders: [
        { party: { tt: 9 }, amount: "9000000000" },
        { party: { wallet: wallet(2) }, amount: "5000000000" },
        { party: { wallet: wallet(3) }, amount: "1" },
      ],
    });
  });

  test("a refusal reaches the page as the helper's error, with the server's code and status", async () => {
    const fetch = through(deps());
    for (const [number, code, status] of [
      [31, "not_found", 404],
      [13, "not_found", 404],
    ] as const) {
      const error = await fetchTokenHolders(number, { fetch }).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code, status });
    }
    read = null;
    const unavailable = await fetchTokenHolders(12, { fetch }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(unavailable).toMatchObject({ code: "unavailable", status: 503 });
    expect(errors).toEqual([]);
  });
});
