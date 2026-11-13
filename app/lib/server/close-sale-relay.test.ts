import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  getBase64Decoder,
  getBase64EncodedWireTransaction,
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  verifySignature,
  type Address,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import { checkPreparedClose } from "../close-sale/client";
import { encodeV1, parseV1, type V1 } from "../testing/v1-wire";
import {
  BENCH_PROGRAM_ADDRESS,
  CLOSE_LAPSE,
  REOPEN_WAIT,
  findGlobalPda,
  findPullKeysPda,
  findTokenStatePda,
  getCloseSaleInstruction,
  getGlobalDecoder,
  getGlobalEncoder,
  getPullKeysEncoder,
  getTokenStateDecoder,
  getTokenStateEncoder,
  SalePhase,
  type TokenStateArgs,
} from "../../generated/bench";
import type { MessageSigner } from "./bench-payer";
import {
  closeNonceAddresses,
  NONCE_ACCOUNT_SIZE,
  readNonceAccount,
  RECENT_BLOCKHASHES_SYSVAR_ADDRESS,
} from "./close-nonces";
import {
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  CloseSaleError,
  MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE,
  PREPARE_AGAIN_CODES,
  prepareCloseSale,
  relayCloseSale,
  resendPendingCloses,
  type CloseSaleAccounts,
  type CloseSaleDependencies,
  type CloseSaleMember,
  type CloseSaleRpc,
  type LaunchOutcome,
} from "./close-sale-relay";
import { effectivePhase, LAUNCH_MIN_PAYER_LAMPORTS } from "./launch-chain";
import {
  createMemoryPendingCloseStore,
  type PendingCloseStore,
} from "./pending-closes";
import {
  createFakeChain,
  deployPrograms,
  rentFor,
  testPayer,
  writeToken,
  type FakeChain,
} from "./test-token-chain";

/** A distinct, valid address from a seed byte (a stand-in that never signs). */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));

const SYSTEM = "11111111111111111111111111111111" as Address;
const NOW = 1_800_000_000n;
const MINT = addressOf(44);
const MINT2 = addressOf(46);
const URI = `https://arweave.net/${"A".repeat(43)}`;
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const SOL = 1_000_000_000n;
/** Nonce accounts the tests create: the pool's first three. */
const POOL_SIZE = 3;

type Wallet = MessageSigner;

async function wallet(): Promise<Wallet> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

const memberOf = (id: string): CloseSaleMember => ({ id });

// ---------------------------------------------------------------- the fake chain's accounts

let chain: FakeChain;
let payer: Awaited<ReturnType<typeof testPayer>>;
let owner: Wallet;
let other: Wallet;
let pool: Address[];
let pending: PendingCloseStore;
let rpc: FakeRpc;
let launches: Array<{ owner: Address; mint: Address }>;
let launchOutcome: () => Promise<LaunchOutcome>;
/** The fake clock, in milliseconds: sleeping moves it. */
let time: number;
let nonceCounter: number;

/** A fresh nonce value (32 bytes in base58, like a blockhash). */
function nextNonce(): Address {
  nonceCounter += 1;
  const bytes = new Uint8Array(32).fill(200);
  new DataView(bytes.buffer).setUint32(0, nonceCounter);
  return getAddressDecoder().decode(bytes);
}

function writeNonceAccount(
  address: Address,
  authority: Address,
  nonce: Address = nextNonce()
) {
  const data = new Uint8Array(NONCE_ACCOUNT_SIZE);
  const view = new DataView(data.buffer);
  view.setUint32(0, 1, true);
  view.setUint32(4, 1, true);
  data.set(getAddressEncoder().encode(authority), 8);
  data.set(getAddressEncoder().encode(nonce), 40);
  view.setBigUint64(72, 5_000n, true);
  chain.set({
    address,
    owner: SYSTEM,
    lamports: rentFor(NONCE_ACCOUNT_SIZE),
    executable: false,
    data,
  });
}

async function nonceOf(address: Address) {
  return (await readNonceAccount(chain.reader, address))?.nonce;
}

async function setLaunchesOpen(open: boolean) {
  const [address] = await findGlobalPda();
  const account = chain.accounts.get(address)!;
  chain.set({
    ...account,
    data: Uint8Array.from(
      getGlobalEncoder().encode({
        ...getGlobalDecoder().decode(account.data),
        launchesOpen: open,
      })
    ),
  });
}

/** Changes fields of `wallet`'s token state. */
async function setSale(wallet: Address, patch: Partial<TokenStateArgs>) {
  const [address] = await findTokenStatePda({ owner: wallet });
  const account = chain.accounts.get(address)!;
  chain.set({
    ...account,
    data: Uint8Array.from(
      getTokenStateEncoder().encode({
        ...getTokenStateDecoder().decode(account.data),
        ...patch,
      })
    ),
  });
}

async function saleOf(wallet: Address) {
  const [address] = await findTokenStatePda({ owner: wallet });
  return getTokenStateDecoder().decode(chain.accounts.get(address)!.data);
}

/** The pull keys of `wallet`, as the program writes them: one registered key. */
async function writePullKeys(wallet: Address, named: Address = wallet) {
  const [address, bump] = await findPullKeysPda({ owner: wallet });
  chain.set({
    address,
    owner: BENCH_PROGRAM_ADDRESS,
    lamports: rentFor(223),
    executable: false,
    data: Uint8Array.from(
      getPullKeysEncoder().encode({
        owner: named,
        keys: [
          new Uint8Array(33).fill(2),
          new Uint8Array(33),
          new Uint8Array(33),
          new Uint8Array(33),
        ],
        keyCount: 1,
        counter: 0n,
        recoveryKey: new Uint8Array(33),
        recoveryStartedAt: 0n,
        bump,
      })
    ),
  });
  return address;
}

function setBalance(address: Address, lamports: bigint) {
  chain.set({
    address,
    owner: SYSTEM,
    lamports,
    executable: false,
    data: new Uint8Array(0),
  });
}

// ---------------------------------------------------------------- the fake RPC

const decode = (wire: string): Transaction =>
  getTransactionDecoder().decode(getBase64Encoder().encode(wire));

function messageOf(wire: string) {
  const compiled = getCompiledTransactionMessageDecoder().decode(
    decode(wire).messageBytes
  );
  if (compiled.version !== 1) throw new Error("Expected a version 1 message");
  return { compiled, message: decompileTransactionMessage(compiled) };
}

/** What a close names: its nonce account and value, and its owner. */
function closeOf(wire: string) {
  const { compiled, message } = messageOf(wire);
  return {
    nonceAccount: message.instructions[0].accounts![0].address,
    nonce: compiled.lifetimeToken as string,
    owner: message.instructions[1].accounts![0].address,
  };
}

const PROGRAM_ERROR = { InstructionError: [1, { Custom: 6053 }] };

type FakeRpc = CloseSaleRpc & {
  simulations: string[];
  sends: string[];
  /** Whether the nonce account's row existed at each send. */
  claimedAtSend: boolean[];
  /** Each status question: the signature and whether the history was searched. */
  statusQuestions: Array<[Signature, boolean]>;
  simulationError?: unknown;
  simulateThrows?: boolean;
  sendThrows?: boolean;
  statusThrows?: boolean;
  /** Which send lands, counting from 1; 0: none. */
  landOnSend: number;
  /** The landing close is refused by the program. */
  landWithError?: boolean;
  /** A refused close leaves the nonce as it was (Surfpool 1.7.0 does). */
  failureKeepsNonce?: boolean;
  /** The landing's status never shows (an RPC that lost it). */
  hideStatus?: boolean;
  /** Runs inside a send, before anything lands. */
  beforeLanding?: () => Promise<void> | void;
};

/**
 * Runs a sent close on the fake chain the way a cluster does: only while its
 * nonce is the account's current value; a landing advances the nonce and
 * closes the sale, or, refused by the program, advances the nonce only. The
 * program refuses a close of a sale that isn't open, as close_sale does.
 */
function fakeRpc(): FakeRpc {
  const statuses = new Map<Signature, { confirmed: boolean; err: unknown }>();
  const fake: FakeRpc = {
    simulations: [],
    sends: [],
    claimedAtSend: [],
    statusQuestions: [],
    landOnSend: 1,
    async simulate(transaction) {
      if (fake.simulateThrows) throw new Error("The RPC is down");
      fake.simulations.push(transaction);
      return fake.simulationError
        ? { err: fake.simulationError, logs: ["Program log: refused"] }
        : { err: null, logs: ["Program log: Instruction: CloseSale"] };
    },
    async send(transaction) {
      if (fake.sendThrows) throw new Error("The RPC is down");
      fake.sends.push(transaction);
      const close = closeOf(transaction);
      fake.claimedAtSend.push(
        (await pending.find(close.nonceAccount)) !== null
      );
      await fake.beforeLanding?.();
      if (fake.landOnSend === 0 || fake.sends.length !== fake.landOnSend)
        return;
      // A stale nonce: the cluster drops the transaction.
      if ((await nonceOf(close.nonceAccount)) !== close.nonce) return;
      const signature = getSignatureFromTransaction(decode(transaction));
      const open =
        effectivePhase(await saleOf(close.owner), NOW) === SalePhase.Open;
      if (fake.landWithError || !open) {
        if (!fake.failureKeepsNonce)
          writeNonceAccount(close.nonceAccount, payer.address);
        statuses.set(signature, { confirmed: true, err: PROGRAM_ERROR });
        return;
      }
      writeNonceAccount(close.nonceAccount, payer.address);
      await setSale(close.owner, { phase: SalePhase.Closed, closedAt: NOW });
      if (!fake.hideStatus)
        statuses.set(signature, { confirmed: true, err: null });
    },
    async signatureStatus(signature, searchHistory) {
      fake.statusQuestions.push([signature, searchHistory]);
      if (fake.statusThrows) throw new Error("The RPC is down");
      return statuses.get(signature) ?? null;
    },
  };
  return fake;
}

/** The fake chain, read one account at a time or several at once. */
function chainAccounts(): CloseSaleAccounts {
  return {
    ...chain.reader,
    getAccounts: (addresses) =>
      Promise.all(addresses.map((address) => chain.reader.getAccount(address))),
  };
}

function deps(
  overrides: Partial<CloseSaleDependencies> = {}
): CloseSaleDependencies {
  const wallets: Record<string, Address> = {
    [OWNER_ID]: owner.address,
    [OTHER_ID]: other.address,
  };
  return {
    accounts: chainAccounts(),
    memberWallet: async (id) => wallets[id] ?? null,
    allow: () => true,
    benchPayer: payer,
    rpc,
    pending,
    launch: async (token) => {
      launches.push(token);
      return launchOutcome();
    },
    now: () => NOW,
    pick: () => 0,
    timing: {
      resendIntervalMs: 2_000,
      confirmTimeoutMs: 10_000,
      // A real timer, never reached unless a test's launch hangs.
      launchWaitMs: 5_000,
      sleep: async (ms) => {
        time += ms;
      },
      clock: () => time,
    },
    ...overrides,
  };
}

let logged: string[];
let spies: Array<ReturnType<typeof spyOn>>;

beforeEach(async () => {
  chain = createFakeChain();
  payer = await testPayer();
  owner = await wallet();
  other = await wallet();
  pending = createMemoryPendingCloseStore(() => new Date(time));
  rpc = fakeRpc();
  launches = [];
  launchOutcome = async () => "launched";
  time = 1_000_000;
  nonceCounter = 0;

  await deployPrograms(chain, { benchPayer: payer.address });
  await setLaunchesOpen(true);
  setBalance(payer.address, SOL);
  // Two members with a token each: its sale open, holding deposits, with a
  // registered pull key.
  for (const [member, mint, number] of [
    [owner, MINT, 31],
    [other, MINT2, 32],
  ] as const) {
    await writeToken(chain, {
      owner: member.address,
      mint,
      number,
      uri: URI,
    });
    await setSale(member.address, { presaleTotal: 5n * SOL, depositors: 2 });
    await writePullKeys(member.address);
  }
  pool = (await closeNonceAddresses(payer.address)).slice(0, POOL_SIZE);
  for (const address of pool) writeNonceAccount(address, payer.address);

  // Nothing here may log: a close names its owner's wallet.
  logged = [];
  spies = (["log", "info", "warn", "error"] as const).map((method) =>
    spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logged.push(args.join(" "));
    })
  );
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
  expect(logged).toEqual([]);
});

// ---------------------------------------------------------------- helpers

/** Adds `signer`'s signature to its slot, if the transaction has one for it. */
async function signAs(wire: string, signer: Wallet): Promise<string> {
  const transaction = decode(wire);
  if (!(signer.address in transaction.signatures)) return wire;
  const signature = await signer.sign(new Uint8Array(transaction.messageBytes));
  return getBase64EncodedWireTransaction({
    ...transaction,
    signatures: { ...transaction.signatures, [signer.address]: signature },
  });
}

async function refused(
  promise: Promise<unknown>,
  code: string
): Promise<CloseSaleError> {
  let error: unknown;
  try {
    await promise;
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(CloseSaleError);
  expect((error as CloseSaleError).code).toBe(code as never);
  // No refusal names a wallet, a token or a nonce account.
  for (const named of [owner.address, other.address, MINT, ...pool])
    expect((error as CloseSaleError).message).not.toContain(named);
  return error as CloseSaleError;
}

const ownerMember = () => memberOf(OWNER_ID);

/** The owner's close, prepared and signed in their "browser". */
async function signedClose(member = ownerMember(), signer = owner) {
  const { transaction } = await prepareCloseSale(member, deps());
  return await signAs(transaction, signer);
}

const BUDGET: V1TransactionConfig = {
  computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
};

const advanceInstruction = (
  nonceAccount: Address,
  authority: Address
): Instruction => ({
  programAddress: SYSTEM,
  accounts: [
    { address: nonceAccount, role: AccountRole.WRITABLE },
    { address: RECENT_BLOCKHASHES_SYSVAR_ADDRESS, role: AccountRole.READONLY },
    { address: authority, role: AccountRole.READONLY_SIGNER },
  ],
  data: new Uint8Array([4, 0, 0, 0]),
});

/** `close_sale` for `wallet`, each account as the program derives it unless a test replaces one. */
async function closeInstruction(
  wallet: Address,
  replace: {
    global?: Address;
    tokenState?: Address;
    pullKeys?: Address;
  } = {}
): Promise<Instruction> {
  return getCloseSaleInstruction({
    owner: createNoopSigner(wallet),
    global: replace.global ?? (await findGlobalPda())[0],
    tokenState:
      replace.tokenState ?? (await findTokenStatePda({ owner: wallet }))[0],
    pullKeys: replace.pullKeys ?? (await findPullKeysPda({ owner: wallet }))[0],
  });
}

/**
 * A hand-built v1 transaction, unsigned. On the wire a durable nonce sits in
 * the blockhash field, so `nonce` goes in as one and the instructions are
 * exactly the ones given (Kit's durable-nonce setter would add its own
 * AdvanceNonceAccount).
 */
function craft(
  instructions: Instruction[],
  options: {
    nonce: string;
    feePayer?: Address;
    config?: V1TransactionConfig;
  }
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
          blockhash: options.nonce as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => setTransactionMessageConfig(options.config ?? BUDGET, m)
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** The owner's close on the pool's first account, built by hand. */
async function craftedClose(
  change: {
    instructions?: (standard: Instruction[]) => Instruction[];
    feePayer?: Address;
    config?: V1TransactionConfig;
    nonce?: string;
  } = {}
): Promise<string> {
  const standard = [
    advanceInstruction(pool[0], payer.address),
    await closeInstruction(owner.address),
  ];
  return craft(change.instructions?.(standard) ?? standard, {
    nonce: change.nonce ?? (await nonceOf(pool[0]))!,
    feePayer: change.feePayer,
    config: change.config,
  });
}

async function expectBothSignatures(wire: string, member: Wallet = owner) {
  const sent = decode(wire);
  for (const signer of [payer.address, member.address]) {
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

/** Nothing left the server and Bench's key signed nothing. */
function expectNothingSent() {
  expect(rpc.sends).toHaveLength(0);
  expect(payer.signed).toHaveLength(0);
}

// ---------------------------------------------------------------- prepare

describe("prepare", () => {
  test("AdvanceNonceAccount and close_sale on a free nonce account, paid by Bench's payer, nothing signed and nothing reserved", async () => {
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    const { compiled, message } = messageOf(transaction);
    expect(compiled.version).toBe(1);
    expect(compiled.staticAccounts[0]).toBe(payer.address);
    expect(Object.entries(decode(transaction).signatures).sort()).toEqual(
      [
        [payer.address, null],
        [owner.address, null],
      ].sort() as never
    );
    expect(message.config).toEqual(BUDGET);

    expect(message.instructions).toHaveLength(2);
    const [advance, close] = message.instructions;
    expect(advance.programAddress).toBe(SYSTEM);
    expect([...advance.data!]).toEqual([4, 0, 0, 0]);
    expect(advance.accounts).toEqual([
      { address: pool[0], role: AccountRole.WRITABLE },
      {
        address: RECENT_BLOCKHASHES_SYSVAR_ADDRESS,
        role: AccountRole.READONLY,
      },
      // The nonce's authority, and the fee payer: writable in the message.
      { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
    ]);
    // The durable nonce stands where a blockhash would.
    expect(compiled.lifetimeToken as string).toBe((await nonceOf(pool[0]))!);
    expect(message.lifetimeConstraint).toEqual({
      nonce: (await nonceOf(pool[0]))!,
    } as never);

    const expected = await closeInstruction(owner.address);
    expect(close.programAddress).toBe(BENCH_PROGRAM_ADDRESS);
    expect(close.data).toEqual(expected.data);
    expect(close.accounts).toEqual([
      { address: owner.address, role: AccountRole.READONLY_SIGNER },
      { address: (await findGlobalPda())[0], role: AccountRole.READONLY },
      {
        address: (await findTokenStatePda({ owner: owner.address }))[0],
        role: AccountRole.WRITABLE,
      },
      {
        address: (await findPullKeysPda({ owner: owner.address }))[0],
        role: AccountRole.READONLY,
      },
    ]);

    // Simulated, unsigned; nothing sent, signed or claimed.
    expect(rpc.simulations).toEqual([transaction]);
    expectNothingSent();
    expect(await pending.list()).toEqual([]);
  });

  test("the owner's browser builds the same close from their own wallet and the payer the chain names, so it signs it; another member's browser doesn't", async () => {
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    expect(
      await checkPreparedClose(transaction, {
        wallet: owner.address,
        benchPayer: payer.address,
      })
    ).toBe(owner.address);
    await expect(
      checkPreparedClose(transaction, {
        wallet: other.address,
        benchPayer: payer.address,
      })
    ).rejects.toMatchObject({ code: "wrong_transaction" });
  });

  test("only for the member's own token: the wallet comes from their session, never from a request", async () => {
    const { transaction } = await prepareCloseSale(memberOf(OTHER_ID), deps());
    expect(closeOf(transaction).owner).toBe(other.address);
    expect(messageOf(transaction).message.instructions[1].accounts![2]).toEqual(
      {
        address: (await findTokenStatePda({ owner: other.address }))[0],
        role: AccountRole.WRITABLE,
      }
    );
  });

  test("refuses who isn't signed in, a flood, and a member without a wallet", async () => {
    await refused(prepareCloseSale(null, deps()), "signed_out");
    await refused(
      prepareCloseSale(ownerMember(), deps({ allow: () => false })),
      "rate_limited"
    );
    await refused(
      prepareCloseSale(
        memberOf("33333333-3333-4333-8333-333333333333"),
        deps()
      ),
      "no_wallet"
    );
    expect(rpc.simulations).toHaveLength(0);
  });

  test("refuses a member without a token", async () => {
    const [address] = await findTokenStatePda({ owner: owner.address });
    chain.accounts.delete(address);
    await refused(prepareCloseSale(ownerMember(), deps()), "no_token");
    // Lamports someone sent to the token state's address aren't a token.
    setBalance(address, rentFor(0));
    await refused(prepareCloseSale(ownerMember(), deps()), "no_token");
  });

  test("refuses while launches aren't open", async () => {
    await setLaunchesOpen(false);
    await refused(prepareCloseSale(ownerMember(), deps()), "launches_not_open");
    expect(rpc.simulations).toHaveLength(0);
  });

  test("refuses a sale that is closed already, or live", async () => {
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    const closed = await refused(
      prepareCloseSale(ownerMember(), deps()),
      "sale_not_open"
    );
    expect(closed.message).toContain("already closed");
    await setSale(owner.address, { phase: SalePhase.Live, closedAt: NOW });
    const live = await refused(
      prepareCloseSale(ownerMember(), deps()),
      "sale_not_open"
    );
    expect(live.message).toContain("live");
  });

  test("a close that lapsed after 7 days counts as open: the owner closes again a day later", async () => {
    // A day after the lapse (step 10, part 6: depositors get that day).
    await setSale(owner.address, {
      phase: SalePhase.Closed,
      closedAt: NOW - CLOSE_LAPSE - REOPEN_WAIT,
    });
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    expect(closeOf(transaction).owner).toBe(owner.address);
    // Within that day: refused, before anything is prepared.
    await setSale(owner.address, { closedAt: NOW - CLOSE_LAPSE });
    const reopened = await refused(
      prepareCloseSale(ownerMember(), deps()),
      "reopened"
    );
    expect(reopened.message).toContain("less than a day ago");
    // And once a deposit or withdrawal stored the reopening.
    await setSale(owner.address, {
      phase: SalePhase.Open,
      closedAt: 0n,
      reopenedAt: NOW - REOPEN_WAIT + 1n,
    });
    await refused(prepareCloseSale(ownerMember(), deps()), "reopened");
    // One second before the lapse it is still closed.
    await setSale(owner.address, {
      phase: SalePhase.Closed,
      closedAt: NOW - CLOSE_LAPSE + 1n,
      reopenedAt: 0n,
    });
    await refused(prepareCloseSale(ownerMember(), deps()), "sale_not_open");
  });

  test("refuses an empty sale", async () => {
    await setSale(owner.address, { presaleTotal: 0n, depositors: 0 });
    await refused(prepareCloseSale(ownerMember(), deps()), "empty_sale");
  });

  test("refuses an owner without a registered pull key", async () => {
    const [address] = await findPullKeysPda({ owner: owner.address });
    chain.accounts.delete(address);
    await refused(prepareCloseSale(ownerMember(), deps()), "no_pull_key");
    // Lamports at the address aren't pull keys, and neither are keys that
    // name another owner.
    setBalance(address, rentFor(0));
    await refused(prepareCloseSale(ownerMember(), deps()), "no_pull_key");
    await writePullKeys(owner.address, other.address);
    await refused(prepareCloseSale(ownerMember(), deps()), "no_pull_key");
  });

  test("refuses while Bench's payer can't pay for the launch that follows", async () => {
    // What the launcher asks for before it sends a launch, and the close's
    // own fee: a close that passes doesn't leave its launch waiting for SOL.
    expect(MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE).toBe(
      LAUNCH_MIN_PAYER_LAMPORTS + 10_000n
    );
    setBalance(payer.address, MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE - 1n);
    await refused(prepareCloseSale(ownerMember(), deps()), "payer_low");
    chain.accounts.delete(payer.address);
    await refused(prepareCloseSale(ownerMember(), deps()), "payer_low");
    setBalance(payer.address, MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE);
    await prepareCloseSale(ownerMember(), deps());
  });

  test("picks among the nonce accounts no pending close holds", async () => {
    await pending.claim({ nonceAccount: pool[0], transaction: "another" });
    const picked: number[] = [];
    const pick = (count: number) => {
      picked.push(count);
      return count - 1;
    };
    const { transaction } = await prepareCloseSale(
      ownerMember(),
      deps({ pick })
    );
    // Two of the three are free; the last of them was picked.
    expect(picked).toEqual([2]);
    expect(closeOf(transaction).nonceAccount).toBe(pool[2]);
    expect(closeOf(transaction).nonce).toBe((await nonceOf(pool[2]))!);
  });

  test("picks at random by default, and only accounts that are Bench's nonce accounts", async () => {
    // The first isn't initialized under Bench's payer; the third isn't there.
    writeNonceAccount(pool[0], other.address);
    chain.accounts.delete(pool[2]);
    for (let i = 0; i < 5; i++) {
      const { transaction } = await prepareCloseSale(
        ownerMember(),
        deps({ pick: undefined })
      );
      expect(closeOf(transaction).nonceAccount).toBe(pool[1]);
    }
  });

  test("refuses when every nonce account is taken, or none exists", async () => {
    for (const address of pool)
      await pending.claim({ nonceAccount: address, transaction: "another" });
    await refused(prepareCloseSale(ownerMember(), deps()), "no_free_nonce");
    pending = createMemoryPendingCloseStore();
    for (const address of pool) chain.accounts.delete(address);
    await refused(prepareCloseSale(ownerMember(), deps()), "no_free_nonce");
  });

  test("a failed simulation is refused with its logs; an RPC that doesn't answer, without", async () => {
    rpc.simulationError = PROGRAM_ERROR;
    const error = await refused(
      prepareCloseSale(ownerMember(), deps()),
      "simulation_failed"
    );
    expect(error.logs).toEqual(["Program log: refused"]);
    rpc.simulateThrows = true;
    await refused(prepareCloseSale(ownerMember(), deps()), "send_failed");
  });

  test("a simulation that failed because the sale closed a moment ago says so", async () => {
    // Another close of the owner's landed between prepare's read and its
    // simulation.
    const simulate = rpc.simulate;
    rpc.simulate = async (transaction) => {
      await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
      return { ...(await simulate(transaction)), err: PROGRAM_ERROR };
    };
    const error = await refused(
      prepareCloseSale(ownerMember(), deps()),
      "sale_not_open"
    );
    expect(error.message).toContain("already closed");
    expect(error.logs).toBeUndefined();

    // A chain that doesn't answer that second look leaves the simulation's word.
    await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
    rpc.simulate = async (transaction) => {
      const result = await simulate(transaction);
      chain.failReads = true;
      return { ...result, err: PROGRAM_ERROR };
    };
    await refused(prepareCloseSale(ownerMember(), deps()), "simulation_failed");
    chain.failReads = false;
  });

  test("refuses while a close of the member's is still on its way", async () => {
    rpc.landOnSend = 0;
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    expect(result.status).toBe("pending");
    await refused(prepareCloseSale(ownerMember(), deps()), "close_pending");
    // Another member isn't held up by it.
    await prepareCloseSale(memberOf(OTHER_ID), deps());
  });

  test("a close of theirs that can't land anymore doesn't hold the member up", async () => {
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), await signedClose(), deps());
    expect(await pending.list()).toHaveLength(1);
    // The nonce moved on without the close: it is dead.
    writeNonceAccount(pool[0], payer.address);
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    expect(await pending.list()).toEqual([]);
    // Its nonce account is free again, with the new value.
    expect(closeOf(transaction)).toEqual({
      nonceAccount: pool[0],
      nonce: (await nonceOf(pool[0]))!,
      owner: owner.address,
    });
  });

  test("a close of theirs that another one got ahead of keeps its row and its nonce account", async () => {
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), await signedClose(), deps());
    const [row] = await pending.list();
    // Another close of the owner's closes the sale while they prepare one
    // more. The first one's nonce is unused: it can still land.
    const closing: PendingCloseStore = {
      ...pending,
      list: async () => {
        await setSale(owner.address, {
          phase: SalePhase.Closed,
          closedAt: NOW,
        });
        return pending.list();
      },
    };
    rpc.simulationError = PROGRAM_ERROR;
    await refused(
      prepareCloseSale(ownerMember(), deps({ pending: closing })),
      "sale_not_open"
    );
    // Its row stays, and its nonce account wasn't offered a second time.
    expect(await pending.list()).toEqual([row]);
    expect(closeOf(rpc.simulations.at(-1)!).nonceAccount).toBe(pool[1]);
  });
});

// ---------------------------------------------------------------- the relay

describe("relay", () => {
  test("the member's signed close: simulated, signed by Bench's payer, claimed, sent, confirmed, launched", async () => {
    const signed = await signedClose();
    const nonceBefore = await nonceOf(pool[0]);
    const result = await relayCloseSale(ownerMember(), signed, deps());

    // Simulated exactly as the member sent it: without Bench's signature.
    expect(rpc.simulations.slice(1)).toEqual([signed]);
    expect(decode(signed).signatures[payer.address]).toBeNull();
    // Bench's payer signed that message, once.
    expect(payer.signed).toHaveLength(1);
    expect(payer.signed[0]).toEqual(
      new Uint8Array(decode(signed).messageBytes)
    );
    // Sent once, fully signed, the same message, and only after the claim.
    expect(rpc.sends).toHaveLength(1);
    await expectBothSignatures(rpc.sends[0]);
    expect(decode(rpc.sends[0]).messageBytes).toEqual(
      decode(signed).messageBytes
    );
    expect(rpc.claimedAtSend).toEqual([true]);

    expect(result).toEqual({
      status: "closed",
      signature: getSignatureFromTransaction(decode(rpc.sends[0])),
      launch: "launched",
    });
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);
    expect(await nonceOf(pool[0])).not.toBe(nonceBefore);
    // The row is gone, and the launch was asked for this owner's token.
    expect(await pending.list()).toEqual([]);
    expect(launches).toEqual([{ owner: owner.address, mint: MINT }]);
  });

  test("sends the same bytes again until they land", async () => {
    rpc.landOnSend = 3;
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    expect(result.status).toBe("closed");
    expect(rpc.sends).toHaveLength(3);
    expect(new Set(rpc.sends).size).toBe(1);
    expect(payer.signed).toHaveLength(1);
    // The row holds exactly those bytes while they are on their way.
    expect(rpc.claimedAtSend).toEqual([true, true, true]);
    // The wait asks the recent statuses only.
    expect(rpc.statusQuestions.map(([, history]) => history)).toEqual([
      false,
      false,
      false,
    ]);
  });

  test("a send the RPC refuses is tried again at the next interval", async () => {
    let calls = 0;
    const send = rpc.send;
    rpc.send = async (transaction) => {
      calls += 1;
      if (calls < 3) throw new Error("The RPC is down");
      await send(transaction);
    };
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    expect(result.status).toBe("closed");
    expect(calls).toBe(3);
  });

  test("not confirmed in time: answers pending and leaves the row for the settle job", async () => {
    rpc.landOnSend = 0;
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    // 10 seconds at one send every 2.
    expect(rpc.sends).toHaveLength(5);
    expect(new Set(rpc.sends).size).toBe(1);
    expect(result).toEqual({
      status: "pending",
      signature: getSignatureFromTransaction(decode(rpc.sends[0])),
    });
    expect(await pending.list()).toEqual([
      {
        nonceAccount: pool[0],
        transaction: rpc.sends[0],
        createdAt: expect.any(Date) as never,
      },
    ]);
    expect(launches).toEqual([]);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Open);
  });

  test("refuses who isn't signed in, a flood, a member without a wallet, and what isn't a transaction", async () => {
    const signed = await signedClose();
    await refused(relayCloseSale(null, signed, deps()), "signed_out");
    await refused(
      relayCloseSale(ownerMember(), signed, deps({ allow: () => false })),
      "rate_limited"
    );
    await refused(
      relayCloseSale(
        memberOf("33333333-3333-4333-8333-333333333333"),
        signed,
        deps()
      ),
      "no_wallet"
    );
    await refused(
      relayCloseSale(ownerMember(), "not base64!", deps()),
      "bad_transaction"
    );
    // A byte after the transaction's own.
    const longer = getBase64Decoder().decode(
      Uint8Array.from([...getBase64Encoder().encode(signed), 0])
    );
    await refused(
      relayCloseSale(ownerMember(), longer, deps()),
      "bad_transaction"
    );
    expectNothingSent();
  });

  test("refuses a missing or forged member signature, and a filled-in Bench slot", async () => {
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    await refused(
      relayCloseSale(ownerMember(), transaction, deps()),
      "bad_transaction"
    );
    // Another key's signature in the member's slot.
    const unsigned = decode(transaction);
    const forged = getBase64EncodedWireTransaction({
      ...unsigned,
      signatures: {
        ...unsigned.signatures,
        [owner.address]: await other.sign(
          new Uint8Array(unsigned.messageBytes)
        ),
      },
    });
    const error = await refused(
      relayCloseSale(ownerMember(), forged, deps()),
      "bad_transaction"
    );
    expect(error.message).toContain("signature");
    const prefilled = await signAs(await signAs(transaction, owner), payer);
    payer.signed.length = 0;
    await refused(
      relayCloseSale(ownerMember(), prefilled, deps()),
      "bad_transaction"
    );
    expectNothingSent();
    expect(await pending.list()).toEqual([]);
  });

  test("refuses another member relaying the owner's close, and a close of another member's sale", async () => {
    const signed = await signedClose();
    await refused(
      relayCloseSale(memberOf(OTHER_ID), signed, deps()),
      "not_own_wallet"
    );
    // The other member's own signature on a close of the owner's sale.
    const crafted = craft(
      [
        advanceInstruction(pool[0], payer.address),
        await closeInstruction(owner.address),
      ],
      { nonce: (await nonceOf(pool[0]))! }
    );
    await refused(
      relayCloseSale(memberOf(OTHER_ID), crafted, deps()),
      "not_own_wallet"
    );
    expectNothingSent();
  });

  test("the hand-built close is the one prepare builds", async () => {
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    expect(await craftedClose()).toBe(transaction);
    const result = await relayCloseSale(
      ownerMember(),
      await signAs(await craftedClose(), owner),
      deps()
    );
    expect(result.status).toBe("closed");
  });

  test("refuses a message that isn't version 1", async () => {
    const message = pipe(
      createTransactionMessage({ version: 0 }),
      (m) =>
        setTransactionMessageFeePayerSigner(createNoopSigner(payer.address), m),
      (m) =>
        setTransactionMessageLifetimeUsingBlockhash(
          {
            blockhash: addressOf(9) as string as Blockhash,
            lastValidBlockHeight: 1_000n,
          },
          m
        ),
      (m) =>
        appendTransactionMessageInstructions(
          [advanceInstruction(pool[0], payer.address)],
          m
        )
    );
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        getBase64EncodedWireTransaction(compileTransaction(message)),
        deps()
      ),
      "bad_transaction"
    );
    expect(error.message).toContain("version 1");
  });

  test("refuses another fee payer", async () => {
    // The member pays: Bench's payer would still sign as the nonce's authority.
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        await signAs(await craftedClose({ feePayer: owner.address }), owner),
        deps()
      ),
      "bad_transaction"
    );
    expect(error.message).toContain("fee payer");
    expectNothingSent();
  });

  test("refuses a missing limit, a budget over the caps, and a larger heap", async () => {
    const configs: V1TransactionConfig[] = [
      { computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT },
      {
        loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
      },
      { ...BUDGET, computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT + 1 },
      {
        ...BUDGET,
        loadedAccountsDataSizeLimit:
          CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT + 1,
      },
      { ...BUDGET, priorityFeeLamports: 20_001n },
      { ...BUDGET, heapSize: 64 * 1024 },
    ];
    for (const config of configs) {
      await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ config }), owner),
          deps()
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });

  test("refuses a budget other than the close's own, even within the caps: Bench pays no priority fee for a member's client", async () => {
    for (const priorityFeeLamports of [20_000n, 1n, 0n]) {
      const error = await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(
            await craftedClose({ config: { ...BUDGET, priorityFeeLamports } }),
            owner
          ),
          deps()
        ),
        "bad_transaction"
      );
      expect(error.message).toContain("priority fee");
    }
    const configs: V1TransactionConfig[] = [
      { computeUnitLimit: 20_000, loadedAccountsDataSizeLimit: 1024 * 1024 },
      { ...BUDGET, computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT - 1 },
    ];
    for (const config of configs) {
      const error = await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ config }), owner),
          deps()
        ),
        "bad_transaction"
      );
      expect(error.message).toContain("budget");
    }
    expectNothingSent();
    // The close's own budget goes through.
    const result = await relayCloseSale(
      ownerMember(),
      await signAs(await craftedClose({ config: BUDGET }), owner),
      deps()
    );
    expect(result.status).toBe("closed");
  });

  test("refuses anything riding along", async () => {
    // A transfer from Bench's payer, before, between or after.
    const ride: Instruction = {
      programAddress: SYSTEM,
      accounts: [
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: owner.address, role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    const shapes: Array<(standard: Instruction[]) => Instruction[]> = [
      ([advance, close]) => [ride, advance, close],
      ([advance, close]) => [advance, ride, close],
      ([advance, close]) => [advance, close, ride],
      ([advance]) => [advance],
      ([advance, close]) => [advance, close, close],
    ];
    for (const instructions of shapes) {
      await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ instructions }), owner),
          deps()
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });

  test("refuses a close without AdvanceNonceAccount first, or with something else in its place", async () => {
    const shapes: Array<(standard: Instruction[]) => Instruction[]> = [
      // A plain blockhash transaction: close_sale alone, or in front.
      ([, close]) => [close],
      ([advance, close]) => [close, advance],
      // Another System instruction (a transfer's index) on the same accounts.
      ([advance, close]) => [
        { ...advance, data: new Uint8Array([2, 0, 0, 0]) },
        close,
      ],
      // Trailing bytes after the instruction's index.
      ([advance, close]) => [
        { ...advance, data: new Uint8Array([4, 0, 0, 0, 0]) },
        close,
      ],
      // Not the recent-blockhashes sysvar.
      ([advance, close]) => [
        {
          ...advance,
          accounts: [
            advance.accounts![0],
            { address: addressOf(77), role: AccountRole.READONLY },
            advance.accounts![2],
          ],
        },
        close,
      ],
    ];
    for (const instructions of shapes) {
      await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ instructions }), owner),
          deps()
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });

  test("refuses a nonce account that isn't one of the pool's", async () => {
    // A real nonce account under Bench's payer, but not at a derived address.
    const outside = addressOf(88);
    writeNonceAccount(outside, payer.address);
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        await signAs(
          craft(
            [
              advanceInstruction(outside, payer.address),
              await closeInstruction(owner.address),
            ],
            { nonce: (await nonceOf(outside))! }
          ),
          owner
        ),
        deps()
      ),
      "bad_transaction"
    );
    expect(error.message).toContain("nonce account");
    // Nor another payer's pool.
    const [foreign] = await closeNonceAddresses(other.address);
    writeNonceAccount(foreign, payer.address);
    await refused(
      relayCloseSale(
        ownerMember(),
        await signAs(
          craft(
            [
              advanceInstruction(foreign, payer.address),
              await closeInstruction(owner.address),
            ],
            { nonce: (await nonceOf(foreign))! }
          ),
          owner
        ),
        deps()
      ),
      "bad_transaction"
    );
    expectNothingSent();
  });

  test("refuses another nonce authority than Bench's payer", async () => {
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        await signAs(
          await craftedClose({
            instructions: ([, close]) => [
              advanceInstruction(pool[0], owner.address),
              close,
            ],
          }),
          owner
        ),
        deps()
      ),
      "bad_transaction"
    );
    expect(error.message).toContain("authority");
    expectNothingSent();
  });

  test("refuses close_sale for another program, with other data, or with other accounts", async () => {
    const own = await closeInstruction(owner.address);
    const others = await closeInstruction(other.address);
    const replaced: Instruction[] = [
      // Another program.
      { ...own, programAddress: addressOf(99) },
      // Another Bench instruction, and trailing bytes after close_sale's.
      { ...own, data: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]) },
      { ...own, data: Uint8Array.from([...own.data!, 0]) },
      // The member as owner, but another member's token state or pull keys.
      await closeInstruction(owner.address, {
        tokenState: others.accounts![2].address,
      }),
      await closeInstruction(owner.address, {
        pullKeys: others.accounts![3].address,
      }),
      await closeInstruction(owner.address, { global: addressOf(77) }),
      // One account more, one less.
      {
        ...own,
        accounts: [
          ...own.accounts!,
          { address: addressOf(77), role: AccountRole.READONLY },
        ],
      },
      { ...own, accounts: own.accounts!.slice(0, 3) },
      // The right accounts with more rights: the owner writable.
      {
        ...own,
        accounts: [
          { address: owner.address, role: AccountRole.WRITABLE_SIGNER },
          ...own.accounts!.slice(1),
        ],
      },
      // The pull keys writable.
      {
        ...own,
        accounts: [
          ...own.accounts!.slice(0, 3),
          { address: own.accounts![3].address, role: AccountRole.WRITABLE },
        ],
      },
    ];
    for (const close of replaced) {
      await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(
            await craftedClose({
              instructions: ([advance]) => [advance, close],
            }),
            owner
          ),
          deps()
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });

  test("refuses a nonce that isn't the account's current value: prepare again", async () => {
    const signed = await signedClose();
    // Another close used the nonce account in the meantime.
    writeNonceAccount(pool[0], payer.address);
    const error = await refused(
      relayCloseSale(ownerMember(), signed, deps()),
      "stale_nonce"
    );
    expect(PREPARE_AGAIN_CODES).toContain(error.code);
    expect(rpc.simulations).toHaveLength(1); // prepare's
    expectNothingSent();
    expect(await pending.list()).toEqual([]);
  });

  test("refuses a nonce account that is gone or no longer under Bench's payer", async () => {
    const signed = await signedClose();
    const nonce = (await nonceOf(pool[0]))!;
    writeNonceAccount(pool[0], other.address, nonce as string as Address);
    await refused(relayCloseSale(ownerMember(), signed, deps()), "stale_nonce");
    chain.accounts.delete(pool[0]);
    await refused(relayCloseSale(ownerMember(), signed, deps()), "stale_nonce");
    expectNothingSent();
  });

  test("refuses a nonce account another close holds: prepare again", async () => {
    const signed = await signedClose();
    // Two owners prepared on the same nonce; the other's close got there first.
    rpc.landOnSend = 0;
    const others = await signedClose(memberOf(OTHER_ID), other);
    expect(closeOf(others).nonceAccount).toBe(pool[0]);
    await relayCloseSale(memberOf(OTHER_ID), others, deps());
    const sent = rpc.sends.length;
    payer.signed.length = 0;

    const error = await refused(
      relayCloseSale(ownerMember(), signed, deps()),
      "nonce_taken"
    );
    expect(PREPARE_AGAIN_CODES).toContain(error.code);
    expect(rpc.sends).toHaveLength(sent);
    expect(payer.signed).toHaveLength(0);
    // The other member's claim is untouched.
    expect((await pending.list()).map((row) => row.nonceAccount)).toEqual([
      pool[0],
    ]);
    // Preparing again gives the owner another nonce account.
    const { transaction } = await prepareCloseSale(
      ownerMember(),
      deps({ pick: () => 0 })
    );
    expect(closeOf(transaction).nonceAccount).toBe(pool[1]);
  });

  test("checks the program's preconditions and the payer's balance again", async () => {
    const signed = await signedClose();
    await setLaunchesOpen(false);
    await refused(
      relayCloseSale(ownerMember(), signed, deps()),
      "launches_not_open"
    );
    await setLaunchesOpen(true);

    // Every depositor took their SOL back after prepare.
    await setSale(owner.address, { presaleTotal: 0n, depositors: 0 });
    await refused(relayCloseSale(ownerMember(), signed, deps()), "empty_sale");
    await setSale(owner.address, { presaleTotal: 5n * SOL, depositors: 2 });

    const [pullKeys] = await findPullKeysPda({ owner: owner.address });
    const keys = chain.accounts.get(pullKeys)!;
    chain.accounts.delete(pullKeys);
    await refused(relayCloseSale(ownerMember(), signed, deps()), "no_pull_key");
    chain.set(keys);

    setBalance(payer.address, MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE - 1n);
    await refused(relayCloseSale(ownerMember(), signed, deps()), "payer_low");

    const [tokenState] = await findTokenStatePda({ owner: owner.address });
    chain.accounts.delete(tokenState);
    await refused(relayCloseSale(ownerMember(), signed, deps()), "no_token");

    expect(rpc.simulations).toHaveLength(1); // prepare's
    expectNothingSent();
    expect(await pending.list()).toEqual([]);
  });

  test("a failed simulation: Bench's payer signs nothing, nothing is claimed, nothing is sent", async () => {
    const signed = await signedClose();
    rpc.simulationError = PROGRAM_ERROR;
    const error = await refused(
      relayCloseSale(ownerMember(), signed, deps()),
      "simulation_failed"
    );
    expect(error.logs).toEqual(["Program log: refused"]);
    expectNothingSent();
    expect(await pending.list()).toEqual([]);
    // The nonce is unused: the same signed close goes through afterwards.
    rpc.simulationError = undefined;
    const result = await relayCloseSale(ownerMember(), signed, deps());
    expect(result.status).toBe("closed");
  });

  test("an RPC that doesn't answer the simulation: nothing signed, claimed or sent", async () => {
    const signed = await signedClose();
    rpc.simulateThrows = true;
    await refused(relayCloseSale(ownerMember(), signed, deps()), "send_failed");
    expectNothingSent();
    expect(await pending.list()).toEqual([]);
  });

  test("a simulation that failed because the sale closed or the nonce moved a moment ago says so", async () => {
    const signed = await signedClose();
    // The nonce moved on between the relay's read and its simulation.
    const simulate = rpc.simulate;
    rpc.simulate = async (transaction) => {
      writeNonceAccount(pool[0], payer.address);
      return { ...(await simulate(transaction)), err: "BlockhashNotFound" };
    };
    await refused(relayCloseSale(ownerMember(), signed, deps()), "stale_nonce");

    // Another close of the owner's landed between the two.
    rpc.simulate = simulate;
    const again = await signedClose();
    rpc.simulate = async (transaction) => {
      await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
      return { ...(await simulate(transaction)), err: PROGRAM_ERROR };
    };
    expect(await relayCloseSale(ownerMember(), again, deps())).toEqual({
      status: "closed",
      launch: "launched",
    });
    expectNothingSent();
  });

  test("refuses to send what Bench's payer didn't sign properly", async () => {
    const signed = await signedClose();
    const broken = {
      ...payer,
      sign: async () => new Uint8Array(64).fill(7) as SignatureBytes,
    };
    await refused(
      relayCloseSale(ownerMember(), signed, deps({ benchPayer: broken })),
      "send_failed"
    );
    expect(rpc.sends).toHaveLength(0);
    expect(await pending.list()).toEqual([]);
  });

  test("a sale that is closed already is success: nothing is sent, and the launch is asked for", async () => {
    const signed = await signedClose();
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    // Its nonce is long gone, as after its own landing.
    writeNonceAccount(pool[0], payer.address);
    expect(await relayCloseSale(ownerMember(), signed, deps())).toEqual({
      status: "closed",
      launch: "launched",
    });
    expect(launches).toEqual([{ owner: owner.address, mint: MINT }]);
    expect(rpc.simulations).toHaveLength(1); // prepare's
    expectNothingSent();
  });

  test("a live token is success too, with no launch left to ask for", async () => {
    const signed = await signedClose();
    await setSale(owner.address, { phase: SalePhase.Live, closedAt: NOW });
    expect(await relayCloseSale(ownerMember(), signed, deps())).toEqual({
      status: "closed",
      launch: "launched",
    });
    expect(launches).toEqual([]);
    expectNothingSent();
  });

  test("the same signed close relayed again while it is on its way joins it", async () => {
    const signed = await signedClose();
    rpc.landOnSend = 0;
    const first = await relayCloseSale(ownerMember(), signed, deps());
    expect(first.status).toBe("pending");
    const [row] = await pending.list();
    const simulations = rpc.simulations.length;
    const sends = rpc.sends.length;

    // The member asks again with the same transaction: no second claim, no
    // new signature, no simulation; the stored bytes go out again and land.
    rpc.landOnSend = sends + 2;
    const second = await relayCloseSale(ownerMember(), signed, deps());
    expect(second).toEqual({
      status: "closed",
      signature: (first as { signature: Signature }).signature,
      launch: "launched",
    });
    expect(payer.signed).toHaveLength(1);
    expect(rpc.simulations).toHaveLength(simulations);
    expect(rpc.sends.slice(sends)).toEqual([row.transaction, row.transaction]);
    expect(await pending.list()).toEqual([]);
    expect(launches).toHaveLength(1);
  });

  test("relayed again after it landed in the meantime: closed, and its row goes", async () => {
    const signed = await signedClose();
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), signed, deps());
    // It lands later, from the settle job's resend; the row is still there.
    const [row] = await pending.list();
    rpc.landOnSend = rpc.sends.length + 1;
    await rpc.send(row.transaction as Base64EncodedWireTransaction);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);

    expect(await relayCloseSale(ownerMember(), signed, deps())).toEqual({
      status: "closed",
      signature: getSignatureFromTransaction(decode(row.transaction)),
      launch: "launched",
    });
    expect(await pending.list()).toEqual([]);
  });

  test("relayed again after another close got ahead of it: closed, and its row stays until its nonce is used up", async () => {
    const signed = await signedClose();
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), signed, deps());
    const [row] = await pending.list();
    // Another close of the owner's closed the sale: one they sent themselves,
    // say. This one's nonce is unused, so it can still land.
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    const sends = rpc.sends.length;

    expect(await relayCloseSale(ownerMember(), signed, deps())).toEqual({
      status: "closed",
      launch: "launched",
    });
    expect(launches).toEqual([{ owner: owner.address, mint: MINT }]);
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([row]);

    // The settle job sends it. The program refuses it, which uses up its
    // nonce; the next run finds it done.
    rpc.landOnSend = rpc.sends.length + 1;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 1,
      dropped: 0,
    });
    expect(rpc.sends.slice(sends)).toEqual([row.transaction]);
    expect(await nonceOf(pool[0])).not.toBe(closeOf(row.transaction).nonce);
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 0,
      dropped: 0,
    });
    expect(await pending.list()).toEqual([]);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);

    // Relayed once more: closed still, and nothing kept or sent.
    expect(await relayCloseSale(ownerMember(), signed, deps())).toEqual({
      status: "closed",
      launch: "launched",
    });
    expect(rpc.sends).toHaveLength(sends + 1);
    expect(await pending.list()).toEqual([]);
  });

  test("another close closes the sale while this one waits: closed at once, and its row stays", async () => {
    rpc.landOnSend = 0;
    rpc.beforeLanding = async () => {
      if (rpc.sends.length === 2)
        await setSale(owner.address, {
          phase: SalePhase.Closed,
          closedAt: NOW,
        });
    };
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    // Closed, but not by this signature.
    expect(result).toEqual({ status: "closed", launch: "launched" });
    expect(rpc.sends).toHaveLength(2);
    expect(await pending.list()).toHaveLength(1);
    expect(launches).toHaveLength(1);
  });

  test("a second close relayed while another closes the sale: closed, and the first one's row stays", async () => {
    // Prepared twice before either was relayed: two nonce accounts.
    const first = await signedClose();
    const { transaction } = await prepareCloseSale(
      ownerMember(),
      deps({ pick: () => 1 })
    );
    const second = await signAs(transaction, owner);
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), first, deps());
    const [row] = await pending.list();
    const sends = rpc.sends.length;
    payer.signed.length = 0;

    // The sale closes while the second is relayed, by neither of the two.
    const closing: PendingCloseStore = {
      ...pending,
      list: async () => {
        await setSale(owner.address, {
          phase: SalePhase.Closed,
          closedAt: NOW,
        });
        return pending.list();
      },
    };
    rpc.simulationError = PROGRAM_ERROR;
    expect(
      await relayCloseSale(ownerMember(), second, deps({ pending: closing }))
    ).toEqual({ status: "closed", launch: "launched" });
    // The second was never signed by Bench's payer; the first still can land.
    expect(payer.signed).toHaveLength(0);
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([row]);
  });

  test("relayed again after its nonce moved on without it: the row goes, prepare again", async () => {
    const signed = await signedClose();
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), signed, deps());
    const sends = rpc.sends.length;
    writeNonceAccount(pool[0], payer.address);
    await refused(relayCloseSale(ownerMember(), signed, deps()), "stale_nonce");
    // Dead bytes aren't sent again.
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([]);
    expect(launches).toEqual([]);
  });

  test("a close the program refuses on-chain: reported, its row gone, no launch", async () => {
    rpc.landWithError = true;
    const error = await refused(
      relayCloseSale(ownerMember(), await signedClose(), deps()),
      "close_failed"
    );
    expect(error.message).toContain("refused on-chain");
    expect(rpc.sends).toHaveLength(1);
    expect(await pending.list()).toEqual([]);
    expect(launches).toEqual([]);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Open);
  });

  test("a refused close on a chain that leaves the nonce as it was is reported the same way", async () => {
    rpc.landWithError = true;
    rpc.failureKeepsNonce = true;
    await refused(
      relayCloseSale(ownerMember(), await signedClose(), deps()),
      "close_failed"
    );
    expect(await pending.list()).toEqual([]);
  });

  test("a close that failed because another one closed the sale first is success", async () => {
    rpc.landWithError = true;
    // Another close of the owner's landed in the same moment.
    rpc.beforeLanding = () =>
      setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    expect(
      await relayCloseSale(ownerMember(), await signedClose(), deps())
    ).toEqual({ status: "closed", launch: "launched" });
    expect(await pending.list()).toEqual([]);
    expect(launches).toHaveLength(1);
  });

  test("a landing whose status never shows is found in the token state, at once", async () => {
    rpc.hideStatus = true;
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    // Closed, but not known to be by this signature.
    expect(result).toEqual({ status: "closed", launch: "launched" });
    expect(await pending.list()).toEqual([]);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);
    expect(rpc.sends).toHaveLength(1);
  });

  test("the nonce account and the token state are read as one moment of the chain", async () => {
    const batches: Address[][] = [];
    const accounts = chainAccounts();
    const [tokenState] = await findTokenStatePda({ owner: owner.address });
    await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps({
        accounts: {
          ...accounts,
          getAccounts: (addresses) => {
            batches.push([...addresses]);
            return accounts.getAccounts(addresses);
          },
        },
      })
    );
    // Before the simulation and after the send: both accounts in one request
    // each. In between, the preconditions' three accounts in one.
    expect(batches).toEqual([
      [pool[0], tokenState],
      [
        (await findGlobalPda())[0],
        (await findPullKeysPda({ owner: owner.address }))[0],
        payer.address,
      ],
      [pool[0], tokenState],
    ]);
  });

  test("a nonce that moves on while the close waits: the wait ends, the row goes, prepare again", async () => {
    rpc.landOnSend = 0;
    rpc.beforeLanding = () => {
      if (rpc.sends.length === 2) writeNonceAccount(pool[0], payer.address);
    };
    await refused(
      relayCloseSale(ownerMember(), await signedClose(), deps()),
      "stale_nonce"
    );
    expect(rpc.sends).toHaveLength(2);
    expect(await pending.list()).toEqual([]);
    expect(launches).toEqual([]);
  });

  test("an RPC that stops answering leaves the row: pending", async () => {
    // No status, then no account reads either.
    for (const stop of [
      () => {
        rpc.statusThrows = true;
      },
      () => {
        chain.failReads = true;
      },
    ]) {
      await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
      const signed = await signedClose();
      rpc.landOnSend = 0;
      rpc.beforeLanding = stop;
      const result = await relayCloseSale(ownerMember(), signed, deps());
      expect(result.status).toBe("pending");
      const rows = await pending.list();
      expect(rows).toHaveLength(1);
      // For the next round: the row goes, the chain answers again.
      await pending.release(rows[0]);
      rpc.beforeLanding = undefined;
      rpc.statusThrows = false;
      chain.failReads = false;
      writeNonceAccount(pool[0], payer.address);
    }
  });

  test("a failed, throwing or slow launch never fails the answer", async () => {
    const outcomes: Array<[() => Promise<LaunchOutcome>, LaunchOutcome]> = [
      [async () => "failed", "failed"],
      [async () => "pending", "pending"],
      [() => Promise.reject(new Error("The RPC is down")), "failed"],
      [
        () => {
          throw new Error("Not even a promise");
        },
        "failed",
      ],
      [async () => "nonsense" as LaunchOutcome, "failed"],
      // Never answers: reported as pending once the wait is over.
      [() => new Promise<LaunchOutcome>(() => {}), "pending"],
    ];
    for (const [launch, expected] of outcomes) {
      await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
      rpc.landOnSend = rpc.sends.length + 1;
      launchOutcome = launch;
      const result = await relayCloseSale(
        ownerMember(),
        await signedClose(),
        deps({ timing: { ...deps().timing, launchWaitMs: 20 } })
      );
      expect(result).toMatchObject({ status: "closed", launch: expected });
      expect(await pending.list()).toEqual([]);
    }
  });

  test("a second close while one of the member's is on its way is refused", async () => {
    // Prepared twice before either was relayed: two nonce accounts.
    const first = await signedClose();
    const { transaction } = await prepareCloseSale(
      ownerMember(),
      deps({ pick: () => 1 })
    );
    const second = await signAs(transaction, owner);
    expect(closeOf(second).nonceAccount).toBe(pool[1]);

    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), first, deps());
    const sends = rpc.sends.length;
    payer.signed.length = 0;
    await refused(
      relayCloseSale(ownerMember(), second, deps()),
      "close_pending"
    );
    expect(rpc.sends).toHaveLength(sends);
    expect(payer.signed).toHaveLength(0);
    expect((await pending.list()).map((row) => row.nonceAccount)).toEqual([
      pool[0],
    ]);
  });

  test("losing the claim to the same close sent twice joins it; to another close, prepare again", async () => {
    const signed = await signedClose();
    // The same close, claimed by a request that ran a moment ahead.
    let ahead: string | undefined;
    const racing: PendingCloseStore = {
      ...pending,
      claim: async (claim) => {
        ahead = claim.transaction;
        await pending.claim(claim);
        return false;
      },
    };
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps({ pending: racing })
    );
    expect(result.status).toBe("closed");
    expect(rpc.sends).toEqual([ahead!]);
    expect(await pending.list()).toEqual([]);

    // Another close got the nonce account between the look and the claim.
    await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
    const again = await signedClose();
    const lost: PendingCloseStore = {
      ...pending,
      claim: async (claim) => {
        await pending.claim({ ...claim, transaction: "another" });
        return false;
      },
    };
    const sends = rpc.sends.length;
    await refused(
      relayCloseSale(ownerMember(), again, deps({ pending: lost })),
      "nonce_taken"
    );
    expect(rpc.sends).toHaveLength(sends);
  });

  test("losing the claim to a close that has landed and gone by now is success", async () => {
    const signed = await signedClose();
    // The same close, relayed twice at once: the other request claimed it,
    // landed it and removed its row before this one's claim came back.
    const late: PendingCloseStore = {
      ...pending,
      claim: async () => {
        await setSale(owner.address, {
          phase: SalePhase.Closed,
          closedAt: NOW,
        });
        return false;
      },
    };
    expect(
      await relayCloseSale(ownerMember(), signed, deps({ pending: late }))
    ).toEqual({ status: "closed", launch: "launched" });
    expect(rpc.sends).toHaveLength(0);
  });

  test("relayed again after the program refused it, on a chain that left its nonce: reported, the row gone, nothing sent", async () => {
    const signed = await signedClose();
    rpc.landOnSend = 0;
    await relayCloseSale(ownerMember(), signed, deps());
    const [row] = await pending.list();
    // The settle job's resend landed it, and the program refused it.
    rpc.landWithError = true;
    rpc.failureKeepsNonce = true;
    rpc.landOnSend = rpc.sends.length + 1;
    await rpc.send(row.transaction as Base64EncodedWireTransaction);
    const sends = rpc.sends.length;

    await refused(
      relayCloseSale(ownerMember(), signed, deps()),
      "close_failed"
    );
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([]);
    // The look at an earlier relay's close searches the history.
    expect(rpc.statusQuestions.at(-1)?.[1]).toBe(true);
  });

  test("a row that can't be removed after the landing doesn't fail the answer", async () => {
    const stuck: PendingCloseStore = {
      ...pending,
      release: () => Promise.reject(new Error("The database is down")),
    };
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps({ pending: stuck })
    );
    expect(result).toMatchObject({ status: "closed", launch: "launched" });
    // The settle job finds the row and removes it.
    expect(await pending.list()).toHaveLength(1);
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 0,
      dropped: 0,
    });
  });

  test("a close after a lapse goes through like the first, a day after it", async () => {
    await setSale(owner.address, {
      phase: SalePhase.Closed,
      closedAt: NOW - CLOSE_LAPSE - REOPEN_WAIT,
    });
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps()
    );
    expect(result.status).toBe("closed");
    expect(rpc.sends).toHaveLength(1);
    expect((await saleOf(owner.address)).closedAt).toBe(NOW);
  });
});

// ---------------------------------------------------------------- the settle job

describe("relay: what step 10's fuzzing added", () => {
  /** The owner's close rewritten by `edit` (testing/v1-wire.ts reads and writes it), then signed by the owner. */
  async function rewritten(edit: (tx: V1) => V1) {
    const parsed = parseV1(
      Uint8Array.from(getBase64Encoder().encode(await craftedClose()))
    );
    if (!parsed.ok) throw new Error(parsed.why);
    return signAs(getBase64Decoder().decode(encodeV1(edit(parsed.tx))), owner);
  }

  test("an index past the accounts, in either instruction: 400, not a crash the route answers 502", async () => {
    for (const which of [0, 1]) {
      const wire = await rewritten((tx) => ({
        ...tx,
        instructions: tx.instructions.map((ix, i) =>
          i === which
            ? {
                ...ix,
                accounts: [tx.accounts.length + 2, ...ix.accounts.slice(1)],
              }
            : ix
        ),
      }));
      const error = await refused(
        relayCloseSale(ownerMember(), wire, deps()),
        "bad_transaction"
      );
      expect(error.message).toContain("doesn't have");
    }
    expectNothingSent();
  });

  test("config mask bits no setting has, and an account named twice", async () => {
    for (const edit of [
      (tx: V1): V1 => ({ ...tx, configMask: (tx.configMask | (1 << 7)) >>> 0 }),
      (tx: V1): V1 => ({
        ...tx,
        accounts: [...tx.accounts, tx.accounts[tx.accounts.length - 1]],
        header: {
          ...tx.header,
          readonlyNonSigners: tx.header.readonlyNonSigners + 1,
        },
      }),
    ]) {
      await refused(
        relayCloseSale(ownerMember(), await rewritten(edit), deps()),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });
});

describe("resendPendingCloses", () => {
  /** A pending close of `member`'s: relayed, not landed. */
  async function leavePending(member: CloseSaleMember, signer: Wallet) {
    rpc.landOnSend = 0;
    const result = await relayCloseSale(
      member,
      await signedClose(member, signer),
      deps()
    );
    expect(result.status).toBe("pending");
    return (await pending.list()).at(-1)!;
  }

  test("nothing pending: nothing to do", async () => {
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 0,
      dropped: 0,
    });
    expect(rpc.sends).toHaveLength(0);
  });

  test("a close that can still land is sent again, byte for byte, and stays", async () => {
    const row = await leavePending(ownerMember(), owner);
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 1,
      dropped: 0,
    });
    expect(rpc.sends.slice(sends)).toEqual([row.transaction]);
    expect(await pending.list()).toEqual([row]);
    // Its status was looked up in the history: the row can be old.
    expect(rpc.statusQuestions.at(-1)?.[1]).toBe(true);
    // The resend can land it; the next run then finds it landed.
    rpc.landOnSend = rpc.sends.length + 1;
    await resendPendingCloses(deps());
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 0,
      dropped: 0,
    });
    expect(await pending.list()).toEqual([]);
  });

  test("landed: the sale is closed and the close can't land anymore, so the row goes without another send", async () => {
    const row = await leavePending(ownerMember(), owner);
    // It landed, on a node that never shows its status.
    rpc.hideStatus = true;
    rpc.landOnSend = rpc.sends.length + 1;
    await rpc.send(row.transaction as Base64EncodedWireTransaction);
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 0,
      dropped: 0,
    });
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([]);
  });

  test("a close another one got ahead of is sent until the program has refused it; then its row goes", async () => {
    await leavePending(ownerMember(), owner);
    await leavePending(memberOf(OTHER_ID), other);
    const rows = await pending.list();
    // Other closes of theirs closed both sales, and one token is live by now.
    // Neither of these two has used its nonce: both can still land.
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    await setSale(other.address, { phase: SalePhase.Live, closedAt: NOW });
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 2,
      dropped: 0,
    });
    expect(rpc.sends.slice(sends)).toEqual(rows.map((row) => row.transaction));
    expect(await pending.list()).toEqual(rows);

    // The owner's lands in the next run: the program refuses it, and that
    // uses up its nonce.
    rpc.landOnSend = rpc.sends.length + 1;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 2,
      dropped: 0,
    });
    expect(await nonceOf(pool[0])).not.toBe(closeOf(rows[0].transaction).nonce);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);

    // Now it can't land anymore: its row goes without another send. The
    // other one is still sent.
    const sent = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 1,
      dropped: 0,
    });
    expect(rpc.sends.slice(sent)).toEqual([rows[1].transaction]);
    expect(await pending.list()).toEqual([rows[1]]);
  });

  test("a refused close on a chain that leaves the nonce as it was is done all the same", async () => {
    const row = await leavePending(ownerMember(), owner);
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    // Surfpool 1.7.0: the refused close is confirmed, its nonce unchanged.
    rpc.failureKeepsNonce = true;
    rpc.landOnSend = rpc.sends.length + 1;
    await resendPendingCloses(deps());
    expect<string | undefined>(await nonceOf(pool[0])).toBe(
      closeOf(row.transaction).nonce
    );
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 0,
      dropped: 0,
    });
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([]);
  });

  test("landed: the signature is confirmed, even where the token state isn't read as closed yet", async () => {
    const row = await leavePending(ownerMember(), owner);
    rpc.landOnSend = rpc.sends.length + 1;
    await rpc.send(row.transaction as Base64EncodedWireTransaction);
    // A node that still serves the old token state.
    await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 1,
      pending: 0,
      dropped: 0,
    });
  });

  test("dropped: the nonce moved on without the close", async () => {
    await leavePending(ownerMember(), owner);
    writeNonceAccount(pool[0], payer.address);
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 0,
      dropped: 1,
    });
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([]);
  });

  test("dropped: the nonce account is gone, or under another authority", async () => {
    await leavePending(ownerMember(), owner);
    await leavePending(memberOf(OTHER_ID), other);
    const [first, second] = await pending.list();
    chain.accounts.delete(first.nonceAccount as Address);
    writeNonceAccount(
      second.nonceAccount as Address,
      other.address,
      (await nonceOf(second.nonceAccount as Address))! as string as Address
    );
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 0,
      dropped: 2,
    });
  });

  test("dropped: the close landed and the program refused it, whether or not the nonce moved", async () => {
    for (const keepsNonce of [false, true]) {
      const row = await leavePending(ownerMember(), owner);
      rpc.landWithError = true;
      rpc.failureKeepsNonce = keepsNonce;
      rpc.landOnSend = rpc.sends.length + 1;
      await rpc.send(row.transaction as Base64EncodedWireTransaction);
      const sends = rpc.sends.length;
      expect(await resendPendingCloses(deps())).toEqual({
        landed: 0,
        pending: 0,
        dropped: 1,
      });
      expect(rpc.sends).toHaveLength(sends);
      expect(await pending.list()).toEqual([]);
      rpc.landWithError = false;
    }
  });

  test("dropped: a row that isn't a signed close on its own nonce account", async () => {
    const row = await leavePending(ownerMember(), owner);
    await pending.release(row);
    // Not a transaction; a close stored under another nonce account; a close
    // without Bench's signature.
    await pending.claim({ nonceAccount: pool[1], transaction: "not base64!" });
    await pending.claim({
      nonceAccount: pool[2],
      transaction: row.transaction,
    });
    const unsigned = decode(row.transaction);
    await pending.claim({
      nonceAccount: pool[0],
      transaction: getBase64EncodedWireTransaction({
        ...unsigned,
        signatures: { ...unsigned.signatures, [payer.address]: null },
      } as Transaction),
    });
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 0,
      dropped: 3,
    });
    expect(rpc.sends).toHaveLength(sends);
    expect(await pending.list()).toEqual([]);
  });

  test("a chain that doesn't answer leaves every row, and each is still sent again", async () => {
    await leavePending(ownerMember(), owner);
    await leavePending(memberOf(OTHER_ID), other);
    const rows = await pending.list();
    chain.failReads = true;
    const sends = rpc.sends.length;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 2,
      dropped: 0,
    });
    expect(rpc.sends.slice(sends)).toEqual(rows.map((row) => row.transaction));
    // Nor does an RPC that refuses the send remove anything.
    rpc.sendThrows = true;
    expect(await resendPendingCloses(deps())).toEqual({
      landed: 0,
      pending: 2,
      dropped: 0,
    });
    expect(await pending.list()).toEqual(rows);
  });

  test("every row is judged on its own: counts only, and nothing logged", async () => {
    const row = await leavePending(ownerMember(), owner);
    await leavePending(memberOf(OTHER_ID), other);
    await pending.claim({ nonceAccount: pool[2], transaction: "junk" });
    // The owner's has landed, the other's is on its way, the third is junk.
    rpc.landOnSend = rpc.sends.length + 1;
    await rpc.send(row.transaction as Base64EncodedWireTransaction);
    const counts = await resendPendingCloses(deps());
    expect(counts).toEqual({ landed: 1, pending: 1, dropped: 1 });
    expect(Object.keys(counts).sort()).toEqual([
      "dropped",
      "landed",
      "pending",
    ]);
    expect((await pending.list()).map((row) => row.nonceAccount)).toEqual([
      pool[1],
    ]);
    expect(logged).toEqual([]);
  });

  test("it needs neither Bench's payer nor a member: only the chain, the RPC and the rows", async () => {
    await leavePending(ownerMember(), owner);
    payer.signed.length = 0;
    expect(
      await resendPendingCloses({
        accounts: chainAccounts(),
        rpc,
        pending,
        now: () => NOW,
      })
    ).toEqual({ landed: 0, pending: 1, dropped: 0 });
    expect(payer.signed).toHaveLength(0);
  });
});
