/**
 * Test-only (step 10, the relays' property tests): an independent reader and
 * writer of version 1 wire transactions, written from the format itself and
 * not from kit's codecs, so that an oracle built on it shares no code with
 * the relays it judges.
 *
 * The layout (message first, then the signatures):
 *
 *   0x81 (version 1 with the high bit)
 *   header: required signatures, read-only signers, read-only non-signers (u8 each)
 *   config mask (u32 LE)
 *   lifetime: a blockhash or a durable nonce (32)
 *   number of instructions (u8), number of static accounts (u8)
 *   static accounts (32 each)
 *   config values, in mask order: priority fee (u64, bits 0 and 1 together),
 *     compute unit limit (u32, bit 2), loaded accounts data size (u32, bit 3),
 *     heap size (u32, bit 4)
 *   instruction headers: program index (u8), account count (u8), data length (u16 LE)
 *   instruction payloads: account indices (u8 each), then the data
 *   signatures: 64 bytes for each required signature
 *
 * `parseV1` is strict: the message must be read to its end, and exactly the
 * header's number of signatures must follow it, to the last byte. Mask bits
 * above bit 4 carry no value in this layout; they are read and reported, and
 * whether they may be there is each oracle's question.
 *
 * No module of the app imports this.
 */
import {
  getAddressDecoder,
  getAddressEncoder,
  signBytes,
  type Address,
} from "@solana/kit";

export type Header = {
  /** Required signatures: the first this many static accounts sign. */
  signers: number;
  /** Of the signers, the last this many are read-only. */
  readonlySigners: number;
  /** Of the non-signers, the last this many are read-only. */
  readonlyNonSigners: number;
};

export type Config = {
  priorityFee?: bigint;
  /**
   * Written where the priority fee's value stands, in place of
   * `priorityFee`'s u64: with a mask that sets only one of the fee's two
   * bits, half a fee with any number of value bytes (`withLoneFeeBit`, the
   * second review's T3). What no well-made message carries; `parseV1`
   * never gives one.
   */
  rawPriorityFee?: Uint8Array;
  computeUnitLimit?: number;
  loadedAccountsDataSizeLimit?: number;
  heapSize?: number;
};

export type RawInstruction = {
  /** Index of the program among the static accounts. */
  program: number;
  /** Indices of the instruction's accounts among the static accounts. */
  accounts: number[];
  data: Uint8Array;
};

export type V1 = {
  header: Header;
  /** As it stands in the message: known bits and unknown ones. */
  configMask: number;
  /** The values written after the static accounts, in mask order. */
  config: Config;
  lifetime: Uint8Array;
  accounts: Uint8Array[];
  instructions: RawInstruction[];
  signatures: Uint8Array[];
};

export const VERSION_1_PREFIX = 0x81;
export const PRIORITY_FEE_BITS = 0b11;
export const COMPUTE_UNIT_LIMIT_BIT = 0b100;
export const LOADED_ACCOUNTS_DATA_SIZE_BIT = 0b1000;
export const HEAP_SIZE_BIT = 0b10000;
/** Every bit the format gives a meaning to. */
export const KNOWN_CONFIG_BITS = 0b11111;

export type Parsed =
  { ok: true; tx: V1; messageLength: number } | { ok: false; why: string };

/** Reads `bytes` as one version 1 transaction, strictly (see above). */
export function parseV1(bytes: Uint8Array): Parsed {
  const read = readMessage(bytes);
  if (!read.ok) return read;
  const { tx, end: messageLength } = read;
  if (bytes.length - messageLength !== 64 * tx.header.signers)
    return { ok: false, why: "the signatures don't fill the rest exactly" };
  const signatures: Uint8Array[] = [];
  for (let i = 0; i < tx.header.signers; i++)
    signatures.push(
      bytes.slice(messageLength + 64 * i, messageLength + 64 * (i + 1))
    );
  return { ok: true, tx: { ...tx, signatures }, messageLength };
}

/**
 * Reads a version 1 message from the start of `bytes` and says where it
 * ends; what follows is the caller's to judge.
 */
export function readMessage(
  bytes: Uint8Array
):
  | { ok: true; tx: Omit<V1, "signatures">; end: number }
  | { ok: false; why: string } {
  let at = 0;
  const fail = (why: string) => ({ ok: false as const, why });
  const need = (n: number) => at + n <= bytes.length;
  const u8 = () => bytes[at++];
  const u16 = () => {
    const value = bytes[at] | (bytes[at + 1] << 8);
    at += 2;
    return value;
  };
  const u32 = () => {
    const value =
      (bytes[at] |
        (bytes[at + 1] << 8) |
        (bytes[at + 2] << 16) |
        (bytes[at + 3] << 24)) >>>
      0;
    at += 4;
    return value;
  };
  const u64 = () => {
    let value = 0n;
    for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[at + i]);
    at += 8;
    return value;
  };
  const take = (n: number) => {
    const out = bytes.slice(at, at + n);
    at += n;
    return out;
  };

  if (!need(1) || bytes[0] !== VERSION_1_PREFIX)
    return fail("not a version 1 message first");
  at = 1;
  if (!need(3 + 4 + 32 + 2)) return fail("cut short in the fixed fields");
  const header: Header = {
    signers: u8(),
    readonlySigners: u8(),
    readonlyNonSigners: u8(),
  };
  const configMask = u32();
  const lifetime = take(32);
  const instructionCount = u8();
  const accountCount = u8();
  if (!need(32 * accountCount)) return fail("cut short in the accounts");
  const accounts: Uint8Array[] = [];
  for (let i = 0; i < accountCount; i++) accounts.push(take(32));

  const config: Config = {};
  const priorityBits = configMask & PRIORITY_FEE_BITS;
  if (priorityBits === 1 || priorityBits === 2)
    return fail("half a priority fee in the mask");
  if (priorityBits === PRIORITY_FEE_BITS) {
    if (!need(8)) return fail("cut short in the config");
    config.priorityFee = u64();
  }
  if (configMask & COMPUTE_UNIT_LIMIT_BIT) {
    if (!need(4)) return fail("cut short in the config");
    config.computeUnitLimit = u32();
  }
  if (configMask & LOADED_ACCOUNTS_DATA_SIZE_BIT) {
    if (!need(4)) return fail("cut short in the config");
    config.loadedAccountsDataSizeLimit = u32();
  }
  if (configMask & HEAP_SIZE_BIT) {
    if (!need(4)) return fail("cut short in the config");
    config.heapSize = u32();
  }

  if (!need(4 * instructionCount))
    return fail("cut short in the instruction headers");
  const heads: Array<{ program: number; count: number; length: number }> = [];
  for (let i = 0; i < instructionCount; i++)
    heads.push({ program: u8(), count: u8(), length: u16() });
  const instructions: RawInstruction[] = [];
  for (const head of heads) {
    if (!need(head.count + head.length))
      return fail("cut short in an instruction");
    instructions.push({
      program: head.program,
      accounts: Array.from(take(head.count)),
      data: take(head.length),
    });
  }
  return {
    ok: true,
    tx: { header, configMask, config, lifetime, accounts, instructions },
    end: at,
  };
}

/**
 * The message bytes as kit splits a wire transaction, which is what a wallet
 * signs: with the high bit in the first byte, everything but the last 64
 * bytes per required signature (the second byte); otherwise a short-vec
 * count, the signatures, then the rest. Null where kit would refuse at once.
 */
export function messageAsKitSplitsIt(wire: Uint8Array): Uint8Array | null {
  if (wire.length < 2) return null;
  if (wire[0] & 0x80) {
    const end = wire.length - 64 * wire[1];
    return end >= 2 ? wire.subarray(0, end) : null;
  }
  let count = 0;
  let at = 0;
  for (let shift = 0; at < 3; shift += 7) {
    const byte = wire[at++];
    count |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
  }
  const start = at + 64 * count;
  return start < wire.length ? wire.subarray(start) : null;
}

/** The message bytes of `tx`: what its signers sign. Writes what it is given, consistent or not. */
export function encodeV1Message(tx: Omit<V1, "signatures">): Uint8Array {
  const out: number[] = [];
  const u16 = (n: number) => out.push(n & 0xff, (n >> 8) & 0xff);
  const u32 = (n: number) =>
    out.push(n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff);
  const u64 = (n: bigint) => {
    for (let i = 0n; i < 8n; i++) out.push(Number((n >> (8n * i)) & 0xffn));
  };
  out.push(
    VERSION_1_PREFIX,
    tx.header.signers & 0xff,
    tx.header.readonlySigners & 0xff,
    tx.header.readonlyNonSigners & 0xff
  );
  u32(tx.configMask >>> 0);
  out.push(...tx.lifetime);
  out.push(tx.instructions.length & 0xff, tx.accounts.length & 0xff);
  for (const account of tx.accounts) out.push(...account);
  if (tx.config.rawPriorityFee !== undefined)
    out.push(...tx.config.rawPriorityFee);
  else if (tx.config.priorityFee !== undefined) u64(tx.config.priorityFee);
  if (tx.config.computeUnitLimit !== undefined) u32(tx.config.computeUnitLimit);
  if (tx.config.loadedAccountsDataSizeLimit !== undefined)
    u32(tx.config.loadedAccountsDataSizeLimit);
  if (tx.config.heapSize !== undefined) u32(tx.config.heapSize);
  for (const ix of tx.instructions) {
    out.push(ix.program & 0xff, ix.accounts.length & 0xff);
    u16(ix.data.length);
  }
  for (const ix of tx.instructions) {
    out.push(...ix.accounts.map((index) => index & 0xff));
    out.push(...ix.data);
  }
  return Uint8Array.from(out);
}

/** The wire bytes of `tx`: its message, then its signatures as they are. */
export function encodeV1(tx: V1): Uint8Array {
  const message = encodeV1Message(tx);
  const out = new Uint8Array(message.length + 64 * tx.signatures.length);
  out.set(message);
  tx.signatures.forEach((signature, i) =>
    out.set(signature.subarray(0, 64), message.length + 64 * i)
  );
  return out;
}

/**
 * The second review's T3: a mask with only one of the priority fee's two
 * bits (bit 0, or bit 1), and 0, 4 or 8 bytes where the fee's value
 * stands. Kit 8.6.0 refuses each one itself; the relays and the browser's
 * checks must too, explicitly, whatever a later kit makes of it
 * (app/lib/chain/v1-message.ts).
 */
export const LONE_FEE_BIT_VARIANTS: readonly {
  bit: 1 | 2;
  valueBytes: 0 | 4 | 8;
}[] = ([1, 2] as const).flatMap((bit) =>
  ([0, 4, 8] as const).map((valueBytes) => ({ bit, valueBytes }))
);

/**
 * `tx` with half a priority fee (see LONE_FEE_BIT_VARIANTS): its mask's fee
 * bits replaced by `bit` alone, and `valueBytes` bytes of a fee of
 * 1,000,000 lamports (little-endian, cut to that length) where the fee's
 * value stands. Its other config values stay as they are, after it.
 */
export function withLoneFeeBit(
  tx: V1,
  variant: { bit: 1 | 2; valueBytes: number }
): V1 {
  const fee = new Uint8Array(8);
  new DataView(fee.buffer).setBigUint64(0, 1_000_000n, true);
  const { priorityFee: _, ...rest } = tx.config;
  void _;
  return {
    ...tx,
    configMask: ((tx.configMask & ~PRIORITY_FEE_BITS) | variant.bit) >>> 0,
    config: { ...rest, rawPriorityFee: fee.slice(0, variant.valueBytes) },
  };
}

/** The mask the config's values call for: what a well-made message carries. */
export function maskFor(config: Config): number {
  return (
    (config.priorityFee !== undefined ? PRIORITY_FEE_BITS : 0) |
    (config.computeUnitLimit !== undefined ? COMPUTE_UNIT_LIMIT_BIT : 0) |
    (config.loadedAccountsDataSizeLimit !== undefined
      ? LOADED_ACCOUNTS_DATA_SIZE_BIT
      : 0) |
    (config.heapSize !== undefined ? HEAP_SIZE_BIT : 0)
  );
}

// ---------------------------------------------------------------- addresses and roles

const addressEncoder = getAddressEncoder();
const addressDecoder = getAddressDecoder();

export const bytesOf = (address: Address): Uint8Array =>
  Uint8Array.from(addressEncoder.encode(address));
export const addressAt = (bytes: Uint8Array): Address =>
  addressDecoder.decode(bytes);

export const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && a.every((byte, i) => byte === b[i]);

/** The static accounts as addresses. */
export const addressesOf = (tx: V1): Address[] => tx.accounts.map(addressAt);

export function isSigner(tx: V1, index: number): boolean {
  return index < tx.header.signers;
}

export function isWritable(tx: V1, index: number): boolean {
  const { signers, readonlySigners, readonlyNonSigners } = tx.header;
  return index < signers
    ? index < signers - readonlySigners
    : index < tx.accounts.length - readonlyNonSigners;
}

/**
 * Whether the header and the indices fit the accounts, as a cluster requires
 * of any message: at least one signer, a writable fee payer, the counts
 * within the accounts, every index pointing at an account, and no account
 * named twice.
 */
export function wellFormed(tx: V1): string | null {
  const { signers, readonlySigners, readonlyNonSigners } = tx.header;
  const count = tx.accounts.length;
  if (signers < 1) return "no signer";
  if (readonlySigners >= signers) return "a read-only fee payer";
  if (signers + readonlyNonSigners > count) return "header beyond the accounts";
  for (const ix of tx.instructions) {
    if (ix.program >= count) return "a program index out of range";
    if (ix.accounts.some((index) => index >= count))
      return "an account index out of range";
  }
  const seen = new Set<string>();
  for (const account of tx.accounts) {
    const key = addressAt(account);
    if (seen.has(key)) return "an account named twice";
    seen.add(key);
  }
  return null;
}

// ---------------------------------------------------------------- signing

export type TestKey = { address: Address; keys: CryptoKeyPair };

/**
 * Signs the message of `tx` with each key whose address is among its
 * signers, in that signer's slot; the slots are made to match the header.
 */
export async function resign(tx: V1, keys: readonly TestKey[]): Promise<V1> {
  const signatures = Array.from({ length: tx.header.signers }, (_, i) =>
    tx.signatures[i] ? Uint8Array.from(tx.signatures[i]) : new Uint8Array(64)
  );
  const message = encodeV1Message(tx);
  const addresses = addressesOf(tx);
  for (const key of keys) {
    const slot = addresses
      .slice(0, tx.header.signers)
      .findIndex((address) => address === key.address);
    if (slot >= 0)
      signatures[slot] = Uint8Array.from(
        await signBytes(key.keys.privateKey, message)
      );
  }
  return { ...tx, signatures };
}

/**
 * Signs raw wire bytes the way kit splits them: a message-first transaction's
 * message is everything but the last 64 bytes per required signature (the
 * second byte), and the signers are the first static accounts; a
 * signatures-first one goes to `resignSignaturesFirst`. Bytes kit wouldn't
 * read that way come back as they were.
 */
export async function resignLoosely(
  bytes: Uint8Array,
  key: TestKey
): Promise<Uint8Array> {
  if (bytes.length && (bytes[0] & 0x80) === 0)
    return resignSignaturesFirst(bytes, key);
  if (bytes.length < 42) return bytes;
  const signers = bytes[1];
  const messageLength = bytes.length - 64 * signers;
  if (messageLength < 42) return bytes;
  const target = bytesOf(key.address);
  for (let slot = 0; slot < signers; slot++) {
    const at = 42 + 32 * slot;
    if (at + 32 > messageLength) break;
    if (sameBytes(bytes.subarray(at, at + 32), target)) {
      const signature = await signBytes(
        key.keys.privateKey,
        bytes.subarray(0, messageLength)
      );
      const out = Uint8Array.from(bytes);
      out.set(signature, messageLength + 64 * slot);
      return out;
    }
  }
  return bytes;
}

// ---------------------------------------------------------------- the other versions

/** A short-vec length: 7 bits a byte, the high bit saying another follows. */
export function shortVec(n: number): number[] {
  const out: number[] = [];
  let rest = n;
  for (;;) {
    const byte = rest & 0x7f;
    rest >>>= 7;
    if (rest === 0) {
      out.push(byte);
      return out;
    }
    out.push(byte | 0x80);
  }
}

/**
 * `tx`'s accounts and instructions as a legacy message, or with `v0` a
 * version 0 one without lookup tables: what a member gets by building the
 * same transaction with another version. It carries no config.
 */
export function encodeOlderMessage(
  tx: Omit<V1, "signatures">,
  v0: boolean
): Uint8Array {
  const out: number[] = [];
  if (v0) out.push(0x80);
  out.push(
    tx.header.signers & 0xff,
    tx.header.readonlySigners & 0xff,
    tx.header.readonlyNonSigners & 0xff
  );
  out.push(...shortVec(tx.accounts.length));
  for (const account of tx.accounts) out.push(...account);
  out.push(...tx.lifetime);
  out.push(...shortVec(tx.instructions.length));
  for (const ix of tx.instructions) {
    out.push(ix.program & 0xff, ...shortVec(ix.accounts.length));
    out.push(...ix.accounts.map((index) => index & 0xff));
    out.push(...shortVec(ix.data.length), ...ix.data);
  }
  if (v0) out.push(...shortVec(0));
  return Uint8Array.from(out);
}

/** Wire bytes signatures first, as legacy and version 0 transactions are laid out. */
export function encodeSignaturesFirst(
  message: Uint8Array,
  signatures: readonly Uint8Array[]
): Uint8Array {
  return Uint8Array.from([
    ...shortVec(signatures.length),
    ...signatures.flatMap((signature) => [...signature]),
    ...message,
  ]);
}

/**
 * Signs signatures-first wire bytes (legacy or version 0): the message is
 * what follows the signatures, and its signers are its first static
 * accounts. Bytes that can't be read that way come back as they were.
 */
export async function resignSignaturesFirst(
  bytes: Uint8Array,
  key: TestKey
): Promise<Uint8Array> {
  let at = 0;
  let count = 0;
  for (let shift = 0; at < 3 && at < bytes.length; shift += 7) {
    const byte = bytes[at++];
    count |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
  }
  const start = at + 64 * count;
  const message = bytes.subarray(start);
  let m = message[0] & 0x80 ? 1 : 0;
  const signers = message[m];
  m += 3;
  let accounts = 0;
  for (let shift = 0; m < message.length; shift += 7) {
    const byte = message[m++];
    accounts |= (byte & 0x7f) << shift;
    if (!(byte & 0x80)) break;
  }
  const target = bytesOf(key.address);
  for (let slot = 0; slot < Math.min(signers, accounts, count); slot++) {
    const from = m + 32 * slot;
    if (from + 32 > message.length) break;
    if (sameBytes(message.subarray(from, from + 32), target)) {
      const out = Uint8Array.from(bytes);
      out.set(await signBytes(key.keys.privateKey, message), at + 64 * slot);
      return out;
    }
  }
  return bytes;
}

/**
 * Reads a legacy or version 0 message (no lookup tables read) from the start
 * of `bytes`, in the shape `readMessage` gives: no config, and the
 * recent blockhash as the lifetime.
 */
export function readOlderMessage(
  bytes: Uint8Array
):
  | { ok: true; tx: Omit<V1, "signatures">; end: number }
  | { ok: false; why: string } {
  let at = 0;
  const fail = (why: string) => ({ ok: false as const, why });
  const vec = () => {
    let value = 0;
    for (let shift = 0; shift < 21; shift += 7) {
      if (at >= bytes.length) return -1;
      const byte = bytes[at++];
      value |= (byte & 0x7f) << shift;
      if (!(byte & 0x80)) return value;
    }
    return -1;
  };
  const v0 = bytes[0] === 0x80;
  if (bytes[0] & 0x80 && !v0) return fail("not a legacy or version 0 message");
  if (v0) at = 1;
  if (at + 3 > bytes.length) return fail("cut short in the header");
  const header: Header = {
    signers: bytes[at],
    readonlySigners: bytes[at + 1],
    readonlyNonSigners: bytes[at + 2],
  };
  at += 3;
  const accountCount = vec();
  if (accountCount < 0 || at + 32 * accountCount + 32 > bytes.length)
    return fail("cut short in the accounts");
  const accounts: Uint8Array[] = [];
  for (let i = 0; i < accountCount; i++)
    accounts.push(bytes.slice(at + 32 * i, at + 32 * (i + 1)));
  at += 32 * accountCount;
  const lifetime = bytes.slice(at, at + 32);
  at += 32;
  const count = vec();
  if (count < 0) return fail("cut short in the instructions");
  const instructions: RawInstruction[] = [];
  for (let i = 0; i < count; i++) {
    if (at >= bytes.length) return fail("cut short in an instruction");
    const program = bytes[at++];
    const n = vec();
    if (n < 0 || at + n > bytes.length)
      return fail("cut short in an instruction");
    const indices = Array.from(bytes.subarray(at, at + n));
    at += n;
    const length = vec();
    if (length < 0 || at + length > bytes.length)
      return fail("cut short in an instruction");
    instructions.push({
      program,
      accounts: indices,
      data: bytes.slice(at, at + length),
    });
    at += length;
  }
  if (v0) {
    // Address lookup tables would bring in accounts this reader can't name.
    if (vec() !== 0) return fail("lookup tables");
  }
  return {
    ok: true,
    tx: { header, configMask: 0, config: {}, lifetime, accounts, instructions },
    end: at,
  };
}
