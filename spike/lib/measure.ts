/**
 * A landed transaction measured against Solana's limits, and the size of a
 * list of instructions as a version 1 transaction before anything is sent.
 * Generic: nothing here knows Bench's programs (sdkCompare.ts checks the
 * DLMM Pro calls themselves).
 *
 * A landed transaction is what web3.js reads back (legacy and version 0,
 * `getTransaction(sig, { maxSupportedTransactionVersion: 0 })`, as `sendIxs`
 * does), or a version 1 transaction as `txV1.ts` reads it back: web3.js 1.x
 * can't read version 1.
 */
import { utils } from "@coral-xyz/anchor";
import {
  ComputeBudgetProgram,
  Connection,
  PublicKey,
  TransactionInstruction,
  VersionedTransactionResponse,
} from "@solana/web3.js";

/**
 * Solana's limits on one transaction (2026-11-20): sizes and version 1's
 * counts from @solana/kit 8.6 and SIMD-0385, loaded data from SIMD-0186,
 * the rest from solana.com's compute budget constants. The stack height
 * stays 5 until SIMD-0268 (9) is activated, which waits for SIMD-0219.
 */
export const LIMITS = {
  /** Bytes of a legacy or version 0 transaction. */
  legacyBytes: 1232,
  /** Bytes of a version 1 transaction. */
  v1Bytes: 4096,
  /** Accounts one transaction may name, those from lookup tables included. */
  accounts: 64,
  /** Entries of the instruction trace: the top-level instructions and every call they make. */
  trace: 64,
  /** How deep calls nest: a top-level instruction is 1, a call it makes 2. */
  stackHeight: 5,
  computeUnits: 1_400_000,
  /** Bytes of account data one transaction may load. */
  loadedAccountsDataSize: 64 * 1024 * 1024,
  /** Signatures and top-level instructions of a version 1 transaction. */
  v1Signatures: 12,
  v1Instructions: 64,
} as const;

// ---------------------------------------------------- landed transactions

/**
 * A version 1 transaction as `txV1.ts` reads it back: its bytes, the
 * message decoded with @solana/kit, and the RPC's meta with u64s as numbers.
 */
export interface LandedV1Transaction {
  version: 1;
  slot: number;
  /** The transaction's bytes as the RPC returned them: the wire format as sent. */
  wire: Buffer;
  signatures: string[];
  header: {
    numRequiredSignatures: number;
    numReadonlySignedAccounts: number;
    numReadonlyUnsignedAccounts: number;
  };
  /** Every account the message names, in its order: version 1 has no lookup tables. */
  accountKeys: PublicKey[];
  instructions: {
    programIdIndex: number;
    accountKeyIndexes: number[];
    data: Buffer;
  }[];
  /** The budget the message carries; null where its bit isn't set. */
  config: {
    computeUnitLimit: number | null;
    loadedAccountsDataSizeLimit: number | null;
    heapSize: number | null;
    priorityFeeLamports: bigint | null;
  };
  meta: {
    err: unknown;
    fee: number;
    computeUnitsConsumed: number | null;
    logMessages: string[];
    preBalances: number[];
    postBalances: number[];
    innerInstructions: InnerInstructionGroup[];
  };
}

/** What `measureTransaction` and `compareWithSdk` read. */
export type LandedTransaction =
  VersionedTransactionResponse | LandedV1Transaction;

/**
 * The calls made inside one top-level instruction, as the RPC reports them
 * (data in base58). web3.js's type leaves out `stackHeight`, which the RPC
 * sends and web3.js passes through.
 */
export interface InnerInstructionGroup {
  index: number;
  instructions: {
    programIdIndex: number;
    accounts: number[];
    data: string;
    stackHeight?: number | null;
  }[];
}

/** One instruction of a landed transaction; its indexes point into `LandedView.keys`. */
export interface ViewInstruction {
  programIdIndex: number;
  accounts: number[];
  data: Buffer;
}

/** A landed transaction of any version in one shape. */
export interface LandedView {
  version: "legacy" | 0 | 1;
  signatures: string[];
  /** Its size on the wire, as sent. */
  wireBytes: number;
  /** Every account by its index: the static keys, then those loaded writable, then those loaded read-only. */
  keys: PublicKey[];
  staticKeys: number;
  lookupTables: number;
  /** Stack height 1. */
  topLevel: ViewInstruction[];
  /** The calls made inside them, in the order they ran. */
  inner: (ViewInstruction & { parent: number; stackHeight: number | null })[];
  preBalances: number[];
  computeUnits: number | null;
}

const compactU16Len = (n: number) => (n < 0x80 ? 1 : n < 0x4000 ? 2 : 3);

export function isLandedV1(
  landed: LandedTransaction
): landed is LandedV1Transaction {
  return (landed.version as unknown) === 1;
}

function innerOf(groups: InnerInstructionGroup[]): LandedView["inner"] {
  return groups.flatMap((group) =>
    group.instructions.map((ix) => ({
      parent: group.index,
      programIdIndex: ix.programIdIndex,
      accounts: [...ix.accounts],
      data: Buffer.from(utils.bytes.bs58.decode(ix.data)),
      stackHeight: typeof ix.stackHeight === "number" ? ix.stackHeight : null,
    }))
  );
}

/** A landed transaction of any version as a `LandedView`. */
export function landedView(landed: LandedTransaction): LandedView {
  if (isLandedV1(landed)) {
    return {
      version: 1,
      signatures: landed.signatures,
      wireBytes: landed.wire.length,
      keys: landed.accountKeys,
      staticKeys: landed.accountKeys.length,
      lookupTables: 0,
      topLevel: landed.instructions.map((ix) => ({
        programIdIndex: ix.programIdIndex,
        accounts: [...ix.accountKeyIndexes],
        data: ix.data,
      })),
      inner: innerOf(landed.meta.innerInstructions),
      preBalances: landed.meta.preBalances,
      computeUnits: landed.meta.computeUnitsConsumed,
    };
  }
  const { message, signatures } = landed.transaction;
  const keys = message
    .getAccountKeys({
      accountKeysFromLookups: landed.meta?.loadedAddresses ?? undefined,
    })
    .keySegments()
    .flat();
  return {
    version: landed.version ?? "legacy",
    signatures,
    // The message as the RPC returned it serializes back to the bytes that
    // were signed: legacy and version 0 have one encoding.
    wireBytes:
      compactU16Len(signatures.length) +
      64 * signatures.length +
      message.serialize().length,
    keys,
    staticKeys: message.staticAccountKeys.length,
    lookupTables: message.addressTableLookups.length,
    topLevel: message.compiledInstructions.map((ix) => ({
      programIdIndex: ix.programIdIndex,
      accounts: [...ix.accountKeyIndexes],
      data: Buffer.from(ix.data),
    })),
    inner: innerOf(
      (landed.meta?.innerInstructions ?? []) as InnerInstructionGroup[]
    ),
    preBalances: landed.meta?.preBalances ?? [],
    computeUnits: landed.meta?.computeUnitsConsumed ?? null,
  };
}

// ------------------------------------------------------------ the measures

export interface Measures {
  version: "legacy" | 0 | 1;
  /** Top-level instructions, ComputeBudget ones included. */
  topLevel: number;
  /** The calls made inside them, DLMM Pro's event self-CPIs included. */
  inner: number;
  /** Entries of the instruction trace: top-level plus inner (limit 64). */
  trace: number;
  /** Top-level ComputeBudget instructions. */
  computeBudget: number;
  /** The trace without them: the same work as a version 1 transaction, which carries its budget in the message. */
  traceWithoutComputeBudget: number;
  /** The deepest call: 1 if nothing calls another program (limit 5); null if the RPC didn't report heights. */
  maxStackHeight: number | null;
  /** Distinct accounts: static keys plus addresses loaded from lookup tables (limit 64). */
  accounts: number;
  staticKeys: number;
  loadedFromTables: number;
  lookupTables: number;
  signatures: number;
  /** The transaction's size on the wire, as sent. */
  wireBytes: number;
  computeUnits: number | null;
  /** Account data loaded, as SIMD-0186 counts it (see `loadedAccountsData`). */
  loadedAccountsDataSize: number;
  /**
   * Accounts that existed before the transaction and not after (closed in
   * it): their data length can't be read afterwards, so they count 64 bytes
   * without their data and `loadedAccountsDataSize` is short by it.
   */
  closedInside: string[];
}

/**
 * Measures a landed transaction. The loaded data is counted afterwards, from
 * the accounts as they are now: an account that didn't exist before the
 * transaction (pre-balance 0) counts 0, as it did when the runtime loaded
 * it; one resized inside the transaction counts at its new size. For the
 * exact figure before sending, use `loadedAccountsData` on `accountsOf`.
 */
export async function measureTransaction(
  connection: Connection,
  landed: LandedTransaction
): Promise<Measures> {
  const view = landedView(landed);
  const computeBudget = view.topLevel.filter((ix) =>
    view.keys[ix.programIdIndex]?.equals(ComputeBudgetProgram.programId)
  ).length;
  let maxStackHeight: number | null = 1;
  for (const ix of view.inner) {
    if (ix.stackHeight === null) maxStackHeight = null;
    else if (maxStackHeight !== null && ix.stackHeight > maxStackHeight)
      maxStackHeight = ix.stackHeight;
  }
  const preBalancesKnown = view.preBalances.length === view.keys.length;
  const existedBefore = view.keys.filter(
    (_, i) => !preBalancesKnown || view.preBalances[i] > 0
  );
  const loaded = await loadedAccountsData(
    connection,
    existedBefore,
    view.lookupTables
  );
  // Gone now but loaded then: 64 bytes each, their data unknown.
  const closedInside = preBalancesKnown ? loaded.missing : [];
  const topLevel = view.topLevel.length;
  const inner = view.inner.length;
  return {
    version: view.version,
    topLevel,
    inner,
    trace: topLevel + inner,
    computeBudget,
    traceWithoutComputeBudget: topLevel + inner - computeBudget,
    maxStackHeight,
    accounts: new Set(view.keys.map((k) => k.toBase58())).size,
    staticKeys: view.staticKeys,
    loadedFromTables: view.keys.length - view.staticKeys,
    lookupTables: view.lookupTables,
    signatures: view.signatures.length,
    wireBytes: view.wireBytes,
    computeUnits: view.computeUnits,
    loadedAccountsDataSize:
      loaded.bytes + ACCOUNT_BASE_BYTES * closedInside.length,
    closedInside: closedInside.map((k) => k.toBase58()),
  };
}

// ------------------------------------------------- loaded data (SIMD-0186)

const UPGRADEABLE_LOADER = new PublicKey(
  "BPFLoaderUpgradeab1e11111111111111111111111"
);
/** Built by the runtime for each transaction, never loaded: it counts 0 (as in Agave). */
const INSTRUCTIONS_SYSVAR = new PublicKey(
  "Sysvar1nstructions1111111111111111111111111"
);
/** SIMD-0186: what each loaded account counts beyond its data. */
const ACCOUNT_BASE_BYTES = 64;
/** SIMD-0186: what each lookup table a transaction uses counts, flat. */
const LOOKUP_TABLE_BYTES = 8248;

export interface LoadedAccountsData {
  bytes: number;
  /** Accounts counted, each once: the named ones that exist and the programdata accounts added. */
  accounts: number;
  /** Programdata accounts added for the upgradeable programs named (not named themselves). */
  programData: number;
  lookupTables: number;
  /** Named accounts that don't exist: they count 0. */
  missing: PublicKey[];
}

interface AccountHead {
  /** The data length. */
  space: number;
  owner: PublicKey;
  /** The data's first 36 bytes: enough to find an upgradeable program's programdata. */
  head: Buffer;
}

/** Data length, owner and first bytes of each account as it is now; null where it doesn't exist. */
async function accountHeads(
  connection: Connection,
  addresses: PublicKey[]
): Promise<(AccountHead | null)[]> {
  const heads: (AccountHead | null)[] = [];
  for (let i = 0; i < addresses.length; i += 100) {
    const chunk = addresses.slice(i, i + 100);
    const infos = await connection.getMultipleAccountsInfo(chunk, {
      commitment: "confirmed",
      dataSlice: { offset: 0, length: 36 },
    });
    for (const [j, info] of infos.entries()) {
      if (!info) {
        heads.push(null);
        continue;
      }
      // The RPC sends the full length as `space`; web3.js passes it through.
      let space = (info as { space?: number }).space;
      if (typeof space !== "number") {
        const full = await connection.getAccountInfo(chunk[j], "confirmed");
        space = full?.data.length ?? 0;
      }
      heads.push({ space, owner: info.owner, head: info.data });
    }
  }
  return heads;
}

/** The programdata address of an upgradeable program's account, or null for any other account. */
function programDataOf(account: AccountHead): PublicKey | null {
  if (!account.owner.equals(UPGRADEABLE_LOADER) || account.head.length < 36)
    return null;
  // UpgradeableLoaderState::Program { programdata_address }: tag 2 (u32), then the address.
  if (account.head.readUInt32LE(0) !== 2) return null;
  return new PublicKey(account.head.subarray(4, 36));
}

/**
 * The account data a transaction naming `addresses` loads if it runs now,
 * as SIMD-0186 counts it: every named account once, its data length plus 64
 * bytes, 0 if it doesn't exist; for each upgradeable (LoaderV3) program
 * named, its programdata account too, whether or not an instruction calls
 * it; and 8,248 bytes for each lookup table used. Read-only and writable
 * accounts count the same; loaders count only if named; the instructions
 * sysvar counts 0 (the runtime builds it, as Agave counts it).
 */
export async function loadedAccountsData(
  connection: Connection,
  addresses: PublicKey[],
  lookupTables = 0
): Promise<LoadedAccountsData> {
  const named = uniqueKeys(addresses).filter(
    (key) => !key.equals(INSTRUCTIONS_SYSVAR)
  );
  const heads = await accountHeads(connection, named);
  const sizes = new Map<string, number>();
  const missing: PublicKey[] = [];
  const programDataKeys: PublicKey[] = [];
  named.forEach((key, i) => {
    const account = heads[i];
    if (!account) {
      missing.push(key);
      return;
    }
    sizes.set(key.toBase58(), account.space);
    const programData = programDataOf(account);
    if (programData) programDataKeys.push(programData);
  });
  const added = uniqueKeys(programDataKeys).filter(
    (key) => !named.some((n) => n.equals(key))
  );
  const addedHeads = await accountHeads(connection, added);
  let programData = 0;
  added.forEach((key, i) => {
    const account = addedHeads[i];
    if (!account) return;
    sizes.set(key.toBase58(), account.space);
    programData++;
  });
  let bytes = lookupTables * LOOKUP_TABLE_BYTES;
  for (const space of sizes.values()) bytes += space + ACCOUNT_BASE_BYTES;
  return {
    bytes,
    accounts: sizes.size,
    programData,
    lookupTables,
    missing,
  };
}

function uniqueKeys(keys: PublicKey[]): PublicKey[] {
  const seen = new Map<string, PublicKey>();
  for (const key of keys) seen.set(key.toBase58(), key);
  return [...seen.values()];
}

/**
 * The distinct accounts of the message a fee payer and these instructions
 * make, the fee payer first: what `loadedAccountsData` needs before sending.
 * ComputeBudget instructions name the ComputeBudget program: leave them out
 * for a version 1 transaction, which carries its budget in the message.
 */
export function accountsOf(
  payer: PublicKey,
  instructions: TransactionInstruction[]
): PublicKey[] {
  return uniqueKeys([
    payer,
    ...instructions.flatMap((ix) => [
      ix.programId,
      ...ix.keys.map((k) => k.pubkey),
    ]),
  ]);
}

// ------------------------------------------------- size as version 1

export interface V1Size {
  /** The transaction's size on the wire. */
  bytes: number;
  signatures: number;
  accounts: number;
  instructions: number;
  /** ComputeBudget instructions left out: version 1 carries the budget in the message. */
  droppedComputeBudget: number;
  /** Within every limit of the format. */
  fits: boolean;
  /** The limits it breaks, if any. */
  problems: string[];
}

/**
 * The exact size of these instructions as a version 1 transaction
 * (SIMD-0385; the layout of @solana/kit 8.6's v1 codecs), counted without
 * building it, so also for one that doesn't fit:
 *
 *   message:    version 1 | header 3 | config mask 4 | blockhash 32
 *               | instruction count 1 | account count 1 | accounts 32 each
 *               | config values: compute unit limit 4, loaded data limit 4,
 *                 heap size 4 if asked, priority fee 8 if asked
 *               | instruction headers 4 each (program index 1, account
 *                 count 1, data length 2)
 *               | per instruction: its account indexes 1 each, its data
 *   signatures: 64 each, after the message, no count in front
 *
 * No lookup tables: every account is inline. `signers` overrides the
 * signature count, which is otherwise the fee payer plus every distinct
 * account the instructions mark as a signer.
 */
export function v1Size(
  payer: PublicKey,
  instructions: TransactionInstruction[],
  options: {
    signers?: number;
    heapSize?: number;
    priorityFeeLamports?: bigint;
  } = {}
): V1Size {
  const work = instructions.filter(
    (ix) => !ix.programId.equals(ComputeBudgetProgram.programId)
  );
  const accounts = accountsOf(payer, work).length;
  const signerKeys = new Set([payer.toBase58()]);
  for (const ix of work)
    for (const k of ix.keys)
      if (k.isSigner) signerKeys.add(k.pubkey.toBase58());
  const signatures = options.signers ?? signerKeys.size;
  const config =
    4 +
    4 +
    (options.heapSize !== undefined ? 4 : 0) +
    (options.priorityFeeLamports !== undefined ? 8 : 0);
  let bytes =
    1 +
    3 +
    4 +
    32 +
    1 +
    1 +
    32 * accounts +
    config +
    4 * work.length +
    64 * signatures;
  for (const ix of work) bytes += ix.keys.length + ix.data.length;

  const problems: string[] = [];
  if (bytes > LIMITS.v1Bytes)
    problems.push(`${bytes} bytes, more than ${LIMITS.v1Bytes}`);
  if (accounts > LIMITS.accounts)
    problems.push(`${accounts} accounts, more than ${LIMITS.accounts}`);
  if (signatures > LIMITS.v1Signatures)
    problems.push(`${signatures} signatures, more than ${LIMITS.v1Signatures}`);
  if (work.length > LIMITS.v1Instructions)
    problems.push(
      `${work.length} instructions, more than ${LIMITS.v1Instructions}`
    );
  work.forEach((ix, i) => {
    if (ix.keys.length > 255)
      problems.push(`instruction ${i} names ${ix.keys.length} accounts`);
    if (ix.data.length > 0xffff)
      problems.push(`instruction ${i} has ${ix.data.length} bytes of data`);
  });
  return {
    bytes,
    signatures,
    accounts,
    instructions: work.length,
    droppedComputeBudget: instructions.length - work.length,
    fits: problems.length === 0,
    problems,
  };
}
