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
import vectors from "../../../anchor/programs/bench/tests/fixtures/dlmm.vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
} from "../../generated/bench";
import { buildPullTransactionFor } from "../amm/pull";
import { findDlmmTokenAccounts } from "../dlmm/bench-addresses";
import {
  buildDlmmWithdrawAllInstruction,
  DLMM_PULL_COMPUTE_UNIT_LIMIT,
  DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
} from "../dlmm/pull";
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
  MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT,
  PullError,
  type PullErrorCode,
} from "./pull-relay";
import { liveDlmmToken, recordedAccounts, setupDlmm } from "./test-dlmm-pull";
import {
  accountsOf,
  APPROVAL,
  BLOCKHASH,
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

/**
 * The pull relay (pull-relay.ts) for a member whose live token is on DLMM
 * Pro (test-dlmm-pull.ts: setupDlmm). The five tests that still build a
 * DAMM v2 token (test-pull.ts: setup) are DAMM v2's own: each has its DLMM
 * Pro twin here or in pull-relay.dlmm.test.ts.
 */
type DlmmSetup = Awaited<ReturnType<typeof setupDlmm>>;

/** A second token the real program recorded: another member's, on another pool. */
const OTHER_TOKEN = vectors.tokens[1];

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

/** The same, with DLMM Pro's budget unless `options.config` says otherwise. */
function dlmmHandBuilt(
  feePayer: Address,
  instructions: readonly Instruction[],
  options: {
    version?: 0 | 1;
    config?: Config;
  } = {}
): string {
  return handBuilt(feePayer, instructions, {
    ...options,
    config:
      options.config === undefined
        ? {
            computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
            loadedAccountsDataSizeLimit:
              DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          }
        : options.config,
  });
}

/** The member's `dlmm_withdraw_all`, as Bench's builder makes it. */
const dlmmPull = (s: DlmmSetup) =>
  buildDlmmWithdrawAllInstruction({
    payer: s.payer.address,
    owner: s.member.address,
    mint: s.mint,
    accounts: s.accounts,
    approval: APPROVAL.approval,
  });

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
    const s = await setupDlmm();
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
    const s = await setupDlmm();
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
    const s = await setupDlmm();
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
  const untouched = (s: {
    payer: { signed: unknown[] };
    submissions: unknown[];
  }) => {
    expect(s.payer.signed).toHaveLength(0);
    expect(s.submissions).toHaveLength(0);
  };

  test("too many requests, before anything is read", async () => {
    const s = await setupDlmm();
    s.state.allowed = false;
    await refused(s.relay(await s.pull()), "rate_limited");
    expect(s.chain.reads).toHaveLength(0);
    untouched(s);
  });

  test("a member without a wallet", async () => {
    const s = await setupDlmm();
    await refused(
      s.relay(await s.pull(), "00000000-0000-4000-8000-000000000000"),
      "no_wallet"
    );
    untouched(s);
  });

  test("something that isn't a transaction", async () => {
    const s = await setupDlmm();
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

  test("a wallet without a token, or with one that hasn't launched; on DLMM Pro a restart flag in the record stops nothing", async () => {
    const s = await setupDlmm();
    const wire = await s.pull();
    const a = await findDlmmTokenAccounts({
      owner: s.member.address,
      mint: s.mint,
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
    expect(s.simulated).toHaveLength(0);
    untouched(s);

    // DLMM Pro never owes a restart (a pull puts the unsold tokens back in
    // its own transaction), so the flag refuses nothing: the same pull goes
    // through.
    s.chain.set(record);
    await liveDlmmToken(s.chain, s.member.address, s.mint, {
      restartPending: true,
    });
    expect((await s.relay(wire)).status).toBe("landed");
    expect(s.simulated).toHaveLength(1);
    expect(s.payer.signed).toHaveLength(1);
  });

  test("a chain that can't be read", async () => {
    const s = await setupDlmm();
    const wire = await s.pull();
    s.chain.failReads = true;
    const error = await refused(s.relay(wire), "send_failed");
    expect(error.message).not.toContain("RPC is down");
    untouched(s);
  });

  test("a pull for another wallet's token, even signed by that wallet", async () => {
    const s = await setupDlmm();
    const other = await newKeys();
    const otherMint = (await newKeys()).address;
    await liveDlmmToken(s.chain, other.address, otherMint, {}, OTHER_TOKEN);
    const otherAccounts = await recordedAccounts(OTHER_TOKEN);
    const theirs = await signAs(
      other,
      await buildPullTransactionFor(
        {
          ...s.context,
          owner: other.address,
          venue: { amm: "dlmm", mint: otherMint, pool: otherAccounts.pool },
          dlmm: otherAccounts,
        },
        APPROVAL
      )
    );
    await refused(s.relay(theirs), "not_own_wallet");
    untouched(s);
  });

  test("the member's wallet with another token's accounts, or another pool", async () => {
    const s = await setupDlmm();
    const otherMint = (await newKeys()).address;
    const other = await recordedAccounts(OTHER_TOKEN);
    for (const venue of [
      { amm: "dlmm" as const, mint: otherMint, pool: other.pool },
      { ...s.context.venue, pool: other.pool },
    ]) {
      const wire = await signAs(
        s.member,
        await buildPullTransactionFor(
          { ...s.context, venue, dlmm: other },
          APPROVAL
        )
      );
      await refused(s.relay(wire), "bad_transaction", "member's token");
    }
    untouched(s);
  });

  test("a legacy or version 0 transaction", async () => {
    const s = await setupDlmm();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await dlmmPull(s),
    ];
    const v0 = await signAs(
      s.member,
      dlmmHandBuilt(s.member.address, instructions, { version: 0 })
    );
    await refused(s.relay(v0), "bad_transaction", "version 1");
    untouched(s);
  });

  test("another fee payer than the token's owner: bench_payer, as before step 10, or anyone else", async () => {
    const s = await setupDlmm();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await dlmmPull(s),
    ];
    const stranger = await newKeys();
    for (const feePayer of [s.payer.address, stranger.address]) {
      const wire = await signAs(
        stranger,
        await signAs(s.member, dlmmHandBuilt(feePayer, instructions))
      );
      await refused(s.relay(wire), "bad_transaction", "fee payer");
    }
    untouched(s);
  });

  test("the fee payer is the owner as the chain names the token's: a state that names another owner leaves no fee payer that passes", async () => {
    const s = await setupDlmm();
    const wire = await s.pull();
    const a = await findDlmmTokenAccounts({
      owner: s.member.address,
      mint: s.mint,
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
    // DLMM Pro's pull takes up to 600,000 compute units (the program's
    // tests measured it near 330,000 with every call it can make).
    expect(MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT).toBe(600_000);
    const s = await setupDlmm();
    const instructions = [
      getSecp256r1Instruction(APPROVAL.signature),
      await dlmmPull(s),
    ];
    const good = {
      computeUnitLimit: DLMM_PULL_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    };
    for (const [config, message] of [
      [null, "compute unit limit"],
      [
        { ...good, computeUnitLimit: MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT + 1 },
        "at most 600000",
      ],
      [
        {
          ...good,
          loadedAccountsDataSizeLimit:
            DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + 1,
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
        dlmmHandBuilt(s.member.address, instructions, {
          config: config as Config,
        })
      );
      await refused(s.relay(wire), "bad_transaction", message);
    }
    untouched(s);

    // The largest budget the relay takes, with no priority fee, and one
    // below it: both go through.
    for (const computeUnitLimit of [
      MAX_DLMM_PULL_COMPUTE_UNIT_LIMIT,
      500_000,
    ]) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.member.address, instructions, {
          config: {
            computeUnitLimit,
            loadedAccountsDataSizeLimit:
              DLMM_PULL_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          },
        })
      );
      expect((await s.relay(wire)).status).toBe("landed");
    }
    expect(s.submissions).toHaveLength(2);
  });

  test("anything riding along: a further instruction, before, between or after", async () => {
    const s = await setupDlmm();
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await dlmmPull(s);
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
        dlmmHandBuilt(s.member.address, instructions)
      );
      await refused(s.relay(wire), "bad_transaction");
    }
    untouched(s);
  });

  test("a passkey check with accounts, or with more than one signature", async () => {
    const s = await setupDlmm();
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await dlmmPull(s);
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
        dlmmHandBuilt(s.member.address, [bad, pull])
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
    const plain = await setupDlmm();
    const withTip = await signAs(
      plain.member,
      await buildPullTransactionFor({ ...plain.context, tip: TIP }, APPROVAL)
    );
    await refused(plain.relay(withTip), "bad_transaction", "exactly");
    untouched(plain);

    const jito = await setupDlmm({ tip: true });
    const withoutTip = await signAs(
      jito.member,
      await buildPullTransactionFor({ ...jito.context, tip: null }, APPROVAL)
    );
    await refused(jito.relay(withoutTip), "bad_transaction", "and the tip");
    untouched(jito);
  });

  test("a tip that isn't the owner's to Jito, within the limits, after the pull", async () => {
    const s = await setupDlmm({ tip: true });
    const check = getSecp256r1Instruction(APPROVAL.signature);
    const pull = await dlmmPull(s);
    const tip = getTipInstruction({ payer: s.member.address, ...TIP });
    // The owner's own tip, as their page builds it, is taken.
    const good = await signAs(
      s.member,
      dlmmHandBuilt(s.member.address, [check, pull, tip])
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
        dlmmHandBuilt(s.member.address, [check, pull, bad])
      );
      await refused(s.relay(wire), "bad_transaction", "tip");
    }
    // The tip only after the pull, which pays the owner first.
    for (const [instructions, message] of [
      [[check, tip, pull], "dlmm_withdraw_all"],
      [[tip, check, pull], "passkey check"],
    ] as const) {
      const wire = await signAs(
        s.member,
        dlmmHandBuilt(s.member.address, instructions)
      );
      await refused(s.relay(wire), "bad_transaction", message);
    }
    untouched(s);
  });

  test("a missing or invalid member signature, another signer's, or a filled bench_payer slot", async () => {
    const s = await setupDlmm();
    const unsigned = await buildPullTransactionFor(s.context, APPROVAL);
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
    const s = await setupDlmm();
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
    const s = await setupDlmm();
    s.state.simulateThrows = true;
    const error = await refused(s.relay(await s.pull()), "send_failed");
    expect(error.message).not.toContain("secret-test-key");
    expect(error.message).not.toContain("rpc.example.com");
    untouched(s);
  });
});

describe("what the simulation must show of bench_payer: it ends where it began", () => {
  /** After a refusal past the simulation: bench_payer signed nothing and nothing was handed over. */
  const unsigned = (s: DlmmSetup) => {
    expect(s.simulated).toHaveLength(1);
    expect(s.payer.signed).toHaveLength(0);
    expect(s.submissions).toHaveLength(0);
  };
  /** The token's wrapped-SOL address, holding `lamports` someone sent there. */
  function gift(s: DlmmSetup, lamports: bigint) {
    s.gift(s.pullWsol, lamports);
  }
  /** The rent of the pull's wrapped-SOL account, which bench_payer lends. */
  const LENT = rentFor(165);
  /**
   * Whether the node gives every account's balances with the simulation
   * (Agave), or, as Surfpool, neither those nor the watched accounts after
   * it: then the relay reads what it needs itself.
   */
  function withBalances(s: DlmmSetup, nodeBalances: boolean) {
    s.state.nodeBalances = nodeBalances;
    s.state.watchedKnown = nodeBalances;
  }

  /**
   * The same pull relayed again with the simulation moving bench_payer's
   * lamports by `moves`: whether Bench signed and handed it over this time.
   */
  async function relayedWith(
    s: DlmmSetup,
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
      const s = await setupDlmm({ tip: true });
      withBalances(s, nodeBalances);
      const wire = await s.pull();
      for (const moves of [-1n, 1n, -15_000n, -100_000n, -LENT, LENT])
        expect(await relayedWith(s, wire, moves)).toBe(false);
      // Exactly what it had: signed and handed over.
      expect(await relayedWith(s, wire, 0n)).toBe(true);
    });

  test("lamports someone sent to the wrapped-SOL address: bench_payer lends that much less and gets the whole rent back, so it may end higher by them, the rent at most, and by nothing else", async () => {
    for (const nodeBalances of [true, false]) {
      const s = await setupDlmm();
      withBalances(s, nodeBalances);
      const wire = await s.pull();
      for (const [lying, spared] of [
        // A wallet's minimum: what a plain transfer can leave there.
        [650_240n, 650_240n],
        [LENT - 1n, LENT - 1n],
        [LENT, LENT],
        [LENT + 5_000_000n, LENT],
      ] as const) {
        gift(s, lying);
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
    const s = await setupDlmm();
    withBalances(s, false);
    expect((await s.relay(await s.pull())).status).toBe("landed");
    // With the temporary order's three accounts, whose rent it lends too.
    expect(s.chain.requests).toContainEqual([
      s.payer.address,
      s.pullWsol,
      s.order.orderNftMint,
      s.order.orderNftAccount,
      s.order.limitOrder,
    ]);

    // What bench_payer holds now isn't what it held when the simulation
    // ran (another of Bench's transactions landed in between): refused.
    const raced = await setupDlmm();
    withBalances(raced, false);
    const wire = await raced.pull();
    const simulate = raced.deps.rpc.simulate;
    raced.deps.rpc.simulate = async (transaction, benchPayer, watch) => {
      const answer = await simulate(transaction, benchPayer, watch);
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
    const s = await setupDlmm();
    const simulate = s.deps.rpc.simulate;
    s.deps.rpc.simulate = async (transaction, benchPayer, watch) => {
      const answer = await simulate(transaction, benchPayer, watch);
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
    const silent = await setupDlmm();
    withBalances(silent, false);
    silent.state.payerAfterKnown = false;
    const error = await refused(
      silent.relay(await silent.pull()),
      "send_failed",
      "couldn't tell what the pull does to its payer"
    );
    expect(error.status).toBe(502);
    unsigned(silent);

    const down = await setupDlmm();
    withBalances(down, false);
    const wire = await down.pull();
    const simulate = down.deps.rpc.simulate;
    down.deps.rpc.simulate = async (transaction, benchPayer, watch) => {
      const answer = await simulate(transaction, benchPayer, watch);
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
    const gone = await setupDlmm();
    withBalances(gone, false);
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
    const s = await setupDlmm({ tip: true });
    const wire = await s.pull();
    const { blockhash, accounts } = await checkPullTransaction(decode(wire), {
      benchPayer: s.payer.address,
      owner: s.member.address,
      wallet: s.member.address,
      mint: s.mint,
      pool: s.accounts.pool,
      tip: true,
      dlmm: s.accounts,
    });
    expect(blockhash).toBe(BLOCKHASH);
    expect(accounts).toEqual(accountsOf(wire));
  });

  test("takes every client-data format the program takes", async () => {
    const s = await setupDlmm();
    for (const clientData of [
      { __kind: "Standard" },
      { __kind: "ChromeExtra" },
      { __kind: "Raw", fields: [new Uint8Array(90).fill(0x61)] },
    ] as const) {
      const wire = await signAs(
        s.member,
        await buildPullTransactionFor(s.context, {
          ...APPROVAL,
          approval: { ...APPROVAL.approval, clientData },
        })
      );
      expect((await s.relay(wire)).status).toBe("landed");
    }
    expect(s.submissions).toHaveLength(3);
  });

  test("for another program address, Bench's accounts move with it", async () => {
    const s = await setupDlmm();
    const transaction = decode(await s.pull());
    const expected = {
      benchPayer: s.payer.address,
      owner: s.member.address,
      wallet: s.member.address,
      mint: s.mint,
      pool: s.accounts.pool,
      tip: false,
      dlmm: s.accounts,
    };
    await checkPullTransaction(transaction, expected);
    // Awaited: a rejection that isn't waited for proves nothing.
    await expect(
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
  const untouched = (s: {
    payer: { signed: unknown[] };
    simulated: unknown[];
    submissions: unknown[];
  }) => {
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
  /** The same for the member's DLMM Pro pull. */
  async function rewrittenDlmm(s: DlmmSetup, edit: (tx: V1) => V1) {
    const unsigned = await buildPullTransactionFor(s.context, APPROVAL);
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
    const s = await setupDlmm({ tip: true });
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
      const s = await setupDlmm({ tip });
      for (const bit of [5, 12, 31]) {
        const wire = await rewrittenDlmm(s, (tx) => ({
          ...tx,
          configMask: (tx.configMask | (1 << bit)) >>> 0,
        }));
        await refused(s.relay(wire), "bad_transaction", "bits no setting has");
      }
      untouched(s);
    }
  });

  test("an extra signer: the passkey program's account signing", async () => {
    const s = await setupDlmm();
    const wire = await rewrittenDlmm(s, (tx) => {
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
    // The passkey program is no instruction's account: the writable check
    // refuses it. Bench's program is also dlmm_withdraw_all's last account
    // (read-only, for the call to itself that carries its event), so there
    // the pull's own roles no longer match what Bench builds, which is
    // checked first.
    for (const [program, message] of [
      [SECP256R1_PROGRAM_ADDRESS, "writable"],
      [BENCH_PROGRAM_ADDRESS, "isn't the one for the member's token"],
    ] as const) {
      const s = await setupDlmm({ tip: true });
      const wire = await rewrittenDlmm(s, (tx) => {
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
      await refused(s.relay(wire), "bad_transaction", message);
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

  test("an index past the accounts in dlmm_withdraw_all: 400, not a crash the route answers 502", async () => {
    const s = await setupDlmm();
    const wire = await rewrittenDlmm(s, (tx) => ({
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
    const error = await refused(
      s.relay(wire),
      "bad_transaction",
      "doesn't have"
    );
    expect(error.status).toBe(400);
    untouched(s);
  });
});
