import { describe, expect, spyOn, test } from "bun:test";
import {
  SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR,
  SolanaError,
  type Address,
  type Signature,
} from "@solana/kit";
import { toChainTransaction, type RpcTransaction } from "../chain/transactions";
import recordedRun from "../server/test-fixtures/program-actions/dlmm-e2e.json";
import {
  createTokenHistoryReader,
  HISTORY_LIST_PAGE,
  HISTORY_READ_TIMEOUT_MS,
  HISTORY_REQUEST_SPACING_MS,
  HISTORY_TOO_MANY_PAUSES_MS,
  HistoryStopped,
  listNewer,
  pacedReader,
  type HistoryEntry,
  type TokenHistoryReader,
} from "./history";
import { addressOf, signatureOf } from "./test-history";

/**
 * history.ts: the browser's reader of a wallet's history (over a fake
 * `fetch`, which answers as a node does), its pacing and its quiet, and how
 * an address's list is read (over a reader that answers from a list).
 */

const ACCOUNT = addressOf(4, 1);

// ---------------------------------------------------------------- the browser's own reader

/** `fetch`, answering each JSON-RPC request with `answer(method, params)`; the requests are written down. */
function fakeNode(answer: (method: string, params: unknown[]) => unknown) {
  const requests: { method: string; params: unknown[] }[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    _input: string | URL | Request,
    init?: RequestInit
  ) => {
    const body = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    requests.push({ method: body.method, params: body.params });
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: body.id,
        result: answer(body.method, body.params),
      }),
      { headers: { "content-type": "application/json" } }
    );
  }) as unknown as typeof fetch);
  return { requests, restore: () => spy.mockRestore() };
}

describe("the browser's own reader", () => {
  test("a list: newest first at 'confirmed', `before` and `until` only where given, and what each entry says", async () => {
    const before = signatureOf(1);
    const until = signatureOf(2);
    const node = fakeNode(() => [
      {
        signature: signatureOf(3),
        slot: 7,
        blockTime: 1_794_400_000,
        err: null,
        memo: null,
        confirmationStatus: "finalized",
        transactionIndex: 4,
      },
      {
        signature: signatureOf(4),
        slot: 6,
        blockTime: null,
        err: { InstructionError: [0, "Custom"] },
        memo: null,
        confirmationStatus: "confirmed",
      },
    ]);
    try {
      const reader = createTokenHistoryReader("https://rpc.example");
      expect(
        await reader.signatures(ACCOUNT, { before, until, limit: 20 })
      ).toEqual([
        {
          signature: signatureOf(3),
          slot: 7n,
          blockTime: 1_794_400_000n,
          failed: false,
          finalized: true,
          index: 4,
        },
        {
          signature: signatureOf(4),
          slot: 6n,
          blockTime: null,
          failed: true,
          finalized: false,
          index: null,
        },
      ]);
      await reader.signatures(ACCOUNT, {
        before: null,
        until: null,
        limit: 1_000,
      });
      expect(node.requests).toEqual([
        {
          method: "getSignaturesForAddress",
          params: [
            ACCOUNT,
            { commitment: "confirmed", limit: 20, before, until },
          ],
        },
        {
          method: "getSignaturesForAddress",
          params: [ACCOUNT, { commitment: "confirmed", limit: 1_000 }],
        },
      ]);
    } finally {
      node.restore();
    }
  });

  test("a transaction: 'json', every version up to 1, at 'confirmed', in the browser's form with its mints and owners", async () => {
    // The end-to-end run's DLMM Pro pull, as the node recorded it
    // (test-fixtures/program-actions/dlmm-e2e.json).
    const [signature, recorded] = Object.entries(recordedRun.transactions).find(
      ([key]) => key.startsWith("3hNYykqe")
    )!;
    const node = fakeNode((_, [asked]) =>
      asked === signature ? recorded : null
    );
    try {
      const reader = createTokenHistoryReader("https://rpc.example");
      const found = await reader.transaction(signature as Signature);
      expect(found).toEqual(
        toChainTransaction(signature as Signature, {
          ...(recorded as unknown as RpcTransaction),
          slot: BigInt(recorded.slot),
          blockTime: BigInt(recorded.blockTime!),
        })
      );
      // An account of the token's state after the pull, with its mint and
      // its owner.
      expect(found!.postTokenBalances).toContainEqual({
        accountIndex: 9,
        amount: 3n,
        mint: recordedRun.mint as Address,
        owner: "BMUqpnTGqieTmbbDNczM3EX73MCuDfgNz86vbKW7coVm" as Address,
      });
      expect(await reader.transaction(signatureOf(9))).toBeNull();
      expect(node.requests[0]).toEqual({
        method: "getTransaction",
        params: [
          signature,
          {
            commitment: "confirmed",
            maxSupportedTransactionVersion: 1,
            encoding: "json",
          },
        ],
      });
    } finally {
      node.restore();
    }
  });

  test("a node that doesn't answer is given up after the read's time, whatever was asked of it", async () => {
    let asked = 0;
    const spy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      asked += 1;
      // A node that never answers: only the read's own time ends it.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      });
    }) as unknown as typeof fetch);
    try {
      const reader = createTokenHistoryReader("https://rpc.example", 20);
      const started = Date.now();
      for (const read of [
        () =>
          reader.signatures(ACCOUNT, { before: null, until: null, limit: 1 }),
        () => reader.transaction(signatureOf(1)),
      ])
        expect(
          await read().then(
            () => "answered",
            () => "given up"
          )
        ).toBe("given up");
      expect(asked).toBe(2);
      expect(Date.now() - started).toBeLessThan(5_000);
      // What a browser's read gets: as the trade box's reads.
      expect(HISTORY_READ_TIMEOUT_MS).toBe(15_000);
    } finally {
      spy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------- paced, and quiet

/** A clock that only moves when the reader sleeps. */
function clock() {
  const slept: number[] = [];
  let now = 1_000_000;
  return {
    slept,
    now: () => now,
    sleep: async (ms: number) => {
      slept.push(ms);
      now += ms;
    },
    pass: (ms: number) => {
      now += ms;
    },
  };
}

/** A reader whose every answer is `answer()`, which writes down when each request left. */
function countingReader(time: { now(): number }, answer: () => unknown) {
  const sent: number[] = [];
  const reader: TokenHistoryReader = {
    async signatures() {
      sent.push(time.now());
      return answer() as HistoryEntry[];
    },
    async transaction() {
      sent.push(time.now());
      return answer() as null;
    },
  };
  return { reader, sent };
}

const tooMany = () =>
  new SolanaError(SOLANA_ERROR__RPC__TRANSPORT_HTTP_ERROR, {
    headers: new Headers(),
    message: "Too Many Requests",
    statusCode: 429,
  });

describe("paced, and quiet when the site is", () => {
  test("requests leave 250 ms apart at the least, one at a time", async () => {
    const time = clock();
    const { reader, sent } = countingReader(time, () => null);
    const paced = pacedReader(reader, { ...time, paused: () => false });
    await paced.transaction(signatureOf(1));
    await paced.transaction(signatureOf(2));
    time.pass(100);
    await paced.transaction(signatureOf(3));
    time.pass(400);
    await paced.transaction(signatureOf(4));
    expect(HISTORY_REQUEST_SPACING_MS).toBe(250);
    expect(sent.map((at) => at - sent[0])).toEqual([0, 250, 500, 900]);
    expect(time.slept).toEqual([250, 150]);
    // Asked at once, still one after the other.
    const before = sent.length;
    await Promise.all([
      paced.transaction(signatureOf(5)),
      paced.transaction(signatureOf(6)),
    ]);
    expect(sent.length - before).toBe(2);
    expect(sent.at(-1)! - sent.at(-2)!).toBe(250);
  });

  test("`paused()` is asked right before every request: once it is true nothing more goes out, and the reader says it stopped", async () => {
    const time = clock();
    const { reader, sent } = countingReader(time, () => []);
    let quiet = false;
    let asked = 0;
    const paced = pacedReader(reader, {
      ...time,
      paused: () => {
        asked += 1;
        return quiet;
      },
    });
    await paced.signatures(ACCOUNT, { before: null, until: null, limit: 1 });
    expect([sent.length, asked]).toEqual([1, 1]);
    quiet = true;
    for (const read of [
      () => paced.signatures(ACCOUNT, { before: null, until: null, limit: 1 }),
      () => paced.transaction(signatureOf(1)),
    ])
      await expect(read()).rejects.toBeInstanceOf(HistoryStopped);
    expect(sent.length).toBe(1);
    // Each was asked once, right before it would have gone out.
    expect(asked).toBe(3);
  });

  test("the switch is asked after the wait for the spacing, not before it", async () => {
    const time = clock();
    const { reader, sent } = countingReader(time, () => null);
    let quiet = false;
    const paced = pacedReader(reader, {
      now: time.now,
      // The site goes quiet while the reader waits its 250 ms.
      sleep: async (ms) => {
        quiet = true;
        await time.sleep(ms);
      },
      paused: () => quiet,
    });
    await paced.transaction(signatureOf(1));
    await expect(paced.transaction(signatureOf(2))).rejects.toBeInstanceOf(
      HistoryStopped
    );
    expect(sent.length).toBe(1);
  });

  test("a request refused as one too many goes again after 1, 2 and 4 seconds, asking the switch each time; then the refusal is passed on", async () => {
    const time = clock();
    let tries = 0;
    const { reader, sent } = countingReader(time, () => {
      tries += 1;
      throw tooMany();
    });
    const paced = pacedReader(reader, { ...time, paused: () => false });
    await expect(paced.transaction(signatureOf(1))).rejects.toBeInstanceOf(
      SolanaError
    );
    expect(HISTORY_TOO_MANY_PAUSES_MS).toEqual([1_000, 2_000, 4_000]);
    expect(tries).toBe(4);
    expect(time.slept).toEqual([1_000, 2_000, 4_000]);
    expect(sent.map((at) => at - sent[0])).toEqual([0, 1_000, 3_000, 7_000]);

    // Once quiet, no try goes out.
    const quietTime = clock();
    let quiet = false;
    const second = countingReader(quietTime, () => {
      quiet = true;
      throw tooMany();
    });
    const pacedQuiet = pacedReader(second.reader, {
      ...quietTime,
      paused: () => quiet,
    });
    await expect(pacedQuiet.transaction(signatureOf(1))).rejects.toBeInstanceOf(
      HistoryStopped
    );
    expect(second.sent.length).toBe(1);
  });

  test("any other failure is passed on at once, and a refusal that came once is followed by the answer", async () => {
    const time = clock();
    const { reader, sent } = countingReader(time, () => {
      throw new Error("down");
    });
    const paced = pacedReader(reader, { ...time, paused: () => false });
    await expect(paced.transaction(signatureOf(1))).rejects.toThrow("down");
    expect(sent.length).toBe(1);

    let refused = false;
    const once = countingReader(time, () => {
      if (!refused) {
        refused = true;
        throw tooMany();
      }
      return null;
    });
    expect(
      await pacedReader(once.reader, {
        ...time,
        paused: () => false,
      }).transaction(signatureOf(1))
    ).toBeNull();
    expect(once.sent.length).toBe(2);
  });
});

// ---------------------------------------------------------------- an address's list

/** `n` entries, newest first, two to a slot from `slot` down. */
function entries(n: number, slot = 10_000n, offset = 0): HistoryEntry[] {
  return Array.from({ length: n }, (_, at) => ({
    signature: signatureOf(offset + at),
    slot: slot - BigInt(Math.floor(at / 2)),
    blockTime: null,
    failed: false,
    finalized: true,
    index: null,
  }));
}

/** A reader over one list (newest first), answering as a node does; `cap` gives fewer than asked for. */
function listReader(
  list: readonly HistoryEntry[],
  options: { cap?: number; ignoresUntil?: boolean; extra?: number } = {}
) {
  const asked: string[] = [];
  const reader: TokenHistoryReader = {
    async signatures(_, { before, until, limit }) {
      asked.push(
        `before=${before ? list.findIndex((e) => e.signature === before) : "-"} until=${until ? list.findIndex((e) => e.signature === until) : "-"} limit=${limit}`
      );
      const from = before
        ? list.findIndex((entry) => entry.signature === before) + 1
        : 0;
      const page: HistoryEntry[] = [];
      const most = Math.min(limit, options.cap ?? limit) + (options.extra ?? 0);
      for (let at = from; at < list.length && page.length < most; at++) {
        if (list[at].signature === until && !options.ignoresUntil) break;
        page.push(list[at]);
      }
      return page;
    },
    async transaction() {
      throw new Error("not asked for here");
    },
  };
  return { reader, asked };
}

const FROM_NOTHING = { until: null, after: null };

describe("an address's list", () => {
  test("read to its end, the oldest first: only an empty page is the end", async () => {
    const list = entries(5);
    const { reader, asked } = listReader(list, { cap: 2 });
    expect(await listNewer(reader, ACCOUNT, FROM_NOTHING, 2_000)).toEqual(
      [...list].reverse()
    );
    expect(asked).toEqual([
      "before=- until=- limit=1000",
      "before=1 until=- limit=1000",
      "before=3 until=- limit=1000",
      "before=4 until=- limit=1000",
    ]);
  });

  test("1,000 entries a request: a list of 1,500 is three requests, the last for what is left and one more", async () => {
    expect(HISTORY_LIST_PAGE).toBe(1_000);
    const list = entries(1_500);
    const { reader, asked } = listReader(list);
    const read = await listNewer(reader, ACCOUNT, FROM_NOTHING, 2_000);
    expect(read).toHaveLength(1_500);
    expect(read).toEqual([...list].reverse());
    expect(asked).toEqual([
      "before=- until=- limit=1000",
      "before=999 until=- limit=1000",
      "before=1499 until=- limit=501",
    ]);
  });

  test("with what an earlier visit took in: only what is newer, down to it", async () => {
    // Two entries a slot: the earlier visit took in slot 9,998 whole.
    const list = entries(6);
    const { reader, asked } = listReader(list);
    expect(
      await listNewer(
        reader,
        ACCOUNT,
        { until: list[4].signature, after: list[4].slot },
        2_000
      )
    ).toEqual([list[3], list[2], list[1], list[0]]);
    expect(asked).toEqual([
      "before=- until=4 limit=1000",
      "before=3 until=4 limit=1000",
    ]);
  });

  test("a node that gives the entry taken in: the list ends there", async () => {
    const list = entries(6, 10_000n);
    const { reader, asked } = listReader(list, { ignoresUntil: true });
    expect(
      await listNewer(
        reader,
        ACCOUNT,
        { until: list[3].signature, after: 9_998n },
        2_000
      )
    ).toEqual([list[2], list[1], list[0]]);
    expect(asked).toHaveLength(1);
  });

  test("an entry in a slot taken in whole before: the list is behind what was kept", async () => {
    const list = entries(6, 10_000n);
    // A node that doesn't know the entry taken in, and goes on past it.
    const { reader } = listReader(list, { ignoresUntil: true });
    expect(
      await listNewer(
        reader,
        ACCOUNT,
        { until: signatureOf(99), after: 9_998n },
        2_000
      )
    ).toBe("behind");
    // In the very slot taken in whole too.
    expect(
      await listNewer(
        listReader(entries(2, 9_998n)).reader,
        ACCOUNT,
        { until: null, after: 9_998n },
        2_000
      )
    ).toBe("behind");
  });

  test("more entries than allowed: the read asks for one past them, and says the list is too long", async () => {
    const list = entries(5);
    const { reader, asked } = listReader(list, { cap: 2 });
    expect(await listNewer(reader, ACCOUNT, FROM_NOTHING, 3)).toBe("too-long");
    expect(asked).toEqual([
      "before=- until=- limit=4",
      "before=1 until=- limit=2",
    ]);
    // Exactly as many as allowed: one more request finds the end.
    const four = entries(4);
    const exact = listReader(four);
    expect(await listNewer(exact.reader, ACCOUNT, FROM_NOTHING, 4)).toEqual(
      [...four].reverse()
    );
    expect(exact.asked).toEqual([
      "before=- until=- limit=5",
      "before=3 until=- limit=1",
    ]);
  });

  test("a list that isn't newest first, repeats an entry, or gives more than asked: unreadable", async () => {
    const list = entries(4);
    const swapped = [list[1], list[2], list[0], list[3]];
    expect(
      await listNewer(listReader(swapped).reader, ACCOUNT, FROM_NOTHING, 10)
    ).toBe("unreadable");
    const repeating: TokenHistoryReader = {
      ...listReader(list).reader,
      async signatures(_, { before }) {
        return before ? [list[0]] : [list[0], list[1]];
      },
    };
    expect(await listNewer(repeating, ACCOUNT, FROM_NOTHING, 10)).toBe(
      "unreadable"
    );
    expect(
      await listNewer(
        listReader(list, { cap: 1, extra: 1 }).reader,
        ACCOUNT,
        FROM_NOTHING,
        0
      )
    ).toBe("unreadable");
  });

  test("an empty list: nothing", async () => {
    expect(
      await listNewer(listReader([]).reader, ACCOUNT, FROM_NOTHING, 10)
    ).toEqual([]);
  });
});
