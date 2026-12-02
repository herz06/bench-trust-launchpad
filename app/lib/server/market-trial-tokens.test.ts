/**
 * Bench's own trial tokens in this server's lists (trial-filter.ts): what
 * market-runtime.ts hands the routes, with the chain, the database and the
 * setting stood in. Each case gets a copy of market-runtime.ts of its own
 * (an import with a query), so nothing here is kept by the server's
 * singletons that other test files ask.
 */
import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, describe, expect, mock, spyOn, test } from "bun:test";
import type { Address } from "@solana/kit";
import { SalePhase } from "../../generated/bench";
import type { KnownPerson } from "../identity/types";
import { addressOf } from "./test-market";
import type { TrialFilter } from "./trial-filter";

const mint = (number: number) => addressOf(1, number % 1_000);
const owner = (number: number) => addressOf(5, number % 1_000);
const sale = (number: number, phase: SalePhase) => ({
  number,
  mint: mint(number),
  owner: owner(number),
  phase,
  closedAt: 0n,
  presaleTotal: 0n,
  depositors: 0,
});

/** The chain's list: a live token and a sale of members', and the same two of test accounts. */
const SALES = [
  sale(7, SalePhase.Live),
  sale(99_000_001, SalePhase.Live),
  sale(31, SalePhase.Open),
  sale(99_000_002, SalePhase.Open),
];
const DEPOSITOR = addressOf(4, 1);
const DEPOSITS = [
  { mint: mint(31), depositor: DEPOSITOR, amount: 1_000_000_000n },
  { mint: mint(99_000_002), depositor: DEPOSITOR, amount: 2_000_000_000n },
  { mint: mint(99_000_002), depositor: owner(7), amount: 3_000_000_000n },
];
const WALLETS = SALES.map(({ owner: wallet }) => wallet);
const person = (tokenNumber: number, xHandle: string): KnownPerson => ({
  tokenNumber,
  xHandle,
  benchHandle: null,
  name: null,
  avatarUrl: null,
  relation: "published",
});
const PEOPLE = [person(7, "lena"), person(99_000_001, "benchtest")];

const realLaunchChain = { ...(await import("./launch-chain")) };
const realTraderNumbers = { ...(await import("./trader-numbers")) };
const realPeopleHandlers = { ...(await import("./people-handlers")) };
const realTrialFilter = { ...(await import("./trial-filter")) };

/** How often each stand-in was asked. */
const asked = { sales: 0, deposits: 0, numbers: 0, people: 0, readings: 0 };
/** The profiles each reading of their connections was asked for. */
const connectionsFor: number[][] = [];
/** The filter the copy of market-runtime.ts under test is given as the server's. */
let filter: TrialFilter = realTrialFilter.createTrialFilter(true);

mock.module("./launch-chain", () => ({
  ...realLaunchChain,
  // The list takes longer than the deposits: a ranking's deposits must
  // wait for it all the same.
  listSales: async () => {
    asked.sales += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return SALES;
  },
  listDeposits: async () => {
    asked.deposits += 1;
    return DEPOSITS;
  },
}));
mock.module("./trader-numbers", () => ({
  ...realTraderNumbers,
  // The chain and the database agree on every owner's number.
  createTraderNumbers: () => {
    asked.readings += 1;
    return {
      numbers: async (wallets: readonly Address[]) => {
        asked.numbers += 1;
        const numbers = new Map<Address, number>();
        for (const { owner: wallet, number } of SALES)
          if (wallets.includes(wallet)) numbers.set(wallet, number);
        return numbers;
      },
    };
  },
}));
mock.module("./people-handlers", () => ({
  ...realPeopleHandlers,
  readPublicPeople: async () => {
    asked.people += 1;
    return PEOPLE;
  },
  // Each profile it is asked about is connected to TT 7's owner.
  readPublicConnections: async (people: readonly KnownPerson[]) => {
    connectionsFor.push(people.map((person) => person.tokenNumber));
    return { "7": people.map((person) => person.tokenNumber) };
  },
}));
mock.module("./trial-filter", () => ({
  ...realTrialFilter,
  serverTrialFilter: () => filter,
}));
afterAll(() => {
  mock.module("./launch-chain", () => realLaunchChain);
  mock.module("./trader-numbers", () => realTraderNumbers);
  mock.module("./people-handlers", () => realPeopleHandlers);
  mock.module("./trial-filter", () => realTrialFilter);
});

/** A copy of market-runtime.ts of its own, with `hidden` as the server's filter says it. */
async function runtimeWith(hidden: boolean, tag: string) {
  filter = realTrialFilter.createTrialFilter(hidden);
  const specifier = `./market-runtime?trial-tokens-${tag}`;
  return (await import(specifier)) as typeof import("./market-runtime");
}

/** Nothing here may reach a node: every answer comes from the stand-ins. */
async function withoutFetch<T>(run: () => Promise<T>): Promise<T> {
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => {
    throw new Error("The market fetched something");
  }) as unknown as typeof fetch);
  try {
    const result = await run();
    expect(fetchSpy).not.toHaveBeenCalled();
    return result;
  } finally {
    fetchSpy.mockRestore();
  }
}

describe("Bench's trial tokens in this server's lists", () => {
  test("hidden: a ranking's deposits, asked before anything else, wait for the list and come without the trial sales'", async () => {
    const runtime = await runtimeWith(true, "deposits-first");
    await withoutFetch(async () => {
      const before = { ...asked };
      const deposits = await runtime.serverLeaderboardSources().deposits();
      expect(deposits).toEqual([DEPOSITS[0]]);
      // One read of each: the list wasn't read a second time for the deposits.
      expect(asked.sales - before.sales).toBe(1);
      expect(asked.deposits - before.deposits).toBe(1);
    });
  });

  test("hidden: the list of owners, a sale by its number, wallets' numbers in every list that shows them, and the public profiles", async () => {
    const runtime = await runtimeWith(true, "hidden");
    await withoutFetch(async () => {
      const readings = asked.readings;
      const sources = runtime.serverLeaderboardSources();
      // Live or in its sale: a trial token's owner isn't on the list.
      expect([...((await sources.owners()) ?? [])]).toEqual([
        [owner(7), 7],
        [owner(31), 31],
      ]);
      expect(await sources.deposits()).toEqual([DEPOSITS[0]]);

      // A sale's page: the member's is there, the trial token's is nobody's.
      const participants = runtime.marketParticipantsDependencies();
      expect(await participants.listedSale("31")).toEqual({
        number: 31,
        mint: mint(31),
      });
      expect(await participants.listedSale("99000002")).toBeNull();
      expect(await participants.listedSale("99000001")).toBeNull();

      // A wallet's number: the sales' reading (a sale's participants, an
      // owner's holders, the leaderboard) and the trades' own.
      const members: [Address, number][] = [
        [owner(7), 7],
        [owner(31), 31],
      ];
      expect([...(await sources.confirmedNumbers(WALLETS))]).toEqual(members);
      expect([...(await participants.partyNumbers(WALLETS))]).toEqual(members);
      expect([
        ...(await runtime.ownerHoldersDependencies().partyNumbers(WALLETS)),
      ]).toEqual(members);
      expect([
        ...(await runtime.marketTradesDependencies().traderNumbers(WALLETS)),
      ]).toEqual(members);
      // Two readings in all, the sales' and the trades', and both filtered.
      expect(asked.readings - readings).toBe(2);

      expect(await runtime.publicPeopleDependencies.people()).toEqual([
        PEOPLE[0],
      ]);
      // A hidden test account is in no token's row either: its connections
      // are read for the profiles that are shown, and for those alone.
      expect(await runtime.publicPeopleDependencies.connected?.()).toEqual({
        "7": [7],
      });
      expect(connectionsFor.at(-1)).toEqual([7]);
    });
  });

  test("shown, as while the trial runs: every one of those lists has the trial tokens like any token", async () => {
    const runtime = await runtimeWith(false, "shown");
    await withoutFetch(async () => {
      const sources = runtime.serverLeaderboardSources();
      const sorted = (rows: Iterable<readonly [string, number]>) =>
        [...rows].sort((a, b) => a[1] - b[1]);
      const all = sorted(
        SALES.map(({ owner: wallet, number }) => [wallet, number] as const)
      );
      expect(sorted((await sources.owners()) ?? [])).toEqual(all);
      expect(await sources.deposits()).toEqual(DEPOSITS);
      const participants = runtime.marketParticipantsDependencies();
      expect(await participants.listedSale("99000002")).toEqual({
        number: 99_000_002,
        mint: mint(99_000_002),
      });
      expect(sorted(await sources.confirmedNumbers(WALLETS))).toEqual(all);
      expect(
        sorted(await runtime.marketTradesDependencies().traderNumbers(WALLETS))
      ).toEqual(all);
      expect(await runtime.publicPeopleDependencies.people()).toEqual(PEOPLE);
      expect(await runtime.publicPeopleDependencies.connected?.()).toEqual({
        "7": [7, 99_000_001],
      });
    });
  });
});

describe("the server's one filter, from the setting (trial-filter.ts)", () => {
  test("on the tests' settings, which don't name the setting: hidden, and the same filter each time", () => {
    const first = realTrialFilter.serverTrialFilter();
    expect(first.hidden).toBe(true);
    expect(realTrialFilter.serverTrialFilter()).toBe(first);
  });

  test("a server started with the setting: shown with `1` alone, hidden with anything else", () => {
    const hiddenWith = (value: string | undefined) => {
      const env: Record<string, string | undefined> = { ...process.env };
      if (value === undefined) delete env.TRIAL_TOKENS_SHOWN;
      else env.TRIAL_TOKENS_SHOWN = value;
      const run = Bun.spawnSync(
        [
          process.execPath,
          "--conditions=react-server",
          "-e",
          'const { serverTrialFilter } = await import("./trial-filter.ts"); console.log(`hidden:${serverTrialFilter().hidden}`);',
        ],
        { cwd: import.meta.dir, env, stdout: "pipe", stderr: "pipe" }
      );
      return [run.exitCode, run.stdout.toString().trim()];
    };
    expect(hiddenWith("1")).toEqual([0, "hidden:false"]);
    for (const other of [undefined, "", "0", "true", "yes", "11", "on"])
      expect([other, ...hiddenWith(other)]).toEqual([other, 0, "hidden:true"]);
  });

  test("market-runtime.ts reads the chain's lists, wallets' numbers and the public profiles nowhere but behind the filter", () => {
    const source = readFileSync(
      path.join(import.meta.dir, "market-runtime.ts"),
      "utf8"
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+/g, " ");
    // One use of each reader, the filtered one tested above.
    // (`listSales()` with nothing in it is the snapshot's own dependency.)
    expect(source.match(/[^.\w]listSales\([^)]/g)).toHaveLength(1);
    expect(source.match(/\blistDeposits\(/g)).toHaveLength(1);
    expect(source.match(/\breadPublicPeople\(/g)).toHaveLength(1);
    expect(source.match(/\breadPublicConnections\(/g)).toHaveLength(1);
    expect(source.match(/\bcreateTraderNumbers\(/g)).toHaveLength(2);
    expect(
      source.match(/withoutTrialNumbers\( createTraderNumbers\(/g)
    ).toHaveLength(2);
  });
});
