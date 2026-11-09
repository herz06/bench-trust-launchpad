import "./test-env";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import {
  address,
  generateKeyPair,
  getAddressDecoder,
  getAddressEncoder,
  getAddressFromPublicKey,
  signBytes,
  type Address,
  type SignatureBytes,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import { BENCH_PROGRAM_ADDRESS } from "../../generated/bench";
import {
  APPROVAL_DOMAIN,
  APPROVAL_LIFETIME_SECONDS,
  APPROVAL_MESSAGE_LENGTH,
  approvalExpiry,
  approvalInstruction,
  approvalMessage,
  approvalSigner,
  ED25519_PROGRAM_ADDRESS,
  isApprovalSignatureValid,
  loadApprovalSigner,
  MAX_APPROVAL_LIFETIME_SECONDS,
  readApprovalInstruction,
  readApprovalMessage,
  signApproval,
} from "./approval-signer";
import type { MessageSigner } from "./bench-payer";

const tempDir = mkdtempSync(join(tmpdir(), "bench-approval-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

/** A distinct, valid address from a seed byte. */
const addressOf = (seed: number): Address =>
  getAddressDecoder().decode(new Uint8Array(32).fill(seed));
const WALLET = addressOf(7);
const MINT = addressOf(9);
const EXPIRES_AT = 1_800_000_000n;

async function testKey(): Promise<MessageSigner> {
  const keys = await generateKeyPair();
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

/** A Solana CLI keypair file (64 bytes: private seed ‖ public key) and its address. */
function keypairFile(name: string): { path: string; address: Address } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey
    .export({ format: "der", type: "pkcs8" })
    .subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const path = join(tempDir, name);
  writeFileSync(path, JSON.stringify([...seed, ...pub]));
  return { path, address: getAddressDecoder().decode(pub) };
}

/** Node's own Ed25519 verification, independent of Kit's. */
function nodeVerifies(
  message: Uint8Array,
  signature: Uint8Array,
  signer: Address
) {
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  const key = createPublicKey({
    key: Buffer.concat([
      spkiPrefix,
      Buffer.from(getAddressEncoder().encode(signer)),
    ]),
    format: "der",
    type: "spki",
  });
  return verify(null, message, key, signature);
}

describe("the approval message", () => {
  test("121 bytes: the domain, program id, buyer wallet, mint and expiry (i64 little-endian)", () => {
    const message = approvalMessage({
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
    });
    expect(message.length).toBe(APPROVAL_MESSAGE_LENGTH);
    expect(APPROVAL_DOMAIN.length).toBe(17);
    expect(new TextDecoder().decode(message.subarray(0, 17))).toBe(
      "bench-approval-v1"
    );
    const decoder = getAddressDecoder();
    expect(decoder.decode(message.subarray(17, 49))).toBe(
      BENCH_PROGRAM_ADDRESS
    );
    expect(decoder.decode(message.subarray(49, 81))).toBe(WALLET);
    expect(decoder.decode(message.subarray(81, 113))).toBe(MINT);
    const expiry = new DataView(message.buffer).getBigInt64(113, true);
    expect(expiry).toBe(EXPIRES_AT);
    // Little-endian: 1_800_000_000 = 0x6B49D200.
    expect([...message.subarray(113, 121)]).toEqual([
      0x00, 0xd2, 0x49, 0x6b, 0, 0, 0, 0,
    ]);
  });

  test("names the program it's for, and reads back as its terms", () => {
    const other = addressOf(3);
    const message = approvalMessage({
      programId: other,
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
    });
    expect(readApprovalMessage(message)).toEqual({
      programId: other,
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
    });
    expect(readApprovalMessage(message.subarray(0, 120))).toBeNull();
    const wrongDomain = Uint8Array.from(message);
    wrongDomain[16] = "2".charCodeAt(0); // bench-approval-v2
    expect(readApprovalMessage(wrongDomain)).toBeNull();
  });

  test("the expiry must be an i64", () => {
    const terms = { wallet: WALLET, mint: MINT };
    expect(() => approvalMessage({ ...terms, expiresAt: 2n ** 63n })).toThrow(
      /i64/
    );
    expect(() =>
      approvalMessage({
        ...terms,
        expiresAt: 1_800_000_000 as unknown as bigint,
      })
    ).toThrow(/i64/);
  });

  const vector = (vectors as { depositApproval?: Record<string, unknown> })
    .depositApproval;
  (vector ? test : test.skip)(
    "matches the program's golden vector (tests/fixtures/vectors.json, depositApproval)",
    () => {
      const v = vector as {
        wallet: string;
        mint: string;
        expiresAt: number | string;
        messageHex: string;
      };
      const message = approvalMessage({
        programId: address(vectors.programId),
        wallet: address(v.wallet),
        mint: address(v.mint),
        expiresAt: BigInt(v.expiresAt),
      });
      expect(Buffer.from(message).toString("hex")).toBe(v.messageHex);
    }
  );

  (vector ? test : test.skip)(
    "builds the program's golden Ed25519 instruction byte for byte, with a valid signature",
    async () => {
      const v = vector as {
        approvalPublicKey: string;
        signatureHex: string;
        messageHex: string;
        ed25519InstructionDataHex: string;
      };
      const approval = {
        signer: address(v.approvalPublicKey),
        signature: Uint8Array.from(
          Buffer.from(v.signatureHex, "hex")
        ) as SignatureBytes,
        message: Uint8Array.from(Buffer.from(v.messageHex, "hex")),
      };
      expect(await isApprovalSignatureValid(approval)).toBe(true);
      const data = approvalInstruction(approval).data!;
      expect(Buffer.from(data).toString("hex")).toBe(
        v.ed25519InstructionDataHex
      );
      // And the parser reads the program's bytes back to the same parts.
      expect(readApprovalInstruction(data)).toEqual({
        signer: approval.signer,
        signature: approval.signature,
        message: approval.message,
      });
    }
  );
});

describe("the approval's expiry", () => {
  const now = 1_800_000_000n;

  test("about 10 minutes ahead, within the program's 15-minute cap", () => {
    expect(APPROVAL_LIFETIME_SECONDS).toBe(600n);
    expect(MAX_APPROVAL_LIFETIME_SECONDS).toBe(900n);
    expect(approvalExpiry(now, 0n)).toBe(now + 600n);
    expect(approvalExpiry(now, now + 599n)).toBe(now + 600n);
  });

  test("always later than the ticket's last approval, so a deposit right after a withdrawal never waits", () => {
    // The last approval was issued this very second: the next one is one later.
    expect(approvalExpiry(now, now + 600n)).toBe(now + 601n);
    expect(approvalExpiry(now, now + 899n)).toBe(now + 900n);
  });

  test("refuses to go past the cap", () => {
    expect(() => approvalExpiry(now, now + 900n)).toThrow(/too far ahead/);
  });
});

describe("the approval key", () => {
  test("a keypair file on local and devnet, loaded non-extractable", async () => {
    const file = keypairFile("approval-keypair.json");
    const signer = await loadApprovalSigner({
      NODE_ENV: "development",
      APPROVAL_SIGNER_KEYPAIR_PATH: file.path,
    });
    expect(signer.address).toBe(file.address);
    const message = approvalMessage({
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
    });
    expect(
      nodeVerifies(message, await signer.sign(message), file.address)
    ).toBe(true);
  });

  test("production refuses a file: its key-management signer comes at go-live", async () => {
    const file = keypairFile("production-keypair.json");
    await expect(
      loadApprovalSigner({
        NODE_ENV: "production",
        APPROVAL_SIGNER_KEYPAIR_PATH: file.path,
      })
    ).rejects.toThrow(/key-management service/);
  });

  test("without a setting there is no key (test-env.ts sets none)", async () => {
    await expect(approvalSigner()).rejects.toThrow(
      /APPROVAL_SIGNER_KEYPAIR_PATH is not set/
    );
    // A failed load isn't cached: the next call tries again.
    await expect(approvalSigner()).rejects.toThrow(
      /APPROVAL_SIGNER_KEYPAIR_PATH is not set/
    );
  });

  test("refuses a file that isn't a keypair, without echoing it", async () => {
    const path = join(tempDir, "not-a-key.json");
    writeFileSync(path, JSON.stringify([1, 2, 3]));
    const error = await loadApprovalSigner({
      NODE_ENV: "development",
      APPROVAL_SIGNER_KEYPAIR_PATH: path,
    }).catch((e: unknown) => e as Error);
    expect(String(error)).toContain("64 bytes");
    expect(String(error)).not.toContain("1,2,3");
  });
});

describe("signing and checking an approval", () => {
  test("signed by the given key over exactly the message; a change anywhere fails", async () => {
    const key = await testKey();
    const approval = await signApproval(
      { wallet: WALLET, mint: MINT, expiresAt: EXPIRES_AT },
      key
    );
    expect(approval).toMatchObject({
      programId: BENCH_PROGRAM_ADDRESS,
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
      signer: key.address,
    });
    expect(approval.message).toEqual(
      approvalMessage({ wallet: WALLET, mint: MINT, expiresAt: EXPIRES_AT })
    );
    expect(approval.signature.length).toBe(64);
    expect(await isApprovalSignatureValid(approval)).toBe(true);
    expect(
      nodeVerifies(approval.message, approval.signature, key.address)
    ).toBe(true);

    const otherMint = approvalMessage({
      wallet: WALLET,
      mint: addressOf(10),
      expiresAt: EXPIRES_AT,
    });
    expect(
      await isApprovalSignatureValid({ ...approval, message: otherMint })
    ).toBe(false);
    const later = approvalMessage({
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT + 1n,
    });
    expect(
      await isApprovalSignatureValid({ ...approval, message: later })
    ).toBe(false);
    expect(
      await isApprovalSignatureValid({
        ...approval,
        signer: (await testKey()).address,
      })
    ).toBe(false);
    expect(
      await isApprovalSignatureValid({
        ...approval,
        signature: approval.signature.subarray(0, 63) as never,
      })
    ).toBe(false);
  });
});

describe("the Ed25519 instruction", () => {
  test("one signature, its key, signature and message inside this instruction, in Solana's own layout", async () => {
    const key = await testKey();
    const approval = await signApproval(
      { wallet: WALLET, mint: MINT, expiresAt: EXPIRES_AT },
      key
    );
    const instruction = approvalInstruction(approval);
    expect(instruction.programAddress).toBe(ED25519_PROGRAM_ADDRESS);
    expect(instruction.accounts).toBeUndefined();
    const data = Uint8Array.from(instruction.data!);
    expect(data.length).toBe(16 + 32 + 64 + 121);
    const view = new DataView(data.buffer);
    expect([data[0], data[1]]).toEqual([1, 0]);
    // signature, public key, message offsets; every instruction index 0xFFFF.
    expect(
      [2, 4, 6, 8, 10, 12, 14].map((at) => view.getUint16(at, true))
    ).toEqual([48, 0xffff, 16, 0xffff, 112, 121, 0xffff]);
    expect(getAddressDecoder().decode(data.subarray(16, 48))).toBe(key.address);
    expect(data.subarray(48, 112)).toEqual(Uint8Array.from(approval.signature));
    expect(data.subarray(112)).toEqual(Uint8Array.from(approval.message));
    expect(readApprovalInstruction(data)).toEqual({
      signer: key.address,
      signature: Uint8Array.from(approval.signature) as never,
      message: approval.message,
    });
  });

  test("reads only what the program accepts: exactly one signature, every part inside this instruction", async () => {
    const key = await testKey();
    const approval = await signApproval(
      { wallet: WALLET, mint: MINT, expiresAt: EXPIRES_AT },
      key
    );
    const good = Uint8Array.from(approvalInstruction(approval).data!);
    const changed = (edit: (data: Uint8Array, view: DataView) => void) => {
      const data = Uint8Array.from(good);
      edit(data, new DataView(data.buffer));
      return readApprovalInstruction(data);
    };
    expect(changed(() => {})).not.toBeNull();
    expect(changed((d) => (d[0] = 0))).toBeNull(); // no signature
    expect(changed((d) => (d[0] = 2))).toBeNull(); // two signatures
    for (const at of [4, 8, 14]) {
      // the signature, key or message read from another instruction
      expect(changed((_, v) => v.setUint16(at, 0, true))).toBeNull();
    }
    expect(changed((_, v) => v.setUint16(2, 200, true))).toBeNull(); // signature past the end
    expect(changed((_, v) => v.setUint16(6, 220, true))).toBeNull(); // key past the end
    expect(changed((_, v) => v.setUint16(12, 122, true))).toBeNull(); // message past the end
    expect(readApprovalInstruction(good.subarray(0, 15))).toBeNull();
  });

  test("refuses to build from anything but a 121-byte message and a 64-byte signature", async () => {
    const key = await testKey();
    const approval = await signApproval(
      { wallet: WALLET, mint: MINT, expiresAt: EXPIRES_AT },
      key
    );
    expect(() =>
      approvalInstruction({
        ...approval,
        message: approval.message.subarray(0, 120),
      })
    ).toThrow(/121 bytes/);
    expect(() =>
      approvalInstruction({
        ...approval,
        signature: approval.signature.subarray(0, 63) as never,
      })
    ).toThrow(/64 bytes/);
  });
});
