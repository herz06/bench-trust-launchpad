import { describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  type Base64EncodedWireTransaction,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  fillTransactionMessageProvisoryResourceLimits,
  getBase58Encoder,
  getBase64Decoder,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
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
import {
  JITO_MAINNET_ENDPOINTS,
  PRIVATE_WINDOW_MS,
  type BlockEngineAnswer,
  type BlockEngineClient,
  type PrivateSend,
} from "../jito/block-engine";
import { computeUnitBudget, loadedDataBudget } from "../pull-keys/transactions";
import {
  createTradeNetwork,
  NotTakenError,
  PRIVATE_BUSY_WAIT_MS,
  PRIVATE_OFFER_MS,
  PRIVATE_STOP_GRACE_ROUNDS,
  programErrorOf,
  resendTrade,
  sameTradeOnRetry,
  sendTrade,
  signedTradeOf,
  TRADE_FOLLOW_MS,
  TRADE_POLL_MS,
  TRADE_REQUEST_TIMEOUT_MS,
  TRADE_SEND_ATTEMPTS,
  TradeSendError,
  withoutSignatures,
  type SignedTrade,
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
    /** Called for each send the node takes. */
    onSend: () => {},
    /** What each simulation of the signed transaction finds, in order; the last one repeats. */
    resimulations: [{ err: null }] as Array<{ err: unknown } | "fails">,
    /**
     * From when the trade is confirmed whatever `statuses` says, and with
     * what error: a trade a test lands as it goes along.
     */
    landsAt: null as number | null,
    landsWith: null as unknown,
    asked: [] as string[],
    signedWith: [] as Array<{ wallet: Address; transaction: Uint8Array }>,
    sent: [] as string[],
    /** When each send was made. */
    sentAt: [] as number[],
    /** The signed transactions simulated again, in order. */
    resimulated: [] as string[],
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
      state.sentAt.push(state.time);
      const answer = state.sending[Math.min(sends, state.sending.length - 1)];
      if (answer) throw answer;
      state.onSend();
    },
    async status(signature) {
      expect(signature).toBe(SIGNATURE);
      const status =
        state.statuses[Math.min(state.polls, state.statuses.length - 1)];
      state.polls += 1;
      if (state.landsAt !== null && state.time >= state.landsAt)
        return {
          slot: state.slot - state.statusLag,
          status: { confirmed: true, err: state.landsWith },
        };
      if (status === "fails") throw new Error("fetch failed: rpc-secret");
      return { slot: state.slot - state.statusLag, status };
    },
    async head() {
      return { slot: state.slot, blockHeight: state.height };
    },
    async simulateSigned(wire) {
      const answer =
        state.resimulations[
          Math.min(state.resimulated.length, state.resimulations.length - 1)
        ];
      state.asked.push("resimulate");
      state.resimulated.push(wire);
      if (answer === "fails") throw new Error("fetch failed: rpc-secret");
      return answer;
    },
  };
  const send = (privately: PrivateSend | null = null) =>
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
      { wallet: WALLET, instructions, privately }
    );
  const failure = async (privately: PrivateSend | null = null) => {
    const error = await send(privately).then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(TradeSendError);
    return error as TradeSendError;
  };
  return { state, network, send, failure, clock: { now: () => state.time } };
}

/** A world in which the trade lands only where a test says so. */
function privateWorld() {
  const w = world();
  w.state.statuses = [null];
  return w;
}

/** A program's refusal as a simulation reports it: a custom error of its own (6002). */
const MOVED_TOO_FAR = { InstructionError: [3, { Custom: 6002 }] };

type Offer = { endpoint: string; at: number; wire: string };

/**
 * Jito's block engine as a test scripts it: what each offer is answered,
 * by its endpoint and how often that endpoint was asked before ("silent"
 * for no answer at all), "accepted" where the script says nothing. Every
 * offer is recorded with the time it was made.
 */
function blockEngine(
  clock: { now(): number },
  script: {
    endpoints?: readonly string[];
    answer?(endpoint: string, asked: number): BlockEngineAnswer | "silent";
    onAccepted?(): void;
  } = {}
) {
  const calls: Offer[] = [];
  const engine: BlockEngineClient = {
    endpoints: script.endpoints ?? JITO_MAINNET_ENDPOINTS,
    sendTransaction(endpoint, wire) {
      const asked = calls.filter((call) => call.endpoint === endpoint).length;
      calls.push({ endpoint, at: clock.now(), wire });
      const answer = script.answer?.(endpoint, asked) ?? "accepted";
      if (answer === "silent") return new Promise<never>(() => {});
      if (answer === "accepted") script.onAccepted?.();
      return Promise.resolve(answer);
    },
    async sendBundle() {
      throw new Error("A trade is never offered as a bundle of several");
    },
  };
  return { engine, calls };
}

/** Each offer's endpoint, and its time from the first offer's. */
const offsets = (calls: readonly Offer[]) =>
  calls.map(({ endpoint, at }) => [endpoint, at - calls[0].at]);

/** For each endpoint asked, the times between one offer to it and the next. */
function gapsByEndpoint(calls: readonly Offer[]): number[][] {
  const times = new Map<string, number[]>();
  for (const { endpoint, at } of calls)
    times.set(endpoint, [...(times.get(endpoint) ?? []), at]);
  return [...times.values()].map((at) =>
    at.slice(1).map((time, i) => time - at[i])
  );
}

const [GLOBAL, NY, FRANKFURT, AMSTERDAM, LONDON, DUBLIN] =
  JITO_MAINNET_ENDPOINTS;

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

describe("a large trade, privately through Jito first", () => {
  test("offered at once to Jito's global endpoint and two regions, then to one a second in turn; landing within the window, it never goes through the browser's RPC", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock, {
      onAccepted: () => {
        w.state.landsAt ??= w.state.time + 2_000;
      },
    });
    expect(await w.send({ engine: jito.engine })).toBe(SIGNATURE);
    // Simulated again on every round, and never handed to the browser's RPC.
    expect(w.state.asked).toEqual([
      "blockhash",
      "simulate",
      "sign",
      "resimulate",
      "resimulate",
      "resimulate",
    ]);
    expect(w.state.sent).toEqual([]);
    expect(w.state.stages).toEqual([
      "simulating",
      "signing",
      "sending",
      "confirming",
    ]);
    expect(offsets(jito.calls)).toEqual([
      [GLOBAL, 0],
      [NY, 0],
      [FRANKFURT, 0],
      [AMSTERDAM, 1_000],
    ]);
    // Each time the transaction the wallet signed, as it signed it, and
    // that is what was simulated again too.
    const [{ transaction }] = w.state.signedWith;
    for (const wire of [
      ...jito.calls.map((call) => call.wire),
      ...w.state.resimulated,
    ])
      expect([...getBase64Encoder().encode(wire)]).toEqual([
        ...signedBy(transaction),
      ]);
    expect(w.state.signedWith).toHaveLength(1);
  });

  test("the first offers go out together: endpoints that never answer hold up neither each other nor the trade", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock, { answer: () => "silent" });
    w.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    await w.failure({ engine: jito.engine });
    // Three at once though none has answered, and the trade was followed
    // all the same: stopped on the next round, it ended after the grace.
    expect(offsets(jito.calls)).toEqual([
      [GLOBAL, 0],
      [NY, 0],
      [FRANKFURT, 0],
    ]);
    expect(w.state.polls).toBe(2 + PRIVATE_STOP_GRACE_ROUNDS);
  });

  test("an endpoint that answered that it was busy is asked again only after 1.2 s; taken then and landing, the trade never goes the normal way", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock, {
      endpoints: [GLOBAL],
      answer: (_endpoint, asked) => (asked === 0 ? "busy" : "accepted"),
      onAccepted: () => {
        w.state.landsAt ??= w.state.time + 1_000;
      },
    });
    expect(await w.send({ engine: jito.engine })).toBe(SIGNATURE);
    // Busy at once; left alone a second later; asked after that, and taken.
    expect(offsets(jito.calls)).toEqual([
      [GLOBAL, 0],
      [GLOBAL, 2_000],
    ]);
    // It landed as the window closed: never sent the normal way.
    expect(w.state.sent).toEqual([]);
  });

  test("refused by Jito, never answered, or taken and never landed: once the window closes the very same bytes go through the browser's RPC, once, and the trade lands there", async () => {
    for (const answer of ["refused", "silent", "accepted"] as const) {
      const w = privateWorld();
      const jito = blockEngine(w.clock, { answer: () => answer });
      w.state.onSend = () => {
        w.state.landsAt ??= w.state.time + 1_000;
      };
      expect(await w.send({ engine: jito.engine })).toBe(SIGNATURE);
      const [first] = jito.calls;
      // Once, as the window closed: the bytes Jito was offered, signed once.
      expect(w.state.sent).toEqual([first.wire]);
      expect(w.state.sentAt).toEqual([first.at + PRIVATE_WINDOW_MS]);
      expect(w.state.signedWith).toHaveLength(1);
      // And Jito was offered them on, until they landed.
      expect(offsets(jito.calls).map(([, at]) => at)).toEqual([
        0, 0, 0, 1_000, 2_000, 3_000,
      ]);
      expect(new Set(jito.calls.map((call) => call.wire))).toEqual(
        new Set([first.wire])
      );
      // Simulated again until the browser's RPC was handed it, not after.
      expect(w.state.resimulated).toHaveLength(4);
    }
  });

  test("the window is the one given", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock, { answer: () => "refused" });
    w.state.onSend = () => {
      w.state.landsAt ??= w.state.time + 1_000;
    };
    expect(await w.send({ engine: jito.engine, windowMs: 5_000 })).toBe(
      SIGNATURE
    );
    expect(w.state.sentAt).toEqual([jito.calls[0].at + 5_000]);
  });

  test("a program that now refuses the signed transaction stops the trade within the round: nothing more goes to Jito or the browser's RPC, and unseen through the grace it ends as not sent, with that error", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock);
    const start = w.state.time;
    // The price moves past the member's minimum a second after the signature.
    w.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    const error = await w.failure({ engine: jito.engine });
    // It was signed, and nothing was traded; the program's error says why.
    expect([error.failure, error.programError, error.signature]).toEqual([
      "not_sent",
      6002,
      null,
    ]);
    expect(error.message).toBe("The trade ended as not_sent");
    // Stopped on the second round, then looked for on exactly the grace's
    // rounds, a round a second.
    expect(w.state.polls).toBe(2 + PRIVATE_STOP_GRACE_ROUNDS);
    expect(w.state.time - start).toBe(
      (1 + PRIVATE_STOP_GRACE_ROUNDS) * TRADE_POLL_MS
    );
    // Offered at once and not again, nor sent the normal way though the
    // window closed during the grace, nor simulated again.
    expect(offsets(jito.calls).map(([, at]) => at)).toEqual([0, 0, 0]);
    expect(w.state.sent).toEqual([]);
    expect(w.state.resimulated).toHaveLength(2);

    // Moved while it was being signed: stopped on the first round.
    const atOnce = privateWorld();
    atOnce.state.resimulations = [{ err: MOVED_TOO_FAR }];
    const stopped = await atOnce.failure({
      engine: blockEngine(atOnce.clock).engine,
    });
    expect([stopped.failure, stopped.programError]).toEqual(["not_sent", 6002]);
    expect(atOnce.state.polls).toBe(1 + PRIVATE_STOP_GRACE_ROUNDS);
    expect(atOnce.state.sent).toEqual([]);
  });

  test("a stopped trade that shows up during the grace is followed to its outcome as any trade: a copy Jito took before the stop has landed", async () => {
    // Confirmed during the grace: it landed.
    const landed = privateWorld();
    const jito = blockEngine(landed.clock);
    landed.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    landed.state.landsAt = landed.state.time + 3_000;
    expect(await landed.send({ engine: jito.engine })).toBe(SIGNATURE);
    expect(offsets(jito.calls).map(([, at]) => at)).toEqual([0, 0, 0]);
    expect(landed.state.sent).toEqual([]);

    // Seen in a block during the grace, and confirmed only after its rounds
    // were over: followed until then, still neither offered nor sent.
    const later = privateWorld();
    const engine = blockEngine(later.clock);
    later.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    const inABlock = { confirmed: false, err: null };
    later.state.statuses = [
      null,
      null,
      inABlock,
      inABlock,
      inABlock,
      inABlock,
      { confirmed: true, err: null },
    ];
    expect(await later.send({ engine: engine.engine })).toBe(SIGNATURE);
    expect(later.state.polls).toBe(7);
    expect(engine.calls).toHaveLength(3);
    expect(later.state.sent).toEqual([]);
    expect(later.state.resimulated).toHaveLength(2);

    // And one confirmed with a program's refusal has failed, with its error.
    const failed = privateWorld();
    failed.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    failed.state.statuses = [
      null,
      null,
      { confirmed: false, err: MOVED_TOO_FAR },
      { confirmed: true, err: MOVED_TOO_FAR },
    ];
    const error = await failed.failure({
      engine: blockEngine(failed.clock).engine,
    });
    expect([error.failure, error.programError, error.signature]).toEqual([
      "failed",
      6002,
      SIGNATURE,
    ]);
  });

  test("a status that can't be read during the grace counts as unseen for its round, and neither ends the grace early nor makes it longer", async () => {
    // Unreadable on every round of the grace: it ends as not sent when the
    // grace is over, and not before.
    const blind = privateWorld();
    blind.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    blind.state.statuses = [null, null, "fails"];
    const error = await blind.failure({
      engine: blockEngine(blind.clock).engine,
    });
    expect([error.failure, error.programError]).toEqual(["not_sent", 6002]);
    expect(blind.state.polls).toBe(2 + PRIVATE_STOP_GRACE_ROUNDS);

    // Unreadable once, then seen confirmed on the grace's last round.
    const late = privateWorld();
    late.state.resimulations = [{ err: null }, { err: MOVED_TOO_FAR }];
    late.state.statuses = [
      null,
      null,
      "fails",
      null,
      { confirmed: true, err: null },
    ];
    expect(await late.send({ engine: blockEngine(late.clock).engine })).toBe(
      SIGNATURE
    );
  });

  test("a simulation that fails before any program runs, or can't be run, says nothing: the trade goes on", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock, {
      onAccepted: () => {
        w.state.landsAt ??= w.state.time + 3_000;
      },
    });
    w.state.resimulations = [
      "fails",
      { err: "BlockhashNotFound" },
      { err: "AlreadyProcessed" },
    ];
    expect(await w.send({ engine: jito.engine })).toBe(SIGNATURE);
    expect(w.state.resimulated).toHaveLength(4);
  });

  test("nor does a program's refusal while the chain may have the trade: seen in a block, or a node that couldn't be asked", async () => {
    // Seen in a block that is still being voted on; a simulation at
    // "confirmed" doesn't know of it yet.
    const seen = privateWorld();
    seen.state.statuses = [
      { confirmed: false, err: null },
      { confirmed: true, err: null },
    ];
    seen.state.resimulations = [{ err: MOVED_TOO_FAR }];
    expect(await seen.send({ engine: blockEngine(seen.clock).engine })).toBe(
      SIGNATURE
    );

    // The status couldn't be read on that round.
    const blind = privateWorld();
    blind.state.statuses = ["fails", { confirmed: true, err: null }];
    blind.state.resimulations = [{ err: MOVED_TOO_FAR }];
    expect(await blind.send({ engine: blockEngine(blind.clock).engine })).toBe(
      SIGNATURE
    );
  });

  test("once the browser's RPC may hold it, the chain alone says what became of it: one that lands refused has failed, as any trade", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock);
    // The price moves past the minimum after the normal send: it isn't
    // simulated any more, and lands with the program's refusal.
    w.state.resimulations = [
      { err: null },
      { err: null },
      { err: null },
      { err: null },
      { err: MOVED_TOO_FAR },
    ];
    w.state.onSend = () => {
      w.state.landsAt ??= w.state.time + 2_000;
      w.state.landsWith = MOVED_TOO_FAR;
    };
    const error = await w.failure({ engine: jito.engine });
    expect([error.failure, error.programError, error.signature]).toEqual([
      "failed",
      6002,
      SIGNATURE,
    ]);
    expect(w.state.resimulated).toHaveLength(4);
    expect(w.state.sent).toHaveLength(1);
  });

  test("a normal send that gets no answer is tried again on the next rounds, as any is; the node may hold the trade from the first try", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock);
    w.state.sending = [new Error("fetch failed")];
    w.state.resimulations = [
      { err: null },
      { err: null },
      { err: null },
      { err: null },
      { err: MOVED_TOO_FAR },
    ];
    const error = await w.failure({ engine: jito.engine });
    // Never seen: it expired, as it does for any trade. A program's
    // refusal in a simulation after the first try ended nothing: none was
    // asked for.
    expect([error.failure, error.signature]).toEqual(["expired", SIGNATURE]);
    expect(w.state.sentAt.map((at) => at - jito.calls[0].at)).toEqual([
      3_000, 4_000, 5_000,
    ]);
    expect(w.state.sent).toHaveLength(TRADE_SEND_ATTEMPTS);
    expect(new Set(w.state.sent).size).toBe(1);
    expect(w.state.resimulated).toHaveLength(4);
  });

  test("a node that won't take it after the window doesn't say that it wasn't traded: Jito may have landed it already", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock);
    // Jito landed it as the window closed, and the node refuses it as
    // processed.
    w.state.sending = [new NotTakenError({ err: "AlreadyProcessed" })];
    w.state.landsAt = w.state.time + 4_000;
    expect(await w.send({ engine: jito.engine })).toBe(SIGNATURE);
    // Handed to the node once, and not again.
    expect(w.state.sent).toHaveLength(1);
  });

  test("but a program's refusal in the node's own simulation stops it too: unseen through the grace, not sent, with the program's error", async () => {
    const refusal = () =>
      new NotTakenError(
        new Error(
          "Transaction simulation failed: custom program error: 0x1772 at rpc-secret"
        )
      );
    const w = privateWorld();
    const jito = blockEngine(w.clock);
    w.state.sending = [refusal()];
    const error = await w.failure({ engine: jito.engine });
    expect([error.failure, error.programError, error.signature]).toEqual([
      "not_sent",
      6002,
      null,
    ]);
    expect(error.message).not.toContain("rpc-secret");
    // Stopped on the round of the normal send, the fourth, then the grace.
    expect(w.state.polls).toBe(4 + PRIVATE_STOP_GRACE_ROUNDS);
    // Nothing more after that: not sent again, Jito not offered it again
    // (from that round on), and not simulated again.
    expect(w.state.sent).toHaveLength(1);
    expect(offsets(jito.calls).map(([, at]) => at)).toEqual([
      0, 0, 0, 1_000, 2_000,
    ]);
    expect(w.state.resimulated).toHaveLength(4);

    // A copy Jito took landed during the grace: it is the member's trade.
    const landed = privateWorld();
    landed.state.sending = [refusal()];
    landed.state.landsAt = landed.state.time + 5_000;
    expect(
      await landed.send({ engine: blockEngine(landed.clock).engine })
    ).toBe(SIGNATURE);
  });

  test("no endpoint is asked more than once a second, and after the first offers one is asked a second, in turn, until the trade can't land any more", async () => {
    for (const endpoints of [
      JITO_MAINNET_ENDPOINTS,
      [GLOBAL, NY],
      [GLOBAL],
    ] as const) {
      const w = privateWorld();
      const jito = blockEngine(w.clock, { endpoints });
      const error = await w.failure({ engine: jito.engine });
      // Followed as any trade is: expired once the chain is past its last block.
      expect(error.failure).toBe("expired");
      expect(w.state.polls).toBe(78);
      for (const gaps of gapsByEndpoint(jito.calls))
        for (const gap of gaps)
          expect(gap).toBeGreaterThanOrEqual(PRIVATE_OFFER_MS);
      const first = Math.min(3, endpoints.length);
      const later = jito.calls.slice(first);
      expect(later.length).toBeGreaterThan(70);
      later.forEach((call, i) => {
        expect(call.at - jito.calls[0].at).toBe((i + 1) * PRIVATE_OFFER_MS);
        expect(call.endpoint).toBe(endpoints[(first + i) % endpoints.length]);
      });
    }
    // Over all of Jito's endpoints: each region in its turn.
    const w = privateWorld();
    const jito = blockEngine(w.clock);
    w.state.landsAt = w.state.time + 6_000;
    await w.send({ engine: jito.engine });
    expect(jito.calls.map((call) => call.endpoint)).toEqual([
      GLOBAL,
      NY,
      FRANKFURT,
      AMSTERDAM,
      LONDON,
      DUBLIN,
      JITO_MAINNET_ENDPOINTS[6],
      JITO_MAINNET_ENDPOINTS[7],
    ]);
  });

  test("an endpoint that answered that it was busy is left alone for at least 1.2 s", async () => {
    const w = privateWorld();
    const jito = blockEngine(w.clock, {
      endpoints: [GLOBAL],
      answer: () => "busy",
    });
    w.state.landsAt = w.state.time + 6_000;
    expect(await w.send({ engine: jito.engine })).toBe(SIGNATURE);
    expect(offsets(jito.calls).map(([, at]) => at)).toEqual([0, 2_000, 4_000]);
    for (const gap of gapsByEndpoint(jito.calls)[0])
      expect(gap).toBeGreaterThanOrEqual(PRIVATE_BUSY_WAIT_MS);
  });

  test("up to its signature a private trade is a normal one: refused in the simulation, or not signed, it is offered to no one", async () => {
    const refused = privateWorld();
    const jito = blockEngine(refused.clock);
    refused.state.simulation = Object.assign(new Error("Failed to estimate"), {
      cause: { context: { err: MOVED_TOO_FAR } },
    });
    const error = await refused.failure({ engine: jito.engine });
    expect([error.failure, error.programError]).toEqual(["refused", 6002]);
    expect(refused.state.asked).toEqual(["blockhash", "simulate"]);

    const unsigned = privateWorld();
    const other = blockEngine(unsigned.clock);
    unsigned.state.signing = new Error("The signing session has ended");
    expect((await unsigned.failure({ engine: other.engine })).failure).toBe(
      "not_signed"
    );
    expect([...jito.calls, ...other.calls]).toEqual([]);
  });

  test("never heard of within two minutes: unknown, with the signature, as any trade", async () => {
    const w = privateWorld();
    w.state.statuses = ["fails"];
    const error = await w.failure({ engine: blockEngine(w.clock).engine });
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

/** A trade's wire as the wallet signed it: one instruction, the wallet's signature (SIGNATURE) on it. */
async function signedWire(): Promise<Base64EncodedWireTransaction> {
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
  const unsigned = new Uint8Array(
    getTransactionEncoder().encode(compileTransaction(message))
  );
  return getBase64Decoder().decode(
    signedBy(unsigned)
  ) as Base64EncodedWireTransaction;
}

describe("a simulation's copy of a signed trade (the verification round's N-05)", () => {
  test("has every signature zeroed, and the very same message", async () => {
    const wire = await signedWire();
    const signed = getTransactionDecoder().decode(
      getBase64Encoder().encode(wire)
    );
    expect(getSignatureFromTransaction(signed)).toBe(SIGNATURE);
    const copy = getTransactionDecoder().decode(
      getBase64Encoder().encode(withoutSignatures(wire))
    );
    expect([...copy.messageBytes]).toEqual([...signed.messageBytes]);
    expect(Object.keys(copy.signatures)).toEqual([WALLET]);
    // Kit reads 64 zero bytes as no signature.
    expect(copy.signatures[WALLET]).toBeNull();
    // Byte for byte: the signature's 64 bytes are zeros, and nothing else changed.
    const before = [...getBase64Encoder().encode(wire)];
    const after = [...getBase64Encoder().encode(withoutSignatures(wire))];
    const signature = [...getBase58Encoder().encode(SIGNATURE)];
    const at = before.findIndex((_, i) =>
      signature.every((byte, j) => before[i + j] === byte)
    );
    expect(at).toBeGreaterThan(-1);
    expect(after.slice(at, at + 64)).toEqual(new Array(64).fill(0));
    expect([...after.slice(0, at), ...after.slice(at + 64)]).toEqual([
      ...before.slice(0, at),
      ...before.slice(at + 64),
    ]);
    // The wire's length is the same: only the 64 bytes changed.
    expect(withoutSignatures(wire).length).toBe(wire.length);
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

  test("a signed transaction is simulated again as it is: with its own blockhash, its signature not checked, at confirmed", async () => {
    const asked: Array<{ method: string; params: unknown }> = [];
    let answer: unknown = MOVED_TOO_FAR;
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation((async (
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const call = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
        params: unknown;
      };
      asked.push({ method: call.method, params: call.params });
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: call.id,
          result: {
            context: { slot: 1 },
            value: {
              err: answer,
              logs: [],
              accounts: null,
              unitsConsumed: 41_000,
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
      const network = createTradeNetwork("https://rpc.example");
      const wire = await signedWire();
      const refused = await network.simulateSigned(wire);
      expect(asked).toEqual([
        {
          method: "simulateTransaction",
          params: [
            // Its copy without the signature: the node never holds the
            // trade as signed (N-05).
            withoutSignatures(wire),
            {
              encoding: "base64",
              commitment: "confirmed",
              replaceRecentBlockhash: false,
              sigVerify: false,
            },
          ],
        },
      ]);
      // What it failed with, as the node wrote it: the program's error is in it.
      expect(programErrorOf(refused.err)).toBe(6002);
      expect(JSON.stringify(asked)).not.toContain(wire);
      answer = null;
      expect(await network.simulateSigned(wire)).toEqual({ err: null });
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
        () => network.head(),
        async () => network.simulateSigned(await signedWire()),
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

describe("Retry after a trade that expired or wasn't taken (the verification round's N-05)", () => {
  test("the error carries the trade as signed: expired and not sent, and nothing else", async () => {
    const expired = world();
    expired.state.statuses = [null];
    const error = await expired.failure();
    expect(error.failure).toBe("expired");
    expect(error.signed).toEqual({
      wallet: WALLET,
      wire: expired.state.sent[0] as Base64EncodedWireTransaction,
      signature: SIGNATURE,
      lastValidBlockHeight: 1_150n,
      privately: false,
    });
    expect(signedTradeOf(error)).toBe(error.signed);

    const refusedByNode = world();
    refusedByNode.state.sending = [
      new NotTakenError(new Error("custom program error: 0x1772")),
    ];
    const notSent = await refusedByNode.failure();
    expect(notSent.failure).toBe("not_sent");
    expect(notSent.signed?.wire).toBe(
      refusedByNode.state.sent[0] as Base64EncodedWireTransaction
    );

    // Landed and refused, or refused before anything was signed: nothing to send again.
    const failed = world();
    failed.state.statuses = [{ confirmed: true, err: { Custom: 6002 } }];
    expect((await failed.failure()).signed).toBeNull();
    const refused = world();
    refused.state.simulation = new Error("custom program error: 0x1772");
    expect((await refused.failure()).signed).toBeNull();
    expect(signedTradeOf(new Error("not a trade's"))).toBeNull();
  });

  test("a resend sends the very same bytes, builds, simulates and signs nothing, and is followed as any trade", async () => {
    const first = world();
    first.state.statuses = [null];
    const { signed } = await first.failure();
    if (!signed) throw new Error("expected the signed trade");

    const again = world();
    const stages: TradeStage[] = [];
    const signature = await resendTrade(
      {
        network: again.network,
        onStage: (stage) => stages.push(stage),
        sleep: async () => {},
        now: () => again.state.time,
      },
      signed
    );
    expect(signature).toBe(SIGNATURE);
    expect(again.state.sent).toEqual([signed.wire]);
    expect(again.state.asked).toEqual(["send"]);
    expect(stages).toEqual(["sending", "confirming"]);

    // Expired once more: it carries the same trade, for the next Retry.
    const stillDead = world();
    stillDead.state.statuses = [null];
    const error = await resendTrade(
      {
        network: stillDead.network,
        sleep: async () => {
          stillDead.state.time += TRADE_POLL_MS;
          stillDead.state.height += 2n;
          stillDead.state.slot += 2n;
        },
        now: () => stillDead.state.time,
      },
      signed
    ).then(
      () => null,
      (thrown: unknown) => thrown as TradeSendError
    );
    expect(error).toBeInstanceOf(TradeSendError);
    expect([error?.failure, error?.signed]).toEqual(["expired", signed]);
    expect(stillDead.state.sent).toEqual([signed.wire]);
    expect(stillDead.state.asked.filter((one) => one === "sign")).toEqual([]);
  });

  test("the pop-up's runs: a new trade first, the same one after expired or not sent, a new one after any other ending", async () => {
    const trade: SignedTrade = {
      wallet: WALLET,
      wire: "c2lnbmVk" as Base64EncodedWireTransaction,
      signature: SIGNATURE,
      lastValidBlockHeight: 1_150n,
      privately: false,
    };
    const ran: string[] = [];
    let ending: unknown = new TradeSendError("expired", null, SIGNATURE, trade);
    const run = sameTradeOnRetry<{ id: number }>(
      async (deps) => {
        ran.push(`make ${deps.id}`);
        throw ending;
      },
      async (deps, signed) => {
        ran.push(`resend ${deps.id} ${signed.wire}`);
        throw ending;
      }
    );
    const attempt = (id: number) => run({ id }).catch(() => {});
    await attempt(1); // a new trade; it expired
    await attempt(2); // the same one again; expired again
    ending = new TradeSendError("not_sent", 6002, null, trade);
    await attempt(3); // the same one again; not taken
    await attempt(4); // the same one again
    ending = new TradeSendError("failed", 6002, SIGNATURE);
    await attempt(5); // the same one landed, and failed: done with it
    await attempt(6); // so a new trade
    ending = new TradeSendError("refused", 6002);
    await attempt(7); // nothing signed
    expect(ran).toEqual([
      "make 1",
      "resend 2 c2lnbmVk",
      "resend 3 c2lnbmVk",
      "resend 4 c2lnbmVk",
      "resend 5 c2lnbmVk",
      "make 6",
      "make 7",
    ]);
    // A run that went through leaves nothing to send again.
    const done = sameTradeOnRetry<null>(
      async () => SIGNATURE,
      async () => {
        throw new Error("never resent");
      }
    );
    expect(await done(null)).toBe(SIGNATURE);
    expect(await done(null)).toBe(SIGNATURE);
  });
});
