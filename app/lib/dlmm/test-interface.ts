/**
 * Meteora DLMM Pro's interface file for this folder's tests: where every
 * field of one of its structs sits, worked out from the file alone
 * (anchor/idls/dlmm_pro.json, the one inside
 * @meteora-ag/dlmm-pro-sdk 0.2.0-rc.0). The tests hold the app's hand-written
 * offsets and constants against it.
 *
 * The file's accounts are zero-copy structs, so a field begins where the
 * one before it ends, and an account begins with its 8-byte discriminator.
 *
 * Test-only: no module of the app imports this.
 */
import idl from "../../../anchor/idls/dlmm_pro.json";

export const INTERFACE_FILE = idl;

type IdlType =
  string | { array: [IdlType, number] } | { defined: { name: string } };

type IdlField = { name: string; type: IdlType };

/** A field that holds one value: where it is, how long, and of which kind. */
export type Leaf = {
  /** The field's path in the app's naming: "feeConfig.baseFee.baseFeeMode". */
  path: string;
  offset: number;
  size: number;
  kind:
    | "u8"
    | "u16"
    | "u32"
    | "i32"
    | "u64"
    | "u128"
    | "i128"
    | "bool"
    | "pubkey"
    /** An array of u8. */
    | "bytes"
    /** An array of u64, the lowest first. */
    | "u64s";
};

const SIZES: Record<string, number> = {
  u8: 1,
  bool: 1,
  u16: 2,
  u32: 4,
  i32: 4,
  u64: 8,
  u128: 16,
  i128: 16,
  pubkey: 32,
};

/** A field's name as Anchor's client writes it: "_padding_0" is "padding0". */
export const camel = (name: string): string =>
  name
    .replace(/^_+/, "")
    .replace(/_+([a-z0-9])/g, (_, letter: string) => letter.toUpperCase());

function fieldsOf(name: string): IdlField[] {
  const found = (idl.types as { name: string; type: unknown }[]).find(
    (entry) => entry.name === name
  );
  const type = found?.type as
    { kind?: string; fields?: IdlField[] } | undefined;
  if (!type || type.kind !== "struct" || !type.fields)
    throw new Error(`the interface file has no struct ${name}`);
  return type.fields;
}

function sizeOf(type: IdlType): number {
  if (typeof type === "string") {
    const size = SIZES[type];
    if (size === undefined) throw new Error(`a field of type ${type}`);
    return size;
  }
  if ("array" in type) return sizeOf(type.array[0]) * type.array[1];
  return fieldsOf(type.defined.name).reduce(
    (sum, field) => sum + sizeOf(field.type),
    0
  );
}

function leaves(type: IdlType, path: string, offset: number): Leaf[] {
  if (typeof type === "string")
    return [{ path, offset, size: sizeOf(type), kind: type as Leaf["kind"] }];
  if ("array" in type) {
    const [of] = type.array;
    if (of === "u8" || of === "u64")
      return [
        {
          path,
          offset,
          size: sizeOf(type),
          kind: of === "u8" ? "bytes" : "u64s",
        },
      ];
    throw new Error(`an array of ${JSON.stringify(of)} at ${path}`);
  }
  let at = offset;
  return fieldsOf(type.defined.name).flatMap((field) => {
    const inner = leaves(
      field.type,
      path ? `${path}.${camel(field.name)}` : camel(field.name),
      at
    );
    at += sizeOf(field.type);
    return inner;
  });
}

/**
 * Every field of an account of the interface file with where it sits in
 * the account's data, the 8-byte discriminator counted, and the size of
 * the whole.
 */
export function accountLayout(name: string): { size: number; fields: Leaf[] } {
  const type: IdlType = { defined: { name } };
  return { size: 8 + sizeOf(type), fields: leaves(type, "", 8) };
}

/** The fields of a struct that isn't an account (an event, an argument), from its first byte. */
export function structLayout(name: string): { size: number; fields: Leaf[] } {
  const type: IdlType = { defined: { name } };
  return { size: sizeOf(type), fields: leaves(type, "", 0) };
}

/** The 8 bytes that mark an account, an instruction or an event of the interface file. */
export function discriminatorOf(
  kind: "accounts" | "instructions" | "events",
  name: string
): number[] {
  const found = (idl[kind] as { name: string; discriminator: number[] }[]).find(
    (entry) => entry.name === name
  );
  if (!found) throw new Error(`the interface file has no ${name}`);
  return found.discriminator;
}

/** A constant of the interface file, as it writes it. */
export function constantOf(name: string): string {
  const found = idl.constants.find((entry) => entry.name === name);
  if (!found) throw new Error(`the interface file has no constant ${name}`);
  return found.value;
}

/** The value at a field, read from the bytes the way the field's kind says. */
export function readLeaf(
  data: Uint8Array,
  leaf: Leaf
): bigint | number | boolean | Uint8Array {
  const bytes = data.subarray(leaf.offset, leaf.offset + leaf.size);
  const unsigned = (part: Uint8Array) =>
    part.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n);
  switch (leaf.kind) {
    case "u8":
    case "u16":
    case "u32":
      return Number(unsigned(bytes));
    case "i32":
      return Number(BigInt.asIntN(32, unsigned(bytes)));
    case "u64":
    case "u128":
      return unsigned(bytes);
    case "i128":
      return BigInt.asIntN(128, unsigned(bytes));
    case "bool":
      return bytes[0] === 1;
    case "u64s":
      // As one number: the first u64 is the lowest.
      return unsigned(bytes);
    case "pubkey":
    case "bytes":
      return bytes.slice();
  }
}
