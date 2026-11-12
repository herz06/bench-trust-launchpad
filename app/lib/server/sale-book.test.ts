import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getBase58Encoder, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  SalePhase,
} from "../../generated/bench";
import type { PacedSender } from "./chain-history";
import {
  createSaleBook,
  createSaleRpc,
  participantsOf,
  SALE_FIGURES_REFRESH_MS,
  SALE_PARTICIPANTS_KEPT,
  SALE_PARTICIPANTS_REFRESH_MS,
  SALE_READ_TIMEOUT_MS,
  SALE_STALE_MS,
  SALE_TEMPLATE_REFRESH_MS,
  SALE_TEMPLATE_RETRY_MS,
  SALE_TEMPLATE_STALE_MS,
  SALE_TOKENS_KEPT,
  type BookedSale,
  type SaleReading,
  type SaleRpc,
  type SaleState,
  type SaleTicket,
} from "./sale-book";
import {
  addressOf,
  M0,
  saleMint,
  saleOwner,
  SOL,
  writeSale,
  writeSettings,
  writeTicket,
} from "./test-market";
import { createFakeChain, type FakeChain } from "./test-token-chain";
import type { ChainAccount } from "./token-chain";

/** What the book wrote to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
    // Nothing is written anywhere else.
    ...(["log", "info", "warn", "debug"] as const).map((level) =>
      spyOn(console, level).mockImplementation(() => {
        throw new Error(`The book wrote to console.${level}`);
      })
    ),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  // Whatever a test did: every line is one of the three codes, and none names the RPC.
  for (const line of errors)
    expect(line).toMatch(
      /^\[market\] (sale|participants|template): unreadable$/
    );
});

/** Where the tests' clock starts: a whole second, in milliseconds. */
const START = 1_762_810_830_000;

/** Token `number` as the server's list names it. */
const listed = (number: number): BookedSale => ({
  number,
  mint: saleMint(number),
  owner: saleOwner(number),
});

/** The nth depositor's wallet, and the nth ticket's address. */
const wallet = (n: number) => addressOf(7, n);
const ticketAddress = (n: number) => addressOf(8, n);
const ticket = (n: number, amount: bigint): SaleTicket => ({
  address: ticketAddress(n),
  depositor: wallet(n),
  amount,
});

/** Lets whatever is under way get as far as it can. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

/**
 * A book over a chain a test fills, which writes down what it was asked,
 * and a clock that only moves when a test moves it.
 */
function world(options: { readTimeoutMs?: number } = {}) {
  const state = {
    time: START,
    /** The token states, by their owner's wallet. */
    states: new Map<Address, SaleState>(),
    /** The tickets that hold a deposit, by mint. */
    tickets: new Map<Address, SaleTicket[]>(),
    /** The template's starting market cap; null while none is set. */
    template: M0 as bigint | null,
    asked: {
      states: [] as Address[],
      tickets: [] as Address[],
      template: 0,
    },
    /** What each tickets read was given to tell whether its time is up. */
    readings: [] as SaleReading[],
    fails: false,
    /** No request is answered before this is. */
    held: null as Promise<void> | null,
  };
  const answer = async <T>(value: () => T): Promise<T> => {
    if (state.held) await state.held;
    if (state.fails) throw new Error(`fetch failed: ${SECRET_RPC_URL}`);
    return value();
  };
  const rpc: SaleRpc = {
    tokenState(owner) {
      state.asked.states.push(owner);
      return answer(() => state.states.get(owner) ?? null);
    },
    tickets(mint, reading) {
      state.asked.tickets.push(mint);
      state.readings.push(reading);
      return answer(() => state.tickets.get(mint) ?? []);
    },
    startingMarketCap() {
      state.asked.template += 1;
      return answer(() => state.template);
    },
  };
  const book = createSaleBook({
    rpc,
    now: () => state.time,
    readTimeoutMs: options.readTimeoutMs,
  });
  /** Token `number`'s sale on the chain, with these figures. */
  const sell = (number: number, figures: Partial<SaleState> = {}) => {
    const sale = listed(number);
    state.states.set(sale.owner, {
      mint: sale.mint,
      number,
      phase: SalePhase.Open,
      closedAt: 0n,
      presaleTotal: 2n * SOL,
      depositors: 3,
      ...figures,
    });
    return sale;
  };
  /** Holds every answer until the function it returns is called. */
  const hold = () => {
    let release!: () => void;
    state.held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return () => {
      state.held = null;
      release();
    };
  };
  return { state, book, sell, hold };
}

describe("the limits", () => {
  test("a sale's figures every 5 seconds at most, its participants every 10, the template once a minute; a failed read's last for a minute; 10 seconds for a read; 100 participants of 200 tokens", () => {
    expect(SALE_FIGURES_REFRESH_MS).toBe(5_000);
    expect(SALE_PARTICIPANTS_REFRESH_MS).toBe(10_000);
    expect(SALE_TEMPLATE_REFRESH_MS).toBe(60_000);
    expect(SALE_TEMPLATE_RETRY_MS).toBe(5_000);
    expect(SALE_STALE_MS).toBe(60_000);
    expect(SALE_TEMPLATE_STALE_MS).toBe(600_000);
    expect(SALE_READ_TIMEOUT_MS).toBe(10_000);
    expect(SALE_TOKENS_KEPT).toBe(200);
    expect(SALE_PARTICIPANTS_KEPT).toBe(100);
  });
});

// ---------------------------------------------------------------- a sale's figures

describe("a sale's figures", () => {
  test("what the token's state says of its sale, with the time the read began, and nothing else of the state", async () => {
    const w = world();
    const open = w.sell(31);
    const closed = w.sell(32, {
      phase: SalePhase.Closed,
      closedAt: 1_762_800_000n,
      presaleTotal: 12_345_678_901n,
      depositors: 7,
    });
    expect(await w.book.figures(open)).toEqual({
      phase: SalePhase.Open,
      closedAt: 0n,
      presaleTotal: 2n * SOL,
      depositors: 3,
      readAt: START / 1000,
      stale: false,
    });
    expect(await w.book.figures(closed)).toEqual({
      phase: SalePhase.Closed,
      closedAt: 1_762_800_000n,
      presaleTotal: 12_345_678_901n,
      depositors: 7,
      readAt: START / 1000,
      stale: false,
    });
    // Each asked of the chain by the wallet the list names as its owner.
    expect(w.state.asked.states).toEqual([open.owner, closed.owner]);
    // Neither the owner nor the mint is among the figures.
    const text = JSON.stringify(await w.book.figures(open), (_, value) =>
      typeof value === "bigint" ? value.toString() : value
    );
    expect(text).not.toContain(open.owner);
    expect(text).not.toContain(open.mint);
    expect(errors).toEqual([]);
  });

  test("read at most every 5 seconds per token, however many ask: a flood makes one read", async () => {
    const w = world();
    const sale = w.sell(31);
    // Nothing is read until somebody asks.
    expect(w.state.asked.states).toEqual([]);
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, () => w.book.figures(sale))
    );
    for (const answer of answers) expect(answer?.presaleTotal).toBe(2n * SOL);
    expect(w.state.asked.states).toHaveLength(1);

    // A deposit lands: it shows with the next read, not before.
    w.sell(31, { presaleTotal: 5n * SOL, depositors: 4 });
    w.state.time = START + SALE_FIGURES_REFRESH_MS - 1;
    for (let i = 0; i < 1_000; i++)
      expect((await w.book.figures(sale))?.presaleTotal).toBe(2n * SOL);
    expect(w.state.asked.states).toHaveLength(1);
    w.state.time = START + SALE_FIGURES_REFRESH_MS;
    expect(await w.book.figures(sale)).toMatchObject({
      presaleTotal: 5n * SOL,
      depositors: 4,
      readAt: (START + SALE_FIGURES_REFRESH_MS) / 1000,
      stale: false,
    });
    expect(w.state.asked.states).toHaveLength(2);

    // Another token is another read, with its own five seconds.
    const other = w.sell(32);
    await w.book.figures(other);
    await w.book.figures(other);
    await w.book.figures(sale);
    expect(w.state.asked.states).toEqual([sale.owner, sale.owner, other.owner]);
  });

  test("one read at a time: those who ask meanwhile wait for it and share it", async () => {
    const w = world();
    const sale = w.sell(31);
    const release = w.hold();
    const asked = Array.from({ length: 50 }, () => w.book.figures(sale));
    // Later visitors, while the same read is still under way.
    w.state.time = START + 8_000;
    asked.push(w.book.figures(sale), w.book.figures(sale));
    await settle();
    expect(w.state.asked.states).toHaveLength(1);
    release();
    const answers = await Promise.all(asked);
    for (const answer of answers)
      expect(answer).toMatchObject({ depositors: 3, readAt: START / 1000 });
    expect(w.state.asked.states).toHaveLength(1);
  });

  test("a read that fails: the last figures for a minute from when their own read began, then nothing; one line per failed read, never its text", async () => {
    const w = world();
    const sale = w.sell(31);
    const good = await w.book.figures(sale);
    expect(good?.stale).toBe(false);

    w.state.fails = true;
    w.state.time = START + 5_000;
    expect(await w.book.figures(sale)).toEqual({ ...good!, stale: true });
    expect(errors).toEqual(["[market] sale: unreadable"]);
    // A node that is down isn't asked again by every visitor.
    for (let i = 0; i < 100; i++) await w.book.figures(sale);
    expect(w.state.asked.states).toHaveLength(2);
    expect(errors).toHaveLength(1);

    w.state.time = START + SALE_STALE_MS - 1;
    expect(await w.book.figures(sale)).toEqual({ ...good!, stale: true });
    w.state.time = START + SALE_STALE_MS;
    expect(await w.book.figures(sale)).toBeNull();
    w.state.time = START + 10 * SALE_STALE_MS;
    expect(await w.book.figures(sale)).toBeNull();
    expect(errors.join("\n")).not.toContain("api-key");
    expect(errors.join("\n")).not.toContain("rpc.example.com");

    // The chain is back.
    w.state.fails = false;
    w.state.time += SALE_FIGURES_REFRESH_MS;
    expect(await w.book.figures(sale)).toMatchObject({
      depositors: 3,
      stale: false,
    });
  });

  test("a sale that could never be read has nothing to serve, and is tried again five seconds later", async () => {
    const w = world();
    const sale = w.sell(31);
    w.state.fails = true;
    expect(await w.book.figures(sale)).toBeNull();
    w.state.time = START + 4_999;
    expect(await w.book.figures(sale)).toBeNull();
    expect(w.state.asked.states).toHaveLength(1);
    w.state.fails = false;
    w.state.time = START + 5_000;
    expect((await w.book.figures(sale))?.depositors).toBe(3);
    expect(errors).toEqual(["[market] sale: unreadable"]);
  });

  test("a wallet without a token state, or with another token's, is no reading of the sale", async () => {
    const w = world();
    const sale = listed(31);
    // The list names a token the chain doesn't have there.
    expect(await w.book.figures(sale)).toBeNull();
    // The wallet's state is of another mint, or carries another number.
    for (const wrong of [{ mint: saleMint(32) }, { number: 32 }]) {
      w.sell(31, wrong);
      w.state.time += SALE_FIGURES_REFRESH_MS;
      expect(await w.book.figures(sale)).toBeNull();
    }
    expect(errors).toEqual(Array(3).fill("[market] sale: unreadable"));
    // The token's own state, at last.
    w.sell(31);
    w.state.time += SALE_FIGURES_REFRESH_MS;
    expect((await w.book.figures(sale))?.presaleTotal).toBe(2n * SOL);
  });

  test("a read gets its time: past it nobody waits, no second read begins while its request is out, and what it still brings is kept", async () => {
    const w = world({ readTimeoutMs: 30 });
    const sale = w.sell(31);
    const release = w.hold();
    const started = Date.now();
    expect(await w.book.figures(sale)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(errors).toEqual(["[market] sale: unreadable"]);

    // Long past its five seconds, the node still hasn't answered: whoever
    // asks is answered at once, and the token's one request stays the one.
    w.state.time = START + 30_000;
    for (let i = 0; i < 100; i++) expect(await w.book.figures(sale)).toBeNull();
    expect(w.state.asked.states).toHaveLength(1);
    expect(errors).toHaveLength(1);

    // The node answers after all. The next read fails: the figures that
    // came late stand in, with the time their own read began.
    release();
    await settle();
    w.state.fails = true;
    expect(await w.book.figures(sale)).toMatchObject({
      presaleTotal: 2n * SOL,
      readAt: START / 1000,
      stale: true,
    });
    expect(w.state.asked.states).toHaveLength(2);
    expect(errors).toHaveLength(2);
    // And they are a minute's worth from that time, like any others.
    w.state.time = START + SALE_STALE_MS;
    expect(await w.book.figures(sale)).toBeNull();
  });

  test("a read that fails after its time is up is one failed read, logged once", async () => {
    const w = world({ readTimeoutMs: 30 });
    const sale = w.sell(31);
    const release = w.hold();
    expect(await w.book.figures(sale)).toBeNull();
    w.state.fails = true;
    release();
    await settle();
    expect(errors).toEqual(["[market] sale: unreadable"]);
    // It has ended: five seconds after it began, the next may.
    w.state.fails = false;
    w.state.time = START + SALE_FIGURES_REFRESH_MS;
    expect((await w.book.figures(sale))?.depositors).toBe(3);
    expect(w.state.asked.states).toHaveLength(2);
  });

  test("a clock that was set back neither stops the reads nor keeps old figures alive", async () => {
    const w = world();
    const sale = w.sell(31);
    await w.book.figures(sale);
    w.state.time = START - 3_600_000;
    w.sell(31, { presaleTotal: 9n * SOL });
    expect((await w.book.figures(sale))?.presaleTotal).toBe(9n * SOL);
    expect(w.state.asked.states).toHaveLength(2);
    // Figures from "later" than now don't stand in for a failed read.
    w.state.fails = true;
    w.state.time = START - 7_200_000;
    expect(await w.book.figures(sale)).toBeNull();
  });
});

// ---------------------------------------------------------------- how many tokens are kept

describe("the tokens the book keeps", () => {
  test("200 at the most: beyond that the one asked for longest ago goes, and is read anew", async () => {
    const w = world();
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 2 }, (_, at) =>
      w.sell(at + 1)
    );
    for (const sale of sales.slice(0, SALE_TOKENS_KEPT))
      await w.book.figures(sale);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT);
    // All 200 are kept: asked again, none is read.
    for (const sale of sales.slice(0, SALE_TOKENS_KEPT))
      await w.book.figures(sale);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT);

    // The first is asked for again: now the second is the one asked for
    // longest ago, and the 201st token takes its place.
    await w.book.figures(sales[0]);
    await w.book.figures(sales[SALE_TOKENS_KEPT]);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT + 1);
    await w.book.figures(sales[0]);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT + 1);
    // The second is read anew, within its five seconds, and the third goes.
    await w.book.figures(sales[1]);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT + 2);
    expect(w.state.asked.states.at(-1)).toBe(sales[1].owner);
    await w.book.figures(sales[2]);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT + 3);
    // The others stayed.
    for (const sale of sales.slice(4, SALE_TOKENS_KEPT))
      await w.book.figures(sale);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT + 3);
  });

  test("a token that is being read never goes: with all 200 being read, one more gets nothing and sets off no read", async () => {
    const w = world();
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 1 }, (_, at) =>
      w.sell(at + 1)
    );
    const release = w.hold();
    const waiting = sales
      .slice(0, SALE_TOKENS_KEPT)
      .map((sale) => w.book.figures(sale));
    await settle();
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT);
    // However often the 201st is asked for: nothing, at once.
    for (let i = 0; i < 50; i++)
      expect(await w.book.figures(sales[SALE_TOKENS_KEPT])).toBeNull();
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT);

    release();
    for (const answer of await Promise.all(waiting))
      expect(answer?.depositors).toBe(3);
    // Their reads have ended: now there is room.
    expect((await w.book.figures(sales[SALE_TOKENS_KEPT]))?.depositors).toBe(3);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT + 1);
    expect(errors).toEqual([]);
  });

  test("a token whose read is past its time but still out isn't given up for another either", async () => {
    const w = world({ readTimeoutMs: 20 });
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 1 }, (_, at) =>
      w.sell(at + 1)
    );
    const release = w.hold();
    await Promise.all(
      sales.slice(0, SALE_TOKENS_KEPT).map((sale) => w.book.figures(sale))
    );
    // Every read has failed for those who waited, and every request is
    // still with the node: the line holds 200, and takes no 201st.
    expect(await w.book.figures(sales[SALE_TOKENS_KEPT])).toBeNull();
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT);
    release();
    await settle();
    expect((await w.book.figures(sales[SALE_TOKENS_KEPT]))?.depositors).toBe(3);
    errors.length = 0;
  });

  test("the participants are kept by the same count, apart from the figures", async () => {
    const w = world();
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 1 }, (_, at) =>
      w.sell(at + 1)
    );
    for (const sale of sales) await w.book.participants(sale);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 1);
    // The first went for the 201st; the 201st and the second are kept.
    await w.book.participants(sales[SALE_TOKENS_KEPT]);
    await w.book.participants(sales[1]);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 1);
    await w.book.participants(sales[0]);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 2);
    // None of it asked for a token's state, or used up the figures' places.
    expect(w.state.asked.states).toEqual([]);
    for (const sale of sales.slice(0, SALE_TOKENS_KEPT))
      await w.book.figures(sale);
    for (const sale of sales.slice(0, SALE_TOKENS_KEPT))
      await w.book.figures(sale);
    expect(w.state.asked.states).toHaveLength(SALE_TOKENS_KEPT);
  });
});

// ---------------------------------------------------------------- a sale's participants

describe("participants from tickets", () => {
  test("the largest deposit first; tickets that hold the same, in the order of their addresses", () => {
    // Three tickets hold 1 SOL each: in the order of their addresses as text.
    const tied = [3, 4, 5].sort((a, b) =>
      ticketAddress(a) < ticketAddress(b) ? -1 : 1
    );
    expect(
      participantsOf([
        ticket(4, SOL),
        ticket(1, 3n * SOL),
        ticket(3, SOL),
        ticket(2, 10n * SOL),
        ticket(5, SOL),
      ])
    ).toEqual({
      participants: [
        { wallet: wallet(2), lamports: 10n * SOL },
        { wallet: wallet(1), lamports: 3n * SOL },
        ...tied.map((n) => ({ wallet: wallet(n), lamports: SOL })),
      ],
      total: 5,
    });
    // By the ticket's address, not by the wallet's, and whatever order the
    // tickets came in: the ticket that sorts first belongs to the wallet
    // that sorts last.
    const [firstTicket, lastTicket] = [
      ticketAddress(1),
      ticketAddress(2),
    ].sort();
    const [firstWallet, lastWallet] = [wallet(8), wallet(9)].sort();
    const crossed = [
      { address: lastTicket, depositor: firstWallet, amount: SOL },
      { address: firstTicket, depositor: lastWallet, amount: SOL },
    ];
    for (const tickets of [crossed, [...crossed].reverse()])
      expect(
        participantsOf(tickets).participants.map((one) => one.wallet)
      ).toEqual([lastWallet, firstWallet]);
    // Amounts are compared as the whole numbers they are.
    expect(
      participantsOf([
        ticket(1, (1n << 63n) + 1n),
        ticket(2, 1n << 63n),
        ticket(3, (1n << 63n) + 2n),
      ]).participants.map((one) => one.wallet)
    ).toEqual([wallet(3), wallet(1), wallet(2)]);
  });

  test("a ticket that holds nothing is no participant; none is an empty list", () => {
    expect(participantsOf([])).toEqual({ participants: [], total: 0 });
    expect(participantsOf([ticket(1, 0n), ticket(2, 5n)])).toEqual({
      participants: [{ wallet: wallet(2), lamports: 5n }],
      total: 1,
    });
  });

  test("100 at the most, the largest, with the count of all; the tickets given aren't changed", () => {
    const tickets = Array.from({ length: 250 }, (_, at) =>
      ticket(at + 1, BigInt(at + 1) * 1_000_000n)
    );
    const before = [...tickets];
    const { participants, total } = participantsOf(tickets);
    expect(total).toBe(250);
    expect(participants).toHaveLength(SALE_PARTICIPANTS_KEPT);
    expect(participants[0]).toEqual({
      wallet: wallet(250),
      lamports: 250_000_000n,
    });
    expect(participants.at(-1)).toEqual({
      wallet: wallet(151),
      lamports: 151_000_000n,
    });
    expect(tickets).toEqual(before);
    // Exactly a hundred are all of them.
    expect(participantsOf(tickets.slice(0, 100))).toMatchObject({ total: 100 });
    expect(participantsOf(tickets.slice(0, 100)).participants).toHaveLength(
      100
    );
  });
});

describe("a sale's participants", () => {
  test("the tickets of its mint, the largest first, with the time the read began", async () => {
    const w = world();
    const sale = w.sell(31);
    w.state.tickets.set(sale.mint, [
      ticket(1, SOL),
      ticket(2, 5n * SOL),
      ticket(3, 1_000_000n),
    ]);
    expect(await w.book.participants(sale)).toEqual({
      participants: [
        { wallet: wallet(2), lamports: 5n * SOL },
        { wallet: wallet(1), lamports: SOL },
        { wallet: wallet(3), lamports: 1_000_000n },
      ],
      total: 3,
      readAt: START / 1000,
      stale: false,
    });
    // Asked for by the sale's mint: the owner plays no part in it.
    expect(w.state.asked.tickets).toEqual([sale.mint]);
    expect(w.state.asked.states).toEqual([]);
    // A sale nobody has deposited into: an empty list, not nothing.
    expect(await w.book.participants(w.sell(32))).toMatchObject({
      participants: [],
      total: 0,
    });
  });

  test("read at most every 10 seconds per token, however many ask: a flood makes one read", async () => {
    const w = world();
    const sale = w.sell(31);
    w.state.tickets.set(sale.mint, [ticket(1, SOL)]);
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, () => w.book.participants(sale))
    );
    for (const answer of answers) expect(answer?.total).toBe(1);
    expect(w.state.asked.tickets).toHaveLength(1);

    // Another deposit: listed with the next read.
    w.state.tickets.set(sale.mint, [ticket(1, SOL), ticket(2, SOL)]);
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS - 1;
    for (let i = 0; i < 100; i++)
      expect((await w.book.participants(sale))?.total).toBe(1);
    expect(w.state.asked.tickets).toHaveLength(1);
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    expect(await w.book.participants(sale)).toMatchObject({
      total: 2,
      readAt: (START + SALE_PARTICIPANTS_REFRESH_MS) / 1000,
    });
    expect(w.state.asked.tickets).toHaveLength(2);
    // The figures' five seconds aren't the participants'.
    expect(SALE_PARTICIPANTS_REFRESH_MS).toBeGreaterThan(
      SALE_FIGURES_REFRESH_MS
    );
  });

  test("a read that fails: the last list for a minute, then nothing; logged once per read as its own code", async () => {
    const w = world();
    const sale = w.sell(31);
    w.state.tickets.set(sale.mint, [ticket(1, SOL)]);
    const good = await w.book.participants(sale);
    w.state.fails = true;
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    expect(await w.book.participants(sale)).toEqual({ ...good!, stale: true });
    for (let i = 0; i < 50; i++) await w.book.participants(sale);
    expect(errors).toEqual(["[market] participants: unreadable"]);
    w.state.time = START + SALE_STALE_MS - 1;
    expect((await w.book.participants(sale))?.stale).toBe(true);
    w.state.time = START + SALE_STALE_MS;
    expect(await w.book.participants(sale)).toBeNull();
    expect(errors.join("\n")).not.toContain("api-key");
  });

  test("a read whose time is up is told so, and asks for nothing more", async () => {
    const w = world({ readTimeoutMs: 30 });
    const sale = w.sell(31);
    const release = w.hold();
    expect(await w.book.participants(sale)).toBeNull();
    expect(errors).toEqual(["[market] participants: unreadable"]);
    // What the read's requests see: its time is up.
    expect(w.state.readings).toHaveLength(1);
    expect(w.state.readings[0].late()).toBe(true);
    release();
    await settle();
    // A read within its time isn't late.
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    await w.book.participants(sale);
    expect(w.state.readings).toHaveLength(2);
    expect(w.state.readings[1].late()).toBe(false);
  });
});

// ---------------------------------------------------------------- the template

describe("the template's starting market cap", () => {
  test("read at most once a minute, however many ask", async () => {
    const w = world();
    expect(w.state.asked.template).toBe(0);
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, () => w.book.startingMarketCap())
    );
    for (const answer of answers) expect(answer).toBe(M0);
    expect(w.state.asked.template).toBe(1);

    // The admin sets another template: it shows a minute after the last read.
    w.state.template = 1_000n * SOL;
    w.state.time = START + SALE_TEMPLATE_REFRESH_MS - 1;
    expect(await w.book.startingMarketCap()).toBe(M0);
    expect(w.state.asked.template).toBe(1);
    w.state.time = START + SALE_TEMPLATE_REFRESH_MS;
    expect(await w.book.startingMarketCap()).toBe(1_000n * SOL);
    expect(w.state.asked.template).toBe(2);
  });

  test("settings without a template: none, which is a reading like any other", async () => {
    const w = world();
    w.state.template = null;
    for (let i = 0; i < 100; i++)
      expect(await w.book.startingMarketCap()).toBeNull();
    // Not a failure: read once a minute, and nothing to log.
    expect(w.state.asked.template).toBe(1);
    expect(errors).toEqual([]);
    w.state.template = M0;
    w.state.time = START + SALE_TEMPLATE_REFRESH_MS;
    expect(await w.book.startingMarketCap()).toBe(M0);
  });

  test("a read that fails: the last one for ten minutes, read again a minute later; with nothing to serve, five seconds later", async () => {
    const w = world();
    // Never read yet: nothing, and tried again after five seconds.
    w.state.fails = true;
    expect(await w.book.startingMarketCap()).toBeNull();
    w.state.time = START + SALE_TEMPLATE_RETRY_MS - 1;
    expect(await w.book.startingMarketCap()).toBeNull();
    expect(w.state.asked.template).toBe(1);
    w.state.fails = false;
    w.state.time = START + SALE_TEMPLATE_RETRY_MS;
    expect(await w.book.startingMarketCap()).toBe(M0);
    expect(w.state.asked.template).toBe(2);
    const read = w.state.time;

    // It can't be read again: the last one stands in, and the node is
    // asked once a minute, not every five seconds.
    w.state.fails = true;
    w.state.time = read + SALE_TEMPLATE_REFRESH_MS;
    expect(await w.book.startingMarketCap()).toBe(M0);
    expect(w.state.asked.template).toBe(3);
    w.state.time = read + SALE_TEMPLATE_REFRESH_MS + 30_000;
    expect(await w.book.startingMarketCap()).toBe(M0);
    expect(w.state.asked.template).toBe(3);
    w.state.time = read + SALE_TEMPLATE_STALE_MS - 1;
    expect(await w.book.startingMarketCap()).toBe(M0);
    w.state.time = read + SALE_TEMPLATE_STALE_MS;
    expect(await w.book.startingMarketCap()).toBeNull();
    for (const line of errors)
      expect(line).toBe("[market] template: unreadable");
    expect(errors.length).toBeGreaterThan(1);
  });

  test("the three kinds of read don't stand in each other's way", async () => {
    const w = world();
    const sale = w.sell(31);
    const release = w.hold();
    const all = [
      w.book.figures(sale),
      w.book.participants(sale),
      w.book.startingMarketCap(),
    ];
    await settle();
    // Each is under way, none waited for another to begin.
    expect(w.state.asked).toEqual({
      states: [sale.owner],
      tickets: [sale.mint],
      template: 1,
    });
    release();
    const [figures, participants, template] = await Promise.all(all);
    expect(figures).not.toBeNull();
    expect(participants).not.toBeNull();
    expect(template).toBe(M0);
  });
});

// ---------------------------------------------------------------- the requests

type RpcCall = {
  method: string;
  params: [
    unknown,
    {
      commitment?: string;
      encoding?: string;
      dataSlice?: { offset: number; length: number };
      filters?: RpcFilter[];
    }?,
  ];
};
type RpcFilter =
  { dataSize: number } | { memcmp: { offset: number; bytes: string } };

/**
 * A node behind `fetch`, answering from `chain`'s accounts the way a node
 * does: nothing leaves the process, and a request to anywhere but the
 * server's RPC fails the test.
 */
function fakeNode(chain: FakeChain) {
  const calls: RpcCall[] = [];
  const state = { down: false };
  const json = (account: ChainAccount, data: Uint8Array = account.data) => ({
    data: [Buffer.from(data).toString("base64"), "base64"],
    executable: account.executable,
    lamports: Number(account.lamports),
    owner: account.owner,
    rentEpoch: 0,
    space: account.data.length,
  });
  const matches = (filter: RpcFilter, data: Uint8Array) => {
    if ("dataSize" in filter) return data.length === filter.dataSize;
    const { offset, bytes } = filter.memcmp;
    return getBase58Encoder()
      .encode(bytes)
      .every((byte, i) => data[offset + i] === byte);
  };
  const answer = ({ method, params }: RpcCall) => {
    const [first, config] = params;
    if (method === "getAccountInfo") {
      const account = chain.accounts.get(first as Address);
      return { context: { slot: 1 }, value: account ? json(account) : null };
    }
    if (method === "getMultipleAccounts")
      return {
        context: { slot: 1 },
        value: (first as Address[]).map((wanted) => {
          const account = chain.accounts.get(wanted);
          return account ? json(account) : null;
        }),
      };
    if (method === "getProgramAccounts") {
      const slice = config?.dataSlice;
      return [...chain.accounts.values()]
        .filter(
          (account) =>
            account.owner === first &&
            (config?.filters ?? []).every((filter) =>
              matches(filter, account.data)
            )
        )
        .map((account) => ({
          pubkey: account.address,
          account: json(
            account,
            slice
              ? account.data.subarray(slice.offset, slice.offset + slice.length)
              : account.data
          ),
        }));
    }
    throw new Error(`The book asked the node for ${method}`);
  };
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== SECRET_RPC_URL)
      throw new Error("A request left for somewhere else");
    const call = JSON.parse(String(init?.body)) as RpcCall & { id: unknown };
    calls.push({ method: call.method, params: call.params });
    if (state.down) throw new TypeError(`fetch failed: ${SECRET_RPC_URL}`);
    return new Response(
      JSON.stringify({ jsonrpc: "2.0", id: call.id, result: answer(call) }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
  return { impl, calls, state };
}

describe("the requests, on an RPC URL", () => {
  /** A chain, a node in front of it, and the requests through a sender that counts them. */
  async function node() {
    const chain = createFakeChain();
    const fake = fakeNode(chain);
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(fake.impl);
    spies.push(fetchSpy);
    const sent = { count: 0, signals: [] as AbortSignal[] };
    const send: PacedSender = (request) => {
      sent.count += 1;
      const controller = new AbortController();
      sent.signals.push(controller.signal);
      return request(controller.signal);
    };
    return { chain, fake, sent, rpc: createSaleRpc(SECRET_RPC_URL, send) };
  }

  test("a token's state: one request for the owner's own address, at confirmed", async () => {
    const { chain, fake, sent, rpc } = await node();
    const sale = await writeSale(chain, {
      number: 31,
      phase: SalePhase.Closed,
      presaleTotal: 3n * SOL,
      depositors: 2,
      closedAt: 1_762_800_000n,
    });
    expect(await rpc.tokenState(sale.owner)).toMatchObject({
      mint: sale.mint,
      number: 31,
      phase: SalePhase.Closed,
      closedAt: 1_762_800_000n,
      presaleTotal: 3n * SOL,
      depositors: 2,
    });
    expect(fake.calls).toEqual([
      {
        method: "getAccountInfo",
        params: [sale.state, { encoding: "base64", commitment: "confirmed" }],
      },
    ]);
    // A wallet without a token: none.
    expect(await rpc.tokenState(saleOwner(32))).toBeNull();
    // An account there that isn't the program's token state: none either.
    chain.set({ ...chain.accounts.get(sale.state)!, owner: addressOf(9, 9) });
    expect(await rpc.tokenState(sale.owner)).toBeNull();
    // Every request went out through the sender, with its signal.
    expect(sent.count).toBe(3);
    expect(fake.calls).toHaveLength(3);
  });

  test("a state in a phase this client doesn't know can't be read: it is never taken for an open sale", async () => {
    const { chain, rpc } = await node();
    const sale = await writeSale(chain, { number: 31, phaseByte: 3 });
    await expect(rpc.tokenState(sale.owner)).rejects.toThrow();
    // Through the book: nothing to serve.
    const book = createSaleBook({ rpc });
    expect(await book.figures(sale)).toBeNull();
    expect(errors).toEqual(["[market] sale: unreadable"]);
  });

  test("the starting market cap: one request for the program's settings; none while they have no template", async () => {
    const { chain, fake, sent, rpc } = await node();
    // No settings at all.
    expect(await rpc.startingMarketCap()).toBeNull();
    const settings = await writeSettings(chain, { startingMarketCap: 0n });
    expect(settings).toBe((await findGlobalPda())[0]);
    expect(await rpc.startingMarketCap()).toBeNull();
    await writeSettings(chain);
    expect(await rpc.startingMarketCap()).toBe(M0);
    await writeSettings(chain, { startingMarketCap: SOL / 2n });
    expect(await rpc.startingMarketCap()).toBe(500_000_000n);
    expect(fake.calls).toEqual(
      Array(4).fill({
        method: "getAccountInfo",
        params: [settings, { encoding: "base64", commitment: "confirmed" }],
      })
    );
    expect(sent.count).toBe(4);
  });

  test("a sale's tickets: the search for its mint and the read of what it found, both through the sender", async () => {
    const { chain, fake, sent, rpc } = await node();
    const sale = await writeSale(chain, { number: 31 });
    const big = await writeTicket(chain, {
      mint: sale.mint,
      depositor: wallet(1),
      amount: 5n * SOL,
    });
    const small = await writeTicket(chain, {
      mint: sale.mint,
      depositor: wallet(2),
      amount: 1_000_000n,
    });
    // Taken back, and another sale's: neither is one of these.
    await writeTicket(chain, {
      mint: sale.mint,
      depositor: wallet(3),
      amount: 0n,
    });
    await writeTicket(chain, {
      mint: saleMint(32),
      depositor: wallet(1),
      amount: 9n * SOL,
    });
    const reading = { late: () => false };
    const tickets = await rpc.tickets(sale.mint, reading);
    expect(
      [...tickets].sort((a, b) => (a.address < b.address ? -1 : 1))
    ).toEqual(
      [
        { address: big, depositor: wallet(1), amount: 5n * SOL },
        { address: small, depositor: wallet(2), amount: 1_000_000n },
      ].sort((a, b) => (a.address < b.address ? -1 : 1))
    );
    expect(fake.calls.map((call) => call.method)).toEqual([
      "getProgramAccounts",
      "getMultipleAccounts",
    ]);
    expect(fake.calls[0].params[0]).toBe(BENCH_PROGRAM_ADDRESS);
    expect(fake.calls[0].params[1]).toMatchObject({ commitment: "confirmed" });
    expect(fake.calls[1].params[1]).toMatchObject({ commitment: "confirmed" });
    // Two requests, two turns in the line.
    expect(sent.count).toBe(2);
    // The book makes the participants of them.
    const book = createSaleBook({ rpc });
    expect(await book.participants(sale)).toMatchObject({
      participants: [
        { wallet: wallet(1), lamports: 5n * SOL },
        { wallet: wallet(2), lamports: 1_000_000n },
      ],
      total: 2,
    });
  });

  test("a tickets read whose time is up asks for nothing more: not the search, and not the read after it", async () => {
    const { chain, fake, sent, rpc } = await node();
    const sale = await writeSale(chain, { number: 31 });
    await writeTicket(chain, {
      mint: sale.mint,
      depositor: wallet(1),
      amount: SOL,
    });
    // Late before it began.
    await expect(rpc.tickets(sale.mint, { late: () => true })).rejects.toThrow(
      "The read's time is up"
    );
    expect(fake.calls).toEqual([]);
    expect(sent.count).toBe(0);
    // Late once its search has been answered: the read that would follow
    // isn't sent.
    await expect(
      rpc.tickets(sale.mint, { late: () => fake.calls.length > 0 })
    ).rejects.toThrow("The read's time is up");
    expect(fake.calls.map((call) => call.method)).toEqual([
      "getProgramAccounts",
    ]);
    expect(sent.count).toBe(1);
  });

  test("several accounts in one request, in the order asked, at confirmed", async () => {
    const { chain, fake, sent, rpc } = await node();
    const one = await writeSale(chain, { number: 31 });
    const other = await writeSale(chain, { number: 32 });
    const missing = addressOf(9, 1);
    const accounts = await rpc.accounts([other.state, missing, one.state]);
    expect(accounts.map((account) => account?.address ?? null)).toEqual([
      other.state,
      null,
      one.state,
    ]);
    expect(accounts[0]?.owner).toBe(BENCH_PROGRAM_ADDRESS);
    expect(accounts[2]?.data).toEqual(chain.accounts.get(one.state)!.data);
    expect(fake.calls).toEqual([
      {
        method: "getMultipleAccounts",
        params: [
          [other.state, missing, one.state],
          { encoding: "base64", commitment: "confirmed" },
        ],
      },
    ]);
    // Nothing to ask for: no request.
    expect(await rpc.accounts([])).toEqual([]);
    expect(sent.count).toBe(1);
  });

  test("another program's sales only when asked for that program", async () => {
    const OTHER = addressOf(9, 2);
    const chain = createFakeChain();
    const fake = fakeNode(chain);
    spies.push(spyOn(globalThis, "fetch").mockImplementation(fake.impl));
    const send: PacedSender = (request) =>
      request(new AbortController().signal);
    // The same token under Bench's program and under another: the other
    // has its own settings, state and tickets, at its own addresses.
    const own = await writeSale(chain, { number: 31, presaleTotal: SOL });
    const other = await writeSale(chain, {
      number: 31,
      presaleTotal: 7n * SOL,
      programAddress: OTHER,
    });
    expect(other.state).not.toBe(own.state);
    await writeSettings(chain);
    await writeSettings(chain, {
      startingMarketCap: 1_000n * SOL,
      programAddress: OTHER,
    });
    await writeTicket(chain, {
      mint: own.mint,
      depositor: wallet(1),
      amount: SOL,
    });
    await writeTicket(chain, {
      mint: own.mint,
      depositor: wallet(2),
      amount: 7n * SOL,
      programAddress: OTHER,
    });
    const reading = { late: () => false };

    const bench = createSaleRpc(SECRET_RPC_URL, send);
    expect((await bench.tokenState(own.owner))?.presaleTotal).toBe(SOL);
    expect(await bench.startingMarketCap()).toBe(M0);
    expect(
      (await bench.tickets(own.mint, reading)).map((one) => one.depositor)
    ).toEqual([wallet(1)]);

    const others = createSaleRpc(SECRET_RPC_URL, send, OTHER);
    expect((await others.tokenState(own.owner))?.presaleTotal).toBe(7n * SOL);
    expect(await others.startingMarketCap()).toBe(1_000n * SOL);
    expect(
      (await others.tickets(own.mint, reading)).map((one) => one.depositor)
    ).toEqual([wallet(2)]);
  });

  test("every request carries the sender's signal: a request the line gives up ends", async () => {
    const chain = createFakeChain();
    const sale = await writeSale(chain, { number: 31 });
    const seen: (AbortSignal | null | undefined)[] = [];
    spies.push(
      spyOn(globalThis, "fetch").mockImplementation(((
        _input: unknown,
        init?: RequestInit
      ) => {
        seen.push(init?.signal);
        // A node that never answers, until the request is given up.
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new Error("aborted"))
          );
        });
      }) as unknown as typeof fetch)
    );
    const controllers: AbortController[] = [];
    const rpc = createSaleRpc(SECRET_RPC_URL, (request) => {
      const controller = new AbortController();
      controllers.push(controller);
      return request(controller.signal);
    });
    const reads = [
      rpc.tokenState(sale.owner),
      rpc.startingMarketCap(),
      rpc.tickets(sale.mint, { late: () => false }),
      rpc.accounts([sale.state]),
    ].map((read) =>
      read.then(
        () => "answered",
        () => "given up"
      )
    );
    await settle();
    expect(seen).toHaveLength(4);
    for (const controller of controllers) controller.abort();
    expect(await Promise.all(reads)).toEqual(Array(4).fill("given up"));
  });

  test("a node that can't be reached: the book has nothing, and its log names no URL", async () => {
    const { chain, fake, rpc } = await node();
    const sale = await writeSale(chain, { number: 31 });
    fake.state.down = true;
    const book = createSaleBook({ rpc });
    expect(await book.figures(sale)).toBeNull();
    expect(await book.participants(sale)).toBeNull();
    expect(await book.startingMarketCap()).toBeNull();
    expect(errors.sort()).toEqual([
      "[market] participants: unreadable",
      "[market] sale: unreadable",
      "[market] template: unreadable",
    ]);
    expect(errors.join("\n")).not.toContain("api-key");
  });
});
