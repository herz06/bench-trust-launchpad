import { describe, expect, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  getAddressDecoder,
  getAddressEncoder,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getU32Encoder,
  getU64Encoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  type Address,
  type Blockhash,
  type Instruction,
  type SignatureBytes,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
} from "@solana-program/token";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  getPresaleDepositInstruction,
  getPresaleWithdrawInstruction,
} from "../../generated/bench";
import {
  checkPrepared as checkPreparedAs,
  depositIntoTrustedSale,
  memberSigner,
  PREPARE_TIMEOUT_MS,
  RELAY_TIMEOUT_MS,
  TrustedSaleRequestError,
  withdrawFromTrustedSale,
  type AskedAction,
  type DepositOrder,
  type FetchLike,
  type TrustedSaleChain,
  type TrustedSaleClientDeps,
} from "./client";
import {
  fromHex,
  NO_LIMIT,
  sealOf,
  secretFromSigned,
  secretTransaction,
  toHex,
  type SecretKind,
} from "./seal";
import {
  encodeV1,
  LONE_FEE_BIT_VARIANTS,
  parseV1,
  withLoneFeeBit,
  type V1,
} from "../testing/v1-wire";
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
const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA" as Address;

/** A seal as the browser might have made it, for the checks asked directly. */
const SEAL = new Uint8Array(32).fill(5);

/**
 * The sale's round as the chain says it (seal.ts: saleRoundOf; the second
 * review's H-24): MINT's sale reopened once, at this time.
 */
const ROUND = 1_800_604_800n;

/** The chain as the member's browser reads it: the program's settings name PAYER as Bench's payer, and MINT's sale is in ROUND. */
const CHAIN: TrustedSaleChain = {
  benchPayer: async () => PAYER,
  saleRound: async () => ROUND,
};

/** What was asked, without the wallet and the payer, which default to the member's and the chain's. */
type Loose = AskedAction extends infer A
  ? A extends unknown
    ? Omit<A, "wallet" | "benchPayer"> & {
        wallet?: string;
        benchPayer?: Address;
      }
    : never
  : never;

/** `checkPrepared` for the member's wallet and the payer the chain names, unless `asked` names others. */
const checkPrepared = (wire: string, asked: Loose) =>
  checkPreparedAs(wire, {
    wallet: MEMBER,
    benchPayer: PAYER,
    ...asked,
  } as AskedAction);

/**
 * A transaction paid by `feePayer` holding `instructions`, unsigned: as
 * Bench's prepare answers it, with a budget within both actions' caps
 * (a version 0 one has none).
 */
function wire(
  feePayer: Address,
  instructions: Instruction[],
  version: 0 | 1 = 1,
  config: V1TransactionConfig = {
    computeUnitLimit: 40_000,
    loadedAccountsDataSizeLimit: 12 * 1024 * 1024,
  }
): string {
  const lifetime = {
    blockhash: addressOf(9) as unknown as Blockhash,
    lastValidBlockHeight: 10n,
  };
  if (version === 0)
    return getBase64EncodedWireTransaction(
      compileTransaction(
        pipe(
          createTransactionMessage({ version: 0 }),
          (m) =>
            setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
          (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
          (m) => appendTransactionMessageInstructions(instructions, m)
        )
      )
    );
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) => setTransactionMessageFeePayerSigner(createNoopSigner(feePayer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash(lifetime, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => setTransactionMessageConfig(config, m)
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** The 153 bytes of a deposit approval (app/lib/server/approval-signer.ts), for these terms. */
function approvalMessage(terms: {
  seal: Uint8Array;
  wallet?: Address;
  mint?: Address;
  programId?: Address;
  expiresAt?: bigint;
  domain?: string;
}): Uint8Array {
  const encoder = getAddressEncoder();
  const message = new Uint8Array(153);
  message.set(new TextEncoder().encode(terms.domain ?? "bench-approval-v2"));
  message.set(encoder.encode(terms.programId ?? BENCH_PROGRAM_ADDRESS), 17);
  message.set(encoder.encode(terms.wallet ?? MEMBER), 49);
  message.set(encoder.encode(terms.mint ?? MINT), 81);
  new DataView(message.buffer).setBigInt64(
    113,
    terms.expiresAt ?? 1_800_000_600n,
    true
  );
  message.set(terms.seal, 121);
  return message;
}

/**
 * Bench's approval check, as its server lays it out: one Ed25519 signature,
 * its key, signature and message inside the instruction. The key and the
 * signature are the program's to check, so any bytes do here.
 */
function approvalOf(message: Uint8Array): Instruction {
  const data = new Uint8Array(112 + message.length);
  const view = new DataView(data.buffer);
  data[0] = 1;
  view.setUint16(2, 48, true);
  view.setUint16(4, 0xffff, true);
  view.setUint16(6, 16, true);
  view.setUint16(8, 0xffff, true);
  view.setUint16(10, 112, true);
  view.setUint16(12, message.length, true);
  view.setUint16(14, 0xffff, true);
  data.fill(7, 16, 112);
  data.set(message, 112);
  return { programAddress: ED25519, data };
}

/** The approval check of a deposit sealed with `seal`, for the member and MINT. */
const approvalCheck = (seal: Uint8Array = SEAL) =>
  approvalOf(approvalMessage({ seal }));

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

/** `owner`'s associated token account of `mint`. */
const ataOf = async (owner: Address, mint: Address = MINT) =>
  (
    await findAssociatedTokenPda({
      owner,
      mint,
      tokenProgram: TOKEN_PROGRAM,
    })
  )[0];

/**
 * A deposit's first instruction, as Bench's prepare builds it (the second
 * review's H-11): the idempotent creation of `of.owner`'s own token account
 * of `of.mint`, paid by `of.payer`; the member's of MINT, paid by the member,
 * by default.
 */
async function openingOf(
  of: { owner?: Address; mint?: Address; payer?: Address } = {}
): Promise<Instruction> {
  const owner = of.owner ?? MEMBER;
  const mint = of.mint ?? MINT;
  return getCreateAssociatedTokenIdempotentInstruction({
    payer: createNoopSigner(of.payer ?? owner),
    ata: await ataOf(owner, mint),
    owner,
    mint,
  });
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

const deposit = async (amount = 2_000_000n, seal: Uint8Array = SEAL) =>
  wire(PAYER, [
    await openingOf(),
    approvalCheck(seal),
    await depositOf(amount),
  ]);
const withdrawal = async () => wire(PAYER, [await withdrawOf()]);

/**
 * The member's wallet as these tests sign with it: its signature of a
 * message is the same every time, as an Ed25519 signature is (only where
 * it stands matters to what is checked here). Refuses what it isn't a
 * signer of.
 */
async function signAsMember(transaction: string): Promise<string> {
  const decoded = getTransactionDecoder().decode(
    getBase64Encoder().encode(transaction)
  );
  if (!(MEMBER in decoded.signatures)) throw new Error("not the member's");
  const signature = new Uint8Array(
    await crypto.subtle.digest("SHA-512", Uint8Array.from(decoded.messageBytes))
  ) as SignatureBytes;
  return getBase64Decoder().decode(
    getTransactionEncoder().encode({
      ...decoded,
      signatures: { ...decoded.signatures, [MEMBER]: signature },
    })
  );
}

/** The secret a new order is sealed with: v2, for the sale's round (H-24). */
const CURRENT: SecretKind = { version: 2, round: ROUND };

/** The transaction the member's `kind` of secret for `mint` comes from, unsigned, as the client hands it to the wallet. */
const secretWire = (mint: Address = MINT, kind: SecretKind = CURRENT) =>
  getBase64Decoder().decode(secretTransaction(mint, MEMBER, kind));

/** The member's `kind` of secret for `mint`'s sale, with this wallet. */
async function secretOf(
  mint: Address = MINT,
  kind: SecretKind = CURRENT
): Promise<Uint8Array> {
  return secretFromSigned(
    mint,
    MEMBER,
    getBase64Encoder().encode(await signAsMember(secretWire(mint, kind))),
    kind
  );
}

/** A wallet that signs as the member and keeps what it was handed. */
function memberWallet() {
  const signed: string[] = [];
  return {
    signed,
    signTransaction: async (transaction: string) => {
      signed.push(transaction);
      return signAsMember(transaction);
    },
  };
}

type Call = {
  path: string;
  init: RequestInit;
  body: Record<string, unknown>;
};

/** An answer of Bench's: fixed, or worked out from the request's body. */
type Answer =
  | { status: number; body: unknown }
  | ((
      body: Record<string, unknown>
    ) => Promise<{ status: number; body: unknown }>);

/** A fetch answering prepare and relay in turn, recording each call. */
function fakeFetch(answers: Answer[]) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push({ path, init, body });
    const answer = answers[calls.length - 1];
    const { status, body: answered } =
      typeof answer === "function" ? await answer(body) : answer;
    return new Response(JSON.stringify(answered), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetch, calls };
}

/**
 * What Bench's prepare builds for a deposit's body, as its server does: the
 * deposit asked for, its approval naming the seal of the level and secret
 * it was sent. `wrong` makes it a wrong Bench's.
 */
async function preparedFor(
  body: Record<string, unknown>,
  wrong: { amount?: bigint; level?: bigint; secret?: Uint8Array } = {}
): Promise<string> {
  const level = body.level === "none" ? NO_LIMIT : BigInt(String(body.level));
  const seal = await sealOf(
    MINT,
    MEMBER,
    wrong.level ?? level,
    wrong.secret ?? fromHex(String(body.secret), 32)
  );
  return wire(PAYER, [
    await openingOf(),
    approvalCheck(seal),
    await depositOf(wrong.amount ?? BigInt(String(body.lamports))),
  ]);
}

/** Bench's prepare answering `prepared` (or what it builds from the body), its relay a signature. */
const preparing = (
  prepared: string | ((body: Record<string, unknown>) => Promise<string>)
) =>
  fakeFetch([
    async (body) => ({
      status: 200,
      body: {
        transaction:
          typeof prepared === "string" ? prepared : await prepared(body),
      },
    }),
    { status: 200, body: { signature: "sig1" } },
  ]);

/** An order without a limit, as the box sends one by default. */
const noLimit: DepositOrder = { level: NO_LIMIT, typed: null };

/** A deposit of `lamports` by the member, with `order` and `deps`. */
const depositing = (
  lamports: bigint,
  deps: TrustedSaleClientDeps,
  order: DepositOrder = noLimit
) =>
  depositIntoTrustedSale(MINT, lamports, {
    wallet: MEMBER,
    chain: CHAIN,
    ...order,
    ...deps,
  });

describe("the trusted-sale client", () => {
  test("a deposit: the order's secret, its seal, prepare, the check, sign, relay", async () => {
    const { fetch, calls } = preparing((body) => preparedFor(body));
    const wallet = memberWallet();
    const result = await depositing(2_000_000n, { fetch, ...wallet });
    expect(result).toEqual({ signature: "sig1" });
    expect(calls.map((call) => call.path)).toEqual([
      "/api/trusted-sale/prepare",
      "/api/trusted-sale/relay",
    ]);
    expect(calls[0].init.method).toBe("POST");
    // The contract's body: no limit, the secret the wallet's signature gives.
    expect(calls[0].body).toEqual({
      action: "deposit",
      mint: MINT,
      lamports: "2000000",
      level: "none",
      secret: toHex(await secretOf()),
      typed: null,
    });
    // The wallet signed the secret's transaction, then the deposit Bench
    // prepared, and nothing else.
    const prepared = await preparedFor(calls[0].body);
    expect(wallet.signed).toEqual([secretWire(), prepared]);
    expect(calls[1].body).toEqual({
      transaction: await signAsMember(prepared),
    });
    // Each request has a time limit.
    for (const call of calls)
      expect(call.init.signal).toBeInstanceOf(AbortSignal);
  });

  test("a level: sent in lamports, with what was typed for it", async () => {
    const { fetch, calls } = preparing((body) => preparedFor(body));
    await depositing(
      2_000_000n,
      { fetch, ...memberWallet() },
      { level: 40_000_000_000n, typed: { text: "5000", unit: "usd" } }
    );
    expect(calls[0].body).toMatchObject({
      level: "40000000000",
      typed: { text: "5000", unit: "usd" },
    });
  });

  test("a withdrawal: prepare, the check, sign, relay", async () => {
    const prepared = await withdrawal();
    const { fetch, calls } = preparing(prepared);
    const result = await withdrawFromTrustedSale(MINT, {
      wallet: MEMBER,
      chain: CHAIN,
      fetch,
      signTransaction: async () => "signed",
    });
    expect(result).toEqual({ signature: "sig1" });
    expect(calls[0].body).toEqual({ action: "withdraw", mint: MINT });
    expect(calls[1].body).toEqual({ transaction: "signed" });
  });

  test("Bench's refusals arrive with their code; after a refused prepare the wallet has signed only the secret, which can never land", async () => {
    const { fetch, calls } = fakeFetch([
      {
        status: 403,
        body: { error: { code: "not_connected", message: "Only connections" } },
      },
    ]);
    const wallet = memberWallet();
    const error = await depositing(2_000_000n, { fetch, ...wallet }).catch(
      (caught: unknown) => caught
    );
    expect(error).toBeInstanceOf(TrustedSaleRequestError);
    expect(error).toMatchObject({
      code: "not_connected",
      status: 403,
      message: "Only connections",
    });
    expect(wallet.signed).toEqual([secretWire()]);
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
        wallet: MEMBER,
        chain: CHAIN,
        fetch: relay.fetch,
        signTransaction: async (transaction) => transaction,
      })
    ).rejects.toMatchObject({
      code: "simulation_failed",
      status: 422,
      logs: ["Program log: refused"],
    });
  });

  test("refuses what can't be a deposit before anything is asked or signed: a negative amount, a level Bench doesn't seal, a typed level that isn't one, no wallet", async () => {
    const { fetch, calls } = fakeFetch([]);
    const stages: string[] = [];
    const wallet = memberWallet();
    const deps = {
      fetch,
      ...wallet,
      onStage: (stage: string) => stages.push(stage),
    };
    const refused: Array<Promise<unknown>> = [
      depositing(-1n, deps),
      depositing(1 as unknown as bigint, deps),
      // Below 0.001 SOL, 0, past the largest u64, and not a bigint: no limit
      // is NO_LIMIT itself.
      depositing(2_000_000n, deps, { level: 999_999n, typed: null }),
      depositing(2_000_000n, deps, { level: 0n, typed: null }),
      depositing(2_000_000n, deps, { level: NO_LIMIT + 1n, typed: null }),
      depositing(2_000_000n, deps, {
        level: 1_000_000 as unknown as bigint,
        typed: null,
      }),
      // What was typed: some text, in dollars or SOL.
      depositing(2_000_000n, deps, {
        level: 40_000_000_000n,
        typed: { text: "", unit: "usd" },
      }),
      depositing(2_000_000n, deps, {
        level: 40_000_000_000n,
        typed: { text: "5".repeat(33), unit: "usd" },
      }),
      depositing(2_000_000n, deps, {
        level: 40_000_000_000n,
        typed: { text: "5000", unit: "eur" as "usd" },
      }),
      // The seal names the wallet: without it there is none to make.
      depositIntoTrustedSale(MINT, 2_000_000n, { ...noLimit, ...deps }),
      depositIntoTrustedSale("nope", 2_000_000n, {
        ...noLimit,
        ...deps,
        wallet: MEMBER,
      }),
    ];
    for (const attempt of refused)
      await expect(attempt).rejects.toMatchObject({ code: "bad_request" });
    expect(calls).toHaveLength(0);
    expect(wallet.signed).toEqual([]);
    // No stage began.
    expect(stages).toEqual([]);
  });

  test("says each stage as it begins: the secret's signature while preparing, before Bench is asked; the deposit's before the relay is asked", async () => {
    const happened: string[] = [];
    const { fetch } = preparing((body) => preparedFor(body));
    await depositing(2_000_000n, {
      fetch: (path, init) => {
        happened.push(`asked ${path}`);
        return fetch(path, init);
      },
      signTransaction: async (transaction) => {
        happened.push(
          transaction === secretWire() ? "signed the secret" : "signed"
        );
        return signAsMember(transaction);
      },
      onStage: (stage) => happened.push(stage),
    });
    expect(happened).toEqual([
      "preparing",
      "signed the secret",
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
        wallet: MEMBER,
        chain: CHAIN,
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

describe("the order's secret", () => {
  test("is the wallet's: the same for every deposit into a sale, another for another token's", async () => {
    const secrets: unknown[] = [];
    for (const mint of [MINT, MINT, OTHER_MINT]) {
      const { fetch, calls } = fakeFetch([
        { status: 503, body: { error: { code: "unavailable" } } },
      ]);
      await depositIntoTrustedSale(mint, 2_000_000n, {
        ...noLimit,
        wallet: MEMBER,
        chain: CHAIN,
        fetch,
        signTransaction: signAsMember,
      }).catch(() => {});
      secrets.push(calls[0].body.secret);
    }
    expect(secrets[0]).toBe(toHex(await secretOf(MINT)));
    expect(secrets[1]).toBe(secrets[0]);
    expect(secrets[2]).toBe(toHex(await secretOf(OTHER_MINT)));
    expect(secrets[2]).not.toBe(secrets[0]);
  });

  test("without the wallet's signature of it, nothing is asked of Bench", async () => {
    const fails = [
      async () => {
        throw new Error("no signing session");
      },
      // Something signed, but not the secret's transaction.
      async () => signAsMember(await deposit()),
      // The secret's transaction back, unsigned.
      async (transaction: string) => transaction,
    ];
    for (const signTransaction of fails) {
      const { fetch, calls } = fakeFetch([]);
      const stages: string[] = [];
      await expect(
        depositing(2_000_000n, {
          fetch,
          signTransaction,
          onStage: (stage) => stages.push(stage),
        })
      ).rejects.toMatchObject({ code: "not_signed", status: 0 });
      expect(calls).toHaveLength(0);
      expect(stages).toEqual(["preparing"]);
    }
  });
});

describe("the order's level is the member's", () => {
  /** What the wallet signed besides the secret, and the error, for a deposit of 0.01 SOL with `order` prepared as `prepare` makes it. */
  async function asked(
    prepare: (body: Record<string, unknown>) => Promise<string>,
    order: DepositOrder = noLimit,
    lamports = 10_000_000n
  ) {
    const { fetch, calls } = preparing(prepare);
    const wallet = memberWallet();
    const error = await depositing(lamports, { fetch, ...wallet }, order).then(
      () => undefined,
      (caught: unknown) => caught
    );
    return {
      error,
      signed: wallet.signed.filter((one) => one !== secretWire()),
      calls: calls.length,
    };
  }

  test("Bench can't swap the level: an approval sealing another level, or with another secret, is refused before the wallet signs", async () => {
    const order: DepositOrder = {
      level: 40_000_000_000n,
      typed: { text: "5000", unit: "usd" },
    };
    for (const wrong of [
      { level: 40_000_000_001n },
      { level: NO_LIMIT },
      { secret: new Uint8Array(32).fill(1) },
    ]) {
      const { error, signed, calls } = await asked(
        (body) => preparedFor(body, wrong),
        order
      );
      expect(error).toMatchObject({
        code: "wrong_transaction",
        message:
          "Bench prepared a transaction that isn't this deposit: its approval seals another trust level than yours",
      });
      expect(signed).toEqual([]);
      // Only prepare was asked: nothing went to the relay.
      expect(calls).toBe(1);
    }
    // And no limit can't become a level either.
    const { error } = await asked((body) =>
      preparedFor(body, { level: 1_000_000_000n })
    );
    expect(error).toMatchObject({ code: "wrong_transaction" });
    // What Bench should prepare passes.
    expect((await asked((body) => preparedFor(body), order)).error).toBe(
      undefined
    );
  });

  test("a deposit of 0 SOL is a level change: sent as 0, and held to 0", async () => {
    const order: DepositOrder = {
      level: 2_000_000_000n,
      typed: { text: "2", unit: "sol" },
    };
    const { fetch, calls } = preparing((body) => preparedFor(body));
    await depositing(0n, { fetch, ...memberWallet() }, order);
    expect(calls[0].body).toMatchObject({
      lamports: "0",
      level: "2000000000",
      typed: { text: "2", unit: "sol" },
    });
    // Bench preparing SOL with it instead: refused.
    const { error, signed } = await asked(
      (body) => preparedFor(body, { amount: 1_000_000n }),
      order,
      0n
    );
    expect(error).toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this deposit: it is for another amount",
    });
    expect(signed).toEqual([]);
  });

  test("H-24: a new order is sealed with the secret of the sale's round as the chain says it; a round that can't be read signs nothing and asks Bench nothing", async () => {
    const { fetch, calls } = preparing((body) => preparedFor(body));
    const wallet = memberWallet();
    await depositing(2_000_000n, { fetch, ...wallet });
    // The first thing signed: this round's memo.
    expect(wallet.signed[0]).toBe(secretWire(MINT, CURRENT));
    const body = calls[0].body as { secret: string };
    expect(body.secret).toBe(toHex(await secretOf(MINT, CURRENT)));
    expect(body.secret).not.toBe(toHex(await secretOf(MINT, { version: 1 })));
    for (const saleRound of [
      async () => null,
      async () => {
        throw new Error("no RPC");
      },
    ]) {
      const other = fakeFetch([]);
      const unsigned = memberWallet();
      await expect(
        depositing(2_000_000n, {
          fetch: other.fetch,
          ...unsigned,
          chain: { ...CHAIN, saleRound },
        })
      ).rejects.toMatchObject({ code: "sale_unread", status: 0 });
      expect(unsigned.signed).toEqual([]);
      expect(other.calls).toHaveLength(0);
    }
  });

  test("H-24: a level kept from an order sealed before rounds counted (v1), or in the sale's first round: confirmed with that secret, sealed anew with this round's", async () => {
    const kept = { level: 40_000_000_000n, typed: null };
    for (const earlier of [
      { version: 1 },
      { version: 2, round: 0n },
    ] as const) {
      const sealed = await sealOf(
        MINT,
        MEMBER,
        kept.level,
        await secretOf(MINT, earlier)
      );
      const { fetch, calls } = preparing((body) => preparedFor(body));
      const wallet = memberWallet();
      await depositing(
        2_000_000n,
        { fetch, ...wallet },
        { ...kept, keeps: sealed }
      );
      // This round's memo, then the earlier ones until one makes the seal.
      expect(wallet.signed[0]).toBe(secretWire(MINT, CURRENT));
      expect(wallet.signed).toContain(secretWire(MINT, earlier));
      // Sealed with this round's secret all the same.
      expect((calls[0].body as { secret: string }).secret).toBe(
        toHex(await secretOf(MINT, CURRENT))
      );
    }
    // In the first round, the v1 and this round's secrets are the only ones.
    const firstRound = { ...CHAIN, saleRound: async () => 0n };
    const sealed = await sealOf(
      MINT,
      MEMBER,
      kept.level,
      await secretOf(MINT, { version: 2, round: 7n })
    );
    const other = fakeFetch([]);
    const wallet = memberWallet();
    await expect(
      depositing(
        2_000_000n,
        { fetch: other.fetch, ...wallet, chain: firstRound },
        { ...kept, keeps: sealed }
      )
    ).rejects.toMatchObject({ code: "level_unconfirmed", status: 0 });
    expect(wallet.signed).toEqual([
      secretWire(MINT, { version: 2, round: 0n }),
      secretWire(MINT, { version: 1 }),
    ]);
    expect(other.calls).toHaveLength(0);
  });

  test("a level kept keeps its seal; a level Bench showed that isn't the one sealed is never sealed in its place", async () => {
    const kept = { level: 40_000_000_000n, typed: null };
    const sealed = await sealOf(MINT, MEMBER, kept.level, await secretOf());
    const { fetch, calls } = preparing((body) => preparedFor(body));
    await depositing(
      2_000_000n,
      { fetch, ...memberWallet() },
      { ...kept, keeps: sealed }
    );
    expect(calls).toHaveLength(2);
    // The ticket holds the seal of another level than the one shown.
    const shown = { level: 40_000_000_001n, typed: null, keeps: sealed };
    const other = fakeFetch([]);
    await expect(
      depositing(2_000_000n, { fetch: other.fetch, ...memberWallet() }, shown)
    ).rejects.toMatchObject({ code: "level_unconfirmed", status: 0 });
    expect(other.calls).toHaveLength(0);
  });

  test("an approval of another kind than this program's for this wallet and this token: refused, each said", async () => {
    const right = await depositOf(10_000_000n);
    const v1 = Uint8Array.from(
      approvalMessage({ seal: SEAL }).subarray(0, 121)
    );
    v1.set(new TextEncoder().encode("bench-approval-v1"));
    const unreadable = approvalCheck();
    const twoSignatures = Uint8Array.from(unreadable.data!);
    twoSignatures[0] = 2;
    const messageElsewhere = Uint8Array.from(unreadable.data!);
    messageElsewhere[14] = 0;
    const cases: Array<[string, Instruction]> = [
      [
        "its approval isn't one of this program's deposit approvals",
        approvalOf(v1),
      ],
      [
        "its approval isn't one of this program's deposit approvals",
        approvalOf(approvalMessage({ seal: SEAL, programId: addressOf(77) })),
      ],
      [
        "its approval isn't one of this program's deposit approvals",
        approvalOf(
          approvalMessage({ seal: SEAL, domain: "bench-approval-v3" })
        ),
      ],
      [
        "its approval is for another wallet",
        approvalOf(approvalMessage({ seal: SEAL, wallet: OTHER })),
      ],
      [
        "its approval is for another token",
        approvalOf(approvalMessage({ seal: SEAL, mint: OTHER_MINT })),
      ],
      [
        "its approval can't be read",
        { programAddress: ED25519, data: new Uint8Array([1, 0, 0, 0]) },
      ],
      [
        "its approval can't be read",
        { programAddress: ED25519, data: twoSignatures },
      ],
      [
        "its approval can't be read",
        { programAddress: ED25519, data: messageElsewhere },
      ],
    ];
    for (const [why, approval] of cases) {
      await expect(
        checkPrepared(wire(PAYER, [await openingOf(), approval, right]), {
          action: "deposit",
          mint: MINT,
          lamports: 10_000_000n,
          seal: SEAL,
          wallet: MEMBER,
        })
      ).rejects.toMatchObject({
        code: "wrong_transaction",
        message: `Bench prepared a transaction that isn't this deposit: ${why}`,
      });
    }
  });

  test("the approval is read where its offsets say, as the program reads it: the same message laid out otherwise passes", async () => {
    const message = approvalMessage({ seal: SEAL });
    // The message first, then the signature, then the key, then some bytes.
    const data = new Uint8Array(16 + 153 + 64 + 32 + 5);
    const view = new DataView(data.buffer);
    data[0] = 1;
    view.setUint16(10, 16, true);
    view.setUint16(12, 153, true);
    view.setUint16(14, 0xffff, true);
    view.setUint16(2, 16 + 153, true);
    view.setUint16(4, 0xffff, true);
    view.setUint16(6, 16 + 153 + 64, true);
    view.setUint16(8, 0xffff, true);
    data.set(message, 16);
    expect(
      await checkPrepared(
        wire(PAYER, [
          await openingOf(),
          { programAddress: ED25519, data },
          await depositOf(10_000_000n),
        ]),
        {
          action: "deposit",
          mint: MINT,
          lamports: 10_000_000n,
          seal: SEAL,
          wallet: MEMBER,
        }
      )
    ).toBe(MEMBER);
  });

  test("the program's golden approval passes for its wallet, token and seal, and for no other seal", async () => {
    const approval = vectors.depositApproval;
    const wallet = address(approval.wallet);
    const mint = address(approval.mint);
    const prepared = wire(PAYER, [
      await openingOf({ owner: wallet, mint }),
      {
        programAddress: ED25519,
        data: Uint8Array.from(
          Buffer.from(approval.ed25519InstructionDataHex, "hex")
        ),
      },
      await depositOf(10_000_000n, { mint, depositor: wallet }),
    ]);
    const seal = await sealOf(
      mint,
      wallet,
      BigInt(approval.levelLamports),
      fromHex(approval.orderSecretHex, 32)
    );
    const asked = {
      action: "deposit",
      mint,
      lamports: 10_000_000n,
      wallet,
    } as const;
    expect(await checkPrepared(prepared, { ...asked, seal })).toBe(wallet);
    await expect(
      checkPrepared(prepared, { ...asked, seal: SEAL })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });
});

describe("nothing is signed that isn't the action asked for", () => {
  /** What the wallet signed besides the secret and Bench was asked for, for a deposit of 0.01 SOL into MINT's sale prepared as `prepared`. */
  async function asked(prepared: string, wallet: Address = MEMBER) {
    const { fetch, calls } = preparing(prepared);
    const signed: string[] = [];
    const error = await depositIntoTrustedSale(MINT, 10_000_000n, {
      ...noLimit,
      fetch,
      wallet,
      chain: CHAIN,
      signTransaction: async (transaction) => {
        if (transaction !== secretWire()) signed.push(transaction);
        return signAsMember(transaction);
      },
    }).catch((caught: unknown) => caught);
    return { error, signed, calls: calls.length };
  }

  test("the review's two: a deposit of 5 SOL into another token's sale, and a transfer of the member's SOL to a stranger", async () => {
    for (const prepared of [
      wire(PAYER, [
        await openingOf({ mint: OTHER_MINT }),
        approvalCheck(),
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
        wire(PAYER, [
          await openingOf(),
          approvalCheck(),
          await depositOf(10_000_001n),
        ]),
      ],
      [
        "it names other accounts than this sale's and yours",
        wire(PAYER, [
          await openingOf(),
          approvalCheck(),
          await depositOf(10_000_000n, { mint: OTHER_MINT }),
        ]),
      ],
      [
        "it is for another program",
        wire(PAYER, [
          await openingOf(),
          approvalCheck(),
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
      await openingOf({ owner: OTHER }),
      approvalCheck(),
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
      await openingOf(),
      approvalCheck(),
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
        seal: SEAL,
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });

  test("anything beside the deposit, or the approval's check missing or changed: refused", async () => {
    const right = await depositOf(10_000_000n);
    const opening = await openingOf();
    const transfer = transferOf(MEMBER, STRANGER, 1n);
    for (const instructions of [
      [right],
      [opening, right],
      [opening, approvalCheck(), right, transfer],
      [opening, transfer, right],
      [opening, { ...approvalCheck(), programAddress: addressOf(5) }, right],
      [
        opening,
        {
          ...approvalCheck(),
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

  test("a deposit opens the member's own token account of this token, paid by their wallet, or leaves that out where the account exists; anything else is refused (the second review's H-11; the verification round's R-H-04-V1)", async () => {
    const right = await depositOf(10_000_000n);
    const check = approvalCheck();
    const opening = await openingOf();
    const asked = {
      action: "deposit",
      mint: MINT,
      lamports: 10_000_000n,
      seal: SEAL,
      wallet: MEMBER,
    } as const;
    // What Bench prepares passes: with the creation, and without it where
    // the account is there already (since 2026-11-28).
    expect(
      await checkPrepared(wire(PAYER, [opening, check, right]), asked)
    ).toBe(MEMBER);
    expect(await checkPrepared(wire(PAYER, [check, right]), asked)).toBe(
      MEMBER
    );
    // Two instructions are the approval's check and the deposit, nothing
    // else: not the creation in the check's place, not the deposit alone.
    for (const [instructions, message] of [
      [[opening, right], /the approval's check isn't the program's own/],
      [[right], /it holds other instructions than the deposit/],
    ] as const)
      await expect(
        checkPrepared(wire(PAYER, [...instructions]), asked)
      ).rejects.toThrow(message);
    const otherAta = await ataOf(OTHER);
    const withAccount = (index: number, address: Address): Instruction => ({
      ...opening,
      accounts: opening.accounts!.map((meta, i) =>
        i === index ? { ...meta, address } : meta
      ),
    });
    const cases: Array<[string, Instruction[]]> = [
      ["the creation after the approval", [check, opening, right]],
      ["twice", [opening, opening, check, right]],
      // Bench's payer paying the member's account: the rent H-11 is about.
      [
        "paid by Bench's payer",
        [await openingOf({ payer: PAYER }), check, right],
      ],
      // The member's SOL for someone else's account, or another token's.
      [
        "another wallet's account, paid by the member",
        [await openingOf({ owner: OTHER, payer: MEMBER }), check, right],
      ],
      [
        "the member's account of another token",
        [await openingOf({ mint: OTHER_MINT }), check, right],
      ],
      [
        "another address as the account",
        [withAccount(1, otherAta), check, right],
      ],
      ["another owner", [withAccount(2, OTHER), check, right]],
      [
        "Token-2022 as the token program",
        [
          withAccount(
            5,
            "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" as Address
          ),
          check,
          right,
        ],
      ],
      ["another System Program", [withAccount(4, STRANGER), check, right]],
      [
        "the classic creation",
        [{ ...opening, data: new Uint8Array([0]) }, check, right],
      ],
      [
        "extra data",
        [{ ...opening, data: new Uint8Array([1, 0]) }, check, right],
      ],
      [
        "another program",
        [{ ...opening, programAddress: addressOf(5) }, check, right],
      ],
      [
        "an account short",
        [{ ...opening, accounts: opening.accounts!.slice(0, 5) }, check, right],
      ],
    ];
    for (const [why, instructions] of cases)
      await expect(
        checkPrepared(wire(PAYER, instructions), asked).then(
          () => "accepted",
          (error: unknown) => (error as TrustedSaleRequestError).message
        )
      ).resolves.toEqual(
        expect.stringMatching(
          why === "twice"
            ? /it holds other instructions than the deposit/
            : /it doesn't open your own token account of this token, paid by your wallet/
        )
      );
    // Through the member's page: Bench's deposit, its approval sealing the
    // member's own level, its creation paid by Bench's payer. The wallet
    // isn't asked to sign it, and the relay is never asked.
    const { fetch, calls } = preparing(async (body) => {
      const level =
        body.level === "none" ? NO_LIMIT : BigInt(String(body.level));
      const seal = await sealOf(
        MINT,
        MEMBER,
        level,
        fromHex(String(body.secret), 32)
      );
      return wire(PAYER, [
        await openingOf({ payer: PAYER }),
        approvalCheck(seal),
        await depositOf(BigInt(String(body.lamports))),
      ]);
    });
    const wallet = memberWallet();
    await expect(
      depositing(10_000_000n, { fetch, ...wallet })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    expect(wallet.signed).toEqual([secretWire()]);
    expect(calls).toHaveLength(1);
    // Said in its own words where it is the creation that is wrong.
    await expect(
      checkPrepared(
        wire(PAYER, [await openingOf({ payer: PAYER }), check, right]),
        asked
      )
    ).rejects.toMatchObject({
      message:
        "Bench prepared a transaction that isn't this deposit: it doesn't open your own token account of this token, paid by your wallet",
    });
  });

  test("a transaction whose fee the member's wallet would pay, or of another version: refused", async () => {
    const paidByMember = wire(MEMBER, [
      await openingOf(),
      approvalCheck(),
      await depositOf(10_000_000n, { feePayer: MEMBER }),
    ]);
    // The fee payer isn't Bench's payer as the chain names it.
    expect((await asked(paidByMember)).error).toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this deposit: it isn't paid by Bench's payer as the program's settings name it",
    });
    const legacy = wire(
      PAYER,
      [await openingOf(), approvalCheck(), await depositOf(10_000_000n)],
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
        wire(PAYER, [
          await openingOf(),
          approvalCheck(),
          flipped(await depositOf(2_000_000n)),
        ]),
        { action: "deposit", mint: MINT, lamports: 2_000_000n, seal: SEAL }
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
        seal: SEAL,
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
        seal: SEAL,
        wallet: MEMBER,
      })
    ).toBe(MEMBER);
    // A level change: 0 lamports, as asked.
    expect(
      await checkPrepared(await deposit(0n), {
        action: "deposit",
        mint: MINT,
        lamports: 0n,
        seal: SEAL,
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
        {
          action: "deposit",
          mint: MINT,
          lamports: 2_000_000n,
          seal: SEAL,
          wallet: MEMBER,
        },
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

  test("a prepare that never comes back ends at its time limit, before the deposit is signed", async () => {
    const stages: string[] = [];
    const wallet = memberWallet();
    const error = await depositing(2_000_000n, {
      fetch: silent,
      timeouts: { prepareMs: 20 },
      onStage: (stage) => stages.push(stage),
      ...wallet,
    }).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("TimeoutError");
    expect(stages).toEqual(["preparing"]);
    // Only the secret, which can never land.
    expect(wallet.signed).toEqual([secretWire()]);
  });

  test("a relay that never answers ends at its time limit, at the confirming stage", async () => {
    const stages: string[] = [];
    let asked = 0;
    const error = await depositing(2_000_000n, {
      fetch: async (path, init) => {
        asked++;
        return path === "/api/trusted-sale/prepare"
          ? Response.json({
              transaction: await preparedFor(
                JSON.parse(String(init.body)) as Record<string, unknown>
              ),
            })
          : silent(path, init);
      },
      timeouts: { relayMs: 20 },
      onStage: (stage) => stages.push(stage),
      signTransaction: signAsMember,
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

describe("the browser holds what Bench prepared to what the relay holds it to (the second review's H-38)", () => {
  /** `prepared` with `edit` made to it, as v1-wire.ts writes it (unsigned). */
  function edited(prepared: string, edit: (tx: V1) => V1): string {
    const parsed = parseV1(
      Uint8Array.from(getBase64Encoder().encode(prepared))
    );
    if (!parsed.ok) throw new Error(parsed.why);
    return getBase64Decoder().decode(encodeV1(edit(parsed.tx)));
  }
  const depositAsked = {
    action: "deposit",
    mint: MINT,
    lamports: 2_000_000n,
    seal: SEAL,
  } as const;
  const withdrawAsked = { action: "withdraw", mint: MINT } as const;

  test("half a priority fee, with 0, 4 or 8 value bytes (T3): refused as unreadable, a deposit and a take-back alike", async () => {
    for (const variant of LONE_FEE_BIT_VARIANTS)
      for (const [prepared, asked] of [
        [await deposit(), depositAsked],
        [await withdrawal(), withdrawAsked],
      ] as const) {
        const halved = edited(prepared, (tx) => withLoneFeeBit(tx, variant));
        await expect(checkPrepared(halved, asked)).rejects.toMatchObject({
          code: "bad_transaction",
          message: expect.stringContaining("half a priority fee"),
        });
        // And the signing step's own reading refuses it too.
        expect(() => memberSigner(halved)).toThrow(TrustedSaleRequestError);
      }
  });

  test("a fee payer other than Bench's payer as the chain names it: refused, whoever Bench's answer names", async () => {
    // Bench's answer paid by STRANGER throughout, the program's settings
    // naming PAYER.
    const theirs = wire(STRANGER, [
      await openingOf(),
      approvalCheck(),
      await depositOf(2_000_000n, { feePayer: STRANGER }),
    ]);
    await expect(checkPrepared(theirs, depositAsked)).rejects.toMatchObject({
      code: "wrong_transaction",
      message:
        "Bench prepared a transaction that isn't this deposit: it isn't paid by Bench's payer as the program's settings name it",
    });
    // The same transaction passes where the settings name STRANGER.
    expect(
      await checkPrepared(theirs, { ...depositAsked, benchPayer: STRANGER })
    ).toBe(MEMBER);
  });

  test("the budget: both limits within the action's caps, no priority fee, no heap", async () => {
    const instructions = async () => [
      await openingOf(),
      approvalCheck(),
      await depositOf(2_000_000n),
    ];
    const limits = {
      computeUnitLimit: 100_000,
      loadedAccountsDataSizeLimit: 12 * 1024 * 1024,
    };
    // Bench's own deposit budget passes.
    expect(
      await checkPrepared(
        wire(PAYER, await instructions(), 1, limits),
        depositAsked
      )
    ).toBe(MEMBER);
    for (const config of [
      { loadedAccountsDataSizeLimit: 12 * 1024 * 1024 },
      { computeUnitLimit: 100_000 },
      { ...limits, computeUnitLimit: 100_001 },
      { ...limits, loadedAccountsDataSizeLimit: 12 * 1024 * 1024 + 1 },
      { ...limits, priorityFeeLamports: 1n },
      { ...limits, priorityFeeLamports: 0n },
      { ...limits, heapSize: 256 * 1024 },
    ])
      await expect(
        checkPrepared(
          wire(PAYER, await instructions(), 1, config),
          depositAsked
        )
      ).rejects.toMatchObject({
        code: "wrong_transaction",
        message:
          "Bench prepared a transaction that isn't this deposit: its budget isn't a Trusted Sale transaction's",
      });
    // A take-back's cap is its own: 40,000.
    await expect(
      checkPrepared(wire(PAYER, [await withdrawOf()], 1, limits), withdrawAsked)
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });

  test("an account nothing names, an extra signer, or something written that the action doesn't write: refused", async () => {
    const attacker = addressOf(88);
    for (const [prepared, asked] of [
      [await deposit(), depositAsked],
      [await withdrawal(), withdrawAsked],
    ] as const) {
      // An account no instruction names (read-only, last).
      const named = edited(prepared, (tx) => ({
        ...tx,
        accounts: [
          ...tx.accounts,
          getAddressEncoder().encode(attacker) as Uint8Array,
        ],
        header: {
          ...tx.header,
          readonlyNonSigners: tx.header.readonlyNonSigners + 1,
        },
      }));
      await expect(checkPrepared(named, asked)).rejects.toMatchObject({
        code: "wrong_transaction",
        message: expect.stringContaining(
          "it names accounts this sale's transaction doesn't use"
        ),
      });
      // Every account but the signers writable: Global and the programs
      // among them, which neither action writes.
      const writes = edited(prepared, (tx) => ({
        ...tx,
        header: { ...tx.header, readonlyNonSigners: 0 },
      }));
      await expect(checkPrepared(writes, asked)).rejects.toMatchObject({
        code: "wrong_transaction",
        message: expect.stringContaining(
          "it would write accounts the sale's transaction doesn't write"
        ),
      });
    }
  });

  test("the sketch of the review's section 3: an attacker's program and account beside the take-back, never signed", async () => {
    // What a second reading would need: another program and an account of
    // the attacker's among the static accounts, which no instruction of the
    // take-back names.
    const program = addressOf(90);
    const account = addressOf(91);
    const prepared = edited(await withdrawal(), (tx) => ({
      ...tx,
      accounts: [
        ...tx.accounts,
        getAddressEncoder().encode(account) as Uint8Array,
        getAddressEncoder().encode(program) as Uint8Array,
      ],
    }));
    const signed: string[] = [];
    const { fetch, calls } = preparing(prepared);
    await expect(
      withdrawFromTrustedSale(MINT, {
        wallet: MEMBER,
        chain: CHAIN,
        fetch,
        signTransaction: async (transaction) => {
          signed.push(transaction);
          return transaction;
        },
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
    expect(signed).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  test("a take-back needs the member's wallet, and Bench's payer from the chain, before Bench is asked", async () => {
    const { fetch, calls } = fakeFetch([]);
    const stages: string[] = [];
    await expect(
      withdrawFromTrustedSale(MINT, { fetch, chain: CHAIN })
    ).rejects.toMatchObject({ code: "bad_request" });
    for (const unread of [
      async () => null,
      async () => {
        throw new Error("no RPC");
      },
    ]) {
      await expect(
        withdrawFromTrustedSale(MINT, {
          wallet: MEMBER,
          fetch,
          chain: { benchPayer: unread, saleRound: CHAIN.saleRound },
          onStage: (stage) => stages.push(stage),
        })
      ).rejects.toMatchObject({ code: "settings_unread", status: 0 });
      // A deposit stops there too, before the secret is signed.
      const wallet = memberWallet();
      await expect(
        depositing(2_000_000n, {
          fetch,
          ...wallet,
          chain: { benchPayer: unread, saleRound: CHAIN.saleRound },
        })
      ).rejects.toMatchObject({ code: "settings_unread" });
      expect(wallet.signed).toEqual([]);
    }
    expect(calls).toHaveLength(0);
    expect(stages).toEqual(["preparing", "preparing"]);
  });
});
