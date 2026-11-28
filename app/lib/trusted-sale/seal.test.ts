import { describe, expect, test } from "bun:test";
import {
  address,
  generateKeyPairSigner,
  getTransactionDecoder,
  getTransactionEncoder,
  signTransaction,
} from "@solana/kit";
import vectors from "../../../anchor/programs/bench/tests/fixtures/vectors.json";
import { CLOSE_LAPSE, SalePhase } from "../../generated/bench";
import {
  fromHex,
  isSealableLevel,
  MIN_LEVEL_LAMPORTS,
  NO_LIMIT,
  saleRoundOf,
  sealOf,
  secretFromSigned,
  secretTransaction,
  toHex,
  type SecretKind,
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
  const V2 = { version: 2, round: 0n } as const;
  /** `signer`'s signature of `unsigned`, as its wallet gives it back. */
  const signedBy = async (
    signer: Awaited<ReturnType<typeof generateKeyPairSigner>>,
    unsigned: Uint8Array
  ) =>
    new Uint8Array(
      getTransactionEncoder().encode(
        await signTransaction(
          [signer.keyPair],
          getTransactionDecoder().decode(unsigned)
        )
      )
    );
  /** `signer`'s secret of `kind` for `token`. */
  const secretOf = async (
    signer: Awaited<ReturnType<typeof generateKeyPairSigner>>,
    token: typeof mint,
    kind: SecretKind
  ) =>
    secretFromSigned(
      token,
      signer.address,
      await signedBy(signer, secretTransaction(token, signer.address, kind)),
      kind
    );

  test("comes from the wallet's signature of a memo that can't land, the same every time", async () => {
    const signer = await generateKeyPairSigner();
    const unsigned = secretTransaction(mint, signer.address, V2);
    const decoded = getTransactionDecoder().decode(unsigned);
    // Only the wallet signs, and nothing is signed yet.
    expect(Object.keys(decoded.signatures)).toEqual([signer.address]);
    const first = await secretOf(signer, mint, V2);
    const again = await secretOf(signer, mint, V2);
    expect(first).toHaveLength(32);
    expect(toHex(again)).toBe(toHex(first));
    // Another token's transaction gives another secret.
    expect(toHex(await secretOf(signer, wallet, V2))).not.toBe(toHex(first));
  });

  test("H-24: the memo names the sale's round; each round gives its own secret, and v1's (the token alone) is still made, for orders sealed before", async () => {
    const signer = await generateKeyPairSigner();
    // The memo's text: the end of the message, after the memo program's
    // data length (a short message: one byte).
    const memoOf = (kind: SecretKind) =>
      new TextDecoder().decode(
        getTransactionDecoder().decode(
          secretTransaction(mint, signer.address, kind)
        ).messageBytes
      );
    expect(memoOf({ version: 2, round: 0n })).toEndWith(
      `bench-trust-secret-v2:${mint}:0`
    );
    expect(memoOf({ version: 2, round: 1_800_604_800n })).toEndWith(
      `bench-trust-secret-v2:${mint}:1800604800`
    );
    expect(memoOf({ version: 1 })).toEndWith(`bench-trust-secret-v1:${mint}`);
    const secrets = await Promise.all(
      [
        { version: 2, round: 0n } as const,
        { version: 2, round: 1_800_604_800n } as const,
        { version: 1 } as const,
      ].map(async (kind) => toHex(await secretOf(signer, mint, kind)))
    );
    expect(new Set(secrets).size).toBe(3);
    expect(() =>
      secretTransaction(mint, signer.address, { version: 2, round: -1n })
    ).toThrow();
  });

  test("H-24: the round is when the sale last reopened, 0 for one that never did; a lapsed close the program hasn't settled yet counts from its lapse", () => {
    expect(
      saleRoundOf({ phase: SalePhase.Open, closedAt: 0n, reopenedAt: 0n })
    ).toBe(0n);
    expect(
      saleRoundOf({
        phase: SalePhase.Open,
        closedAt: 0n,
        reopenedAt: 1_800_604_800n,
      })
    ).toBe(1_800_604_800n);
    // Stored as closed: it reopens (`settle_lapse`) at its close plus the lapse.
    expect(
      saleRoundOf({
        phase: SalePhase.Closed,
        closedAt: 1_800_000_000n,
        reopenedAt: 0n,
      })
    ).toBe(1_800_000_000n + CLOSE_LAPSE);
  });

  test("refuses another transaction, another kind's, or one the wallet didn't sign", async () => {
    const signer = await generateKeyPairSigner();
    const unsigned = secretTransaction(mint, signer.address, V2);
    await expect(
      secretFromSigned(mint, signer.address, unsigned, V2)
    ).rejects.toThrow();
    const otherToken = await signedBy(
      signer,
      secretTransaction(wallet, signer.address, V2)
    );
    await expect(
      secretFromSigned(mint, signer.address, otherToken, V2)
    ).rejects.toThrow();
    // Signed for one round, read as another's or as v1: refused.
    const signed = await signedBy(signer, unsigned);
    for (const kind of [{ version: 2, round: 1n }, { version: 1 }] as const)
      await expect(
        secretFromSigned(mint, signer.address, signed, kind)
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
