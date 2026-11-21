import "./test-env";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import {
  PRIORITY_FEE_LIMIT_LAMPORTS,
  priorityFeeLamports,
  sendBenchTransaction,
  signBenchTransaction,
  simulateBenchTransaction,
  type BenchTransaction,
  type PriorityFee,
} from "./bench-sender";
import { buildCreateTokenInstruction } from "./token-chain";
import {
  createFakeChain,
  createFakeSenderRpc,
  decodeCreateToken,
  testBlockhash,
  testPayer,
  type FakeSenderRpcOptions,
} from "./test-token-chain";

const URI = `https://arweave.net/${"B".repeat(43)}`;

/** A clock that only moves when the sender sleeps. */
function fakeClock() {
  let time = 0;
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

async function setup(options: FakeSenderRpcOptions = {}) {
  const chain = createFakeChain();
  const rpc = createFakeSenderRpc(chain, options);
  const benchPayer = await testPayer();
  const owner = (await generateKeyPairSigner()).address;
  const mint = await generateKeyPairSigner();
  const instruction = await buildCreateTokenInstruction({
    benchPayer: benchPayer.address,
    owner,
    mint,
    number: 31,
    uri: URI,
  });
  let landedAsked = 0;
  let landedAnswer = false;
  const transaction: BenchTransaction = {
    instructions: [instruction],
    signers: [mint],
    computeUnitLimit: 200_000,
    loadedAccountsDataSizeLimit: 4 * 1024 * 1024,
    landed: async () => {
      landedAsked += 1;
      return landedAnswer;
    },
  };
  const clock = fakeClock();
  return {
    chain,
    rpc,
    benchPayer,
    owner,
    mint,
    transaction,
    clock,
    deps: { rpc, benchPayer },
    options: { sleep: clock.sleep, now: clock.now },
    landedAsked: () => landedAsked,
    answerLanded: (answer: boolean) => {
      landedAnswer = answer;
    },
  };
}

describe("sending a Bench-only transaction", () => {
  test("a version 1 message: bench_payer pays and signs last, both limits in the config", async () => {
    const s = await setup();
    const order: CryptoKey[] = [];
    const subtle = crypto.subtle as SubtleCrypto & {
      sign: SubtleCrypto["sign"];
    };
    const sign = subtle.sign.bind(subtle);
    subtle.sign = ((algorithm, key, data) => {
      order.push(key);
      return sign(algorithm, key, data);
    }) as SubtleCrypto["sign"];
    let outcome;
    try {
      outcome = await sendBenchTransaction(s.transaction, s.deps, s.options);
    } finally {
      delete (subtle as { sign?: unknown }).sign;
    }
    expect(outcome.status).toBe("confirmed");
    const sent = await decodeCreateToken(s.rpc.sends[0]);
    expect(sent.version).toBe(1);
    expect(sent.feePayer).toBe(s.benchPayer.address);
    expect(sent.config).toEqual({
      computeUnitLimit: 200_000,
      loadedAccountsDataSizeLimit: 4 * 1024 * 1024,
    });
    expect([...sent.signers].sort()).toEqual(
      [s.benchPayer.address, s.mint.address].sort()
    );
    // Two signatures per signing: the mint's, then bench_payer's.
    expect(order.length).toBe(2);
    expect(order[0]).toBe(s.mint.keyPair.privateKey);
    expect(order[1]).not.toBe(s.mint.keyPair.privateKey);
    expect(s.benchPayer.signed.length).toBe(1);
    // Simulated before the first send.
    expect(s.rpc.simulations.length).toBe(1);
    expect(s.rpc.simulations[0]).toBe(s.rpc.sends[0]);
    if (outcome.status === "confirmed")
      expect(outcome.signature).toBe(sent.signature);
  });

  test("resent every 2 s, unchanged, until it's confirmed", async () => {
    const s = await setup({ landOnSend: 3 });
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    expect(s.rpc.sends.length).toBe(3);
    expect(new Set(s.rpc.sends).size).toBe(1); // one signing, sent three times
    expect(s.clock.sleeps).toEqual([2_000, 2_000, 2_000]);
    expect(s.rpc.blockhashes).toBe(1);
    expect(s.landedAsked()).toBe(0);
  });

  test("an expired blockhash: landed() says no, so the same instructions are signed again with a fresh one", async () => {
    // Valid for 2 blocks; the third status check sees it expired.
    const s = await setup({ landOnSend: 4, blockhashLifetime: 2 });
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    expect(s.landedAsked()).toBe(1);
    expect(s.rpc.blockhashes).toBe(2);
    expect(s.rpc.sends.length).toBe(4);
    const first = await decodeCreateToken(s.rpc.sends[0]);
    const second = await decodeCreateToken(s.rpc.sends[3]);
    expect(second.blockhash).not.toBe(first.blockhash);
    expect(second.signature).not.toBe(first.signature);
    // Same mint, same owner, same number and URI.
    for (const field of ["mint", "owner", "number", "uri"] as const)
      expect(second[field]).toEqual(first[field]);
    expect(s.rpc.simulations.length).toBe(2); // each signing simulated
    if (outcome.status === "confirmed")
      expect(outcome.signature).toBe(second.signature);
  });

  test("an expired blockhash whose effect is on-chain anyway ends as landed, without signing again", async () => {
    const s = await setup({ landOnSend: 0, blockhashLifetime: 1 });
    s.answerLanded(true);
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome).toEqual({ status: "landed" });
    expect(s.rpc.blockhashes).toBe(1);
    expect(s.landedAsked()).toBe(1);
  });

  test("gives up after the timeout (about 2 minutes by default)", async () => {
    const s = await setup({ landOnSend: 0, blockhashLifetime: 5 });
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome).toEqual({ status: "failed", kind: "timeout" });
    expect(s.clock.now()).toBe(120_000);
    // Asked the chain, and signed again, each time a blockhash expired.
    expect(s.rpc.blockhashes).toBeGreaterThan(1);
    expect(s.landedAsked()).toBeGreaterThanOrEqual(s.rpc.blockhashes - 1);
    expect(s.landedAsked()).toBeLessThanOrEqual(s.rpc.blockhashes);
  });

  test("a failed simulation sends nothing and returns the logs", async () => {
    const s = await setup({
      simulationError: { InstructionError: [0, { Custom: 6031 }] },
    });
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome).toEqual({
      status: "failed",
      kind: "simulation-failed",
      logs: ["Program log: refused"],
    });
    expect(s.rpc.sends.length).toBe(0);
  });

  test("a transaction that lands with an error", async () => {
    const s = await setup({ landWithError: true });
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome).toEqual({ status: "failed", kind: "landed-with-error" });
    expect(s.chain.accounts.size).toBe(0);
  });

  test("RPC errors: no blockhash or simulation is rpc-error; a failed send is retried", async () => {
    const s = await setup({ landOnSend: 2 });
    let fails = 1;
    const send = s.rpc.send;
    s.rpc.send = async (wire) => {
      if (fails-- > 0) {
        s.rpc.sends.push(wire); // counted, but the RPC refused it
        throw new Error(
          "https://rpc.example.com/?api-key=secret-test-key refused"
        );
      }
      return send(wire);
    };
    expect(
      (await sendBenchTransaction(s.transaction, s.deps, s.options)).status
    ).toBe("confirmed");

    const t = await setup();
    t.rpc.latestBlockhash = async () => {
      throw new Error("down");
    };
    const outcome = await sendBenchTransaction(
      t.transaction,
      t.deps,
      t.options
    );
    expect(outcome).toEqual({ status: "failed", kind: "rpc-error" });
    // The RPC's error (which may name its API key) isn't in the outcome.
    expect(JSON.stringify(outcome)).not.toContain("api-key");
  });

  test("a missing signer, or one the message doesn't need, is refused before anything is signed", async () => {
    const s = await setup();
    const lifetime = { blockhash: testBlockhash(1), lastValidBlockHeight: 10n };
    await expect(
      signBenchTransaction(
        { ...s.transaction, signers: [] },
        s.benchPayer,
        lifetime
      )
    ).rejects.toThrow("needs is missing");
    const stranger: KeyPairSigner = await generateKeyPairSigner();
    await expect(
      signBenchTransaction(
        { ...s.transaction, signers: [s.mint, stranger] },
        s.benchPayer,
        lifetime
      )
    ).rejects.toThrow("doesn't need");
  });

  test("simulateBenchTransaction simulates once and sends nothing", async () => {
    const s = await setup();
    const result = await simulateBenchTransaction(s.transaction, s.deps);
    expect(result.ok).toBe(true);
    expect(result.err).toBeNull();
    expect(result.unitsConsumed).toBe(84_452n);
    expect(s.rpc.simulations.length).toBe(1);
    expect(s.rpc.sends.length).toBe(0);

    const t = await setup({ simulationError: "refused" });
    const refused = await simulateBenchTransaction(t.transaction, t.deps);
    expect(refused.ok).toBe(false);
    // The node's own error, as it answered it.
    expect(refused.err).toBe("refused");
  });
});

describe("the priority fee", () => {
  const FEE: PriorityFee = { startLamports: 10_000n, maxLamports: 60_000n };
  const LIMITS = {
    computeUnitLimit: 200_000,
    loadedAccountsDataSizeLimit: 4 * 1024 * 1024,
  };

  test("none unless the transaction asks for one: the config holds the two limits and nothing else", async () => {
    const s = await setup();
    await sendBenchTransaction(s.transaction, s.deps, s.options);
    const sent = await decodeCreateToken(s.rpc.sends[0]);
    expect(Object.keys(sent.config ?? {}).sort()).toEqual(
      Object.keys(LIMITS).sort()
    );
  });

  test("a total in lamports in the message config, next to the limits, never an instruction", async () => {
    const s = await setup();
    const outcome = await sendBenchTransaction(
      { ...s.transaction, priorityFee: FEE },
      s.deps,
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    // decodeCreateToken refuses anything but the one create_token instruction.
    const sent = await decodeCreateToken(s.rpc.sends[0]);
    expect(sent.config).toEqual({ ...LIMITS, priorityFeeLamports: 10_000n });
    expect(sent.version).toBe(1);
  });

  test("doubles with each new blockhash, up to its cap; resends under one blockhash are unchanged", async () => {
    // Each blockhash lasts two sends; the ninth send (the fifth blockhash) lands.
    const s = await setup({ landOnSend: 9, blockhashLifetime: 1 });
    const outcome = await sendBenchTransaction(
      { ...s.transaction, priorityFee: FEE },
      s.deps,
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    expect(s.rpc.blockhashes).toBe(5);
    // Every signing is simulated, with the fee it will pay.
    const signings = await Promise.all(
      s.rpc.simulations.map(decodeCreateToken)
    );
    expect(signings.map((sent) => sent.config?.priorityFeeLamports)).toEqual([
      10_000n,
      20_000n,
      40_000n,
      60_000n,
      60_000n,
    ]);
    expect(new Set(signings.map((sent) => sent.blockhash)).size).toBe(5);
    expect(s.rpc.sends[0]).toBe(s.rpc.sends[1]);
    expect(s.rpc.sends[2]).not.toBe(s.rpc.sends[1]);
    // Nothing else changes between signings.
    for (const sent of signings) {
      expect(sent.mint).toBe(s.mint.address);
      expect(sent.config?.computeUnitLimit).toBe(LIMITS.computeUnitLimit);
    }
    // What landed paid the fifth blockhash's fee.
    const landed = await decodeCreateToken(s.rpc.sends[8]);
    expect(landed.config?.priorityFeeLamports).toBe(60_000n);
  });

  test("the fee per blockhash: the start doubled, never above the cap", () => {
    const fee = { startLamports: 5_000n, maxLamports: 100_000n };
    expect(
      [0, 1, 2, 3, 4, 5, 6].map((r) => priorityFeeLamports(fee, r))
    ).toEqual([5_000n, 10_000n, 20_000n, 40_000n, 80_000n, 100_000n, 100_000n]);
    // However long it takes to land.
    for (const round of [63, 64, 65, 100_000])
      expect(priorityFeeLamports(fee, round)).toBe(100_000n);
    // A start at the cap is a flat fee.
    const flat = { startLamports: 7_000n, maxLamports: 7_000n };
    expect([0, 1, 9].map((r) => priorityFeeLamports(flat, r))).toEqual([
      7_000n,
      7_000n,
      7_000n,
    ]);
    expect(
      priorityFeeLamports(
        { startLamports: 1n, maxLamports: PRIORITY_FEE_LIMIT_LAMPORTS },
        40
      )
    ).toBe(PRIORITY_FEE_LIMIT_LAMPORTS);
  });

  test("a fee that can't rise, a cap below the start or above 0.01 SOL, and a bad round are refused", () => {
    expect(PRIORITY_FEE_LIMIT_LAMPORTS).toBe(10_000_000n);
    for (const fee of [
      { startLamports: 0n, maxLamports: 10_000n },
      { startLamports: -1n, maxLamports: 10_000n },
      { startLamports: 10_001n, maxLamports: 10_000n },
      { startLamports: 10_000n, maxLamports: PRIORITY_FEE_LIMIT_LAMPORTS + 1n },
    ])
      expect(() => priorityFeeLamports(fee, 0)).toThrow("priority fee");
    for (const round of [-1, 0.5, Number.NaN])
      expect(() => priorityFeeLamports(FEE, round)).toThrow("round");
  });

  test("a refused fee stops the send before anything is signed, simulated or sent", async () => {
    const s = await setup();
    await expect(
      sendBenchTransaction(
        {
          ...s.transaction,
          priorityFee: { startLamports: 0n, maxLamports: 5_000n },
        },
        s.deps,
        s.options
      )
    ).rejects.toThrow("priority fee");
    expect(s.benchPayer.signed).toHaveLength(0);
    expect(s.rpc.simulations).toHaveLength(0);
    expect(s.rpc.sends).toHaveLength(0);
  });

  test("signBenchTransaction takes the round; simulateBenchTransaction simulates the first round's fee", async () => {
    const s = await setup();
    const lifetime = { blockhash: testBlockhash(1), lastValidBlockHeight: 10n };
    const transaction = { ...s.transaction, priorityFee: FEE };
    const feeOf = async (round?: number) =>
      (
        await decodeCreateToken(
          (
            await signBenchTransaction(
              transaction,
              s.benchPayer,
              lifetime,
              round
            )
          ).wire
        )
      ).config?.priorityFeeLamports;
    expect(await feeOf()).toBe(10_000n);
    expect(await feeOf(2)).toBe(40_000n);
    expect(await feeOf(7)).toBe(60_000n);

    await simulateBenchTransaction(transaction, s.deps);
    const simulated = await decodeCreateToken(s.rpc.simulations[0]);
    expect(simulated.config?.priorityFeeLamports).toBe(10_000n);
    expect(s.rpc.sends).toHaveLength(0);
  });
});
