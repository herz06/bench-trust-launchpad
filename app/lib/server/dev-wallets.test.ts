import { createPrivateKey, createPublicKey } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  getBase58Decoder,
  getPublicKeyFromAddress,
  verifySignature,
} from "@solana/kit";
import "./test-env";
import {
  devSign,
  devWalletAddress,
  devWalletSeed,
  sealDevWallet,
} from "./dev-wallets.dev";
import { openWallet } from "./wallet-crypto";

/** The address of an Ed25519 seed, derived with node:crypto instead of kit. */
function addressOfSeed(seed: Uint8Array) {
  const pkcs8 = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    Buffer.from(seed),
  ]);
  const spki = createPublicKey(
    createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" })
  ).export({
    format: "der",
    type: "spki",
  });
  return getBase58Decoder().decode(spki.subarray(spki.length - 32));
}

describe("dev wallets", () => {
  test("the same X account always gets the same wallet, and another one a different wallet", async () => {
    const first = await devWalletAddress("dev_herz0g");
    expect(await devWalletAddress("dev_herz0g")).toBe(first);
    expect(await devWalletAddress("dev_0xmira")).not.toBe(first);
  });

  test("the wallet is the Ed25519 key of HMAC-SHA256('bench-dev-wallet-v1', x user id)", async () => {
    expect(devWalletSeed("dev_herz0g")).toHaveLength(32);
    const wallet: string = await devWalletAddress("dev_herz0g");
    expect(wallet).toBe(addressOfSeed(devWalletSeed("dev_herz0g")));
  });

  test("its signature verifies against the wallet", async () => {
    const message = new TextEncoder().encode("a transaction message");
    const wallet = await devWalletAddress("dev_herz0g");
    const signature = await devSign("dev_herz0g", message);
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(wallet),
        signature,
        message
      )
    ).toBe(true);
  });

  test("it's sealed like a real wallet, in phase 1's dev-mock shape", async () => {
    const sealed = await sealDevWallet("dev_herz0g");
    expect(openWallet("dev_herz0g", sealed.walletCiphertext)).toEqual({
      turnkeySubOrganizationId: "dev-suborg-dev_herz0g",
      turnkeyWalletId: "dev-wallet-dev_herz0g",
      walletAddress: await devWalletAddress("dev_herz0g"),
    });
  });
});
