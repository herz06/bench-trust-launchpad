/**
 * The pull in the owner's browser: the owner's wallet against what the pull
 * costs it, the passkey's approval, the transaction, the wallet's signature
 * and the one request to Bench, in that order. The token is one the real
 * program launched on DLMM Pro, with its pool's accounts as its DLMM Pro
 * record names them (anchor/programs/bench/tests/fixtures/dlmm.vectors.json).
 * A software passkey stands in for the browser's, a key pair for the
 * Turnkey session, and a stub for Bench's relay:
 *   bun test app/lib/pull
 */
import { describe, expect, mock, test } from "bun:test";
import {
  address,
  decompileTransactionMessage,
  generateKeyPair,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  signBytes,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type ReadonlyUint8Array,
  type SignatureBytes,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  parseDlmmWithdrawAllInstruction,
} from "../../generated/bench";
import { dlmmPoolAccountsOf } from "../dlmm/bench-addresses";
import {
  APPROVAL_LIFETIME,
  pullChallenge,
  RECOVERY_DELAY,
  SECP256R1_PROGRAM_ADDRESS,
  verifyPasskeySignature,
} from "../pull-keys/encoding";
import { createSoftwarePasskeyFromSeed } from "../pull-keys/software-passkey.dev";
import {
  PULL_RELAY_TIMEOUT_MS,
  pullLiquidity,
  PullRequestError,
  usablePullKeys,
  type FetchLike,
  type PullInput,
  type PullKeysState,
} from "./client";
import { JITO_TIP_ACCOUNTS, parseTipInstruction } from "./jito";

const ORIGIN = "http://localhost:3002";
const benchPayer = address("hhMzkDtUqfmHs6ZGUZEkAcsZ2Rq6JfLMjqVgNu6D33t");
/** A token the real program launched on DLMM Pro, as the record has it. */
const TOKEN = vectors.tokens.find((token) => token.name === "life")!;
const mint: Address = address(TOKEN.mint);
/** Its pool's accounts as its DLMM Pro record names them: the pull names them too. */
const ACCOUNTS = await dlmmPoolAccountsOf({
  pool: address(TOKEN.pool),
  oracle: address(TOKEN.oracle),
  reserveX: address(TOKEN.reserveX),
  reserveY: address(TOKEN.reserveY),
  position: address(TOKEN.position),
  positionNftAccount: address(TOKEN.positionNftAccount),
  tickArrayLower: address(TOKEN.floorTickArray),
  tickArrayUpper: address(TOKEN.topTickArray),
});
const pool: Address = ACCOUNTS.pool;
/**
 * The chain's clock as the page read it: 2026-11-10 12:00:00 UTC. The
 * device's clock here is 5 minutes ahead of it: by the device's clock an
 * approval would last longer than the program allows.
 */
const NOW = 1_794_312_000n;
const NOW_MS = Number(NOW) * 1000 + 300_000;
const COUNTER = 7n;
const NO_KEY = new Uint8Array(33);
/** A wallet's rent minimum at 5,080 lamports a byte, as on devnet and mainnet. */
const WALLET_MINIMUM = 650_240n;
/** The pull's fee: three signatures. */
const FEE = 15_000n;

const passkey = await createSoftwarePasskeyFromSeed(ORIGIN, "the owner");
const otherPasskey = await createSoftwarePasskeyFromSeed(ORIGIN, "a second");
const stranger = await createSoftwarePasskeyFromSeed(ORIGIN, "a stranger");
const ownerKeys = await generateKeyPair();
const owner = await getAddressFromPublicKey(ownerKeys.publicKey);

function decode(wire: string) {
  const transaction = getTransactionDecoder().decode(
    getBase64Encoder().encode(wire)
  );
  const compiled = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (compiled.version !== 1)
    throw new Error(`expected a version 1 message, got ${compiled.version}`);
  return {
    transaction,
    compiled,
    instructions: decompileTransactionMessage(compiled)
      .instructions as readonly Instruction[],
  };
}

/** The owner's browser: what was asked of whom, in order, and Bench's answer. */
function browser(
  options: {
    pullKeys?: Partial<PullKeysState>;
    tip?: { lamports: string } | null;
    signer?: typeof passkey;
    answer?: { status: number; body: unknown };
    /** What the owner's wallet holds; default: plenty. */
    walletLamports?: bigint;
    /** Whether the owner's wallet is a plain wallet; default: it is. */
    walletPlain?: boolean;
  } = {}
) {
  const order: string[] = [];
  const approvals: { rpId: string; challenge: Uint8Array }[] = [];
  const posted: {
    path: string;
    transaction: string;
    lastValidBlockHeight: string;
  }[] = [];
  const answer = options.answer ?? {
    status: 200,
    body: { status: "landed", signature: "5".repeat(88) },
  };
  const input: PullInput = {
    config: {
      programId: BENCH_PROGRAM_ADDRESS,
      benchPayer,
      rpId: "localhost",
      origin: ORIGIN,
      tip: options.tip ?? null,
    },
    owner,
    mint,
    pool,
    pullKeys: {
      keys: [passkey.publicKey, otherPasskey.publicKey],
      counter: COUNTER,
      recoveryKey: NO_KEY,
      recoveryStartedAt: 0n,
      ...options.pullKeys,
    },
    lifetime: {
      blockhash: "EETubP5AKHgjPAhzPAFcb8BAY1hMH639CWCFTqi3hq1k" as Blockhash,
      lastValidBlockHeight: 1000n,
    },
    chainTime: NOW,
    walletLamports: options.walletLamports ?? 1_000_000_000n,
    walletPlain: options.walletPlain ?? true,
    walletMinimum: WALLET_MINIMUM,
    benchPayer,
    dlmm: ACCOUNTS,
  };
  const fetchImpl: FetchLike = async (path, init) => {
    order.push("bench");
    posted.push({
      path: String(path),
      transaction: (JSON.parse(String(init?.body)) as { transaction: string })
        .transaction,
      lastValidBlockHeight: (
        JSON.parse(String(init?.body)) as { lastValidBlockHeight: string }
      ).lastValidBlockHeight,
    });
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  const deps = {
    fetch: fetchImpl,
    approve: async (request: { rpId: string; challenge: Uint8Array }) => {
      order.push("passkey");
      approvals.push(request);
      return (options.signer ?? passkey).assert(request.challenge);
    },
    signTransaction: async (wire: string) => {
      order.push("wallet");
      const { transaction } = decode(wire);
      return getBase64EncodedWireTransaction({
        ...transaction,
        signatures: {
          ...transaction.signatures,
          [owner]: await signBytes(
            ownerKeys.privateKey,
            new Uint8Array(transaction.messageBytes)
          ),
        },
      });
    },
    now: () => NOW_MS,
    random: () => 0.5,
  };
  return { input, deps, order, approvals, posted };
}

describe("pulling in the browser", () => {
  test("the passkey, then the wallet, then Bench: nothing reaches Bench before both have signed", async () => {
    const b = browser();
    const outcome = await pullLiquidity(b.input, b.deps);
    expect(outcome).toEqual({ status: "landed", signature: "5".repeat(88) });
    expect(b.order).toEqual(["passkey", "wallet", "bench"]);
    expect(b.posted).toHaveLength(1);
    expect(b.posted[0].path).toBe("/api/pull/relay");
  });

  test("the passkey approves this pull: this token, the current counter, four minutes by the chain's clock", async () => {
    const b = browser();
    await pullLiquidity(b.input, b.deps);
    // The chain's clock as the page read it, not the device's, which is 5
    // minutes ahead here: by that one the program would refuse the approval
    // as lasting too long.
    const expiresAt = NOW + 240n;
    expect(APPROVAL_LIFETIME).toBe(240);
    expect(b.approvals).toHaveLength(1);
    expect(b.approvals[0].rpId).toBe("localhost");
    expect(b.approvals[0].challenge).toEqual(
      pullChallenge(BENCH_PROGRAM_ADDRESS, mint, COUNTER, expiresAt)
    );

    // What Bench gets carries that approval: the key that signed, a signature
    // the precompile will accept, and the expiry the challenge names.
    const { instructions } = decode(b.posted[0].transaction);
    expect(instructions).toHaveLength(2);
    const [check, pull] = instructions;
    expect(check.programAddress).toBe(SECP256R1_PROGRAM_ADDRESS);
    const data = new Uint8Array(check.data!);
    const signature = data.slice(16, 80);
    const key = data.slice(80, 113);
    const message = data.slice(113);
    expect(Array.from(key)).toEqual(Array.from(passkey.publicKey));
    expect(await verifyPasskeySignature(key, signature, message)).toBe(true);
    const parsed = parseDlmmWithdrawAllInstruction(
      pull as Parameters<typeof parseDlmmWithdrawAllInstruction>[0]
    );
    expect(parsed.data.approval).toEqual({
      expiresAt,
      clientData: { __kind: "Standard" },
    });
    expect(parsed.accounts.owner.address).toBe(owner);
    expect(parsed.accounts.mint.address).toBe(mint);
    expect(parsed.accounts.pool.address).toBe(pool);
    // The pool's own accounts, as the token's DLMM Pro record names them.
    expect(parsed.accounts.position.address).toBe(ACCOUNTS.position);
    expect(parsed.accounts.tickArrayLower.address).toBe(
      ACCOUNTS.tickArrayLower
    );
    expect(parsed.accounts.tickArrayUpper.address).toBe(
      ACCOUNTS.tickArrayUpper
    );
  });

  // The verification round's N-20: the chain's clock is the browser's RPC's
  // answer, so it is held to the device's.
  test("the expiry counts from the earlier of the chain's clock and the device's; a chain clock far ahead of the device's is refused", async () => {
    const expiryOf = (b: ReturnType<typeof browser>) => {
      const { instructions } = decode(b.posted[0].transaction);
      return parseDlmmWithdrawAllInstruction(
        instructions[1] as Parameters<typeof parseDlmmWithdrawAllInstruction>[0]
      ).data.approval.expiresAt;
    };
    // The device ahead of the chain (the fixtures' 5 minutes), or level: the chain's.
    for (const deviceMs of [NOW_MS, Number(NOW) * 1000]) {
      const b = browser();
      await pullLiquidity(b.input, { ...b.deps, now: () => deviceMs });
      expect(expiryOf(b)).toBe(NOW + 240n);
    }
    // The chain a minute ahead of the device: the device's, so the approval
    // lasts four minutes from now and no longer.
    const ahead = browser();
    await pullLiquidity(ahead.input, {
      ...ahead.deps,
      now: () => Number(NOW) * 1000 - 60_000,
    });
    expect(expiryOf(ahead)).toBe(NOW - 60n + 240n);
    // Further ahead: refused before the passkey is asked.
    for (const deviceMs of [Number(NOW) * 1000 - 600_000, 0]) {
      const b = browser();
      await expect(
        pullLiquidity(b.input, { ...b.deps, now: () => deviceMs })
      ).rejects.toMatchObject({ code: "clock_behind" });
      expect(b.approvals).toEqual([]);
      expect(b.posted).toEqual([]);
    }
    // A later read of the chain, a later expiry.
    const later = browser();
    await pullLiquidity({ ...later.input, chainTime: NOW + 20n }, later.deps);
    expect(later.approvals[0].challenge).toEqual(
      pullChallenge(BENCH_PROGRAM_ADDRESS, mint, COUNTER, NOW + 260n)
    );
  });

  test("Bench gets it paid and signed by the owner's wallet, with bench_payer's slot empty", async () => {
    const b = browser();
    await pullLiquidity(b.input, b.deps);
    const { transaction, compiled } = decode(b.posted[0].transaction);
    // The owner's wallet is the fee payer: it signs first.
    expect(compiled.staticAccounts[0]).toBe(owner);
    expect(Object.keys(transaction.signatures)).toEqual([owner, benchPayer]);
    expect(transaction.signatures[benchPayer]).toBeNull();
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(owner),
        transaction.signatures[owner] as SignatureBytes,
        transaction.messageBytes
      )
    ).toBe(true);
  });

  test("any of the owner's keys may approve; the transaction names the one that did", async () => {
    const b = browser({ signer: otherPasskey });
    await pullLiquidity(b.input, b.deps);
    const { instructions } = decode(b.posted[0].transaction);
    expect(
      Array.from(new Uint8Array(instructions[0].data!).slice(80, 113))
    ).toEqual(Array.from(otherPasskey.publicKey));
  });

  test("where pulls go through Jito: the page's tip, from the owner's wallet to one of Jito's accounts, after the pull", async () => {
    const b = browser({ tip: { lamports: "250000" } });
    await pullLiquidity(b.input, b.deps);
    const { instructions } = decode(b.posted[0].transaction);
    expect(instructions).toHaveLength(3);
    expect(instructions[1].programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(parseTipInstruction(instructions[2])).toEqual({
      payer: owner,
      // random() is 0.5 here.
      tipAccount: JITO_TIP_ACCOUNTS[4],
      lamports: 250_000n,
    });
  });

  test("a wallet holding less than its minimum, the fee and the tip: nothing is asked of anyone, not even the passkey", async () => {
    for (const [tip, needs] of [
      [null, WALLET_MINIMUM + FEE],
      [{ lamports: "250000" }, WALLET_MINIMUM + FEE + 250_000n],
    ] as const) {
      const enough = browser({ tip, walletLamports: needs });
      expect((await pullLiquidity(enough.input, enough.deps)).status).toBe(
        "landed"
      );

      const stages: string[] = [];
      const short = browser({ tip, walletLamports: needs - 1n });
      const error = await pullLiquidity(short.input, {
        ...short.deps,
        onStage: (stage) => stages.push(stage),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PullRequestError);
      expect(error).toMatchObject({ code: "wallet_short", status: 0 });
      expect((error as Error).message).toContain(
        tip ? "the network fee and Jito's tip are" : "the network fee is"
      );
      expect(short.order).toEqual([]);
      expect(stages).toEqual([]);
    }
  });

  test("a wallet that isn't a plain wallet any more: nothing is asked of anyone, not even the passkey, whatever it holds; said before a short wallet", async () => {
    for (const walletLamports of [1_000_000_000n, 0n]) {
      const stages: string[] = [];
      const b = browser({ walletPlain: false, walletLamports });
      const error = await pullLiquidity(b.input, {
        ...b.deps,
        onStage: (stage) => stages.push(stage),
      }).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PullRequestError);
      expect(error).toMatchObject({ code: "wallet_not_plain", status: 0 });
      expect((error as Error).message).toContain("your token's vault");
      expect(b.order).toEqual([]);
      expect(b.posted).toHaveLength(0);
      expect(stages).toEqual([]);
    }
  });

  test("the rent is lent by Bench's payer as the program's settings name it (the second review's H-37): another one in Bench's config, or settings that couldn't be read, stop the pull before the passkey", async () => {
    const other = address("7Yz5mVEGoR9YEnmQTMPZPqQ6Xc7pLRLqqSJbKqz9T6nV");
    for (const [chainPayer, code] of [
      [other, "wrong_payer"],
      [null, "settings_unread"],
      [undefined, "settings_unread"],
    ] as const) {
      const stages: string[] = [];
      const b = browser();
      const error = await pullLiquidity(
        { ...b.input, benchPayer: chainPayer },
        { ...b.deps, onStage: (stage) => stages.push(stage) }
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(PullRequestError);
      expect(error).toMatchObject({ code, status: 0 });
      // Nothing asked of anyone: not the passkey, the wallet or Bench.
      expect(b.order).toEqual([]);
      expect(b.posted).toHaveLength(0);
      expect(stages).toEqual([]);
    }
  });

  test("the relay is sent the pull's blockhash's last valid block height, as the page read it (the second review's H-17)", async () => {
    const b = browser();
    await pullLiquidity(b.input, b.deps);
    expect(b.posted[0].lastValidBlockHeight).toBe(
      b.input.lifetime.lastValidBlockHeight.toString()
    );
  });

  test("the pull names the chain's payer as its lender: where the config agrees, that one", async () => {
    const b = browser();
    await pullLiquidity(b.input, b.deps);
    const transaction = getTransactionDecoder().decode(
      getBase64Encoder().encode(b.posted[0].transaction)
    );
    // The lender's signature slot is the chain's payer's, left empty.
    expect(Object.keys(transaction.signatures)).toContain(benchPayer);
  });

  test("the wallet's minimum is the one the page read from the cluster", async () => {
    const b = browser({ walletLamports: WALLET_MINIMUM + FEE });
    const error = await pullLiquidity(
      { ...b.input, walletMinimum: WALLET_MINIMUM + 1n },
      b.deps
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "wallet_short" });
    expect(b.order).toEqual([]);
  });

  test("a passkey that isn't one of the owner's: nothing is signed or sent", async () => {
    const b = browser({ signer: stranger });
    let error: unknown;
    try {
      await pullLiquidity(b.input, b.deps);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PullRequestError);
    expect((error as PullRequestError).code).toBe("unknown_passkey");
    expect(b.order).toEqual(["passkey"]);
  });

  test("an approval the owner cancels, or a wallet that doesn't sign: nothing is sent", async () => {
    const cancelled = browser();
    cancelled.deps.approve = async () => {
      cancelled.order.push("passkey");
      throw new Error("The request was cancelled");
    };
    expect(pullLiquidity(cancelled.input, cancelled.deps)).rejects.toThrow(
      "cancelled"
    );
    expect(cancelled.posted).toHaveLength(0);

    const unsigned = browser();
    unsigned.deps.signTransaction = async () => {
      unsigned.order.push("wallet");
      throw new Error("no_session");
    };
    expect(pullLiquidity(unsigned.input, unsigned.deps)).rejects.toThrow(
      "no_session"
    );
    expect(unsigned.order).not.toContain("bench");
  });
});

describe("what Bench answers", () => {
  test("expired, failed, unknown: passed on as they are", async () => {
    const signature = "4".repeat(88);
    for (const body of [
      { status: "expired" },
      { status: "failed", signature },
      { status: "unknown", signature },
    ]) {
      const b = browser({ answer: { status: 200, body } });
      expect(await pullLiquidity(b.input, b.deps)).toEqual(
        body as Awaited<ReturnType<typeof pullLiquidity>>
      );
    }
  });

  test("a refusal: its code, message, status and the program's logs", async () => {
    const b = browser({
      answer: {
        status: 422,
        body: {
          error: {
            code: "simulation_failed",
            message: "The pull failed in simulation",
            logs: ["Program log: Error Code: WrongPasskeyChallenge."],
          },
        },
      },
    });
    let error: unknown;
    try {
      await pullLiquidity(b.input, b.deps);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(PullRequestError);
    const refusal = error as PullRequestError;
    expect(refusal.code).toBe("simulation_failed");
    expect(refusal.status).toBe(422);
    expect(refusal.message).toBe("The pull failed in simulation");
    expect(refusal.logs).toEqual([
      "Program log: Error Code: WrongPasskeyChallenge.",
    ]);
  });

  test("an answer that can't be read is an error, not a landing", async () => {
    for (const answer of [
      { status: 200, body: { status: "landed" } },
      { status: 200, body: { status: "closed", signature: "x" } },
      { status: 200, body: null },
      { status: 502, body: "<html>" },
    ]) {
      const b = browser({ answer });
      let error: unknown;
      try {
        await pullLiquidity(b.input, b.deps);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(PullRequestError);
      expect((error as PullRequestError).code).toBe("request_failed");
    }
  });
});

describe("the pop-up's stages and the relay's time", () => {
  test("each stage is told as it begins, and the relay is the first request, after both signatures", async () => {
    const b = browser();
    const seen: string[] = [];
    await pullLiquidity(b.input, {
      ...b.deps,
      onStage: (stage) => seen.push(`stage:${stage}`),
      approve: async (request) => {
        seen.push("passkey");
        return b.deps.approve(request);
      },
      signTransaction: async (wire) => {
        seen.push("wallet");
        return b.deps.signTransaction(wire);
      },
    });
    expect(seen).toEqual([
      "stage:preparing",
      "passkey",
      "stage:signing",
      "wallet",
      "stage:confirming",
    ]);
    expect(b.order).toEqual(["passkey", "wallet", "bench"]);
  });

  test("past its deadline it stops before anything reaches Bench: after the passkey, or after the wallet", async () => {
    // The owner took too long at the passkey.
    const slowPasskey = browser();
    const error = await pullLiquidity(slowPasskey.input, {
      ...slowPasskey.deps,
      deadline: NOW_MS - 1,
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "too_slow", status: 0 });
    expect(slowPasskey.order).toEqual(["passkey"]);
    expect(slowPasskey.posted).toEqual([]);

    // The wallet took too long: the clock moves while it signs.
    const slowWallet = browser();
    let clock = NOW_MS;
    const late = await pullLiquidity(slowWallet.input, {
      ...slowWallet.deps,
      now: () => clock,
      deadline: NOW_MS + 1_000,
      signTransaction: async (wire) => {
        clock += 5_000;
        return slowWallet.deps.signTransaction(wire);
      },
    }).catch((caught: unknown) => caught);
    expect(late).toMatchObject({ code: "too_slow" });
    expect(slowWallet.posted).toEqual([]);

    // In time: as always.
    const quick = browser();
    await pullLiquidity(quick.input, {
      ...quick.deps,
      deadline: NOW_MS + 60_000,
    });
    expect(quick.posted).toHaveLength(1);
  });

  test("a relay that doesn't answer in its time ends: the pull may still land", async () => {
    const b = browser();
    const silent: FetchLike = (_path, init) =>
      new Promise<Response>((_resolve, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal!.reason)
        )
      );
    const error = await pullLiquidity(b.input, {
      ...b.deps,
      fetch: silent,
      timeouts: { relayMs: 10 },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PullRequestError);
    expect(error).toMatchObject({ code: "request_failed", status: 0 });
    expect((error as Error).message).toContain("may still land");
    expect(PULL_RELAY_TIMEOUT_MS).toBe(130_000);
  });
});

describe("the keys an approval may come from", () => {
  const keys: PullKeysState = {
    keys: [passkey.publicKey, otherPasskey.publicKey],
    counter: COUNTER,
    recoveryKey: stranger.publicKey,
    recoveryStartedAt: NOW - BigInt(RECOVERY_DELAY) + 10n,
  };

  test("the registered keys, while no recovery has matured", () => {
    expect(usablePullKeys({ ...keys, recoveryStartedAt: 0n }, NOW)).toEqual(
      keys.keys
    );
    // Ten seconds short of its seven days.
    expect(usablePullKeys(keys, NOW)).toEqual(keys.keys);
    expect(usablePullKeys(keys, NOW + 9n)).toEqual(keys.keys);
  });

  test("the replacement alone, once a recovery's seven days have passed", () => {
    expect(usablePullKeys(keys, NOW + 10n)).toEqual([stranger.publicKey]);
    expect(usablePullKeys(keys, NOW + 1_000_000n)).toEqual([
      stranger.publicKey,
    ]);
  });

  test("a matured recovery in the browser: only the replacement approves a pull", async () => {
    const pullKeys = {
      ...keys,
      recoveryStartedAt: NOW - BigInt(RECOVERY_DELAY),
    };
    const old = browser({ pullKeys });
    let error: unknown;
    try {
      await pullLiquidity(old.input, old.deps);
    } catch (caught) {
      error = caught;
    }
    expect((error as PullRequestError).code).toBe("unknown_passkey");

    const replaced = browser({ pullKeys, signer: stranger });
    expect((await pullLiquidity(replaced.input, replaced.deps)).status).toBe(
      "landed"
    );
  });

  test("matured by the chain's clock, as the program judges it, not by the device's", async () => {
    // 100 seconds short by the chain's clock; by the device's, 5 minutes
    // ahead, it would have matured.
    const pullKeys = {
      ...keys,
      recoveryStartedAt: NOW - BigInt(RECOVERY_DELAY) + 100n,
    };
    const b = browser({ pullKeys });
    expect((await pullLiquidity(b.input, b.deps)).status).toBe("landed");
  });
});

describe("the wallet that signs by default", () => {
  test("the owner's, the pull's fee payer: Turnkey is asked for the owner's wallet, never Bench's payer", async () => {
    const real = { ...(await import("../turnkey/client")) };
    const asked: Address[] = [];
    mock.module("../turnkey/client", () => ({
      ...real,
      signWithTurnkey: async (
        expectedAddress: Address,
        bytes: ReadonlyUint8Array
      ) => {
        asked.push(expectedAddress);
        const transaction = getTransactionDecoder().decode(bytes);
        return new Uint8Array(
          getTransactionEncoder().encode({
            ...transaction,
            signatures: {
              ...transaction.signatures,
              [owner]: await signBytes(
                ownerKeys.privateKey,
                new Uint8Array(transaction.messageBytes)
              ),
            },
          })
        );
      },
    }));
    try {
      const b = browser();
      // No wallet of the test's own: the page's default signs.
      const deps = { ...b.deps, signTransaction: undefined };
      expect((await pullLiquidity(b.input, deps)).status).toBe("landed");
      expect(asked).toEqual([owner]);
      const { transaction } = decode(b.posted[0].transaction);
      expect(
        await verifySignature(
          await getPublicKeyFromAddress(owner),
          transaction.signatures[owner] as SignatureBytes,
          transaction.messageBytes
        )
      ).toBe(true);
    } finally {
      mock.module("../turnkey/client", () => real);
    }
    // Loading the real Turnkey client, to put it back, takes a second or two.
  }, 30_000);
});
