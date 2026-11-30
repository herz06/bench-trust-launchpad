import { SECRET_RPC_URL } from "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createNoopSigner,
  createTransactionMessage,
  decompileTransactionMessage,
  generateKeyPair,
  getAddressDecoder,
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
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type Transaction,
  type V1TransactionConfig,
} from "@solana/kit";
import { checkPreparedClose } from "../close-sale/client";
import {
  encodeV1,
  LONE_FEE_BIT_VARIANTS,
  parseV1,
  withLoneFeeBit,
  type V1,
} from "../testing/v1-wire";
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
  CLOSE_RELAY_BUDGET_MS,
  CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  CLOSE_SALE_FEE_LAMPORTS,
  CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  CLOSE_SALE_PRIORITY_FEE_LAMPORTS,
  CloseSaleError,
  MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE,
  PREPARE_AGAIN_CODES,
  prepareCloseSale,
  relayCloseSale,
  type CloseSaleDependencies,
  type CloseSaleMember,
  type CloseSaleRpc,
  type LaunchOutcome,
} from "./close-sale-relay";
import { DLMM_LAUNCH_MIN_PAYER_LAMPORTS } from "./dlmm-launch-chain";
import { fillPreparationLamports } from "./launcher";
import { effectivePhase } from "./launch-chain";
import {
  createRpcPullSubmitter,
  type PullOutcome,
  type PullRpc,
  type PullSubmitter,
} from "./pull-submitter";
import { createCloseSaleRpc } from "./close-sale-runtime";
import {
  createInFlight,
  createRefusalCap,
  type RefusalCap,
} from "./rate-limit";
import { SIMULATION_PASSED, silentNode } from "./test-silent-node";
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
const RECENT_BLOCKHASHES =
  "SysvarRecentB1ockHashes11111111111111111111" as Address;
const NOW = 1_800_000_000n;
const MINT = addressOf(44);
const MINT2 = addressOf(46);
const URI = `https://arweave.net/${"A".repeat(43)}`;
const OWNER_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_ID = "22222222-2222-4222-8222-222222222222";
const SOL = 1_000_000_000n;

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
let rpc: FakeRpc;
let guard: ReturnType<typeof createInFlight>;
let launches: Array<{ owner: Address; mint: Address }>;
let launchOutcome: () => Promise<LaunchOutcome>;
/** The fake clock, in milliseconds: sleeping moves it. */
let time: number;
/** The chain's block height now: each blockhash lands transactions up to its own last valid height. */
let height: bigint;
/** Each blockhash's last valid block height, as getLatestBlockhash answers it. */
let lastValidHeights: Map<string, bigint>;
/**
 * Blockhashes a transaction can still land with: those whose last valid
 * height the chain hasn't passed. Running one out moves the chain past it
 * (and past every older one).
 */
const validBlockhashes = {
  has: (blockhash: string) => {
    const last = lastValidHeights.get(blockhash);
    return last !== undefined && height <= last;
  },
  delete: (blockhash: string) => {
    const last = lastValidHeights.get(blockhash);
    if (last !== undefined && height <= last) height = last + 1n;
  },
};
/** What the RPC answers for a recent blockhash now. */
let currentBlockhash: Blockhash;
let blockhashCounter: number;

/** A fresh blockhash, valid from now on for 150 blocks, and the one the RPC gives out next. */
function freshBlockhash(): Blockhash {
  blockhashCounter += 1;
  const bytes = new Uint8Array(32).fill(200);
  new DataView(bytes.buffer).setUint32(0, blockhashCounter);
  currentBlockhash = getAddressDecoder().decode(bytes) as string as Blockhash;
  lastValidHeights.set(currentBlockhash, height + 150n);
  return currentBlockhash;
}

/** The signature of the close `signed` once Bench's payer signs it (recorded as a signature of the payer's). */
async function closeSignatureOf(signed: string): Promise<Signature> {
  const decoded = decode(signed);
  return getSignatureFromTransaction({
    ...decoded,
    signatures: {
      ...decoded.signatures,
      [payer.address]: await payer.sign(new Uint8Array(decoded.messageBytes)),
    },
  });
}

/**
 * The last valid block height of the blockhash `wire` names, as prepare
 * answered it; for bytes that aren't a close, the current blockhash's.
 */
function lastValidOf(wire: string): bigint {
  let blockhash: string = currentBlockhash;
  try {
    blockhash = closeOf(wire).blockhash;
  } catch {
    // Not a close: what the browser would have been given anyway.
  }
  return lastValidHeights.get(blockhash) ?? 0n;
}

/** The slot a height is read at, on the fake chain. */
const slotAt = (blockHeight: bigint) => 5_000_000n + blockHeight;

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

/** What a close names: its blockhash, and its owner. */
function closeOf(wire: string) {
  const { compiled, message } = messageOf(wire);
  return {
    blockhash: compiled.lifetimeToken as string,
    owner: message.instructions[0].accounts![0].address,
  };
}

/** A close the program refused for another reason than a closed sale. */
const PROGRAM_ERROR = { InstructionError: [0, { Custom: 6054 }] };
/** The program's refusal of a close because the sale isn't open (SaleNotOpen, 6043). */
const SALE_NOT_OPEN = { InstructionError: [0, { Custom: 6043 }] };

type FakeRpc = CloseSaleRpc &
  PullRpc & {
    simulations: string[];
    /** Whether each simulation ran on the node's own latest blockhash. */
    replacedBlockhash: boolean[];
    /**
     * The simulation's node is behind: it doesn't know the close's blockhash
     * yet, so only a simulation on its own latest blockhash runs.
     */
    simulationBehind?: boolean;
    sends: string[];
    statusQuestions: Signature[];
    /** The slot each status question was held to, or undefined. */
    statusFloors: (bigint | undefined)[];
    /** How often the chain's height was asked for. */
    heightQuestions: number;
    simulationError?: unknown;
    simulateThrows?: boolean;
    latestThrows?: boolean;
    sendThrows?: boolean;
    statusThrows?: boolean;
    heightThrows?: boolean;
    /** The height's node is this many blocks behind the chain. */
    heightBehind?: bigint;
    /** A status question held to a slot gets an answer from a node behind it: none. */
    statusBehind?: boolean;
    /** Which send lands, counting from 1; 0: none. */
    landOnSend: number;
    /** Every send lands, each signature once: for closes relayed side by side. */
    landEvery?: boolean;
    /** The blockhash runs out right after this send, counting from 1; 0: never. */
    expireOnSend: number;
    /** The landing close is refused by the program. */
    landWithError?: boolean;
    /** The landing's status never shows (an RPC that lost it). */
    hideStatus?: boolean;
    /** Runs inside a send, before anything lands. */
    beforeLanding?: () => Promise<void> | void;
  };

/**
 * Runs a sent close on the fake chain the way a cluster does: only while its
 * blockhash is valid, and once. A landing closes the sale; refused by the
 * program, it changes nothing. The program refuses a close of a sale that
 * isn't open, as close_sale does.
 */
function fakeRpc(): FakeRpc {
  const statuses = new Map<Signature, { confirmed: boolean; err: unknown }>();
  /** A cluster runs a transaction once: these have run. */
  const ran = new Set<Signature>();
  const fake: FakeRpc = {
    simulations: [],
    replacedBlockhash: [],
    sends: [],
    statusQuestions: [],
    statusFloors: [],
    heightQuestions: 0,
    landOnSend: 1,
    expireOnSend: 0,
    async latestBlockhash() {
      if (fake.latestThrows) throw new Error("The RPC is down");
      return {
        blockhash: currentBlockhash,
        lastValidBlockHeight: lastValidHeights.get(currentBlockhash)!,
      };
    },
    async simulate(transaction, options) {
      if (fake.simulateThrows) throw new Error("The RPC is down");
      fake.simulations.push(transaction);
      const replaced = options?.replaceRecentBlockhash === true;
      fake.replacedBlockhash.push(replaced);
      if (
        !replaced &&
        (fake.simulationBehind ||
          !validBlockhashes.has(closeOf(transaction).blockhash))
      )
        return { err: "BlockhashNotFound", logs: null };
      return fake.simulationError
        ? { err: fake.simulationError, logs: ["Program log: refused"] }
        : { err: null, logs: ["Program log: Instruction: CloseSale"] };
    },
    async chainHeight() {
      fake.heightQuestions += 1;
      if (fake.heightThrows) throw new Error("The RPC is down");
      const seen = height - (fake.heightBehind ?? 0n);
      return { blockHeight: seen, slot: slotAt(seen) };
    },
    async send(transaction) {
      if (fake.sendThrows) throw new Error("The RPC is down");
      fake.sends.push(transaction);
      const close = closeOf(transaction);
      const signature = getSignatureFromTransaction(decode(transaction));
      await fake.beforeLanding?.();
      const lands =
        !ran.has(signature) &&
        (fake.landEvery ||
          (fake.landOnSend !== 0 && fake.sends.length === fake.landOnSend)) &&
        validBlockhashes.has(close.blockhash);
      if (fake.expireOnSend !== 0 && fake.sends.length >= fake.expireOnSend)
        validBlockhashes.delete(close.blockhash);
      if (!lands) return;
      ran.add(signature);
      const open =
        effectivePhase(await saleOf(close.owner), NOW) === SalePhase.Open;
      if (fake.landWithError || !open) {
        statuses.set(signature, {
          confirmed: true,
          err: open ? PROGRAM_ERROR : SALE_NOT_OPEN,
        });
        return;
      }
      await setSale(close.owner, { phase: SalePhase.Closed, closedAt: NOW });
      if (!fake.hideStatus)
        statuses.set(signature, { confirmed: true, err: null });
    },
    async signatureStatus(signature, options) {
      fake.statusQuestions.push(signature);
      fake.statusFloors.push(options?.minContextSlot);
      if (fake.statusThrows) throw new Error("The RPC is down");
      if (options?.minContextSlot !== undefined && fake.statusBehind)
        throw new Error("The node hasn't reached the slot");
      return statuses.get(signature) ?? null;
    },
  };
  return fake;
}

const sleep = async (ms: number) => {
  time += ms;
};

/** The real sender (pull-submitter.ts, its plain path) on the fake RPC and clock. */
const sender = (): PullSubmitter =>
  createRpcPullSubmitter({ rpc }, { sleep, now: () => time });

function deps(
  overrides: Partial<CloseSaleDependencies> = {}
): CloseSaleDependencies {
  const wallets: Record<string, Address> = {
    [OWNER_ID]: owner.address,
    [OTHER_ID]: other.address,
  };
  return {
    accounts: chain.reader,
    memberWallet: async (id) => wallets[id] ?? null,
    allow: () => true,
    inFlight: guard,
    benchPayer: payer,
    rpc,
    sender: sender(),
    launch: async (token) => {
      launches.push(token);
      return launchOutcome();
    },
    now: () => NOW,
    timing: {
      // A real timer, never reached unless a test's launch hangs.
      launchWaitMs: 5_000,
      nowMs: () => time,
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
  height = 1_000n;
  lastValidHeights = new Map();
  blockhashCounter = 0;
  freshBlockhash();
  rpc = fakeRpc();
  guard = createInFlight();
  launches = [];
  launchOutcome = async () => "launched";
  time = 1_000_000;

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
  // No refusal names a wallet or a token.
  for (const named of [owner.address, other.address, MINT])
    expect((error as CloseSaleError).message).not.toContain(named);
  return error as CloseSaleError;
}

const ownerMember = () => memberOf(OWNER_ID);

/** The owner's close, prepared and signed in their "browser". */
async function signedClose(member = ownerMember(), signer = owner) {
  const { transaction } = await prepareCloseSale(member, deps());
  return await signAs(transaction, signer);
}

/** The close's fixed priority fee, as a number of its own: a change of the constant has to change this too. */
const CLOSE_PRIORITY_FEE = 100_000n;
const BUDGET: V1TransactionConfig = {
  computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT,
  loadedAccountsDataSizeLimit: CLOSE_SALE_LOADED_ACCOUNTS_DATA_SIZE_LIMIT,
  priorityFeeLamports: CLOSE_PRIORITY_FEE,
};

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

/** A hand-built v1 transaction, unsigned, with exactly the instructions given. */
function craft(
  instructions: Instruction[],
  options: {
    blockhash?: string;
    feePayer?: Address;
    config?: V1TransactionConfig;
  } = {}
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
          blockhash: (options.blockhash ?? currentBlockhash) as Blockhash,
          lastValidBlockHeight: 1_000n,
        },
        m
      ),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => setTransactionMessageConfig(options.config ?? BUDGET, m)
  );
  return getBase64EncodedWireTransaction(compileTransaction(message));
}

/** The owner's close on the current blockhash, built by hand. */
async function craftedClose(
  change: {
    instructions?: (standard: Instruction[]) => Instruction[];
    feePayer?: Address;
    config?: V1TransactionConfig;
    blockhash?: string;
  } = {}
): Promise<string> {
  const standard = [await closeInstruction(owner.address)];
  return craft(change.instructions?.(standard) ?? standard, change);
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
  test("close_sale alone on a recent blockhash, paid by Bench's payer: nothing signed, nothing kept", async () => {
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
    // The blockhash the RPC gave, where a durable nonce stood until 2026-11-15.
    expect(compiled.lifetimeToken as string).toBe(currentBlockhash);

    expect(message.instructions).toHaveLength(1);
    const [close] = message.instructions;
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
      {
        address: address("Sysvar1nstructions1111111111111111111111111"),
        role: AccountRole.READONLY,
      },
    ]);

    // Simulated, unsigned; nothing sent or signed.
    expect(rpc.simulations).toEqual([transaction]);
    expectNothingSent();
  });

  test("each prepare is on the blockhash of its moment, and keeps nothing", async () => {
    const first = await prepareCloseSale(ownerMember(), deps());
    const blockhash = currentBlockhash;
    freshBlockhash();
    const second = await prepareCloseSale(ownerMember(), deps());
    expect(closeOf(first.transaction).blockhash).toBe(blockhash);
    expect(closeOf(second.transaction).blockhash).toBe(currentBlockhash);
    expect(second.transaction).not.toBe(first.transaction);
    expectNothingSent();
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
    expect(messageOf(transaction).message.instructions[0].accounts![2]).toEqual(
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
    // own fee (two signatures and, since 2026-11-30, its priority fee): a
    // close that passes doesn't leave its launch waiting for SOL. Since step
    // 15 the fill's preparation too, for the sale's orders.
    expect(MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE).toBe(
      DLMM_LAUNCH_MIN_PAYER_LAMPORTS + 10_000n + CLOSE_PRIORITY_FEE
    );
    const needed =
      MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE +
      (await fillPreparationLamports(
        (await saleOf(owner.address)).depositors,
        chain.reader
      ));
    setBalance(payer.address, needed - 1n);
    await refused(prepareCloseSale(ownerMember(), deps()), "payer_low");
    chain.accounts.delete(payer.address);
    await refused(prepareCloseSale(ownerMember(), deps()), "payer_low");
    setBalance(payer.address, needed);
    await prepareCloseSale(ownerMember(), deps());
  });

  test("while new launches go to DLMM Pro, Bench's payer must hold what a DLMM Pro launch asks for, its fill's preparation and the close's fee", async () => {
    const dlmmMinimum =
      DLMM_LAUNCH_MIN_PAYER_LAMPORTS + 10_000n + CLOSE_PRIORITY_FEE;
    expect(MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE).toBe(dlmmMinimum);
    expect(dlmmMinimum).toBe(85_110_000n);
    const needed =
      dlmmMinimum +
      (await fillPreparationLamports(
        (await saleOf(owner.address)).depositors,
        chain.reader
      ));

    setBalance(payer.address, needed - 1n);
    await refused(prepareCloseSale(ownerMember(), deps()), "payer_low");
    setBalance(payer.address, needed);
    const signed = await signedClose();
    // The relay asks again before it signs anything.
    setBalance(payer.address, needed - 1n);
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "payer_low"
    );
    expectNothingSent();
  });

  test("an RPC that gives no blockhash: refused, nothing simulated", async () => {
    rpc.latestThrows = true;
    const error = await refused(
      prepareCloseSale(ownerMember(), deps()),
      "send_failed"
    );
    expect(error.message).toContain("blockhash");
    expect(rpc.simulations).toHaveLength(0);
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
});

// ---------------------------------------------------------------- the relay

describe("relay", () => {
  test("the member's signed close: simulated, signed by Bench's payer, sent, landed, launched", async () => {
    const signed = await signedClose();
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );

    // Simulated exactly as the member sent it: without Bench's signature.
    expect(rpc.simulations.slice(1)).toEqual([signed]);
    expect(decode(signed).signatures[payer.address]).toBeNull();
    // Bench's payer signed that message, once.
    expect(payer.signed).toHaveLength(1);
    expect(payer.signed[0]).toEqual(
      new Uint8Array(decode(signed).messageBytes)
    );
    // Sent once, fully signed, the same message.
    expect(rpc.sends).toHaveLength(1);
    await expectBothSignatures(rpc.sends[0]);
    expect(decode(rpc.sends[0]).messageBytes).toEqual(
      decode(signed).messageBytes
    );

    expect(result).toEqual({
      status: "closed",
      signature: getSignatureFromTransaction(decode(rpc.sends[0])),
      launch: "launched",
    });
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);
    // The launch was asked for this owner's token.
    expect(launches).toEqual([{ owner: owner.address, mint: MINT }]);
  });

  test("sends the same bytes again until they land", async () => {
    rpc.landOnSend = 3;
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps(),
      lastValidOf(await signedClose())
    );
    expect(result.status).toBe("closed");
    expect(rpc.sends).toHaveLength(3);
    expect(new Set(rpc.sends).size).toBe(1);
    expect(payer.signed).toHaveLength(1);
  });

  test("a send the RPC refuses is tried again", async () => {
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
      deps(),
      lastValidOf(await signedClose())
    );
    expect(result.status).toBe("closed");
    expect(calls).toBe(3);
  });

  test("the blockhash runs out before the close lands: expired by block height, once a node past it doesn't know the close; prepare again", async () => {
    rpc.landOnSend = 0;
    rpc.expireOnSend = 3;
    const signed = await signedClose();
    const error = await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "expired"
    );
    expect(PREPARE_AGAIN_CODES).toContain(error.code);
    expect(rpc.sends).toHaveLength(3);
    expect(new Set(rpc.sends).size).toBe(1);
    // The last look at the close's own status was held to the slot the
    // height past its last block was read at (the second review's H-17).
    expect(rpc.statusFloors.at(-1)).toBe(slotAt(height));
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Open);
    expect(launches).toEqual([]);

    // A fresh close, prepared and signed again, goes through.
    freshBlockhash();
    rpc.landOnSend = rpc.sends.length + 1;
    rpc.expireOnSend = 0;
    const fresh = await signedClose();
    const result = await relayCloseSale(
      ownerMember(),
      fresh,
      deps(),
      lastValidOf(fresh)
    );
    expect(result.status).toBe("closed");
  });

  test("a close that landed in the last moment, without its status ever showing, is found in the token state", async () => {
    rpc.landOnSend = 3;
    rpc.expireOnSend = 3;
    rpc.hideStatus = true;
    const signed = await signedClose();
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );
    // Closed, but not known to be by this signature.
    expect(result).toEqual({ status: "closed", launch: "launched" });
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Closed);
    expect(launches).toHaveLength(1);
  });

  test("an RPC that stops answering mid-send: pending; asked again with the same close, the relay says what became of it", async () => {
    const signed = await signedClose();
    rpc.landOnSend = 0;
    rpc.beforeLanding = () => {
      rpc.statusThrows = true;
      rpc.heightThrows = true;
    };
    const first = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );
    expect(first).toEqual({
      status: "pending",
      signature: getSignatureFromTransaction(decode(rpc.sends[0])),
    });
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Open);
    expect(launches).toEqual([]);

    // The RPC is back. The same close, asked about again: Bench's payer signs
    // it the same way, so it is the very same transaction, and it lands.
    rpc.beforeLanding = undefined;
    rpc.statusThrows = false;
    rpc.heightThrows = false;
    rpc.landOnSend = rpc.sends.length + 1;
    const second = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );
    expect(second).toEqual({
      status: "closed",
      signature: (first as { signature: Signature }).signature,
      launch: "launched",
    });
    expect(new Set(rpc.sends).size).toBe(1);
  });

  test("asked about again once the chain is past its last block: expired, with nothing signed or sent", async () => {
    const signed = await signedClose();
    validBlockhashes.delete(closeOf(signed).blockhash);
    const error = await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "expired"
    );
    expect(error.message).toContain("prepare it again");
    expect(rpc.simulations).toHaveLength(1); // prepare's
    expectNothingSent();
    // Nothing of Bench's was asked about either: no signature was made.
    expect(rpc.statusQuestions).toHaveLength(0);
  });

  test("asked about again once it ran out, the sale closed meanwhile by it or another close: closed, nothing signed or sent", async () => {
    const signed = await signedClose();
    validBlockhashes.delete(closeOf(signed).blockhash);
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({ status: "closed", launch: "launched" });
    expectNothingSent();
  });

  test("H-17: a node behind answers a lower height, which can't call the close run out; it is sent again until a verdict", async () => {
    // The chain is past the close's last block only for a node that is up
    // to date; the one that answers the height is 200 blocks behind.
    rpc.landOnSend = 0;
    rpc.heightBehind = 200n;
    rpc.expireOnSend = 2;
    const signed = await signedClose();
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps({
        // Sent until the relay's time is up: what became of it is unknown.
        timing: { launchWaitMs: 5_000, nowMs: () => time },
      }),
      lastValidOf(signed)
    );
    expect(result).toMatchObject({ status: "pending" });
    // Offered again and again, never called run out by the lagging node.
    expect(rpc.sends.length).toBeGreaterThan(10);
    expect(rpc.statusFloors.every((floor) => floor === undefined)).toBe(true);
  });

  test("a simulation that doesn't know the blockhash, from a node behind it: pending, with nothing signed or sent; asked again it lands", async () => {
    rpc.simulationBehind = true;
    // Prepare's simulation runs on the node's own latest blockhash, so the
    // node being behind doesn't stop it; the relay's runs on the close's.
    const signed = await signedClose();
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({ status: "pending" });
    expect(rpc.replacedBlockhash).toEqual([true, false]);
    expectNothingSent();
    // Asked again once the simulation's node has caught up: it lands.
    rpc.simulationBehind = false;
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );
    expect(result).toMatchObject({ status: "closed", launch: "launched" });
    expect(rpc.sends).toHaveLength(1);
  });

  test("a simulation that doesn't know the blockhash, the chain past its last block by the next look: expired, nothing signed or sent", async () => {
    const signed = await signedClose();
    // The relay's own height comes from a node behind the expiry; the
    // simulation's is past it, and so is the next height.
    let asked = 0;
    const chainHeight = rpc.chainHeight;
    rpc.chainHeight = async () => {
      asked += 1;
      if (asked === 1) return { blockHeight: lastValidOf(signed), slot: 1n };
      return await chainHeight();
    };
    validBlockhashes.delete(closeOf(signed).blockhash);
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "expired"
    );
    rpc.chainHeight = chainHeight;
    expect(asked).toBe(2);
    expect(rpc.sends).toHaveLength(0);
  });

  test("the sender's own verdict, expired by block height: the token says whether another close closed the sale; otherwise expired", async () => {
    const signed = await signedClose();
    await refused(
      relayCloseSale(
        ownerMember(),
        signed,
        deps({ sender: stubSender({ status: "expired" }) }),
        lastValidOf(signed)
      ),
      "expired"
    );
    const closedMeanwhile = await relayCloseSale(
      ownerMember(),
      signed,
      deps({
        sender: stubSender({ status: "expired" }, () =>
          setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW })
        ),
      }),
      lastValidOf(signed)
    );
    expect(closedMeanwhile).toEqual({ status: "closed", launch: "launched" });
  });

  test("the sender is handed the close's last valid height and what is left of the relay's time (the second review's H-17 and H-33)", async () => {
    const signed = await signedClose();
    let seen: { lastValidBlockHeight: bigint; deadline?: number } | undefined;
    const started = time;
    await relayCloseSale(
      ownerMember(),
      signed,
      deps({
        sender: {
          async submit(submission, limits) {
            seen = {
              lastValidBlockHeight: submission.lastValidBlockHeight,
              deadline: limits?.deadline,
            };
            return { status: "landed" };
          },
        },
      }),
      lastValidOf(signed)
    );
    expect(seen).toEqual({
      lastValidBlockHeight: lastValidOf(signed),
      deadline: started + CLOSE_RELAY_BUDGET_MS,
    });
  });

  test("asked again about a close that landed already (the simulation says AlreadyProcessed): its own status decides, never the token (the second review's H-29)", async () => {
    const signed = await signedClose();
    const signatureOf = () => closeSignatureOf(signed);
    rpc.simulationError = "AlreadyProcessed";
    const statusOf = rpc.signatureStatus;
    const answering = (answer: { confirmed: boolean; err: unknown } | null) => {
      rpc.signatureStatus = async (_signature, options) => {
        expect(
          (options as { searchHistory?: boolean } | undefined)?.searchHistory
        ).toBe(true);
        return answer;
      };
    };
    // Landed and took: closed, though a lagging node shows the token open.
    answering({ confirmed: true, err: null });
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({
      status: "closed",
      signature: await signatureOf(),
      launch: "launched",
    });
    // Landed refused because another close had closed the sale: closed.
    answering({ confirmed: true, err: SALE_NOT_OPEN });
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({ status: "closed", launch: "launched" });
    // Landed refused for another reason: close_failed, the sale is open.
    answering({ confirmed: true, err: PROGRAM_ERROR });
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "close_failed"
    );
    // Not known (yet) where the RPC answered: pending, never close_failed.
    answering(null);
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({ status: "pending", signature: await signatureOf() });
    rpc.signatureStatus = statusOf;
    expect(rpc.sends).toHaveLength(0);
  });

  test("a height the RPC doesn't answer leaves it to the simulation", async () => {
    rpc.heightThrows = true;
    const signed = await signedClose();
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps({ sender: stubSender({ status: "landed" }) }),
      lastValidOf(signed)
    );
    expect(result.status).toBe("closed");
  });

  test("refuses who isn't signed in, a flood, a member without a wallet, and what isn't a transaction", async () => {
    const signed = await signedClose();
    await refused(
      relayCloseSale(null, signed, deps(), lastValidOf(signed)),
      "signed_out"
    );
    await refused(
      relayCloseSale(
        ownerMember(),
        signed,
        deps({ allow: () => false }),
        lastValidOf(signed)
      ),
      "rate_limited"
    );
    await refused(
      relayCloseSale(
        memberOf("33333333-3333-4333-8333-333333333333"),
        signed,
        deps(),
        lastValidOf(signed)
      ),
      "no_wallet"
    );
    await refused(
      relayCloseSale(
        ownerMember(),
        "not base64!",
        deps(),
        lastValidOf("not base64!")
      ),
      "bad_transaction"
    );
    // A byte after the transaction's own.
    const longer = getBase64Decoder().decode(
      Uint8Array.from([...getBase64Encoder().encode(signed), 0])
    );
    await refused(
      relayCloseSale(ownerMember(), longer, deps(), lastValidOf(longer)),
      "bad_transaction"
    );
    expectNothingSent();
  });

  test("refuses a missing or forged member signature, and a filled-in Bench slot", async () => {
    const { transaction } = await prepareCloseSale(ownerMember(), deps());
    await refused(
      relayCloseSale(
        ownerMember(),
        transaction,
        deps(),
        lastValidOf(transaction)
      ),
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
      relayCloseSale(ownerMember(), forged, deps(), lastValidOf(forged)),
      "bad_transaction"
    );
    expect(error.message).toContain("signature");
    const prefilled = await signAs(await signAs(transaction, owner), payer);
    payer.signed.length = 0;
    await refused(
      relayCloseSale(ownerMember(), prefilled, deps(), lastValidOf(prefilled)),
      "bad_transaction"
    );
    expectNothingSent();
  });

  test("refuses another member relaying the owner's close, and a close of another member's sale", async () => {
    const signed = await signedClose();
    await refused(
      relayCloseSale(memberOf(OTHER_ID), signed, deps(), lastValidOf(signed)),
      "not_own_wallet"
    );
    // The other member's own signature on a close of the owner's sale.
    const crafted = await signAs(
      craft([await closeInstruction(owner.address)]),
      other
    );
    await refused(
      relayCloseSale(memberOf(OTHER_ID), crafted, deps(), lastValidOf(crafted)),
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
      deps(),
      lastValidOf(await signAs(await craftedClose(), owner))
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
          { blockhash: currentBlockhash, lastValidBlockHeight: 1_000n },
          m
        ),
      (m) =>
        appendTransactionMessageInstructions(
          [
            {
              programAddress: SYSTEM,
              accounts: [
                { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
              ],
              data: new Uint8Array([2, 0, 0, 0]),
            },
          ],
          m
        )
    );
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        getBase64EncodedWireTransaction(compileTransaction(message)),
        deps(),
        lastValidOf(
          getBase64EncodedWireTransaction(compileTransaction(message))
        )
      ),
      "bad_transaction"
    );
    expect(error.message).toContain("version 1");
  });

  test("refuses another fee payer", async () => {
    // The member pays: Bench would pay nothing, but nor would it sign.
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        await signAs(await craftedClose({ feePayer: owner.address }), owner),
        deps(),
        lastValidOf(
          await signAs(await craftedClose({ feePayer: owner.address }), owner)
        )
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
      { ...BUDGET, priorityFeeLamports: CLOSE_PRIORITY_FEE + 1n },
      { ...BUDGET, heapSize: 64 * 1024 },
    ];
    for (const config of configs) {
      await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ config }), owner),
          deps(),
          lastValidOf(await signAs(await craftedClose({ config }), owner))
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });

  test("refuses a budget other than the close's own, even within the caps: Bench pays the close's own priority fee for a member's client, and no other", async () => {
    // The fee itself is a number of this test's own, and the constant's.
    expect(CLOSE_SALE_PRIORITY_FEE_LAMPORTS).toBe(CLOSE_PRIORITY_FEE);
    expect(CLOSE_SALE_FEE_LAMPORTS).toBe(10_000n + CLOSE_PRIORITY_FEE);
    // None at all (a close from before 2026-11-30), zero, less, more.
    const { priorityFeeLamports: _fee, ...withoutFee } = BUDGET;
    void _fee;
    const otherFees: V1TransactionConfig[] = [
      withoutFee,
      ...[
        0n,
        1n,
        20_000n,
        CLOSE_PRIORITY_FEE - 1n,
        CLOSE_PRIORITY_FEE + 1n,
        10n * CLOSE_PRIORITY_FEE,
      ].map((priorityFeeLamports) => ({ ...BUDGET, priorityFeeLamports })),
    ];
    for (const config of otherFees) {
      const error = await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ config }), owner),
          deps(),
          lastValidOf(await signAs(await craftedClose({ config }), owner))
        ),
        "bad_transaction"
      );
      // The budget's own check says so, before the close is compared with
      // the one Bench builds: its words, not the later comparison's.
      expect(error.message).toBe(
        "Bench pays this transaction's fee, so it carries Bench's own priority fee and no other"
      );
    }
    const configs: V1TransactionConfig[] = [
      {
        computeUnitLimit: 20_000,
        loadedAccountsDataSizeLimit: 1024 * 1024,
        priorityFeeLamports: CLOSE_PRIORITY_FEE,
      },
      { ...BUDGET, computeUnitLimit: CLOSE_SALE_COMPUTE_UNIT_LIMIT - 1 },
    ];
    for (const config of configs) {
      const error = await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ config }), owner),
          deps(),
          lastValidOf(await signAs(await craftedClose({ config }), owner))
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
      deps(),
      lastValidOf(await signAs(await craftedClose({ config: BUDGET }), owner))
    );
    expect(result.status).toBe("closed");
  });

  test("refuses anything riding along", async () => {
    // A transfer from Bench's payer, before or after.
    const ride: Instruction = {
      programAddress: SYSTEM,
      accounts: [
        { address: payer.address, role: AccountRole.WRITABLE_SIGNER },
        { address: owner.address, role: AccountRole.WRITABLE },
      ],
      data: new Uint8Array([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0]),
    };
    const shapes: Array<(standard: Instruction[]) => Instruction[]> = [
      ([close]) => [ride, close],
      ([close]) => [close, ride],
      ([close]) => [close, close],
      () => [ride],
    ];
    for (const instructions of shapes) {
      const error = await refused(
        relayCloseSale(
          ownerMember(),
          await signAs(await craftedClose({ instructions }), owner),
          deps(),
          lastValidOf(await signAs(await craftedClose({ instructions }), owner))
        ),
        "bad_transaction"
      );
      expect(error.message).toMatch(/close_sale/);
    }
    expectNothingSent();
  });

  test("refuses a close on a durable nonce: a nonce's advance before it is something riding along", async () => {
    const advance: Instruction = {
      programAddress: SYSTEM,
      accounts: [
        { address: addressOf(88), role: AccountRole.WRITABLE },
        { address: RECENT_BLOCKHASHES, role: AccountRole.READONLY },
        { address: payer.address, role: AccountRole.READONLY_SIGNER },
      ],
      data: new Uint8Array([4, 0, 0, 0]),
    };
    await refused(
      relayCloseSale(
        ownerMember(),
        await signAs(
          await craftedClose({ instructions: ([close]) => [advance, close] }),
          owner
        ),
        deps(),
        lastValidOf(
          await signAs(
            await craftedClose({ instructions: ([close]) => [advance, close] }),
            owner
          )
        )
      ),
      "bad_transaction"
    );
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
            await craftedClose({ instructions: () => [close] }),
            owner
          ),
          deps(),
          lastValidOf(
            await signAs(
              await craftedClose({ instructions: () => [close] }),
              owner
            )
          )
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });

  test("checks the program's preconditions and the payer's balance again", async () => {
    const signed = await signedClose();
    await setLaunchesOpen(false);
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "launches_not_open"
    );
    await setLaunchesOpen(true);

    // Every depositor took their SOL back after prepare.
    await setSale(owner.address, { presaleTotal: 0n, depositors: 0 });
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "empty_sale"
    );
    await setSale(owner.address, { presaleTotal: 5n * SOL, depositors: 2 });

    const [pullKeys] = await findPullKeysPda({ owner: owner.address });
    const keys = chain.accounts.get(pullKeys)!;
    chain.accounts.delete(pullKeys);
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "no_pull_key"
    );
    chain.set(keys);

    setBalance(payer.address, MIN_BENCH_PAYER_LAMPORTS_TO_CLOSE - 1n);
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "payer_low"
    );

    const [tokenState] = await findTokenStatePda({ owner: owner.address });
    chain.accounts.delete(tokenState);
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "no_token"
    );

    expect(rpc.simulations).toHaveLength(1); // prepare's
    expectNothingSent();
  });

  test("a failed simulation: Bench's payer signs nothing, nothing is sent", async () => {
    const signed = await signedClose();
    rpc.simulationError = PROGRAM_ERROR;
    const error = await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "simulation_failed"
    );
    expect(error.logs).toEqual(["Program log: refused"]);
    expectNothingSent();
    // Nothing was kept: the same signed close goes through afterwards.
    rpc.simulationError = undefined;
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );
    expect(result.status).toBe("closed");
  });

  test("an RPC that doesn't answer the simulation: nothing signed or sent", async () => {
    const signed = await signedClose();
    rpc.simulateThrows = true;
    await refused(
      relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed)),
      "send_failed"
    );
    expectNothingSent();
  });

  test("a simulation that failed because the sale closed a moment ago says so", async () => {
    const signed = await signedClose();
    // Another close of the owner's landed between the relay's read and its
    // simulation.
    const simulate = rpc.simulate;
    rpc.simulate = async (transaction) => {
      await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
      return { ...(await simulate(transaction)), err: PROGRAM_ERROR };
    };
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({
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
      relayCloseSale(
        ownerMember(),
        signed,
        deps({ benchPayer: broken }),
        lastValidOf(signed)
      ),
      "send_failed"
    );
    expect(rpc.sends).toHaveLength(0);
  });

  test("a sale that is closed already is success: nothing is signed or sent, and the launch is asked for", async () => {
    const signed = await signedClose();
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    // Its blockhash long gone, as after its own landing.
    validBlockhashes.delete(closeOf(signed).blockhash);
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({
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
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({
      status: "closed",
      launch: "launched",
    });
    expect(launches).toEqual([]);
    expectNothingSent();
  });

  test("the same signed close relayed again after it landed: closed, nothing signed or sent again", async () => {
    const signed = await signedClose();
    const first = await relayCloseSale(
      ownerMember(),
      signed,
      deps(),
      lastValidOf(signed)
    );
    expect(first.status).toBe("closed");
    const sends = rpc.sends.length;
    payer.signed.length = 0;
    expect(
      await relayCloseSale(ownerMember(), signed, deps(), lastValidOf(signed))
    ).toEqual({
      status: "closed",
      launch: "launched",
    });
    expect(rpc.sends).toHaveLength(sends);
    expect(payer.signed).toHaveLength(0);
  });

  test("Bench's payer signs the same close the same way: asked again, it is the very same transaction", async () => {
    const signed = await signedClose();
    const wires: string[] = [];
    const capture: PullSubmitter = {
      async submit(submission) {
        wires.push(submission.wire);
        return { status: "unknown" };
      },
    };
    await relayCloseSale(
      ownerMember(),
      signed,
      deps({ sender: capture }),
      lastValidOf(signed)
    );
    await relayCloseSale(
      ownerMember(),
      signed,
      deps({ sender: capture }),
      lastValidOf(signed)
    );
    expect(wires).toHaveLength(2);
    expect(wires[1]).toBe(wires[0]);
  });

  test("asked again while an earlier request still sends it: close_pending, before the limit or anything else is asked", async () => {
    const signed = await signedClose();
    let allowed = 0;
    const counting = () => {
      allowed += 1;
      return true;
    };
    // What the request asked about meanwhile looks up or reads: nothing.
    const asked: string[] = [];
    const watched = deps({
      allow: counting,
      memberWallet: async () => {
        asked.push("the member's wallet");
        return owner.address;
      },
      accounts: {
        getAccount: async (address) => {
          asked.push("an account");
          return chain.reader.getAccount(address);
        },
        getAccounts: async (addresses) => {
          asked.push("accounts");
          return chain.reader.getAccounts(addresses);
        },
        minimumBalance: async (space) => {
          asked.push("the rent");
          return chain.reader.minimumBalance(space);
        },
      },
      rpc: {
        latestBlockhash: async () => {
          asked.push("a blockhash");
          return rpc.latestBlockhash();
        },
        simulate: async (transaction, options) => {
          asked.push("a simulation");
          return rpc.simulate(transaction, options);
        },
        chainHeight: async () => {
          asked.push("the chain's height");
          return rpc.chainHeight();
        },
        signatureStatus: async (signature, options) => {
          asked.push("a signature's status");
          return rpc.signatureStatus(signature, options);
        },
      },
    });
    let during: Promise<unknown> | undefined;
    rpc.beforeLanding = () => {
      rpc.beforeLanding = undefined;
      during = refused(
        relayCloseSale(ownerMember(), signed, watched, lastValidOf(signed)),
        "close_pending"
      );
    };
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps({ allow: counting }),
      lastValidOf(signed)
    );
    await during;
    expect(result.status).toBe("closed");
    expect(asked).toEqual([]);
    // Only the first request was counted, and sent.
    expect(allowed).toBe(1);
    expect(payer.signed).toHaveLength(1);
    // The owner is free again once a request has ended, however it ended.
    await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
    const refusedOne = await signedClose();
    rpc.simulationError = PROGRAM_ERROR;
    await refused(
      relayCloseSale(
        ownerMember(),
        refusedOne,
        deps(),
        lastValidOf(refusedOne)
      ),
      "simulation_failed"
    );
    rpc.simulationError = undefined;
    rpc.landOnSend = rpc.sends.length + 1;
    expect(
      (
        await relayCloseSale(
          ownerMember(),
          await signedClose(),
          deps(),
          lastValidOf(await signedClose())
        )
      ).status
    ).toBe("closed");
  });

  test("another member's close isn't held up by the owner's", async () => {
    const others = await signedClose(memberOf(OTHER_ID), other);
    rpc.landEvery = true;
    let during: Promise<unknown> | undefined;
    rpc.beforeLanding = () => {
      rpc.beforeLanding = undefined;
      during = relayCloseSale(
        memberOf(OTHER_ID),
        others,
        deps(),
        lastValidOf(others)
      );
    };
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps(),
      lastValidOf(await signedClose())
    );
    expect(result.status).toBe("closed");
    expect(await during).toMatchObject({ status: "closed" });
    expect((await saleOf(other.address)).phase).toBe(SalePhase.Closed);
  });

  test("a close the program refuses on-chain: reported, no launch", async () => {
    rpc.landWithError = true;
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        await signedClose(),
        deps(),
        lastValidOf(await signedClose())
      ),
      "close_failed"
    );
    expect(error.message).toContain("refused on-chain");
    expect(rpc.sends).toHaveLength(1);
    expect(launches).toEqual([]);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Open);
  });

  test("a close that failed because another one closed the sale first is success", async () => {
    // Another close of the owner's landed in the same moment.
    rpc.beforeLanding = () =>
      setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    expect(
      await relayCloseSale(
        ownerMember(),
        await signedClose(),
        deps(),
        lastValidOf(await signedClose())
      )
    ).toEqual({ status: "closed", launch: "launched" });
    expect(launches).toHaveLength(1);
  });

  test("what the sender reports: pending while it may still land, closed where the sale is", async () => {
    const outcomes: PullOutcome[] = [
      { status: "unknown" },
      { status: "not-sent", reason: "unreachable" },
    ];
    for (const outcome of outcomes) {
      const signed = await signedClose();
      const result = await relayCloseSale(
        ownerMember(),
        signed,
        deps({ sender: stubSender(outcome) }),
        lastValidOf(signed)
      );
      expect(result).toEqual({
        status: "pending",
        signature: expect.any(String) as never,
      });
    }
    // The sale closed while the RPC wasn't answering: closed.
    const signed = await signedClose();
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps({
        sender: stubSender({ status: "unknown" }, () =>
          setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW })
        ),
      }),
      lastValidOf(signed)
    );
    expect(result).toEqual({ status: "closed", launch: "launched" });
    // Landed and refused, with the chain unreadable afterwards: its own
    // error says what it came to (the second review's H-29).
    await setSale(owner.address, { phase: SalePhase.Open, closedAt: 0n });
    await refused(
      relayCloseSale(
        ownerMember(),
        await signedClose(),
        deps({
          sender: stubSender(
            { status: "landed-with-error", err: PROGRAM_ERROR },
            () => {
              chain.failReads = true;
            }
          ),
        }),
        lastValidOf(await signedClose())
      ),
      "close_failed"
    );
    chain.failReads = false;
    // Landed and refused because the sale was closed, by another close of
    // the owner's, while a lagging node still shows it open: closed.
    expect(
      await relayCloseSale(
        ownerMember(),
        await signedClose(),
        deps({
          sender: stubSender({
            status: "landed-with-error",
            err: SALE_NOT_OPEN,
          }),
        }),
        lastValidOf(await signedClose())
      )
    ).toEqual({ status: "closed", launch: "launched" });
    // Ran out by block height, the chain unreadable afterwards: this close
    // can never land, but whether another closed the sale isn't known, so
    // the browser asks again with the same close (the verification round's
    // N-23): an "expired" would have it sign a fresh one.
    expect(
      await relayCloseSale(
        ownerMember(),
        await signedClose(),
        deps({
          sender: stubSender({ status: "expired" }, () => {
            chain.failReads = true;
          }),
        }),
        lastValidOf(await signedClose())
      )
    ).toEqual({ status: "pending", signature: expect.any(String) as never });
    chain.failReads = false;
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
        deps({ timing: { launchWaitMs: 20, nowMs: () => time } }),
        lastValidOf(await signedClose())
      );
      expect(result).toMatchObject({ status: "closed", launch: expected });
    }
  });

  test("a close after a lapse goes through like the first, a day after it", async () => {
    await setSale(owner.address, {
      phase: SalePhase.Closed,
      closedAt: NOW - CLOSE_LAPSE - REOPEN_WAIT,
    });
    const result = await relayCloseSale(
      ownerMember(),
      await signedClose(),
      deps(),
      lastValidOf(await signedClose())
    );
    expect(result.status).toBe("closed");
    expect(rpc.sends).toHaveLength(1);
    expect((await saleOf(owner.address)).closedAt).toBe(NOW);
  });
});

/** A sender that answers `outcome`, after `first` ran, and sends nothing. */
function stubSender(
  outcome: PullOutcome,
  first?: () => Promise<void> | void
): PullSubmitter {
  return {
    async submit() {
      await first?.();
      return outcome;
    },
  };
}

describe("relay: what step 10's fuzzing added", () => {
  /** The owner's close rewritten by `edit` (testing/v1-wire.ts reads and writes it), then signed by the owner. */
  async function rewritten(edit: (tx: V1) => V1) {
    const parsed = parseV1(
      Uint8Array.from(getBase64Encoder().encode(await craftedClose()))
    );
    if (!parsed.ok) throw new Error(parsed.why);
    return signAs(getBase64Decoder().decode(encodeV1(edit(parsed.tx))), owner);
  }

  test("an index past the accounts: 400, not a crash the route answers 502", async () => {
    const wire = await rewritten((tx) => ({
      ...tx,
      instructions: tx.instructions.map((ix) => ({
        ...ix,
        accounts: [tx.accounts.length + 2, ...ix.accounts.slice(1)],
      })),
    }));
    const error = await refused(
      relayCloseSale(ownerMember(), wire, deps(), lastValidOf(wire)),
      "bad_transaction"
    );
    expect(error.message).toContain("doesn't have");
    expectNothingSent();
  });

  test("half a priority fee: one of the fee's two mask bits, with 0, 4 or 8 value bytes (the second review's T3)", async () => {
    for (const variant of LONE_FEE_BIT_VARIANTS) {
      const error = await refused(
        relayCloseSale(
          ownerMember(),
          await rewritten((tx) => withLoneFeeBit(tx, variant)),
          deps(),
          lastValidOf(await rewritten((tx) => withLoneFeeBit(tx, variant)))
        ),
        "bad_transaction"
      );
      expect(error.message).toContain("half a priority fee");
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
        relayCloseSale(
          ownerMember(),
          await rewritten(edit),
          deps(),
          lastValidOf(await rewritten(edit))
        ),
        "bad_transaction"
      );
    }
    expectNothingSent();
  });
});

describe("T12: a node that never answers (the second review's H-33)", () => {
  /** Each call's limit, shortened: the real ones are 10 and 15 seconds. */
  const LIMITS = {
    blockhashTimeoutMs: 40,
    simulateTimeoutMs: 40,
    sendTimeoutMs: 40,
    statusTimeoutMs: 40,
  };
  let node: ReturnType<typeof silentNode> | undefined;
  afterEach(() => {
    node?.restore();
    node = undefined;
  });

  test("its simulation never answered: the relay answers at the simulation's limit, nothing is signed or sent, and the owner's turn is free again", async () => {
    const signed = await signedClose();
    node = silentNode();
    const real = createCloseSaleRpc(SECRET_RPC_URL, LIMITS);
    const started = Date.now();
    await refused(
      relayCloseSale(
        ownerMember(),
        signed,
        deps({
          rpc: real,
          sender: createRpcPullSubmitter({ rpc: real }),
          timing: { launchWaitMs: 5_000 },
        }),
        lastValidOf(signed)
      ),
      "send_failed"
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    // The chain's height (no answer: left to the simulation), then the
    // simulation.
    expect(node.asked).toEqual(["getEpochInfo", "simulateTransaction"]);
    expect(payer.signed).toHaveLength(0);
    expect(guard.begin(OWNER_ID)).toBe(true);
  });

  test("simulated, then nothing more: the close is offered until the relay's time is up, answered \"pending\", and the owner's turn is free again", async () => {
    const signed = await signedClose();
    node = silentNode({ simulateTransaction: SIMULATION_PASSED });
    const real = createCloseSaleRpc(SECRET_RPC_URL, LIMITS);
    // 300 ms of the relay's time left, as after reads that took long.
    const nowMs = () => Date.now() - (CLOSE_RELAY_BUDGET_MS - 300);
    const started = Date.now();
    const result = await relayCloseSale(
      ownerMember(),
      signed,
      deps({
        rpc: real,
        sender: createRpcPullSubmitter(
          { rpc: real },
          { pollIntervalMs: 10, resendIntervalMs: 50 }
        ),
        timing: { launchWaitMs: 5_000, nowMs },
      }),
      lastValidOf(signed)
    );
    // It may still land: the owner's browser asks again.
    expect(result).toMatchObject({ status: "pending" });
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(node.asked).toContain("sendTransaction");
    expect(guard.begin(OWNER_ID)).toBe(true);
  });
});

describe("N-23: after a height verdict, the sale is read from a node at that height's slot", () => {
  /**
   * The owner's close landed, unseen: the sale is closed on the chain. The
   * relay's plain reads come from a node behind that landing, which still
   * shows the sale open.
   */
  async function landedUnseen() {
    const signed = await signedClose();
    const [stateAddress] = await findTokenStatePda({ owner: owner.address });
    const stale = { ...chain.accounts.get(stateAddress)! };
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    const lagging = {
      ...chain.reader,
      getAccount: async (at: Address) =>
        at === stateAddress ? stale : await chain.reader.getAccount(at),
    };
    return { signed, lagging };
  }

  test("asked about again past its height: a node at the slot shows the sale closed by it, so closed, never expired; nothing signed or sent", async () => {
    const { signed, lagging } = await landedUnseen();
    validBlockhashes.delete(closeOf(signed).blockhash);
    const heldTo: bigint[] = [];
    expect(
      await relayCloseSale(
        ownerMember(),
        signed,
        deps({
          accounts: lagging,
          accountsAt: (slot) => {
            heldTo.push(slot);
            return chain.reader;
          },
        }),
        lastValidOf(signed)
      )
    ).toEqual({ status: "closed", launch: "launched" });
    expect(heldTo).toEqual([slotAt(height)]);
    expectNothingSent();
  });

  test("no answer from a node far enough on: pending, the browser asks again; never expired", async () => {
    const { signed, lagging } = await landedUnseen();
    validBlockhashes.delete(closeOf(signed).blockhash);
    expect(
      await relayCloseSale(
        ownerMember(),
        signed,
        deps({
          accounts: lagging,
          accountsAt: () => ({
            getAccount: async () => {
              throw new Error("The node hasn't reached the slot");
            },
          }),
        }),
        lastValidOf(signed)
      )
    ).toEqual({ status: "pending" });
    expectNothingSent();
  });

  test("read from the lagging node, as before, it would be called expired, and the browser would sign a close that lands refused at Bench's fee", async () => {
    const { signed, lagging } = await landedUnseen();
    validBlockhashes.delete(closeOf(signed).blockhash);
    await refused(
      relayCloseSale(
        ownerMember(),
        signed,
        deps({ accounts: lagging }),
        lastValidOf(signed)
      ),
      "expired"
    );
  });

  test("the sender's own expired verdict: the sale is read at the chain's height then, from a node that far on; closed by another close meanwhile, closed", async () => {
    const signed = await signedClose();
    const [stateAddress] = await findTokenStatePda({ owner: owner.address });
    const stale = { ...chain.accounts.get(stateAddress)! };
    const lagging = {
      ...chain.reader,
      getAccount: async (at: Address) =>
        at === stateAddress ? stale : await chain.reader.getAccount(at),
    };
    const heldTo: bigint[] = [];
    expect(
      await relayCloseSale(
        ownerMember(),
        signed,
        deps({
          accounts: lagging,
          accountsAt: (slot) => {
            heldTo.push(slot);
            return chain.reader;
          },
          sender: stubSender({ status: "expired" }, () =>
            setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW })
          ),
        }),
        lastValidOf(signed)
      )
    ).toEqual({ status: "closed", launch: "launched" });
    expect(heldTo).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- the cap

describe("closes that landed refused: the member's cap (decided 2026-11-30)", () => {
  const DAY_MS = 24 * 60 * 60_000;
  /** A cap on the tests' clock (which every send's wait moves on): 3 within a day of the first. */
  const capOf = (): RefusalCap => createRefusalCap(3, DAY_MS, () => time);

  /** What a relay notes and asks of a cap that pauses nobody, or `paused`. */
  function watchedCap(paused = false) {
    const noted: Array<[string, string]> = [];
    const asked: string[] = [];
    const refusals: NonNullable<CloseSaleDependencies["refusals"]> = {
      note: (memberId, signature) => void noted.push([memberId, signature]),
      pausedFor(memberId) {
        asked.push(memberId);
        return paused ? 60_000 : 0;
      },
    };
    return { noted, asked, refusals };
  }

  /** A new close of the owner's, on a blockhash of its own. */
  async function nextClose() {
    freshBlockhash();
    return await signedClose();
  }

  /** A new close of the owner's that lands and that the program refuses. */
  async function refusedClose(refusals: CloseSaleDependencies["refusals"]) {
    const signed = await nextClose();
    await refused(
      relayCloseSale(
        ownerMember(),
        signed,
        deps({ refusals }),
        lastValidOf(signed)
      ),
      "close_failed"
    );
    return signed;
  }

  test("a close that lands refused is noted for its member by its signature, whatever the program's reason; one that takes isn't", async () => {
    rpc.landEvery = true;
    const { noted, refusals } = watchedCap();
    // Refused, and the sale is still open.
    rpc.landWithError = true;
    const first = await refusedClose(refusals);
    expect(noted).toEqual([[OWNER_ID, await closeSignatureOf(first)]]);
    // Refused because another close closed the sale first: "closed" for the
    // owner, and Bench paid this one's fee all the same.
    rpc.landWithError = false;
    const second = await nextClose();
    rpc.beforeLanding = () =>
      setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    expect(
      await relayCloseSale(
        ownerMember(),
        second,
        deps({ refusals }),
        lastValidOf(second)
      )
    ).toEqual({ status: "closed", launch: "launched" });
    expect(noted).toEqual([
      [OWNER_ID, await closeSignatureOf(first)],
      [OWNER_ID, await closeSignatureOf(second)],
    ]);
    // The other member's close lands and takes: nothing is noted.
    rpc.beforeLanding = undefined;
    freshBlockhash();
    const theirs = await signedClose(memberOf(OTHER_ID), other);
    expect(
      (
        await relayCloseSale(
          memberOf(OTHER_ID),
          theirs,
          deps({ refusals }),
          lastValidOf(theirs)
        )
      ).status
    ).toBe("closed");
    expect(noted).toHaveLength(2);
  });

  test("asked about again, a close that landed refused counts once", async () => {
    rpc.landEvery = true;
    rpc.landWithError = true;
    const cap = capOf();
    const signed = await refusedClose(cap);
    // The owner's browser lost the answer and asks again, twice: the
    // simulation says it has run, and its own status says how.
    rpc.simulationError = "AlreadyProcessed";
    for (let again = 0; again < 2; again++)
      await refused(
        relayCloseSale(
          ownerMember(),
          signed,
          deps({ refusals: cap }),
          lastValidOf(signed)
        ),
        "close_failed"
      );
    rpc.simulationError = undefined;
    expect(rpc.sends).toHaveLength(1);
    // One of three: two more closes of the owner's are still sent.
    expect(cap.pausedFor(OWNER_ID)).toBe(0);
    await refusedClose(cap);
    expect(cap.pausedFor(OWNER_ID)).toBe(0);
    await refusedClose(cap);
    expect(cap.pausedFor(OWNER_ID)).toBeGreaterThan(0);
    expect(rpc.sends).toHaveLength(3);
  });

  test("after three refused closes within the day Bench prepares none and sends none of the member's; the next day it does again", async () => {
    rpc.landEvery = true;
    rpc.landWithError = true;
    const cap = capOf();
    // Prepared before the third refusal, signed by the owner already.
    const waiting = await nextClose();
    for (let count = 0; count < 3; count++) await refusedClose(cap);
    expect(rpc.sends).toHaveLength(3);
    const signedByPayer = payer.signed.length;
    const simulated = rpc.simulations.length;

    // Prepare: refused before a blockhash is asked for or anything simulated.
    await refused(
      prepareCloseSale(ownerMember(), deps({ refusals: cap })),
      "closes_paused"
    );
    expect(rpc.simulations).toHaveLength(simulated);
    // The relay: everything is checked and simulated as ever, and the close
    // is refused where Bench would sign and send it.
    const error = await refused(
      relayCloseSale(
        ownerMember(),
        waiting,
        deps({ refusals: cap }),
        lastValidOf(waiting)
      ),
      "closes_paused"
    );
    expect(error.status).toBe(429);
    expect(rpc.simulations).toHaveLength(simulated + 1);
    expect(payer.signed).toHaveLength(signedByPayer);
    expect(rpc.sends).toHaveLength(3);
    expect((await saleOf(owner.address)).phase).toBe(SalePhase.Open);
    // Nobody else is paused by it.
    freshBlockhash();
    await prepareCloseSale(memberOf(OTHER_ID), deps({ refusals: cap }));

    // A day after the first refusal: prepared and sent again.
    time += DAY_MS;
    rpc.landWithError = false;
    const next = await nextClose();
    await prepareCloseSale(ownerMember(), deps({ refusals: cap }));
    expect(
      (
        await relayCloseSale(
          ownerMember(),
          next,
          deps({ refusals: cap }),
          lastValidOf(next)
        )
      ).status
    ).toBe("closed");
    expect(rpc.sends).toHaveLength(4);
  });

  test("prepare says what the sale itself says first: a paused member's closed sale is still called closed", async () => {
    const { asked, refusals } = watchedCap(true);
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    await refused(
      prepareCloseSale(ownerMember(), deps({ refusals })),
      "sale_not_open"
    );
    await setSale(owner.address, { phase: SalePhase.Open, presaleTotal: 0n });
    await refused(
      prepareCloseSale(ownerMember(), deps({ refusals })),
      "empty_sale"
    );
    // Neither needed the cap's answer.
    expect(asked).toEqual([]);
    expectNothingSent();
  });

  test("a paused member is still told what became of a close already sent: closed, run out, landed", async () => {
    const { asked, refusals } = watchedCap(true);
    const signed = await signedClose();
    const ask = () =>
      relayCloseSale(
        ownerMember(),
        signed,
        deps({ refusals }),
        lastValidOf(signed)
      );
    // It landed already, and the answer was lost: its own status decides.
    rpc.simulationError = "AlreadyProcessed";
    const statusOf = rpc.signatureStatus;
    rpc.signatureStatus = async () => ({ confirmed: true, err: null });
    expect(await ask()).toEqual({
      status: "closed",
      signature: await closeSignatureOf(signed),
      launch: "launched",
    });
    rpc.signatureStatus = statusOf;
    rpc.simulationError = undefined;
    // Its blockhash ran out before it landed: expired, as for anyone.
    height = lastValidOf(signed) + 1n;
    await refused(ask(), "expired");
    // The sale is closed (by an earlier send of it): closed.
    await setSale(owner.address, { phase: SalePhase.Closed, closedAt: NOW });
    expect(await ask()).toEqual({ status: "closed", launch: "launched" });
    // None of these answers asked the cap, and none signed or sent anything
    // but the signature the status question needs.
    expect(asked).toEqual([]);
    expect(rpc.sends).toHaveLength(0);
  });

  test("without a cap (tests, and the routes before it was built) nothing is noted or refused", async () => {
    rpc.landEvery = true;
    rpc.landWithError = true;
    for (let count = 0; count < 4; count++) await refusedClose(undefined);
    expect(rpc.sends).toHaveLength(4);
  });
});
