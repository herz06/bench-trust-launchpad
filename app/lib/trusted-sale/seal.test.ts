import { describe, expect, test } from "bun:test";
import {
  address,
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  signTransaction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import {
  fromHex,
  isSealableLevel,
  MIN_LEVEL_LAMPORTS,
  NO_LIMIT,
  sealOf,
  secretFromSigned,
  secretTransaction,
  toHex,
} from "./seal";

const approval = vectors.depositApproval;
const mint = address(approval.mint);
const wallet = address(approval.wallet);

describe("the seal", () => {
  test("matches the program's golden vector (tests/fixtures/vectors.json, depositApproval)", async () => {
    const seal = await sealOf(
      mint,
      wallet,
      BigInt(approval.levelLamports),
      fromHex(approval.orderSecretHex, 32)
    );
    expect(toHex(seal)).toBe(approval.sealHex);
  });

  test("binds the level, the secret, the wallet and the token", async () => {
    const secret = new Uint8Array(32).fill(9);
    const seal = toHex(await sealOf(mint, wallet, 40_000_000_000n, secret));
    const other = new Uint8Array(32).fill(8);
    expect(toHex(await sealOf(mint, wallet, 40_000_000_001n, secret))).not.toBe(
      seal
    );
    expect(toHex(await sealOf(mint, wallet, 40_000_000_000n, other))).not.toBe(
      seal
    );
    expect(toHex(await sealOf(wallet, mint, 40_000_000_000n, secret))).not.toBe(
      seal
    );
    expect(toHex(await sealOf(mint, wallet, 40_000_000_000n, secret))).toBe(
      seal
    );
  });

  test("takes only a u64 level and a 32-byte secret", async () => {
    await expect(
      sealOf(mint, wallet, -1n, new Uint8Array(32))
    ).rejects.toThrow();
    await expect(
      sealOf(mint, wallet, NO_LIMIT + 1n, new Uint8Array(32))
    ).rejects.toThrow();
    await expect(
      sealOf(mint, wallet, 1n, new Uint8Array(31))
    ).rejects.toThrow();
  });

  test("seals no limit, or at least 0.001 SOL", () => {
    expect(isSealableLevel(NO_LIMIT)).toBe(true);
    expect(isSealableLevel(MIN_LEVEL_LAMPORTS)).toBe(true);
    expect(isSealableLevel(MIN_LEVEL_LAMPORTS - 1n)).toBe(false);
    expect(isSealableLevel(0n)).toBe(false);
  });
});

describe("the secret", () => {
  test("comes from the wallet's signature of a memo that can't land, the same every time", async () => {
    const signer = await generateKeyPairSigner();
    const unsigned = secretTransaction(mint, signer.address);
    const decoded = getTransactionDecoder().decode(unsigned);
    // Only the wallet signs, and nothing is signed yet.
    expect(Object.keys(decoded.signatures)).toEqual([signer.address]);
    const sign = async () =>
      new Uint8Array(
        getTransactionEncoder().encode(
          await signTransaction(
            [signer.keyPair],
            getTransactionDecoder().decode(unsigned)
          )
        )
      );
    const first = await secretFromSigned(mint, signer.address, await sign());
    const again = await secretFromSigned(mint, signer.address, await sign());
    expect(first).toHaveLength(32);
    expect(toHex(again)).toBe(toHex(first));
    // Another token's transaction gives another secret.
    const otherUnsigned = secretTransaction(wallet, signer.address);
    const otherSigned = new Uint8Array(
      getTransactionEncoder().encode(
        await signTransaction(
          [signer.keyPair],
          getTransactionDecoder().decode(otherUnsigned)
        )
      )
    );
    expect(
      toHex(await secretFromSigned(wallet, signer.address, otherSigned))
    ).not.toBe(toHex(first));
  });

  test("refuses another transaction, or one the wallet didn't sign", async () => {
    const signer = await generateKeyPairSigner();
    const unsigned = secretTransaction(mint, signer.address);
    await expect(
      secretFromSigned(mint, signer.address, unsigned)
    ).rejects.toThrow();
    const otherToken = new Uint8Array(
      getTransactionEncoder().encode(
        await signTransaction(
          [signer.keyPair],
          getTransactionDecoder().decode(
            secretTransaction(wallet, signer.address)
          )
        )
      )
    );
    await expect(
      secretFromSigned(mint, signer.address, otherToken)
    ).rejects.toThrow();
  });

  test("hex round-trips and refuses the wrong length", () => {
    const bytes = new Uint8Array([0, 1, 254, 255]);
    expect(toHex(bytes)).toBe("0001feff");
    expect(fromHex("0001FEFF", 4)).toEqual(bytes);
    expect(() => fromHex("0001fe", 4)).toThrow();
    expect(() => fromHex("zz01feff", 4)).toThrow();
  });
});
