import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
  VersionedTransactionResponse,
} from "@solana/web3.js";
import { utils } from "@coral-xyz/anchor";
import { CpAmm } from "@meteora-ag/cp-amm-sdk";
import { DAMM_V2_PROGRAM_ID } from "./env";

/** Generous default; the measured value is what the transaction actually consumed. */
export const DEFAULT_CU_LIMIT = 1_400_000;
/** Devnet isn't congested; a small priority fee keeps landing reliable. */
export const DEFAULT_CU_PRICE_MICRO_LAMPORTS = 10_000;
/** Solana's packet limit for a serialized transaction. */
export const TX_SIZE_LIMIT = 1232;

export interface Ctx {
  connection: Connection;
  cpAmm: CpAmm;
  /** Fee payer for every transaction (stands in for bench_payer). */
  payer: Keypair;
}

export interface SendOptions {
  cuLimit?: number;
  cuPriceMicroLamports?: number;
  lookupTables?: AddressLookupTableAccount[];
}

export interface DecodedEvent {
  name: string;
  // Field names are camelCase (Anchor Program coder).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any;
}

export interface Sent {
  label: string;
  signature: string;
  slot: number;
  computeUnits: number;
  feeLamports: number;
  sizeBytes: number;
  logs: string[];
  events: DecodedEvent[];
  response: VersionedTransactionResponse;
}

export class SimulationError extends Error {
  constructor(
    readonly label: string,
    readonly err: unknown,
    readonly logs: string[]
  ) {
    super(
      `${label}: simulation failed: ${JSON.stringify(err)}\n  ${logs.slice(-12).join("\n  ")}`
    );
  }
}

const isComputeBudget = (ix: TransactionInstruction) =>
  ix.programId.equals(ComputeBudgetProgram.programId);

/** Builds a signed versioned transaction: compute budget first, then the instructions. */
export async function buildTx(
  connection: Connection,
  instructions: TransactionInstruction[],
  signers: Keypair[],
  options: SendOptions = {}
): Promise<{
  tx: VersionedTransaction;
  blockhash: string;
  lastValidBlockHeight: number;
}> {
  const { blockhash, lastValidBlockHeight } =
    await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({
    payerKey: signers[0].publicKey,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({
        units: options.cuLimit ?? DEFAULT_CU_LIMIT,
      }),
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports:
          options.cuPriceMicroLamports ?? DEFAULT_CU_PRICE_MICRO_LAMPORTS,
      }),
      ...instructions.filter((ix) => !isComputeBudget(ix)),
    ],
  });
  const compiled = options.lookupTables
    ? message.compileToV0Message(options.lookupTables)
    : message.compileToLegacyMessage();
  const tx = new VersionedTransaction(compiled);

  // Sign with exactly the required signers; fail clearly if one is missing.
  const required = compiled.staticAccountKeys.slice(
    0,
    compiled.header.numRequiredSignatures
  );
  const byKey = new Map(signers.map((s) => [s.publicKey.toBase58(), s]));
  const missing = required.filter((k) => !byKey.has(k.toBase58()));
  if (missing.length > 0) {
    throw new Error(
      `Missing signer(s): ${missing.map((k) => k.toBase58()).join(", ")}`
    );
  }
  tx.sign(required.map((k) => byKey.get(k.toBase58())!));
  return { tx, blockhash, lastValidBlockHeight };
}

/** Simulates without sending. Never throws on a program error: returns it. */
export async function simulateIxs(
  connection: Connection,
  instructions: TransactionInstruction[],
  signers: Keypair[],
  options: SendOptions = {}
): Promise<{
  err: unknown;
  logs: string[];
  unitsConsumed: number;
  sizeBytes: number;
}> {
  const { tx } = await buildTx(connection, instructions, signers, options);
  const sim = await connection.simulateTransaction(tx, {
    sigVerify: true,
    commitment: "confirmed",
  });
  return {
    err: sim.value.err,
    logs: sim.value.logs ?? [],
    unitsConsumed: sim.value.unitsConsumed ?? 0,
    sizeBytes: tx.serialize().length,
  };
}

/**
 * Simulates, then sends and confirms. Rebroadcasts until confirmed or the
 * blockhash expires, then reads the landed transaction (CU, fee, events).
 */
export async function sendIxs(
  ctx: Ctx,
  instructions: TransactionInstruction[],
  signers: Keypair[],
  label: string,
  options: SendOptions = {}
): Promise<Sent> {
  const { connection } = ctx;
  const { tx, blockhash, lastValidBlockHeight } = await buildTx(
    connection,
    instructions,
    signers,
    options
  );
  const sim = await connection.simulateTransaction(tx, {
    sigVerify: true,
    commitment: "confirmed",
  });
  if (sim.value.err) {
    throw new SimulationError(label, sim.value.err, sim.value.logs ?? []);
  }

  const raw = tx.serialize();
  const signature = await connection.sendRawTransaction(raw, {
    skipPreflight: true,
    maxRetries: 0,
  });
  let confirmed = false;
  const rebroadcast = (async () => {
    while (!confirmed) {
      await sleep(2000);
      if (!confirmed) {
        await connection
          .sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 })
          .catch(() => undefined);
      }
    }
  })();
  try {
    const result = await connection.confirmTransaction(
      { signature, blockhash, lastValidBlockHeight },
      "confirmed"
    );
    if (result.value.err) {
      throw new Error(
        `${label}: transaction ${signature} failed: ${JSON.stringify(result.value.err)}`
      );
    }
  } finally {
    confirmed = true;
    await rebroadcast;
  }

  const response = await fetchTransaction(connection, signature);
  return {
    label,
    signature,
    slot: response.slot,
    computeUnits: response.meta?.computeUnitsConsumed ?? 0,
    feeLamports: response.meta?.fee ?? 0,
    sizeBytes: raw.length,
    logs: response.meta?.logMessages ?? [],
    events: decodeEvents(ctx.cpAmm, response),
    response,
  };
}

/** Sends a legacy Transaction built by the SDK (its instructions are re-packed). */
export function sendTx(
  ctx: Ctx,
  tx: Transaction,
  signers: Keypair[],
  label: string,
  options: SendOptions = {}
): Promise<Sent> {
  return sendIxs(ctx, tx.instructions, signers, label, options);
}

export async function fetchTransaction(
  connection: Connection,
  signature: string
): Promise<VersionedTransactionResponse> {
  for (let i = 0; i < 20; i++) {
    const response = await connection.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (response) return response;
    await sleep(1000);
  }
  throw new Error(`Transaction ${signature} not found after confirmation`);
}

/** Anchor emit_cpi! tag that prefixes self-CPI event instructions. */
const EVENT_IX_TAG = Buffer.from("e445a52e51cb9a1d", "hex");

/** Decodes DAMM v2 events (EvtSwap2, EvtInitializePool, ...) from inner instructions. */
export function decodeEvents(
  cpAmm: CpAmm,
  response: VersionedTransactionResponse
): DecodedEvent[] {
  const keys = response.transaction.message.getAccountKeys({
    accountKeysFromLookups: response.meta?.loadedAddresses,
  });
  const events: DecodedEvent[] = [];
  for (const inner of response.meta?.innerInstructions ?? []) {
    for (const ix of inner.instructions) {
      if (!keys.get(ix.programIdIndex)?.equals(DAMM_V2_PROGRAM_ID)) continue;
      const data = Buffer.from(utils.bytes.bs58.decode(ix.data));
      if (data.length < 16 || !data.subarray(0, 8).equals(EVENT_IX_TAG))
        continue;
      const event = cpAmm._program.coder.events.decode(
        data.subarray(8).toString("base64")
      );
      if (event) events.push(event as DecodedEvent);
    }
  }
  return events;
}

export function findEvent(sent: Sent, name: string): DecodedEvent["data"] {
  // Anchor may camelCase event names (EvtSwap2 -> evtSwap2).
  const event = sent.events.find(
    (e) => e.name.toLowerCase() === name.toLowerCase()
  );
  if (!event) {
    throw new Error(
      `${sent.label}: no ${name} event (got ${sent.events.map((e) => e.name).join(", ") || "none"})`
    );
  }
  return event.data;
}

/** Tops `to` up to at least `minLamports` from `from`. */
export async function topUp(
  ctx: Ctx,
  to: PublicKey,
  minLamports: number,
  label: string
): Promise<Sent | null> {
  const balance = await ctx.connection.getBalance(to);
  if (balance >= minLamports) return null;
  return sendIxs(
    ctx,
    [
      SystemProgram.transfer({
        fromPubkey: ctx.payer.publicKey,
        toPubkey: to,
        lamports: minLamports - balance,
      }),
    ],
    [ctx.payer],
    label
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Short program error for reports: the last "Error" or "failed" log lines. */
export function errorSummary(e: unknown): string {
  if (e instanceof SimulationError) {
    const lines = e.logs.filter((l) => /error|failed|Error Code/i.test(l));
    return `${JSON.stringify(e.err)} ${lines.slice(-2).join(" | ")}`.trim();
  }
  return e instanceof Error ? e.message.split("\n")[0] : String(e);
}

// ---- Transaction size and lookup tables

const compactU16Len = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);

export interface MessageStats {
  version: "legacy" | "v0";
  /** Serialized transaction size (signatures + message), computed without serializing. */
  sizeBytes: number;
  signatures: number;
  staticKeys: number;
  loadedFromTables: number;
  totalAccounts: number;
  instructions: number;
}

/** Compiles instructions (compute budget first) into a legacy or v0 message, unsigned. */
export function compileMessage(
  payer: PublicKey,
  instructions: TransactionInstruction[],
  options: SendOptions & { recentBlockhash?: string } = {}
) {
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash:
      options.recentBlockhash ?? "11111111111111111111111111111111",
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({
        units: options.cuLimit ?? DEFAULT_CU_LIMIT,
      }),
      ComputeBudgetProgram.setComputeUnitPrice({
        microLamports:
          options.cuPriceMicroLamports ?? DEFAULT_CU_PRICE_MICRO_LAMPORTS,
      }),
      ...instructions.filter((ix) => !isComputeBudget(ix)),
    ],
  });
  return options.lookupTables
    ? message.compileToV0Message(options.lookupTables)
    : message.compileToLegacyMessage();
}

/** Size and account counts of a compiled message, also for messages too large to serialize. */
export function messageStats(
  message: ReturnType<typeof compileMessage>
): MessageStats {
  const lookups =
    "addressTableLookups" in message ? message.addressTableLookups : [];
  const isV0 = message.version === 0;
  const signatures = message.header.numRequiredSignatures;
  let size = compactU16Len(signatures) + 64 * signatures;
  size += (isV0 ? 1 : 0) + 3;
  size +=
    compactU16Len(message.staticAccountKeys.length) +
    32 * message.staticAccountKeys.length +
    32;
  const ixs = message.compiledInstructions;
  size += compactU16Len(ixs.length);
  for (const ix of ixs) {
    size +=
      1 +
      compactU16Len(ix.accountKeyIndexes.length) +
      ix.accountKeyIndexes.length;
    size += compactU16Len(ix.data.length) + ix.data.length;
  }
  let loaded = 0;
  if (isV0) {
    size += compactU16Len(lookups.length);
    for (const l of lookups) {
      size +=
        32 + compactU16Len(l.writableIndexes.length) + l.writableIndexes.length;
      size +=
        compactU16Len(l.readonlyIndexes.length) + l.readonlyIndexes.length;
      loaded += l.writableIndexes.length + l.readonlyIndexes.length;
    }
  }
  return {
    version: isV0 ? "v0" : "legacy",
    sizeBytes: size,
    signatures,
    staticKeys: message.staticAccountKeys.length,
    loadedFromTables: loaded,
    totalAccounts: message.staticAccountKeys.length + loaded,
    instructions: ixs.length,
  };
}

/** Creates and fills an address lookup table, then waits until it can be used. */
export async function createLookupTable(
  ctx: Ctx,
  addresses: PublicKey[],
  label: string
): Promise<AddressLookupTableAccount> {
  // The slot must be in the SlotHashes sysvar of the node that runs the transaction.
  // Public RPCs are load-balanced and nodes lag a little, so use a slightly older
  // slot and retry with a fresh one.
  let table: PublicKey | null = null;
  for (let attempt = 1; table === null; attempt++) {
    const recentSlot = (await ctx.connection.getSlot("finalized")) - 20;
    const [createIx, address] = AddressLookupTableProgram.createLookupTable({
      authority: ctx.payer.publicKey,
      payer: ctx.payer.publicKey,
      recentSlot,
    });
    try {
      await sendIxs(
        ctx,
        [createIx],
        [ctx.payer],
        `${label}: create lookup table`
      );
      table = address;
    } catch (e) {
      if (
        attempt >= 3 ||
        !(e instanceof SimulationError) ||
        !e.logs.some((l) => l.includes("is not a recent slot"))
      )
        throw e;
      await sleep(2000);
    }
  }
  for (let i = 0; i < addresses.length; i += 20) {
    const extendIx = AddressLookupTableProgram.extendLookupTable({
      lookupTable: table,
      authority: ctx.payer.publicKey,
      payer: ctx.payer.publicKey,
      addresses: addresses.slice(i, i + 20),
    });
    await sendIxs(
      ctx,
      [extendIx],
      [ctx.payer],
      `${label}: extend lookup table`
    );
  }
  for (let i = 0; i < 60; i++) {
    const result = await ctx.connection.getAddressLookupTable(table, {
      commitment: "confirmed",
    });
    const slot = await ctx.connection.getSlot("confirmed");
    const state = result.value?.state;
    if (
      state &&
      state.addresses.length === addresses.length &&
      slot > Number(state.lastExtendedSlot)
    ) {
      return result.value!;
    }
    await sleep(1000);
  }
  throw new Error(
    `${label}: lookup table ${table.toBase58()} did not become active`
  );
}

/**
 * Size of the same work as ONE instruction of Bench's program: a placeholder
 * program id, the union of all the instructions' accounts plus Bench's own, and
 * PDAs (`notSigners`) signing through invoke_signed instead of the transaction.
 */
export function singleInstructionEstimate(
  payer: PublicKey,
  instructions: TransactionInstruction[],
  options: {
    extraWritable?: PublicKey[];
    extraReadonly?: PublicKey[];
    /** Accounts that sign the real transaction but aren't in these instructions (e.g. the creator). */
    extraSigners?: PublicKey[];
    notSigners?: PublicKey[];
    lookupTables: AddressLookupTableAccount[];
    dataBytes?: number;
  }
): { withTable: MessageStats; inline: MessageStats } {
  const metas = new Map<
    string,
    { pubkey: PublicKey; isSigner: boolean; isWritable: boolean }
  >();
  const add = (pubkey: PublicKey, isSigner: boolean, isWritable: boolean) => {
    const k = pubkey.toBase58();
    const prev = metas.get(k);
    metas.set(k, {
      pubkey,
      isSigner: (prev?.isSigner ?? false) || isSigner,
      isWritable: (prev?.isWritable ?? false) || isWritable,
    });
  };
  for (const ix of instructions) {
    if (isComputeBudget(ix)) continue;
    add(ix.programId, false, false);
    for (const k of ix.keys) add(k.pubkey, k.isSigner, k.isWritable);
  }
  (options.extraWritable ?? []).forEach((k) => add(k, false, true));
  (options.extraReadonly ?? []).forEach((k) => add(k, false, false));
  (options.extraSigners ?? []).forEach((k) => add(k, true, true));
  for (const k of options.notSigners ?? []) {
    const m = metas.get(k.toBase58());
    if (m) m.isSigner = false;
  }
  const ix = new TransactionInstruction({
    programId: Keypair.generate().publicKey,
    keys: [...metas.values()],
    data: Buffer.alloc(options.dataBytes ?? 16),
  });
  return {
    withTable: messageStats(
      compileMessage(payer, [ix], { lookupTables: options.lookupTables })
    ),
    inline: messageStats(compileMessage(payer, [ix])),
  };
}
