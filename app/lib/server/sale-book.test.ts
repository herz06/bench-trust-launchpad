import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { getBase58Encoder, type Address } from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  findDlmmSettingsPda,
  findGlobalPda,
  SalePhase,
} from "../../generated/bench";
import { tokensWaitingSeal } from "../chain/ticket-seal";
import type { PacedSender } from "./chain-history";
import {
  createSaleBook,
  createSaleRpc,
  participantsOf,
  readSalesFigures,
  SALE_FIGURES_REFRESH_MS,
  SALE_PARTICIPANTS_KEPT,
  SALE_PARTICIPANTS_READS_PER_SECOND,
  SALE_PARTICIPANTS_REFRESH_MS,
  SALE_READ_TIMEOUT_MS,
  SALE_STALE_MS,
  SALE_STATES_PER_READ,
  SALE_TEMPLATE_REFRESH_MS,
  SALE_TEMPLATE_RETRY_MS,
  SALE_TEMPLATE_STALE_MS,
  SALE_TOKENS_KEPT,
  type BookedSale,
  type SaleFigures,
  type SaleReading,
  type SaleRpc,
  type SaleTemplate,
  type SaleTicket,
} from "./sale-book";
import {
  addressOf,
  M0,
  saleMint,
  saleOwner,
  SOL,
  writeSale,
  writeTicket,
} from "./test-market";
import { RECORDED_M0, writeDlmmWorldSettings } from "./test-dlmm-market";
import { createFakeChain, type FakeChain } from "./test-token-chain";
import type { AccountReader, ChainAccount } from "./token-chain";

/** The launch template the fake RPC gives for a starting market cap, in pools of tick spacing 32. */
const templateOf = (startingMarketCap: bigint | null): SaleTemplate =>
  startingMarketCap === null
    ? { startingMarketCap: null }
    : { startingMarketCap, dlmmTickSpacing: 32 };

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
  // Whatever a test did: every line is one of the two codes, and none names the RPC.
  for (const line of errors)
    expect(line).toMatch(/^\[market\] (participants|template): unreadable$/);
});

/** Where the tests' clock starts: a whole second, in milliseconds. */
const START = 1_762_810_830_000;

/** Token `number` as the server's list names it. */
const listed = (number: number): BookedSale => ({
  number,
  mint: saleMint(number),
  owner: saleOwner(number),
});

/** A sale's figures as the server last read them: open, 2 SOL from three depositors, unless a test says otherwise. */
const figures = (more: Partial<SaleFigures> = {}): SaleFigures => ({
  phase: SalePhase.Open,
  closedAt: 0n,
  presaleTotal: 2n * SOL,
  depositors: 3,
  ...more,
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
    /** The tickets that hold a deposit, by mint. */
    tickets: new Map<Address, SaleTicket[]>(),
    /** The template's starting market cap; null while none is set. */
    template: M0 as bigint | null,
    asked: {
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
    tickets(mint, reading) {
      state.asked.tickets.push(mint);
      state.readings.push(reading);
      return answer(() => state.tickets.get(mint) ?? []);
    },
    launchTemplate() {
      state.asked.template += 1;
      return answer(() => templateOf(state.template));
    },
  };
  const book = createSaleBook({
    rpc,
    now: () => state.time,
    readTimeoutMs: options.readTimeoutMs,
  });
  /** Token `number`'s sale, with `n` tickets of 1 SOL each on the chain. */
  const sell = (number: number, n = 1) => {
    const sale = listed(number);
    state.tickets.set(
      sale.mint,
      Array.from({ length: n }, (_, at) => ticket(at + 1, SOL))
    );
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
  test("the figures every 5 seconds at most and for a minute after a failed read; a sale's participants every 10 seconds at most, one read a second over all sales; the template once a minute; 10 seconds for a read; 100 participants of 200 tokens; 100 token states a request", () => {
    expect(SALE_FIGURES_REFRESH_MS).toBe(5_000);
    expect(SALE_STALE_MS).toBe(60_000);
    expect(SALE_PARTICIPANTS_REFRESH_MS).toBe(10_000);
    expect(SALE_PARTICIPANTS_READS_PER_SECOND).toBe(1);
    expect(SALE_TEMPLATE_REFRESH_MS).toBe(60_000);
    expect(SALE_TEMPLATE_RETRY_MS).toBe(5_000);
    expect(SALE_TEMPLATE_STALE_MS).toBe(600_000);
    expect(SALE_READ_TIMEOUT_MS).toBe(10_000);
    expect(SALE_TOKENS_KEPT).toBe(200);
    expect(SALE_PARTICIPANTS_KEPT).toBe(100);
    expect(SALE_STATES_PER_READ).toBe(100);
  });
});

// ---------------------------------------------------------------- the sales' figures

describe("the sales' figures", () => {
  /** A reader over `chain` that writes down every request. */
  function counted(chain: FakeChain) {
    const requests: Address[][] = [];
    const reader: Pick<AccountReader, "getAccounts"> = {
      getAccounts: (addresses) => {
        requests.push([...addresses]);
        return chain.reader.getAccounts(addresses);
      },
    };
    return { reader, requests };
  }

  test("every sale's from its token state, where the program keeps it for the owner the list names: one request per hundred, by mint", async () => {
    const chain = createFakeChain();
    const sales: BookedSale[] = [];
    const states: Address[] = [];
    for (let number = 1; number <= 2 * SALE_STATES_PER_READ + 1; number++) {
      const written = await writeSale(chain, {
        number,
        presaleTotal: BigInt(number) * 1_000_000n,
        depositors: number,
      });
      sales.push(listed(number));
      states.push(written.state);
    }
    const { reader, requests } = counted(chain);
    const read = await readSalesFigures(reader, sales);
    // 100, 100 and 1, in the list's order, each the owner's own state.
    expect(requests.map((one) => one.length)).toEqual([100, 100, 1]);
    expect(requests.flat()).toEqual(states);
    expect(read.size).toBe(201);
    for (const sale of sales)
      expect(read.get(sale.mint)).toEqual({
        phase: SalePhase.Open,
        closedAt: 0n,
        presaleTotal: BigInt(sale.number) * 1_000_000n,
        depositors: sale.number,
      });
    // Nothing to read: no request.
    expect(await readSalesFigures(reader, [])).toEqual(new Map());
    expect(requests).toHaveLength(3);
  });

  test("what the state says of its sale, in every phase, and nothing else of it", async () => {
    const chain = createFakeChain();
    await writeSale(chain, { number: 31 });
    await writeSale(chain, {
      number: 32,
      phase: SalePhase.Closed,
      closedAt: 1_762_800_000n,
      presaleTotal: 12_345_678_901n,
      depositors: 7,
    });
    await writeSale(chain, {
      number: 33,
      phase: SalePhase.Live,
      presaleTotal: SOL,
      depositors: 1,
    });
    const read = await readSalesFigures(chain.reader, [
      listed(31),
      listed(32),
      listed(33),
    ]);
    expect(read.get(saleMint(31))).toEqual({
      phase: SalePhase.Open,
      closedAt: 0n,
      presaleTotal: 0n,
      depositors: 0,
    });
    expect(read.get(saleMint(32))).toEqual({
      phase: SalePhase.Closed,
      closedAt: 1_762_800_000n,
      presaleTotal: 12_345_678_901n,
      depositors: 7,
    });
    expect(read.get(saleMint(33))).toEqual({
      phase: SalePhase.Live,
      closedAt: 1_800_000_500n,
      presaleTotal: SOL,
      depositors: 1,
    });
    // Neither the owner nor the mint is among the figures.
    const text = JSON.stringify([...read.values()], (_, value) =>
      typeof value === "bigint" ? value.toString() : value
    );
    expect(text).not.toContain(saleOwner(31));
    expect(text).not.toContain(saleMint(31));
  });

  test("only the token's own state is a reading of its sale; the others in the same read are read all the same", async () => {
    const chain = createFakeChain();
    const good = await writeSale(chain, { number: 30, presaleTotal: SOL });
    // 31's owner holds a state of TT 31's mint under another number; 32's
    // owner one of TT 32's number with another mint.
    await writeSale(chain, {
      number: 99,
      owner: saleOwner(31),
      mint: saleMint(31),
    });
    await writeSale(chain, {
      number: 32,
      mint: saleMint(98),
    });
    // 33's state belongs to another program; 34's is longer than a token
    // state, with one in front; 35's has another discriminator; 36's phase
    // is one this client doesn't know; 37 has no state at all.
    const other = await writeSale(chain, { number: 33 });
    chain.set({ ...chain.accounts.get(other.state)!, owner: addressOf(9, 9) });
    const long = await writeSale(chain, { number: 34 });
    chain.set({
      ...chain.accounts.get(long.state)!,
      data: Uint8Array.from([
        ...chain.accounts.get(long.state)!.data,
        ...new Uint8Array(8),
      ]),
    });
    const foreign = await writeSale(chain, { number: 35 });
    const data = Uint8Array.from(chain.accounts.get(foreign.state)!.data);
    data[0] ^= 0xff;
    chain.set({ ...chain.accounts.get(foreign.state)!, data });
    await writeSale(chain, { number: 36, phaseByte: 3 });
    const read = await readSalesFigures(
      chain.reader,
      [30, 31, 32, 33, 34, 35, 36, 37].map(listed)
    );
    expect(read.get(good.mint)?.presaleTotal).toBe(SOL);
    for (const number of [31, 32, 33, 34, 35, 36, 37])
      expect([number, read.get(saleMint(number))]).toEqual([number, null]);
    // A phase this client doesn't know is never taken for an open sale, whatever its byte.
    for (const phaseByte of [3, 4, 255]) {
      await writeSale(chain, { number: 36, phaseByte });
      expect(
        (await readSalesFigures(chain.reader, [listed(36)])).get(saleMint(36))
      ).toBeNull();
    }
  });

  test("another program's sales only when asked for that program", async () => {
    const OTHER = addressOf(9, 2);
    const chain = createFakeChain();
    const own = await writeSale(chain, { number: 31, presaleTotal: SOL });
    const elsewhere = await writeSale(chain, {
      number: 31,
      presaleTotal: 7n * SOL,
      programAddress: OTHER,
    });
    expect(elsewhere.state).not.toBe(own.state);
    expect(
      (await readSalesFigures(chain.reader, [listed(31)])).get(own.mint)
        ?.presaleTotal
    ).toBe(SOL);
    expect(
      (await readSalesFigures(chain.reader, [listed(31)], OTHER)).get(own.mint)
        ?.presaleTotal
    ).toBe(7n * SOL);
  });

  test("a request that fails, or answers for other accounts than were asked, fails the read", async () => {
    const chain = createFakeChain();
    await writeSale(chain, { number: 31 });
    chain.failReads = true;
    await expect(
      readSalesFigures(chain.reader, [listed(31)])
    ).rejects.toThrow();
    chain.failReads = false;
    for (const answer of [[], [null, null]])
      await expect(
        readSalesFigures({ getAccounts: async () => answer }, [listed(31)])
      ).rejects.toThrow("The accounts read don't match the ones asked for");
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
    const sale = listed(31);
    w.state.tickets.set(sale.mint, [
      ticket(1, SOL),
      ticket(2, 5n * SOL),
      ticket(3, 1_000_000n),
    ]);
    expect(await w.book.participants(sale, figures())).toEqual({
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
    // A sale nobody has deposited into: an empty list, not nothing.
    w.state.time += 1_000;
    expect(
      await w.book.participants(listed(32), figures({ depositors: 0 }))
    ).toMatchObject({ participants: [], total: 0, stale: false });
    expect(errors).toEqual([]);
  });

  test("read again only when the sale's figures change: a quiet sale is read once, however long and by however many it is looked at", async () => {
    const w = world();
    const sale = w.sell(31);
    const quiet = figures({ presaleTotal: SOL, depositors: 1 });
    // A flood: one read.
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, () => w.book.participants(sale, quiet))
    );
    for (const answer of answers)
      expect(answer).toMatchObject({ total: 1, stale: false });
    expect(w.state.asked.tickets).toHaveLength(1);

    // Ten hours of asking, at the same figures: no read, and the list is
    // the sale's as it is.
    for (let i = 0; i < 3_600; i++) {
      w.state.time += 10_000;
      expect(await w.book.participants(sale, quiet)).toMatchObject({
        total: 1,
        readAt: START / 1000,
        stale: false,
      });
    }
    expect(w.state.asked.tickets).toHaveLength(1);
    // The close's time and the figures' own times aren't figures the list
    // stands for.
    for (const same of [
      { ...quiet, closedAt: 1_762_800_000n },
      { ...quiet, readAt: 1, stale: true } as SaleFigures,
    ])
      expect((await w.book.participants(sale, same))?.stale).toBe(false);
    expect(w.state.asked.tickets).toHaveLength(1);

    // A deposit: what is committed and the depositors change. Read again.
    w.sell(31, 2);
    const deposited = figures({ presaleTotal: 2n * SOL, depositors: 2 });
    expect(await w.book.participants(sale, deposited)).toMatchObject({
      total: 2,
      readAt: w.state.time / 1000,
      stale: false,
    });
    expect(w.state.asked.tickets).toHaveLength(2);
    // Each of the three alone is a change: the phase (a close), what is
    // committed (a deposit on top of one), and the depositors.
    for (const changed of [
      { ...deposited, phase: SalePhase.Closed },
      { ...deposited, phase: SalePhase.Closed, presaleTotal: 3n * SOL },
      {
        ...deposited,
        phase: SalePhase.Closed,
        presaleTotal: 3n * SOL,
        depositors: 3,
      },
    ]) {
      const asked = w.state.asked.tickets.length;
      w.state.time += SALE_PARTICIPANTS_REFRESH_MS;
      expect((await w.book.participants(sale, changed))?.stale).toBe(false);
      expect(w.state.asked.tickets).toHaveLength(asked + 1);
      // And then it stands for them.
      w.state.time += SALE_PARTICIPANTS_REFRESH_MS;
      await w.book.participants(sale, changed);
      expect(w.state.asked.tickets).toHaveLength(asked + 1);
    }
    // The figures come back to what an earlier list was read at: still a
    // change from the last list.
    w.state.time += SALE_PARTICIPANTS_REFRESH_MS;
    await w.book.participants(sale, deposited);
    expect(w.state.asked.tickets).toHaveLength(6);
    expect(errors).toEqual([]);
  });

  test("no sooner than 10 seconds after the sale's last read began: until then the kept list, marked stale", async () => {
    const w = world();
    const sale = w.sell(31);
    await w.book.participants(sale, figures({ depositors: 1 }));
    // A deposit lands a second later.
    w.sell(31, 2);
    const deposited = figures({ depositors: 2 });
    for (const after of [1_000, 5_000, SALE_PARTICIPANTS_REFRESH_MS - 1]) {
      w.state.time = START + after;
      expect(await w.book.participants(sale, deposited)).toMatchObject({
        total: 1,
        readAt: START / 1000,
        stale: true,
      });
    }
    expect(w.state.asked.tickets).toHaveLength(1);
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    expect(await w.book.participants(sale, deposited)).toMatchObject({
      total: 2,
      readAt: (START + SALE_PARTICIPANTS_REFRESH_MS) / 1000,
      stale: false,
    });
    expect(w.state.asked.tickets).toHaveLength(2);
  });

  test("at most one read begins a second, over all sales: one due beyond that isn't begun, and the kept list is served marked stale, or with none kept nothing", async () => {
    const w = world();
    const [a, b, c] = [w.sell(31), w.sell(32), w.sell(33)];
    const one = figures({ depositors: 1 });
    expect(await w.book.participants(a, one)).toMatchObject({ total: 1 });
    // Another sale within the same second: due, but not begun. Nothing kept.
    w.state.time = START + 999;
    for (let i = 0; i < 20; i++)
      expect(await w.book.participants(b, one)).toBeNull();
    expect(w.state.asked.tickets).toEqual([a.mint]);
    // A second after the last began: it may.
    w.state.time = START + 1_000;
    expect(await w.book.participants(b, one)).toMatchObject({
      total: 1,
      stale: false,
    });
    expect(await w.book.participants(c, one)).toBeNull();
    expect(w.state.asked.tickets).toEqual([a.mint, b.mint]);
    // A's figures change, more than ten seconds on, just after C's read began.
    w.state.time = START + 11_000;
    expect(await w.book.participants(c, one)).toMatchObject({ total: 1 });
    w.sell(31, 2);
    const two = figures({ depositors: 2 });
    w.state.time = START + 11_999;
    expect(await w.book.participants(a, two)).toMatchObject({
      total: 1,
      readAt: START / 1000,
      stale: true,
    });
    expect(w.state.asked.tickets).toEqual([a.mint, b.mint, c.mint]);
    w.state.time = START + 12_000;
    expect(await w.book.participants(a, two)).toMatchObject({
      total: 2,
      stale: false,
    });
    expect(w.state.asked.tickets).toEqual([a.mint, b.mint, c.mint, a.mint]);
    expect(errors).toEqual([]);
  });

  test("a sale that is asked for while no read may begin isn't kept for it: asking for many others pushes out no list", async () => {
    const w = world();
    const kept = w.sell(31);
    const one = figures({ depositors: 1 });
    await w.book.participants(kept, one);
    // Within the same second, for 500 other sales: none is read, and none
    // takes a place.
    for (let number = 1_000; number < 1_500; number++)
      expect(await w.book.participants(listed(number), one)).toBeNull();
    expect(w.state.asked.tickets).toHaveLength(1);
    w.state.time += 1_000;
    expect(await w.book.participants(kept, one)).toMatchObject({
      total: 1,
      stale: false,
    });
    expect(w.state.asked.tickets).toHaveLength(1);
  });

  test("a read that fails: the kept list is served, marked stale, until one works; one line per failed read, never its text", async () => {
    const w = world();
    const sale = w.sell(31);
    const good = await w.book.participants(sale, figures({ depositors: 1 }));
    const changed = figures({ depositors: 2 });
    w.state.fails = true;
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    expect(await w.book.participants(sale, changed)).toEqual({
      ...good!,
      stale: true,
    });
    expect(errors).toEqual(["[market] participants: unreadable"]);
    // A node that is down isn't asked again by every visitor.
    for (let i = 0; i < 50; i++) await w.book.participants(sale, changed);
    expect(w.state.asked.tickets).toHaveLength(2);
    expect(errors).toHaveLength(1);
    // Ten seconds later it is tried again; and however long it fails, the
    // last list stands in for it.
    for (const at of [20_000, 600_000, 3_600_000]) {
      w.state.time = START + at;
      expect(await w.book.participants(sale, changed)).toEqual({
        ...good!,
        stale: true,
      });
    }
    expect(w.state.asked.tickets).toHaveLength(5);
    expect(errors).toHaveLength(4);
    expect(errors.join("\n")).not.toContain("api-key");
    expect(errors.join("\n")).not.toContain("rpc.example.com");
    // The node is back.
    w.state.fails = false;
    w.sell(31, 2);
    w.state.time += SALE_PARTICIPANTS_REFRESH_MS;
    expect(await w.book.participants(sale, changed)).toMatchObject({
      total: 2,
      stale: false,
    });
  });

  test("a sale whose first read fails has nothing to serve, and is tried again ten seconds later", async () => {
    const w = world();
    const sale = w.sell(31);
    w.state.fails = true;
    expect(await w.book.participants(sale, figures())).toBeNull();
    w.state.fails = false;
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS - 1;
    expect(await w.book.participants(sale, figures())).toBeNull();
    expect(w.state.asked.tickets).toHaveLength(1);
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    expect((await w.book.participants(sale, figures()))?.total).toBe(1);
    expect(errors).toEqual(["[market] participants: unreadable"]);
  });

  test("one read at a time: those who ask meanwhile at the figures it is for wait for it and share it; those whose figures the kept list stands for don't wait", async () => {
    const w = world();
    const sale = w.sell(31);
    const one = figures({ depositors: 1 });
    await w.book.participants(sale, one);
    w.sell(31, 2);
    const two = figures({ depositors: 2 });
    w.state.time += SALE_PARTICIPANTS_REFRESH_MS;
    const release = w.hold();
    const asked = Array.from({ length: 50 }, () =>
      w.book.participants(sale, two)
    );
    // Later visitors, while the same read is still under way.
    w.state.time += 8_000;
    asked.push(w.book.participants(sale, two));
    await settle();
    expect(w.state.asked.tickets).toHaveLength(2);
    // At the figures the kept list was read at: answered at once.
    const quick = await Promise.race([
      w.book.participants(sale, one),
      settle().then(() => "waited"),
    ]);
    expect(quick).toMatchObject({ total: 1, stale: false });
    release();
    for (const answer of await Promise.all(asked))
      expect(answer).toMatchObject({ total: 2, stale: false });
    expect(w.state.asked.tickets).toHaveLength(2);
  });

  test("a read gets its time: past it nobody waits, no second read begins while its request is out, and what it still brings is kept", async () => {
    const w = world({ readTimeoutMs: 30 });
    const sale = w.sell(31);
    const release = w.hold();
    const started = Date.now();
    expect(await w.book.participants(sale, figures())).toBeNull();
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(errors).toEqual(["[market] participants: unreadable"]);
    // What the read's requests see: its time is up.
    expect(w.state.readings).toHaveLength(1);
    expect(w.state.readings[0].late()).toBe(true);

    // Long past its ten seconds, the node still hasn't answered: whoever
    // asks is answered at once, and the token's one request stays the one.
    w.state.time = START + 30_000;
    for (let i = 0; i < 100; i++)
      expect(await w.book.participants(sale, figures())).toBeNull();
    expect(w.state.asked.tickets).toHaveLength(1);
    expect(errors).toHaveLength(1);

    // The node answers after all: the list that came late is kept, with the
    // time its own read began, and it stands for the figures it was read
    // at. No other read is made for them.
    release();
    await settle();
    expect(await w.book.participants(sale, figures())).toMatchObject({
      total: 1,
      readAt: START / 1000,
      stale: false,
    });
    expect(w.state.asked.tickets).toHaveLength(1);
    // A read within its time isn't late.
    w.state.time += SALE_PARTICIPANTS_REFRESH_MS;
    await w.book.participants(sale, figures({ depositors: 9 }));
    expect(w.state.readings).toHaveLength(2);
    expect(w.state.readings[1].late()).toBe(false);
  });

  test("a read that fails after its time is up is one failed read, logged once", async () => {
    const w = world({ readTimeoutMs: 30 });
    const sale = w.sell(31);
    const release = w.hold();
    expect(await w.book.participants(sale, figures())).toBeNull();
    w.state.fails = true;
    release();
    await settle();
    expect(errors).toEqual(["[market] participants: unreadable"]);
    // It has ended: ten seconds after it began, the next may.
    w.state.fails = false;
    w.state.time = START + SALE_PARTICIPANTS_REFRESH_MS;
    expect((await w.book.participants(sale, figures()))?.total).toBe(1);
    expect(w.state.asked.tickets).toHaveLength(2);
  });

  test("a clock that was set back doesn't stop the reads", async () => {
    const w = world();
    const sale = w.sell(31);
    await w.book.participants(sale, figures({ depositors: 1 }));
    w.state.time = START - 3_600_000;
    w.sell(31, 2);
    expect(
      await w.book.participants(sale, figures({ depositors: 2 }))
    ).toMatchObject({ total: 2, stale: false });
    // Nor the reads of another sale.
    w.state.time = START - 7_200_000;
    expect(
      (await w.book.participants(w.sell(32), figures({ depositors: 1 })))?.total
    ).toBe(1);
    expect(w.state.asked.tickets).toHaveLength(3);
  });
});

// ---------------------------------------------------------------- how many lists are kept

describe("the lists the book keeps", () => {
  test("200 at the most: beyond that the one asked for longest ago goes, and is read anew", async () => {
    const w = world();
    const one = figures({ depositors: 1 });
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 2 }, (_, at) =>
      w.sell(at + 1)
    );
    /** Asks for `sale`'s list a second after the last ask: any read may begin. */
    const ask = async (sale: BookedSale) => {
      w.state.time += 1_000;
      return w.book.participants(sale, one);
    };
    for (const sale of sales.slice(0, SALE_TOKENS_KEPT)) await ask(sale);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT);
    // All 200 are kept: asked again, none is read.
    for (const sale of sales.slice(0, SALE_TOKENS_KEPT)) await ask(sale);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT);

    // The first is asked for again: now the second is the one asked for
    // longest ago, and the 201st token takes its place.
    await ask(sales[0]);
    await ask(sales[SALE_TOKENS_KEPT]);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 1);
    await ask(sales[0]);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 1);
    // The second is read anew, and the third goes.
    await ask(sales[1]);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 2);
    expect(w.state.asked.tickets.at(-1)).toBe(sales[1].mint);
    await ask(sales[2]);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 3);
    // The others stayed.
    for (const sale of sales.slice(4, SALE_TOKENS_KEPT)) await ask(sale);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 3);
  });

  test("a token whose list is being read never goes: with all 200 being read, one more gets nothing and sets off no read", async () => {
    const w = world();
    const one = figures({ depositors: 1 });
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 1 }, (_, at) =>
      w.sell(at + 1)
    );
    const release = w.hold();
    const waiting = sales.slice(0, SALE_TOKENS_KEPT).map((sale) => {
      w.state.time += 1_000;
      return w.book.participants(sale, one);
    });
    await settle();
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT);
    // However often the 201st is asked for: nothing, at once.
    for (let i = 0; i < 50; i++) {
      w.state.time += 1_000;
      expect(
        await w.book.participants(sales[SALE_TOKENS_KEPT], one)
      ).toBeNull();
    }
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT);

    release();
    for (const answer of await Promise.all(waiting))
      expect(answer?.total).toBe(1);
    // Their reads have ended: now there is room.
    w.state.time += 1_000;
    expect(
      (await w.book.participants(sales[SALE_TOKENS_KEPT], one))?.total
    ).toBe(1);
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT + 1);
    expect(errors).toEqual([]);
  });

  test("a token whose read is past its time but still out isn't given up for another either", async () => {
    const w = world({ readTimeoutMs: 20 });
    const one = figures({ depositors: 1 });
    const sales = Array.from({ length: SALE_TOKENS_KEPT + 1 }, (_, at) =>
      w.sell(at + 1)
    );
    const release = w.hold();
    await Promise.all(
      sales.slice(0, SALE_TOKENS_KEPT).map((sale) => {
        w.state.time += 1_000;
        return w.book.participants(sale, one);
      })
    );
    // Every read has failed for those who waited, and every request is
    // still with the node: the line holds 200, and takes no 201st.
    w.state.time += 1_000;
    expect(await w.book.participants(sales[SALE_TOKENS_KEPT], one)).toBeNull();
    expect(w.state.asked.tickets).toHaveLength(SALE_TOKENS_KEPT);
    release();
    await settle();
    w.state.time += 1_000;
    expect(
      (await w.book.participants(sales[SALE_TOKENS_KEPT], one))?.total
    ).toBe(1);
    errors.length = 0;
  });
});

// ---------------------------------------------------------------- the template

describe("the template's starting market cap", () => {
  test("read at most once a minute, however many ask", async () => {
    const w = world();
    expect(w.state.asked.template).toBe(0);
    const answers = await Promise.all(
      Array.from({ length: 1_000 }, () => w.book.template())
    );
    for (const answer of answers) expect(answer).toEqual(templateOf(M0));
    expect(w.state.asked.template).toBe(1);

    // The admin sets another template: it shows a minute after the last read.
    w.state.template = 1_000n * SOL;
    w.state.time = START + SALE_TEMPLATE_REFRESH_MS - 1;
    expect(await w.book.template()).toEqual(templateOf(M0));
    expect(w.state.asked.template).toBe(1);
    w.state.time = START + SALE_TEMPLATE_REFRESH_MS;
    expect(await w.book.template()).toEqual(templateOf(1_000n * SOL));
    expect(w.state.asked.template).toBe(2);
  });

  test("settings without a template: a template of none, which is a reading like any other", async () => {
    const w = world();
    w.state.template = null;
    for (let i = 0; i < 100; i++)
      expect(await w.book.template()).toEqual({ startingMarketCap: null });
    // Not a failure: read once a minute, and nothing to log.
    expect(w.state.asked.template).toBe(1);
    expect(errors).toEqual([]);
    w.state.template = M0;
    w.state.time = START + SALE_TEMPLATE_REFRESH_MS;
    expect(await w.book.template()).toEqual(templateOf(M0));
  });

  test("a read that fails: the last one for ten minutes, read again a minute later; with nothing to serve none can be told, and it is tried again five seconds later", async () => {
    const w = world();
    // Never read yet: nothing, and tried again after five seconds.
    w.state.fails = true;
    expect(await w.book.template()).toBeNull();
    w.state.time = START + SALE_TEMPLATE_RETRY_MS - 1;
    expect(await w.book.template()).toBeNull();
    expect(w.state.asked.template).toBe(1);
    w.state.fails = false;
    w.state.time = START + SALE_TEMPLATE_RETRY_MS;
    expect(await w.book.template()).toEqual(templateOf(M0));
    expect(w.state.asked.template).toBe(2);
    const read = w.state.time;

    // It can't be read again: the last one stands in, and the node is
    // asked once a minute, not every five seconds.
    w.state.fails = true;
    w.state.time = read + SALE_TEMPLATE_REFRESH_MS;
    expect(await w.book.template()).toEqual(templateOf(M0));
    expect(w.state.asked.template).toBe(3);
    w.state.time = read + SALE_TEMPLATE_REFRESH_MS + 30_000;
    expect(await w.book.template()).toEqual(templateOf(M0));
    expect(w.state.asked.template).toBe(3);
    w.state.time = read + SALE_TEMPLATE_STALE_MS - 1;
    expect(await w.book.template()).toEqual(templateOf(M0));
    w.state.time = read + SALE_TEMPLATE_STALE_MS;
    expect(await w.book.template()).toBeNull();
    for (const line of errors)
      expect(line).toBe("[market] template: unreadable");
    expect(errors.length).toBeGreaterThan(1);
  });

  test("the two kinds of read don't stand in each other's way", async () => {
    const w = world();
    const sale = w.sell(31);
    const release = w.hold();
    const both = [w.book.participants(sale, figures()), w.book.template()];
    await settle();
    // Each is under way, neither waited for the other to begin.
    expect(w.state.asked).toEqual({ tickets: [sale.mint], template: 1 });
    release();
    const [participants, template] = await Promise.all(both);
    expect(participants).not.toBeNull();
    expect(template).toEqual(templateOf(M0));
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

  test("the template: one request, for Bench's DLMM Pro settings", async () => {
    const { chain, fake, sent, rpc } = await node();
    // No settings at all.
    expect(await rpc.launchTemplate()).toEqual({ startingMarketCap: null });
    // Settings without a template, then with the record's 100 SOL, then
    // with 0.5 SOL.
    const settings = await writeDlmmWorldSettings(chain, {
      startingMarketCap: 0n,
    });
    expect(settings).toBe((await findGlobalPda())[0]);
    expect(await rpc.launchTemplate()).toEqual({ startingMarketCap: null });
    await writeDlmmWorldSettings(chain);
    expect(await rpc.launchTemplate()).toEqual({
      startingMarketCap: RECORDED_M0,
      dlmmTickSpacing: 32,
    });
    await writeDlmmWorldSettings(chain, { startingMarketCap: SOL / 2n });
    expect(await rpc.launchTemplate()).toEqual({
      startingMarketCap: 500_000_000n,
      dlmmTickSpacing: 32,
    });
    const [dlmmSettings] = await findDlmmSettingsPda();
    const read = (address: Address): RpcCall => ({
      method: "getAccountInfo",
      params: [address, { encoding: "base64", commitment: "confirmed" }],
    });
    // The global settings aren't asked: the template is all in Bench's
    // DLMM Pro settings.
    expect(fake.calls).toEqual([
      read(dlmmSettings),
      read(dlmmSettings),
      read(dlmmSettings),
      read(dlmmSettings),
    ]);
    expect(sent.count).toBe(4);
    // Through the book: a template of none, or the template, with the
    // tick spacing of Bench's DLMM Pro settings.
    const book = createSaleBook({ rpc });
    expect(await book.template()).toEqual({
      startingMarketCap: SOL / 2n,
      dlmmTickSpacing: 32,
    });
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
    // After a payout: a refund that waits, and a refund beside tokens that
    // wait (the second review's H-04). Neither is an order.
    await writeTicket(chain, {
      mint: sale.mint,
      depositor: wallet(4),
      amount: 2_000_000n,
      seal: new Uint8Array(32).fill(0xff),
    });
    await writeTicket(chain, {
      mint: sale.mint,
      depositor: wallet(5),
      amount: 3_000_000n,
      seal: tokensWaitingSeal(7n),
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
    expect(
      await book.participants(sale, figures({ depositors: 2 }))
    ).toMatchObject({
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
    // has its own settings and tickets, at its own addresses.
    const own = await writeSale(chain, { number: 31, presaleTotal: SOL });
    await writeDlmmWorldSettings(chain);
    await writeDlmmWorldSettings(chain, {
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
    expect((await bench.launchTemplate()).startingMarketCap).toBe(RECORDED_M0);
    expect(
      (await bench.tickets(own.mint, reading)).map((one) => one.depositor)
    ).toEqual([wallet(1)]);

    const others = createSaleRpc(SECRET_RPC_URL, send, OTHER);
    expect((await others.launchTemplate()).startingMarketCap).toBe(
      1_000n * SOL
    );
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
      rpc.launchTemplate(),
      rpc.tickets(sale.mint, { late: () => false }),
      rpc.accounts([sale.state]),
    ].map((read) =>
      read.then(
        () => "answered",
        () => "given up"
      )
    );
    await settle();
    expect(seen).toHaveLength(3);
    for (const controller of controllers) controller.abort();
    expect(await Promise.all(reads)).toEqual(Array(3).fill("given up"));
  });

  test("a node that can't be reached: the book has nothing, and its log names no URL", async () => {
    const { chain, fake, rpc } = await node();
    const sale = await writeSale(chain, { number: 31 });
    fake.state.down = true;
    const book = createSaleBook({ rpc });
    expect(await book.participants(sale, figures())).toBeNull();
    expect(await book.template()).toBeNull();
    expect(errors.sort()).toEqual([
      "[market] participants: unreadable",
      "[market] template: unreadable",
    ]);
    expect(errors.join("\n")).not.toContain("api-key");
  });
});
