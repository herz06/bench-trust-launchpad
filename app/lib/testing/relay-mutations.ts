/**
 * Test-only (step 10): the catalogue of changes a signed-in member can make
 * to a transaction before they send it to one of Bench's relays, or that a
 * wrong Bench server can make to one before a member's browser signs it. Each
 * change is plain data that fast-check generates and shrinks; `applyChange`
 * carries it out on the wire bytes, with `v1-wire.ts` (not kit) reading and
 * writing them.
 *
 * Indices and picks are free numbers, taken modulo what the transaction has,
 * so every change applies to every transaction. A change that can't apply
 * (a transaction that can't be read any more) leaves the bytes as they are.
 *
 * No module of the app imports this.
 */
import fc from "fast-check";
import type { Address } from "@solana/kit";
import {
  bytesOf,
  encodeOlderMessage,
  encodeSignaturesFirst,
  encodeV1,
  KNOWN_CONFIG_BITS,
  maskFor,
  parseV1,
  withLoneFeeBit,
  type Config,
  type RawInstruction,
  type V1,
} from "./v1-wire";

/** An account with its role, as a message's sections give it. */
type Meta = { address: Uint8Array; signer: boolean; writable: boolean };

/** An address a change may bring in: another member's, another token's, a program's, … */
export type Pool = {
  addresses: readonly Address[];
  /** Programs an added instruction may call. */
  programs: readonly Address[];
};

export type Change =
  | { kind: "none" }
  // the wire bytes
  | { kind: "flipByte"; at: number; xor: number }
  | { kind: "insertBytes"; at: number; bytes: Uint8Array }
  | { kind: "deleteBytes"; at: number; count: number }
  | { kind: "appendBytes"; bytes: Uint8Array }
  | { kind: "truncate"; count: number }
  // the envelope
  | { kind: "versionByte"; value: number }
  | { kind: "signaturesFirst" }
  | { kind: "otherVersion"; v0: boolean }
  | { kind: "signerCount"; delta: number; keepSlots: boolean }
  // the message's settings
  | { kind: "unknownConfigBits"; bits: number }
  | { kind: "dropConfigBit"; bit: number }
  /**
   * Half a priority fee: one of the fee's two mask bits, with 0, 4 or 8
   * bytes for its value (the second review's H-27 and T3; v1-wire.ts:
   * withLoneFeeBit). A cluster may read the instructions after it otherwise
   * than kit, so every check refuses it.
   */
  | { kind: "halfPriorityFee"; bit: 1 | 2; valueBytes: 0 | 4 | 8 }
  | {
      kind: "budget";
      field: BudgetField;
      value: "absent" | "zero" | "edge" | "over" | "random";
      random: number;
    }
  // instructions
  | {
      kind: "addInstruction";
      at: number;
      program: number;
      accounts: Array<{ pick: number; signer: boolean; writable: boolean }>;
      template: "random" | "transferFromPayer" | "transferFromMember" | "copy";
      copyOf: number;
      data: Uint8Array;
      lamports: bigint;
    }
  | { kind: "removeInstruction"; index: number }
  | { kind: "swapInstructions"; a: number; b: number }
  | { kind: "duplicateInstruction"; index: number; at: number }
  | { kind: "otherProgram"; index: number; pick: number; own: boolean }
  // accounts
  | { kind: "replaceAccount"; index: number; pick: number }
  | {
      kind: "addAccount";
      pick: number;
      signer: boolean;
      writable: boolean;
    }
  | { kind: "duplicateAccount"; index: number; repoint: number }
  | {
      kind: "instructionAccount";
      instruction: number;
      remove: boolean;
      at: number;
      /** At the end of the instruction's accounts, instead of `at`. */
      last: boolean;
      pick: number;
      /** One of the message's own accounts, instead of the pool's. */
      own: boolean;
      signer: boolean;
      writable: boolean;
    }
  | { kind: "trailingMessageBytes"; bytes: Uint8Array }
  | { kind: "signatureSlot"; slot: number; bytes: Uint8Array }
  | { kind: "indexOutOfRange"; instruction: number; slot: number; over: number }
  | { kind: "role"; index: number; signer: boolean; writable: boolean }
  | { kind: "feePayer"; with: number; signer: boolean }
  | { kind: "writable"; index: number; program: boolean }
  | { kind: "repointAccount"; instruction: number; slot: number; to: number }
  // instruction data
  | { kind: "dataAppend"; index: number; bytes: Uint8Array }
  | { kind: "dataTruncate"; index: number; count: number }
  | { kind: "dataFlip"; index: number; at: number; xor: number }
  | { kind: "dataU64"; index: number; at: number; value: bigint }
  // precompile data: the secp256r1 passkey check, the Ed25519 approval
  | {
      kind: "precompileCount";
      program: "secp256r1" | "ed25519";
      value: number;
    }
  | {
      kind: "precompileField";
      program: "secp256r1" | "ed25519";
      field: number;
      value: number;
    }
  | {
      kind: "precompilePadding";
      program: "secp256r1" | "ed25519";
      bytes: Uint8Array;
    }
  | {
      kind: "precompileRelayout";
      program: "secp256r1" | "ed25519";
      gap: number;
      order: number;
    }
  | {
      kind: "precompileProgram";
      program: "secp256r1" | "ed25519";
      /** One of the message's own accounts takes the precompile's place as the program. */
      to: number;
    }
  | {
      kind: "precompileAccount";
      program: "secp256r1" | "ed25519";
      /** The member's wallet, or one of the message's own accounts. */
      member: boolean;
      to: number;
    };

export const SECP256R1_PROGRAM = "Secp256r1SigVerify1111111111111111111111111";
export const ED25519_PROGRAM = "Ed25519SigVerify111111111111111111111111111";

// ---------------------------------------------------------------- generating changes

const small = fc.nat({ max: 255 });
const bytes = (max: number) => fc.uint8Array({ minLength: 1, maxLength: max });

/** Every change of the catalogue; `weights` leaves some out (0) or favours them. */
export function changeArbitrary(
  weights: Partial<Record<Change["kind"], number>> = {}
): fc.Arbitrary<Change> {
  const w = (kind: Change["kind"], base = 1) => weights[kind] ?? base;
  const role = { signer: fc.boolean(), writable: fc.boolean() };
  const entries: Array<{ weight: number; arbitrary: fc.Arbitrary<Change> }> = [
    { weight: w("none", 3), arbitrary: fc.constant({ kind: "none" as const }) },
    {
      weight: w("flipByte"),
      arbitrary: fc.record({
        kind: fc.constant("flipByte" as const),
        at: fc.nat(),
        xor: fc.integer({ min: 1, max: 255 }),
      }),
    },
    {
      weight: w("insertBytes"),
      arbitrary: fc.record({
        kind: fc.constant("insertBytes" as const),
        at: fc.nat(),
        bytes: bytes(70),
      }),
    },
    {
      weight: w("deleteBytes"),
      arbitrary: fc.record({
        kind: fc.constant("deleteBytes" as const),
        at: fc.nat(),
        count: fc.integer({ min: 1, max: 70 }),
      }),
    },
    {
      weight: w("appendBytes"),
      arbitrary: fc.record({
        kind: fc.constant("appendBytes" as const),
        bytes: fc.oneof(
          bytes(8),
          fc.uint8Array({ minLength: 64, maxLength: 64 })
        ),
      }),
    },
    {
      weight: w("truncate"),
      arbitrary: fc.record({
        kind: fc.constant("truncate" as const),
        count: fc.integer({ min: 1, max: 130 }),
      }),
    },
    {
      weight: w("versionByte"),
      arbitrary: fc.record({
        kind: fc.constant("versionByte" as const),
        value: fc.oneof(
          fc.constantFrom(0x00, 0x01, 0x02, 0x80, 0x82, 0xff),
          small
        ),
      }),
    },
    {
      weight: w("signaturesFirst"),
      arbitrary: fc.constant({ kind: "signaturesFirst" as const }),
    },
    {
      weight: w("otherVersion"),
      arbitrary: fc.record({
        kind: fc.constant("otherVersion" as const),
        v0: fc.boolean(),
      }),
    },
    {
      weight: w("signerCount"),
      arbitrary: fc.record({
        kind: fc.constant("signerCount" as const),
        delta: fc.constantFrom(-2, -1, 1, 2),
        keepSlots: fc.boolean(),
      }),
    },
    {
      weight: w("unknownConfigBits"),
      arbitrary: fc.record({
        kind: fc.constant("unknownConfigBits" as const),
        bits: fc.oneof(
          fc.integer({ min: 0, max: 26 }).map((bit) => 1 << (bit + 5)),
          fc.integer({ min: 1, max: 2 ** 27 - 1 }).map((n) => (n << 5) >>> 0)
        ),
      }),
    },
    {
      weight: w("dropConfigBit"),
      arbitrary: fc.record({
        kind: fc.constant("dropConfigBit" as const),
        bit: fc.integer({ min: 0, max: 4 }),
      }),
    },
    {
      weight: w("halfPriorityFee"),
      arbitrary: fc.record({
        kind: fc.constant("halfPriorityFee" as const),
        bit: fc.constantFrom(1 as const, 2 as const),
        valueBytes: fc.constantFrom(0 as const, 4 as const, 8 as const),
      }),
    },
    {
      weight: w("budget", 3),
      arbitrary: fc.record({
        kind: fc.constant("budget" as const),
        field: fc.constantFrom<BudgetField>(
          "priorityFee",
          "computeUnitLimit",
          "loadedAccountsDataSizeLimit",
          "heapSize"
        ),
        // Over the cap most often: what a cap must refuse.
        value: fc.oneof(
          { weight: 1, arbitrary: fc.constant("absent" as const) },
          { weight: 1, arbitrary: fc.constant("zero" as const) },
          { weight: 2, arbitrary: fc.constant("edge" as const) },
          { weight: 3, arbitrary: fc.constant("over" as const) },
          { weight: 2, arbitrary: fc.constant("random" as const) }
        ),
        random: fc.nat(),
      }),
    },
    {
      weight: w("addInstruction", 2),
      arbitrary: fc.record({
        kind: fc.constant("addInstruction" as const),
        at: fc.nat(),
        program: fc.nat(),
        accounts: fc.array(fc.record({ pick: fc.nat(), ...role }), {
          maxLength: 3,
        }),
        template: fc.constantFrom(
          "random" as const,
          "transferFromPayer" as const,
          "transferFromMember" as const,
          "copy" as const
        ),
        copyOf: fc.nat(),
        data: fc.uint8Array({ maxLength: 24 }),
        lamports: fc.bigInt({ min: 1n, max: 10n ** 12n }),
      }),
    },
    {
      weight: w("removeInstruction"),
      arbitrary: fc.record({
        kind: fc.constant("removeInstruction" as const),
        index: fc.nat(),
      }),
    },
    {
      weight: w("swapInstructions"),
      arbitrary: fc.record({
        kind: fc.constant("swapInstructions" as const),
        a: fc.nat(),
        b: fc.nat(),
      }),
    },
    {
      weight: w("duplicateInstruction"),
      arbitrary: fc.record({
        kind: fc.constant("duplicateInstruction" as const),
        index: fc.nat(),
        at: fc.nat(),
      }),
    },
    {
      weight: w("otherProgram"),
      arbitrary: fc.record({
        kind: fc.constant("otherProgram" as const),
        index: fc.nat(),
        pick: fc.nat(),
        own: fc.boolean(),
      }),
    },
    {
      weight: w("replaceAccount", 3),
      arbitrary: fc.record({
        kind: fc.constant("replaceAccount" as const),
        index: fc.nat(),
        pick: fc.nat(),
      }),
    },
    {
      weight: w("addAccount"),
      arbitrary: fc.record({
        kind: fc.constant("addAccount" as const),
        pick: fc.nat(),
        // Mostly read-only and not signing: what no rule but the allowlist refuses.
        signer: fc.oneof(
          { weight: 3, arbitrary: fc.constant(false) },
          { weight: 1, arbitrary: fc.constant(true) }
        ),
        writable: fc.oneof(
          { weight: 3, arbitrary: fc.constant(false) },
          { weight: 1, arbitrary: fc.constant(true) }
        ),
      }),
    },
    {
      weight: w("duplicateAccount"),
      arbitrary: fc.record({
        kind: fc.constant("duplicateAccount" as const),
        index: fc.nat(),
        repoint: fc.nat(),
      }),
    },
    {
      weight: w("instructionAccount", 2),
      arbitrary: fc.record({
        kind: fc.constant("instructionAccount" as const),
        instruction: fc.nat(),
        remove: fc.boolean(),
        at: fc.nat(),
        last: fc.boolean(),
        pick: fc.nat(),
        own: fc.boolean(),
        ...role,
      }),
    },
    {
      weight: w("signatureSlot", 2),
      arbitrary: fc.record({
        kind: fc.constant("signatureSlot" as const),
        slot: fc.nat(),
        bytes: fc.uint8Array({ minLength: 64, maxLength: 64 }),
      }),
    },
    {
      weight: w("trailingMessageBytes"),
      arbitrary: fc.record({
        kind: fc.constant("trailingMessageBytes" as const),
        bytes: bytes(9),
      }),
    },
    {
      weight: w("indexOutOfRange"),
      arbitrary: fc.record({
        kind: fc.constant("indexOutOfRange" as const),
        instruction: fc.nat(),
        slot: fc.integer({ min: -1, max: 40 }),
        over: fc.nat({ max: 200 }),
      }),
    },
    {
      weight: w("role", 3),
      arbitrary: fc.record({
        kind: fc.constant("role" as const),
        index: fc.nat(),
        ...role,
      }),
    },
    {
      weight: w("feePayer", 2),
      arbitrary: fc.record({
        kind: fc.constant("feePayer" as const),
        with: fc.nat(),
        signer: fc.boolean(),
      }),
    },
    {
      weight: w("writable", 2),
      arbitrary: fc.record({
        kind: fc.constant("writable" as const),
        index: fc.nat(),
        program: fc.boolean(),
      }),
    },
    {
      weight: w("repointAccount", 2),
      arbitrary: fc.record({
        kind: fc.constant("repointAccount" as const),
        instruction: fc.nat(),
        slot: fc.nat(),
        to: fc.nat(),
      }),
    },
    {
      weight: w("dataAppend"),
      arbitrary: fc.record({
        kind: fc.constant("dataAppend" as const),
        index: fc.nat(),
        bytes: bytes(9),
      }),
    },
    {
      weight: w("dataTruncate"),
      arbitrary: fc.record({
        kind: fc.constant("dataTruncate" as const),
        index: fc.nat(),
        count: fc.integer({ min: 1, max: 12 }),
      }),
    },
    {
      weight: w("dataFlip"),
      arbitrary: fc.record({
        kind: fc.constant("dataFlip" as const),
        index: fc.nat(),
        at: fc.oneof(fc.nat({ max: 7 }), fc.nat()),
        xor: fc.integer({ min: 1, max: 255 }),
      }),
    },
    {
      weight: w("dataU64"),
      arbitrary: fc.record({
        kind: fc.constant("dataU64" as const),
        index: fc.nat(),
        at: fc.constantFrom(8, 8, 8, 0, 4, 16),
        value: fc.oneof(
          fc.bigInt({ min: 0n, max: 2n ** 64n - 1n }),
          fc.bigInt({ min: 0n, max: 2_000_000n })
        ),
      }),
    },
    {
      weight: w("precompileCount", 2),
      arbitrary: fc.record({
        kind: fc.constant("precompileCount" as const),
        program: fc.constantFrom("secp256r1" as const, "ed25519" as const),
        value: fc.oneof(fc.constantFrom(0, 2, 255), small),
      }),
    },
    {
      weight: w("precompileField", 2),
      arbitrary: fc.record({
        kind: fc.constant("precompileField" as const),
        program: fc.constantFrom("secp256r1" as const, "ed25519" as const),
        field: fc.integer({ min: 0, max: 6 }),
        value: fc.oneof(
          fc.constantFrom(0, 1, 0xfffe, 0xffff),
          fc.nat({ max: 0xffff })
        ),
      }),
    },
    {
      weight: w("precompilePadding", 2),
      arbitrary: fc.record({
        kind: fc.constant("precompilePadding" as const),
        program: fc.constantFrom("secp256r1" as const, "ed25519" as const),
        bytes: bytes(40),
      }),
    },
    {
      weight: w("precompileRelayout", 2),
      arbitrary: fc.record({
        kind: fc.constant("precompileRelayout" as const),
        program: fc.constantFrom("secp256r1" as const, "ed25519" as const),
        gap: fc.nat({ max: 12 }),
        order: fc.nat({ max: 5 }),
      }),
    },
    {
      weight: w("precompileProgram", 2),
      arbitrary: fc.record({
        kind: fc.constant("precompileProgram" as const),
        program: fc.constantFrom("secp256r1" as const, "ed25519" as const),
        to: fc.nat(),
      }),
    },
    {
      weight: w("precompileAccount", 2),
      arbitrary: fc.record({
        kind: fc.constant("precompileAccount" as const),
        program: fc.constantFrom("secp256r1" as const, "ed25519" as const),
        member: fc.boolean(),
        to: fc.nat(),
      }),
    },
  ];
  return fc.oneof(...entries.filter((entry) => entry.weight > 0));
}

// ---------------------------------------------------------------- carrying them out

function metasOf(tx: V1): Meta[] {
  const { signers, readonlySigners, readonlyNonSigners } = tx.header;
  return tx.accounts.map((address, i) => ({
    address,
    signer: i < signers,
    writable:
      i < signers
        ? i < signers - readonlySigners
        : i < tx.accounts.length - readonlyNonSigners,
  }));
}

const key = (bytes: Uint8Array) => Array.from(bytes).join(",");

/**
 * Puts accounts with roles back into a message's sections (writable
 * signers, read-only signers, writable non-signers, read-only non-signers),
 * keeping their order within each, and points the instructions and the
 * signature slots at the new places. The fee payer stays first while it is a
 * writable signer.
 */
function assemble(
  tx: V1,
  metas: readonly Meta[],
  instructions: readonly RawInstruction[]
): V1 {
  const rank = (meta: Meta) =>
    meta.signer ? (meta.writable ? 0 : 1) : meta.writable ? 2 : 3;
  const order = metas
    .map((meta, index) => ({ meta, index }))
    .sort((a, b) => rank(a.meta) - rank(b.meta) || a.index - b.index);
  const moved = new Map(order.map(({ index }, at) => [index, at]));
  const signers = order.filter(({ meta }) => meta.signer).length;
  const readonlySigners = order.filter(
    ({ meta }) => meta.signer && !meta.writable
  ).length;
  const readonlyNonSigners = order.filter(
    ({ meta }) => !meta.signer && !meta.writable
  ).length;
  const oldSlots = new Map<string, Uint8Array>();
  tx.accounts.forEach((address, i) => {
    if (i < tx.signatures.length) oldSlots.set(key(address), tx.signatures[i]);
  });
  const remap = (index: number) => moved.get(index) ?? index;
  return {
    ...tx,
    header: { signers, readonlySigners, readonlyNonSigners },
    accounts: order.map(({ meta }) => meta.address),
    instructions: instructions.map((ix) => ({
      program: remap(ix.program),
      accounts: ix.accounts.map(remap),
      data: ix.data,
    })),
    signatures: order
      .filter(({ meta }) => meta.signer)
      .map(({ meta }) => oldSlots.get(key(meta.address)) ?? new Uint8Array(64)),
  };
}

/** The index of `address` among the metas, added with `role` if it isn't there. */
function indexFor(
  metas: Meta[],
  address: Uint8Array,
  role: { signer: boolean; writable: boolean }
): number {
  const found = metas.findIndex((meta) => key(meta.address) === key(address));
  if (found >= 0) return found;
  metas.push({ address, ...role });
  return metas.length - 1;
}

const u64le = (value: bigint) => {
  const out = new Uint8Array(8);
  for (let i = 0; i < 8; i++) out[i] = Number((value >> BigInt(8 * i)) & 0xffn);
  return out;
};

function setBudget(
  tx: V1,
  field: BudgetField,
  value: "absent" | "zero" | "edge" | "over" | "random",
  random: number,
  caps: BudgetCaps
): V1 {
  const config: Config = { ...tx.config };
  const cap = caps[field];
  if (value === "absent") delete config[field];
  else if (field === "priorityFee") {
    const capFee = BigInt(cap ?? 20_000);
    config.priorityFee =
      value === "zero"
        ? 0n
        : value === "edge"
          ? capFee
          : value === "over"
            ? capFee + 1n
            : BigInt(random) % (capFee * 2n + 1n);
  } else {
    const capValue = cap ?? 1_000_000;
    config[field] =
      value === "zero"
        ? 0
        : value === "edge"
          ? capValue
          : value === "over"
            ? capValue + 1
            : random % (capValue * 2 + 1);
  }
  const unknown = tx.configMask & ~KNOWN_CONFIG_BITS;
  return { ...tx, config, configMask: (maskFor(config) | unknown) >>> 0 };
}

/** The caps a relay checks a budget against, so that "edge" and "over" land on them. */
export type BudgetCaps = Partial<Record<BudgetField, number>>;

/** A budget's settings: what a well-made message's config holds. */
export type BudgetField = Exclude<keyof Config, "rawPriorityFee">;

/** Indices of the instructions of a precompile. */
function precompileInstructions(tx: V1, program: string): number[] {
  const target = bytesOf(program as Address);
  return tx.instructions
    .map((ix, i) => ({ ix, i }))
    .filter(
      ({ ix }) =>
        key(tx.accounts[ix.program] ?? new Uint8Array()) === key(target)
    )
    .map(({ i }) => i);
}

/**
 * Lays a precompile's one signature out again: the signature, the key and
 * the message in another order, with `gap` bytes between them, the offsets
 * following. What is verified stays the same.
 */
function relayout(
  data: Uint8Array,
  keyLength: number,
  gap: number,
  order: number
): Uint8Array {
  if (data.length < 16) return data;
  const field = (at: number) => data[at] | (data[at + 1] << 8);
  const parts = [
    { offset: field(2), length: 64, at: 2 },
    { offset: field(6), length: keyLength, at: 6 },
    { offset: field(10), length: field(12), at: 10 },
  ];
  if (parts.some((part) => part.offset + part.length > data.length))
    return data;
  const permutations = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  const chosen = permutations[order % permutations.length].map((i) => parts[i]);
  const total =
    16 + chosen.reduce((sum, part) => sum + part.length, 0) + gap * 3;
  const out = new Uint8Array(total);
  out.set(data.subarray(0, 16));
  let at = 16 + gap;
  for (const part of chosen) {
    out.set(data.subarray(part.offset, part.offset + part.length), at);
    out[part.at] = at & 0xff;
    out[part.at + 1] = (at >> 8) & 0xff;
    at += part.length + gap;
  }
  return out;
}

export type ChangeContext = {
  pool: Pool;
  /** Bench's payer and the member's wallet: what the transfer templates move from. */
  payer: Address;
  member: Address;
  caps: BudgetCaps;
  /**
   * The instruction a relay is about (its program's): a change of one
   * instruction picks it half the time. Default: the last.
   */
  focus?: number;
};

/** The transaction with `change` made; bytes that can't be read as one stay as they are. */
export function applyChange(
  wire: Uint8Array,
  change: Change,
  context: ChangeContext
): Uint8Array {
  const at = (n: number, length: number) => (length === 0 ? 0 : n % length);
  switch (change.kind) {
    case "none":
      return wire;
    case "flipByte": {
      const out = Uint8Array.from(wire);
      out[at(change.at, out.length)] ^= change.xor;
      return out;
    }
    case "insertBytes": {
      const i = at(change.at, wire.length + 1);
      return Uint8Array.from([
        ...wire.subarray(0, i),
        ...change.bytes,
        ...wire.subarray(i),
      ]);
    }
    case "deleteBytes": {
      const i = at(change.at, wire.length);
      return Uint8Array.from([
        ...wire.subarray(0, i),
        ...wire.subarray(i + change.count),
      ]);
    }
    case "appendBytes":
      return Uint8Array.from([...wire, ...change.bytes]);
    case "truncate":
      return wire.subarray(0, Math.max(0, wire.length - change.count));
    case "versionByte": {
      const out = Uint8Array.from(wire);
      if (out.length) out[0] = change.value;
      return out;
    }
    default:
      break;
  }

  const parsed = parseV1(wire);
  if (!parsed.ok) return wire;
  const tx = parsed.tx;
  const metas = metasOf(tx);
  const ixs = tx.instructions.map((ix) => ({
    ...ix,
    accounts: [...ix.accounts],
  }));
  const pick = (n: number) =>
    bytesOf(context.pool.addresses[at(n, context.pool.addresses.length)]);
  /** An instruction: for even numbers the one the relay is about, else any. */
  const instructionAt = (n: number) =>
    n % 2 === 0
      ? Math.min(context.focus ?? ixs.length - 1, ixs.length - 1)
      : at(n >> 1, ixs.length);

  switch (change.kind) {
    case "signaturesFirst": {
      // A short-vec count, the signatures, then the message: the layout of
      // legacy and version 0 transactions.
      const message = wire.subarray(0, parsed.messageLength);
      const count = tx.signatures.length;
      const prefix =
        count < 0x80 ? [count] : [(count & 0x7f) | 0x80, count >> 7];
      return Uint8Array.from([
        ...prefix,
        ...tx.signatures.flatMap((signature) => [...signature]),
        ...message,
      ]);
    }
    case "otherVersion":
      // The same accounts and instructions, as a legacy or version 0
      // transaction: what building it with another version gives.
      return encodeSignaturesFirst(
        encodeOlderMessage(tx, change.v0),
        tx.signatures
      );
    case "signerCount": {
      const signers = Math.max(0, tx.header.signers + change.delta);
      const signatures = change.keepSlots
        ? tx.signatures
        : Array.from(
            { length: signers },
            (_, i) => tx.signatures[i] ?? new Uint8Array(64)
          );
      return encodeV1({
        ...tx,
        header: { ...tx.header, signers },
        signatures,
      });
    }
    case "unknownConfigBits":
      return encodeV1({
        ...tx,
        configMask: (tx.configMask | change.bits) >>> 0,
      });
    case "dropConfigBit":
      // The bit goes, its value stays: the values no longer match the mask.
      return encodeV1({
        ...tx,
        configMask: (tx.configMask & ~(1 << change.bit)) >>> 0,
      });
    case "halfPriorityFee":
      return encodeV1(withLoneFeeBit(tx, change));
    case "budget":
      return encodeV1(
        setBudget(tx, change.field, change.value, change.random, context.caps)
      );
    case "addInstruction": {
      const programs = context.pool.programs;
      let instruction: RawInstruction;
      if (change.template === "copy" && ixs.length) {
        const source = ixs[at(change.copyOf, ixs.length)];
        instruction = {
          ...source,
          accounts: [...source.accounts],
          data: Uint8Array.from(source.data),
        };
      } else if (
        change.template === "transferFromPayer" ||
        change.template === "transferFromMember"
      ) {
        const from = bytesOf(
          change.template === "transferFromPayer"
            ? context.payer
            : context.member
        );
        const fromIndex = indexFor(metas, from, {
          signer: true,
          writable: true,
        });
        const to = indexFor(metas, pick(change.accounts[0]?.pick ?? 0), {
          signer: false,
          writable: true,
        });
        const system = indexFor(
          metas,
          bytesOf("11111111111111111111111111111111" as Address),
          { signer: false, writable: false }
        );
        instruction = {
          program: system,
          accounts: [fromIndex, to],
          data: Uint8Array.from([2, 0, 0, 0, ...u64le(change.lamports)]),
        };
      } else {
        const program = indexFor(
          metas,
          bytesOf(programs[at(change.program, programs.length)]),
          { signer: false, writable: false }
        );
        instruction = {
          program,
          accounts: change.accounts.map((account) =>
            indexFor(metas, pick(account.pick), account)
          ),
          data: change.data,
        };
      }
      ixs.splice(at(change.at, ixs.length + 1), 0, instruction);
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "removeInstruction": {
      if (!ixs.length) return wire;
      ixs.splice(instructionAt(change.index), 1);
      return encodeV1({ ...tx, instructions: ixs });
    }
    case "swapInstructions": {
      if (ixs.length < 2) return wire;
      const a = at(change.a, ixs.length);
      const b = at(change.b, ixs.length);
      [ixs[a], ixs[b]] = [ixs[b], ixs[a]];
      return encodeV1({ ...tx, instructions: ixs });
    }
    case "duplicateInstruction": {
      if (!ixs.length) return wire;
      const source = ixs[instructionAt(change.index)];
      ixs.splice(at(change.at, ixs.length + 1), 0, {
        ...source,
        accounts: [...source.accounts],
      });
      return encodeV1({ ...tx, instructions: ixs });
    }
    case "otherProgram": {
      // Another program from the pool, or (with `own`) one of the message's
      // own accounts, which passes any allowlist of them.
      if (!ixs.length) return wire;
      const i = instructionAt(change.index);
      const programs = context.pool.programs;
      ixs[i] = {
        ...ixs[i],
        program: change.own
          ? at(change.pick, tx.accounts.length)
          : indexFor(
              metas,
              bytesOf(programs[at(change.pick, programs.length)]),
              { signer: false, writable: false }
            ),
      };
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "replaceAccount": {
      if (!tx.accounts.length) return wire;
      const accounts = [...tx.accounts];
      accounts[at(change.index, accounts.length)] = pick(change.pick);
      return encodeV1({ ...tx, accounts });
    }
    case "addAccount": {
      metas.push({
        address: pick(change.pick),
        signer: change.signer,
        writable: change.writable,
      });
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "duplicateAccount": {
      if (!tx.accounts.length) return wire;
      const i = at(change.index, tx.accounts.length);
      const accounts = [...tx.accounts, tx.accounts[i]];
      // Some instruction that named it now names the copy at the end.
      const users = ixs.flatMap((ix, n) =>
        ix.accounts
          .map((index, slot) => ({ n, slot, index }))
          .filter(({ index }) => index === i)
      );
      if (users.length) {
        const user = users[at(change.repoint, users.length)];
        ixs[user.n].accounts[user.slot] = accounts.length - 1;
      }
      return encodeV1({
        ...tx,
        accounts,
        instructions: ixs,
        // The copy at the end: read-only, like the accounts before it.
        header: {
          ...tx.header,
          readonlyNonSigners: tx.header.readonlyNonSigners + 1,
        },
      });
    }
    case "instructionAccount": {
      if (!ixs.length) return wire;
      const ix = ixs[instructionAt(change.instruction)];
      if (change.remove) {
        if (!ix.accounts.length) return wire;
        ix.accounts.splice(at(change.at, ix.accounts.length), 1);
      } else {
        ix.accounts.splice(
          change.last
            ? ix.accounts.length
            : at(change.at, ix.accounts.length + 1),
          0,
          change.own
            ? at(change.pick, tx.accounts.length)
            : indexFor(metas, pick(change.pick), change)
        );
      }
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "signatureSlot": {
      // Something in a signature's slot: Bench's payer's, which must stay
      // empty, or another's.
      if (!tx.signatures.length) return wire;
      const signatures = [...tx.signatures];
      signatures[at(change.slot, signatures.length)] = change.bytes;
      return encodeV1({ ...tx, signatures });
    }
    case "trailingMessageBytes":
      // Bytes after the message's last instruction, before the signatures:
      // kit's message decoder stops before them, and the signers sign them.
      return Uint8Array.from([
        ...wire.subarray(0, parsed.messageLength),
        ...change.bytes,
        ...wire.subarray(parsed.messageLength),
      ]);
    case "indexOutOfRange": {
      if (!ixs.length) return wire;
      const ix = ixs[instructionAt(change.instruction)];
      const value = Math.min(255, tx.accounts.length + change.over);
      if (change.slot < 0 || !ix.accounts.length) ix.program = value;
      else ix.accounts[at(change.slot, ix.accounts.length)] = value;
      return encodeV1({ ...tx, instructions: ixs });
    }
    case "role": {
      if (!metas.length) return wire;
      const i = at(change.index, metas.length);
      metas[i] = {
        ...metas[i],
        signer: change.signer,
        writable: change.writable,
      };
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "feePayer": {
      // Another account takes the fee payer's place, and the fee payer its:
      // with `signer`, another signer (the member's wallet, as a rule), so
      // that every other check still holds.
      if (tx.accounts.length < 2) return wire;
      const j =
        change.signer && tx.header.signers > 1
          ? 1 + at(change.with, tx.header.signers - 1)
          : 1 + at(change.with, tx.accounts.length - 1);
      const accounts = [...tx.accounts];
      [accounts[0], accounts[j]] = [accounts[j], accounts[0]];
      const swap = (index: number) =>
        index === 0 ? j : index === j ? 0 : index;
      // Signature slots go with their accounts.
      const signatures = [...tx.signatures];
      if (j < signatures.length)
        [signatures[0], signatures[j]] = [signatures[j], signatures[0]];
      return encodeV1({
        ...tx,
        accounts,
        signatures,
        instructions: ixs.map((ix) => ({
          ...ix,
          program: swap(ix.program),
          accounts: ix.accounts.map(swap),
        })),
      });
    }
    case "writable": {
      // One read-only account that doesn't sign becomes writable: with
      // `program`, one that only serves as an instruction's program, whose
      // role no instruction's accounts show.
      const named = new Set(ixs.flatMap((ix) => ix.accounts));
      const programs = new Set(ixs.map((ix) => ix.program));
      const readonly = metas
        .map((meta, index) => ({ meta, index }))
        .filter(({ meta }) => !meta.signer && !meta.writable)
        .filter(
          ({ index }) =>
            !change.program || (programs.has(index) && !named.has(index))
        );
      if (!readonly.length) return wire;
      const { index } = readonly[at(change.index, readonly.length)];
      metas[index] = { ...metas[index], writable: true };
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "repointAccount": {
      // One account of one instruction is another of the message's accounts:
      // the static accounts stay as they are.
      if (!ixs.length || !tx.accounts.length) return wire;
      const ix = ixs[instructionAt(change.instruction)];
      if (!ix.accounts.length) return wire;
      ix.accounts[at(change.slot, ix.accounts.length)] = at(
        change.to,
        tx.accounts.length
      );
      return encodeV1({ ...tx, instructions: ixs });
    }
    case "dataAppend":
    case "dataTruncate":
    case "dataFlip":
    case "dataU64": {
      if (!ixs.length) return wire;
      const i = instructionAt(change.index);
      const data = ixs[i].data;
      let next: Uint8Array;
      if (change.kind === "dataAppend")
        next = Uint8Array.from([...data, ...change.bytes]);
      else if (change.kind === "dataTruncate")
        next = data.subarray(0, Math.max(0, data.length - change.count));
      else if (change.kind === "dataFlip") {
        if (!data.length) return wire;
        next = Uint8Array.from(data);
        next[at(change.at, data.length)] ^= change.xor;
      } else {
        if (data.length < change.at + 8) return wire;
        next = Uint8Array.from(data);
        next.set(u64le(change.value), change.at);
      }
      ixs[i] = { ...ixs[i], data: next };
      return encodeV1({ ...tx, instructions: ixs });
    }
    case "precompileProgram":
    case "precompileAccount": {
      const program =
        change.program === "secp256r1" ? SECP256R1_PROGRAM : ED25519_PROGRAM;
      const found = precompileInstructions(tx, program);
      if (!found.length) return wire;
      const i = found[0];
      if (change.kind === "precompileProgram") {
        ixs[i] = { ...ixs[i], program: at(change.to, tx.accounts.length) };
        return encodeV1({ ...tx, instructions: ixs });
      }
      const account = change.member
        ? indexFor(metas, bytesOf(context.member), {
            signer: true,
            writable: true,
          })
        : at(change.to, tx.accounts.length);
      ixs[i] = { ...ixs[i], accounts: [...ixs[i].accounts, account] };
      return encodeV1(assemble(tx, metas, ixs));
    }
    case "precompileCount":
    case "precompileField":
    case "precompilePadding":
    case "precompileRelayout": {
      const program =
        change.program === "secp256r1" ? SECP256R1_PROGRAM : ED25519_PROGRAM;
      const found = precompileInstructions(tx, program);
      if (!found.length) return wire;
      const i = found[0];
      const data = Uint8Array.from(ixs[i].data);
      let next: Uint8Array = data;
      if (change.kind === "precompileCount") {
        if (!data.length) return wire;
        next[0] = change.value;
      } else if (change.kind === "precompileField") {
        const offset = 2 + 2 * change.field;
        if (data.length < offset + 2) return wire;
        next[offset] = change.value & 0xff;
        next[offset + 1] = (change.value >> 8) & 0xff;
      } else if (change.kind === "precompilePadding") {
        next = Uint8Array.from([...data, ...change.bytes]);
      } else {
        // Ed25519 keys are 32 bytes, secp256r1's compressed ones 33.
        next = relayout(
          data,
          change.program === "secp256r1" ? 33 : 32,
          change.gap,
          change.order
        );
      }
      ixs[i] = { ...ixs[i], data: next };
      return encodeV1({ ...tx, instructions: ixs });
    }
  }
}

/** A short text for a change, for a failing case's report. */
export function describeChange(change: Change): string {
  return JSON.stringify(change, (_, value) =>
    typeof value === "bigint"
      ? `${value}n`
      : value instanceof Uint8Array
        ? `bytes(${value.length})`
        : value
  );
}

/** Every kind of change in the catalogue, in the order the properties go through them. */
export const CHANGE_KINDS = [
  "none",
  "flipByte",
  "insertBytes",
  "deleteBytes",
  "appendBytes",
  "truncate",
  "versionByte",
  "signaturesFirst",
  "otherVersion",
  "signerCount",
  "signatureSlot",
  "unknownConfigBits",
  "dropConfigBit",
  "halfPriorityFee",
  "budget",
  "addInstruction",
  "removeInstruction",
  "swapInstructions",
  "duplicateInstruction",
  "otherProgram",
  "replaceAccount",
  "addAccount",
  "duplicateAccount",
  "instructionAccount",
  "repointAccount",
  "indexOutOfRange",
  "role",
  "writable",
  "feePayer",
  "trailingMessageBytes",
  "dataAppend",
  "dataTruncate",
  "dataFlip",
  "dataU64",
  "precompileCount",
  "precompileField",
  "precompilePadding",
  "precompileRelayout",
  "precompileProgram",
  "precompileAccount",
] as const satisfies readonly Change["kind"][];

/** Changes of one kind only: a property runs each kind its own number of times. */
export function changeOfKind(kind: Change["kind"]): fc.Arbitrary<Change> {
  return changeArbitrary(
    Object.fromEntries(
      CHANGE_KINDS.map((other) => [other, other === kind ? 1 : 0])
    )
  );
}

/** Every kind of change is in CHANGE_KINDS: a kind left out wouldn't be run. */
export const EVERY_KIND_LISTED: Exclude<
  Change["kind"],
  (typeof CHANGE_KINDS)[number]
> extends never
  ? true
  : never = true;

/**
 * The cases a property goes through, each run its own number of times: every
 * kind of change, with the budget's four settings and the two precompiles'
 * changes each a case of their own, so that none is left to chance.
 */
export const CHANGE_CASES: ReadonlyArray<{
  name: string;
  arbitrary: fc.Arbitrary<Change>;
}> = CHANGE_KINDS.flatMap((kind) => {
  const of = changeOfKind(kind);
  if (kind === "budget")
    return (
      [
        "computeUnitLimit",
        "loadedAccountsDataSizeLimit",
        "priorityFee",
        "heapSize",
      ] as const
    ).map((field) => ({
      name: `budget: ${field}`,
      arbitrary: of.map((change): Change =>
        change.kind === "budget" ? { ...change, field } : change
      ),
    }));
  if (
    kind === "precompileCount" ||
    kind === "precompileField" ||
    kind === "precompilePadding" ||
    kind === "precompileRelayout" ||
    kind === "precompileProgram" ||
    kind === "precompileAccount"
  )
    return (["secp256r1", "ed25519"] as const).map((program) => ({
      name: `${kind}: ${program}`,
      arbitrary: of.map((change): Change =>
        change.kind === "precompileCount" ||
        change.kind === "precompileField" ||
        change.kind === "precompilePadding" ||
        change.kind === "precompileRelayout" ||
        change.kind === "precompileProgram" ||
        change.kind === "precompileAccount"
          ? { ...change, program }
          : change
      ),
    }));
  return [{ name: kind, arbitrary: of }];
});
