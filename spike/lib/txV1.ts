/**
 * Version 1 transactions (SIMD-0385) from web3.js instructions: built,
 * signed, simulated and sent with the app's @solana/kit, because the
 * spike's web3.js 1.x can't build, sign or read version 1. Generic: any
 * instructions, any RPC.
 *
 * The budget goes in the message: a compute unit limit and a loaded-accounts
 * data size limit (both required: unset, version 1 gets 0 of each),
 * optionally a heap frame and a priority fee (a total in lamports, not a
 * price per compute unit). ComputeBudget instructions in the list are left
 * out: on version 1 they only cost compute units. No lookup tables: every
 * account is inline, 64 at most, 4,096 bytes in all (`v1Size` in measure.ts
 * counts it beforehand).
 *
 * @solana/kit isn't in the spike's own node_modules: under the spike's
 * CommonJS ts-node, `require("@solana/kit")` finds the repo root's copy by
 * Node's lookup up the folders (`npm install` at the root provides it).
 *
 * The RPC's URL is used, never printed or returned: error texts are
 * scrubbed of it.
 */
import {
  ComputeBudgetProgram,
  Keypair,
  PublicKey,
  TransactionInstruction,
} from "@solana/web3.js";
import {
  AccountRole,
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createKeyPairFromBytes,
  createSolanaRpc,
  createTransactionMessage,
  getBase58Decoder,
  getBase64EncodedWireTransaction,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionDecoder,
  isSolanaError,
  pipe,
  setTransactionMessageConfig,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signBytes,
  type Base64EncodedWireTransaction,
  type Blockhash,
  type Instruction,
  type Signature,
  type SignatureBytes,
  type Transaction,
} from "@solana/kit";
import {
  LIMITS,
  type InnerInstructionGroup,
  type LandedV1Transaction,
} from "./measure";

export interface V1Request {
  /** The RPC's URL; never printed or returned. */
  rpcUrl: string;
  /** Pays the fee and signs first. */
  payer: Keypair;
  /** Every other wallet the instructions need a signature from. */
  signers?: Keypair[];
  instructions: TransactionInstruction[];
  computeUnitLimit: number;
  loadedAccountsDataSizeLimit: number;
  /** A heap frame in bytes: a multiple of 1,024 from 32 KiB to 256 KiB. */
  heapSize?: number;
  /** A priority fee: the total in lamports. */
  priorityFeeLamports?: bigint;
  /** The blockhash to use instead of asking the RPC for one (e.g. to build offline). */
  lifetime?: { blockhash: string; lastValidBlockHeight: bigint };
}

export interface BuiltV1 {
  /** The signed transaction, base64, as sent. */
  wire: Base64EncodedWireTransaction;
  /** Its size on the wire. */
  wireBytes: number;
  /** The fee payer's signature: the transaction's id. */
  signature: string;
  lastValidBlockHeight: bigint;
}

/** The RPC doesn't take version 1 transactions, or can't return them. */
export interface V1Unsupported {
  status: "unsupported";
  /** Why, in the RPC's words. */
  detail: string;
  wireBytes: number;
  /** Set if the transaction landed and only reading it back failed. */
  signature: string | null;
}

export interface V1Failed {
  status: "failed";
  /**
   * "build": larger than 4,096 bytes, not sent; "rpc": the RPC refused the
   * request; "simulation": the simulation failed, not sent; "expired": sent,
   * but its blockhash expired before it landed; "landed": it landed with an
   * error (then `landed` is set).
   */
  stage: "build" | "rpc" | "simulation" | "expired" | "landed";
  wireBytes: number;
  signature: string | null;
  err: unknown;
  logs: string[];
  unitsConsumed: number | null;
  landed: LandedV1Transaction | null;
}

export interface V1Simulated {
  status: "simulated";
  wireBytes: number;
  unitsConsumed: number;
  /** The account data the RPC says the transaction loads (SIMD-0186); null if it doesn't say. */
  loadedAccountsDataSize: number | null;
  logs: string[];
}

export interface V1Landed {
  status: "landed";
  signature: string;
  wireBytes: number;
  /** The transaction as the RPC returns it, for `measureTransaction` and `compareWithSdk`. */
  landed: LandedV1Transaction;
  /** What the simulation before sending said. */
  simulated: V1Simulated;
}

export type V1Simulation = V1Simulated | V1Failed | V1Unsupported;
export type V1Send = V1Landed | V1Failed | V1Unsupported;

type Rpc = ReturnType<typeof createSolanaRpc>;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A web3.js instruction as kit's. */
function toKit(ix: TransactionInstruction): Instruction {
  return {
    programAddress: address(ix.programId.toBase58()),
    accounts: ix.keys.map((k) => ({
      address: address(k.pubkey.toBase58()),
      role: k.isSigner
        ? k.isWritable
          ? AccountRole.WRITABLE_SIGNER
          : AccountRole.READONLY_SIGNER
        : k.isWritable
          ? AccountRole.WRITABLE
          : AccountRole.READONLY,
    })),
    data: new Uint8Array(ix.data),
  };
}

/**
 * A transaction error as web3.js gives it: kit reads every number of an RPC
 * answer as a bigint, which JSON.stringify can't print (error codes and
 * instruction indexes are small).
 */
function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value ?? null, (_, v) =>
      typeof v === "bigint" ? Number(v) : v
    )
  );
}

/** Text that may quote the RPC's URL, without it. */
function scrub(text: string, rpcUrl: string): string {
  return (rpcUrl ? text.split(rpcUrl).join("<rpc>") : text).replace(
    /https?:\/\/[^\s"']+/gi,
    "<url>"
  );
}

/**
 * Builds and signs the transaction. The blockhash comes from the RPC unless
 * `lifetime` gives one. Throws if a signer is missing, or if kit refuses the
 * message (more than 64 accounts or 12 signers, a heap size it can't take).
 */
export async function buildV1(request: V1Request): Promise<BuiltV1> {
  const lifetime =
    request.lifetime ??
    (
      await createSolanaRpc(request.rpcUrl)
        .getLatestBlockhash({ commitment: "confirmed" })
        .send()
    ).value;
  const message = pipe(
    createTransactionMessage({ version: 1 }),
    (m) =>
      setTransactionMessageFeePayer(
        address(request.payer.publicKey.toBase58()),
        m
      ),
    (m) =>
      setTransactionMessageLifetimeUsingBlockhash(
        {
          blockhash: lifetime.blockhash as Blockhash,
          lastValidBlockHeight: lifetime.lastValidBlockHeight,
        },
        m
      ),
    (m) =>
      appendTransactionMessageInstructions(
        request.instructions
          .filter((ix) => !ix.programId.equals(ComputeBudgetProgram.programId))
          .map(toKit),
        m
      ),
    (m) =>
      setTransactionMessageConfig(
        {
          computeUnitLimit: request.computeUnitLimit,
          loadedAccountsDataSizeLimit: request.loadedAccountsDataSizeLimit,
          heapSize: request.heapSize,
          priorityFeeLamports: request.priorityFeeLamports,
        },
        m
      )
  );
  const compiled = compileTransaction(message);

  const wallets = new Map(
    [request.payer, ...(request.signers ?? [])].map((k) => [
      k.publicKey.toBase58(),
      k,
    ])
  );
  const signatures: Record<string, SignatureBytes | null> = {
    ...compiled.signatures,
  };
  const missing = Object.keys(signatures).filter((a) => !wallets.has(a));
  if (missing.length > 0)
    throw new Error(`Missing signer(s): ${missing.join(", ")}`);
  for (const signer of Object.keys(signatures)) {
    const keys = await createKeyPairFromBytes(wallets.get(signer)!.secretKey);
    signatures[signer] = await signBytes(
      keys.privateKey,
      compiled.messageBytes
    );
  }
  const signed = { ...compiled, signatures } as Transaction;
  const wire = getBase64EncodedWireTransaction(signed);
  return {
    wire,
    wireBytes: Buffer.from(wire, "base64").length,
    signature: getSignatureFromTransaction(signed),
    lastValidBlockHeight: lifetime.lastValidBlockHeight,
  };
}

/**
 * A JSON-RPC error's text, or null for any other error (the network, a
 * bug): those are thrown, scrubbed of the URL.
 */
function rpcRefusal(error: unknown, rpcUrl: string): string | null {
  if (isSolanaError(error)) {
    const code = Number(error.context.__code);
    // JSON-RPC's own range, Solana's server errors (-32001 and on) included.
    if (code <= -32000 && code >= -32768) {
      const server = (error.context as { __serverMessage?: unknown })
        .__serverMessage;
      const text =
        typeof server === "string" && !error.message.includes(server)
          ? `${error.message}: ${server}`
          : error.message;
      return scrub(`${text} (JSON-RPC ${code})`, rpcUrl);
    }
  }
  return null;
}

/**
 * Whether an RPC's refusal of a well-formed version 1 transaction means it
 * doesn't take version 1: it can't parse it ("failed to deserialize"), it
 * holds it to 1,232 bytes ("too large"), or it names the version.
 */
const refusesVersion1 = (text: string) =>
  /version|deseriali[sz]|too large/i.test(text);

function rethrow(error: unknown, rpcUrl: string): never {
  const text = error instanceof Error ? error.message : String(error);
  throw new Error(scrub(text, rpcUrl));
}

function tooLarge(built: BuiltV1): V1Failed | null {
  if (built.wireBytes <= LIMITS.v1Bytes) return null;
  return {
    status: "failed",
    stage: "build",
    wireBytes: built.wireBytes,
    signature: null,
    err: `${built.wireBytes} bytes, more than ${LIMITS.v1Bytes}`,
    logs: [],
    unitsConsumed: null,
    landed: null,
  };
}

async function simulateBuilt(
  rpc: Rpc,
  built: BuiltV1,
  rpcUrl: string
): Promise<V1Simulation> {
  const response = await rpc
    .simulateTransaction(built.wire, {
      encoding: "base64",
      sigVerify: true,
      commitment: "confirmed",
    })
    .send()
    .then(
      ({ value }) => ({ value, error: null }),
      (error: unknown) => ({ value: null, error })
    );
  const { value } = response;
  if (value === null) {
    const refusal = rpcRefusal(response.error, rpcUrl);
    if (refusal === null) rethrow(response.error, rpcUrl);
    return refusesVersion1(refusal)
      ? {
          status: "unsupported",
          detail: `this RPC refuses version 1 transactions: ${refusal}`,
          wireBytes: built.wireBytes,
          signature: null,
        }
      : {
          status: "failed",
          stage: "rpc",
          wireBytes: built.wireBytes,
          signature: null,
          err: refusal,
          logs: [],
          unitsConsumed: null,
          landed: null,
        };
  }
  const logs = [...(value.logs ?? [])];
  const unitsConsumed = Number(value.unitsConsumed ?? 0);
  if (value.err === "UnsupportedVersion") {
    return {
      status: "unsupported",
      detail:
        "this RPC refuses version 1 transactions: its simulation says UnsupportedVersion",
      wireBytes: built.wireBytes,
      signature: null,
    };
  }
  if (value.err) {
    return {
      status: "failed",
      stage: "simulation",
      wireBytes: built.wireBytes,
      signature: null,
      err: plain(value.err),
      logs,
      unitsConsumed,
      landed: null,
    };
  }
  const loaded = (value as { loadedAccountsDataSize?: number | bigint | null })
    .loadedAccountsDataSize;
  return {
    status: "simulated",
    wireBytes: built.wireBytes,
    unitsConsumed,
    loadedAccountsDataSize:
      loaded === undefined || loaded === null ? null : Number(loaded),
    logs,
  };
}

/** Simulates the transaction (signatures checked); never sends it. */
export async function simulateV1(request: V1Request): Promise<V1Simulation> {
  const built = await buildV1(request).catch((e) => rethrow(e, request.rpcUrl));
  const large = tooLarge(built);
  if (large) return large;
  return simulateBuilt(createSolanaRpc(request.rpcUrl), built, request.rpcUrl);
}

/**
 * Simulates, then sends and waits until it lands (resending every 2 s until
 * its blockhash expires), then reads it back with
 * `maxSupportedTransactionVersion: 1`. A failed simulation is returned with
 * its error and logs, and nothing is sent.
 */
export async function sendV1(request: V1Request): Promise<V1Send> {
  const { rpcUrl } = request;
  const rpc = createSolanaRpc(rpcUrl);
  const built = await buildV1(request).catch((e) => rethrow(e, rpcUrl));
  const large = tooLarge(built);
  if (large) return large;
  const simulated = await simulateBuilt(rpc, built, rpcUrl);
  if (simulated.status !== "simulated") return simulated;

  const send = () =>
    rpc
      .sendTransaction(built.wire, {
        encoding: "base64",
        skipPreflight: true,
        maxRetries: 0n,
      })
      .send();
  try {
    await send();
  } catch (error) {
    const refusal = rpcRefusal(error, rpcUrl);
    if (refusal === null) rethrow(error, rpcUrl);
    return refusesVersion1(refusal)
      ? {
          status: "unsupported",
          detail: `this RPC refuses version 1 transactions: ${refusal}`,
          wireBytes: built.wireBytes,
          signature: null,
        }
      : {
          status: "failed",
          stage: "rpc",
          wireBytes: built.wireBytes,
          signature: built.signature,
          err: refusal,
          logs: [],
          unitsConsumed: null,
          landed: null,
        };
  }

  const signature = built.signature as Signature;
  const outcome = await waitForLanding(rpc, signature, built, send).catch((e) =>
    rethrow(e, rpcUrl)
  );
  if (outcome === "expired") {
    return {
      status: "failed",
      stage: "expired",
      wireBytes: built.wireBytes,
      signature: built.signature,
      err: "its blockhash expired before it landed",
      logs: [],
      unitsConsumed: null,
      landed: null,
    };
  }

  let landed: LandedV1Transaction;
  try {
    landed = await fetchV1(rpc, signature);
  } catch (error) {
    const refusal = rpcRefusal(error, rpcUrl);
    if (refusal === null) rethrow(error, rpcUrl);
    return {
      status: "unsupported",
      detail: `the transaction landed, but this RPC doesn't return version 1 transactions: ${refusal}`,
      wireBytes: built.wireBytes,
      signature: built.signature,
    };
  }
  if (landed.meta.err) {
    return {
      status: "failed",
      stage: "landed",
      wireBytes: built.wireBytes,
      signature: built.signature,
      err: landed.meta.err,
      logs: landed.meta.logMessages,
      unitsConsumed: landed.meta.computeUnitsConsumed,
      landed,
    };
  }
  return {
    status: "landed",
    signature: built.signature,
    wireBytes: built.wireBytes,
    landed,
    simulated,
  };
}

/** Waits until the transaction is confirmed, resending it every 2 s, or until its blockhash expires. */
async function waitForLanding(
  rpc: Rpc,
  signature: Signature,
  built: BuiltV1,
  send: () => Promise<unknown>
): Promise<"landed" | "expired"> {
  let lastSent = Date.now();
  for (;;) {
    await sleep(400);
    const status = (await rpc.getSignatureStatuses([signature]).send())
      .value[0];
    if (
      status?.confirmationStatus === "confirmed" ||
      status?.confirmationStatus === "finalized"
    )
      return "landed";
    if (Date.now() - lastSent >= 2000) {
      lastSent = Date.now();
      const height = await rpc
        .getBlockHeight({ commitment: "confirmed" })
        .send();
      if (height > built.lastValidBlockHeight) return "expired";
      await send().catch(() => undefined);
    }
  }
}

/** The meta of a landed transaction as kit reads it (u64s as bigints). */
interface KitMeta {
  err: unknown;
  fee: bigint;
  computeUnitsConsumed?: bigint;
  logMessages: readonly string[] | null;
  preBalances: readonly bigint[];
  postBalances: readonly bigint[];
  innerInstructions?:
    | readonly {
        index: number;
        instructions: readonly {
          programIdIndex: number;
          accounts: readonly number[];
          data: string;
          stackHeight?: number;
        }[];
      }[]
    | null;
}

/** Reads a landed version 1 transaction back: its bytes and meta, the message decoded by kit. */
async function fetchV1(
  rpc: Rpc,
  signature: Signature
): Promise<LandedV1Transaction> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await rpc
      .getTransaction(signature, {
        maxSupportedTransactionVersion: 1,
        encoding: "base64",
        commitment: "confirmed",
      })
      .send();
    if (response) {
      return landedV1(
        Number(response.slot),
        Buffer.from(response.transaction[0], "base64"),
        response.meta as unknown as KitMeta | null
      );
    }
    await sleep(1000);
  }
  throw new Error(`Transaction ${signature} not found after it landed`);
}

function landedV1(
  slot: number,
  wire: Buffer,
  meta: KitMeta | null
): LandedV1Transaction {
  const transaction = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(
    transaction.messageBytes
  );
  if (message.version !== 1) {
    throw new Error(`Expected a version 1 transaction, got ${message.version}`);
  }
  const base58 = getBase58Decoder();
  // The config's values come in the order of their bits: priority fee
  // (bits 0 and 1, a u64), compute unit limit (2), loaded data limit (3),
  // heap size (4).
  const values = message.configValues.map((v) => v.value);
  let next = 0;
  const has = (bits: number) => (message.configMask & bits) === bits;
  const priorityFee = has(0b11) ? BigInt(values[next++]) : null;
  const computeUnitLimit = has(0b100) ? Number(values[next++]) : null;
  const loadedLimit = has(0b1000) ? Number(values[next++]) : null;
  const heapSize = has(0b10000) ? Number(values[next++]) : null;
  const inner: InnerInstructionGroup[] = (meta?.innerInstructions ?? []).map(
    (group) => ({
      index: group.index,
      instructions: group.instructions.map((ix) => ({
        programIdIndex: ix.programIdIndex,
        accounts: [...ix.accounts],
        data: ix.data,
        stackHeight: ix.stackHeight ?? null,
      })),
    })
  );
  return {
    version: 1,
    slot,
    wire,
    signatures: Object.values(transaction.signatures).map((s) =>
      s ? base58.decode(s) : ""
    ),
    header: {
      numRequiredSignatures: message.header.numSignerAccounts,
      numReadonlySignedAccounts: message.header.numReadonlySignerAccounts,
      numReadonlyUnsignedAccounts: message.header.numReadonlyNonSignerAccounts,
    },
    accountKeys: message.staticAccounts.map((a) => new PublicKey(a)),
    instructions: message.instructionHeaders.map((header, i) => ({
      programIdIndex: header.programAccountIndex,
      accountKeyIndexes: [
        ...message.instructionPayloads[i].instructionAccountIndices,
      ],
      data: Buffer.from(message.instructionPayloads[i].instructionData),
    })),
    config: {
      computeUnitLimit,
      loadedAccountsDataSizeLimit: loadedLimit,
      heapSize,
      priorityFeeLamports: priorityFee,
    },
    meta: {
      err: plain(meta?.err),
      fee: Number(meta?.fee ?? 0),
      computeUnitsConsumed:
        meta?.computeUnitsConsumed === undefined
          ? null
          : Number(meta.computeUnitsConsumed),
      logMessages: [...(meta?.logMessages ?? [])],
      preBalances: (meta?.preBalances ?? []).map(Number),
      postBalances: (meta?.postBalances ?? []).map(Number),
      innerInstructions: inner,
    },
  };
}
