import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import { CLOSE_LAPSE, SalePhase } from "../../generated/bench";
import {
  fetchSaleParticipants,
  MarketRequestError,
  type FetchLike,
} from "../market/client";
import type { MarketParticipantsPayload, SolUsdRate } from "../market/types";
import type { TokenMarket } from "./market-chain";
import { MARKET_MAX_AGE_SECONDS, type ReadSnapshot } from "./market-handlers";
import {
  handleMarketParticipants,
  type MarketParticipantsDependencies,
} from "./market-participants-handlers";
import type { SaleFiguresRead, SaleParticipantsRead } from "./sale-book";
import { addressOf, saleMint, saleOwner, SOL } from "./test-market";

const ANNA = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const BEN = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const CARA = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const RATE: SolUsdRate = { usd: 163.42, asOf: 1_762_810_830, stale: false };
/** When the server read the participants from the chain. */
const READ_AT = 1_762_810_835;
const CLOSED_AT = 1_762_700_000n;

/** TT 7 is live; TT 31's trusted sale runs. */
const live = { number: 7, mint: saleMint(7) } as TokenMarket;
let snapshot: ReadSnapshot | null;
let solUsd: SolUsdRate | null;
let figures: SaleFiguresRead | null;
let participants: SaleParticipantsRead | null;
/** By wallet: the number of the token it is confirmed to own. */
let numbers: Map<string, number>;
/** What the handler asked, in order. */
let asked: string[];
/** The figures each participants read was asked at, in order. */
let askedAt: unknown[];
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  snapshot = { tokens: [live], leftOut: 0, readAt: READ_AT };
  solUsd = RATE;
  figures = {
    phase: SalePhase.Open,
    closedAt: 0n,
    presaleTotal: 8n * SOL + 1_000_000n,
    depositors: 3,
    readAt: READ_AT - 1,
    stale: false,
  };
  participants = {
    participants: [
      { wallet: ANNA, lamports: 5n * SOL },
      { wallet: BEN, lamports: 3n * SOL },
      { wallet: CARA, lamports: 1_000_000n },
    ],
    total: 3,
    readAt: READ_AT,
    stale: false,
  };
  // Anna owns TT 9; the other two own no Bench token.
  numbers = new Map([[ANNA as string, 9]]);
  asked = [];
  askedAt = [];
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
  // Whatever a test did: a fixed line, which names no token and no URL.
  for (const line of errors) expect(line).toBe("[market] participants failed");
});

function deps(
  overrides: Partial<MarketParticipantsDependencies> = {}
): MarketParticipantsDependencies {
  return {
    snapshot: async () => {
      asked.push("snapshot");
      return snapshot;
    },
    solUsd: async () => solUsd,
    // The server's list has TT 31's sale, and no other.
    listedSale: async (number) => {
      asked.push(`listed ${number}`);
      return number === "31" ? { number: 31, mint: saleMint(31) } : null;
    },
    saleFigures: async (number) => {
      asked.push(`figures ${number}`);
      return number === "31" ? figures : null;
    },
    saleParticipants: async (number, at) => {
      asked.push(`participants ${number}`);
      askedAt.push(at);
      return number === "31" ? participants : null;
    },
    partyNumbers: async (wallets) => {
      asked.push(`numbers ${wallets.length}`);
      return numbers;
    },
    ...overrides,
  };
}

const body = async (response: Response) =>
  (await response.json()) as MarketParticipantsPayload & {
    error?: { code: string; message: string };
  };

describe("GET /api/market/tokens/<number>/participants", () => {
  test("who has put money into the sale, the largest deposit first, each in dollars and in SOL, with how many there are", async () => {
    const response = await handleMarketParticipants("31", deps());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe(
      `public, max-age=${MARKET_MAX_AGE_SECONDS}, s-maxage=${MARKET_MAX_AGE_SECONDS}`
    );
    expect(MARKET_MAX_AGE_SECONDS).toBe(5);
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      stale: false,
      total: 3,
      participants: [
        {
          party: { tt: 9 },
          amount: {
            usd: "817.100",
            sol: "5.000000000",
            lamports: "5000000000",
          },
        },
        {
          party: { wallet: BEN },
          amount: {
            usd: "490.260",
            sol: "3.000000000",
            lamports: "3000000000",
          },
        },
        {
          party: { wallet: CARA },
          amount: { usd: "0.163420", sol: "0.001000000", lamports: "1000000" },
        },
      ],
    });
    // The list, what the token's state says now, the tickets, and whose
    // wallets they are: each once, in that order.
    expect(asked).toEqual([
      "snapshot",
      "listed 31",
      "figures 31",
      "participants 31",
      "numbers 3",
    ]);
    // The participants are asked for at the figures just read: the book
    // reads them again only where those have changed.
    expect(askedAt).toEqual([figures]);
    expect(errors).toEqual([]);
  });

  test("a participant is a token number or a wallet: a number never comes with its wallet, and nothing else is answered", async () => {
    const response = await handleMarketParticipants(
      "31",
      deps({
        // Whatever the dependencies know besides: none of it follows.
        listedSale: async () =>
          ({ number: 31, mint: saleMint(31), owner: saleOwner(31) }) as never,
        saleParticipants: async () =>
          ({
            ...participants!,
            participants: participants!.participants.map((one) => ({
              ...one,
              ticket: addressOf(8, 1),
              memberId: "member-secret",
            })),
          }) as SaleParticipantsRead,
      })
    );
    const text = await response.clone().text();
    // Anna is TT 9 here: her wallet is nowhere in the answer.
    expect(text).not.toContain(ANNA);
    expect(text).toContain(BEN);
    // Nor is the sale's owner, a ticket's address or anything of a member.
    expect(text).not.toContain(saleOwner(31));
    expect(text).not.toContain(addressOf(8, 1));
    expect(text).not.toContain("member-secret");
    expect(text).not.toMatch(/handle|name|owner|member/i);
    const answer = await body(response);
    expect(Object.keys(answer).sort()).toEqual([
      "participants",
      "readAt",
      "stale",
      "total",
    ]);
    for (const one of answer.participants) {
      expect(Object.keys(one).sort()).toEqual(["amount", "party"]);
      expect(Object.keys(one.party)).toHaveLength(1);
      expect(Object.keys(one.amount).sort()).toEqual([
        "lamports",
        "sol",
        "usd",
      ]);
    }
  });

  test("numbers that can't be had, or aren't numbers, leave every participant a wallet", async () => {
    const cases: MarketParticipantsDependencies["partyNumbers"][] = [
      async () => {
        throw new Error("the database is down: rpc-secret");
      },
      () => {
        throw new Error("DATABASE_URL");
      },
      async () => new Map(),
      async () => new Map([[ANNA as string, -1]]),
      async () => new Map([[ANNA as string, 1.5]]),
      async () => new Map([[ANNA as string, NaN]]),
      async () => new Map([[ANNA as string, "9" as unknown as number]]),
      (async () => ({ [ANNA]: 9 })) as never,
      (async () => null) as never,
    ];
    for (const partyNumbers of cases) {
      const response = await handleMarketParticipants(
        "31",
        deps({ partyNumbers })
      );
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).not.toContain("rpc-secret");
      expect(
        (JSON.parse(text) as MarketParticipantsPayload).participants.map(
          (one) => one.party
        )
      ).toEqual([{ wallet: ANNA }, { wallet: BEN }, { wallet: CARA }]);
    }
    // Token number 0 is a number like any other.
    numbers = new Map([[BEN as string, 0]]);
    expect(
      (
        await body(await handleMarketParticipants("31", deps()))
      ).participants.map((one) => one.party)
    ).toEqual([{ wallet: ANNA }, { tt: 0 }, { wallet: CARA }]);
    expect(errors).toEqual([]);
  });

  test("the numbers are asked for the wallets on the list, and for no other", async () => {
    const seen: (readonly Address[])[] = [];
    await handleMarketParticipants(
      "31",
      deps({
        partyNumbers: async (wallets) => {
          seen.push(wallets);
          return numbers;
        },
      })
    );
    expect(seen).toEqual([[ANNA, BEN, CARA]]);
  });

  test("without a rate there are no dollars, and a rate that can't be had only takes them away", async () => {
    const rates: Array<MarketParticipantsDependencies["solUsd"]> = [
      async () => null,
      () => Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      () => {
        throw new Error("BIRDEYE_API_KEY");
      },
      // Not a rate: nothing is multiplied with it.
      async () => ({ ...RATE, usd: 0 }),
      async () => ({ ...RATE, usd: -163.42 }),
      async () => ({ ...RATE, usd: NaN }),
      async () => ({ ...RATE, usd: Infinity }),
    ];
    for (const rate of rates) {
      const response = await handleMarketParticipants(
        "31",
        deps({ solUsd: rate })
      );
      expect(response.status).toBe(200);
      expect(
        (await body(response)).participants.map((one) => one.amount)
      ).toEqual([
        { usd: null, sol: "5.000000000", lamports: "5000000000" },
        { usd: null, sol: "3.000000000", lamports: "3000000000" },
        { usd: null, sol: "0.001000000", lamports: "1000000" },
      ]);
    }
    expect(errors).toEqual([]);
  });

  test("a sale nobody has deposited into: an empty list, not an error; and a list of 100 with more behind it says how many", async () => {
    participants = {
      participants: [],
      total: 0,
      readAt: READ_AT,
      stale: false,
    };
    let response = await handleMarketParticipants("31", deps());
    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({
      readAt: READ_AT,
      stale: false,
      total: 0,
      participants: [],
    });
    // The book keeps the 100 largest of a sale, with the count of all.
    participants = {
      participants: Array.from({ length: 100 }, (_, at) => ({
        wallet: addressOf(7, at + 1),
        lamports: BigInt(1_000 - at) * 1_000_000n,
      })),
      total: 1_234,
      readAt: READ_AT - 40,
      stale: true,
    };
    response = await handleMarketParticipants("31", deps());
    const answer = await body(response);
    expect(answer.total).toBe(1_234);
    expect(answer.participants).toHaveLength(100);
    // The time they were read, however old, and that a newer list is due.
    expect(answer.readAt).toBe(READ_AT - 40);
    expect(answer.stale).toBe(true);
    expect(answer.participants[0].amount.lamports).toBe("1000000000");
    expect(answer.participants[99].amount.lamports).toBe("901000000");
  });

  test("a list a newer one is due for is said to be stale; only a yes is a yes", async () => {
    participants = { ...participants!, stale: true };
    expect(
      (await body(await handleMarketParticipants("31", deps()))).stale
    ).toBe(true);
    for (const not of [undefined, "true", 1, null]) {
      participants = { ...participants!, stale: not as unknown as boolean };
      expect(
        (await body(await handleMarketParticipants("31", deps()))).stale
      ).toBe(false);
    }
  });

  test("every amount travels as a decimal string, written out in full", async () => {
    participants = {
      participants: [{ wallet: BEN, lamports: (1n << 64n) - 1n }],
      total: 1,
      readAt: READ_AT,
      stale: false,
    };
    const response = await handleMarketParticipants("31", deps());
    const text = await response.text();
    expect(
      (JSON.parse(text) as MarketParticipantsPayload).participants[0].amount
    ).toEqual({
      usd: "3014570000000",
      sol: "18446744073.709551615",
      lamports: "18446744073709551615",
    });
    expect(text).not.toMatch(/[0-9]e[+-]?[0-9]/i);
  });

  test("the number is digits only: anything else is refused before anything is asked", async () => {
    for (const bad of [
      "",
      "abc",
      "TT31",
      "31a",
      "-31",
      "+31",
      "31.0",
      "3e1",
      "0x1f",
      " 31",
      "31 ",
      "31\n",
      "31/participants",
      "31?x=1",
      "３１",
      "../31",
      "%33%31",
    ]) {
      const response = await handleMarketParticipants(bad, deps());
      expect([bad, response.status]).toEqual([bad, 400]);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "bad_request", message: "Name the token by its number" },
      });
    }
    for (const bad of [undefined, null, 31, ["31"], {}])
      expect(
        (await handleMarketParticipants(bad as unknown as string, deps()))
          .status
      ).toBe(400);
    expect(asked).toEqual([]);
  });

  test("a live token: 404, and nothing of a sale is asked for", async () => {
    const response = await handleMarketParticipants("7", deps());
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({
      error: {
        code: "not_found",
        message: "No token with this number has a Trusted Sale that runs",
      },
    });
    expect(asked).toEqual(["snapshot"]);
  });

  test("a number no token has: 404 from the list alone, and nothing is read for it", async () => {
    const nobodys = [
      "8",
      "0",
      "32",
      // Only a number's own spelling names its token: neither the sale's
      // nor the live token's.
      "031",
      "0031",
      "310",
      "07",
      "007",
      // Past any token number there can be.
      "4294967296",
      "9007199254740993",
      "31".repeat(200),
    ];
    for (const number of nobodys) {
      asked.length = 0;
      const response = await handleMarketParticipants(number, deps());
      expect([number, response.status]).toEqual([number, 404]);
      expect((await body(response)).error?.code).toBe("not_found");
      // Neither the token's state nor its tickets.
      expect(asked).toEqual(["snapshot", `listed ${number}`]);
    }
    expect(errors).toEqual([]);
  });

  test("launched since the list was read: the token's own state says it is live, and its tickets aren't read", async () => {
    // Whenever its sale was closed: seconds ago, or longer than a close lasts.
    for (const closedAt of [
      BigInt(READ_AT) - 30n,
      BigInt(READ_AT) - CLOSE_LAPSE,
      CLOSED_AT,
    ]) {
      figures = { ...figures!, phase: SalePhase.Live, closedAt };
      asked.length = 0;
      const response = await handleMarketParticipants("31", deps());
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({
        error: {
          code: "not_found",
          message: "No token with this number has a Trusted Sale that runs",
        },
      });
      expect(asked).toEqual(["snapshot", "listed 31", "figures 31"]);
    }
  });

  test("while the sale runs its participants are answered: open, closed with the launch on its way, and lapsed", async () => {
    const running: Partial<SaleFiguresRead>[] = [
      { phase: SalePhase.Open, closedAt: 0n },
      // Closed half a minute before the figures were read.
      { phase: SalePhase.Closed, closedAt: BigInt(READ_AT) - 30n },
      // Closed 7 days before, to the second, and long before: lapsed.
      { phase: SalePhase.Closed, closedAt: BigInt(READ_AT) - CLOSE_LAPSE },
      { phase: SalePhase.Closed, closedAt: CLOSED_AT },
    ];
    for (const state of running) {
      figures = { ...figures!, ...state };
      const response = await handleMarketParticipants("31", deps());
      expect(response.status).toBe(200);
      expect((await body(response)).total).toBe(3);
    }
  });

  test("without a snapshot, the sale's figures or its participants: 503 unavailable, kept by nobody", async () => {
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
          figures = null;
        },
        "The participants can't be read right now",
        ["snapshot", "listed 31", "figures 31"],
      ],
      [
        () => {
          participants = null;
        },
        "The participants can't be read right now",
        ["snapshot", "listed 31", "figures 31", "participants 31"],
      ],
    ];
    for (const [breakIt, message, askedFor] of cases) {
      const before = { snapshot, figures, participants };
      breakIt();
      asked.length = 0;
      const response = await handleMarketParticipants("31", deps());
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toEqual({
        error: { code: "unavailable", message },
      });
      expect(asked).toEqual(askedFor);
      ({ snapshot, figures, participants } = before);
    }
    // The reads that failed are logged where they failed, not per visitor.
    expect(errors).toEqual([]);
  });

  test("anything unexpected answers 503 without its message, as one fixed line", async () => {
    const failing: Partial<MarketParticipantsDependencies>[] = [
      {
        snapshot: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      {
        listedSale: () => {
          throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
        },
      },
      {
        saleFigures: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      {
        saleParticipants: () =>
          Promise.reject(new Error(`fetch failed: ${SECRET_RPC_URL}`)),
      },
      // A list that isn't one.
      { saleParticipants: async () => ({ total: 3 }) as never },
    ];
    for (const overrides of failing) {
      errors.length = 0;
      const response = await handleMarketParticipants("31", deps(overrides));
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const text = await response.text();
      expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe(
        "unavailable"
      );
      expect(text).not.toContain("api-key");
      expect(text).not.toContain("rpc.example.com");
      expect(errors).toEqual(["[market] participants failed"]);
    }
  });
});

describe("the browser's helper against this handler", () => {
  const through =
    (dependencies: MarketParticipantsDependencies): FetchLike =>
    async (input, init) => {
      // A plain GET: nothing but the path goes to the server.
      expect(init).toEqual({ method: "GET" });
      const [, number] = /^\/api\/market\/tokens\/([^/]+)\/participants$/.exec(
        String(input)
      )!;
      return handleMarketParticipants(number, dependencies);
    };

  test("a sale's participants, as the page's types say", async () => {
    const answer = await fetchSaleParticipants(31, { fetch: through(deps()) });
    expect(answer.readAt).toBe(READ_AT);
    expect(answer.total).toBe(3);
    expect(answer.participants.map((one) => one.party)).toEqual([
      { tt: 9 },
      { wallet: BEN },
      { wallet: CARA },
    ]);
  });

  test("a refusal reaches the page as the helper's error, with the server's code and status", async () => {
    const fetch = through(deps());
    for (const [number, code, status] of [
      [7, "not_found", 404],
      [32, "not_found", 404],
    ] as const) {
      const error = await fetchSaleParticipants(number, { fetch }).then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(MarketRequestError);
      expect(error).toMatchObject({ code, status });
    }
    participants = null;
    const unavailable = await fetchSaleParticipants(31, { fetch }).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(unavailable).toMatchObject({ code: "unavailable", status: 503 });
    expect(errors).toEqual([]);
  });
});
