/**
 * chain-history.ts and the job's runtime through @solana/kit's own handling
 * of a node's answers, offline: the global `fetch` is replaced by a function
 * that answers JSON-RPC itself, so nothing leaves the process.
 *
 * The other tests hand the adapter ready-made objects. These ask what they
 * can't: whether kit leaves the indexes the adapter compares
 * (`innerInstructions[].index`, `accountIndex`, `programIdIndex`,
 * `accounts`) as the numbers it expects, in a transaction asked for by
 * itself and in a block read whole; that every reading of one node waits in
 * one line; and that the job's dependencies are made without asking the
 * node anything.
 */
import "./test-env";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import type { Signature } from "@solana/kit";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import { logsOf, type Call } from "../chain/test-runtime";
import {
  createChainHistory,
  createPacedSender,
  REQUEST_SPACING_MS,
} from "./chain-history";
import { indexTokens } from "./index-tokens";
import { createIndexDependencies } from "./index-tokens-runtime";
import { readBenchActions } from "./program-actions";
import { address } from "./test-bench-actions";
import { dlmmNames, ranDlmmCollect } from "./test-dlmm-actions";
import { createMemoryTokenEventStore } from "./token-events-store";
import type { WatchInstruction } from "./token-events-types";

const OFFLINE = "http://offline.invalid/";
const realFetch = globalThis.fetch;

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Uint8Array): string {
  let n = 0n;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  let out = "";
  while (n > 0n) {
    out = ALPHABET[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    out = "1" + out;
  }
  return out;
}

const MINT = address(1);
const WRAPPER = address(90);
const VAULT = address(91);
/**
 * Bench's `dlmm_collect_fees` as it ran (test-dlmm-actions.ts): with what it
 * called on DLMM Pro and the token programs, and its call to itself with
 * its event last.
 */
const collect = ranDlmmCollect(await dlmmNames(), { mint: MINT });
// One instruction of a wrapper program, which calls Bench's collection.
const wrapper: Call = {
  instruction: {
    programAddress: WRAPPER,
    accounts: [address(213), BENCH_PROGRAM_ADDRESS, VAULT],
    data: Uint8Array.of(9),
  },
  body: [collect.call],
};
/** Every instruction that ran, in the node's order, with its stack height. */
const ran: { instruction: WatchInstruction; height: number }[] = [];
const walk = (call: Call, height: number) => {
  ran.push({ instruction: call.instruction, height });
  for (const part of call.body)
    if (typeof part !== "string") walk(part, height + 1);
};
walk(wrapper, 1);
const staticKeys = [address(213), WRAPPER, BENCH_PROGRAM_ADDRESS];
const loadedWritable = [VAULT];
const loadedReadonly = [
  ...new Set(
    ran.flatMap(({ instruction }) => [
      instruction.programAddress,
      ...instruction.accounts,
    ])
  ),
].filter(
  (account) =>
    !staticKeys.includes(account) && !loadedWritable.includes(account)
);
const allKeys = [...staticKeys, ...loadedWritable, ...loadedReadonly];
const indexOf = (account: string) => allKeys.indexOf(account as never);

const tokenBalance = (amount: string) => ({
  accountIndex: 3,
  mint: "So11111111111111111111111111111111111111112",
  owner: address(92),
  programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  uiTokenAmount: {
    amount,
    decimals: 9,
    uiAmount: 9007199254.74,
    uiAmountString: "9007199254.74",
  },
});

/** A transaction as the "json" encoding gives it, by itself or inside a block. */
const wrapped = (name: string) => ({
  version: 0,
  transaction: {
    signatures: [name],
    message: {
      accountKeys: staticKeys,
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 2,
      },
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [
        {
          programIdIndex: 1,
          accounts: [0, 2, 3],
          data: base58(new Uint8Array([9])),
          stackHeight: null,
        },
      ],
      addressTableLookups: [],
    },
  },
  meta: {
    err: null,
    status: { Ok: null },
    fee: 5000,
    preBalances: [],
    postBalances: [],
    innerInstructions: [
      {
        index: 0,
        instructions: ran.slice(1).map(({ instruction, height }) => ({
          programIdIndex: indexOf(instruction.programAddress),
          accounts: instruction.accounts.map(indexOf),
          data: base58(instruction.data),
          stackHeight: height,
        })),
      },
    ],
    logMessages: logsOf([wrapper]).logMessages,
    // Beyond what a double holds.
    preTokenBalances: [tokenBalance("9007199254740993123")],
    postTokenBalances: [tokenBalance("9007199254740993000")],
    loadedAddresses: { writable: loadedWritable, readonly: loadedReadonly },
    computeUnitsConsumed: 60000,
  },
});

/** A transfer of somebody's that is in the same block and calls nothing. */
const plain = {
  version: "legacy",
  transaction: {
    signatures: ["plain"],
    message: {
      accountKeys: [address(60), address(61), address(62)],
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 1,
      },
      recentBlockhash: "11111111111111111111111111111111",
      instructions: [
        {
          programIdIndex: 2,
          accounts: [0, 1],
          data: base58(new Uint8Array([2, 0, 0, 0])),
          stackHeight: null,
        },
      ],
    },
  },
  meta: {
    err: { InstructionError: [0, { Custom: 1 }] },
    status: { Err: { InstructionError: [0, { Custom: 1 }] } },
    fee: 5000,
    preBalances: [],
    postBalances: [],
    innerInstructions: [],
    logMessages: [],
    preTokenBalances: [],
    postTokenBalances: [],
    loadedAddresses: { writable: [], readonly: [] },
  },
};

const blockHead = {
  blockHeight: 400000000,
  blockTime: 1800000000,
  blockhash: "11111111111111111111111111111111",
  parentSlot: 420000122,
  previousBlockhash: "11111111111111111111111111111111",
};

/** An answer that is the node's error, not a result. */
const RPC_ERROR = "rpcError";
/** Whether the node's leader schedule still names the slots asked for. */
let scheduleReaches = true;

/** What the node answers, by method and, for a block, by the detail asked for. */
function answer(method: string, params: unknown[]): unknown {
  switch (method) {
    case "getTransaction":
      return { slot: 420000123, blockTime: 1800000000, ...wrapped("sig") };
    case "getBlock": {
      const details = (params[1] as { transactionDetails?: string })
        .transactionDetails;
      if (details === "full")
        return { ...blockHead, transactions: [plain, wrapped("sig")] };
      return {
        ...blockHead,
        rewards: [
          {
            pubkey: address(150),
            lamports: 1234,
            postBalance: 99,
            rewardType: "Fee",
            commission: null,
          },
        ],
        transactions:
          details === "none"
            ? undefined
            : [
                {
                  version: 0,
                  transaction: {
                    signatures: ["sig"],
                    accountKeys: allKeys.map((pubkey, at) => ({
                      pubkey,
                      signer: at === 0,
                      writable: at === 0 || at === 3,
                      source:
                        at < staticKeys.length ? "transaction" : "lookupTable",
                    })),
                  },
                  meta: {
                    err: null,
                    status: { Ok: null },
                    fee: 5000,
                    preBalances: [],
                    postBalances: [],
                    preTokenBalances: [tokenBalance("500")],
                    postTokenBalances: [tokenBalance("400")],
                  },
                },
              ],
      };
    }
    case "getSlotLeaders":
      // As a node answers for a slot its schedule no longer reaches (mainnet, 2026-12-01).
      if (!scheduleReaches)
        return {
          [RPC_ERROR]: {
            code: -32602,
            message:
              "Invalid slot range: leader schedule for epoch 1091 is unavailable",
          },
        };
      return [address(151)];
    case "getSignaturesForAddress":
      return [
        {
          signature: "sig",
          slot: 420000123,
          err: null,
          memo: null,
          blockTime: 1800000000,
          confirmationStatus: "finalized",
        },
        {
          signature: "bad",
          slot: 420000100,
          err: { InstructionError: [0, { Custom: 6001 }] },
          memo: null,
          blockTime: null,
          confirmationStatus: "finalized",
        },
      ];
    default:
      return null;
  }
}

/** When each request reached the node, and what it asked. */
let requests: { at: number; method: string; params?: unknown[] }[] = [];

beforeAll(() => {
  globalThis.fetch = (async (_input: unknown, init?: { body?: string }) => {
    const { method, id, params } = JSON.parse(init?.body ?? "{}");
    requests.push({ at: performance.now(), method, params });
    const answered = answer(method, params) as { [RPC_ERROR]?: unknown } | null;
    const error = answered?.[RPC_ERROR];
    return new Response(
      JSON.stringify(
        error
          ? { jsonrpc: "2.0", id, error }
          : { jsonrpc: "2.0", id, result: answered }
      ),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});
beforeEach(() => {
  requests = [];
  scheduleReaches = true;
});

/** A history whose requests aren't spaced: the spacing has its own test. */
const unspaced = () =>
  createChainHistory(OFFLINE, createPacedSender({ spacingMs: 0 }));

describe("the adapter on a node's own JSON", () => {
  test("a transaction: the called instruction is among what ran, the amounts are exact, and Bench's collection is read with its event", async () => {
    const transaction = await unspaced().transaction("sig" as Signature);
    if (!transaction) throw new Error("no transaction");
    expect(transaction.slot).toBe(420000123n);
    expect(transaction.blockTime).toBe(1800000000n);
    expect(transaction.failed).toBe(false);
    expect(transaction.accountKeys).toEqual(allKeys);
    // Every instruction that ran, in order, each with its program, its
    // accounts and its data as they were.
    expect(transaction.instructions).toEqual(
      ran.map(({ instruction }) => instruction)
    );
    expect(transaction.instructions?.[1].accounts).toEqual(
      collect.instruction.accounts
    );
    expect(transaction.preTokenBalances).toEqual([
      { accountIndex: 3, amount: 9007199254740993123n },
    ]);
    expect(readBenchActions(transaction, { mint: MINT })).toMatchObject({
      unreadable: false,
      actions: [
        { kind: "fees_collected", event: { feesClaimed: 27_201_511n } },
      ],
    });
  });

  test("a block read whole gives each transaction as it comes by itself, in the block's order", async () => {
    const history = unspaced();
    const alone = await history.transaction("sig" as Signature);
    const block = await history.blockTransactions(420000123n);
    if (!alone || !block) throw new Error("nothing read");
    expect(requests.map(({ method }) => method)).toEqual([
      "getTransaction",
      "getBlock",
    ]);
    expect(block.map(({ signature }) => signature)).toEqual([
      "plain" as Signature,
      "sig" as Signature,
    ]);
    // The same transaction, to the last index and amount.
    expect(block[1]).toEqual(alone);
    // The block's slot and time are each transaction's.
    expect(block[0]).toMatchObject({
      slot: 420000123n,
      blockTime: 1800000000n,
      failed: true,
      accountKeys: [address(60), address(61), address(62)],
      logMessages: [],
    });
    expect(block[0].instructions).toHaveLength(1);
    expect(readBenchActions(block[1], { mint: MINT })).toMatchObject({
      unreadable: false,
      actions: [{ kind: "fees_collected", event: { kept: 13_600_756n } }],
    });
  });

  test("where the schedule no longer names a slot its validator isn't told: never the account the block's fees went to", async () => {
    scheduleReaches = false;
    const history = unspaced();
    const block = await history.block(420000123n);
    if (!block) throw new Error("no block");
    // The node's block names address(150) as its fee reward's account.
    expect(block.leader).toBeNull();
    expect(block.transactions[0].accountKeys).toEqual(allKeys);
    // The block is asked for without its rewards: nothing of them is read.
    const asked = requests.find(({ method }) => method === "getBlock");
    expect(asked?.params?.[1]).toMatchObject({
      transactionDetails: "accounts",
      rewards: false,
    });
    // A slot's leader alone: the schedule is asked, and no block.
    requests = [];
    expect(await history.leader(420000100n)).toBeNull();
    expect(requests.map(({ method }) => method)).toEqual(["getSlotLeaders"]);
    // And where it reaches, the schedule's answer and nothing else.
    scheduleReaches = true;
    requests = [];
    expect(await history.leader(420000100n)).toBe(address(151));
    expect(requests.map(({ method }) => method)).toEqual(["getSlotLeaders"]);
  });

  test("a block with accounts only, its validator from the schedule, and an address's list", async () => {
    const history = unspaced();
    const block = await history.block(420000123n);
    if (!block) throw new Error("no block");
    expect(block.leader).toBe(address(151));
    expect(block.transactions[0].accountKeys).toEqual(allKeys);
    expect(block.transactions[0].preTokenBalances).toEqual([
      { accountIndex: 3, amount: 500n },
    ]);
    expect(block.transactions[0].failed).toBe(false);
    expect(await history.signaturesBefore(VAULT, "x" as Signature, 2)).toEqual([
      {
        signature: "sig" as Signature,
        slot: 420000123n,
        blockTime: 1800000000n,
        failed: false,
      },
      {
        signature: "bad" as Signature,
        slot: 420000100n,
        blockTime: null,
        failed: true,
      },
    ]);
  });
});

describe("one line of requests for one node", () => {
  test("three readings at once send no faster than one would", async () => {
    // Three histories for the same URL, as three tokens' readings make them.
    const histories = [OFFLINE, OFFLINE, OFFLINE].map((url) =>
      createChainHistory(url)
    );
    await Promise.all(
      histories.flatMap((history) => [
        history.transaction("sig" as Signature),
        history.transaction("sig" as Signature),
      ])
    );
    expect(requests).toHaveLength(6);
    const gaps = requests
      .slice(1)
      .map((request, at) => request.at - requests[at].at);
    // A timer may fire a few milliseconds early; a second line of requests
    // would show as gaps near nothing.
    for (const gap of gaps)
      expect(gap).toBeGreaterThan(REQUEST_SPACING_MS - 15);
  });

  test("another node has a line of its own", async () => {
    const first = createChainHistory(OFFLINE);
    const other = createChainHistory("http://other.invalid/");
    await first.transaction("sig" as Signature);
    const before = performance.now();
    await other.transaction("sig" as Signature);
    expect(performance.now() - before).toBeLessThan(REQUEST_SPACING_MS - 15);
  });
});

describe("the job's dependencies", () => {
  test("are made without asking the node anything, and a report runs while it can't be reached", async () => {
    const printed: string[] = [];
    const dependencies = createIndexDependencies({
      rpcUrl: OFFLINE,
      store: createMemoryTokenEventStore(),
      print: (line) => printed.push(line),
    });
    expect(requests).toEqual([]);
    // A node that answers nothing from here on.
    const offline = globalThis.fetch;
    globalThis.fetch = (async () => {
      requests.push({ at: performance.now(), method: "unreachable" });
      throw new Error("unreachable");
    }) as unknown as typeof fetch;
    try {
      expect(await indexTokens(dependencies, { mode: "report" })).toEqual({
        ok: true,
      });
    } finally {
      globalThis.fetch = offline;
    }
    // All a report asks of the chain: which tokens are retired. Asked once;
    // without the answer the report says so and leaves no row out.
    expect(requests.map(({ method }) => method)).toEqual(["unreachable"]);
    expect(printed).toEqual([
      "[index-tokens] which tokens are retired can't be read now: their rows are shown too",
      "[index-tokens] report: 0 findings waiting for a decision, 0 pulls unchecked for more than an hour, 0 transactions not read whole",
    ]);
  });
});
