import { describe, expect, test } from "bun:test";
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getPublicKeyFromAddress,
  signBytes,
  verifySignature,
  type Address,
  type KeyPairSigner,
} from "@solana/kit";
import "./test-env";
import {
  grindMint,
  MintGrindingError,
  sortsBeforeWsol,
  WSOL_MINT,
} from "./mint-grinding";

const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const TOKEN_PROGRAM = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");

const wsolBytes = () => [...getAddressEncoder().encode(WSOL_MINT)];
const fromBytes = (bytes: number[]): Address =>
  getAddressDecoder().decode(Uint8Array.from(bytes));
/** A stand-in signer: grinding only reads the address. */
const signerAt = (at: Address) => ({ address: at }) as KeyPairSigner;

describe("mint order against wrapped SOL", () => {
  test("wrapped SOL's raw bytes start 0x06 0x9b", () => {
    expect(wsolBytes().slice(0, 2)).toEqual([0x06, 0x9b]);
  });

  test("compares raw bytes, not base58 text: the ATA program sorts before WSOL as text, after it as bytes", () => {
    expect((ATA_PROGRAM as string) < (WSOL_MINT as string)).toBe(true);
    expect(getAddressEncoder().encode(ATA_PROGRAM)[0]).toBeGreaterThan(0x06);
    expect(sortsBeforeWsol(ATA_PROGRAM)).toBe(false);
  });

  test("decides on the first byte that differs, like the program's sorts_before_wsol", () => {
    expect(sortsBeforeWsol(WSOL_MINT)).toBe(false);
    expect(sortsBeforeWsol(SYSTEM_PROGRAM)).toBe(true);
    expect(sortsBeforeWsol(TOKEN_PROGRAM)).toBe(false); // 0x06 0xdd…

    const at = (index: number, value: number) => {
      const bytes = wsolBytes();
      bytes[index] = value;
      return fromBytes(bytes);
    };
    expect(sortsBeforeWsol(at(1, 0x9a))).toBe(true);
    expect(sortsBeforeWsol(at(1, 0x9c))).toBe(false);
    expect(sortsBeforeWsol(at(31, wsolBytes()[31] - 1))).toBe(true);
    expect(sortsBeforeWsol(at(31, wsolBytes()[31] + 1))).toBe(false);
    expect(
      sortsBeforeWsol(fromBytes([0x05, ...new Array(31).fill(0xff)]))
    ).toBe(true);
    expect(sortsBeforeWsol(fromBytes(new Array(32).fill(0xff)))).toBe(false);
  });
});

describe("grindMint", () => {
  test("returns the first keypair whose address sorts before WSOL", async () => {
    const candidates = [ATA_PROGRAM, WSOL_MINT, TOKEN_PROGRAM, SYSTEM_PROGRAM];
    let calls = 0;
    const signer = await grindMint({
      generate: async () => signerAt(candidates[calls++]),
    });
    expect(signer.address).toBe(SYSTEM_PROGRAM);
    expect(calls).toBe(4);
  });

  test("gives up after maxAttempts", async () => {
    let calls = 0;
    const grinding = grindMint({
      maxAttempts: 5,
      generate: async () => {
        calls++;
        return signerAt(WSOL_MINT);
      },
    });
    await expect(grinding).rejects.toBeInstanceOf(MintGrindingError);
    await expect(grinding).rejects.toThrow(
      "No mint sorting before WSOL in 5 attempts"
    );
    expect(calls).toBe(5);
  });

  test("a real mint sorts before WSOL, signs, and its private key can't be exported", async () => {
    const signer = await grindMint();
    expect(sortsBeforeWsol(signer.address)).toBe(true);
    expect(signer.keyPair.privateKey.extractable).toBe(false);
    const message = new TextEncoder().encode("create_token");
    const signature = await signBytes(signer.keyPair.privateKey, message);
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(signer.address),
        signature,
        message
      )
    ).toBe(true);
  });
});
