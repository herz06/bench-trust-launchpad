import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  getAddressDecoder,
  getBase64Decoder,
  getBase64Encoder,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  verifySignature,
  type Address,
  type Instruction,
  type SignatureBytes,
} from "@solana/kit";
import {
  BENCH_PROGRAM_ADDRESS,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { findLaunchAddresses } from "../launch-addresses";
import { getSecp256r1Instruction } from "../pull-keys/encoding";
import { findPullAccounts } from "../pull/accounts";
import { getTipInstruction, MAX_TIP_LAMPORTS } from "../pull/jito";
import {
  buildPullTransaction,
  buildWithdrawAllInstruction,
  PULL_COMPUTE_UNIT_LIMIT,
  PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../pull/transactions";
import { encodeV1, parseV1, type V1 } from "../testing/v1-wire";
import { SECP256R1_PROGRAM_ADDRESS } from "./pull-key-relay";
import {
  checkPullTransaction,
  MAX_PULL_COMPUTE_UNIT_LIMIT,
  PullError,
  type PullErrorCode,
} from "./pull-relay";
import {
  accountsOf,
  APPROVAL,
  BLOCKHASH,
  CONFIG,
  decode,
  LIFETIME,
  liveToken,
  newKeys,
  PAYER_LAMPORTS,
  setup,
  signAs,
  SYSTEM_PROGRAM,
  TIP,
} from "./test-pull";
import { rentFor } from "./test-token-chain";

/** A version 1 message's budget, or none. */
type Config = Parameters<typeof setTransactionMessageConfig>[0] | null;

/** A transaction of these instructions, built by hand: for what a browser of Bench's never sends. */
function handBuilt(
  feePayer: Address,
  instructions: readonly Instruction[],
  options: {
    version?: 0 | 1;
    config?: Config;
  } = {}
): string {
  const base = pipe(
    createTransactionMessage({ version: options.version ?? 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(LIFETIME, m),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  const config =
    options.config === undefined
      ? {
          computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        }
      : options.config;
  const message =
    (options.version ?? 1) === 1 && config
      ? setTransactionMessageConfig(
          config,
          base as Parameters<typeof setTransactionMessageConfig>[1]
        )
      : base;
  return getBase64EncodedWireTransaction(
    compileTransaction(message as Parameters<typeof compileTransaction>[0])
  );
}

async function refused(
  attempt: Promise<unknown>,
  code: PullErrorCode,
  message?: string
): Promise<PullError> {
  let error: unknown;
  try {
    await attempt;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(PullError);
  const pullError = error as PullError;
  expect(pullError.code).toBe(code);
  if (message) expect(pullError.message).toContain(message);
  return pullError;
}

// Nothing about a pull is logged, whatever becomes of it.
let logged: ReturnType<typeof spyOn>[] = [];
beforeEach(() => {
  logged = (["log", "info", "warn", "error", "debug"] as const).map((level) =>
    spyOn(console, level).mockImplementation(() => {})
  );
});
afterEach(() => {
  for (const spy of logged) {
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  }
});

describe("relaying a pull", () => {
  test("checked, simulated as the member sent it, then signed by bench_payer and submitted", async () => {
    const s = await setup();
    const wire = await s.pull();
    const result = await s.relay(wire);

    // Simulated once, exactly as sent: bench_payer hadn't signed anything
    // yet, and its account after the pull was asked for.
    expect(s.simulated).toEqual([wire]);
    expect(s.signedAtSimulation).toEqual([0]);
    expect(s.watched).toEqual([s.payer.address]);
    expect(decode(s.simulated[0]).signatures[s.payer.address]).toBeNull();

    // Then bench_payer signed that one message, and the pull was handed over.
    expect(s.payer.signed).toHaveLength(1);
    expect(s.submissions).toHaveLength(1);
    const submitted = decode(s.submissions[0].wire);
    expect(new Uint8Array(submitted.messageBytes)).toEqual(
      new Uint8Array(decode(wire).messageBytes)
    );
    expect(s.payer.signed[0]).toEqual(new Uint8Array(submitted.messageBytes));
    for (const signer of [s.payer.address, s.member.address]) {
      expect(
        await verifySignature(
          await getPublicKeyFromAddress(signer),
          submitted.signatures[signer] as SignatureBytes,
          submitted.messageBytes
        )
      ).toBe(true);
    }
    expect(s.submissions[0].signature).toBe(
      getSignatureFromTransaction(submitted)
    );
    expect(s.submissions[0].blockhash).toBe(BLOCKHASH);
    expect(result).toEqual({
      status: "landed",
      signature: s.submissions[0].signature,
    });
  });

  test("what became of it is passed on", async () => {
    const s = await setup();
    s.state.outcome = { status: "landed-with-error" };
    const failed = await s.relay(await s.pull());
    expect(failed).toEqual({
      status: "failed",
      signature: s.submissions[0].signature,
    });

    s.state.outcome = { status: "expired" };
    expect(await s.relay(await s.pull())).toEqual({ status: "expired" });

    s.state.outcome = { status: "unknown" };
    expect(await s.relay(await s.pull())).toEqual({
      status: "unknown",
      signature: s.submissions[2].signature,
    });
  });

  test("a pull that was never handed over is an error, and says nothing happened", async () => {
    const s = await setup();
    for (const [reason, message] of [
      ["no-trusted-leader", "No validator Bench trusts"],
      ["refused", "wasn't accepted"],
      ["unreachable", "couldn't be submitted"],
    ] as const) {
      s.state.outcome = { status: "not-sent", reason };
      const error = await refused(s.relay(await s.pull()), "not_sent", message);
      expect(error.status).toBe(503);
    }
  });

  test("where pulls go through Jito, the pull carries the tip", async () => {
    const s = await setup({ tip: true });
    const result = await s.relay(await s.pull());
    expect(result.status).toBe("landed");
    expect(s.submissions).toHaveLength(1);
  });
});

describe("what the relay refuses before anything is signed", () => {
  /** After a refusal: bench_payer signed nothing and nothing was handed over. */
  const untouched = (s: Awaited<ReturnType<typeof setup>>) => {
    expect(s.payer.signed).toHaveLength(0);
    expect(s.submissions).toHaveLength(0);
  };

  test("too many requests, before anything is read", async () => {
    const s = await setup();
    s.state.allowed = false;
    await refused(s.relay(await s.pull()), "rate_limited");
    expect(s.chain.reads).toHaveLength(0);
    untouched(s);
  });

  test("a member without a wallet", async () => {
    const s = await setup();
    await refused(
      s.relay(await s.pull(), "00000000-0000-4000-8000-000000000000"),
      "no_wallet"
    );
    untouched(s);
  });

  test("something that isn't a transaction", async () => {
    const s = await setup();
    await refused(s.relay("not base64 !!"), "bad_transaction");
    await refused(s.relay("AAAA"), "bad_transaction");
    untouched(s);
  });

  test("a wallet without a token, with one that hasn't launched, or with a restart pending", async () => {
    const s = await setup();
    const wire = await s.pull();
    const a = await findPullAccounts({
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
    });

    const record = s.chain.accounts.get(a.launchRecord)!;
    const state = s.chain.accounts.get(a.tokenState)!;
    s.chain.accounts.delete(a.tokenState);
    await refused(s.relay(wire), "no_token");

    for (const phase of [SalePhase.Open, SalePhase.Closed]) {
      s.chain.set({
        ...state,
        data: Uint8Array.from(
          getTokenStateEncoder().encode({
            ...getTokenStateDecoder().decode(state.data),
            phase,
          })
        ),
      });
      await refused(s.relay(wire), "not_live");
    }

    // Live, but its record is missing: not something a launch leaves.
    s.chain.set(state);
    s.chain.accounts.delete(a.launchRecord);
    await refused(s.relay(wire), "not_live");

    s.chain.set(record);
    await liveToken(s.chain, s.member.address, s.mint, s.pool, {
      restartPending: true,
    });
    await refused(s.relay(wire), "restart_pending");
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("a chain that can't be read", async () => {
    const s = await setup();
    const wire = await s.pull();
    s.chain.failReads = true;
    const error = await refused(s.relay(wire), "send_failed");
    expect(error.message).not.toContain("RPC is down");
    untouched(s);
  });

  test("a pull for another wallet's token, even signed by that wallet", async () => {
    const s = await setup();
    const other = await newKeys();
    const otherMint = (await newKeys()).address;
    const { pool } = await findLaunchAddresses({
      mint: otherMint,
      dammConfig: CONFIG,
    });
    await liveToken(s.chain, other.address, otherMint, pool);
    const theirs = await signAs(
      other,
      await buildPullTransaction(
        { ...s.context, owner: other.address, mint: otherMint, pool },
        APPROVAL
      )
    );
    await refused(s.relay(theirs), "not_own_wallet");
    untouched(s);
  });

  test("the member's wallet with another token's accounts, or another pool", async () => {
    const s = await setup();
    const otherMint = (await newKeys()).address;
    const other = await findLaunchAddresses({
      mint: otherMint,
      dammConfig: CONFIG,
    });
    for (const change of [
      { mint: otherMint, pool: other.pool },
      { pool: other.pool },
    ]) {
      const wire = await signAs(
        s.member,
        await buildPullTransaction({ ...s.context, ...change }, APPROVAL)
      );
      await refused(s.relay(wire), "bad_transaction", "member's token");
    }
    untouched(s);
  });

  test("a legacy or version 0 transaction", async () => {
    const s = await setup();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await buildWithdrawAllInstruction({
        payer: s.payer.address,
        owner: s.member.address,
        mint: s.mint,
        pool: s.pool,
        approval: APPROVAL.approval,
      }),
    ];
    const v0 = await signAs(
      s.member,
      handBuilt(s.member.address, instructions, { version: 0 })
    );
    await refused(s.relay(v0), "bad_transaction", "version 1");
    untouched(s);
  });

  test("another fee payer than the token's owner: bench_payer, as before step 10, or anyone else", async () => {
    const s = await setup();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await buildWithdrawAllInstruction({
        payer: s.payer.address,
        owner: s.member.address,
        mint: s.mint,
        pool: s.pool,
        approval: APPROVAL.approval,
      }),
    ];
    const stranger = await newKeys();
    for (const feePayer of [s.payer.address, stranger.address]) {
      const wire = await signAs(
        stranger,
        await signAs(s.member, handBuilt(feePayer, instructions))
      );
      await refused(s.relay(wire), "bad_transaction", "fee payer");
    }
    untouched(s);
  });

  test("the fee payer is the owner as the chain names the token's: a state that names another owner leaves no fee payer that passes", async () => {
    const s = await setup();
    const wire = await s.pull();
    const a = await findPullAccounts({
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
    });
    const state = s.chain.accounts.get(a.tokenState)!;
    s.chain.set({
      ...state,
      data: Uint8Array.from(
        getTokenStateEncoder().encode({
          ...getTokenStateDecoder().decode(state.data),
          owner: (await newKeys()).address,
        })
      ),
    });
    await refused(s.relay(wire), "bad_transaction", "fee payer");
    untouched(s);
  });

  test("a budget that is missing, over the caps, with a larger heap or any priority fee", async () => {
    const s = await setup();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await buildWithdrawAllInstruction({
        payer: s.payer.address,
        owner: s.member.address,
        mint: s.mint,
        pool: s.pool,
        approval: APPROVAL.approval,
      }),
    ];
    const good = {
      computeUnitLimit: PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    };
    for (const [config, message] of [
      [null, "compute unit limit"],
      [
        { ...good, computeUnitLimit: MAX_PULL_COMPUTE_UNIT_LIMIT + 1 },
        "compute unit limit",
      ],
      [
        {
          ...good,
          loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + 1,
        },
        "loaded accounts data size",
      ],
      [{ computeUnitLimit: 300_000 }, "loaded accounts data size"],
      [{ ...good, heapSize: 64 * 1024 }, "heap"],
      [{ ...good, priorityFeeLamports: 0n }, "priority fee"],
      [{ ...good, priorityFeeLamports: 1n }, "priority fee"],
      [{ ...good, priorityFeeLamports: 20_000n }, "priority fee"],
    ] as const) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, instructions, { config: config as Config })
      );
      await refused(s.relay(wire), "bad_transaction", message);
    }

    // The largest budget the relay takes, with no priority fee.
    const most = await signAs(
      s.member,
      handBuilt(s.member.address, instructions, {
        config: {
          computeUnitLimit: MAX_PULL_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit: PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        },
      })
    );
    expect((await s.relay(most)).status).toBe("landed");
    expect(s.submissions).toHaveLength(1);
  });

  test("anything riding along: a further instruction, before, between or after", async () => {
    const s = await setup();
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await buildWithdrawAllInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
      approval: APPROVAL.approval,
    });
    // bench_payer's SOL to the member: what a relay must never sign.
    const drain: Instruction = {
      programAddress: SYSTEM_PROGRAM,
      accounts: [
        { address: s.payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: s.member.address, role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array([2, 0, 0, 0, 0, 202, 154, 59, 0, 0, 0, 0]),
    };
    for (const instructions of [
      [check, pull, drain],
      [drain, check, pull],
      [check, drain, pull],
      [check, pull, pull],
      [check],
      [pull],
      [pull, check],
      [check, check, pull],
    ]) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, instructions)
      );
      await refused(s.relay(wire), "bad_transaction");
    }
    untouched(s);
  });

  test("a passkey check with accounts, or with more than one signature", async () => {
    const s = await setup();
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await buildWithdrawAllInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
      approval: APPROVAL.approval,
    });
    const withAccount: Instruction = {
      ...check,
      accounts: [{ address: s.member.address, role: AccountRole.READONLY }],
    };
    // Each signature in the check costs bench_payer a fee.
    const twoSignatures: Instruction = {
      ...check,
      data: Uint8Array.from([2, ...check.data!.slice(1)]),
    };
    const empty: Instruction = { ...check, data: new Uint8Array() };
    for (const bad of [withAccount, twoSignatures, empty]) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, [bad, pull])
      );
      await refused(s.relay(wire), "bad_transaction", "passkey check");
    }
    untouched(s);
  });

  test("withdraw_all with an account more, another role, or a byte more", async () => {
    const s = await setup();
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await buildWithdrawAllInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
      approval: APPROVAL.approval,
    });
    const extraAccount: Instruction = {
      ...pull,
      accounts: [
        ...pull.accounts!,
        { address: (await newKeys()).address, role: AccountRole.WRITABLE },
      ],
    };
    // The settings, which a pull only reads, named writable.
    const writableGlobal: Instruction = {
      ...pull,
      accounts: pull.accounts!.map((account, i) =>
        i === 2 ? { ...account, role: AccountRole.WRITABLE } : account
      ),
    };
    const trailingByte: Instruction = {
      ...pull,
      data: Uint8Array.from([...pull.data!, 0]),
    };
    const otherInstruction: Instruction = {
      ...pull,
      data: Uint8Array.from([
        ...pull.data!.slice(0, 7),
        0,
        ...pull.data!.slice(8),
      ]),
    };
    for (const bad of [
      extraAccount,
      writableGlobal,
      trailingByte,
      otherInstruction,
    ]) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, [check, bad])
      );
      await refused(s.relay(wire), "bad_transaction");
    }
    untouched(s);
  });

  test("a tip where pulls don't go through Jito, and none where they do", async () => {
    const plain = await setup();
    const withTip = await signAs(
      plain.member,
      await buildPullTransaction({ ...plain.context, tip: TIP }, APPROVAL)
    );
    await refused(plain.relay(withTip), "bad_transaction", "exactly");
    untouched(plain);

    const jito = await setup({ tip: true });
    const withoutTip = await signAs(
      jito.member,
      await buildPullTransaction({ ...jito.context, tip: null }, APPROVAL)
    );
    await refused(jito.relay(withoutTip), "bad_transaction", "and the tip");
    untouched(jito);
  });

  test("a tip that isn't the owner's to Jito, within the limits, after the pull", async () => {
    const s = await setup({ tip: true });
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await buildWithdrawAllInstruction({
      payer: s.payer.address,
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
      approval: APPROVAL.approval,
    });
    const tip = getTipInstruction({ payer: s.member.address, ...TIP });
    // The owner's own tip, as their page builds it, is taken.
    const good = await signAs(
      s.member,
      handBuilt(s.member.address, [check, pull, tip])
    );
    expect((await s.relay(good)).status).toBe("landed");
    s.payer.signed.length = 0;
    s.submissions.length = 0;
    const transfer = (lamports: bigint) => {
      const data = new Uint8Array(12);
      const view = new DataView(data.buffer);
      view.setUint32(0, 2, true);
      view.setBigUint64(4, lamports, true);
      return data;
    };
    const tooMuch: Instruction = {
      ...tip,
      data: transfer(MAX_TIP_LAMPORTS + 1n),
    };
    const toTheMember: Instruction = {
      ...tip,
      accounts: [
        tip.accounts![0],
        { address: s.member.address, role: AccountRole.WRITABLE },
        tip.accounts![2],
      ],
    };
    const withoutMarker: Instruction = {
      ...tip,
      accounts: tip.accounts!.slice(0, 2),
    };
    // bench_payer tips Jito: what it did before step 10, and must never do now.
    const fromBenchPayer = getTipInstruction({
      payer: s.payer.address,
      ...TIP,
    });
    for (const bad of [tooMuch, toTheMember, withoutMarker, fromBenchPayer]) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, [check, pull, bad])
      );
      await refused(s.relay(wire), "bad_transaction", "tip");
    }
    // The tip only after the pull, which pays the owner first.
    for (const [instructions, message] of [
      [[check, tip, pull], "withdraw_all"],
      [[tip, check, pull], "passkey check"],
    ] as const) {
      const wire = await signAs(
        s.member,
        handBuilt(s.member.address, instructions)
      );
      await refused(s.relay(wire), "bad_transaction", message);
    }
    untouched(s);
  });

  test("a missing or invalid member signature, another signer's, or a filled bench_payer slot", async () => {
    const s = await setup();
    const unsigned = await buildPullTransaction(s.context, APPROVAL);
    await refused(s.relay(unsigned), "bad_transaction", "signature");

    const stranger = await newKeys();
    const transaction = decode(unsigned);
    const forged = getBase64EncodedWireTransaction({
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [s.member.address]: await signBytes(
          stranger.keyPair.privateKey,
          new Uint8Array(transaction.messageBytes)
        ),
      },
    });
    await refused(s.relay(forged), "bad_transaction", "signature");

    const signed = decode(await s.pull());
    const filled = getBase64EncodedWireTransaction({
      ...signed,
      signatures: {
        ...signed.signatures,
        [s.payer.address]: signed.signatures[s.member.address],
      },
    });
    await refused(s.relay(filled), "bad_transaction", "slot must be empty");
    expect(s.simulated).toHaveLength(0);
    untouched(s);
  });

  test("a pull that fails in simulation: the program's logs go back, and bench_payer never signs", async () => {
    const s = await setup();
    s.state.simulation = {
      err: { InstructionError: [1, { Custom: 6009 }] },
      logs: [
        "Program log: AnchorError occurred. Error Code: WrongPasskeyChallenge.",
      ],
    };
    const error = await refused(s.relay(await s.pull()), "simulation_failed");
    expect(error.status).toBe(422);
    expect(error.logs).toEqual(s.state.simulation.logs);
    expect(s.simulated).toHaveLength(1);
    untouched(s);
  });

  test("an RPC that doesn't answer the simulation: nothing of its error leaves", async () => {
    const s = await setup();
    s.state.simulateThrows = true;
    const error = await refused(s.relay(await s.pull()), "send_failed");
    expect(error.message).not.toContain("secret-test-key");
    expect(error.message).not.toContain("rpc.example.com");
    untouched(s);
  });
});

describe("what the simulation must show of bench_payer: it ends where it began", () => {
  /** After a refusal past the simulation: bench_payer signed nothing and nothing was handed over. */
  const unsigned = (s: Awaited<ReturnType<typeof setup>>) => {
    expect(s.simulated).toHaveLength(1);
    expect(s.payer.signed).toHaveLength(0);
    expect(s.submissions).toHaveLength(0);
  };
  /** The token's wrapped-SOL address, holding `lamports` someone sent there. */
  async function gift(s: Awaited<ReturnType<typeof setup>>, lamports: bigint) {
    const { pullWsol } = await findPullAccounts({
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
    });
    s.chain.set({
      address: pullWsol,
      owner: SYSTEM_PROGRAM,
      lamports,
      executable: false,
      data: new Uint8Array(),
    });
  }
  /** The rent of the pull's wrapped-SOL account, which bench_payer lends. */
  const LENT = rentFor(165);

  /**
   * The same pull relayed again with the simulation moving bench_payer's
   * lamports by `moves`: whether Bench signed and handed it over this time.
   */
  async function relayedWith(
    s: Awaited<ReturnType<typeof setup>>,
    wire: string,
    moves: bigint
  ): Promise<boolean> {
    const signed = s.payer.signed.length;
    const handed = s.submissions.length;
    const simulated = s.simulated.length;
    s.state.payerMoves = moves;
    const outcome = await s.relay(wire).then(
      () => null,
      (error: unknown) => error
    );
    // Simulated once each time; refused before signing, or signed and
    // handed over once.
    expect(s.simulated.length).toBe(simulated + 1);
    if (outcome === null) {
      expect(s.payer.signed.length).toBe(signed + 1);
      expect(s.submissions.length).toBe(handed + 1);
      return true;
    }
    expect(outcome).toBeInstanceOf(PullError);
    expect(outcome).toMatchObject({ code: "payer_changed", status: 422 });
    expect(s.payer.signed.length).toBe(signed);
    expect(s.submissions.length).toBe(handed);
    return false;
  }

  for (const nodeBalances of [true, false])
    test(`${nodeBalances ? "with the node's balances" : "without them, as on Surfpool"}: a pull that would leave bench_payer with a lamport less, or more, is refused before it signs`, async () => {
      const s = await setup({ tip: true });
      s.state.nodeBalances = nodeBalances;
      const wire = await s.pull();
      for (const moves of [-1n, 1n, -15_000n, -100_000n, -LENT, LENT])
        expect(await relayedWith(s, wire, moves)).toBe(false);
      // Exactly what it had: signed and handed over.
      expect(await relayedWith(s, wire, 0n)).toBe(true);
    });

  test("lamports someone sent to the wrapped-SOL address: bench_payer lends that much less and gets the whole rent back, so it may end higher by them, the rent at most, and by nothing else", async () => {
    for (const nodeBalances of [true, false]) {
      const s = await setup();
      s.state.nodeBalances = nodeBalances;
      const wire = await s.pull();
      for (const [lying, spared] of [
        // A wallet's minimum: what a plain transfer can leave there.
        [650_240n, 650_240n],
        [LENT - 1n, LENT - 1n],
        [LENT, LENT],
        [LENT + 5_000_000n, LENT],
      ] as const) {
        await gift(s, lying);
        expect(await relayedWith(s, wire, spared)).toBe(true);
        for (const moves of [0n, spared - 1n, spared + 1n])
          expect(await relayedWith(s, wire, moves)).toBe(false);
      }
    }
  });

  test("with the node's balances, they are the simulation's own: nothing else is read for them", async () => {
    const s = await setup();
    const { pullWsol } = await findPullAccounts({
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
    });
    // bench_payer's account isn't even on the chain the relay reads: the
    // simulation's balances decide.
    s.chain.accounts.delete(s.payer.address);
    expect((await s.relay(await s.pull())).status).toBe("landed");
    expect(s.chain.reads).not.toContain(pullWsol);
    expect(s.chain.reads).not.toContain(s.payer.address);
  });

  test("without them, bench_payer and the wrapped-SOL address are read just after the simulation, in one request", async () => {
    const s = await setup();
    s.state.nodeBalances = false;
    const { pullWsol } = await findPullAccounts({
      owner: s.member.address,
      mint: s.mint,
      pool: s.pool,
    });
    expect((await s.relay(await s.pull())).status).toBe("landed");
    expect(s.chain.requests).toContainEqual([s.payer.address, pullWsol]);

    // What bench_payer holds now isn't what it held when the simulation
    // ran (another of Bench's transactions landed in between): refused.
    const raced = await setup();
    raced.state.nodeBalances = false;
    const wire = await raced.pull();
    const simulate = raced.deps.rpc.simulate;
    raced.deps.rpc.simulate = async (transaction, benchPayer) => {
      const answer = await simulate(transaction, benchPayer);
      raced.chain.set({
        address: raced.payer.address,
        owner: SYSTEM_PROGRAM,
        lamports: PAYER_LAMPORTS - 5_000n,
        executable: false,
        data: new Uint8Array(),
      });
      return answer;
    };
    await refused(raced.relay(wire), "payer_changed");
    unsigned(raced);
  });

  test("balances that don't match the message's accounts are passed over for the read", async () => {
    const s = await setup();
    const simulate = s.deps.rpc.simulate;
    s.deps.rpc.simulate = async (transaction, benchPayer) => {
      const answer = await simulate(transaction, benchPayer);
      return {
        ...answer,
        // One account short, as a node that lists them otherwise might.
        balances: answer.balances && {
          before: answer.balances.before.slice(1),
          after: answer.balances.after.slice(1),
        },
      };
    };
    expect((await s.relay(await s.pull())).status).toBe("landed");
    expect(s.chain.requests.length).toBeGreaterThan(0);
  });

  test("a node that says nothing of bench_payer after, or a chain that can't be read then: nothing is signed, and nothing of the RPC's error leaves", async () => {
    const silent = await setup();
    silent.state.nodeBalances = false;
    silent.state.payerAfterKnown = false;
    const error = await refused(
      silent.relay(await silent.pull()),
      "send_failed",
      "couldn't tell what the pull does to its payer"
    );
    expect(error.status).toBe(502);
    unsigned(silent);

    const down = await setup();
    down.state.nodeBalances = false;
    const wire = await down.pull();
    const simulate = down.deps.rpc.simulate;
    down.deps.rpc.simulate = async (transaction, benchPayer) => {
      const answer = await simulate(transaction, benchPayer);
      down.chain.failReads = true;
      return answer;
    };
    const failed = await refused(
      down.relay(wire),
      "send_failed",
      "The chain couldn't be read"
    );
    expect(failed.message).not.toContain("RPC is down");
    unsigned(down);

    // Without bench_payer's account at all, nothing tells what it held.
    const gone = await setup();
    gone.state.nodeBalances = false;
    gone.chain.accounts.delete(gone.payer.address);
    await refused(
      gone.relay(await gone.pull()),
      "send_failed",
      "couldn't tell what the pull does to its payer"
    );
    unsigned(gone);
  });
});

describe("checkPullTransaction", () => {
  test("returns the pull's blockhash and its accounts", async () => {
    const s = await setup({ tip: true });
    const wire = await s.pull();
    const { blockhash, accounts } = await checkPullTransaction(decode(wire), {
      benchPayer: s.payer.address,
      owner: s.member.address,
      wallet: s.member.address,
      mint: s.mint,
      pool: s.pool,
      tip: true,
    });
    expect(blockhash).toBe(BLOCKHASH);
    expect(accounts).toEqual(accountsOf(wire));
  });

  test("takes every client-data format the program takes", async () => {
    const s = await setup();
    for (const clientData of [
      { __kind: "Standard" },
      { __kind: "ChromeExtra" },
      { __kind: "Raw", fields: [new Uint8Array(90).fill(0x61)] },
    ] as const) {
      const wire = await signAs(
        s.member,
        await buildPullTransaction(s.context, {
          ...APPROVAL,
          approval: { ...APPROVAL.approval, clientData },
        })
      );
      expect((await s.relay(wire)).status).toBe("landed");
    }
    expect(s.submissions).toHaveLength(3);
  });

  test("for another program address, Bench's accounts move with it", async () => {
    const s = await setup();
    const transaction = decode(await s.pull());
    const expected = {
      benchPayer: s.payer.address,
      owner: s.member.address,
      wallet: s.member.address,
      mint: s.mint,
      pool: s.pool,
      tip: false,
    };
    await checkPullTransaction(transaction, expected);
    expect(
      checkPullTransaction(
        transaction,
        expected,
        "FWKUQ9MJJ9VNcHdMZh1yoTiLgjd9uCwucQaVHwt4gse2" as Address
      )
    ).rejects.toBeInstanceOf(PullError);
  });
});

describe("what step 10's fuzzing added: refused before anything is signed", () => {
  /** After a refusal: bench_payer signed nothing, nothing was simulated or handed over. */
  const untouched = (s: Awaited<ReturnType<typeof setup>>) => {
    expect(s.payer.signed).toHaveLength(0);
    expect(s.simulated).toHaveLength(0);
    expect(s.submissions).toHaveLength(0);
  };
  /** The member's pull rewritten by `edit` (testing/v1-wire.ts reads and writes it), then signed by the member. */
  async function rewritten(
    s: Awaited<ReturnType<typeof setup>>,
    edit: (tx: V1) => V1
  ) {
    const unsigned = await buildPullTransaction(s.context, APPROVAL);
    const parsed = parseV1(
      Uint8Array.from(getBase64Encoder().encode(unsigned))
    );
    if (!parsed.ok) throw new Error(parsed.why);
    return signAs(
      s.member,
      getBase64Decoder().decode(encodeV1(edit(parsed.tx)))
    );
  }
  const indexOf = (tx: V1, address: Address) =>
    tx.accounts.findIndex(
      (bytes) => getAddressDecoder().decode(bytes) === address
    );
  /** `tx` with the account at `from` moved to the first place after the signers. */
  function movedAfterSigners(tx: V1, from: number): V1 {
    const at = tx.header.signers;
    const order = [
      ...tx.accounts.map((_, i) => i).filter((i) => i < at),
      from,
      ...tx.accounts.map((_, i) => i).filter((i) => i >= at && i !== from),
    ];
    const moved = (index: number) => order.indexOf(index);
    return {
      ...tx,
      accounts: order.map((i) => tx.accounts[i]),
      instructions: tx.instructions.map((ix) => ({
        ...ix,
        program: moved(ix.program),
        accounts: ix.accounts.map(moved),
      })),
    };
  }

  test("bytes appended to the wire", async () => {
    const s = await setup({ tip: true });
    const wire = await s.pull();
    for (const extra of [[0], [1, 2, 3], new Array(64).fill(7)]) {
      const appended = getBase64Decoder().decode(
        Uint8Array.from([...getBase64Encoder().encode(wire), ...extra])
      );
      await refused(s.relay(appended), "bad_transaction", "unexpected bytes");
    }
    untouched(s);
  });

  test("config mask bits no setting has", async () => {
    for (const tip of [false, true]) {
      const s = await setup({ tip });
      for (const bit of [5, 12, 31]) {
        const wire = await rewritten(s, (tx) => ({
          ...tx,
          configMask: (tx.configMask | (1 << bit)) >>> 0,
        }));
        await refused(s.relay(wire), "bad_transaction", "bits no setting has");
      }
      untouched(s);
    }
  });

  test("an extra signer: the passkey program's account signing", async () => {
    const s = await setup();
    const wire = await rewritten(s, (tx) => {
      const moved = movedAfterSigners(
        tx,
        indexOf(tx, SECP256R1_PROGRAM_ADDRESS)
      );
      // The account just after the signers becomes the last, read-only signer.
      return {
        ...moved,
        header: {
          ...tx.header,
          signers: tx.header.signers + 1,
          readonlySigners: tx.header.readonlySigners + 1,
          readonlyNonSigners: tx.header.readonlyNonSigners - 1,
        },
        signatures: [...tx.signatures, new Uint8Array(64)],
      };
    });
    await refused(s.relay(wire), "bad_transaction", "unexpected signers");
    untouched(s);
  });

  test("a program's account marked writable, which no instruction's roles show", async () => {
    for (const program of [SECP256R1_PROGRAM_ADDRESS, BENCH_PROGRAM_ADDRESS]) {
      const s = await setup({ tip: true });
      const wire = await rewritten(s, (tx) => {
        // First after the signers: a writable non-signer.
        const moved = movedAfterSigners(tx, indexOf(tx, program));
        return {
          ...moved,
          header: {
            ...tx.header,
            readonlyNonSigners: tx.header.readonlyNonSigners - 1,
          },
        };
      });
      await refused(s.relay(wire), "bad_transaction", "writable");
      untouched(s);
    }
  });

  test("an index past the accounts in withdraw_all: 400, not a crash the route answers 502", async () => {
    const s = await setup();
    const wire = await rewritten(s, (tx) => ({
      ...tx,
      instructions: tx.instructions.map((ix, i) =>
        i === 1
          ? {
              ...ix,
              accounts: [...ix.accounts.slice(0, -1), tx.accounts.length],
            }
          : ix
      ),
    }));
    await refused(s.relay(wire), "bad_transaction", "doesn't have");
    untouched(s);
  });
});
