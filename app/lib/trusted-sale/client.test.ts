import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
} from "@solana/kit";
import {
  findGlobalPda,
  findSaleVaultPda,
  getPresaleDepositInstruction,
  getPresaleWithdrawInstruction,
} from "../../generated/bench";
import {
  checkPrepared,
  depositIntoTrustedSale,
  memberSigner,
  PREPARE_TIMEOUT_MS,
  RELAY_TIMEOUT_MS,
  TrustedSaleRequestError,
  withdrawFromTrustedSale,
  type FetchLike,
} from "./client";
import { encodeV1, parseV1 } from "../testing/v1-wire";
import { findTicketAddress } from "./ticket";

const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const PAYER = addressOf(1);
const MEMBER = addressOf(2);
const OTHER = addressOf(3);
const MINT = addressOf(44);
const OTHER_MINT = addressOf(45);
const TOKEN_STATE = addressOf(46);
const STRANGER = addressOf(66);
const ED25519 = "Ed25519SigVerify111111111111111111111111111" as Address;
const SYSTEM = "11111111111111111111111111111111" as Address;

/** A transaction paid by `feePayer` holding `instructions`, unsigned: as Bench's prepare answers it. */
function wire(
  feePayer: Address,
  instructions: Instruction[],
  version: 0 | 1 = 1
): string {
  const message = pipe(
    createTransactionMessage({ version }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: addressOf(9) as unknown as Blockhash,
          lastValidBlockHeight: 10n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m)
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** The program's approval check, as the Ed25519 program carries it (its bytes are the program's to check). */
const approvalCheck: Instruction = {
  programAddress: ED25519,
  data: new Uint8Array([1, 0, 0, 0]),
};

/** The System Program's transfer of `lamports` from `source`, which signs. */
function transferOf(
  source: Address,
  destination: Address,
  lamports: bigint
): Instruction {
  return {
    programAddress: SYSTEM,
    accounts: [
      { address: source, role: AccountRole.WRITABLE_SIGNER },
      { address: destination, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.from([
      ...getU32Encoder().encode(2),
      ...getU64Encoder().encode(lamports),
    ]),
  };
}

/** `presale_deposit` of `amount` into `mint`'s sale, as Bench's prepare builds it. */
async function depositOf(
  amount: bigint,
  of: { mint?: Address; depositor?: Address; feePayer?: Address } = {}
): Promise<Instruction> {
  const mint = of.mint ?? MINT;
  const depositor = of.depositor ?? MEMBER;
  const [[global], [saleVault], ticket] = await Promise.all([
    findGlobalPda(),
    findSaleVaultPda({ mint }),
    findTicketAddress(mint, depositor),
  ]);
  return getPresaleDepositInstruction({
    depositor: createNoopSigner(depositor),
    benchPayer: createNoopSigner(of.feePayer ?? PAYER),
    global,
    tokenState: TOKEN_STATE,
    saleVault,
    ticket,
    amount,
  });
}

/** `presale_withdraw` of `mint`'s sale, as Bench's prepare builds it. */
async function withdrawOf(mint: Address = MINT): Promise<Instruction> {
  const [[global], [saleVault], ticket] = await Promise.all([
    findGlobalPda(),
    findSaleVaultPda({ mint }),
    findTicketAddress(mint, MEMBER),
  ]);
  return getPresaleWithdrawInstruction({
    depositor: createNoopSigner(MEMBER),
    benchPayer: PAYER,
    global,
    tokenState: TOKEN_STATE,
    saleVault,
    ticket,
  });
}

const deposit = async (amount = 2_000_000n) =>
  wire(PAYER, [approvalCheck, await depositOf(amount)]);
const withdrawal = async () => wire(PAYER, [await withdrawOf()]);

type Call = { path: string; init: RequestInit; body: unknown };

/** A fetch answering prepare and relay in turn, recording each call. */
function fakeFetch(answers: Array<{ status: number; body: unknown }>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    calls.push({ path, init, body: JSON.parse(String(init.body)) });
    const answer = answers[calls.length - 1];
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

/** Bench's prepare answering `prepared`, its relay a signature. */
const preparing = (prepared: string) =>
  fakeFetch([
    { status: 200, body: { transaction: prepared } },
    { status: 200, body: { signature: "sig1" } },
  ]);

describe("the trusted-sale client", () => {
  test("a deposit: prepare, the check, sign, relay", async () => {
    const prepared = await deposit();
    const { fetch, calls } = preparing(prepared);
    const signed: string[] = [];
    const result = await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch,
      wallet: MEMBER,
      signTransaction: async (transaction) => {
        signed.push(transaction);
        return `${transaction}+signed`;
      },
    });
    expect(result).toEqual({ signature: "sig1" });
    expect(signed).toEqual([prepared]);
    expect(calls.map((call) => call.path)).toEqual([
      "/api/trusted-sale/prepare",
      "/api/trusted-sale/relay",
    ]);
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].body).toEqual({
      action: "deposit",
      mint: MINT,
      lamports: "2000000",
    });
    expect(calls[1].body).toEqual({ transaction: `${prepared}+signed` });
    // Each request has a time limit.
    for (const call of calls)
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a withdrawal: prepare, the check, sign, relay", async () => {
    const prepared = await withdrawal();
    const { fetch, calls } = preparing(prepared);
    const result = await withdrawFromTrustedSale(MINT, {
      fetch,
      signTransaction: async () => "signed",
    });
    expect(result).toEqual({ signature: "sig1" });
    expect(calls[0].body).toEqual({ action: "withdraw", mint: MINT });
    expect(calls[1].body).toEqual({ transaction: "signed" });
  });

  test("Bench's refusals arrive with their code, and nothing is signed after a refused prepare", async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 403,
        body: { error: { code: "not_connected", message: "Only connections" } },
      },
    ]);
    let signedAnything = false;
    const error = await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch,
      signTransaction: async (transaction) => {
        signedAnything = true;
        return transaction;
      },
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TrustedSaleRequestError);
    expect(error).toMatchObject({
      code: "not_connected",
      status: 403,
      message: "Only connections",
    });
    expect(signedAnything).toBe(false);
    expect(calls).toHaveLength(1);

    const relay = fakeFetch([
      { status: 200, body: { transaction: await withdrawal() } },
      {
        status: 422,
        body: {
          error: {
            code: "simulation_failed",
            message: "The deposit failed in simulation",
            logs: ["Program log: refused"],
          },
        },
      },
    ]);
    await expect(
      withdrawFromTrustedSale(MINT, {
        fetch: relay.fetch,
        signTransaction: async (transaction) => transaction,
      })
    ).rejects.toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
  });

  test("refuses an amount that isn't positive lamports, before any request", async () => {
    const { fetch, calls } = fakeFetch([]);
    const stages: string[] = [];
    for (const lamports of [0n, -1n]) {
      await expect(
        depositIntoTrustedSale(MINT, lamports, {
          fetch,
          onStage: (stage) => stages.push(stage),
        })
      ).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(calls).toHaveLength(0);
    // No stage began.
    expect(stages).toEqual([]);
  });

  test("says each stage as it begins: before Bench prepares, before the wallet signs, before the relay is asked", async () => {
    const happened: string[] = [];
    const { fetch } = preparing(await deposit());
    await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch: (path, init) => {
        happened.push(`asked ${path}`);
        return fetch(path, init);
      },
      signTransaction: async () => {
        happened.push("signed");
        return "signed";
      },
      onStage: (stage) => happened.push(stage),
    });
    expect(happened).toEqual([
      "preparing",
      "asked /api/trusted-sale/prepare",
      "signing",
      "signed",
      "confirming",
      "asked /api/trusted-sale/relay",
    ]);
  });

  test("a failed action's last stage is the one it failed in", async () => {
    const refused = { error: { code: "not_connected", message: "No" } };
    const prepared = await withdrawal();
    const stagesOf = async (
      answers: Array<{ status: number; body: unknown }>,
      signTransaction: (wire: string) => Promise<string>
    ) => {
      const stages: string[] = [];
      await withdrawFromTrustedSale(MINT, {
        fetch: fakeFetch(answers).fetch,
        signTransaction,
        onStage: (stage) => stages.push(stage),
      }).catch(() => {});
      return stages;
    };
    const sign = async (transaction: string) => transaction;
    // Bench refuses to prepare it: nothing was signed.
    expect(await stagesOf([{ status: 403, body: refused }], sign)).toEqual([
      "preparing",
    ]);
    // What Bench prepared isn't this take-back: refused before the wallet.
    expect(
      await stagesOf(
        [{ status: 200, body: { transaction: await deposit() } }],
        sign
      )
    ).toEqual(["preparing"]);
    // The wallet doesn't sign: the relay is never asked.
    expect(
      await stagesOf(
        [{ status: 200, body: { transaction: prepared } }],
        async () => {
          throw new Error("no signing session");
        }
      )
    ).toEqual(["preparing", "signing"]);
    // The relay refuses it.
    expect(
      await stagesOf(
        [
          { status: 200, body: { transaction: prepared } },
          { status: 403, body: refused },
        ],
        sign
      )
    ).toEqual(["preparing", "signing", "confirming"]);
  });

  test("the member signs as the transaction's one signer besides Bench's payer", () => {
    const unsigned = (signers: Address[]) =>
      wire(PAYER, [
        {
          programAddress: addressOf(5),
          accounts: signers.map((address) => ({
            address,
            role: AccountRole.WRITABLE_SIGNER,
          })),
          data: new Uint8Array([1]),
        },
      ]);
    expect(memberSigner(unsigned([MEMBER]))).toBe(MEMBER);
    expect(() => memberSigner(unsigned([MEMBER, OTHER]))).toThrow(
      TrustedSaleRequestError
    );
    expect(() => memberSigner(unsigned([]))).toThrow(TrustedSaleRequestError);
    expect(() => memberSigner("not a transaction")).toThrow(
      TrustedSaleRequestError
    );
  });
});

describe("nothing is signed that isn't the action asked for", () => {
  /** What the wallet signed and Bench was asked for, for a deposit of 0.01 SOL into MINT's sale prepared as `prepared`. */
  async function asked(prepared: string, wallet: string = MEMBER) {
    const { fetch, calls } = preparing(prepared);
    const signed: string[] = [];
    const error = await depositIntoTrustedSale(MINT, 10_000_000n, {
      fetch,
      wallet,
      signTransaction: async (transaction) => {
        signed.push(transaction);
        return transaction;
      },
    }).catch((caught: unknown) => caught);
    return { error, signed, calls: calls.length };
  }

  test("the review's two: a deposit of 5 SOL into another token's sale, and a transfer of the member's SOL to a stranger", async () => {
    for (const prepared of [
      wire(PAYER, [
        approvalCheck,
        await depositOf(5_000_000_000n, { mint: OTHER_MINT }),
      ]),
      wire(PAYER, [transferOf(MEMBER, STRANGER, 9_000_000_000n)]),
    ]) {
      const { error, signed, calls } = await asked(prepared);
      expect(error).toBeInstanceOf(TrustedSaleRequestError);
      expect(error).toMatchObject({ code: "wrong_transaction", status: 0 });
      expect(signed).toEqual([]);
      // Only prepare was asked: nothing went to the relay.
      expect(calls).toBe(1);
    }
  });

  test("another amount, another sale, another program: refused, each said", async () => {
    const otherProgram = addressOf(77);
    const right = await depositOf(10_000_000n);
    const cases: Array<[string, string]> = [
      [
        "it is for another amount",
        wire(PAYER, [approvalCheck, await depositOf(10_000_001n)]),
      ],
      [
        "it names other accounts than this sale's and yours",
        wire(PAYER, [
          approvalCheck,
          await depositOf(10_000_000n, { mint: OTHER_MINT }),
        ]),
      ],
      [
        "it is for another program",
        wire(PAYER, [
          approvalCheck,
          { ...right, programAddress: otherProgram },
        ]),
      ],
    ];
    for (const [why, prepared] of cases) {
      const { error, signed } = await asked(prepared);
      expect({ why, error }).toMatchObject({
        why,
        error: {
          code: "wrong_transaction",
          message: `Bench prepared a transaction that isn't this deposit: ${why}`,
        },
      });
      expect(signed).toEqual([]);
    }
  });

  test("another depositor than the page's member: refused", async () => {
    const theirs = wire(PAYER, [
      approvalCheck,
      await depositOf(10_000_000n, { depositor: OTHER }),
    ]);
    expect((await asked(theirs)).error).toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this deposit: another wallet would sign it",
    });
    // Without the page's wallet the signer is the depositor, and the ticket
    // must be theirs: a deposit for someone else's ticket is refused all the same.
    const ticketOfAnother = await depositOf(10_000_000n, { depositor: OTHER });
    const swapped = wire(PAYER, [
      approvalCheck,
      {
        ...ticketOfAnother,
        accounts: ticketOfAnother.accounts?.map((meta, index) =>
          index === 0 ? { ...meta, address: MEMBER } : meta
        ),
      },
    ]);
    await expect(
      checkPrepared(swapped, {
        action: "deposit",
        mint: MINT,
        lamports: 10_000_000n,
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });

  test("anything beside the deposit, or the approval's check missing or changed: refused", async () => {
    const right = await depositOf(10_000_000n);
    const transfer = transferOf(MEMBER, STRANGER, 1n);
    for (const instructions of [
      [right],
      [approvalCheck, right, transfer],
      [transfer, right],
      [{ ...approvalCheck, programAddress: addressOf(5) }, right],
      [
        {
          ...approvalCheck,
          accounts: [{ address: STRANGER, role: AccountRole.WRITABLE }],
        },
        right,
      ],
    ]) {
      const { error, signed } = await asked(wire(PAYER, instructions));
      expect(error).toMatchObject({ code: "wrong_transaction" });
      expect(signed).toEqual([]);
    }
  });

  test("a transaction whose fee the member's wallet would pay, or of another version: refused", async () => {
    const paidByMember = wire(MEMBER, [
      approvalCheck,
      await depositOf(10_000_000n, { feePayer: MEMBER }),
    ]);
    // The member is then the fee payer, and no other signer is left.
    expect((await asked(paidByMember)).error).toMatchObject({
      code: "bad_transaction",
    });
    const legacy = wire(
      PAYER,
      [approvalCheck, await depositOf(10_000_000n)],
      0
    );
    expect((await asked(legacy)).error).toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this deposit: it isn't a version 1 transaction",
    });
  });

  test("an instruction of the program's shaped like the action, with another discriminator: refused", async () => {
    const flipped = (instruction: Instruction): Instruction => {
      const data = Uint8Array.from(instruction.data ?? []);
      data[0] ^= 1;
      return { ...instruction, data };
    };
    await expect(
      checkPrepared(
        wire(PAYER, [approvalCheck, flipped(await depositOf(2_000_000n))]),
        { action: "deposit", mint: MINT, lamports: 2_000_000n }
      )
    ).rejects.toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this deposit: it isn't a deposit",
    });
    await expect(
      checkPrepared(wire(PAYER, [flipped(await withdrawOf())]), {
        action: "withdraw",
        mint: MINT,
      })
    ).rejects.toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this take-back: it isn't a take-back",
    });
  });

  test("a take-back asked for, a deposit prepared, and the other way round: refused", async () => {
    await expect(
      checkPrepared(await deposit(), { action: "withdraw", mint: MINT })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    await expect(
      checkPrepared(await withdrawal(), {
        action: "deposit",
        mint: MINT,
        lamports: 2_000_000n,
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    // The take-back of another sale.
    await expect(
      checkPrepared(wire(PAYER, [await withdrawOf(OTHER_MINT)]), {
        action: "withdraw",
        mint: MINT,
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });

  test("what is right passes, and answers the wallet that signs", async () => {
    expect(
      await checkPrepared(await deposit(), {
        action: "deposit",
        mint: MINT,
        lamports: 2_000_000n,
        wallet: MEMBER,
      })
    ).toBe(MEMBER);
    expect(
      await checkPrepared(await withdrawal(), {
        action: "withdraw",
        mint: MINT,
      })
    ).toBe(MEMBER);
  });

  test("an instruction naming an account the message doesn't have: refused as unreadable, never a TypeError (step 10)", async () => {
    for (const [prepared, asked] of [
      [
        await deposit(),
        { action: "deposit", mint: MINT, lamports: 2_000_000n, wallet: MEMBER },
      ],
      [await withdrawal(), { action: "withdraw", mint: MINT }],
    ] as const) {
      const parsed = parseV1(
        Uint8Array.from(getBase64Encoder().encode(prepared))
      );
      if (!parsed.ok) throw new Error(parsed.why);
      const tx = parsed.tx;
      const past = encodeV1({
        ...tx,
        instructions: tx.instructions.map((ix, i) =>
          i === tx.instructions.length - 1
            ? {
                ...ix,
                accounts: [...ix.accounts.slice(0, -1), tx.accounts.length + 4],
              }
            : ix
        ),
      });
      await expect(
        checkPrepared(getBase64Decoder().decode(past), asked)
      ).rejects.toMatchObject({ code: "bad_transaction" });
    }
  });

  test("what can't be read is refused as unreadable, and a mint that is none as wrong", async () => {
    await expect(
      checkPrepared("not a transaction", { action: "withdraw", mint: MINT })
    ).rejects.toMatchObject({ code: "bad_transaction" });
    await expect(
      checkPrepared(await withdrawal(), { action: "withdraw", mint: "nope" })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });
});

describe("a request that hangs ends", () => {
  /** Bench that never answers: the request ends when its signal says so. */
  const silent: FetchLike = (_path, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal!.reason));
    });

  test("a prepare that never comes back ends at its time limit, before anything is signed", async () => {
    const stages: string[] = [];
    let signed = false;
    const error = await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch: silent,
      timeouts: { prepareMs: 20 },
      onStage: (stage) => stages.push(stage),
      signTransaction: async (transaction) => {
        signed = true;
        return transaction;
      },
    }).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("TimeoutError");
    expect(stages).toEqual(["preparing"]);
    expect(signed).toBe(false);
  });

  test("a relay that never answers ends at its time limit, at the confirming stage", async () => {
    const prepared = await deposit();
    const stages: string[] = [];
    let asked = 0;
    const error = await depositIntoTrustedSale(MINT, 2_000_000n, {
      fetch: (path, init) => {
        asked++;
        return path === "/api/trusted-sale/prepare"
          ? Promise.resolve(Response.json({ transaction: prepared }))
          : silent(path, init);
      },
      timeouts: { relayMs: 20 },
      onStage: (stage) => stages.push(stage),
      signTransaction: async (transaction) => transaction,
    }).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("TimeoutError");
    expect(stages).toEqual(["preparing", "signing", "confirming"]);
    expect(asked).toBe(2);
  });

  test("the defaults: 20 seconds to prepare, 90 to relay", () => {
    expect(PREPARE_TIMEOUT_MS).toBe(20_000);
    expect(RELAY_TIMEOUT_MS).toBe(90_000);
  });
});
