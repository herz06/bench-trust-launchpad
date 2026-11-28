import "./test-env";
import { createPublicKey, generateKeyPairSync, verify } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import {
  address,
  createKeyPairFromPrivateKeyBytes,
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
  hexToBytes,
  keyApprovalMessage,
  KeyApprovalStep,
  readKeyApprovalMessage,
} from "../pull-keys/encoding";
import { tokensWaitingSeal } from "../chain/ticket-seal";
import { fromHex, sealOf, toHex } from "../trusted-sale/seal";
import {
  APPROVAL_DOMAIN,
  APPROVAL_LIFETIME_SECONDS,
  APPROVAL_MESSAGE_LENGTH,
  approvalExpiry,
  approvalInstruction,
  approvalMessage,
  approvalSigner,
  ED25519_PROGRAM_ADDRESS,
  isApprovableSeal,
  isApprovalSignatureValid,
  loadApprovalSigner,
  MAX_APPROVAL_LIFETIME_SECONDS,
  readApprovalInstruction,
  readApprovalMessage,
  signApproval,
  signKeyApproval,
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
/** An order's seal: any 32 bytes the program takes. */
const SEAL = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
const TERMS = { wallet: WALLET, mint: MINT, expiresAt: EXPIRES_AT, seal: SEAL };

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
  test("153 bytes: the domain, program id, buyer wallet, mint, expiry (i64 little-endian) and the order's seal", () => {
    const message = approvalMessage(TERMS);
    expect(message.length).toBe(APPROVAL_MESSAGE_LENGTH);
    expect(APPROVAL_MESSAGE_LENGTH).toBe(153);
    expect(APPROVAL_DOMAIN.length).toBe(17);
    expect(new TextDecoder().decode(message.subarray(0, 17))).toBe(
      "bench-approval-v2"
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
    // The seal last, as given.
    expect(message.subarray(121)).toEqual(SEAL);
  });

  test("names the program it's for, and reads back as its terms, the seal included", () => {
    const other = addressOf(3);
    const message = approvalMessage({ ...TERMS, programId: other });
    expect(readApprovalMessage(message)).toEqual({
      programId: other,
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
      seal: SEAL,
    });
    expect(readApprovalMessage(message.subarray(0, 152))).toBeNull();
    expect(readApprovalMessage(Uint8Array.from([...message, 0]))).toBeNull();
    // A version 1 message: its own domain, or its 121 bytes.
    const older = Uint8Array.from(message);
    older[16] = "1".charCodeAt(0); // bench-approval-v1
    expect(readApprovalMessage(older)).toBeNull();
    expect(readApprovalMessage(older.subarray(0, 121))).toBeNull();
  });

  test("the expiry must be an i64, and the seal 32 bytes", () => {
    expect(() => approvalMessage({ ...TERMS, expiresAt: 2n ** 63n })).toThrow(
      /i64/
    );
    expect(() =>
      approvalMessage({
        ...TERMS,
        expiresAt: 1_800_000_000 as unknown as bigint,
      })
    ).toThrow(/i64/);
    for (const seal of [new Uint8Array(31), new Uint8Array(33)])
      expect(() => approvalMessage({ ...TERMS, seal })).toThrow(/32 bytes/);
    expect(() =>
      approvalMessage({ ...TERMS, seal: toHex(SEAL) as never })
    ).toThrow(/32 bytes/);
  });

  test("the seals the program takes: 32 bytes, neither all zero nor a state a payout leaves (all 0xFF, or 24 bytes of 0xFE first)", () => {
    expect(isApprovableSeal(SEAL)).toBe(true);
    const oneByte = new Uint8Array(32);
    oneByte[31] = 1;
    expect(isApprovableSeal(oneByte)).toBe(true);
    expect(isApprovableSeal(new Uint8Array(32))).toBe(false);
    expect(isApprovableSeal(new Uint8Array(32).fill(0xff))).toBe(false);
    expect(isApprovableSeal(new Uint8Array(31).fill(1))).toBe(false);
    // Tokens that wait (the second review's H-04): 24 bytes of 0xFE, then
    // any eight, 32 of 0xFE among them. The program refuses each (BadSeal).
    for (const tokens of [0n, 1n, 2_687_000_000n, (1n << 64n) - 1n])
      expect(isApprovableSeal(tokensWaitingSeal(tokens))).toBe(false);
    expect(isApprovableSeal(new Uint8Array(32).fill(0xfe))).toBe(false);
    // One byte of the prefix otherwise, and it is an order's seal again.
    const near = tokensWaitingSeal(5n);
    near[23] = 0xfd;
    expect(isApprovableSeal(near)).toBe(true);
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
        sealHex: string;
        messageHex: string;
      };
      const message = approvalMessage({
        programId: address(vectors.programId),
        wallet: address(v.wallet),
        mint: address(v.mint),
        expiresAt: BigInt(v.expiresAt),
        seal: fromHex(v.sealHex, 32),
      });
      expect(Buffer.from(message).toString("hex")).toBe(v.messageHex);
    }
  );

  (vector ? test : test.skip)(
    "the golden vector's seal is the browser's own seal of its level and secret (app/lib/trusted-sale/seal.ts)",
    async () => {
      const v = vector as {
        wallet: string;
        mint: string;
        levelLamports: string;
        orderSecretHex: string;
        sealHex: string;
      };
      const seal = await sealOf(
        address(v.mint),
        address(v.wallet),
        BigInt(v.levelLamports),
        fromHex(v.orderSecretHex, 32)
      );
      expect(toHex(seal)).toBe(v.sealHex);
      expect(isApprovableSeal(seal)).toBe(true);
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
    const message = approvalMessage(TERMS);
    expect(
      nodeVerifies(message, await signer.sign(message), file.address)
    ).toBe(true);
  });

  test("production loads its file too: a secret the host holds (decided 2026-11-27)", async () => {
    const file = keypairFile("production-keypair.json");
    const signer = await loadApprovalSigner({
      NODE_ENV: "production",
      APPROVAL_SIGNER_KEYPAIR_PATH: file.path,
    });
    expect(signer.address).toBe(file.address);
  });

  test("the test vectors' approval key, whose secret is public, is refused in every environment", async () => {
    // The vectors' secret seed and its public key: a Solana CLI keypair file.
    const seed = Buffer.from(
      vectors.depositApproval.testApprovalSecretHex,
      "hex"
    );
    const pub = getAddressEncoder().encode(
      address(vectors.depositApproval.approvalPublicKey)
    );
    const path = join(tempDir, "vectors-keypair.json");
    writeFileSync(path, JSON.stringify([...seed, ...pub]));
    for (const NODE_ENV of ["development", "production"])
      await expect(
        loadApprovalSigner({ NODE_ENV, APPROVAL_SIGNER_KEYPAIR_PATH: path })
      ).rejects.toThrow(/secret is public/);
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
    const approval = await signApproval(TERMS, key);
    expect(approval).toMatchObject({
      programId: BENCH_PROGRAM_ADDRESS,
      wallet: WALLET,
      mint: MINT,
      expiresAt: EXPIRES_AT,
      seal: SEAL,
      signer: key.address,
    });
    expect(approval.message).toEqual(approvalMessage(TERMS));
    expect(approval.signature.length).toBe(64);
    expect(await isApprovalSignatureValid(approval)).toBe(true);
    expect(
      nodeVerifies(approval.message, approval.signature, key.address)
    ).toBe(true);

    const otherMint = approvalMessage({ ...TERMS, mint: addressOf(10) });
    expect(
      await isApprovalSignatureValid({ ...approval, message: otherMint })
    ).toBe(false);
    const later = approvalMessage({ ...TERMS, expiresAt: EXPIRES_AT + 1n });
    expect(
      await isApprovalSignatureValid({ ...approval, message: later })
    ).toBe(false);
    // Another level, so another seal: the approval doesn't carry it.
    const otherSeal = approvalMessage({
      ...TERMS,
      seal: Uint8Array.from(SEAL, (byte, i) => (i === 31 ? byte ^ 1 : byte)),
    });
    expect(
      await isApprovalSignatureValid({ ...approval, message: otherSeal })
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

  test("never signs a seal the program refuses: all zero, all 0xFF, tokens waiting", async () => {
    const signed: Uint8Array[] = [];
    const key = await testKey();
    const noting: MessageSigner = {
      address: key.address,
      sign: (message) => (signed.push(message), key.sign(message)),
    };
    for (const seal of [
      new Uint8Array(32),
      new Uint8Array(32).fill(0xff),
      new Uint8Array(32).fill(0xfe),
      tokensWaitingSeal(2_687_000_000n),
    ])
      await expect(signApproval({ ...TERMS, seal }, noting)).rejects.toThrow(
        /seal the program takes/
      );
    await expect(
      signApproval({ ...TERMS, seal: new Uint8Array(16) }, noting)
    ).rejects.toThrow(/32 bytes/);
    expect(signed).toHaveLength(0);
  });
});

describe("the Ed25519 instruction", () => {
  test("one signature, its key, signature and message inside this instruction, in Solana's own layout", async () => {
    const key = await testKey();
    const approval = await signApproval(TERMS, key);
    const instruction = approvalInstruction(approval);
    expect(instruction.programAddress).toBe(ED25519_PROGRAM_ADDRESS);
    expect(instruction.accounts).toBeUndefined();
    const data = Uint8Array.from(instruction.data!);
    expect(data.length).toBe(16 + 32 + 64 + 153);
    const view = new DataView(data.buffer);
    expect([data[0], data[1]]).toEqual([1, 0]);
    // signature, public key, message offsets; every instruction index 0xFFFF.
    expect(
      [2, 4, 6, 8, 10, 12, 14].map((at) => view.getUint16(at, true))
    ).toEqual([48, 0xffff, 16, 0xffff, 112, 153, 0xffff]);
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
    const approval = await signApproval(TERMS, key);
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
    // Each part one byte past the end of the data, and right at its end.
    const end = good.length;
    expect(changed((_, v) => v.setUint16(2, end - 63, true))).toBeNull(); // signature past the end
    expect(changed((_, v) => v.setUint16(6, end - 31, true))).toBeNull(); // key past the end
    expect(changed((_, v) => v.setUint16(12, 154, true))).toBeNull(); // message past the end
    expect(changed((_, v) => v.setUint16(2, end - 64, true))).not.toBeNull();
    expect(changed((_, v) => v.setUint16(6, end - 32, true))).not.toBeNull();
    expect(readApprovalInstruction(good.subarray(0, 15))).toBeNull();
  });

  test("refuses to build from anything but a deposit's 153-byte or a pull key's 126-byte message, and a 64-byte signature", async () => {
    const key = await testKey();
    const approval = await signApproval(TERMS, key);
    for (const length of [121, 125, 127, 152])
      expect(() =>
        approvalInstruction({
          ...approval,
          message: approval.message.subarray(0, length),
        })
      ).toThrow(/153 bytes \(a deposit's\) or 126 bytes \(a pull key's\)/);
    expect(() =>
      approvalInstruction({
        ...approval,
        message: Uint8Array.from([...approval.message, 0]),
      })
    ).toThrow(/153 bytes/);
    expect(() =>
      approvalInstruction({
        ...approval,
        signature: approval.signature.subarray(0, 63) as never,
      })
    ).toThrow(/64 bytes/);
  });

  test("a pull key's approval in the same layout, its 126 bytes last; read back to the same parts", async () => {
    const key = await testKey();
    const approval = await signKeyApproval(KEY_TERMS, key);
    const data = Uint8Array.from(approvalInstruction(approval).data!);
    expect(data.length).toBe(16 + 32 + 64 + 126);
    const view = new DataView(data.buffer);
    expect(
      [2, 4, 6, 8, 10, 12, 14].map((at) => view.getUint16(at, true))
    ).toEqual([48, 0xffff, 16, 0xffff, 112, 126, 0xffff]);
    expect(readApprovalInstruction(data)).toEqual({
      signer: key.address,
      signature: Uint8Array.from(approval.signature) as never,
      message: approval.message,
    });
    // What it is stays the reader's to tell: no deposit's approval.
    expect(readApprovalMessage(approval.message)).toBeNull();
  });
});

/** A pull key's approval: the vectors' owner and passkey, the first key. */
const KEY_TERMS = {
  programId: BENCH_PROGRAM_ADDRESS,
  owner: address(vectors.keyApproval.owner),
  key: hexToBytes(vectors.keyApproval.keyHex),
  step: KeyApprovalStep.FirstKey,
  expiresAt: BigInt(vectors.keyApproval.expiresAt),
};

/** The vectors' test approval key (depositApproval.testApprovalSecretHex), as a signer. */
async function vectorApprovalKey(): Promise<MessageSigner> {
  const keys = await createKeyPairFromPrivateKeyBytes(
    Uint8Array.from(
      Buffer.from(vectors.depositApproval.testApprovalSecretHex, "hex")
    )
  );
  return {
    address: await getAddressFromPublicKey(keys.publicKey),
    sign: (message) => signBytes(keys.privateKey, message),
  };
}

describe("a pull key's approval", () => {
  test("signed by the vectors' approval key: the program's golden signature and Ed25519 instruction, byte for byte", async () => {
    const key = await vectorApprovalKey();
    expect(key.address).toBe(
      address(vectors.depositApproval.approvalPublicKey)
    );
    const approval = await signKeyApproval(KEY_TERMS, key);
    const first = vectors.keyApproval.firstKey;
    expect(Buffer.from(approval.message).toString("hex")).toBe(
      first.messageHex
    );
    // Ed25519 signs deterministically: the same key, the same bytes.
    expect(Buffer.from(approval.signature).toString("hex")).toBe(
      first.signatureHex
    );
    expect(
      Buffer.from(approvalInstruction(approval).data!).toString("hex")
    ).toBe(first.ed25519InstructionDataHex);
    expect(approval).toMatchObject({ ...KEY_TERMS, signer: key.address });
    expect(await isApprovalSignatureValid(approval)).toBe(true);
    expect(
      nodeVerifies(approval.message, approval.signature, key.address)
    ).toBe(true);
  });

  test("the replacement's message is the vector's; it names its step, so neither signature fits the other", async () => {
    const key = await vectorApprovalKey();
    const replacement = await signKeyApproval(
      { ...KEY_TERMS, step: KeyApprovalStep.Replacement },
      key
    );
    expect(Buffer.from(replacement.message).toString("hex")).toBe(
      vectors.keyApproval.replacement.messageHex
    );
    const first = await signKeyApproval(KEY_TERMS, key);
    expect(
      await isApprovalSignatureValid({
        ...first,
        message: replacement.message,
      })
    ).toBe(false);
    expect(readKeyApprovalMessage(replacement.message)?.step).toBe(
      KeyApprovalStep.Replacement
    );
  });

  test("a change of any term fails the signature: another owner, key, program or expiry", async () => {
    const key = await testKey();
    const approval = await signKeyApproval(KEY_TERMS, key);
    const other = (seed: number) =>
      getAddressDecoder().decode(new Uint8Array(32).fill(seed));
    const otherKey = Uint8Array.from(KEY_TERMS.key);
    otherKey[32] ^= 1;
    for (const changed of [
      { owner: other(4) },
      { key: otherKey },
      { programId: other(5) },
      { expiresAt: KEY_TERMS.expiresAt + 1n },
    ])
      expect(
        await isApprovalSignatureValid({
          ...approval,
          message: keyApprovalMessage({ ...KEY_TERMS, ...changed }),
        })
      ).toBe(false);
  });

  test("never signs a key or a step the program refuses", async () => {
    const signed: Uint8Array[] = [];
    const key = await testKey();
    const noting: MessageSigner = {
      address: key.address,
      sign: (message) => (signed.push(message), key.sign(message)),
    };
    const uncompressed = Uint8Array.from(KEY_TERMS.key);
    uncompressed[0] = 0x04;
    await expect(
      signKeyApproval({ ...KEY_TERMS, key: uncompressed }, noting)
    ).rejects.toThrow(/33-byte/);
    await expect(
      signKeyApproval({ ...KEY_TERMS, step: 0 as KeyApprovalStep }, noting)
    ).rejects.toThrow(/first key or a replacement/);
    expect(signed).toHaveLength(0);
  });

  test("without a key given, this environment's approval key, which test-env.ts doesn't set", async () => {
    await expect(signKeyApproval(KEY_TERMS)).rejects.toThrow(
      /APPROVAL_SIGNER_KEYPAIR_PATH is not set/
    );
  });
});
