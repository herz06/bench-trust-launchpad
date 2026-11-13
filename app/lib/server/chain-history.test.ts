import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  getAddressDecoder,
  getBase58Decoder,
  SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_NOT_AVAILABLE,
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
  type Address,
  type Signature,
} from "@solana/kit";
import {
  asOneReader,
  createPacedSender,
  REQUEST_SPACING_MS,
  RequestTimeoutError,
  TOO_MANY_REQUESTS_PAUSES_MS,
  toWatchBlock,
  toWatchTransaction,
  toWatchTransactions,
  withReadCache,
  type RpcBlock,
  type RpcFullBlock,
  type RpcTransaction,
} from "./chain-history";
import type { WatchTransaction } from "./token-events-types";

/** A distinct, valid address from a seed byte. */
const address = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const signature = (name: string) => name as Signature;

/** An instruction as the node gives it: accounts by index, data in base58. */
const instruction = (
  programIdIndex: number,
  accounts: number[],
  data: number[]
) => ({
  programIdIndex,
  accounts,
  data: getBase58Decoder().decode(Uint8Array.from(data)),
  stackHeight: null,
});

const balance = (accountIndex: number, amount: string) => ({
  accountIndex,
  mint: address(90),
  owner: address(91),
  uiTokenAmount: { amount, decimals: 6, uiAmountString: "ignored" },
});

describe("a transaction as the node returns it", () => {
  const found: RpcTransaction = {
    slot: 520_880_858n,
    blockTime: 1_794_346_830n,
    meta: {
      err: null,
      preTokenBalances: [
        balance(2, "4258319012"),
        balance(4, "19351153569170"),
      ],
      postTokenBalances: [balance(2, "12975383"), balance(4, "19351153569170")],
      logMessages: ["Program log: one", "Program log: two"],
      loadedAddresses: {
        writable: [address(11), address(12)],
        readonly: [address(21)],
      },
      innerInstructions: [
        // What the transaction's second instruction called, in order.
        {
          index: 1,
          instructions: [
            instruction(5, [4, 0], [7, 7]),
            instruction(2, [], []),
          ],
        },
      ],
    },
    transaction: {
      message: {
        accountKeys: [address(1), address(2), address(3)],
        instructions: [
          instruction(2, [0, 1], [1, 2, 3]),
          instruction(1, [3], [9]),
          instruction(2, [0], [0, 0, 255]),
        ],
      },
    },
  };

  test("lists its accounts as the balances index them: static, loaded writable, loaded read-only", () => {
    const transaction = toWatchTransaction(signature("pull"), found);
    expect(transaction.accountKeys).toEqual([
      address(1),
      address(2),
      address(3),
      address(11),
      address(12),
      address(21),
    ]);
    // Index 4 is the second address loaded from a lookup table.
    expect(
      transaction.accountKeys[transaction.preTokenBalances![1].accountIndex]
    ).toBe(address(12));
  });

  test("gives every instruction that ran: each of its own, followed by what that one called", () => {
    expect(toWatchTransaction(signature("pull"), found).instructions).toEqual([
      {
        programAddress: address(3),
        accounts: [address(1), address(2)],
        data: Uint8Array.from([1, 2, 3]),
      },
      {
        programAddress: address(2),
        accounts: [address(11)],
        data: Uint8Array.from([9]),
      },
      // Called by the second: a program and an account from a lookup table.
      {
        programAddress: address(21),
        accounts: [address(12), address(1)],
        data: Uint8Array.from([7, 7]),
      },
      { programAddress: address(3), accounts: [], data: new Uint8Array(0) },
      {
        programAddress: address(3),
        accounts: [address(1)],
        // Leading zero bytes survive the base58.
        data: Uint8Array.from([0, 0, 255]),
      },
    ]);
  });

  test("a transaction that called nothing has an empty list of called instructions, and still its own", () => {
    const transaction = toWatchTransaction(signature("plain"), {
      ...found,
      meta: { ...found.meta!, innerInstructions: [] },
    });
    expect(transaction.instructions).toHaveLength(3);
  });

  test("what ran can't be told without the called instructions, or from one that doesn't add up", () => {
    const withMeta = (meta: Partial<NonNullable<RpcTransaction["meta"]>>) =>
      toWatchTransaction(signature("thin"), {
        ...found,
        meta: { ...found.meta!, ...meta },
      }).instructions;
    // A node that kept none.
    expect(withMeta({ innerInstructions: null })).toBeNull();
    expect(withMeta({ innerInstructions: undefined })).toBeNull();
    // An account the transaction doesn't have.
    expect(
      withMeta({
        innerInstructions: [
          { index: 0, instructions: [instruction(2, [6], [])] },
        ],
      })
    ).toBeNull();
    expect(
      withMeta({
        innerInstructions: [
          { index: 0, instructions: [instruction(9, [], [])] },
        ],
      })
    ).toBeNull();
    // Data that isn't base58.
    expect(
      withMeta({
        innerInstructions: [
          {
            index: 0,
            instructions: [{ ...instruction(2, [], []), data: "0OIl" }],
          },
        ],
      })
    ).toBeNull();
    // And a transaction whose own instructions the node didn't give.
    expect(
      toWatchTransaction(signature("thin"), {
        ...found,
        transaction: { message: { accountKeys: [address(1)] } },
      }).instructions
    ).toBeNull();
  });

  test("keeps its slot, time, logs, and every amount to the base unit", () => {
    expect(toWatchTransaction(signature("pull"), found)).toMatchObject({
      signature: "pull",
      slot: 520_880_858n,
      blockTime: 1_794_346_830n,
      failed: false,
      preTokenBalances: [
        { accountIndex: 2, amount: 4_258_319_012n },
        { accountIndex: 4, amount: 19_351_153_569_170n },
      ],
      postTokenBalances: [
        { accountIndex: 2, amount: 12_975_383n },
        { accountIndex: 4, amount: 19_351_153_569_170n },
      ],
      logMessages: ["Program log: one", "Program log: two"],
    });
  });

  test("a transaction that failed says so", () => {
    expect(
      toWatchTransaction(signature("failed"), {
        ...found,
        meta: { ...found.meta!, err: { InstructionError: [1, "Custom"] } },
      }).failed
    ).toBe(true);
  });

  test("a legacy transaction has no loaded addresses", () => {
    expect(
      toWatchTransaction(signature("legacy"), {
        ...found,
        meta: { ...found.meta!, loadedAddresses: undefined },
      }).accountKeys
    ).toEqual([address(1), address(2), address(3)]);
  });

  test("without metadata nothing is claimed of it: no logs, no balances, not failed", () => {
    expect(
      toWatchTransaction(signature("bare"), { ...found, meta: null })
    ).toEqual({
      signature: signature("bare"),
      slot: 520_880_858n,
      blockTime: 1_794_346_830n,
      failed: false,
      accountKeys: [address(1), address(2), address(3)],
      preTokenBalances: null,
      postTokenBalances: null,
      logMessages: null,
      instructions: null,
    });
  });

  test("a node that gives no logs or balances gives none here", () => {
    const transaction = toWatchTransaction(signature("thin"), {
      ...found,
      meta: {
        err: null,
        preTokenBalances: null,
        postTokenBalances: undefined,
        logMessages: null,
      },
    });
    expect(transaction.logMessages).toBeNull();
    // Not empty lists: a list the node didn't give says nothing.
    expect(transaction.preTokenBalances).toBeNull();
    expect(transaction.postTokenBalances).toBeNull();
    expect(transaction.instructions).toBeNull();
  });

  test("a transaction that names no token program has empty lists of balances, which says no amount moved", () => {
    const transaction = toWatchTransaction(signature("transfer"), {
      ...found,
      meta: { ...found.meta!, preTokenBalances: [], postTokenBalances: [] },
    });
    expect(transaction.preTokenBalances).toEqual([]);
    expect(transaction.postTokenBalances).toEqual([]);
  });
});

describe("a block read with accounts only", () => {
  const keys = (...seeds: number[]) =>
    seeds.map((seed) => ({
      pubkey: address(seed),
      signer: seed === 1,
      writable: true,
      source: seed > 10 ? "lookupTable" : "transaction",
    }));
  const found: RpcBlock = {
    blockTime: 1_794_346_830n,
    rewards: [
      { pubkey: address(70), rewardType: "Rent" },
      { pubkey: address(71), rewardType: "Fee" },
    ],
    transactions: [
      {
        meta: {
          err: null,
          preTokenBalances: [balance(1, "10")],
          postTokenBalances: [balance(1, "7")],
        },
        transaction: {
          signatures: [signature("first"), signature("co-signer")],
          accountKeys: keys(1, 2, 11),
        },
      },
      {
        meta: { err: { InstructionError: [0, "Custom"] } },
        transaction: {
          signatures: [signature("second")],
          accountKeys: keys(3),
        },
      },
    ],
  };

  test("keeps the block's own order, each transaction named by its first signature", () => {
    const block = toWatchBlock(520_880_858n, found);
    expect(
      block.transactions.map((transaction) => transaction.signature)
    ).toEqual([signature("first"), signature("second")]);
    expect(block.transactions.map((transaction) => transaction.failed)).toEqual(
      [false, true]
    );
  });

  test("gives the slot and time for every transaction, and no logs", () => {
    const block = toWatchBlock(520_880_858n, found);
    expect(block.slot).toBe(520_880_858n);
    expect(block.blockTime).toBe(1_794_346_830n);
    expect(
      toWatchBlock(520_880_858n, { ...found, blockTime: null }).blockTime
    ).toBeNull();
    expect(block.transactions[0]).toEqual({
      signature: signature("first"),
      slot: 520_880_858n,
      blockTime: 1_794_346_830n,
      failed: false,
      // The node lists the loaded address after the static ones already.
      accountKeys: [address(1), address(2), address(11)],
      // One per signature: the keys that signed come first.
      signerCount: 2,
      preTokenBalances: [{ accountIndex: 1, amount: 10n }],
      postTokenBalances: [{ accountIndex: 1, amount: 7n }],
      // A block read with accounts only carries neither.
      logMessages: null,
      instructions: null,
    });
  });

  test("the validator is the one the block's fees were paid to", () => {
    expect(toWatchBlock(1n, found).leader).toBe(address(71));
    expect(toWatchBlock(1n, { ...found, rewards: [] }).leader).toBeNull();
    expect(toWatchBlock(1n, { ...found, rewards: null }).leader).toBeNull();
    expect(
      toWatchBlock(1n, {
        ...found,
        rewards: [{ pubkey: address(70), rewardType: "Voting" }],
      }).leader
    ).toBeNull();
  });
});

describe("spacing requests out, and asking again when told to wait", () => {
  const tooMany = () =>
    new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
      headers: new Headers(),
      message: "Too Many Requests",
      statusCode: 429,
    });

  /** A clock that only moves when the sender sleeps. */
  function clock() {
    let time = 1_000_000;
    const sleeps: number[] = [];
    return {
      sleeps,
      now: () => time,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        time += ms;
      },
    };
  }

  test("requests leave one after the other, at least the spacing apart", async () => {
    const { now, sleep, sleeps } = clock();
    const send = createPacedSender({ now, sleep });
    const left: number[] = [];
    const results = await Promise.all(
      [1, 2, 3].map((value) =>
        send(async () => {
          left.push(now());
          return value;
        })
      )
    );
    expect(results).toEqual([1, 2, 3]);
    expect(left).toEqual([
      1_000_000,
      1_000_000 + REQUEST_SPACING_MS,
      1_000_000 + 2 * REQUEST_SPACING_MS,
    ]);
    expect(sleeps).toEqual([REQUEST_SPACING_MS, REQUEST_SPACING_MS]);
  });

  test("a request the node refused as one too many is sent again after a pause", async () => {
    const { now, sleep, sleeps } = clock();
    const send = createPacedSender({ now, sleep, spacingMs: 0 });
    let attempts = 0;
    const result = await send(async () => {
      attempts += 1;
      if (attempts < 3) throw tooMany();
      return "answer";
    });
    expect(result).toBe("answer");
    expect(attempts).toBe(3);
    expect(sleeps).toEqual(TOO_MANY_REQUESTS_PAUSES_MS.slice(0, 2));
  });

  test("after the last pause the refusal is passed on", async () => {
    const { now, sleep, sleeps } = clock();
    const send = createPacedSender({ now, sleep, spacingMs: 0 });
    let attempts = 0;
    await expect(
      send(async () => {
        attempts += 1;
        throw tooMany();
      })
    ).rejects.toThrow("Too Many Requests");
    expect(attempts).toBe(TOO_MANY_REQUESTS_PAUSES_MS.length + 1);
    expect(sleeps).toEqual([...TOO_MANY_REQUESTS_PAUSES_MS]);
  });

  test("any other error is passed on at once, and the next request still leaves", async () => {
    const { now, sleep, sleeps } = clock();
    const send = createPacedSender({ now, sleep, spacingMs: 0 });
    let attempts = 0;
    const noBlock = new SolanaError(
      SOLANA_ERROR__JSON_RPC__SERVER_ERROR_BLOCK_NOT_AVAILABLE,
      { __serverMessage: "Block not available for slot 9" }
    );
    await expect(
      send(async () => {
        attempts += 1;
        throw noBlock;
      })
    ).rejects.toBe(noBlock);
    expect(attempts).toBe(1);
    expect(sleeps).toEqual([]);
    expect(await send(async () => "next")).toBe("next");
  });

  test("another HTTP error isn't a reason to ask again", async () => {
    const { now, sleep } = clock();
    const send = createPacedSender({ now, sleep, spacingMs: 0 });
    let attempts = 0;
    await expect(
      send(async () => {
        attempts += 1;
        throw new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
          headers: new Headers(),
          message: "Bad Gateway",
          statusCode: 502,
        });
      })
    ).rejects.toThrow("Bad Gateway");
    expect(attempts).toBe(1);
  });
});

describe("many readings that wait in the line as one", () => {
  /** A line whose requests a test answers by hand, in the order they entered it. */
  function line() {
    const entered: string[] = [];
    const waiting: Array<() => void> = [];
    const send = createPacedSender({ spacingMs: 0 });
    /** A request named `name`, which is answered when the test says so. */
    const request = (name: string) => () =>
      new Promise<string>((resolve) => {
        entered.push(name);
        waiting.push(() => resolve(name));
      });
    const answerNext = async () => {
      // Let what was asked for reach the line first.
      await new Promise((resolve) => setTimeout(resolve, 0));
      waiting.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    return { send, entered, request, answerNext };
  }

  test("its requests enter the line one at a time, so another reading's request is never more than one behind", async () => {
    const { send, entered, request, answerNext } = line();
    const trades = asOneReader(send);
    // Five requests of the trades' reader, then one of another reading.
    const asked = ["t1", "t2", "t3", "t4", "t5"].map((name) =>
      trades(request(name))
    );
    const other = send(request("events"));
    for (let answered = 0; answered < 6; answered++) await answerNext();
    expect(await Promise.all([...asked, other])).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "events",
    ]);
    // The other reading's request left first or second, not sixth, and the
    // trades' own left in the order they were asked for.
    expect(entered.indexOf("events")).toBeLessThanOrEqual(1);
    expect(entered.filter((name) => name !== "events")).toEqual([
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
    ]);
  });

  test("without it, the same requests leave in the order they were asked for", async () => {
    const { send, entered, request, answerNext } = line();
    const asked = ["t1", "t2", "t3"].map((name) => send(request(name)));
    const other = send(request("events"));
    for (let answered = 0; answered < 4; answered++) await answerNext();
    await Promise.all([...asked, other]);
    expect(entered).toEqual(["t1", "t2", "t3", "events"]);
  });

  test("a request that fails doesn't hold up the ones behind it, and its error is its own", async () => {
    const trades = asOneReader(createPacedSender({ spacingMs: 0 }));
    const failed = trades(async () => {
      throw new Error("the node said no");
    });
    const next = trades(async () => "answer");
    await expect(failed).rejects.toThrow("the node said no");
    expect(await next).toBe("answer");
  });

  test("the answer and the abort signal are the line's own", async () => {
    const trades = asOneReader(
      createPacedSender({ spacingMs: 0, timeoutMs: 20 })
    );
    let aborted = false;
    const hung = trades(
      (signal) =>
        new Promise<never>(() => {
          signal.addEventListener("abort", () => (aborted = true));
        })
    );
    await expect(hung).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(aborted).toBe(true);
    // And the reader goes on.
    expect(await trades(async () => 7)).toBe(7);
  });
});

describe("a node that doesn't answer", () => {
  test("a request is given up after its time, with an error that names no URL, and the next one still leaves", async () => {
    const send = createPacedSender({ spacingMs: 0, timeoutMs: 20 });
    let aborted = false;
    const started = performance.now();
    const hanging = send(
      (abortSignal) =>
        new Promise<string>(() => {
          abortSignal.addEventListener("abort", () => {
            aborted = true;
          });
        })
    );
    await expect(hanging).rejects.toBeInstanceOf(RequestTimeoutError);
    await expect(hanging).rejects.toThrow("The node didn't answer in time");
    expect(performance.now() - started).toBeLessThan(1_000);
    // The request was told to stop, and the line goes on.
    expect(aborted).toBe(true);
    expect(await send(async () => "next")).toBe("next");
  });

  test("a request that ends the moment it is told to stop is still reported as out of time", async () => {
    const send = createPacedSender({ spacingMs: 0, timeoutMs: 20 });
    await expect(
      send(
        (abortSignal) =>
          new Promise<string>((_, reject) => {
            abortSignal.addEventListener("abort", () =>
              reject(new Error("aborted: https://rpc.example/?api-key=secret"))
            );
          })
      )
    ).rejects.toBeInstanceOf(RequestTimeoutError);
  });

  test("an answer in time is the answer, and nothing fires afterwards", async () => {
    const send = createPacedSender({ spacingMs: 0, timeoutMs: 30 });
    let aborted = false;
    expect(
      await send(async (abortSignal) => {
        abortSignal.addEventListener("abort", () => {
          aborted = true;
        });
        return "answer";
      })
    ).toBe("answer");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(aborted).toBe(false);
  });

  test("being out of time isn't a reason to ask again", async () => {
    const send = createPacedSender({ spacingMs: 0, timeoutMs: 10 });
    let attempts = 0;
    await expect(
      send(() => {
        attempts += 1;
        return new Promise<string>(() => {});
      })
    ).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(attempts).toBe(1);
  });

  test("a request that throws before it returns a promise is passed on, and its time doesn't run on behind it", async () => {
    const unhandled: unknown[] = [];
    const listener = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", listener);
    try {
      const send = createPacedSender({ spacingMs: 0, timeoutMs: 20 });
      const thrown = new Error("thrown at once");
      let signal: AbortSignal | undefined;
      // As the RPC library does for a slot too large to send: no promise.
      await expect(
        send<string>((abortSignal) => {
          signal = abortSignal;
          throw thrown;
        })
      ).rejects.toBe(thrown);
      // The line goes on...
      expect(await send(async () => "next")).toBe("next");
      // ...and well past the request's time nothing has fired: it wasn't
      // told to stop, and no rejection is left for the process to end on
      // (node ends a job on one).
      await new Promise((resolve) => setTimeout(resolve, 80));
      expect(signal?.aborted).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", listener);
    }
  });
});

describe("a block read whole", () => {
  test("gives each transaction under its first signature, with the block's slot and time", () => {
    const one = (name: string) => ({
      meta: {
        err: null,
        logMessages: [`log of ${name}`],
        innerInstructions: [],
        loadedAddresses: { writable: [address(9)], readonly: [] },
      },
      transaction: {
        signatures: [signature(name), signature(`${name}-second`)],
        message: {
          accountKeys: [address(1), address(2)],
          instructions: [instruction(1, [0], [7])],
        },
      },
    });
    const block: RpcFullBlock = {
      blockTime: 1_762_800_000n,
      transactions: [one("b"), one("a")],
    };
    const transactions = toWatchTransactions(77n, block);
    expect(transactions.map((transaction) => transaction.signature)).toEqual([
      signature("b"),
      signature("a"),
    ]);
    for (const [at, name] of ["b", "a"].entries())
      expect(transactions[at]).toEqual(
        toWatchTransaction(signature(name), {
          slot: 77n,
          blockTime: 1_762_800_000n,
          meta: block.transactions[at].meta,
          transaction: block.transactions[at].transaction,
        })
      );
    expect(transactions[0]).toMatchObject({
      slot: 77n,
      blockTime: 1_762_800_000n,
      accountKeys: [address(1), address(2), address(9)],
      logMessages: ["log of b"],
    });
    expect(transactions[0].instructions).toHaveLength(1);
  });
});

describe("what a run has read already", () => {
  const read = (name: string): WatchTransaction => ({
    signature: signature(name),
    slot: 5n,
    blockTime: 1n,
    failed: false,
    accountKeys: [],
    preTokenBalances: [],
    postTokenBalances: [],
    logMessages: [],
    instructions: [],
  });

  /** A history that counts what it is asked, and serves only what is in `served`. */
  function counted(served: { transactions: Set<string>; blocks: Set<bigint> }) {
    const asked = { transactions: [] as string[], blocks: [] as bigint[] };
    return {
      asked,
      history: {
        async transaction(name: Signature) {
          asked.transactions.push(name);
          return served.transactions.has(name) ? read(name) : null;
        },
        async blockTransactions(slot: bigint) {
          asked.blocks.push(slot);
          return served.blocks.has(slot) ? [read(`in-${slot}`)] : null;
        },
        untouched: "kept as it is",
      },
    };
  }

  test("a transaction and a block are asked for once, however many tokens' lists name them", async () => {
    const { history, asked } = counted({
      transactions: new Set(["a", "b"]),
      blocks: new Set([7n]),
    });
    const kept = withReadCache(history);
    for (let token = 0; token < 60; token++) {
      expect(await kept.transaction(signature("a"))).toEqual(read("a"));
      expect(await kept.blockTransactions(7n)).toEqual([read("in-7")]);
    }
    expect(await kept.transaction(signature("b"))).toEqual(read("b"));
    expect(asked).toEqual({ transactions: ["a", "b"], blocks: [7n] });
    expect(kept.untouched).toBe("kept as it is");
  });

  test("what the node didn't serve is asked for again", async () => {
    const served = {
      transactions: new Set<string>(),
      blocks: new Set<bigint>(),
    };
    const { history, asked } = counted(served);
    const kept = withReadCache(history);
    expect(await kept.transaction(signature("late"))).toBeNull();
    expect(await kept.blockTransactions(9n)).toBeNull();
    served.transactions.add("late");
    served.blocks.add(9n);
    expect(await kept.transaction(signature("late"))).toEqual(read("late"));
    expect(await kept.blockTransactions(9n)).toEqual([read("in-9")]);
    expect(asked).toEqual({ transactions: ["late", "late"], blocks: [9n, 9n] });
  });

  test("no more is kept than the limits: the oldest goes first", async () => {
    const { history, asked } = counted({
      transactions: new Set(["a", "b", "c"]),
      blocks: new Set([1n, 2n]),
    });
    const kept = withReadCache(history, { transactions: 2, blocks: 1 });
    for (const name of ["a", "b", "c", "c", "b", "a"])
      await kept.transaction(signature(name));
    // "a" had gone when "c" came; "b" and "c" were still there.
    expect(asked.transactions).toEqual(["a", "b", "c", "a"]);
    for (const slot of [1n, 2n, 2n, 1n]) await kept.blockTransactions(slot);
    expect(asked.blocks).toEqual([1n, 2n, 1n]);
  });
});
