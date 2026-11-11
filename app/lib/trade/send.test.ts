import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type TransactionSigner,
} from "@solana/kit";
import {
  programErrorOf,
  sendTrade,
  TRADE_FOLLOW_MS,
  TRADE_POLL_MS,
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
    /** What the node says of the transaction, by poll; the last one repeats. */
    statuses: [{ confirmed: true, err: null }] as Array<
      { confirmed: boolean; err: unknown } | null | "fails"
    >,
    simulation: null as unknown,
    signing: null as unknown,
    sending: null as unknown,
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
      state.asked.push("send");
      if (state.sending) throw state.sending;
      state.sent.push(wire);
      return SIGNATURE;
    },
    async status(signature) {
      expect(signature).toBe(SIGNATURE);
      const status =
        state.statuses[Math.min(state.polls, state.statuses.length - 1)];
      state.polls += 1;
      if (status === "fails") throw new Error("fetch failed: rpc-secret");
      return status;
    },
    async blockHeight() {
      return state.height;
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
          return transaction;
        },
        onStage: (stage) => state.stages.push(stage),
        sleep: async (ms) => {
          state.time += ms;
          state.height += 2n;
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
    // And what was sent is what the wallet returned.
    expect(w.state.sent).toHaveLength(1);
    expect([...getBase64Encoder().encode(w.state.sent[0])]).toEqual([
      ...transaction,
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

  test("a wallet that doesn't sign: nothing is sent", async () => {
    const w = world();
    w.state.signing = new Error("The signing session has ended");
    const error = await w.failure();
    expect([error.failure, error.programError]).toEqual(["not_signed", null]);
    expect(w.state.asked).toEqual(["blockhash", "simulate", "sign"]);
    expect(w.state.sent).toEqual([]);
  });

  test("a node that doesn't take the transaction", async () => {
    const w = world();
    w.state.sending = new Error(
      "Transaction simulation failed: custom program error: 0x1773 at rpc-secret"
    );
    const error = await w.failure();
    expect([error.failure, error.programError, error.signature]).toEqual([
      "not_sent",
      6003,
      null,
    ]);
    expect(error.message).not.toContain("rpc-secret");
    expect(w.state.polls).toBe(0);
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

  test("never seen, and the chain is past the last block it could land in: expired", async () => {
    const w = world();
    w.state.statuses = [null];
    const error = await w.failure();
    expect([error.failure, error.signature]).toEqual(["expired", SIGNATURE]);
    // It was asked after until the height passed 1,150: 2 blocks a second here.
    expect(w.state.polls).toBe(77);
    expect(w.state.height).toBe(1_152n);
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
