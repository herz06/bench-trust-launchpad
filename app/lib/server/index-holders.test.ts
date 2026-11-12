import { SECRET_RPC_URL } from "./test-env";
import { beforeEach, describe, expect, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  createHoldersBook,
  findOwnTokenAccounts,
  HOLDERS_KEPT,
  readHolders,
  type Holder,
  type HoldersRpc,
  type TokenAccountOfMint,
} from "./holders-book";
import {
  HOLDERS_JOB_READ_TIMEOUT_MS,
  INDEX_HOLDERS_USAGE,
  indexHolders,
  IndexHoldersUsageError,
  MAX_FAILURES_IN_A_ROW,
  parseIndexHoldersArguments,
  type HoldersFound,
  type IndexHoldersDependencies,
} from "./index-holders";
import { addressOf } from "./test-market";
import {
  createMemoryTokenHoldersStore,
  type StoredHolders,
  type TokenHoldersStore,
} from "./token-holders-store";

/** The nth live token: its mint and its pool. */
const mint = (n: number) => addressOf(1, n);
const pool = (n: number) => addressOf(2, n);
/** The nth wallet. */
const wallet = (n: number) => addressOf(6, n);
/** A wallet the tests look for in what the job prints. */
const KNOWN_WALLET = "Kn0wnWa11et" as Address;
/** An amount the tests look for in what the job prints. */
const KNOWN_AMOUNT = 987_654_321_987n;

const holder = (who: Address, amount: bigint): Holder => ({
  wallet: who,
  amount,
});
const found = (holders: Holder[], cut = false): HoldersFound => ({
  holders,
  count: holders.length,
  cut,
});

/** An error whose text holds what must never be printed. */
const leaky = () =>
  new Error(
    `fetch failed for ${SECRET_RPC_URL}: wallet ${KNOWN_WALLET} holds ${KNOWN_AMOUNT}`
  );

/** A live token on the fake chain, and what reading it does. */
type FakeToken = {
  n: number;
  /** Its launch record: the pool it names (default), none, or a read that fails or never ends. */
  record?: "missing" | "fails" | "hangs";
  /** Its holders: what a read finds (default: none), or a read that fails, never ends, or ends after `ms`. */
  holders?:
    HoldersFound | "fails" | "hangs" | { late: HoldersFound; ms: number };
};

/** Where the fake clock starts: a whole second. */
const START = Date.parse("2026-11-12T21:40:30Z");

let store: TokenHoldersStore;
let printed: string[];
beforeEach(() => {
  store = createMemoryTokenHoldersStore();
  printed = [];
});

function dependencies(tokens: FakeToken[]) {
  const calls = {
    /** Every call, in order: what was asked of which token. */
    asked: [] as string[],
    /** Reads of holders under way at once, at the most. */
    mostAtOnce: 0,
  };
  let underWay = 0;
  let clock = START;
  const byMint = new Map(tokens.map((token) => [mint(token.n), token]));
  const never = () => new Promise<never>(() => {});
  const deps: IndexHoldersDependencies = {
    async listLiveTokens() {
      calls.asked.push("list");
      return tokens.map(({ n }) => ({ mint: mint(n) }));
    },
    async poolOf(asked) {
      const token = byMint.get(asked)!;
      calls.asked.push(`pool ${token.n}`);
      if (token.record === "missing") return null;
      if (token.record === "fails") throw leaky();
      if (token.record === "hangs") return await never();
      return pool(token.n);
    },
    async readHolders(asked) {
      const token = byMint.get(asked.mint)!;
      // Said where every test looks: the job catches what is thrown here.
      calls.asked.push(
        asked.pool === pool(token.n)
          ? `holders ${token.n}`
          : `holders ${token.n} without its pool`
      );
      underWay += 1;
      calls.mostAtOnce = Math.max(calls.mostAtOnce, underWay);
      // A read takes its time: the clock moves on while it runs.
      clock += 500;
      try {
        const holders = token.holders ?? found([]);
        if (holders === "fails") throw leaky();
        if (holders === "hangs") return await never();
        if ("late" in holders) {
          await new Promise((resolve) => setTimeout(resolve, holders.ms));
          return holders.late;
        }
        return holders;
      } finally {
        underWay -= 1;
      }
    },
    store,
    now() {
      clock += 1_000;
      return new Date(clock);
    },
    print: (line) => printed.push(line),
  };
  return { deps, calls };
}

/** What a run prints when every token was read and stored. */
const RUN_OK = (tokens: number, holders: number, cut = 0) => [
  "[index-holders] run",
  `live tokens: ${tokens}, read and stored: ${tokens}`,
  `holders stored: ${holders}`,
  `tokens with more holders than are kept: ${cut} (of each, only the largest 10,000 are stored)`,
  "tokens that couldn't be read: 0",
  "tokens whose holders couldn't be stored: 0",
];

/** Nothing printed names a wallet, a token or an amount, or holds anything of an error: counts only. */
function expectCountsOnly(tokens: FakeToken[]) {
  const text = printed.join("\n");
  for (const { n, holders } of tokens) {
    expect(text).not.toContain(mint(n));
    expect(text).not.toContain(pool(n));
    const read =
      holders && typeof holders === "object"
        ? "late" in holders
          ? holders.late
          : holders
        : null;
    for (const { wallet: who, amount } of read?.holders ?? []) {
      expect(text).not.toContain(who);
      expect(text).not.toContain(String(amount));
    }
  }
  for (const secret of [
    KNOWN_WALLET,
    String(KNOWN_AMOUNT),
    "secret-test-key",
    "rpc.example.com",
    "fetch failed",
  ])
    expect(text).not.toContain(secret);
}

const TT_A = (): FakeToken => ({
  n: 1,
  holders: found([
    holder(KNOWN_WALLET, KNOWN_AMOUNT),
    holder(wallet(2), 5_000_000n),
  ]),
});
const TT_B = (): FakeToken => ({
  n: 2,
  holders: found([holder(wallet(3), 1_234_567n)]),
});
/** A token nobody holds: everything bought was sold back. */
const TT_C = (): FakeToken => ({ n: 3 });

describe("a run", () => {
  test("reads each live token's pool and holders, one token at a time, and stores each as soon as it is read", async () => {
    const tokens = [TT_A(), TT_B(), TT_C()];
    const { deps, calls } = dependencies(tokens);
    // By the time the second token is read, the first is stored.
    const { readHolders: read } = deps;
    deps.readHolders = async (token) => {
      if (token.mint === mint(2))
        expect((await store.read([mint(1)])).has(mint(1))).toBe(true);
      return await read(token);
    };
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: true });

    expect(calls.asked).toEqual([
      "list",
      "pool 1",
      "holders 1",
      "pool 2",
      "holders 2",
      "pool 3",
      "holders 3",
    ]);
    expect(calls.mostAtOnce).toBe(1);
    // Each with the time its holders began to be read: the clock moves a
    // second each time it is asked, and half a second while a read runs.
    expect(await store.read([mint(1), mint(2), mint(3)])).toEqual(
      new Map<Address, StoredHolders>([
        [
          mint(1),
          {
            readAt: new Date(START + 1_000),
            holders: (tokens[0].holders as HoldersFound).holders,
            cut: false,
          },
        ],
        [
          mint(2),
          {
            readAt: new Date(START + 2_500),
            holders: [holder(wallet(3), 1_234_567n)],
            cut: false,
          },
        ],
        [mint(3), { readAt: new Date(START + 4_000), holders: [], cut: false }],
      ])
    );
    expect(printed).toEqual(RUN_OK(3, 3));
    expectCountsOnly(tokens);
  });

  test("a second run replaces what the first stored", async () => {
    await indexHolders(dependencies([TT_A(), TT_B()]).deps, { mode: "run" });
    const sold: FakeToken = {
      n: 1,
      holders: found([holder(wallet(9), 3n)]),
    };
    printed.length = 0;
    const { deps } = dependencies([sold, TT_B()]);
    // The second run's clock is an hour on.
    const { now } = deps;
    deps.now = () => new Date(now().getTime() + 3_600_000);
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: true });
    expect((await store.read([mint(1)])).get(mint(1))).toEqual({
      readAt: new Date(START + 3_601_000),
      holders: [holder(wallet(9), 3n)],
      cut: false,
    });
    expect(printed).toEqual(RUN_OK(2, 2));
  });

  test("no live tokens: nothing is read, and nothing failed", async () => {
    const { deps, calls } = dependencies([]);
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: true });
    expect(calls.asked).toEqual(["list"]);
    expect(printed).toEqual(RUN_OK(0, 0));
  });

  test("a token whose holders are more than a read keeps: counted, and stored with the largest and the flag", async () => {
    // Read through the book's own reader, from one account more than it keeps.
    const accounts: TokenAccountOfMint[] = Array.from(
      { length: HOLDERS_KEPT + 1 },
      (_, at) => ({
        address: addressOf(7, at + 1),
        owner: wallet(at + 1),
        amount: BigInt(at + 1),
      })
    );
    const { deps } = dependencies([{ n: 1 }, TT_C()]);
    const rpc: HoldersRpc = {
      tokenAccountsOfMint: async (asked) => (asked === mint(1) ? accounts : []),
    };
    deps.readHolders = (token) => readHolders(rpc, token);
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: true });
    const stored = (await store.read([mint(1)])).get(mint(1))!;
    expect(stored.cut).toBe(true);
    expect(stored.holders).toHaveLength(HOLDERS_KEPT);
    // The smallest is the one left out.
    expect(stored.holders[0]).toEqual(
      holder(wallet(HOLDERS_KEPT + 1), BigInt(HOLDERS_KEPT + 1))
    );
    expect(stored.holders.at(-1)).toEqual(holder(wallet(2), 2n));
    expect((await store.read([mint(3)])).get(mint(3))!.cut).toBe(false);
    expect(printed).toEqual(RUN_OK(2, HOLDERS_KEPT, 1));
  });

  test("holders are counted as a token's page counts them: the book's own reader, without the token's own accounts", async () => {
    const own = await findOwnTokenAccounts({ mint: mint(1), pool: pool(1) });
    const accounts: TokenAccountOfMint[] = [
      // The pool's and Bench's vaults.
      ...own.map((address) => ({
        address,
        owner: wallet(90),
        amount: 20_000_000_000_000n,
      })),
      // A wallet with two accounts, one that sold everything, and another.
      { address: addressOf(7, 1), owner: wallet(1), amount: 300n },
      { address: addressOf(7, 2), owner: wallet(2), amount: 600n },
      { address: addressOf(7, 3), owner: wallet(1), amount: 200n },
      { address: addressOf(7, 4), owner: wallet(3), amount: 0n },
    ];
    const rpc: HoldersRpc = { tokenAccountsOfMint: async () => accounts };
    const { deps } = dependencies([{ n: 1 }]);
    deps.readHolders = (token) => readHolders(rpc, token);
    await indexHolders(deps, { mode: "run" });
    const book = await createHoldersBook({ rpc }).holders({
      mint: mint(1),
      pool: pool(1),
      moved: 1n,
    });
    const stored = (await store.read([mint(1)])).get(mint(1))!;
    expect(stored.holders).toEqual(book!.holders);
    expect(stored.cut).toBe(book!.cut);
    expect(stored.holders).toEqual([
      holder(wallet(2), 600n),
      holder(wallet(1), 500n),
    ]);
  });
});

describe("a dry run", () => {
  test("reads and counts the same, and stores nothing", async () => {
    const tokens = [TT_A(), TT_B(), TT_C()];
    const { deps, calls } = dependencies(tokens);
    let replaced = 0;
    deps.store = {
      read: store.read,
      async replace() {
        replaced += 1;
      },
    };
    expect(await indexHolders(deps, { mode: "dry-run" })).toEqual({
      ok: true,
    });
    expect(replaced).toBe(0);
    expect(calls.asked).toEqual([
      "list",
      "pool 1",
      "holders 1",
      "pool 2",
      "holders 2",
      "pool 3",
      "holders 3",
    ]);
    expect(printed).toEqual([
      "[index-holders] dry run: nothing is stored",
      "live tokens: 3, read: 3",
      "holders a run would store: 3",
      "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are kept)",
      "tokens that couldn't be read: 0",
    ]);
    expectCountsOnly(tokens);
  });

  test("a token that can't be read makes it not ok, and is counted", async () => {
    const tokens: FakeToken[] = [TT_A(), { n: 4, holders: "fails" }, TT_B()];
    const { deps } = dependencies(tokens);
    expect(await indexHolders(deps, { mode: "dry-run" })).toEqual({
      ok: false,
    });
    expect(printed.slice(1)).toEqual([
      "live tokens: 3, read: 2",
      "holders a run would store: 3",
      "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are kept)",
      "tokens that couldn't be read: 1",
    ]);
    expect(await store.read([mint(1), mint(2), mint(4)])).toEqual(new Map());
    expectCountsOnly(tokens);
  });
});

describe("a token that fails", () => {
  test("can't be read: counted and passed over, and it keeps what an earlier run stored", async () => {
    const earlier: StoredHolders = {
      readAt: new Date(START - 3_600_000),
      holders: [holder(wallet(7), 70n)],
      cut: false,
    };
    await store.replace(mint(5), earlier);
    const tokens: FakeToken[] = [
      // No launch record; its holders can't be read; its record can't be read.
      { n: 4, record: "missing" },
      TT_A(),
      { n: 5, holders: "fails" },
      TT_B(),
      { n: 6, record: "fails" },
      TT_C(),
    ];
    const { deps, calls } = dependencies(tokens);
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: false });
    // A token without its pool isn't asked for its holders.
    expect(calls.asked).not.toContain("holders 4");
    expect(calls.asked).not.toContain("holders 6");
    expect((await store.read([mint(5)])).get(mint(5))).toEqual(earlier);
    const stored = await store.read(tokens.map(({ n }) => mint(n)));
    expect([...stored.keys()]).toEqual([mint(1), mint(5), mint(2), mint(3)]);
    expect(printed.slice(1)).toEqual([
      "live tokens: 6, read and stored: 3",
      "holders stored: 3",
      "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are stored)",
      "tokens that couldn't be read: 3",
      "tokens whose holders couldn't be stored: 0",
    ]);
    expectCountsOnly(tokens);
  });

  test("can't be stored: counted, nothing of the database's error printed, and the next token is still read and stored", async () => {
    const tokens = [TT_A(), TT_B(), TT_C()];
    const { deps } = dependencies(tokens);
    deps.store = {
      read: store.read,
      async replace(asked, read) {
        // A database's refusal names the row it refused.
        if (asked === mint(1)) throw leaky();
        await store.replace(asked, read);
      },
    };
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: false });
    expect([...(await store.read([mint(1), mint(2), mint(3)])).keys()]).toEqual(
      [mint(2), mint(3)]
    );
    expect(printed.slice(1)).toEqual([
      "live tokens: 3, read and stored: 2",
      "holders stored: 1",
      "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are stored)",
      "tokens that couldn't be read: 0",
      "tokens whose holders couldn't be stored: 1",
    ]);
    expectCountsOnly(tokens);
  });

  test("whose read takes longer than its time has failed, and what it brings later is dropped", async () => {
    const tokens: FakeToken[] = [
      { n: 1, holders: { late: found([holder(wallet(1), 5n)]), ms: 60 } },
      TT_B(),
      { n: 7, record: "hangs" },
      { n: 8, holders: "hangs" },
      TT_C(),
    ];
    const { deps } = dependencies(tokens);
    deps.readTimeoutMs = 25;
    expect(await indexHolders(deps, { mode: "run" })).toEqual({ ok: false });
    // Long after the late read came back: the job had passed it over.
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect([
      ...(await store.read(tokens.map(({ n }) => mint(n)))).keys(),
    ]).toEqual([mint(2), mint(3)]);
    expect(printed).toContain("tokens that couldn't be read: 3");
    // A minute by default.
    expect(HOLDERS_JOB_READ_TIMEOUT_MS).toBe(60_000);
  });

  test("three in a row: the run reads no more tokens; a token that works in between starts the count again", async () => {
    expect(MAX_FAILURES_IN_A_ROW).toBe(3);
    // Two, one that works, two more: never three in a row.
    const spaced: FakeToken[] = [
      { n: 1, holders: "fails" },
      { n: 2, record: "missing" },
      TT_C(),
      { n: 4, holders: "fails" },
      { n: 5, record: "fails" },
      { n: 6, holders: found([holder(wallet(6), 6n)]) },
    ];
    const first = dependencies(spaced);
    expect(await indexHolders(first.deps, { mode: "run" })).toEqual({
      ok: false,
    });
    expect(first.calls.asked.filter((call) => call.startsWith("pool"))).toEqual(
      ["pool 1", "pool 2", "pool 3", "pool 4", "pool 5", "pool 6"]
    );
    expect(printed.at(-1)).toBe("tokens whose holders couldn't be stored: 0");

    // A read, a store and a read that fail in a row: the last two tokens aren't tried.
    printed.length = 0;
    const tokens: FakeToken[] = [
      { n: 11, holders: "fails" },
      { n: 12 },
      { n: 13, record: "missing" },
      TT_A(),
      TT_B(),
    ];
    const second = dependencies(tokens);
    second.deps.store = {
      read: store.read,
      async replace(asked, read) {
        if (asked === mint(12)) throw leaky();
        await store.replace(asked, read);
      },
    };
    expect(await indexHolders(second.deps, { mode: "run" })).toEqual({
      ok: false,
    });
    expect(second.calls.asked).toEqual([
      "list",
      "pool 11",
      "holders 11",
      "pool 12",
      "holders 12",
      "pool 13",
    ]);
    expect(printed.slice(1)).toEqual([
      "live tokens: 5, read and stored: 0",
      "holders stored: 0",
      "tokens with more holders than are kept: 0 (of each, only the largest 10,000 are stored)",
      "tokens that couldn't be read: 2",
      "tokens whose holders couldn't be stored: 1",
      "stopped after three failures in a row: 2 tokens not read",
    ]);
    expect(await store.read([mint(1), mint(2)])).toEqual(new Map());
    expectCountsOnly(tokens);

    // A dry run stops the same way.
    printed.length = 0;
    const dry = dependencies([
      { n: 21, holders: "fails" },
      { n: 22, record: "fails" },
      { n: 23, holders: "hangs" },
      TT_A(),
    ]);
    dry.deps.readTimeoutMs = 10;
    expect(await indexHolders(dry.deps, { mode: "dry-run" })).toEqual({
      ok: false,
    });
    expect(printed.slice(-2)).toEqual([
      "tokens that couldn't be read: 3",
      "stopped after three failures in a row: 1 token not read",
    ]);
  });

  test("the live tokens can't be listed: the job stops with that error, and nothing is read", async () => {
    const { deps, calls } = dependencies([TT_A()]);
    deps.listLiveTokens = () => Promise.reject(leaky());
    await expect(indexHolders(deps, { mode: "run" })).rejects.toThrow(
      "fetch failed"
    );
    expect(calls.asked).toEqual([]);
    expect(printed).toEqual(["[index-holders] run"]);
  });
});

describe("the command line", () => {
  test("one of the two modes", () => {
    for (const mode of ["dry-run", "run"] as const)
      expect(parseIndexHoldersArguments([`--${mode}`])).toEqual({
        help: false,
        options: { mode },
      });
    // The same one twice is still that one.
    expect(parseIndexHoldersArguments(["--run", "--run"])).toEqual({
      help: false,
      options: { mode: "run" },
    });
  });

  test("help, wherever it stands", () => {
    expect(parseIndexHoldersArguments(["--help"])).toEqual({ help: true });
    expect(parseIndexHoldersArguments(["--run", "-h"])).toEqual({
      help: true,
    });
    expect(INDEX_HOLDERS_USAGE).toContain("npm run index-holders -- --dry-run");
    expect(INDEX_HOLDERS_USAGE).toContain("npm run index-holders -- --run");
  });

  test("anything else is a usage error", () => {
    for (const [args, message] of [
      [[], "Choose --dry-run or --run"],
      [["--run", "--dry-run"], "Choose one of --dry-run and --run"],
      [["--dry-run", "--run"], "Choose one of --dry-run and --run"],
      [["run"], "Unknown argument: run"],
      [["--report"], "Unknown argument: --report"],
      [["--run", "--read-limit", "5"], "Unknown argument: --read-limit"],
    ] as const) {
      expect(() => parseIndexHoldersArguments(args)).toThrow(
        IndexHoldersUsageError
      );
      expect(() => parseIndexHoldersArguments(args)).toThrow(message);
    }
  });
});
