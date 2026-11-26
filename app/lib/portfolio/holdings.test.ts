import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  getAddressEncoder,
  getBase58Decoder,
  getBase64Decoder,
  type Address,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getTicketEncoder,
  getTokenStateEncoder,
  SalePhase,
  TICKET_DISCRIMINATOR,
  TOKEN_STATE_DISCRIMINATOR,
} from "../../generated/bench";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  createPortfolioReader,
  forgetSaleNumbers,
  loadHoldings,
  PORTFOLIO_READ_TIMEOUT_MS,
  PortfolioReadStopped,
  TICKET_DEPOSITOR_OFFSET,
  TOKEN_STATE_MINT_OFFSET,
  type AccountKind,
  type FoundAccount,
  type PortfolioReader,
} from "./holdings";

const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const MINT_A = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy" as Address;
const MINT_B = "NtkBENfGUWkvtd4k816B9JYbiG1Xs9NLqc2JxfDr1Ck" as Address;
const MINT_C = "KQZ5a3Uqi1YGv5TQuc3iP4FPnX1qTUZUvPosQuesVPv" as Address;
const ACCOUNT_1 = "9XH54oF1ZvC9hBsi8DmiHPUTCJQmwS9TJ5423wj2USt" as Address;
const ACCOUNT_2 = "LzAzWJ7w3SDisopHxTmW9kPPWC8YhfDy4248eMs5zsK" as Address;
const ACCOUNT_3 = "McVWnmamC2GbXyFM2m6nayyjWy6a9K14NXTx9MEcYMr" as Address;
const ACCOUNT_4 = "EvECRw36NSNsCzHbQd9Hc8537q6rc4HW7FRiweTUZqbR" as Address;
const PLACE = "4nABwQYpYiMWdcazU4PRrVRdL39vfPNpHcddQ7aXztin" as Address;

afterEach(() => forgetSaleNumbers());

function tokenAccount(fields: {
  mint: Address;
  owner?: Address;
  amount?: bigint;
  state?: number;
  size?: number;
}): Uint8Array {
  const data = new Uint8Array(fields.size ?? 165);
  const key = getAddressEncoder();
  data.set(key.encode(fields.mint), 0);
  data.set(key.encode(fields.owner ?? WALLET), 32);
  new DataView(data.buffer).setBigUint64(64, fields.amount ?? 0n, true);
  if (data.length > 108) data[108] = fields.state ?? 1;
  return data;
}

function ticket(fields: {
  mint: Address;
  depositor?: Address;
  amount: bigint;
  seal?: Uint8Array;
}): Uint8Array {
  return new Uint8Array(
    getTicketEncoder().encode({
      depositor: fields.depositor ?? WALLET,
      mint: fields.mint,
      amount: fields.amount,
      lastApprovalExpiresAt: 0n,
      bump: 255,
      seal: fields.seal ?? new Uint8Array(32),
    })
  );
}

function tokenState(fields: { mint: Address; number: number }): Uint8Array {
  return new Uint8Array(
    getTokenStateEncoder().encode({
      owner: OTHER,
      mint: fields.mint,
      number: fields.number,
      phase: SalePhase.Open,
      createdAt: 0n,
      bump: 255,
      tokenVaultBump: 255,
      saleVaultBump: 255,
      presaleTotal: 0n,
      depositors: 1,
      closedAt: 0n,
      reopenedAt: 0n,
      reserved: new Uint8Array(36),
    })
  );
}

type Ask = {
  program: Address;
  kind: AccountKind;
  naming: { offset: number; address: Address };
};

/** A reader that answers from fixed lists and keeps what it was asked. */
function fakeReader(answers: {
  lamports?: bigint;
  tokenAccounts?: FoundAccount[];
  tickets?: FoundAccount[];
  /** By mint: the token states found naming it; a function may throw. */
  states?: Record<string, FoundAccount[] | (() => FoundAccount[])>;
  fail?: "balance" | "tokens" | "tickets";
}): PortfolioReader & { asked: Ask[] } {
  const asked: Ask[] = [];
  return {
    asked,
    async balance(wallet) {
      expect(wallet).toBe(WALLET);
      if (answers.fail === "balance") throw new Error("no answer");
      return answers.lamports ?? 0n;
    },
    async tokenAccounts(owner) {
      expect(owner).toBe(WALLET);
      if (answers.fail === "tokens") throw new Error("no answer");
      return answers.tokenAccounts ?? [];
    },
    async accountsOfKind(program, kind, naming) {
      asked.push({ program, kind, naming });
      if (kind.discriminator === TICKET_DISCRIMINATOR) {
        if (answers.fail === "tickets") throw new Error("no answer");
        return answers.tickets ?? [];
      }
      const found = answers.states?.[naming.address] ?? [];
      return typeof found === "function" ? found() : found;
    },
  };
}

const at = (data: Uint8Array, address: Address = PLACE): FoundAccount => ({
  address,
  data,
});

describe("loadHoldings", () => {
  test("a mint's tokens over all the wallet's accounts of it, empty ones kept; others' and unusable accounts left out", async () => {
    const reader = fakeReader({
      lamports: 1_234_567n,
      tokenAccounts: [
        at(tokenAccount({ mint: MINT_A, amount: 5_000_000n }), ACCOUNT_1),
        at(tokenAccount({ mint: MINT_A, amount: 2_000_000n }), ACCOUNT_2),
        at(tokenAccount({ mint: MINT_B, amount: 0n }), ACCOUNT_3),
        // Not the wallet's.
        at(tokenAccount({ mint: MINT_A, owner: OTHER, amount: 9n }), PLACE),
        // Frozen, and never initialized.
        at(tokenAccount({ mint: MINT_C, amount: 7n, state: 2 }), PLACE),
        at(tokenAccount({ mint: MINT_C, amount: 7n, state: 0 }), PLACE),
        // Not a token account's size.
        at(tokenAccount({ mint: MINT_C, amount: 7n, size: 170 }), ACCOUNT_4),
      ],
    });
    const holdings = await loadHoldings(reader, {
      wallet: WALLET,
      programId: BENCH_PROGRAM_ADDRESS,
    });
    expect(holdings.lamports).toBe(1_234_567n);
    expect([...holdings.tokens]).toEqual([
      [MINT_A, { accounts: [ACCOUNT_1, ACCOUNT_2], amount: 7_000_000n }],
      [MINT_B, { accounts: [ACCOUNT_3], amount: 0n }],
    ]);
    expect(holdings.deposits.size).toBe(0);
  });

  test("the deposits: the wallet's tickets above 0, each with its sale's number; the tickets are found by their depositor", async () => {
    const reader = fakeReader({
      tickets: [
        at(ticket({ mint: MINT_A, amount: 10_000_000n })),
        at(ticket({ mint: MINT_B, amount: 0n })),
        // A ticket can only be the wallet's own: one naming another is no deposit of this wallet's.
        at(ticket({ mint: MINT_C, amount: 5n, depositor: OTHER })),
        // A refund that waits for the wallet after a payout is no deposit
        // either; a sealed order is one.
        at(
          ticket({
            mint: MINT_C,
            amount: 1_000n,
            seal: new Uint8Array(32).fill(0xff),
          })
        ),
      ],
      states: {
        [MINT_A]: [at(tokenState({ mint: MINT_A, number: 13 }))],
      },
    });
    const holdings = await loadHoldings(reader, {
      wallet: WALLET,
      programId: BENCH_PROGRAM_ADDRESS,
    });
    expect([...holdings.deposits]).toEqual([
      [MINT_A, { lamports: 10_000_000n, number: 13 }],
    ]);
    const [tickets, states] = reader.asked;
    expect(tickets.program).toBe(BENCH_PROGRAM_ADDRESS);
    expect(tickets.kind).toEqual({
      size: 121,
      discriminator: TICKET_DISCRIMINATOR,
    });
    expect(tickets.naming).toEqual({
      offset: TICKET_DEPOSITOR_OFFSET,
      address: WALLET,
    });
    expect(states.kind).toEqual({
      size: 152,
      discriminator: TOKEN_STATE_DISCRIMINATOR,
    });
    expect(states.naming).toEqual({
      offset: TOKEN_STATE_MINT_OFFSET,
      address: MINT_A,
    });
    // Where the generated layouts put the two: the depositor first in a ticket, the mint after the owner in a token state.
    expect(TICKET_DEPOSITOR_OFFSET).toBe(8);
    expect(TOKEN_STATE_MINT_OFFSET).toBe(40);
  });

  test("a number that can't be told is left out, and nothing else: no token state, two of them, another mint's, or a read that fails", async () => {
    const reader = fakeReader({
      tickets: [
        at(ticket({ mint: MINT_A, amount: 1n })),
        at(ticket({ mint: MINT_B, amount: 2n })),
        at(ticket({ mint: MINT_C, amount: 3n })),
      ],
      states: {
        [MINT_A]: [
          at(tokenState({ mint: MINT_A, number: 1 })),
          at(tokenState({ mint: MINT_A, number: 2 })),
        ],
        [MINT_B]: [at(tokenState({ mint: MINT_A, number: 4 }))],
        [MINT_C]: () => {
          throw new Error("no answer");
        },
      },
    });
    const holdings = await loadHoldings(reader, {
      wallet: WALLET,
      programId: BENCH_PROGRAM_ADDRESS,
    });
    expect([...holdings.deposits]).toEqual([
      [MINT_A, { lamports: 1n, number: null }],
      [MINT_B, { lamports: 2n, number: null }],
      [MINT_C, { lamports: 3n, number: null }],
    ]);
  });

  test("a number found is looked up once per page; one not found is asked for again", async () => {
    const answers = {
      tickets: [
        at(ticket({ mint: MINT_A, amount: 1n })),
        at(ticket({ mint: MINT_B, amount: 2n })),
      ],
      states: { [MINT_A]: [at(tokenState({ mint: MINT_A, number: 21 }))] },
    };
    const first = fakeReader(answers);
    await loadHoldings(first, {
      wallet: WALLET,
      programId: BENCH_PROGRAM_ADDRESS,
    });
    const second = fakeReader(answers);
    const holdings = await loadHoldings(second, {
      wallet: WALLET,
      programId: BENCH_PROGRAM_ADDRESS,
    });
    expect(holdings.deposits.get(MINT_A)?.number).toBe(21);
    expect(second.asked.map(({ naming }) => naming.address).sort()).toEqual(
      [MINT_B, WALLET].sort()
    );
  });

  test("nothing is given if the SOL, the token accounts or the tickets can't be read", async () => {
    for (const fail of ["balance", "tokens", "tickets"] as const)
      await expect(
        loadHoldings(fakeReader({ fail }), {
          wallet: WALLET,
          programId: BENCH_PROGRAM_ADDRESS,
        })
      ).rejects.toThrow("no answer");
  });
});

describe("the browser's own reader", () => {
  /** Answers JSON-RPC calls by method, and keeps what each asked. */
  function node(answer: (method: string, params: unknown[]) => unknown) {
    const calls: { method: string; params: unknown[] }[] = [];
    const spy = spyOn(globalThis, "fetch").mockImplementation((async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const body = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
        params: unknown[];
      };
      calls.push({ method: body.method, params: body.params });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: answer(body.method, body.params),
        }),
        { headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch);
    return { calls, restore: () => spy.mockRestore() };
  }

  const base64 = (data: Uint8Array) => getBase64Decoder().decode(data);
  const accountInfo = (owner: Address, data: Uint8Array) => ({
    data: [base64(data), "base64"],
    executable: false,
    lamports: 1_000_000,
    owner,
    rentEpoch: 0,
    space: data.length,
  });

  test("accounts of a kind: found by their addresses alone, then read again, and only what the account itself says counts", async () => {
    const good = ticket({ mint: MINT_A, amount: 5n });
    const wrongKind = new Uint8Array(good);
    wrongKind[0] ^= 1;
    const rpc = node((method) => {
      if (method === "getProgramAccounts")
        return [ACCOUNT_1, ACCOUNT_2, ACCOUNT_3, ACCOUNT_4].map((pubkey) => ({
          pubkey,
          account: accountInfo(BENCH_PROGRAM_ADDRESS, new Uint8Array(0)),
        }));
      return {
        context: { slot: 1 },
        value: [
          accountInfo(BENCH_PROGRAM_ADDRESS, good),
          // Closed since the index listed it, given to another program, or changed.
          null,
          accountInfo(TOKEN_PROGRAM_ADDRESS, good),
          accountInfo(BENCH_PROGRAM_ADDRESS, wrongKind),
        ],
      };
    });
    try {
      const reader = createPortfolioReader("https://rpc.example");
      const found = await reader.accountsOfKind(
        BENCH_PROGRAM_ADDRESS,
        { size: 121, discriminator: TICKET_DISCRIMINATOR },
        { offset: 8, address: WALLET }
      );
      expect(found).toEqual([{ address: ACCOUNT_1, data: good }]);
      const [search, read] = rpc.calls;
      expect(search.method).toBe("getProgramAccounts");
      const [program, config] = search.params as [
        string,
        {
          dataSlice: unknown;
          commitment: string;
          filters: unknown[];
        },
      ];
      expect(program).toBe(BENCH_PROGRAM_ADDRESS);
      expect(config.commitment).toBe("confirmed");
      expect(config.dataSlice).toEqual({ offset: 0, length: 0 });
      expect(config.filters).toEqual([
        { dataSize: 121 },
        {
          memcmp: {
            offset: 0,
            // The discriminator's bytes in base58, as the node takes them.
            bytes: getBase58Decoder().decode(TICKET_DISCRIMINATOR),
            encoding: "base58",
          },
        },
        { memcmp: { offset: 8, bytes: WALLET, encoding: "base58" } },
      ]);
      expect(read.method).toBe("getMultipleAccounts");
      expect(read.params[0]).toEqual([
        ACCOUNT_1,
        ACCOUNT_2,
        ACCOUNT_3,
        ACCOUNT_4,
      ]);
    } finally {
      rpc.restore();
    }
  });

  test('the wallet\'s SOL and token accounts, each in one request at "confirmed"', async () => {
    const held = tokenAccount({ mint: MINT_A, amount: 3n });
    const rpc = node((method) =>
      method === "getBalance"
        ? { context: { slot: 1 }, value: 42 }
        : {
            context: { slot: 1 },
            value: [
              {
                pubkey: ACCOUNT_1,
                account: accountInfo(TOKEN_PROGRAM_ADDRESS, held),
              },
            ],
          }
    );
    try {
      const reader = createPortfolioReader("https://rpc.example");
      expect(await reader.balance(WALLET)).toBe(42n);
      expect(await reader.tokenAccounts(WALLET)).toEqual([
        { address: ACCOUNT_1, data: held },
      ]);
      const [balance, tokens] = rpc.calls;
      expect(balance.params).toEqual([WALLET, { commitment: "confirmed" }]);
      expect(tokens.method).toBe("getTokenAccountsByOwner");
      expect(tokens.params).toEqual([
        WALLET,
        { programId: TOKEN_PROGRAM_ADDRESS },
        { encoding: "base64", commitment: "confirmed" },
      ]);
    } finally {
      rpc.restore();
    }
  });

  test("a read under way when the site goes quiet stops before its next request: the tickets found are not read again, and nothing else is sent", async () => {
    let quiet = false;
    const rpc = node((method) => {
      if (method === "getBalance") return { context: { slot: 1 }, value: 1 };
      if (method === "getTokenAccountsByOwner")
        return { context: { slot: 1 }, value: [] };
      if (method === "getProgramAccounts") {
        // The press of Pull, while the tickets' search is on its way.
        quiet = true;
        return [
          {
            pubkey: ACCOUNT_1,
            account: accountInfo(BENCH_PROGRAM_ADDRESS, new Uint8Array(0)),
          },
        ];
      }
      throw new Error(`nothing more may be asked: ${method}`);
    });
    try {
      const reader = createPortfolioReader(
        "https://rpc.example",
        PORTFOLIO_READ_TIMEOUT_MS,
        () => quiet
      );
      await expect(
        loadHoldings(reader, {
          wallet: WALLET,
          programId: BENCH_PROGRAM_ADDRESS,
        })
      ).rejects.toBeInstanceOf(PortfolioReadStopped);
      expect(rpc.calls.map(({ method }) => method).sort()).toEqual([
        "getBalance",
        "getProgramAccounts",
        "getTokenAccountsByOwner",
      ]);
      // And once quiet, nothing at all.
      const before = rpc.calls.length;
      await expect(reader.balance(WALLET)).rejects.toBeInstanceOf(
        PortfolioReadStopped
      );
      expect(rpc.calls.length).toBe(before);
    } finally {
      rpc.restore();
    }
  });

  test("a deposit's number that can't be found is left out, but the site going quiet stops the whole read", async () => {
    let quiet = false;
    const reader = fakeReader({
      tickets: [at(ticket({ mint: MINT_A, amount: 1n }))],
      states: {
        [MINT_A]: () => {
          quiet = true;
          throw new PortfolioReadStopped();
        },
      },
    });
    await expect(
      loadHoldings(reader, { wallet: WALLET, programId: BENCH_PROGRAM_ADDRESS })
    ).rejects.toBeInstanceOf(PortfolioReadStopped);
    expect(quiet).toBe(true);
  });

  test("a node that doesn't answer is given up after the read's time", async () => {
    let asked = 0;
    const spy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      asked += 1;
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      });
    }) as unknown as typeof fetch);
    try {
      const reader = createPortfolioReader("https://rpc.example", 20);
      const reads: Array<() => Promise<unknown>> = [
        () => reader.balance(WALLET),
        () => reader.tokenAccounts(WALLET),
        () =>
          reader.accountsOfKind(
            BENCH_PROGRAM_ADDRESS,
            { size: 121, discriminator: TICKET_DISCRIMINATOR },
            { offset: 8, address: WALLET }
          ),
      ];
      for (const read of reads)
        expect(
          await read().then(
            () => "answered",
            () => "given up"
          )
        ).toBe("given up");
      expect(asked).toBe(reads.length);
      expect(PORTFOLIO_READ_TIMEOUT_MS).toBe(15_000);
    } finally {
      spy.mockRestore();
    }
  });
});
