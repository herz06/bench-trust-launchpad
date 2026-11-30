import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  getBase64Decoder,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getProgramDerivedAddress,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  none,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  some,
  verifySignature,
  type Address,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import {
  AccountState,
  ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getTokenEncoder,
} from "@solana-program/token";
import {
  BENCH_ERROR__WALLET_NOT_PLAIN,
  BENCH_PROGRAM_ADDRESS,
  findGlobalPda,
  findSaleVaultPda,
  findTokenStatePda,
  getPresaleDepositInstruction,
  getPresaleDepositInstructionDataDecoder,
  getPresaleWithdrawInstruction,
  getTicketDecoder,
  getTicketEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  TICKET_SEED,
} from "../../generated/bench";
import {
  approvalInstruction,
  approvalMessage,
  ED25519_PROGRAM_ADDRESS,
  readApprovalInstruction,
  readApprovalMessage,
  signApproval,
  type ApprovalTerms,
} from "./approval-signer";
import type { MessageSigner } from "./bench-payer";
import { tokensWaitingSeal } from "../chain/ticket-seal";
import { TOKEN_PROGRAM_ADDRESS } from "../launch-addresses";
import {
  MIN_LEVEL_LAMPORTS,
  NO_LIMIT,
  sealOf,
  toHex,
} from "../trusted-sale/seal";
import { createMemoryTrustLevels, type TrustLevelOrder } from "./trust-levels";
import { INSTRUCTIONS_SYSVAR_ADDRESS } from "./pull-key-relay";
import { PAYER_COSTS } from "./payer-kinds";
import { createInFlight } from "./rate-limit";
import { createRelayRpc, RELAY_MIN_CONFIRM_MS } from "./relay-rpc";
import { SIMULATION_PASSED, silentNode } from "./test-silent-node";
import {
  encodeV1,
  LONE_FEE_BIT_VARIANTS,
  parseV1,
  withLoneFeeBit,
  type V1,
} from "../testing/v1-wire";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testBlockhash,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";
import {
  MIN_DEPOSIT_LAMPORTS,
  type DepositRequester,
} from "./trusted-sale-access";
import { createApprovalMemory } from "./trusted-sale-runtime";
import {
  DEPOSIT_COMPUTE_UNIT_LIMIT,
  DEPOSIT_EXPIRY_MARGIN,
  findTicketAddress,
  prepareTrustedSaleTransaction,
  relayTrustedSaleTransaction,
  TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  TRUSTED_SALE_STATUS,
  TRUSTED_SALE_RELAY_BUDGET_MS,
  TrustedSaleError,
  WITHDRAW_COMPUTE_UNIT_LIMIT,
  type TrustedSaleDependencies,
  type UsedApproval,
} from "./trusted-sale-relay";

/** A distinct, valid address from a seed byte (a stand-in that never signs). */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const SYSTEM = "11111111111111111111111111111111" as Address;
const NOW = 1_800_000_000n;
const OWNER = addressOf(11);
const OWNER2 = addressOf(12);
const MINT = addressOf(44);
const MINT2 = addressOf(46);
const URI = `https://arweave.net/${"A".repeat(43)}`;
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OWNER2_ID = "12121212-1212-4121-8121-121212121212";
const BUYER_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_ID = "33333333-3333-4333-8333-333333333333";
const STRANGER_ID = "44444444-4444-4444-8444-444444444444";
/** The secret a member's browser seals its level with (here: any 32 bytes). */
const SECRET = Uint8Array.from({ length: 32 }, (_, i) => 7 + i);
/** An order's trust level: 40 SOL. */
const LEVEL = 40_000_000_000n;

type Wallet = MessageSigner;

async function wallet(): Promise<Wallet> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

const memberOf = (id: string): DepositRequester => ({
  id,
  onboardedAt: new Date("2026-01-01T00:00:00Z"),
  walletCiphertext: "sealed",
});

type FakeRpc = TrustedSaleDependencies["rpc"] & {
  simulations: string[];
  sends: string[];
  confirmed: Signature[];
  /** The RPC doesn't answer the simulation. */
  simulateFails?: boolean;
  simulationError?: unknown;
  /** A failed simulation's logs; `["Program log: refused"]` unless a test says otherwise. */
  simulationLogs?: string[] | null;
  sendFails?: boolean;
  /** The confirmation doesn't come in time. */
  confirmFails?: boolean;
  confirmError?: unknown;
};

function fakeRpc(): FakeRpc {
  const rpc: FakeRpc = {
    simulations: [],
    sends: [],
    confirmed: [],
    async latestBlockhash() {
      return { blockhash: testBlockhash(1), lastValidBlockHeight: 1_000n };
    },
    async simulate(transaction) {
      rpc.simulations.push(transaction);
      if (rpc.simulateFails) throw new Error("fetch failed: rpc-secret");
      return rpc.simulationError
        ? {
            err: rpc.simulationError,
            logs:
              rpc.simulationLogs === undefined
                ? ["Program log: refused"]
                : rpc.simulationLogs,
          }
        : { err: null, logs: ["Program log: Instruction: PresaleDeposit"] };
    },
    async send(transaction) {
      if (rpc.sendFails) throw new Error("The RPC is down");
      rpc.sends.push(transaction);
    },
    async confirm(signature) {
      rpc.confirmed.push(signature);
      if (rpc.confirmFails)
        throw new Error("The transaction wasn't confirmed in time");
      return { err: rpc.confirmError ?? null };
    },
  };
  return rpc;
}

let chain: FakeChain;
let payer: Awaited<ReturnType<typeof testPayer>>;
let approvalKey: Awaited<ReturnType<typeof testPayer>>;
let buyer: Wallet;
let other: Wallet;
let stranger: Wallet;
let rpc: FakeRpc;
/** The orders' levels Bench holds (trust-levels.ts, in memory). */
let levels: ReturnType<typeof createMemoryTrustLevels>;
/** Connected pairs, as "idA idB" with the ids sorted. */
let connected: Set<string>;

const pair = (a: string, b: string) => [a, b].sort().join(" ");

function deps(
  overrides: Partial<TrustedSaleDependencies> = {}
): TrustedSaleDependencies {
  const wallets: Record<string, Address> = {
    [OWNER_ID]: OWNER,
    [OWNER2_ID]: OWNER2,
    [BUYER_ID]: buyer.address,
    [OTHER_ID]: other.address,
    [STRANGER_ID]: stranger.address,
  };
  return {
    accounts: chain.reader,
    memberBarred: async () => false,
    memberIdForWallet: async (address) =>
      Object.entries(wallets).find(([, w]) => w === address)?.[0] ?? null,
    areConnected: async (a, b) => connected.has(pair(a, b)),
    // The members have accepted the terms.
    acceptedTerms: async () => true,
    memberWallet: async (id) => wallets[id] ?? null,
    allow: () => true,
    benchPayer: payer,
    approvalKey: async () => approvalKey,
    trustLevels: levels,
    rpc,
    now: () => NOW,
    ...overrides,
  };
}

beforeEach(async () => {
  chain = createFakeChain();
  payer = await testPayer();
  approvalKey = await testPayer();
  buyer = await wallet();
  other = await wallet();
  stranger = await wallet();
  rpc = fakeRpc();
  levels = createMemoryTrustLevels();
  connected = new Set([
    pair(BUYER_ID, OWNER_ID),
    pair(OTHER_ID, OWNER_ID),
    pair(BUYER_ID, OWNER2_ID),
  ]);
  await deployPrograms(chain, { benchPayer: payer.address });
  await writeToken(chain, { owner: OWNER, mint: MINT, number: 31, uri: URI });
  await writeToken(chain, { owner: OWNER2, mint: MINT2, number: 32, uri: URI });
});

// ---------------------------------------------------------------- helpers

const decode = (wire: string): Transaction =>
  getTransactionDecoder().decode(getBase64Encoder().encode(wire));

function messageOf(wire: string) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    decode(wire).messageBytes
  );
  if (compiled.version !== 1) throw new Error("Expected a version 1 message");
  return { compiled, message: decompileTransactionMessage(compiled) };
}

/** Adds `signer`'s signature to its slot. */
async function signAs(wire: string, signer: Wallet): Promise<string> {
  const transaction = decode(wire);
  const signature = await signer.sign(new Uint8Array(transaction.messageBytes));
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: { ...transaction.signatures, [signer.address]: signature },
  });
}

/** A ticket as the program writes it. */
async function writeTicket(
  depositor: Address,
  amount: bigint,
  lastApprovalExpiresAt: bigint,
  mint: Address = MINT
) {
  const encoder = getAddressEncoder();
  const [address, bump] = await getProgramDerivedAddress({
    programAddress: BENCH_PROGRAM_ADDRESS,
    seeds: [TICKET_SEED, encoder.encode(mint), encoder.encode(depositor)],
  });
  chain.set({
    address,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(121),
    executable: false,
    data: Uint8Array.from(
      getTicketEncoder().encode({
        depositor,
        mint,
        amount,
        lastApprovalExpiresAt,
        bump,
        seal: new Uint8Array(32).fill(amount > 0n ? 5 : 0),
      })
    ),
  });
  return address;
}

/** A v1 transaction of `instructions`, unsigned, Bench's payer paying by default. */
function compile(
  instructions: Instruction[],
  options: { feePayer?: Address; config?: V1TransactionConfig } = {}
): string {
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayerSigner(
        createNoopSigner(options.feePayer ?? payer.address),
        m
      ),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: testBlockhash(2) as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) =>
      setTransactionMessageConfig(
        options.config ?? {
          computeUnitLimit: DEPOSIT_COMPUTE_UNIT_LIMIT,
          loadedAccountsDataSizeLimit:
            TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
        },
        m
      )
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** A deposit as the member's browser asks for it: the amount, the order's level and its secret. */
function depositOf(
  lamports: bigint,
  mint: Address = MINT,
  order: Partial<{
    level: bigint;
    secret: Uint8Array;
    typed: TrustLevelOrder["typed"];
  }> = {}
) {
  return {
    action: "deposit" as const,
    mint,
    lamports,
    level: LEVEL,
    secret: SECRET,
    typed: { text: "6000", unit: "usd" as const },
    ...order,
  };
}

/** `wallet`'s associated token account of `mint` (classic SPL Token's). */
const ataOf = async (wallet: Address, mint: Address = MINT) =>
  (
    await findAssociatedTokenPda({
      owner: wallet,
      mint,
      tokenProgram: TOKEN_PROGRAM_ADDRESS,
    })
  )[0];

/**
 * A deposit's first instruction as prepare builds it (the second review's
 * H-11): the idempotent creation of `owner`'s own token account of `mint`,
 * paid by `payer`. By default the depositor's, paid by the depositor.
 */
async function tokenAccountCreation(
  owner: Address,
  mint: Address = MINT,
  payer: Address = owner
): Promise<Instruction> {
  return getCreateAssociatedTokenIdempotentInstruction({
    payer: createNoopSigner(payer),
    ata: await ataOf(owner, mint),
    owner,
    mint,
  });
}

/**
 * A deposit's three instructions, built by hand (a crafted approval, accounts
 * for `mint`): the depositor's token account's creation, the approval check,
 * `presale_deposit`. The approval's seal is the order's for the approval's
 * own wallet and token, and Bench holds its level, as after a prepare,
 * unless `held` is false. `creation` replaces the first instruction, and
 * null leaves it out.
 */
async function depositInstructions(
  options: {
    terms?: Partial<ApprovalTerms>;
    key?: MessageSigner;
    amount?: bigint;
    depositor?: Address;
    mint?: Address;
    level?: bigint;
    held?: boolean;
    creation?: Instruction | null;
  } = {}
): Promise<Instruction[]> {
  const depositor = options.depositor ?? buyer.address;
  const mint = options.mint ?? MINT;
  const level = options.level ?? LEVEL;
  const sealedFor = {
    mint: options.terms?.mint ?? mint,
    wallet: options.terms?.wallet ?? depositor,
  };
  const seal = await sealOf(sealedFor.mint, sealedFor.wallet, level, SECRET);
  if (options.held !== false)
    await levels.store({
      mint: sealedFor.mint,
      seal,
      level,
      secret: SECRET,
      typed: null,
    });
  const approval = await signApproval(
    {
      wallet: depositor,
      mint,
      expiresAt: NOW + 600n,
      seal,
      ...options.terms,
    },
    options.key ?? approvalKey
  );
  const [global] = await findGlobalPda();
  const [tokenState] = await findTokenStatePda({
    owner: mint === MINT ? OWNER : OWNER2,
  });
  const [saleVault] = await findSaleVaultPda({ mint });
  const creation =
    options.creation === undefined
      ? await tokenAccountCreation(depositor, mint)
      : options.creation;
  return [
    ...(creation ? [creation] : []),
    approvalInstruction(approval),
    getPresaleDepositInstruction({
      depositor: createNoopSigner(depositor),
      benchPayer: createNoopSigner(payer.address),
      global,
      tokenState,
      saleVault,
      ticket: await findTicketAddress(mint, depositor),
      amount: options.amount ?? MIN_DEPOSIT_LAMPORTS,
    }),
  ];
}

async function refused(
  promise: Promise<unknown>,
  code: string
): Promise<TrustedSaleError> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(TrustedSaleError);
  expect((error as TrustedSaleError).code).toBe(code as never);
  return error as TrustedSaleError;
}

const buyerMember = () => memberOf(BUYER_ID);

// ---------------------------------------------------------------- prepare

describe("prepare", () => {
  test("a deposit: the member's token account's creation, the approval check and presale_deposit, paid by Bench's payer, the member's wallet the other signer, nothing signed", async () => {
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      deps()
    );
    const { compiled, message } = messageOf(transaction);
    expect(compiled.version).toBe(1);
    expect(compiled.staticAccounts[0]).toBe(payer.address);
    expect(Object.entries(decode(transaction).signatures).sort()).toEqual(
      [
        [payer.address, null],
        [buyer.address, null],
      ].sort() as never
    );
    expect(message.config).toMatchObject({
      computeUnitLimit: DEPOSIT_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    });

    const [creation, check, deposit] = message.instructions;
    expect(message.instructions).toHaveLength(3);
    // First the member's own token account of the token, paid by their
    // wallet (H-11): the associated token program's idempotent creation.
    expect(creation.programAddress).toBe(ASSOCIATED_TOKEN_PROGRAM_ADDRESS);
    expect(Array.from(creation.data!)).toEqual([1]);
    const ata = await ataOf(buyer.address);
    expect(creation.accounts).toEqual([
      { address: buyer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: ata, role: AccountRole.WRITABLE },
      { address: buyer.address, role: AccountRole.WRITABLE_SIGNER },
      { address: MINT, role: AccountRole.READONLY },
      { address: SYSTEM, role: AccountRole.READONLY },
      { address: TOKEN_PROGRAM_ADDRESS, role: AccountRole.READONLY },
    ]);
    // Bench's payer pays the fee and nothing of the account.
    expect(
      creation.accounts!.some((meta) => meta.address === payer.address)
    ).toBe(false);
    expect(check.programAddress).toBe(ED25519_PROGRAM_ADDRESS);
    const approval = readApprovalInstruction(check.data!)!;
    expect(approval.signer).toBe(approvalKey.address);
    // Version 2: it names the seal of the member's own order, whose level
    // Bench now holds.
    const seal = await sealOf(MINT, buyer.address, LEVEL, SECRET);
    expect(readApprovalMessage(approval.message)).toEqual({
      programId: BENCH_PROGRAM_ADDRESS,
      wallet: buyer.address,
      mint: MINT,
      expiresAt: NOW + 600n,
      seal,
    });
    expect(approvalKey.signed).toHaveLength(1);
    // The order's row, beside the check value for bench_payer's chain (H-18).
    expect(
      [...levels.rows.values()]
        .filter((row) => row.mint === MINT)
        .map((row) => row.seal)
    ).toEqual([toHex(seal)]);
    expect(
      await levels.own({ mint: MINT, seal, wallet: buyer.address })
    ).toEqual({ level: LEVEL, typed: { text: "6000", unit: "usd" } });

    expect(deposit.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const [saleVault] = await findSaleVaultPda({ mint: MINT });
    expect(deposit.accounts!.map((meta) => meta.address)).toEqual([
      buyer.address,
      payer.address,
      global,
      tokenState,
      saleVault,
      await findTicketAddress(MINT, buyer.address),
      INSTRUCTIONS_SYSVAR_ADDRESS,
      SYSTEM,
    ]);
    expect(
      getPresaleDepositInstructionDataDecoder().decode(deposit.data!).amount
    ).toBe(2_000_000n);
  });

  test("the approval's expiry is always later than the ticket's last one, so a deposit right after a withdrawal never waits", async () => {
    // The last deposit's approval expires exactly when a new one would.
    await writeTicket(buyer.address, 0n, NOW + 600n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(MIN_DEPOSIT_LAMPORTS),
      deps()
    );
    const approval = readApprovalInstruction(
      messageOf(transaction).message.instructions[1].data!
    )!;
    expect(readApprovalMessage(approval.message)!.expiresAt).toBe(NOW + 601n);
  });

  test("the approval checks refuse before anything is signed", async () => {
    const cases: Array<[DepositRequester | null, Address, bigint, string]> = [
      [null, MINT, MIN_DEPOSIT_LAMPORTS, "signed_out"],
      [memberOf(STRANGER_ID), MINT, MIN_DEPOSIT_LAMPORTS, "not_connected"],
      [memberOf(OWNER_ID), MINT, MIN_DEPOSIT_LAMPORTS, "own_token"],
      [buyerMember(), MINT, MIN_DEPOSIT_LAMPORTS - 1n, "below_minimum"],
      [buyerMember(), addressOf(77), MIN_DEPOSIT_LAMPORTS, "not_a_bench_token"],
    ];
    for (const [member, mint, lamports, code] of cases) {
      await refused(
        prepareTrustedSaleTransaction(
          member,
          depositOf(lamports, mint),
          deps()
        ),
        code
      );
    }
    await refused(
      prepareTrustedSaleTransaction(
        buyerMember(),
        depositOf(MIN_DEPOSIT_LAMPORTS),
        deps({ allow: () => false })
      ),
      "rate_limited"
    );
    expect(approvalKey.signed).toHaveLength(0);
    // Nothing was stored either.
    expect(levels.rows.size).toBe(0);
  });

  test("a withdrawal: only presale_withdraw; Bench's payer pays the fee but isn't a signer the program needs", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    const { compiled, message } = messageOf(transaction);
    expect(compiled.staticAccounts[0]).toBe(payer.address);
    expect(message.config?.computeUnitLimit).toBe(WITHDRAW_COMPUTE_UNIT_LIMIT);
    expect(message.instructions).toHaveLength(1);
    const [withdraw] = message.instructions;
    const roles = new Map(
      withdraw.accounts!.map((meta) => [meta.address, meta.role])
    );
    expect(roles.get(buyer.address)).toBe(AccountRole.WRITABLE_SIGNER);
    const expected = getPresaleWithdrawInstruction({
      depositor: createNoopSigner(buyer.address),
      benchPayer: payer.address,
      global: (await findGlobalPda())[0],
      tokenState: (await findTokenStatePda({ owner: OWNER }))[0],
      saleVault: (await findSaleVaultPda({ mint: MINT }))[0],
      ticket: await findTicketAddress(MINT, buyer.address),
    });
    expect(withdraw.accounts!.map((meta) => meta.address)).toEqual(
      expected.accounts.map((meta) => meta.address)
    );
    // presale_withdraw itself names Bench's payer only as where the ticket's
    // rent goes (not a signer); in the transaction it signs as the fee payer,
    // which is why its decompiled role reads as a signer.
    expect(
      expected.accounts.find((meta) => meta.address === payer.address)!.role
    ).toBe(AccountRole.WRITABLE);
    expect(Object.keys(decode(transaction).signatures).sort()).toEqual(
      [payer.address, buyer.address].sort()
    );
    expect(approvalKey.signed).toHaveLength(0);
  });

  test("a withdrawal needs the member's own ticket, holding SOL, in a Bench token's open sale", async () => {
    const withdraw = (member: DepositRequester | null, mint: Address = MINT) =>
      prepareTrustedSaleTransaction(
        member,
        { action: "withdraw", mint },
        deps()
      );
    await refused(withdraw(null), "signed_out");
    await refused(withdraw(buyerMember()), "no_ticket");
    await writeTicket(buyer.address, 0n, NOW + 100n);
    await refused(withdraw(buyerMember()), "no_ticket");
    await refused(withdraw(buyerMember(), addressOf(77)), "not_a_bench_token");
    // Another member's ticket isn't theirs to take back.
    await writeTicket(other.address, 3_000_000n, NOW + 100n);
    await refused(withdraw(buyerMember()), "no_ticket");
  });

  test("a withdrawal into a wallet that isn't a plain wallet any more is refused before anything is signed: by its program and data, whatever it holds", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const withdraw = () =>
      prepareTrustedSaleTransaction(
        buyerMember(),
        { action: "withdraw", mint: MINT },
        deps()
      );
    // Handed to another program, given data, made a nonce account.
    for (const [owner, size] of [
      [BENCH_PROGRAM_ADDRESS, 0],
      [SYSTEM, 10],
      [SYSTEM, 80],
    ] as const) {
      chain.set({
        address: buyer.address,
        owner,
        lamports: 1_000_000_000n,
        executable: false,
        data: new Uint8Array(size),
      });
      const error = await refused(withdraw(), "wallet_not_plain");
      expect(error.status).toBe(409);
      expect(error.message).toContain("Your deposit stays in the sale");
      expect(error.message).not.toContain(buyer.address);
    }
    expect(rpc.simulations).toHaveLength(0);
    // A plain wallet, holding SOL or nothing at all, takes it back.
    chain.set({
      address: buyer.address,
      owner: SYSTEM,
      lamports: 1_000_000_000n,
      executable: false,
      data: new Uint8Array(),
    });
    expect((await withdraw()).transaction).toBeString();
    chain.accounts.delete(buyer.address);
    expect((await withdraw()).transaction).toBeString();
  });
});

// ---------------------------------------------------------------- the relay

async function preparedDeposit(lamports = MIN_DEPOSIT_LAMPORTS) {
  const { transaction } = await prepareTrustedSaleTransaction(
    buyerMember(),
    depositOf(lamports),
    deps()
  );
  return transaction;
}

async function expectSentWithBothSignatures(wire: string) {
  const sent = decode(wire);
  for (const signer of [payer.address, buyer.address]) {
    const signature = sent.signatures[signer];
    expect(signature).not.toBeNull();
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(signer),
        signature as SignatureBytes,
        sent.messageBytes
      )
    ).toBe(true);
  }
}

describe("relay", () => {
  test("a deposit the member signed: simulated as they signed it, then Bench's payer signs last, and it is sent and confirmed", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      signed,
      deps()
    );
    expect(result.action).toBe("deposit");
    // What the member sent, Bench's payer's slot still empty.
    expect(rpc.simulations).toEqual([signed]);
    expect(decode(rpc.simulations[0]).signatures[payer.address]).toBeNull();
    expect(rpc.sends).toHaveLength(1);
    expect(decode(rpc.sends[0]).messageBytes).toEqual(
      decode(signed).messageBytes
    );
    expect(rpc.confirmed).toEqual([result.signature]);
    await expectSentWithBothSignatures(rpc.sends[0]);
  });

  test("a withdrawal the member signed", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(transaction, buyer),
      deps()
    );
    expect(result.action).toBe("withdraw");
    await expectSentWithBothSignatures(rpc.sends[0]);
  });

  test("the approval key is loaded for deposits alone (the second review's H-26): a take-back goes through without it, a deposit is refused as approval_unavailable, nothing stored", async () => {
    let loads = 0;
    const keyless = deps({
      approvalKey: async () => {
        loads += 1;
        throw new Error("The keypair file can't be read (ENOENT)");
      },
    });
    // A take-back, prepared and relayed: the key is never asked for.
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      keyless
    );
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(transaction, buyer),
      keyless
    );
    expect(result.action).toBe("withdraw");
    expect(loads).toBe(0);
    // A deposit's prepare: refused before its level is stored.
    const error = await refused(
      prepareTrustedSaleTransaction(
        buyerMember(),
        depositOf(10_000_000n),
        keyless
      ),
      "approval_unavailable"
    );
    expect(error.status).toBe(503);
    // The loader's words stay on the server.
    expect(error.message).not.toContain("ENOENT");
    expect(levels.rows.size).toBe(0);
    expect(loads).toBe(1);
    // A deposit prepared while the key loaded, relayed once it doesn't.
    const signed = await signAs(await preparedDeposit(), buyer);
    rpc.sends.length = 0;
    await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, keyless),
      "approval_unavailable"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("the terms: a deposit asks for them when it is prepared and again at the relay; a take-back never does", async () => {
    const asked: string[] = [];
    const notAccepted = deps({
      acceptedTerms: async (id) => (asked.push(id), false),
    });
    await refused(
      prepareTrustedSaleTransaction(
        buyerMember(),
        depositOf(10_000_000n),
        notAccepted
      ),
      "terms_not_accepted"
    );
    // Prepared while they were accepted, relayed after they changed.
    const signed = await signAs(await preparedDeposit(), buyer);
    await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, notAccepted),
      "terms_not_accepted"
    );
    expect(asked).toEqual([BUYER_ID, BUYER_ID]);
    expect(rpc.sends).toHaveLength(0);

    // Taking a deposit back: Bench doesn't stand in the way.
    asked.length = 0;
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      notAccepted
    );
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(transaction, buyer),
      notAccepted
    );
    expect(result.action).toBe("withdraw");
    expect(asked).toEqual([]);
  });

  test("refuses who isn't signed in, a flood, and what isn't a transaction", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    await refused(
      relayTrustedSaleTransaction(null, signed, deps()),
      "signed_out"
    );
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        signed,
        deps({ allow: () => false })
      ),
      "rate_limited"
    );
    await refused(
      relayTrustedSaleTransaction(buyerMember(), "not base64!", deps()),
      "bad_transaction"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("refuses a missing or forged member signature, and a filled-in Bench slot", async () => {
    const prepared = await preparedDeposit();
    await refused(
      relayTrustedSaleTransaction(buyerMember(), prepared, deps()),
      "bad_transaction"
    );
    // Another key's signature in the member's slot.
    const transaction = decode(prepared);
    const forged = getBase64EncodedWireTransaction({
      ...transaction,
      signatures: {
        ...transaction.signatures,
        [buyer.address]: await other.sign(
          new Uint8Array(transaction.messageBytes)
        ),
      },
    });
    const error = await refused(
      relayTrustedSaleTransaction(buyerMember(), forged, deps()),
      "bad_transaction"
    );
    expect(error.message).toContain("signature");
    const prefilled = await signAs(await signAs(prepared, buyer), payer);
    await refused(
      relayTrustedSaleTransaction(buyerMember(), prefilled, deps()),
      "bad_transaction"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("refuses another member relaying the buyer's deposit", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    await refused(
      relayTrustedSaleTransaction(memberOf(OTHER_ID), signed, deps()),
      "not_own_wallet"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("refuses an approval that isn't Bench's, or is for another program, wallet or token", async () => {
    const relay = async (instructions: Instruction[]) =>
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(compile(instructions), buyer),
        deps()
      );
    // Signed with another key.
    await refused(
      relay(await depositInstructions({ key: await testPayer() })),
      "bad_transaction"
    );
    // For another program.
    await refused(
      relay(await depositInstructions({ terms: { programId: addressOf(99) } })),
      "bad_transaction"
    );
    // For another wallet (another connection's approval in the buyer's deposit).
    await refused(
      relay(await depositInstructions({ terms: { wallet: other.address } })),
      "not_own_wallet"
    );
    // For another token than the deposit's accounts.
    await refused(
      relay(await depositInstructions({ terms: { mint: MINT2 } })),
      "bad_transaction"
    );
    // The built deposit itself is accepted.
    await relay(await depositInstructions());
    expect(rpc.sends).toHaveLength(1);
  });

  test("refuses an expired or too long-lived approval, and less than the minimum", async () => {
    const relay = async (instructions: Instruction[]) =>
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(compile(instructions), buyer),
        deps()
      );
    await refused(
      relay(await depositInstructions({ terms: { expiresAt: NOW - 1n } })),
      "bad_transaction"
    );
    await refused(
      relay(await depositInstructions({ terms: { expiresAt: NOW + 901n } })),
      "bad_transaction"
    );
    await refused(
      relay(await depositInstructions({ amount: MIN_DEPOSIT_LAMPORTS - 1n })),
      "below_minimum"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("runs the approval checks again: a deposit from someone no longer connected is refused", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    connected.delete(pair(BUYER_ID, OWNER_ID));
    await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "not_connected"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("refuses anything riding along, another fee payer, or a larger budget", async () => {
    const relay = async (wire: string) =>
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(wire, buyer),
        deps()
      );
    const instructions = await depositInstructions();
    // A transfer from Bench's payer riding along.
    const ride: Instruction = {
      programAddress: SYSTEM,
      accounts: [
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: buyer.address, role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    await refused(relay(compile([ride, ...instructions])), "bad_transaction");
    await refused(relay(compile([...instructions, ride])), "bad_transaction");
    await refused(
      relay(compile(instructions, { feePayer: buyer.address })),
      "bad_transaction"
    );
    await refused(
      relay(
        compile(instructions, {
          config: {
            computeUnitLimit: DEPOSIT_COMPUTE_UNIT_LIMIT + 1,
            loadedAccountsDataSizeLimit:
              TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
          },
        })
      ),
      "bad_transaction"
    );
    await refused(
      relay(
        compile(instructions, {
          config: { computeUnitLimit: DEPOSIT_COMPUTE_UNIT_LIMIT },
        })
      ),
      "bad_transaction"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("refuses a withdrawal from another member's ticket", async () => {
    await writeTicket(other.address, 3_000_000n, NOW + 100n);
    const [global] = await findGlobalPda();
    const [tokenState] = await findTokenStatePda({ owner: OWNER });
    const [saleVault] = await findSaleVaultPda({ mint: MINT });
    const withdraw = getPresaleWithdrawInstruction({
      depositor: createNoopSigner(other.address),
      benchPayer: payer.address,
      global,
      tokenState,
      saleVault,
      ticket: await findTicketAddress(MINT, other.address),
    });
    const wire = compile([withdraw], {
      config: {
        computeUnitLimit: WITHDRAW_COMPUTE_UNIT_LIMIT,
        loadedAccountsDataSizeLimit:
          TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      },
    });
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(wire, other),
        deps()
      ),
      "not_own_wallet"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("a failed simulation sends nothing, and says so with the program's logs", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    rpc.simulationError = { InstructionError: [1, { Custom: 6036 }] };
    const error = await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "simulation_failed"
    );
    expect(error.status).toBe(422);
    expect(error.logs).toEqual(["Program log: refused"]);
    expect(rpc.sends).toHaveLength(0);
  });

  test("after the checks, how far it got: no simulation, a send that failed, no confirmation in time, and a refusal on the chain each have their own code and status", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    // The RPC doesn't answer the simulation: nothing was sent.
    rpc.simulateFails = true;
    let error = await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "simulation_unavailable"
    );
    expect(error.status).toBe(503);
    // Nothing of what the RPC said.
    expect(error.message).not.toContain("rpc-secret");
    expect(rpc.simulations).toHaveLength(1);
    expect(rpc.sends).toHaveLength(0);
    expect(rpc.confirmed).toHaveLength(0);
    rpc.simulateFails = false;

    // Sending failed: it may have reached the node, and nothing is waited for.
    rpc.sendFails = true;
    error = await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "send_failed"
    );
    expect(error.status).toBe(502);
    expect(rpc.confirmed).toHaveLength(0);
    rpc.sendFails = false;

    // Sent, and not confirmed in time: it may still land.
    rpc.confirmFails = true;
    error = await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "not_confirmed"
    );
    expect(error.status).toBe(504);
    expect(rpc.sends).toHaveLength(1);
    expect(rpc.confirmed).toHaveLength(1);
    rpc.confirmFails = false;

    // It landed, and the program refused it: nothing moved.
    rpc.confirmError = { InstructionError: [1, { Custom: 6036 }] };
    error = await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "failed_on_chain"
    );
    expect(error.status).toBe(422);
    expect(rpc.sends).toHaveLength(2);
    expect(rpc.confirmed).toHaveLength(2);
  });

  test("a withdrawal's failures are told apart the same way", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    const signed = await signAs(transaction, buyer);
    const cases: Array<[keyof FakeRpc, unknown, string, number]> = [
      ["simulateFails", true, "simulation_unavailable", 503],
      ["sendFails", true, "send_failed", 502],
      ["confirmFails", true, "not_confirmed", 504],
      [
        "confirmError",
        { InstructionError: [0, { Custom: 6010 }] },
        "failed_on_chain",
        422,
      ],
    ];
    for (const [flag, value, code, status] of cases) {
      rpc = fakeRpc();
      (rpc as Record<string, unknown>)[flag] = value;
      const error = await refused(
        relayTrustedSaleTransaction(buyerMember(), signed, deps()),
        code
      );
      expect([code, error.status]).toEqual([code, status]);
    }
  });

  test("a take-back the program refuses for a wallet that isn't a plain wallet any more: said as such, 409, with nothing signed or sent; by the error's number, and its name where there are logs", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    // The program refuses it in simulation: the wallet changed after
    // prepare read it.
    const signed = await signAs(transaction, buyer);
    const anchorLine = (name: string) =>
      `Program log: AnchorError thrown in programs/bench/src/instructions/trusted_sale.rs:1. Error Code: ${name}. Error Number: ${BENCH_ERROR__WALLET_NOT_PLAIN}. Error Message: refused.`;
    expect(BENCH_ERROR__WALLET_NOT_PLAIN).toBe(6109);
    for (const [custom, logs] of [
      [BENCH_ERROR__WALLET_NOT_PLAIN, [anchorLine("WalletNotPlain")]],
      [BigInt(BENCH_ERROR__WALLET_NOT_PLAIN), [anchorLine("WalletNotPlain")]],
      // An RPC that sends no logs along: the number is all there is, and a
      // take-back calls no other program with such numbers.
      [BENCH_ERROR__WALLET_NOT_PLAIN, null],
    ] as const) {
      rpc = fakeRpc();
      rpc.simulationError = { InstructionError: [0, { Custom: custom }] };
      rpc.simulationLogs = logs === null ? null : [...logs];
      const error = await refused(
        relayTrustedSaleTransaction(buyerMember(), signed, deps()),
        "wallet_not_plain"
      );
      expect(error.status).toBe(409);
      expect(error.logs).toBeUndefined();
      expect(rpc.simulations).toHaveLength(1);
      expect(rpc.sends).toHaveLength(0);
      expect(rpc.confirmed).toHaveLength(0);
    }
    // Logs that name another error: whatever that is, it isn't this one.
    rpc = fakeRpc();
    rpc.simulationError = {
      InstructionError: [0, { Custom: BENCH_ERROR__WALLET_NOT_PLAIN }],
    };
    rpc.simulationLogs = [anchorLine("SomethingElse")];
    await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "simulation_failed"
    );
    // A deposit never meets it: the same number on one is any other refusal.
    const deposit = await signAs(await preparedDeposit(), buyer);
    rpc = fakeRpc();
    rpc.simulationError = {
      InstructionError: [1, { Custom: BENCH_ERROR__WALLET_NOT_PLAIN }],
    };
    rpc.simulationLogs = [anchorLine("WalletNotPlain")];
    await refused(
      relayTrustedSaleTransaction(buyerMember(), deposit, deps()),
      "simulation_failed"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("each code's status", () => {
    expect(TRUSTED_SALE_STATUS).toMatchObject({
      relay_pending: 409,
      approval_used: 409,
      wallet_not_plain: 409,
      simulation_unavailable: 503,
      simulation_failed: 422,
      send_failed: 502,
      not_confirmed: 504,
      failed_on_chain: 422,
    });
    expect(new TrustedSaleError("not_confirmed", "x").status).toBe(504);
  });
});

describe("relay: Bench's payer signs only what passed the simulation", () => {
  /** Bench's payer, noting what it signs. */
  function signingPayer(sign: MessageSigner["sign"] = payer.sign) {
    const signed: Uint8Array[] = [];
    return {
      signed,
      benchPayer: {
        address: payer.address,
        sign: (message: Uint8Array) => (signed.push(message), sign(message)),
      },
    };
  }

  test("a deposit or a take-back whose simulation failed, or got no answer: Bench's payer signed nothing", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const withdrawal = (
      await prepareTrustedSaleTransaction(
        buyerMember(),
        { action: "withdraw", mint: MINT },
        deps()
      )
    ).transaction;
    for (const prepared of [await preparedDeposit(), withdrawal])
      for (const [flag, code] of [
        ["simulationError", "simulation_failed"],
        ["simulateFails", "simulation_unavailable"],
      ] as const) {
        rpc = fakeRpc();
        if (flag === "simulationError")
          rpc.simulationError = { InstructionError: [1, { Custom: 6036 }] };
        else rpc.simulateFails = true;
        const { signed, benchPayer } = signingPayer();
        await refused(
          relayTrustedSaleTransaction(
            buyerMember(),
            await signAs(prepared, buyer),
            deps({ benchPayer })
          ),
          code
        );
        expect([signed.length, rpc.sends.length]).toEqual([0, 0]);
      }
  });

  test("Bench's payer's own signature is checked before the send: one that doesn't verify sends nothing", async () => {
    const { benchPayer } = signingPayer(
      async () => new Uint8Array(64).fill(1) as SignatureBytes
    );
    const error = await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(await preparedDeposit(), buyer),
        deps({ benchPayer })
      ),
      "send_failed"
    );
    expect(error.message).toBe("Bench's payer couldn't sign");
    expect([rpc.simulations.length, rpc.sends.length]).toEqual([1, 0]);
  });
});

describe("relay: one deposit or take-back per member at a time", () => {
  /** Waits until `condition` holds, a few milliseconds at a time. */
  async function until(condition: () => boolean) {
    for (let waited = 0; !condition(); waited++) {
      if (waited > 1_000) throw new Error("waited too long");
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  }

  test("a second one while the member's first is on its way: relay_pending, 409, before anything is read, simulated, signed or sent; other members aren't held up", async () => {
    const waiting: Array<(value: { err: unknown }) => void> = [];
    rpc.confirm = (signature) => {
      rpc.confirmed.push(signature);
      return new Promise((resolve) => waiting.push(resolve));
    };
    const relayDeps = deps({ inFlight: createInFlight() });
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const deposit = await signAs(await preparedDeposit(), buyer);
    const takeBack = await signAs(
      (
        await prepareTrustedSaleTransaction(
          buyerMember(),
          { action: "withdraw", mint: MINT },
          deps()
        )
      ).transaction,
      buyer
    );
    const first = relayTrustedSaleTransaction(
      buyerMember(),
      deposit,
      relayDeps
    );
    await until(() => waiting.length === 1);
    const before = {
      reads: chain.reads.length,
      simulated: rpc.simulations.length,
      sent: rpc.sends.length,
    };

    // The same deposit again, or a take-back of the ticket: both wait.
    for (const second of [deposit, takeBack, "not base64!"]) {
      const error = await refused(
        relayTrustedSaleTransaction(buyerMember(), second, relayDeps),
        "relay_pending"
      );
      expect(error.status).toBe(409);
      expect(error.message).toContain("on its way");
    }
    expect({
      reads: chain.reads.length,
      simulated: rpc.simulations.length,
      sent: rpc.sends.length,
    }).toEqual(before);

    // Another member's deposit goes through meanwhile.
    const theirs = relayTrustedSaleTransaction(
      memberOf(OTHER_ID),
      await signAs(
        (
          await prepareTrustedSaleTransaction(
            memberOf(OTHER_ID),
            depositOf(MIN_DEPOSIT_LAMPORTS),
            deps()
          )
        ).transaction,
        other
      ),
      relayDeps
    );
    await until(() => waiting.length === 2);
    waiting[1]({ err: null });
    expect((await theirs).action).toBe("deposit");

    // Once the first has ended, the member's next one goes through.
    waiting[0]({ err: null });
    expect((await first).action).toBe("deposit");
    const next = relayTrustedSaleTransaction(
      buyerMember(),
      takeBack,
      relayDeps
    );
    await until(() => waiting.length === 3);
    waiting[2]({ err: null });
    expect((await next).action).toBe("withdraw");
  });

  test("the member's turn is given back however it ends: refused, failed in simulation, not sent, not confirmed, refused on-chain, landed", async () => {
    const taken = new Set<string>();
    const inFlight = {
      begin: (id: string) => !taken.has(id) && !!taken.add(id),
      end: (id: string) => void taken.delete(id),
    };
    const signed = await signAs(await preparedDeposit(), buyer);
    const endings: Array<[string, Partial<FakeRpc>, string]> = [
      ["not base64!", {}, "bad_transaction"],
      [signed, { simulationError: "refused" }, "simulation_failed"],
      [signed, { sendFails: true }, "send_failed"],
      [signed, { confirmFails: true }, "not_confirmed"],
      [signed, { confirmError: "refused" }, "failed_on_chain"],
      [signed, {}, "deposit"],
    ];
    for (const [sent, flags, outcome] of endings) {
      rpc = Object.assign(fakeRpc(), flags);
      const ended: string = await relayTrustedSaleTransaction(
        buyerMember(),
        sent,
        deps({ inFlight })
      ).then(
        (result) => result.action,
        (error: unknown) => (error as TrustedSaleError).code
      );
      expect(ended).toBe(outcome);
      expect(taken.size).toBe(0);
    }
    // Over the rate limit, or without a wallet: no turn was taken.
    for (const overrides of [
      { allow: () => false },
      { memberWallet: async () => null },
    ]) {
      await relayTrustedSaleTransaction(
        buyerMember(),
        signed,
        deps({ inFlight, ...overrides })
      ).catch(() => null);
      expect(taken.size).toBe(0);
    }
  });
});

describe("T12: a node that never answers (the second review's H-33)", () => {
  /** Each call's limit, shortened: the real ones are 10, 15 and 45 seconds. */
  const LIMITS = {
    blockhashTimeoutMs: 40,
    simulateTimeoutMs: 40,
    sendTimeoutMs: 40,
    statusTimeoutMs: 20,
    confirmTimeoutMs: 80,
    pollIntervalMs: 5,
  };
  let node: ReturnType<typeof silentNode> | undefined;
  afterEach(() => {
    node?.restore();
    node = undefined;
  });

  test("its simulation never answered: the relay answers at the simulation's limit, nothing is signed or sent, and the member's turn is given back", async () => {
    const inFlight = createInFlight();
    const signed = await signAs(await preparedDeposit(), buyer);
    const signedBefore = payer.signed.length;
    node = silentNode();
    const started = Date.now();
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        signed,
        deps({ inFlight, rpc: createRelayRpc(SECRET_RPC_URL, LIMITS) })
      ),
      "simulation_unavailable"
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(node.asked).toEqual(["simulateTransaction"]);
    expect(payer.signed).toHaveLength(signedBefore);
    expect(inFlight.begin(BUYER_ID)).toBe(true);
  });

  test("simulated, then nothing more: the send is given up at its limit and answered as one that may have reached the network, in time, and the member's turn is given back", async () => {
    const inFlight = createInFlight();
    const signed = await signAs(await preparedDeposit(), buyer);
    node = silentNode({ simulateTransaction: SIMULATION_PASSED });
    const started = Date.now();
    const error = await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        signed,
        deps({ inFlight, rpc: createRelayRpc(SECRET_RPC_URL, LIMITS) })
      ),
      "send_failed"
    );
    expect(error.message).toContain("may have reached the network");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(node.asked).toEqual(["simulateTransaction", "sendTransaction"]);
    expect(inFlight.begin(BUYER_ID)).toBe(true);
  });

  test('sent, then no status look answered: the confirmation is given up at its limit, "not confirmed" is answered in time, and the member\'s turn is given back', async () => {
    const inFlight = createInFlight();
    const signed = await signAs(await preparedDeposit(), buyer);
    node = silentNode({
      simulateTransaction: SIMULATION_PASSED,
      sendTransaction: "1".repeat(88),
    });
    const started = Date.now();
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        signed,
        deps({ inFlight, rpc: createRelayRpc(SECRET_RPC_URL, LIMITS) })
      ),
      "not_confirmed"
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(node.asked.slice(0, 3)).toEqual([
      "simulateTransaction",
      "sendTransaction",
      "getSignatureStatuses",
    ]);
    expect(inFlight.begin(BUYER_ID)).toBe(true);
  });

  test("the confirmation is given what is left of the relay's 80 seconds, never less than 5", async () => {
    const given: (number | undefined)[] = [];
    for (const spent of [1_000, 30_000, 79_000]) {
      rpc = fakeRpc();
      const confirm = rpc.confirm.bind(rpc);
      rpc.confirm = (signature, options) => {
        given.push(options?.timeoutMs);
        return confirm(signature);
      };
      const signed = await signAs(await preparedDeposit(), buyer);
      let readings = 0;
      // The relay's first reading starts it; the next is `spent` later.
      const nowMs = () => (readings++ === 0 ? 0 : spent);
      expect(
        (
          await relayTrustedSaleTransaction(
            buyerMember(),
            signed,
            deps({ nowMs })
          )
        ).action
      ).toBe("deposit");
    }
    expect(given).toEqual([79_000, 50_000, RELAY_MIN_CONFIRM_MS]);
    expect(TRUSTED_SALE_RELAY_BUDGET_MS).toBe(80_000);
  });
});

describe("relay: each deposit's approval goes to the network once", () => {
  /** The member's own client: one approval, signed into a deposit of `amount`. */
  async function depositWithTheSameApproval(amount: bigint) {
    return await signAs(compile(await depositInstructions({ amount })), buyer);
  }

  test("one approval signed into another deposit, after the first was handed to the network: approval_used, 409, with nothing signed or sent", async () => {
    const approvals = createApprovalMemory();
    // The first may still land: its confirmation didn't come in time.
    rpc.confirmFails = true;
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await depositWithTheSameApproval(MIN_DEPOSIT_LAMPORTS),
        deps({ approvals })
      ),
      "not_confirmed"
    );
    rpc = fakeRpc();
    const { benchPayer, signed } = (() => {
      const noted: Uint8Array[] = [];
      return {
        signed: noted,
        benchPayer: {
          address: payer.address,
          sign: (message: Uint8Array) => (
            noted.push(message),
            payer.sign(message)
          ),
        },
      };
    })();
    // The same approval, another amount: the chain alone would tell them
    // apart, once Bench had paid for both.
    for (const amount of [MIN_DEPOSIT_LAMPORTS * 5n, MIN_DEPOSIT_LAMPORTS]) {
      const error = await refused(
        relayTrustedSaleTransaction(
          buyerMember(),
          await depositWithTheSameApproval(amount),
          deps({ approvals, benchPayer })
        ),
        "approval_used"
      );
      expect(error.status).toBe(409);
    }
    expect([signed.length, rpc.sends.length]).toEqual([0, 0]);
    // A new approval, later than the first (prepare would make one), goes
    // through.
    const fresh = await signAs(
      compile(
        await depositInstructions({
          terms: { expiresAt: NOW + 601n },
          amount: MIN_DEPOSIT_LAMPORTS * 5n,
        })
      ),
      buyer
    );
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          fresh,
          deps({ approvals })
        )
      ).action
    ).toBe("deposit");
  });

  test("two deposits prepared in the same second carry the same approval: once the first went out, the second is refused", async () => {
    const approvals = createApprovalMemory();
    const first = await signAs(await preparedDeposit(), buyer);
    const second = await signAs(
      await preparedDeposit(MIN_DEPOSIT_LAMPORTS * 3n),
      buyer
    );
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          first,
          deps({ approvals })
        )
      ).action
    ).toBe("deposit");
    await refused(
      relayTrustedSaleTransaction(buyerMember(), second, deps({ approvals })),
      "approval_used"
    );
    expect(rpc.sends).toHaveLength(1);
  });

  test("a deposit refused before it was handed on leaves its approval unused: the same deposit can be relayed again", async () => {
    const approvals = createApprovalMemory();
    const signed = await signAs(await preparedDeposit(), buyer);
    rpc.simulateFails = true;
    await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps({ approvals })),
      "simulation_unavailable"
    );
    rpc.simulateFails = false;
    rpc.simulationError = { InstructionError: [1, { Custom: 6036 }] };
    await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps({ approvals })),
      "simulation_failed"
    );
    rpc.simulationError = undefined;
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          signed,
          deps({ approvals })
        )
      ).action
    ).toBe("deposit");
  });

  test("a take-back carries no approval, and is never refused for one", async () => {
    const approvals = createApprovalMemory();
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const takeBack = await signAs(
      (
        await prepareTrustedSaleTransaction(
          buyerMember(),
          { action: "withdraw", mint: MINT },
          deps()
        )
      ).transaction,
      buyer
    );
    for (let i = 0; i < 2; i++)
      expect(
        (
          await relayTrustedSaleTransaction(
            buyerMember(),
            takeBack,
            deps({ approvals })
          )
        ).action
      ).toBe("withdraw");
  });
});

// ---------------------------------------------------------------- the member's own token account (H-11)

/** The programs a prepared transaction's instructions call, in order. */
function programsOf(transaction: string): Address[] {
  const { instructions } = decompileTransactionMessage(
    getCompiledTransactionMessageDecoder().decode(
      getTransactionDecoder().decode(getBase64Encoder().encode(transaction))
        .messageBytes
    )
  );
  return Array.from(
    instructions as readonly { programAddress: Address }[],
    (one) => one.programAddress
  );
}

/** No token account of `mint` at `wallet`'s associated address any more. */
async function clearTokenAccount(wallet: Address, mint: Address = MINT) {
  chain.accounts.delete(await ataOf(wallet, mint));
}

/** `wallet`'s token account of `mint` at its associated address, held by `holder`, with a delegate or a close authority where asked. */
async function writeTokenAccount(
  wallet: Address,
  options: {
    holder?: Address;
    delegate?: Address;
    closeAuthority?: Address;
    mint?: Address;
  } = {}
) {
  const mint = options.mint ?? MINT;
  chain.set({
    address: await ataOf(wallet, mint),
    owner: TOKEN_PROGRAM_ADDRESS,
    lamports: rentFor(165),
    executable: false,
    data: Uint8Array.from(
      getTokenEncoder().encode({
        mint,
        owner: options.holder ?? wallet,
        amount: 0n,
        delegate: options.delegate ? some(options.delegate) : none(),
        state: AccountState.Initialized,
        isNative: none(),
        delegatedAmount: options.delegate ? 5n : 0n,
        closeAuthority: options.closeAuthority
          ? some(options.closeAuthority)
          : none(),
      })
    ),
  });
}

describe("a deposit whose token account was handed to another wallet (round 2 of H-11)", () => {
  test("prepare leaves the creation out where the account is there, handed away or not: the deposit goes, and its payout keeps the tokens waiting (R-H-04-V1)", async () => {
    await writeTokenAccount(buyer.address, { holder: other.address });
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      deps()
    );
    expect(programsOf(transaction)).toEqual([
      ED25519_PROGRAM_ADDRESS,
      BENCH_PROGRAM_ADDRESS,
    ]);
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          await signAs(transaction, buyer),
          deps()
        )
      ).action
    ).toBe("deposit");
    // Where there is none, the deposit opens it, paid by the member's wallet.
    await clearTokenAccount(buyer.address);
    const opened = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      deps()
    );
    expect(programsOf(opened.transaction)).toEqual([
      ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
      ED25519_PROGRAM_ADDRESS,
      BENCH_PROGRAM_ADDRESS,
    ]);
  });

  test("an account of the member's with a delegate or a close authority still takes a deposit: the payout parks its tokens", async () => {
    for (const permission of [
      { delegate: stranger.address },
      { closeAuthority: stranger.address },
    ]) {
      await writeTokenAccount(buyer.address, permission);
      const { transaction } = await prepareTrustedSaleTransaction(
        buyerMember(),
        depositOf(2_000_000n),
        deps()
      );
      expect(
        (
          await relayTrustedSaleTransaction(
            buyerMember(),
            await signAs(transaction, buyer),
            deps()
          )
        ).action
      ).toBe("deposit");
    }
    // The member's own account, open already: the same.
    await writeTokenAccount(buyer.address);
    expect(
      (
        await prepareTrustedSaleTransaction(
          buyerMember(),
          depositOf(2_000_000n),
          deps()
        )
      ).transaction
    ).toBeString();
  });

  test("handed away after it was prepared: the relay refuses it before the simulation", async () => {
    const signed = await signAs(await preparedDeposit(), buyer);
    await writeTokenAccount(buyer.address, { holder: other.address });
    const error = await refused(
      relayTrustedSaleTransaction(buyerMember(), signed, deps()),
      "token_account_handed_away"
    );
    expect(error.status).toBe(409);
    expect([
      payer.signed.length,
      rpc.simulations.length,
      rpc.sends.length,
    ]).toEqual([0, 0, 0]);
  });
});

describe("relay: a deposit opens the member's own token account, paid by their wallet (the second review's H-11)", () => {
  /** The buyer's deposit with `creation` in its first place (null: none), signed by the buyer. */
  async function withCreation(creation: Instruction | null) {
    return signAs(compile(await depositInstructions({ creation })), buyer);
  }
  async function refusedBeforeSigning(wire: string, message: RegExp) {
    const error = await refused(
      relayTrustedSaleTransaction(buyerMember(), wire, deps()),
      "bad_transaction"
    );
    expect(error.status).toBe(400);
    expect(error.message).toMatch(message);
    expect(payer.signed).toHaveLength(0);
    expect(rpc.simulations).toHaveLength(0);
  }

  test("prepare's deposit relays: the creation of the buyer's own account of this token, by the buyer", async () => {
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(await preparedDeposit(), buyer),
      deps()
    );
    expect(result.action).toBe("deposit");
    expect(rpc.sends).toHaveLength(1);
    // Built by hand the same way: taken too.
    rpc = fakeRpc();
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          await withCreation(await tokenAccountCreation(buyer.address)),
          deps()
        )
      ).action
    ).toBe("deposit");
  });

  test("without the creation it is taken, where the account is there (R-H-04-V1); with it anywhere but first, or twice: refused, nothing signed or simulated", async () => {
    await writeTokenAccount(buyer.address);
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          await withCreation(null),
          deps()
        )
      ).action
    ).toBe("deposit");
    rpc = fakeRpc();
    payer.signed.length = 0;
    const [creation, check, presale] = await depositInstructions();
    // The approval must stay directly before presale_deposit.
    await refusedBeforeSigning(
      await signAs(compile([check, creation, presale]), buyer),
      /Ed25519 approval check/
    );
    // Twice is one instruction too many.
    await refusedBeforeSigning(
      await signAs(compile([creation, creation, check, presale]), buyer),
      /exactly the approval check and presale_deposit/
    );
  });

  test("a creation paid by Bench's payer, for another wallet or another token, or of an address that isn't the member's associated account: refused", async () => {
    const otherAta = await ataOf(other.address);
    const cases: Array<[string, Instruction]> = [
      // The rent H-11 is about: Bench's payer pays a depositor's account.
      [
        "paid by Bench's payer",
        await tokenAccountCreation(buyer.address, MINT, payer.address),
      ],
      // The buyer's SOL for someone else's account.
      [
        "another member's account",
        await tokenAccountCreation(other.address, MINT, buyer.address),
      ],
      [
        "the buyer's account of another token",
        await tokenAccountCreation(buyer.address, MINT2),
      ],
      [
        "another address in the account's place",
        {
          ...(await tokenAccountCreation(buyer.address)),
          accounts: (await tokenAccountCreation(buyer.address)).accounts!.map(
            (meta, i) => (i === 1 ? { ...meta, address: otherAta } : meta)
          ),
        },
      ],
    ];
    for (const [why, creation] of cases) {
      const error = await refused(
        relayTrustedSaleTransaction(
          buyerMember(),
          await withCreation(creation),
          deps()
        ),
        "bad_transaction"
      );
      expect([why, error.message]).toEqual([
        why,
        expect.stringMatching(/token account|accounts a trusted-sale/),
      ]);
    }
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
  });

  test("another instruction of the associated token program, another program, or the classic creation: refused", async () => {
    const right = await tokenAccountCreation(buyer.address);
    const cases: Instruction[] = [
      // Create (0), which fails where the account exists: not what prepare builds.
      { ...right, data: new Uint8Array([0]) },
      { ...right, data: new Uint8Array([1, 0]) },
      { ...right, data: new Uint8Array() },
      // RecoverNested (2).
      { ...right, data: new Uint8Array([2]) },
      // Token-2022 as the token program: another address, and no Bench mint's.
      {
        ...right,
        accounts: right.accounts!.map((meta, i) =>
          i === 5
            ? {
                ...meta,
                address:
                  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" as Address,
              }
            : meta
        ),
      },
      // Another program where the creation goes.
      { ...right, programAddress: TOKEN_PROGRAM_ADDRESS },
      // The System Program's transfer of the buyer's SOL.
      {
        programAddress: SYSTEM,
        accounts: [
          { address: buyer.address, role: AccountRole.WRITABLE_SIGNER },
          { address: payer.address, role: AccountRole.WRITABLE },
        ],
        data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
      },
      // One account short.
      { ...right, accounts: right.accounts!.slice(0, 5) },
    ];
    for (const creation of cases)
      await refused(
        relayTrustedSaleTransaction(
          buyerMember(),
          await withCreation(creation),
          deps()
        ),
        "bad_transaction"
      );
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
  });

  test("the account read-only in the message: the creation couldn't write it, refused", async () => {
    const right = await tokenAccountCreation(buyer.address);
    await refusedBeforeSigning(
      await withCreation({
        ...right,
        accounts: right.accounts!.map((meta, i) =>
          i === 1 ? { ...meta, role: AccountRole.READONLY } : meta
        ),
      }),
      /write the account/
    );
  });

  test("a withdrawal names none of the creation's accounts: the token programs, the mint or the member's token account beside it are refused", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    const [withdraw] = messageOf(transaction).message.instructions;
    for (const extra of [
      ASSOCIATED_TOKEN_PROGRAM_ADDRESS,
      TOKEN_PROGRAM_ADDRESS,
      MINT,
      await ataOf(buyer.address),
    ]) {
      const named: Instruction = {
        ...withdraw,
        accounts: [
          ...withdraw.accounts!,
          { address: extra, role: AccountRole.READONLY },
        ],
      };
      await refusedBeforeSigning(
        await signAs(
          compile([named], {
            config: {
              computeUnitLimit: WITHDRAW_COMPUTE_UNIT_LIMIT,
              loadedAccountsDataSizeLimit:
                TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
            },
          }),
          buyer
        ),
        /unexpected accounts/
      );
    }
    // Named in the message alone, by no instruction: refused too.
    const parsed = parseV1(
      Uint8Array.from(getBase64Encoder().encode(transaction))
    );
    if (!parsed.ok) throw new Error(parsed.why);
    for (const extra of [ASSOCIATED_TOKEN_PROGRAM_ADDRESS, MINT]) {
      const tx = parsed.tx;
      const wire = getBase64Decoder().decode(
        encodeV1({
          ...tx,
          accounts: [
            ...tx.accounts,
            Uint8Array.from(getAddressEncoder().encode(extra)),
          ],
          header: {
            ...tx.header,
            readonlyNonSigners: tx.header.readonlyNonSigners + 1,
          },
        })
      );
      await refusedBeforeSigning(
        await signAs(wire, buyer),
        /accounts a Trusted Sale transaction doesn't use/
      );
    }
  });

  test("a mint or token account writable, or the token programs named elsewhere: refused as accounts a deposit doesn't use", async () => {
    const right = await tokenAccountCreation(buyer.address);
    // The mint writable.
    await refusedBeforeSigning(
      await withCreation({
        ...right,
        accounts: right.accounts!.map((meta, i) =>
          i === 3 ? { ...meta, role: AccountRole.WRITABLE } : meta
        ),
      }),
      /may be writable/
    );
    // The other member's token account named on the side, writable.
    const [creation, check, presale] = await depositInstructions();
    const extra: Instruction = {
      ...presale,
      accounts: [
        ...presale.accounts!,
        { address: await ataOf(other.address), role: AccountRole.WRITABLE },
      ],
    };
    await refusedBeforeSigning(
      await signAs(compile([creation, check, extra]), buyer),
      /unexpected accounts|accounts a trusted-sale/
    );
  });
});

// ---------------------------------------------------------------- what the checks hadn't been tried with (step 10)

describe("relay: the cases step 10's fuzzing added", () => {
  /** `wire` rewritten by `edit` (testing/v1-wire.ts reads and writes it), then signed by the buyer. */
  async function rewritten(wire: string, edit: (tx: V1) => V1) {
    const parsed = parseV1(Uint8Array.from(getBase64Encoder().encode(wire)));
    if (!parsed.ok) throw new Error(parsed.why);
    return signAs(getBase64Decoder().decode(encodeV1(edit(parsed.tx))), buyer);
  }
  const relay = (wire: string) =>
    relayTrustedSaleTransaction(buyerMember(), wire, deps());
  async function refusedBeforeSigning(wire: string, message: RegExp) {
    const error = await refused(relay(wire), "bad_transaction");
    expect(error.status).toBe(400);
    expect(error.message).toMatch(message);
    expect(payer.signed).toHaveLength(0);
    expect(rpc.simulations).toHaveLength(0);
  }
  const deposit = async () => compile(await depositInstructions());
  async function withdrawal() {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    return transaction;
  }
  /** Index of `address` among the static accounts. */
  const indexOf = (tx: V1, address: Address) =>
    tx.accounts.findIndex(
      (bytes) => getAddressDecoder().decode(bytes) === address
    );

  test("another version: legacy or version 0", async () => {
    const instructions = await depositInstructions();
    for (const version of ["legacy", 0] as const) {
      const message = pipe(
        createTransactionMessage({ version }),
        (m) =>
          setTransactionMessageFeePayerSigner(
            createNoopSigner(payer.address),
            m
          ),
        (m) =>
          setTransactionMessageLifetimeUsingBlockhash(
            {
              blockhash: testBlockhash(2) as Blockhash,
              lastValidBlockHeight: 1_000n,
            },
            m
          ),
        (m) => appendTransactionMessageInstructions(instructions, m)
      );
      await refusedBeforeSigning(
        await signAs(
          getBase64EncodedWireTransaction(compileTransaction(message)),
          buyer
        ),
        /version 1/
      );
    }
  });

  test("a larger heap, or any priority fee: Bench pays the fee, and its pages set none", async () => {
    const instructions = await depositInstructions();
    const budget = {
      computeUnitLimit: DEPOSIT_COMPUTE_UNIT_LIMIT,
      loadedAccountsDataSizeLimit: TRUSTED_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
    };
    await refusedBeforeSigning(
      await signAs(
        compile(instructions, { config: { ...budget, heapSize: 64 * 1024 } }),
        buyer
      ),
      /heap/
    );
    for (const priorityFeeLamports of [0n, 1n, 20_000n, 20_001n]) {
      await refusedBeforeSigning(
        await signAs(
          compile(instructions, {
            config: { ...budget, priorityFeeLamports },
          }),
          buyer
        ),
        /priority fee/
      );
    }
    const without = await relay(
      await signAs(compile(instructions, { config: budget }), buyer)
    );
    expect(without.action).toBe("deposit");
  });

  test("config mask bits no setting has", async () => {
    for (const bit of [5, 20, 31])
      await refusedBeforeSigning(
        await rewritten(await deposit(), (tx) => ({
          ...tx,
          configMask: (tx.configMask | (1 << bit)) >>> 0,
        })),
        /bits no setting has/
      );
    await refusedBeforeSigning(
      await rewritten(await withdrawal(), (tx) => ({
        ...tx,
        configMask: (tx.configMask | (1 << 9)) >>> 0,
      })),
      /bits no setting has/
    );
  });

  test("half a priority fee: one of the fee's two mask bits, with 0, 4 or 8 value bytes (the second review's T3), in a deposit and a take-back", async () => {
    for (const variant of LONE_FEE_BIT_VARIANTS) {
      await refusedBeforeSigning(
        await rewritten(await deposit(), (tx) => withLoneFeeBit(tx, variant)),
        /half a priority fee/
      );
      await refusedBeforeSigning(
        await rewritten(await withdrawal(), (tx) =>
          withLoneFeeBit(tx, variant)
        ),
        /half a priority fee/
      );
    }
  });

  test("an extra signer: another wallet signing too", async () => {
    const instructions = await depositInstructions();
    const [creation, check, presale] = instructions;
    const extra: Instruction = {
      ...presale,
      accounts: [
        ...presale.accounts!,
        { address: other.address, role: AccountRole.READONLY_SIGNER },
      ],
    };
    const error = await refused(
      relay(
        await signAs(
          await signAs(compile([creation, check, extra]), buyer),
          other
        )
      ),
      "bad_transaction"
    );
    expect(error.message).toMatch(/accounts|signers/);
    expect(payer.signed).toHaveLength(0);
  });

  test("roles: the global settings or the instructions sysvar writable, the sale's vault read-only, the depositor not signing", async () => {
    const [creation, check, presale] = await depositInstructions();
    const roles: Array<[number, AccountRole, RegExp]> = [
      [2, AccountRole.WRITABLE, /writable/],
      [6, AccountRole.WRITABLE, /writable/],
      // The creation of the depositor's token account, which their wallet
      // pays, is refused first.
      [0, AccountRole.WRITABLE, /signers|paid by your wallet/],
    ];
    for (const [slot, role, message] of roles) {
      const changed: Instruction = {
        ...presale,
        accounts: presale.accounts!.map((meta, i) =>
          i === slot ? { address: meta.address, role } : meta
        ),
      };
      // The depositor's slot not signing: their creation can't sign either.
      const ownCreation: Instruction =
        slot === 0
          ? {
              ...creation,
              accounts: creation.accounts!.map((meta) =>
                meta.address === buyer.address ? { ...meta, role } : meta
              ),
            }
          : creation;
      const wire = compile([ownCreation, check, changed]);
      const signed = slot === 0 ? wire : await signAs(wire, buyer);
      await refusedBeforeSigning(signed, message);
    }
    // A read-only sale vault only fails in the program: the relay's statement
    // pins what may be writable, not what must be.
    const readonlyVault: Instruction = {
      ...presale,
      accounts: presale.accounts!.map((meta, i) =>
        i === 4 ? { address: meta.address, role: AccountRole.READONLY } : meta
      ),
    };
    expect(
      (
        await relay(
          await signAs(compile([creation, check, readonlyVault]), buyer)
        )
      ).action
    ).toBe("deposit");
  });

  test("bytes appended to the wire, and trailing bytes in the deposit's or the withdrawal's data", async () => {
    const signed = await signAs(await deposit(), buyer);
    const appended = getBase64Decoder().decode(
      Uint8Array.from([...getBase64Encoder().encode(signed), 0, 1, 2])
    );
    await refusedBeforeSigning(appended, /unexpected bytes/);
    const withData = (extra: number[]) => (tx: V1) => ({
      ...tx,
      instructions: tx.instructions.map((ix, i) =>
        i === tx.instructions.length - 1
          ? { ...ix, data: Uint8Array.from([...ix.data, ...extra]) }
          : ix
      ),
    });
    await refusedBeforeSigning(
      await rewritten(await deposit(), withData([0])),
      /data can't be read/
    );
    await refusedBeforeSigning(
      await rewritten(await withdrawal(), withData([7, 7])),
      /data can't be read/
    );
  });

  test("each account of a deposit and of a withdrawal, repointed to each other account of the message", async () => {
    // Every position of every instruction, not a random few: a check that
    // skips one position must be noticed whatever the seed. Any refusal
    // will do (a depositor's slot is refused as not the member's own
    // wallet), as long as nothing was signed or simulated.
    const refusedAtAll = async (wire: string) => {
      let error: unknown;
      try {
        await relay(wire);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(TrustedSaleError);
      expect((error as TrustedSaleError).status).toBeLessThan(500);
      expect(payer.signed).toHaveLength(0);
      expect(rpc.simulations).toHaveLength(0);
    };
    for (const wire of [await deposit(), await withdrawal()]) {
      const parsed = parseV1(Uint8Array.from(getBase64Encoder().encode(wire)));
      if (!parsed.ok) throw new Error(parsed.why);
      let tried = 0;
      for (const [i, instruction] of parsed.tx.instructions.entries())
        for (const slot of instruction.accounts.keys())
          for (const to of parsed.tx.accounts.keys()) {
            if (instruction.accounts[slot] === to) continue;
            await refusedAtAll(
              await rewritten(wire, (tx) => ({
                ...tx,
                instructions: tx.instructions.map((one, j) =>
                  j === i
                    ? {
                        ...one,
                        accounts: one.accounts.map((account, k) =>
                          k === slot ? to : account
                        ),
                      }
                    : one
                ),
              }))
            );
            tried += 1;
          }
      expect(tried).toBeGreaterThan(20);
    }
  });

  test("another sale's vault, another depositor's ticket, another global", async () => {
    const [creation, check, presale] = await depositInstructions();
    const [vault2] = await findSaleVaultPda({ mint: MINT2 });
    const [fakeGlobal] = await getProgramDerivedAddress({
      programAddress: BENCH_PROGRAM_ADDRESS,
      seeds: [new TextEncoder().encode("not-global")],
    });
    for (const [slot, address] of [
      [4, vault2],
      [5, await findTicketAddress(MINT, other.address)],
      [2, fakeGlobal],
    ] as const) {
      const changed: Instruction = {
        ...presale,
        accounts: presale.accounts!.map((meta, i) =>
          i === slot ? { address, role: meta.role } : meta
        ),
      };
      await refusedBeforeSigning(
        await signAs(compile([creation, check, changed]), buyer),
        /unexpected accounts/
      );
    }
  });

  test("an index past the accounts, in a deposit or a withdrawal: 400, not a crash the route answers 502", async () => {
    const past = (tx: V1): V1 => ({
      ...tx,
      instructions: tx.instructions.map((ix, i) =>
        i === tx.instructions.length - 1
          ? {
              ...ix,
              accounts: [...ix.accounts.slice(0, -1), tx.accounts.length + 1],
            }
          : ix
      ),
    });
    await refusedBeforeSigning(
      await rewritten(await deposit(), past),
      /doesn't have/
    );
    await refusedBeforeSigning(
      await rewritten(await withdrawal(), past),
      /doesn't have/
    );
  });

  test("an account named twice, the copy unused", async () => {
    const twice = (tx: V1): V1 => ({
      ...tx,
      accounts: [
        ...tx.accounts,
        tx.accounts[indexOf(tx, BENCH_PROGRAM_ADDRESS)],
      ],
      header: {
        ...tx.header,
        readonlyNonSigners: tx.header.readonlyNonSigners + 1,
      },
    });
    await refusedBeforeSigning(
      await rewritten(await deposit(), twice),
      /twice/
    );
    await refusedBeforeSigning(
      await rewritten(await withdrawal(), twice),
      /twice/
    );
  });

  test("the approval check's data with padding, or laid out in another order: taken, as the program takes any layout", async () => {
    const [creation, check, presale] = await depositInstructions();
    const data = check.data!;
    // [header][key 32][signature 64][message 153] → [header][gap][message][gap][signature][gap][key]
    const key = data.slice(16, 48);
    const signature = data.slice(48, 112);
    const message = data.slice(112, 265);
    const gap = new Uint8Array(5).fill(9);
    const relaid = Uint8Array.from([
      ...data.slice(0, 16),
      ...gap,
      ...message,
      ...gap,
      ...signature,
      ...gap,
      ...key,
      ...gap,
    ]);
    const view = new DataView(relaid.buffer);
    view.setUint16(10, 16 + 5, true);
    view.setUint16(2, 16 + 5 + 153 + 5, true);
    view.setUint16(6, 16 + 5 + 153 + 5 + 64 + 5, true);
    const padded = Uint8Array.from([...data, 1, 2, 3]);
    for (const changed of [relaid, padded]) {
      rpc = fakeRpc();
      const result = await relay(
        await signAs(
          compile([creation, { ...check, data: changed }, presale]),
          buyer
        )
      );
      expect(result.action).toBe("deposit");
    }
  });
});

// ---------------------------------------------------------------- each order's trust level (step 15)

describe("each order's trust level, hidden behind its seal (step 15)", () => {
  /** The approval in a prepared deposit, as its terms. */
  function approvalTermsOf(wire: string) {
    const [, check] = messageOf(wire).message.instructions;
    return readApprovalMessage(readApprovalInstruction(check.data!)!.message)!;
  }
  const amountOf = (wire: string) =>
    getPresaleDepositInstructionDataDecoder().decode(
      messageOf(wire).message.instructions[2].data!
    ).amount;

  /** An Ed25519 check in approvalInstruction's layout, for a message of any length. */
  function checkOf(
    message: Uint8Array,
    signature: Uint8Array,
    signer: Address
  ) {
    const data = new Uint8Array(16 + 32 + 64 + message.length);
    const view = new DataView(data.buffer);
    data[0] = 1;
    for (const [at, value] of [
      [2, 48],
      [4, 0xffff],
      [6, 16],
      [8, 0xffff],
      [10, 112],
      [12, message.length],
      [14, 0xffff],
    ])
      view.setUint16(at, value, true);
    data.set(getAddressEncoder().encode(signer), 16);
    data.set(signature, 48);
    data.set(message, 112);
    return { programAddress: ED25519_PROGRAM_ADDRESS, data };
  }

  test("prepare keeps the store's check value and the order's level under the seal it signs, before it signs (the second review's H-18)", async () => {
    const events: string[] = [];
    const recording = deps({
      trustLevels: {
        writeCheck: async (benchPayer) => {
          events.push("check");
          await levels.writeCheck(benchPayer);
        },
        store: async (order) => {
          events.push("store");
          await levels.store(order);
        },
        own: (query) => levels.own(query),
      },
      approvalKey: async () => ({
        address: approvalKey.address,
        sign: (message) => (events.push("sign"), approvalKey.sign(message)),
      }),
    });
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      recording
    );
    expect(events).toEqual(["check", "store", "sign"]);
    // The check value for bench_payer's chain opens with this server's key.
    expect(await levels.readCheck(payer.address)).toBe("ok");
    const seal = approvalTermsOf(transaction).seal;
    expect(seal).toEqual(await sealOf(MINT, buyer.address, LEVEL, SECRET));
    expect(await levels.forSeals(MINT, [seal])).toEqual(
      new Map([[toHex(seal), { level: LEVEL, secret: SECRET }]])
    );
  });

  test("a deposit's prepare sets off the pruning of the sale's unused levels, once it is built; a take-back's or a refused one's doesn't (the second review's H-20)", async () => {
    const pruned: Address[] = [];
    const pruning = deps({ pruneLevels: (mint) => void pruned.push(mint) });
    await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      pruning
    );
    expect(pruned).toEqual([MINT]);
    // A take-back: nothing is stored, nothing pruned.
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      pruning
    );
    // A deposit refused before it is built.
    await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      deps({
        pruneLevels: (mint) => void pruned.push(mint),
        rpc: {
          ...rpc,
          latestBlockhash: () => Promise.reject(new Error("down")),
        },
      })
    ).catch(() => null);
    expect(pruned).toEqual([MINT]);
  });

  test("a store that fails signs nothing: no approval exists, and the prepare fails as the database did", async () => {
    const error = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n),
      deps({
        trustLevels: {
          store: () => Promise.reject(new Error("the database is down")),
          own: (query) => levels.own(query),
        },
      })
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(TrustedSaleError);
    expect(approvalKey.signed).toHaveLength(0);
    expect(payer.signed).toHaveLength(0);
  });

  test("No limit: the largest u64, sealed and stored as such", async () => {
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n, MINT, { level: NO_LIMIT, typed: null }),
      deps()
    );
    const seal = approvalTermsOf(transaction).seal;
    expect(seal).toEqual(await sealOf(MINT, buyer.address, NO_LIMIT, SECRET));
    expect(
      await levels.own({ mint: MINT, seal, wallet: buyer.address })
    ).toEqual({ level: NO_LIMIT, typed: null });
    // And it relays.
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(transaction, buyer),
      deps()
    );
    expect(result.action).toBe("deposit");
  });

  test("a level under 0.001 SOL is refused before anything is stored or signed", async () => {
    for (const level of [0n, 1n, MIN_LEVEL_LAMPORTS - 1n]) {
      const error = await refused(
        prepareTrustedSaleTransaction(
          buyerMember(),
          depositOf(2_000_000n, MINT, { level }),
          deps()
        ),
        "level_below_minimum"
      );
      expect(error.status).toBe(400);
    }
    // At the minimum it is taken.
    await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n, MINT, { level: MIN_LEVEL_LAMPORTS }),
      deps()
    );
    expect(approvalKey.signed).toHaveLength(1);
    expect(
      [...levels.rows.values()].filter((row) => row.mint === MINT)
    ).toHaveLength(1);
  });

  test("the secret must be 32 bytes, and what was typed an amount the level field takes: refused before anything is read", async () => {
    for (const order of [
      { level: undefined as unknown as bigint },
      { level: 5 as unknown as bigint },
      { secret: new Uint8Array(31) },
      { secret: new Uint8Array(33) },
      { secret: toHex(SECRET) as unknown as Uint8Array },
      { typed: { text: "1,500", unit: "usd" as const } },
      { typed: { text: "5", unit: "eur" as "usd" } },
      { typed: { text: "", unit: "usd" as const } },
    ])
      await refused(
        prepareTrustedSaleTransaction(
          buyerMember(),
          depositOf(2_000_000n, MINT, order),
          deps()
        ),
        "bad_request"
      );
    expect(chain.reads).toEqual([]);
    expect(levels.rows.size).toBe(0);
    expect(approvalKey.signed).toHaveLength(0);
    // What was typed is kept without the spaces around it.
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(2_000_000n, MINT, { typed: { text: " 6000 ", unit: "usd" } }),
      deps()
    );
    expect(
      await levels.own({
        mint: MINT,
        seal: approvalTermsOf(transaction).seal,
        wallet: buyer.address,
      })
    ).toEqual({ level: LEVEL, typed: { text: "6000", unit: "usd" } });
  });

  test("a level change of 0 SOL: prepared and relayed while the member's ticket holds SOL, with the new level's seal", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const newLevel = 25_000_000_000n;
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(0n, MINT, { level: newLevel }),
      deps()
    );
    expect(amountOf(transaction)).toBe(0n);
    const terms = approvalTermsOf(transaction);
    expect(terms.seal).toEqual(
      await sealOf(MINT, buyer.address, newLevel, SECRET)
    );
    // Later than the ticket's last approval, as for any deposit.
    expect(terms.expiresAt).toBe(NOW + 600n);
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(transaction, buyer),
      deps()
    );
    expect(result.action).toBe("deposit");
    expect(rpc.sends).toHaveLength(1);
  });

  test("a level change of 0 SOL without SOL in the ticket: refused at prepare, and at the relay, with nothing stored, signed or sent", async () => {
    await refused(
      prepareTrustedSaleTransaction(buyerMember(), depositOf(0n), deps()),
      "no_ticket"
    );
    await writeTicket(buyer.address, 0n, NOW + 100n);
    const error = await refused(
      prepareTrustedSaleTransaction(buyerMember(), depositOf(0n), deps()),
      "no_ticket"
    );
    expect(error.status).toBe(404);
    expect(levels.rows.size).toBe(0);
    expect(approvalKey.signed).toHaveLength(0);
    // Built by hand: the relay asks the ticket again.
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(compile(await depositInstructions({ amount: 0n })), buyer),
        deps()
      ),
      "no_ticket"
    );
    // A ticket emptied after the change was prepared: refused too.
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const prepared = await signAs(
      (
        await prepareTrustedSaleTransaction(
          buyerMember(),
          depositOf(0n),
          deps()
        )
      ).transaction,
      buyer
    );
    await writeTicket(buyer.address, 0n, NOW + 600n);
    await refused(
      relayTrustedSaleTransaction(buyerMember(), prepared, deps()),
      "no_ticket"
    );
    expect([
      payer.signed.length,
      rpc.simulations.length,
      rpc.sends.length,
    ]).toEqual([0, 0, 0]);
  });

  test("H-15: level changes (0 SOL) have a tighter limit of their own at the relay; deposits of SOL don't count against it", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const asked: string[] = [];
    const limited = deps({
      allowReseal: (id) => (asked.push(id), false),
    });
    const levelChange = await signAs(
      (
        await prepareTrustedSaleTransaction(
          buyerMember(),
          depositOf(0n),
          limited
        )
      ).transaction,
      buyer
    );
    const error = await refused(
      relayTrustedSaleTransaction(buyerMember(), levelChange, limited),
      "rate_limited"
    );
    expect(error.message).toContain("level changes");
    expect(asked).toEqual([BUYER_ID]);
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
    // A deposit of SOL isn't asked about it.
    asked.length = 0;
    const result = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(await preparedDeposit(), buyer),
      limited
    );
    expect(result.action).toBe("deposit");
    expect(asked).toEqual([]);
  });

  test("the relay sends only a deposit whose seal Bench holds: one it never stored is refused before anything is signed or simulated", async () => {
    const error = await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(
          compile(await depositInstructions({ held: false })),
          buyer
        ),
        deps()
      ),
      "bad_transaction"
    );
    expect(error.status).toBe(400);
    expect(error.message).toContain("doesn't hold");
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
    // The same deposit, once Bench holds its level, goes through.
    const held = await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(compile(await depositInstructions()), buyer),
      deps()
    );
    expect(held.action).toBe("deposit");
  });

  test("nor one whose seal Bench holds for another member's order, or for the member's order in another sale", async () => {
    // The other member's order in this sale, its seal in the buyer's approval.
    const theirs = await sealOf(MINT, other.address, LEVEL, SECRET);
    await levels.store({
      mint: MINT,
      seal: theirs,
      level: LEVEL,
      secret: SECRET,
      typed: null,
    });
    // The buyer's own order, held for the other token.
    const elsewhere = await sealOf(MINT2, buyer.address, LEVEL, SECRET);
    await levels.store({
      mint: MINT2,
      seal: elsewhere,
      level: LEVEL,
      secret: SECRET,
      typed: null,
    });
    for (const seal of [theirs, elsewhere]) {
      const approval = await signApproval(
        { wallet: buyer.address, mint: MINT, expiresAt: NOW + 600n, seal },
        approvalKey
      );
      const [creation, , presale] = await depositInstructions({ held: false });
      const error = await refused(
        relayTrustedSaleTransaction(
          buyerMember(),
          await signAs(
            compile([creation, approvalInstruction(approval), presale]),
            buyer
          ),
          deps()
        ),
        "bad_transaction"
      );
      expect(error.message).toContain("doesn't hold");
    }
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
  });

  test("a stored seal whose row no longer opens is refused at the relay", async () => {
    const instructions = await depositInstructions();
    const [seal] = [...levels.rows.keys()];
    const row = levels.rows.get(seal)!;
    const [version, iv, tag, body] = row.levelCiphertext.split(".");
    const flipped = Buffer.from(body, "base64url");
    flipped[0] ^= 1;
    levels.rows.set(seal, {
      ...row,
      levelCiphertext: [version, iv, tag, flipped.toString("base64url")].join(
        "."
      ),
    });
    await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(compile(instructions), buyer),
        deps()
      ),
      "bad_transaction"
    );
    expect(payer.signed).toHaveLength(0);
  });

  test("an approval naming no order's seal, all zero, all 0xFF or tokens waiting, is refused even with Bench's own signature", async () => {
    const [creation, , presale] = await depositInstructions({ held: false });
    for (const seal of [
      new Uint8Array(32),
      new Uint8Array(32).fill(0xff),
      // The state a payout leaves where tokens wait (H-04): the program
      // refuses it in a deposit (BadSeal).
      tokensWaitingSeal(2_687_000_000n),
      new Uint8Array(32).fill(0xfe),
    ]) {
      const message = approvalMessage({
        wallet: buyer.address,
        mint: MINT,
        expiresAt: NOW + 600n,
        seal,
      });
      const check = checkOf(
        message,
        await approvalKey.sign(message),
        approvalKey.address
      );
      const error = await refused(
        relayTrustedSaleTransaction(
          buyerMember(),
          await signAs(compile([creation, check, presale]), buyer),
          deps()
        ),
        "bad_transaction"
      );
      expect(error.message).toContain("no order's seal");
    }
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
  });

  test("a version 1 approval, signed with Bench's own key, is refused", async () => {
    const [creation, , presale] = await depositInstructions({ held: false });
    const encoder = getAddressEncoder();
    const v1 = new Uint8Array(121);
    v1.set(new TextEncoder().encode("bench-approval-v1"), 0);
    v1.set(encoder.encode(BENCH_PROGRAM_ADDRESS), 17);
    v1.set(encoder.encode(buyer.address), 49);
    v1.set(encoder.encode(MINT), 81);
    new DataView(v1.buffer).setBigInt64(113, NOW + 600n, true);
    const check = checkOf(v1, await approvalKey.sign(v1), approvalKey.address);
    const error = await refused(
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(compile([creation, check, presale]), buyer),
        deps()
      ),
      "bad_transaction"
    );
    expect(error.message).toContain("can't be read");
    expect([payer.signed.length, rpc.simulations.length]).toEqual([0, 0]);
  });
});

// ---------------------------------------------------------------- the verification round

/** The token state of `owner`'s token, with `change` written over it. */
async function patchSale(
  change: Partial<
    ReturnType<ReturnType<typeof getTokenStateDecoder>["decode"]>
  >,
  owner: Address = OWNER
) {
  const [at] = await findTokenStatePda({ owner });
  const account = chain.accounts.get(at)!;
  const state = getTokenStateDecoder().decode(account.data);
  chain.set({
    ...account,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({ ...state, ...change })
    ),
  });
}

/** The Clock sysvar as the chain has it, at `unixTimestamp`. */
function setChainClock(unixTimestamp: bigint) {
  const data = new Uint8Array(40);
  new DataView(data.buffer).setBigInt64(32, unixTimestamp, true);
  chain.set({
    address: "SysvarC1ock11111111111111111111111111111111" as Address,
    owner: "Sysvar1111111111111111111111111111111111111" as Address,
    lamports: 1n,
    executable: false,
    data,
  });
}

describe("the verification round: prepare and the deposit relay", () => {
  test("N-14: prepare reads the level store's check value: one that doesn't open with this server's key takes no deposit, nothing stored or signed", async () => {
    await levels.writeCheck(payer.address);
    const [checkRow] = [...levels.rows.values()];
    // Another key's sealed value in the check row.
    const other = createMemoryTrustLevels();
    await other.writeCheck(addressOf(99));
    checkRow.levelCiphertext = [...other.rows.values()][0].levelCiphertext;
    const rows = levels.rows.size;
    await refused(
      prepareTrustedSaleTransaction(
        buyerMember(),
        depositOf(MIN_DEPOSIT_LAMPORTS),
        deps()
      ),
      "approval_unavailable"
    );
    expect(levels.rows.size).toBe(rows);
    expect(TRUSTED_SALE_STATUS.approval_unavailable).toBe(503);
  });

  test("N03-X1: in a sale that reopened, a new order sealed with the secret of the member's order from before the reopening (published by that round's reveal) is refused, nothing stored; a new round's secret goes through", async () => {
    const reopenedAt = NOW - 3_600n;
    await patchSale({ reopenedAt });
    // The member's order from the round before: sealed with SECRET, its
    // last approval before the reopening.
    const ticket = await writeTicket(
      buyer.address,
      5_000_000n,
      reopenedAt - 1_000n
    );
    const oldSeal = await sealOf(MINT, buyer.address, LEVEL, SECRET);
    await levels.store({
      mint: MINT,
      seal: oldSeal,
      level: LEVEL,
      secret: SECRET,
      typed: null,
    });
    const account = chain.accounts.get(ticket)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getTicketEncoder().encode({
          ...getTicketDecoder().decode(account.data),
          seal: oldSeal,
        })
      ),
    });
    const rows = levels.rows.size;
    // The same secret, with the same level or another.
    for (const level of [LEVEL, LEVEL / 2n])
      await refused(
        prepareTrustedSaleTransaction(
          buyerMember(),
          depositOf(MIN_DEPOSIT_LAMPORTS, MINT, { level }),
          deps()
        ),
        "secret_published"
      );
    expect(levels.rows.size).toBe(rows);
    expect(TRUSTED_SALE_STATUS.secret_published).toBe(409);
    // The new round's secret: prepared as usual.
    const fresh = Uint8Array.from({ length: 32 }, (_, i) => 100 + i);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(MIN_DEPOSIT_LAMPORTS, MINT, { secret: fresh }),
      deps()
    );
    expect(transaction.length).toBeGreaterThan(0);
    // The same secret in a sale that never reopened is the round's own: taken.
    await patchSale({ reopenedAt: 0n });
    await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(MIN_DEPOSIT_LAMPORTS),
      deps()
    );
  });

  test("N03-X1: an order sealed after the reopening keeps its secret for a new deposit (the same round)", async () => {
    const reopenedAt = NOW - 3_600n;
    await patchSale({ reopenedAt });
    const ticket = await writeTicket(
      buyer.address,
      5_000_000n,
      reopenedAt + 600n
    );
    const seal = await sealOf(MINT, buyer.address, LEVEL, SECRET);
    await levels.store({
      mint: MINT,
      seal,
      level: LEVEL,
      secret: SECRET,
      typed: null,
    });
    const account = chain.accounts.get(ticket)!;
    chain.set({
      ...account,
      data: Uint8Array.from(
        getTicketEncoder().encode({
          ...getTicketDecoder().decode(account.data),
          seal,
        })
      ),
    });
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      depositOf(MIN_DEPOSIT_LAMPORTS),
      deps()
    );
    expect(transaction.length).toBeGreaterThan(0);
  });

  test("N-21: the relay refuses an approval with less than 30 seconds left, by this server's clock or the chain's, whichever is later; nothing simulated or sent", async () => {
    expect(DEPOSIT_EXPIRY_MARGIN).toBe(30n);
    const relay = async (expiresAt: bigint) =>
      relayTrustedSaleTransaction(
        buyerMember(),
        await signAs(
          compile(await depositInstructions({ terms: { expiresAt } })),
          buyer
        ),
        deps()
      );
    // The server's clock: 29 seconds left is too few.
    await refused(relay(NOW + 29n), "bad_transaction");
    // The chain's clock a minute ahead of the server's: 60 seconds left by
    // the server's is none by the chain's.
    setChainClock(NOW + 60n);
    await refused(relay(NOW + 60n), "bad_transaction");
    expect(rpc.simulations).toHaveLength(0);
    expect(rpc.sends).toHaveLength(0);
    // Enough left by both: relayed.
    const result = await relay(NOW + 120n);
    expect(result.action).toBe("deposit");
  });
});

describe("Bench's payer budget for deposits (the verification round's N-07)", () => {
  /** A budget that notes what it is asked and answers `verdict`. */
  function budget(verdict: "ok" | "over_day" | "over_member" | Error) {
    const asked: Array<[string, string, bigint]> = [];
    return {
      asked,
      payerBudget: {
        async reserve(kind: string, memberId: string, lamports: bigint) {
          asked.push([kind, memberId, lamports]);
          if (verdict instanceof Error) throw verdict;
          return verdict;
        },
      } as TrustedSaleDependencies["payerBudget"] & object,
    };
  }

  test("a deposit into a new ticket asks for the fee and the ticket's rent; into one that is there, for the fee", async () => {
    const first = budget("ok");
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          await signAs(await preparedDeposit(), buyer),
          deps({ payerBudget: first.payerBudget })
        )
      ).action
    ).toBe("deposit");
    expect(first.asked).toEqual([
      ["deposit", BUYER_ID, PAYER_COSTS.depositFee + PAYER_COSTS.ticketRent],
    ]);

    await writeTicket(buyer.address, 5_000_000n, NOW - 100n);
    rpc = fakeRpc();
    const again = budget("ok");
    await relayTrustedSaleTransaction(
      buyerMember(),
      await signAs(await preparedDeposit(), buyer),
      deps({ payerBudget: again.payerBudget })
    );
    expect(again.asked).toEqual([
      ["deposit", BUYER_ID, PAYER_COSTS.depositFee],
    ]);
  });

  test("past the budget, or one that can't be read: refused before Bench's payer signs, nothing sent, the approval left unused", async () => {
    for (const verdict of [
      "over_day",
      "over_member",
      new Error("connect ECONNREFUSED"),
    ] as const) {
      rpc = fakeRpc();
      payer.signed.length = 0;
      const signed = await signAs(await preparedDeposit(), buyer);
      const used: UsedApproval[] = [];
      const error = await refused(
        relayTrustedSaleTransaction(
          buyerMember(),
          signed,
          deps({
            payerBudget: budget(verdict).payerBudget,
            approvals: {
              use: (approval) => {
                used.push(approval);
                return true;
              },
            },
          })
        ),
        "over_budget"
      );
      expect(error.status).toBe(503);
      expect(error.message).toContain("You can still take a deposit back");
      expect([payer.signed.length, rpc.sends.length, used.length]).toEqual([
        0, 0, 0,
      ]);
    }
  });

  test("a take-back never asks the budget", async () => {
    await writeTicket(buyer.address, 5_000_000n, NOW + 100n);
    const { transaction } = await prepareTrustedSaleTransaction(
      buyerMember(),
      { action: "withdraw", mint: MINT },
      deps()
    );
    const never = budget(new Error("the budget was asked"));
    expect(
      (
        await relayTrustedSaleTransaction(
          buyerMember(),
          await signAs(transaction, buyer),
          deps({ payerBudget: never.payerBudget })
        )
      ).action
    ).toBe("withdraw");
    expect(never.asked).toEqual([]);
  });
});
