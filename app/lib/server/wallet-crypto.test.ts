import { createCipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { TEST_WALLET_ENCRYPTION_KEY } from "./test-env";
import { openWallet, sealWallet, walletLookupHash } from "./wallet-crypto";

const details = {
  turnkeySubOrganizationId: "sub-org-1",
  turnkeyWalletId: "wallet-1",
  walletAddress: "Hs4TDL2KXkGNt1SBKigFVAUW4pKtzXY35w8yLU1KLN5B",
};

/** The documented derivation (connections-and-approvals.md, Storage rule 5), written out independently. */
function subkey(purpose: "encryption" | "lookup") {
  const master = Buffer.from(TEST_WALLET_ENCRYPTION_KEY, "base64");
  return Buffer.from(
    hkdfSync("sha256", master, Buffer.alloc(0), `bench-wallet-${purpose}`, 32)
  );
}

describe("wallet-crypto.ts (phase 1's, unchanged)", () => {
  test("a sealed wallet opens again for the same X account", () => {
    const sealed = sealWallet("x_1", details);
    expect(sealed.walletCiphertext.startsWith("v1.")).toBe(true);
    expect(sealed.walletCiphertext.split(".")).toHaveLength(4);
    expect(openWallet("x_1", sealed.walletCiphertext)).toEqual(details);
  });

  test("the ciphertext only opens with its own X account id", () => {
    const sealed = sealWallet("x_1", details);
    expect(() => openWallet("x_2", sealed.walletCiphertext)).toThrow();
  });

  test("a changed ciphertext doesn't open", () => {
    const sealed = sealWallet("x_1", details);
    const [version, iv, tag, body] = sealed.walletCiphertext.split(".");
    const flipped = body[0] === "A" ? `B${body.slice(1)}` : `A${body.slice(1)}`;
    expect(() =>
      openWallet("x_1", [version, iv, tag, flipped].join("."))
    ).toThrow();
  });

  test("encrypting twice differs, but the lookup hash stays the same", () => {
    const first = sealWallet("x_1", details);
    const second = sealWallet("x_1", details);
    expect(first.walletCiphertext).not.toBe(second.walletCiphertext);
    expect(first.walletLookupHash).toBe(second.walletLookupHash);
    expect(first.walletLookupHash).toBe(
      walletLookupHash(details.walletAddress)
    );
  });

  test("keeps the documented labels and binding, so existing wallets stay readable", () => {
    // A ciphertext made outside wallet-crypto.ts, exactly as documented.
    const iv = randomBytes(12);
    const cipher = createCipheriv(
      "aes-256-gcm",
      subkey("encryption"),
      iv
    ).setAAD(Buffer.from("wallet:x_9"));
    const body = Buffer.concat([
      cipher.update(JSON.stringify(details), "utf8"),
      cipher.final(),
    ]);
    const ciphertext = [
      "v1",
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      body.toString("base64url"),
    ].join(".");
    expect(openWallet("x_9", ciphertext)).toEqual(details);

    const lookup = createHmac("sha256", subkey("lookup"))
      .update(details.walletAddress)
      .digest("base64url");
    expect(walletLookupHash(details.walletAddress)).toBe(lookup);
  });
});
