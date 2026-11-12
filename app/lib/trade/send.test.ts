import { describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  type Base64EncodedWireTransaction,
  createNoopSigner,
  createTransactionMessage,
  fillTransactionMessageProvisoryResourceLimits,
  getBase58Encoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getTransactionMessageComputeUnitLimit,
  getTransactionMessageLoadedAccountsDataSizeLimit,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM,
  SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
  SolanaError,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type TransactionSigner,
} from "@solana/kit";
import { computeUnitBudget, loadedDataBudget } from "../pull-keys/transactions";
import {
  createTradeNetwork,
  NotTakenError,
  programErrorOf,
  sendTrade,
  TRADE_FOLLOW_MS,
  TRADE_POLL_MS,
  TRADE_REQUEST_TIMEOUT_MS,
  TRADE_SEND_ATTEMPTS,
  TradeSendError,
  type TradeNetwork,
  type TradeStage,
} from "./send";

const WALLET = "7T4JaAi5yCMTo3oZ7WT8q6MuMpdjG7qWmfzNkZKvVn7a" as Address;
const OTHER = "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B" as Address;
const SYSTEM_PROGRAM = "11111111111111111111111111111111" as Address;
const BLOCKHASH = "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N" as Blockhash;
const SIGNATURE =
  "62zh8oUZNUAEKTzC2goeSPmtmh6h9CvCZS6jjd47baKWsTGsejL4gh4BM26dQZa936xxcFYUwUunBZaaoWthmkVa" as Signature;

/** `transaction` with the wallet's signature on it: the bytes of SIGNATURE. */
function signedBy(transaction: Uint8Array, wallet: Address = WALLET) {
  const decoded = getTransactionDecoder().decode(transaction);
  return new Uint8Array(
    getTransactionEncoder().encode({
      ...decoded,
      signatures: {
        ...decoded.signatures,
        [wallet]: getBase58Encoder().encode(SIGNATURE) as SignatureBytes,
      },
    })
  );
}

/** One instruction the wallet signs: a transfer of a lamport. */
const instructions = async (
  trader: TransactionSigner
): Promise<Instruction[]> => [
  {
    programAddress: SYSTEM_PROGRAM,
    accounts: [
      {
        address: trader.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: trader,
      },
      { address: OTHER, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.of(2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0),
  } as Instruction,
];

/**
 * A network and a wallet a test steers: what each step answers, and what
 * was asked of them, in order.
 */
function world() {
  const state = {
    time: 1_762_810_830_000,
    height: 1_000n,
    /** The tip's slot, and how many slots the node that answers for the status is behind it. */
    slot: 5_000n,
    statusLag: 0n,
    /** What the node says of the transaction, by poll; the last one repeats. */
    statuses: [{ confirmed: true, err: null }] as Array<
      { confirmed: boolean; err: unknown } | null | "fails"
    >,
    simulation: null as unknown,
    signing: null as unknown,
    /** What the wallet returns for the transaction it is given. */
    signs: ((transaction) => signedBy(transaction)) as (
      transaction: Uint8Array
    ) => Uint8Array,
    /** What each send is answered with, in order; the last one repeats. Null: taken. */
    sending: [null] as unknown[],
    asked: [] as string[],
    signedWith: [] as Array<{ wallet: Address; transaction: Uint8Array }>,
    sent: [] as string[],
    stages: [] as TradeStage[],
    polls: 0,
  };
  const network: TradeNetwork = {
    async latestBlockhash() {
      state.asked.push("blockhash");
      return { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n };
    },
    withLimits: (async (message: unknown) => {
      state.asked.push("simulate");
      if (state.simulation) throw state.simulation;
      return message;
    }) as TradeNetwork["withLimits"],
    async send(wire) {
      const sends = state.asked.filter((one) => one === "send").length;
      state.asked.push("send");
      state.sent.push(wire);
      const answer = state.sending[Math.min(sends, state.sending.length - 1)];
      if (answer) throw answer;
    },
    async status(signature) {
      expect(signature).toBe(SIGNATURE);
      const status =
        state.statuses[Math.min(state.polls, state.statuses.length - 1)];
      state.polls += 1;
      if (status === "fails") throw new Error("fetch failed: rpc-secret");
      return { slot: state.slot - state.statusLag, status };
    },
    async tip() {
      return { slot: state.slot, blockHeight: state.height };
    },
  };
  const send = () =>
    sendTrade(
      {
        network,
        sign: async (wallet, transaction) => {
          state.asked.push("sign");
          if (state.signing) throw state.signing;
          state.signedWith.push({ wallet, transaction });
          return state.signs(transaction);
        },
        onStage: (stage) => state.stages.push(stage),
        sleep: async (ms) => {
          state.time += ms;
          state.height += 2n;
          state.slot += 2n;
        },
        now: () => state.time,
      },
      { wallet: WALLET, instructions }
    );
  const failure = async () => {
    const error = await send().then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(TradeSendError);
    return error as TradeSendError;
  };
  return { state, send, failure };
}

describe("sending a trade from the member's browser", () => {
  test("simulated, signed by the member's wallet, sent, and followed until it is confirmed", async () => {
    const w = world();
    w.state.statuses = [
      null,
      { confirmed: false, err: null },
      { confirmed: true, err: null },
    ];
    expect(await w.send()).toBe(SIGNATURE);
    // Nothing is signed before the simulation, and nothing sent before the signature.
    expect(w.state.asked).toEqual(["blockhash", "simulate", "sign", "send"]);
    expect(w.state.stages).toEqual([
      "simulating",
      "signing",
      "sending",
      "confirming",
    ]);
    expect(w.state.polls).toBe(3);

    // What the wallet was asked to sign: one transaction, paid by the
    // member's own wallet, which is its only signer.
    const [{ wallet, transaction }] = w.state.signedWith;
    expect(wallet).toBe(WALLET);
    const decoded = getTransactionDecoder().decode(transaction);
    expect(Object.keys(decoded.signatures)).toEqual([WALLET]);
    const message = getCompiledTransactionMessageDecoder().decode(
      decoded.messageBytes
    );
    expect(message.staticAccounts[0]).toBe(WALLET);
    expect(message.staticAccounts).toContain(OTHER);
    // And what was sent is what the wallet returned: that transaction, signed.
    expect(w.state.sent).toHaveLength(1);
    expect([...getBase64Encoder().encode(w.state.sent[0])]).toEqual([
      ...signedBy(transaction),
    ]);
  });

  test("a trade the simulation refuses is neither signed nor sent, and the program's error is named by its number", async () => {
    const w = world();
    w.state.simulation = Object.assign(new Error("Failed to estimate"), {
      cause: {
        context: { err: { InstructionError: [3, { Custom: 6002 }] } },
      },
    });
    const error = await w.failure();
    expect([error.failure, error.programError, error.signature]).toEqual([
      "refused",
      6002,
      null,
    ]);
    expect(w.state.asked).toEqual(["blockhash", "simulate"]);
    expect(w.state.stages).toEqual(["simulating"]);
    // The error says nothing of what the node wrote.
    expect(error.message).toBe("The trade ended as refused");
  });

  test("a simulation that couldn't be run says nothing about the trade: unchecked, and nothing signed", async () => {
    // The node doesn't answer, or answers something that is no simulation.
    for (const failure of [
      new TypeError("fetch failed: https://rpc.example/?api-key=secret"),
      new Error("HTTP error (429): Too Many Requests"),
      "boom",
      null,
    ]) {
      const w = world();
      w.state.simulation = failure ?? new Error("x");
      const error = await w.failure();
      expect([error.failure, error.programError, error.signature]).toEqual([
        "unchecked",
        null,
        null,
      ]);
      expect(w.state.asked).toEqual(["blockhash", "simulate"]);
      expect(error.message).not.toContain("secret");
    }
    // A trade that failed in the simulation before any program ran is
    // refused all the same: the chain's own word (the wallet's rent, say).
    const w = world();
    w.state.simulation = new SolanaError(
      SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
      { unitsConsumed: 150n } as never
    );
    const refused = await w.failure();
    expect([refused.failure, refused.programError]).toEqual(["refused", null]);
  });

  test("a wallet that doesn't sign: nothing is sent", async () => {
    const w = world();
    w.state.signing = new Error("The signing session has ended");
    const error = await w.failure();
    expect([error.failure, error.programError]).toEqual(["not_signed", null]);
    expect(w.state.asked).toEqual(["blockhash", "simulate", "sign"]);
    expect(w.state.sent).toEqual([]);
  });

  test("only the transaction that was simulated is sent, with the wallet's signature on it", async () => {
    // Returned as it was given: no signature on it.
    const unsigned = world();
    unsigned.state.signs = (transaction) => transaction;
    // Signed, but another transaction: one byte of its message differs.
    const another = world();
    another.state.signs = (transaction) => {
      const decoded = getTransactionDecoder().decode(transaction);
      const messageBytes = Uint8Array.from(decoded.messageBytes);
      messageBytes[messageBytes.length - 1] ^= 1;
      return signedBy(
        new Uint8Array(
          getTransactionEncoder().encode({
            ...decoded,
            messageBytes:
              messageBytes as unknown as typeof decoded.messageBytes,
          })
        )
      );
    };
    // Not a transaction at all.
    const garbage = world();
    garbage.state.signs = () => Uint8Array.of(1, 2, 3);
    for (const w of [unsigned, another, garbage]) {
      const error = await w.failure();
      expect([error.failure, error.signature]).toEqual(["not_signed", null]);
      expect(w.state.sent).toEqual([]);
      expect(w.state.asked).toEqual(["blockhash", "simulate", "sign"]);
    }
  });

  test("a node that answers it won't take the transaction: not sent, and not asked after", async () => {
    const w = world();
    w.state.sending = [
      new NotTakenError(
        new Error(
          "Transaction simulation failed: custom program error: 0x1773 at rpc-secret"
        )
      ),
    ];
    const error = await w.failure();
    expect([error.failure, error.programError, error.signature]).toEqual([
      "not_sent",
      6003,
      null,
    ]);
    expect(error.message).not.toContain("rpc-secret");
    expect(w.state.sent).toHaveLength(1);
    expect(w.state.polls).toBe(0);
  });

  test("a send without an answer is tried again, and the trade is followed: it may have gone out", async () => {
    // The second try is answered.
    const answered = world();
    answered.state.sending = [new Error("fetch failed"), null];
    answered.state.statuses = [null, { confirmed: true, err: null }];
    expect(await answered.send()).toBe(SIGNATURE);
    expect(answered.state.sent).toHaveLength(2);
    // The same signed transaction each time: it can't trade twice.
    expect(new Set(answered.state.sent).size).toBe(1);

    // No try is answered, and the trade landed all the same.
    const silent = world();
    silent.state.sending = [new Error("fetch failed")];
    silent.state.statuses = [null, null, { confirmed: true, err: null }];
    expect(await silent.send()).toBe(SIGNATURE);
    expect(silent.state.sent).toHaveLength(TRADE_SEND_ATTEMPTS);
    expect(silent.state.stages.at(-1)).toBe("confirming");

    // No try is answered, and it never shows: said only once the chain is
    // past the last block it could land in.
    const lost = world();
    lost.state.sending = [new Error("429")];
    lost.state.statuses = [null];
    const error = await lost.failure();
    expect([error.failure, error.signature]).toEqual(["expired", SIGNATURE]);
  });

  test("a refusal after a send without an answer doesn't say that nothing was sent", async () => {
    const w = world();
    // The first try got no answer; the second is refused as a transaction
    // the node has seen already.
    w.state.sending = [
      new Error("fetch failed"),
      new NotTakenError({ err: "AlreadyProcessed" }),
    ];
    w.state.statuses = [{ confirmed: true, err: null }];
    expect(await w.send()).toBe(SIGNATURE);
    expect(w.state.sent).toHaveLength(2);
  });

  test("a trade that landed and was refused by the program: failed, with its number and its signature", async () => {
    const w = world();
    w.state.statuses = [
      null,
      { confirmed: true, err: { InstructionError: [3, { Custom: 6002 }] } },
    ];
    const error = await w.failure();
    expect([error.failure, error.programError, error.signature]).toEqual([
      "failed",
      6002,
      SIGNATURE,
    ]);
  });

  test("a failure that isn't confirmed is no failure yet: the same transaction can still land", async () => {
    // Seen failing in a block that is still being voted on, which is then
    // dropped; in the block that stays, the trade fills.
    const w = world();
    w.state.statuses = [
      { confirmed: false, err: { InstructionError: [4, { Custom: 6002 }] } },
      { confirmed: false, err: { InstructionError: [4, { Custom: 6002 }] } },
      { confirmed: true, err: null },
    ];
    expect(await w.send()).toBe(SIGNATURE);
    expect(w.state.polls).toBe(3);

    // And one that stays failed is failed once it is confirmed, not before.
    const failed = world();
    failed.state.statuses = [
      { confirmed: false, err: { InstructionError: [4, { Custom: 6002 }] } },
      { confirmed: true, err: { InstructionError: [4, { Custom: 6002 }] } },
    ];
    const error = await failed.failure();
    expect([error.failure, error.programError]).toEqual(["failed", 6002]);
    expect(failed.state.polls).toBe(2);
  });

  test("never seen, and the chain is past the last block it could land in: expired", async () => {
    const w = world();
    w.state.statuses = [null];
    const error = await w.failure();
    expect([error.failure, error.signature]).toEqual(["expired", SIGNATURE]);
    // It was asked after until the height had passed 1,150 twice in a row:
    // 2 blocks a second here.
    expect(w.state.polls).toBe(78);
    expect(w.state.height).toBe(1_154n);
  });

  test("a node that is behind can't say that a trade expired", async () => {
    // The node that answers for the status is ten slots behind the tip:
    // what it hasn't seen counts only once it is itself past the end.
    const behind = world();
    behind.state.statuses = [null];
    behind.state.statusLag = 10n;
    const late = await behind.failure();
    expect(late.failure).toBe("expired");
    // Five polls later than with a node that keeps up (two slots a poll).
    expect(behind.state.polls).toBe(83);

    // One that never catches up says nothing: the trade stays unknown.
    const stuck = world();
    stuck.state.statuses = [null];
    stuck.state.statusLag = 1_000_000n;
    const unknown = await stuck.failure();
    expect([unknown.failure, unknown.signature]).toEqual([
      "unknown",
      SIGNATURE,
    ]);

    // And a trade it sees after all, once it has caught up, landed.
    const caughtUp = world();
    caughtUp.state.height = 1_151n;
    caughtUp.state.statusLag = 6n;
    caughtUp.state.statuses = [
      null,
      null,
      null,
      { confirmed: true, err: null },
    ];
    expect(await caughtUp.send()).toBe(SIGNATURE);
  });

  test("unseen past the last block once, then seen: not expired", async () => {
    const w = world();
    w.state.height = 1_151n;
    // One node is behind: it hasn't seen the trade that another has confirmed.
    w.state.statuses = [null, { confirmed: true, err: null }];
    expect(await w.send()).toBe(SIGNATURE);
    expect(w.state.polls).toBe(2);
  });

  test("seen but not confirmed is waited for past the blockhash; a request that fails says nothing", async () => {
    const w = world();
    w.state.statuses = [
      "fails",
      "fails",
      ...Array.from({ length: 90 }, () => ({ confirmed: false, err: null })),
      { confirmed: true, err: null },
    ];
    expect(await w.send()).toBe(SIGNATURE);
    expect(w.state.polls).toBe(93);
  });

  test("sent and never heard of again within two minutes: unknown, with the signature to look it up", async () => {
    const w = world();
    // The node keeps failing: neither seen nor known to have expired.
    w.state.statuses = ["fails"];
    const error = await w.failure();
    expect([error.failure, error.signature]).toEqual(["unknown", SIGNATURE]);
    expect(w.state.polls).toBe(TRADE_FOLLOW_MS / TRADE_POLL_MS + 1);
  });
});

describe("the number of a program's own error", () => {
  test("from an instruction error, however deep it sits", () => {
    expect(programErrorOf({ InstructionError: [2, { Custom: 6002 }] })).toBe(
      6002
    );
    expect(
      programErrorOf({
        context: { err: { InstructionError: [0, { Custom: 1 }] } },
      })
    ).toBe(1);
    const nested = Object.assign(new Error("outer"), {
      cause: Object.assign(new Error("inner"), {
        context: {
          unitsConsumed: 5n,
          err: { InstructionError: [4, { Custom: 6003 }] },
        },
      }),
    });
    expect(programErrorOf(nested)).toBe(6003);
    expect(programErrorOf({ Custom: 7n })).toBe(7);
  });

  test("from a failed simulation as @solana/kit reports it", () => {
    const failed = new SolanaError(
      SOLANA_ERROR__TRANSACTION__FAILED_WHEN_SIMULATING_TO_ESTIMATE_RESOURCE_LIMITS,
      // The simulation's other figures aren't looked at. No log names the
      // error: it is read from the cause.
      {
        unitsConsumed: 41_000n,
        cause: new SolanaError(SOLANA_ERROR__INSTRUCTION_ERROR__CUSTOM, {
          code: 6002,
          index: 4,
        }),
      } as never
    );
    expect(programErrorOf(failed)).toBe(6002);
  });

  test("from a log line or a message", () => {
    expect(
      programErrorOf({
        logs: [
          "Program cpamd invoke [1]",
          "Program cpamd failed: custom program error: 0x1772",
        ],
      })
    ).toBe(6002);
    expect(programErrorOf(new Error("failed: custom program error: 0x1"))).toBe(
      1
    );
  });

  test("none where there is none", () => {
    for (const not of [
      null,
      undefined,
      "",
      42,
      new Error("fetch failed"),
      { InstructionError: [0, "InsufficientFunds"] },
      { err: "BlockhashNotFound" },
      [],
    ])
      expect(programErrorOf(not)).toBeNull();
    // An object that names itself doesn't hang it.
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(programErrorOf(loop)).toBeNull();
  });
});

describe("the browser's own network", () => {
  test("a trade's limits are what the simulation used, with headroom: a trade that lands behind someone else's needs a little more", async () => {
    const asked: string[] = [];
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const call = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
      };
      asked.push(call.method);
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: call.id,
          result: {
            context: { slot: 1 },
            value: {
              err: null,
              logs: [],
              accounts: null,
              unitsConsumed: 43_683,
              loadedAccountsDataSize: 1_638_774,
              returnData: null,
              innerInstructions: null,
              replacementBlockhash: null,
            },
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch);
    try {
      const trader = createNoopSigner(WALLET);
      const message = pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(trader, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n },
            m
          ),
        (m) => appendTransactionMessageInstructions([], m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      );
      const limited = await createTradeNetwork(
        "https://rpc.example"
      ).withLimits(message);
      expect(asked).toEqual(["simulateTransaction"]);
      // 10% and 1,000 units more than measured; the data up to the next 32 KiB.
      expect(getTransactionMessageComputeUnitLimit(limited)).toBe(
        computeUnitBudget(43_683)
      );
      expect(computeUnitBudget(43_683)).toBe(49_052);
      expect(getTransactionMessageLoadedAccountsDataSizeLimit(limited)).toBe(
        loadedDataBudget(1_638_774)
      );
      expect(loadedDataBudget(1_638_774)).toBe(1_671_168);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test("a node that doesn't answer is given up after the request's time, whatever was asked of it", async () => {
    let asked = 0;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      asked += 1;
      // A node that never answers: only the request's own time ends it.
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason)
        );
      });
    }) as unknown as typeof fetch);
    try {
      const network = createTradeNetwork("https://rpc.example", 20);
      const trader = createNoopSigner(WALLET);
      const message = pipe(
        createTransactionMessage({ version: 1 }),
        (m) => setTransactionMessageFeePayerSigner(trader, m),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            { blockhash: BLOCKHASH, lastValidBlockHeight: 1_150n },
            m
          ),
        (m) => appendTransactionMessageInstructions([], m),
        (m) => fillTransactionMessageProvisoryResourceLimits(m)
      );
      const requests: Array<() => Promise<unknown>> = [
        () => network.latestBlockhash(),
        () => network.withLimits(message),
        () => network.send("AA==" as Base64EncodedWireTransaction),
        () => network.status(SIGNATURE),
        () => network.tip(),
      ];
      const started = Date.now();
      for (const request of requests)
        expect(
          await request().then(
            () => "answered",
            () => "given up"
          )
        ).toBe("given up");
      expect(asked).toBe(requests.length);
      expect(Date.now() - started).toBeLessThan(5_000);
      // A send that got no answer is not "the node won't take it": the
      // trade is followed, since the node may have it.
      const unanswered = await network
        .send("AA==" as Base64EncodedWireTransaction)
        .catch((error: unknown) => error);
      expect(unanswered).not.toBeInstanceOf(NotTakenError);
      // What a browser's request gets.
      expect(TRADE_REQUEST_TIMEOUT_MS).toBe(15_000);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
