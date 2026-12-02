import "./test-env";
import { describe, expect, test } from "bun:test";
import { generateKeyPairSigner, type KeyPairSigner } from "@solana/kit";
import {
  createSpendCap,
  MAX_BLOCKHASHES_PER_SEND,
  MIN_BLOCKHASH_LIFETIME_MS,
  PRIORITY_FEE_LIMIT_LAMPORTS,
  priorityFeeLamports,
  sendBenchTransaction,
  signBenchTransaction,
  signingFeeLamports,
  simulateBenchTransaction,
  simulationErrorName,
  SpendCapError,
  UNKNOWN_BLOCKHASH_RETRIES,
  UNKNOWN_BLOCKHASH_RETRY_MS,
  type BenchTransaction,
  type PriorityFee,
  type SenderRpc,
} from "./bench-sender";
import { RelayBehindError } from "./relay-rpc";
import {
  buildCreateTokenInstruction,
  LAMPORTS_PER_SIGNATURE,
} from "./token-chain";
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
    // The fake chain's blockhashes run out within seconds of fake time: the
    // tests of a height that does are below (N-15).
    options: {
      sleep: clock.sleep,
      now: clock.now,
      minBlockhashLifetimeMs: 0,
    },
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

  test("a failed simulation sends nothing and returns the logs, and the error by name", async () => {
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
      error: "InstructionError 0 Custom 6031",
      logs: ["Program log: refused"],
    });
    expect(s.rpc.sends.length).toBe(0);
    // A refusal isn't asked again.
    expect(s.rpc.simulations.length).toBe(1);
    expect(s.clock.sleeps).toEqual([]);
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

describe("the verification round's N-15 and N-17: what a lying or lagging RPC can make bench_payer sign", () => {
  test("a height past the blockhash within seconds isn't believed: nothing is signed again until the blockhash is 30 seconds old", async () => {
    // Valid for one block: every height read after the first is past it.
    const s = await setup({ landOnSend: 0, blockhashLifetime: 1 });
    const outcome = await sendBenchTransaction(s.transaction, s.deps, {
      ...s.options,
      minBlockhashLifetimeMs: undefined,
      timeoutMs: 90_000,
    });
    expect(outcome).toEqual({ status: "failed", kind: "timeout" });
    expect(MIN_BLOCKHASH_LIFETIME_MS).toBe(30_000);
    // Believed at 30 s and at 60 s: three signings in 90 s, not one every
    // 2 s (45).
    expect(s.rpc.blockhashes).toBe(3);
    expect(s.benchPayer.signed.length).toBe(3);
  });

  test("at most 12 blockhashes for one transaction: then it ends as a timeout, whatever the time left", async () => {
    const s = await setup({ landOnSend: 0, blockhashLifetime: 1 });
    const outcome = await sendBenchTransaction(s.transaction, s.deps, {
      ...s.options,
      timeoutMs: 60 * 60_000,
    });
    expect(outcome).toEqual({ status: "failed", kind: "timeout" });
    expect(MAX_BLOCKHASHES_PER_SEND).toBe(12);
    expect(s.rpc.blockhashes).toBe(12);
    expect(s.benchPayer.signed.length).toBe(12);
  });

  /**
   * The fake chain behind a pooled RPC: the height comes with its slot
   * (`HEIGHT_SLOT`), and a look held to it reaches a node behind it the
   * first `behind` times.
   */
  const HEIGHT_SLOT = 4_242n;
  async function pooled(behind: number) {
    const s = await setup({ landOnSend: 0, blockhashLifetime: 1 });
    const held: (bigint | undefined)[] = [];
    const landedAt: ({ minContextSlot: bigint } | undefined)[] = [];
    let left = behind;
    const rpc: SenderRpc = {
      ...s.rpc,
      async chainHeight() {
        return { blockHeight: await s.rpc.blockHeight(), slot: HEIGHT_SLOT };
      },
      async signatureStatus(signature, options) {
        held.push(options?.minContextSlot);
        if (options?.minContextSlot !== undefined && left > 0) {
          left -= 1;
          throw new RelayBehindError();
        }
        return await s.rpc.signatureStatus(signature);
      },
    };
    return { s, rpc, held, landedAt };
  }

  test("the last status is asked of a node at the slot the height was read at: one behind it is no answer, and nothing is signed again until a node far enough on answers", async () => {
    const { s, rpc, held } = await pooled(3);
    const transaction: BenchTransaction = {
      ...s.transaction,
      landed: async (at) => {
        expect(at).toEqual({ minContextSlot: HEIGHT_SLOT });
        return true;
      },
    };
    expect(
      await sendBenchTransaction(transaction, { ...s.deps, rpc }, s.options)
    ).toEqual({ status: "landed" });
    // Three answers from behind, then one from a node far enough on.
    expect(held.filter((slot) => slot === HEIGHT_SLOT)).toHaveLength(4);
    expect(s.rpc.blockhashes).toBe(1);
  });

  test("landed() that fails says nothing: looked at again, never a reason to sign again", async () => {
    const { s, rpc } = await pooled(0);
    let asked = 0;
    const transaction: BenchTransaction = {
      ...s.transaction,
      landed: async () => {
        asked += 1;
        if (asked < 4) throw new Error("a read that failed");
        return true;
      },
    };
    expect(
      await sendBenchTransaction(transaction, { ...s.deps, rpc }, s.options)
    ).toEqual({ status: "landed" });
    expect(asked).toBe(4);
    expect(s.rpc.blockhashes).toBe(1);
    expect(s.benchPayer.signed.length).toBe(1);
  });

  test("a signature a node far enough on shows confirmed at the last look: confirmed, nothing signed again", async () => {
    const s = await setup({ landOnSend: 1, blockhashLifetime: 1 });
    const rpc: SenderRpc = {
      ...s.rpc,
      chainHeight: async () => ({
        blockHeight: await s.rpc.blockHeight(),
        slot: HEIGHT_SLOT,
      }),
      // The plain look misses it (a node behind); the one held to the slot sees it.
      signatureStatus: async (signature, options) =>
        options?.minContextSlot === undefined
          ? null
          : await s.rpc.signatureStatus(signature),
    };
    const outcome = await sendBenchTransaction(
      s.transaction,
      { ...s.deps, rpc },
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    expect(s.rpc.blockhashes).toBe(1);
  });

  test("the spend cap: each signing's fee, at its round's priority fee, is taken before it is signed; one that doesn't fit is never signed", async () => {
    const s = await setup({ landOnSend: 0, blockhashLifetime: 1 });
    const fee: PriorityFee = { startLamports: 10_000n, maxLamports: 40_000n };
    const transaction = { ...s.transaction, priorityFee: fee };
    // Two signatures (bench_payer's and the mint's) and the priority fee.
    expect(signingFeeLamports(transaction, 0)).toBe(
      2n * LAMPORTS_PER_SIGNATURE + 10_000n
    );
    expect(signingFeeLamports(transaction, 3)).toBe(
      2n * LAMPORTS_PER_SIGNATURE + 40_000n
    );
    // Room for the first three signings: 20,000 + 30,000 + 50,000.
    const spend = createSpendCap(100_000n);
    await expect(
      sendBenchTransaction(transaction, { ...s.deps, spend }, s.options)
    ).rejects.toBeInstanceOf(SpendCapError);
    expect(s.benchPayer.signed.length).toBe(3);
    expect(spend.spent()).toBe(100_000n);
    expect(spend.fits(1n)).toBe(false);
    // A simulation's signing counts too.
    const simulated = createSpendCap(20_000n);
    await simulateBenchTransaction(transaction, {
      ...s.deps,
      spend: simulated,
    });
    expect(simulated.spent()).toBe(20_000n);
    await expect(
      simulateBenchTransaction(transaction, { ...s.deps, spend: simulated })
    ).rejects.toBeInstanceOf(SpendCapError);
  });

  test("a spend cap takes nothing it can't hold, and nothing below 0", () => {
    const spend = createSpendCap(10n);
    expect(spend.take(7n)).toBe(true);
    expect(spend.take(4n)).toBe(false);
    expect(spend.take(-1n)).toBe(false);
    expect(spend.fits(3n)).toBe(true);
    expect(spend.take(3n)).toBe(true);
    expect(spend.spent()).toBe(10n);
    expect(spend.maxLamports).toBe(10n);
  });
});

describe("a node behind the one that gave the blockhash (2026-12-02)", () => {
  test("BlockhashNotFound: simulated again as signed, a second apart, then sent; nothing signed again", async () => {
    const s = await setup({ unknownBlockhashSimulations: 2 });
    const outcome = await sendBenchTransaction(
      s.transaction,
      s.deps,
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    expect(UNKNOWN_BLOCKHASH_RETRY_MS).toBe(1_000);
    expect(s.rpc.simulations.length).toBe(3);
    expect(new Set(s.rpc.simulations).size).toBe(1);
    expect(s.rpc.sends[0]).toBe(s.rpc.simulations[0]);
    expect(s.rpc.blockhashes).toBe(1);
    expect(s.benchPayer.signed.length).toBe(1);
    // Two seconds' wait for the node, then the first resend's interval.
    expect(s.clock.sleeps).toEqual([1_000, 1_000, 2_000]);
  });

  test("still unknown after three more: signed anew under a fresh blockhash, at the next round's fee, and counted", async () => {
    const s = await setup({
      unknownBlockhashSimulations: 1 + UNKNOWN_BLOCKHASH_RETRIES,
    });
    const fee: PriorityFee = { startLamports: 10_000n, maxLamports: 40_000n };
    const transaction = { ...s.transaction, priorityFee: fee };
    const spend = createSpendCap(1_000_000n);
    const outcome = await sendBenchTransaction(
      transaction,
      { ...s.deps, spend },
      s.options
    );
    expect(outcome.status).toBe("confirmed");
    expect(UNKNOWN_BLOCKHASH_RETRIES).toBe(3);
    expect(s.rpc.simulations.length).toBe(5);
    expect(new Set(s.rpc.simulations.slice(0, 4)).size).toBe(1);
    expect(s.rpc.blockhashes).toBe(2);
    expect(s.benchPayer.signed.length).toBe(2);
    const first = await decodeCreateToken(s.rpc.simulations[0]);
    const second = await decodeCreateToken(s.rpc.simulations[4]);
    expect(second.blockhash).not.toBe(first.blockhash);
    expect(second.config?.priorityFeeLamports).toBe(20_000n);
    // Only the second signing was sent.
    expect(new Set(s.rpc.sends)).toEqual(new Set([s.rpc.simulations[4]]));
    expect(spend.spent()).toBe(
      signingFeeLamports(transaction, 0) + signingFeeLamports(transaction, 1)
    );
  });

  test("unknown under every blockhash: simulation-failed, by name, nothing sent, at most maxBlockhashes signings", async () => {
    const s = await setup({ unknownBlockhashSimulations: 1_000 });
    const outcome = await sendBenchTransaction(s.transaction, s.deps, {
      ...s.options,
      maxBlockhashes: 2,
    });
    expect(outcome).toEqual({
      status: "failed",
      kind: "simulation-failed",
      error: "BlockhashNotFound",
      logs: [],
    });
    expect(s.rpc.sends.length).toBe(0);
    expect(s.rpc.blockhashes).toBe(2);
    expect(s.benchPayer.signed.length).toBe(2);
    expect(s.rpc.simulations.length).toBe(2 * (1 + UNKNOWN_BLOCKHASH_RETRIES));
  });

  test("never past the send's own time: the last wait is what is left of it", async () => {
    const s = await setup({ unknownBlockhashSimulations: 1_000 });
    const outcome = await sendBenchTransaction(s.transaction, s.deps, {
      ...s.options,
      timeoutMs: 2_500,
    });
    expect(outcome).toMatchObject({
      status: "failed",
      kind: "simulation-failed",
      error: "BlockhashNotFound",
    });
    expect(s.clock.sleeps).toEqual([1_000, 1_000, 500]);
    expect(s.clock.now()).toBe(2_500);
    expect(s.benchPayer.signed.length).toBe(1);
    expect(s.rpc.sends.length).toBe(0);
  });

  test("simulateBenchTransaction asks again as signed too: one signing, whatever the node answers", async () => {
    const s = await setup({ unknownBlockhashSimulations: 2 });
    const result = await simulateBenchTransaction(s.transaction, s.deps, {
      sleep: s.clock.sleep,
    });
    expect(result.ok).toBe(true);
    expect(s.rpc.simulations.length).toBe(3);
    expect(new Set(s.rpc.simulations).size).toBe(1);
    expect(s.benchPayer.signed.length).toBe(1);
    expect(s.clock.sleeps).toEqual([1_000, 1_000]);

    const t = await setup({ unknownBlockhashSimulations: 1_000 });
    const unknown = await simulateBenchTransaction(t.transaction, t.deps, {
      sleep: t.clock.sleep,
    });
    expect(unknown.ok).toBe(false);
    expect(unknown.err).toBe("BlockhashNotFound");
    expect(t.rpc.simulations.length).toBe(1 + UNKNOWN_BLOCKHASH_RETRIES);
    expect(t.benchPayer.signed.length).toBe(1);
    expect(t.rpc.sends.length).toBe(0);
  });
});

describe("a simulation's error by name, for a log line", () => {
  test("the variant, and for an instruction its index and its own error", () => {
    expect(simulationErrorName("BlockhashNotFound")).toBe("BlockhashNotFound");
    expect(
      simulationErrorName({ InstructionError: [2, { Custom: 6012 }] })
    ).toBe("InstructionError 2 Custom 6012");
    expect(
      simulationErrorName({ InstructionError: [3n, { Custom: 6012n }] })
    ).toBe("InstructionError 3 Custom 6012");
    expect(
      simulationErrorName({ InstructionError: [0, "InvalidAccountData"] })
    ).toBe("InstructionError 0 InvalidAccountData");
    expect(
      simulationErrorName({
        InstructionError: [1, { BorshIoError: "unexpected length of input" }],
      })
    ).toBe("InstructionError 1 BorshIoError");
    expect(
      simulationErrorName({ InsufficientFundsForRent: { account_index: 3 } })
    ).toBe("InsufficientFundsForRent");
  });

  test("never an address, a message or anything not in that form", () => {
    const address = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
    expect(simulationErrorName(address)).toBe("unknown");
    expect(simulationErrorName({ [address]: 1 })).toBe("unknown");
    expect(simulationErrorName({ InstructionError: [0, address] })).toBe(
      "InstructionError 0"
    );
    expect(
      simulationErrorName({ InstructionError: [0, { [address]: 1 }] })
    ).toBe("InstructionError 0");
    expect(simulationErrorName({ InstructionError: [-1, { Custom: 1 }] })).toBe(
      "InstructionError"
    );
    expect(simulationErrorName({ InstructionError: [0, { Custom: -1 }] })).toBe(
      "InstructionError 0 Custom"
    );
    for (const odd of [
      null,
      undefined,
      5,
      "refused",
      "Program log: refused",
      [],
      { A: 1, B: 2 },
      {},
    ])
      expect(simulationErrorName(odd)).toBe("unknown");
  });
});
