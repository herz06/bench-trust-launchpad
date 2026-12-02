import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import {
  createHoldersBook,
  findOwnTokenAccounts,
  type HoldersRead,
  type TokenAccountOfMint,
} from "./holders-book";
import type { TokenMarket } from "./market-chain";
import type { ReadSnapshot } from "./market-handlers";
import {
  createHoldersCount,
  createOwnerHolders,
  holdersMark,
} from "./market-runtime";
import {
  handleMyTokenHolders,
  MY_HOLDERS_LISTED,
  type MyTokenHoldersDependencies,
  type OwnToken,
} from "./my-token-handlers";
import type { SaleDepositors } from "./sale-payouts";
import { RECORDED_PULLS } from "./test-dlmm-market";
import { addressOf, SOL } from "./test-market";

/**
 * GET /api/my-token/holders with its dependencies injected: every refusal
 * in its order, with nothing asked beyond it; the rows, their parties and
 * how each holder came by the token; the cap; and what a failure logs.
 * Then the holders through the server's real holders book, as the runtime
 * wires it (market-runtime.ts: createOwnerHolders).
 */

let errors: string[];
let spies: ReturnType<typeof spyOn>[];
beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.join(" "));
    }),
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The route wrote to console.${level}`);
      })
    ),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did, only these fixed lines.
  for (const line of errors)
    expect(["[my-token] holders failed", "[holders] unreadable"]).toContain(
      line
    );
});

const LENA = { id: "0b5e1c1e-0000-4000-8000-000000000001", xUserId: "x_lena" };
/** Lena's own wallet, and her live token. */
const OWNER_WALLET = addressOf(5, 1);
const MINT = addressOf(1, 7);
const POOL = addressOf(2, 7);
const LIVE: OwnToken = { mint: MINT, number: 7, live: true, depositors: 3 };
/** The nth holder's wallet. */
const wallet = (n: number) => addressOf(6, n);

/** Holders as the book gives them: the largest first. */
const read = (
  holders: Array<[Address, bigint]>,
  more: Partial<HoldersRead> = {}
): HoldersRead => ({
  holders: holders.map(([holder, amount]) => ({ wallet: holder, amount })),
  count: holders.length,
  cut: false,
  readAt: 1_762_810_830,
  stale: false,
  ...more,
});
const HOLDERS = read([
  [wallet(1), 9_000_000_000n],
  [wallet(2), 5_000_000_000n],
  [wallet(3), 18_446_744_073_709_551_615n],
  [wallet(4), 1n],
]);

/** Dependencies that note what was asked, with `overrides` in their place. */
function dependencies(overrides: Partial<MyTokenHoldersDependencies> = {}) {
  const asked: string[] = [];
  const deps: MyTokenHoldersDependencies = {
    member: async () => {
      asked.push("member");
      return LENA;
    },
    isNetworkMember: async (member) => {
      asked.push(`network ${member.xUserId}`);
      return true;
    },
    allow: (memberId) => {
      asked.push(`allow ${memberId}`);
      return true;
    },
    memberWallet: async (memberId) => {
      asked.push(`wallet ${memberId}`);
      return OWNER_WALLET;
    },
    ownToken: async (owner) => {
      asked.push(`token ${owner === OWNER_WALLET ? "own" : owner}`);
      return LIVE;
    },
    holders: async (mint) => {
      asked.push(`holders ${mint === MINT ? "mint" : mint}`);
      return HOLDERS;
    },
    depositors: async (token) => {
      asked.push(
        `depositors ${token.mint === MINT ? "mint" : token.mint} ${token.depositors}`
      );
      return { wallets: new Set([wallet(2), wallet(3)]), settled: true };
    },
    partyNumbers: async (wallets) => {
      asked.push(`numbers ${wallets.length}`);
      return new Map([[wallet(1), 12]]);
    },
    ...overrides,
  };
  return { deps, asked };
}

/** The answer's status, code and cache header, and what was asked for it. */
async function outcome(response: Response, asked: string[]) {
  const body = (await response.json()) as { error?: { code?: unknown } };
  return {
    status: response.status,
    code: body.error?.code,
    cache: response.headers.get("cache-control"),
    asked,
  };
}

describe("GET /api/my-token/holders: who may, and which token", () => {
  test("nobody signed in, or a session without a member's id: 401, and nothing else is asked", async () => {
    for (const member of [null, { ...LENA, id: "" }]) {
      const { deps, asked } = dependencies({
        member: async () => {
          asked.push("member");
          return member;
        },
      });
      expect(await outcome(await handleMyTokenHolders(deps), asked)).toEqual({
        status: 401,
        code: "signed_out",
        cache: "private, no-store",
        asked: ["member"],
      });
    }
  });

  test("a member outside the network: 403, asked for their own X account", async () => {
    const { deps, asked } = dependencies({
      isNetworkMember: async (member) => {
        asked.push(`network ${member.xUserId}`);
        return false;
      },
    });
    expect(await outcome(await handleMyTokenHolders(deps), asked)).toEqual({
      status: 403,
      code: "not_in_network",
      cache: "private, no-store",
      asked: ["member", "network x_lena"],
    });
  });

  test("past the member's limit: 429, before their wallet is read", async () => {
    const { deps, asked } = dependencies({
      allow: (memberId) => {
        asked.push(`allow ${memberId}`);
        return false;
      },
    });
    expect(await outcome(await handleMyTokenHolders(deps), asked)).toEqual({
      status: 429,
      code: "rate_limited",
      cache: "private, no-store",
      asked: ["member", "network x_lena", `allow ${LENA.id}`],
    });
  });

  test("no wallet, or a wallet without a token: 404 no_token, and no holders are read", async () => {
    const noWallet = dependencies({
      memberWallet: async (memberId) => {
        noWallet.asked.push(`wallet ${memberId}`);
        return null;
      },
    });
    expect(
      await outcome(await handleMyTokenHolders(noWallet.deps), noWallet.asked)
    ).toEqual({
      status: 404,
      code: "no_token",
      cache: "private, no-store",
      asked: [
        "member",
        "network x_lena",
        `allow ${LENA.id}`,
        `wallet ${LENA.id}`,
      ],
    });
    const noToken = dependencies({
      ownToken: async () => {
        noToken.asked.push("token own");
        return null;
      },
    });
    expect(
      await outcome(await handleMyTokenHolders(noToken.deps), noToken.asked)
    ).toEqual({
      status: 404,
      code: "no_token",
      cache: "private, no-store",
      asked: [
        "member",
        "network x_lena",
        `allow ${LENA.id}`,
        `wallet ${LENA.id}`,
        "token own",
      ],
    });
  });

  test("a token whose sale still runs: 404 not_live, and neither holders nor payouts are read", async () => {
    const { deps, asked } = dependencies({
      ownToken: async (owner) => {
        asked.push(`token ${owner === OWNER_WALLET ? "own" : owner}`);
        return { ...LIVE, live: false };
      },
    });
    expect(await outcome(await handleMyTokenHolders(deps), asked)).toEqual({
      status: 404,
      code: "not_live",
      cache: "private, no-store",
      asked: [
        "member",
        "network x_lena",
        `allow ${LENA.id}`,
        `wallet ${LENA.id}`,
        "token own",
      ],
    });
  });

  test("holders that can't be read: 503, and nothing more is asked; the book has logged why", async () => {
    const { deps, asked } = dependencies({
      holders: async (mint) => {
        asked.push(`holders ${mint === MINT ? "mint" : mint}`);
        return null;
      },
    });
    const response = await handleMyTokenHolders(deps);
    expect(await outcome(response, asked)).toMatchObject({
      status: 503,
      code: "unavailable",
      cache: "private, no-store",
    });
    // No token numbers are read for holders there aren't.
    expect(asked.filter((step) => step.startsWith("numbers"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a database or a chain that can't be read: 503, logged as one fixed line without the error's text", async () => {
    const secret = new Error(
      `fetch failed: ${SECRET_RPC_URL} for ${OWNER_WALLET}`
    );
    for (const overrides of [
      { member: () => Promise.reject(secret) },
      { isNetworkMember: () => Promise.reject(secret) },
      { memberWallet: () => Promise.reject(secret) },
      { ownToken: () => Promise.reject(secret) },
      { holders: () => Promise.reject(secret) },
      {
        allow: () => {
          throw secret;
        },
      },
    ] satisfies Partial<MyTokenHoldersDependencies>[]) {
      errors = [];
      const { deps } = dependencies(overrides);
      const response = await handleMyTokenHolders(deps);
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const text = await response.text();
      expect(JSON.parse(text).error.code).toBe("unavailable");
      for (const leak of ["secret-test-key", OWNER_WALLET, LENA.id])
        expect(text).not.toContain(leak);
      expect(errors).toEqual(["[my-token] holders failed"]);
    }
  });
});

describe("GET /api/my-token/holders: the holders", () => {
  test("the largest first, each a token number or a wallet, the amount in base units as text, and how they came by it", async () => {
    const { deps, asked } = dependencies();
    const response = await handleMyTokenHolders(deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      readAt: 1_762_810_830,
      total: 4,
      holders: [
        // A wallet that owns a confirmed Bench token: its number, without the wallet.
        { party: { tt: 12 }, amount: "9000000000", via: "market" },
        {
          party: { wallet: wallet(2) },
          amount: "5000000000",
          via: "trusted_sale",
        },
        {
          party: { wallet: wallet(3) },
          amount: "18446744073709551615",
          via: "trusted_sale",
        },
        { party: { wallet: wallet(4) }, amount: "1", via: "market" },
      ],
    });
    expect(asked).toEqual([
      "member",
      "network x_lena",
      `allow ${LENA.id}`,
      `wallet ${LENA.id}`,
      "token own",
      "holders mint",
      // With the tickets the sale had.
      "depositors mint 3",
      "numbers 4",
    ]);
    expect(errors).toEqual([]);
  });

  test("a holder who came through the trusted sale and bought on the market too: trusted_sale", async () => {
    // Wallet 2 was paid 1,000 tokens and holds 5,000: they bought the rest.
    const { deps } = dependencies({
      depositors: async () => ({
        wallets: new Set([wallet(2)]),
        settled: true,
      }),
    });
    const body = await (await handleMyTokenHolders(deps)).json();
    expect(body.holders[1]).toEqual({
      party: { wallet: wallet(2) },
      amount: "5000000000",
      via: "trusted_sale",
    });
  });

  test("payouts that aren't settled: the depositors found are trusted_sale, nobody else is said to have bought", async () => {
    for (const sale of [
      { wallets: new Set([wallet(2)]), settled: false },
      { wallets: new Set<Address>(), settled: false },
    ] satisfies SaleDepositors[]) {
      const { deps } = dependencies({ depositors: async () => sale });
      const body = await (await handleMyTokenHolders(deps)).json();
      expect(body.holders.map((row: { via: unknown }) => row.via)).toEqual([
        null,
        sale.wallets.size > 0 ? "trusted_sale" : null,
        null,
        null,
      ]);
    }
  });

  test("payouts that can't be told: every via is null, and the holders are answered all the same", async () => {
    const { deps } = dependencies({
      depositors: () =>
        Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
    });
    const response = await handleMyTokenHolders(deps);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.total).toBe(4);
    expect(body.holders.map((row: { via: unknown }) => row.via)).toEqual([
      null,
      null,
      null,
      null,
    ]);
  });

  test("token numbers that can't be told, or aren't numbers: every such holder is their wallet", async () => {
    const failing = dependencies({
      partyNumbers: () => Promise.reject(new Error("unreadable")),
    });
    const body = await (await handleMyTokenHolders(failing.deps)).json();
    expect(body.holders.map((row: { party: unknown }) => row.party)).toEqual([
      { wallet: wallet(1) },
      { wallet: wallet(2) },
      { wallet: wallet(3) },
      { wallet: wallet(4) },
    ]);
    const odd = dependencies({
      partyNumbers: async () =>
        new Map<string, number>([
          [wallet(1), -1],
          [wallet(2), 1.5],
          [wallet(3), Number.NaN],
          [wallet(4), 0],
        ]),
    });
    const parties = (
      await (await handleMyTokenHolders(odd.deps)).json()
    ).holders.map((row: { party: unknown }) => row.party);
    expect(parties).toEqual([
      { wallet: wallet(1) },
      { wallet: wallet(2) },
      { wallet: wallet(3) },
      { tt: 0 },
    ]);
  });

  test("100 at the most, the largest; `total` counts them all; numbers are asked for the 100 alone", async () => {
    const many = read(
      Array.from(
        { length: 150 },
        (_, n) => [wallet(n), BigInt(1_000 - n)] as [Address, bigint]
      ),
      // The book itself keeps 10,000 at the most, and says how many there are.
      { count: 12_345, cut: true }
    );
    const asked: number[] = [];
    const { deps } = dependencies({
      holders: async () => many,
      partyNumbers: async (wallets) => {
        asked.push(wallets.length);
        expect(wallets).toEqual(
          many.holders.slice(0, 100).map((h) => h.wallet)
        );
        return new Map();
      },
    });
    const body = await (await handleMyTokenHolders(deps)).json();
    expect(MY_HOLDERS_LISTED).toBe(100);
    expect(body.total).toBe(12_345);
    expect(body.holders).toHaveLength(100);
    expect(body.holders[0].amount).toBe("1000");
    expect(body.holders[99].amount).toBe("901");
    expect(asked).toEqual([100]);
  });

  test("holders the book could only serve from before a failed read: answered, with the time they were read", async () => {
    const { deps } = dependencies({
      holders: async () => ({ ...HOLDERS, readAt: 1_762_810_000, stale: true }),
    });
    const body = await (await handleMyTokenHolders(deps)).json();
    expect(body.readAt).toBe(1_762_810_000);
    expect(body.holders).toHaveLength(4);
  });

  test("the answer holds these three fields and nothing of the member, their wallet or anyone's name", async () => {
    const { deps } = dependencies({
      holders: async () =>
        read([
          [wallet(1), 5n],
          // Lena herself holds some: her row is her own number, never her wallet.
          [OWNER_WALLET, 2n],
        ]),
      partyNumbers: async () =>
        new Map([
          [wallet(1), 12],
          [OWNER_WALLET, 7],
        ]),
    });
    const text = await (await handleMyTokenHolders(deps)).text();
    const body = JSON.parse(text);
    expect(Object.keys(body).sort()).toEqual(["holders", "readAt", "total"]);
    for (const row of body.holders)
      expect(Object.keys(row).sort()).toEqual(["amount", "party", "via"]);
    expect(body.holders[1]).toEqual({
      party: { tt: 7 },
      amount: "2",
      via: "market",
    });
    for (const secret of [LENA.id, LENA.xUserId, OWNER_WALLET, MINT, POOL])
      expect(text).not.toContain(secret);
  });
});

// ---------------------------------------------------------------- through the server's holders book

describe("the owner's holders from the server's holders book", () => {
  const START = 1_762_810_830_000;
  /** The live token as the server's snapshot has it. */
  const TOKEN: TokenMarket = {
    number: 7,
    mint: MINT,
    pool: POOL,
    // A pool's price after a buy of 100 SOL, as the record kept it.
    sqrtPrice: BigInt(RECORDED_PULLS[6].before.sqrtPrice),
    feesTaken: 0n,
    marketCapLamports: 10n * SOL,
    trustedWithLamports: SOL,
    launchedAt: 1_762_810_000,
    presaleTokens: 40_000_000_000n,
    unpaidTickets: 0,
    pulls: 0,
    lastPullAt: null,
    restartPending: false,
    atMinimum: false,
  };
  const snapshot = async (): Promise<ReadSnapshot> => ({
    tokens: [
      { ...TOKEN, number: 6, mint: addressOf(1, 6), pool: addressOf(2, 6) },
      TOKEN,
    ],
    leftOut: 0,
    readAt: START / 1000,
  });

  /** The mint's token accounts on the chain, the token's own among them. */
  async function accountsOnChain(): Promise<TokenAccountOfMint[]> {
    const own = await findOwnTokenAccounts({ mint: MINT, pool: POOL });
    return [
      // Bench's token vault and payout vault, and DLMM Pro's reserve of the token.
      ...own.map((address, n) => ({
        address,
        owner: addressOf(9, n),
        amount: 20_000_000_000_000n,
      })),
      { address: addressOf(7, 1), owner: wallet(1), amount: 300n },
      { address: addressOf(7, 2), owner: wallet(2), amount: 700n },
      { address: addressOf(7, 3), owner: wallet(1), amount: 100n },
    ];
  }

  test("the pool's and Bench's own accounts are no holders; a wallet's accounts add up", async () => {
    const book = createHoldersBook({
      rpc: { tokenAccountsOfMint: () => accountsOnChain() },
      now: () => START,
    });
    const { deps } = dependencies({
      holders: createOwnerHolders({ snapshot, book, now: () => START }),
      partyNumbers: async () => new Map(),
    });
    const body = await (await handleMyTokenHolders(deps)).json();
    expect(body).toEqual({
      readAt: START / 1000,
      total: 2,
      holders: [
        { party: { wallet: wallet(2) }, amount: "700", via: "trusted_sale" },
        { party: { wallet: wallet(1) }, amount: "400", via: "market" },
      ],
    });
  });

  test("asked with the mark a token's route asks with: the owner's page and the token's page set off one read between them", async () => {
    let reads = 0;
    const asked: bigint[] = [];
    const book = createHoldersBook({
      rpc: {
        tokenAccountsOfMint: async () => {
          reads += 1;
          return accountsOnChain();
        },
      },
      now: () => START,
    });
    const watched = {
      holders: (token: { mint: Address; pool: Address; moved: bigint }) => {
        asked.push(token.moved);
        return book.holders(token);
      },
    };
    const owner = createOwnerHolders({
      snapshot,
      book: watched,
      now: () => START,
    });
    const count = createHoldersCount({ book: watched, now: () => START });
    const listed = await owner(MINT);
    expect(listed !== "not_listed" ? listed?.count : listed).toBe(2);
    expect(await count(TOKEN)).toBe(2);
    expect(reads).toBe(1);
    expect(asked).toEqual([
      holdersMark(TOKEN, START),
      holdersMark(TOKEN, START),
    ]);
  });

  test("a token the snapshot doesn't have yet (launched within the last minute): not listed, which the route says as such; no snapshot: no holders; the book isn't asked", async () => {
    let asked = 0;
    const book = {
      holders: async () => {
        asked += 1;
        return read([]);
      },
    };
    const notYet = createOwnerHolders({
      snapshot: async () => ({ tokens: [], leftOut: 0, readAt: START / 1000 }),
      book,
    });
    expect(await notYet(MINT)).toBe("not_listed");
    const none = createOwnerHolders({ snapshot: async () => null, book });
    expect(await none(MINT)).toBeNull();
    const failing = createOwnerHolders({
      snapshot: () =>
        Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      book,
    });
    expect(await failing(MINT)).toBeNull();
    expect(asked).toBe(0);
    // The route says the token isn't listed yet, which the page shows as
    // loading (the owner saw "can't be read" right after a launch,
    // 2026-12-02); without a snapshot it can't read them right now.
    const listing = await handleMyTokenHolders(
      dependencies({ holders: notYet }).deps
    );
    expect(listing.status).toBe(503);
    expect(listing.headers.get("cache-control")).toBe("private, no-store");
    expect((await listing.json()).error.code).toBe("not_listed");
    const unreadable = await handleMyTokenHolders(
      dependencies({ holders: none }).deps
    );
    expect(unreadable.status).toBe(503);
    expect((await unreadable.json()).error.code).toBe("unavailable");
  });
});
