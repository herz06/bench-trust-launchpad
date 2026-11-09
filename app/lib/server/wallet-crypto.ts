import "server-only";

import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { serverEnv } from "./env";

/**
 * Encrypts wallet details (AES-256-GCM) so the database alone can't link a person
 * to a wallet. The key lives outside the database, in WALLET_ENCRYPTION_KEY.
 * Losing it doesn't lose wallets: they stay in Turnkey and are found again at sign-in.
 */

export type WalletDetails = {
  turnkeySubOrganizationId: string;
  turnkeyWalletId: string;
  walletAddress: string;
};

export type SealedWallet = { walletCiphertext: string; walletLookupHash: string };

const VERSION = "v1";

function masterKey() {
  if (serverEnv.WALLET_ENCRYPTION_KEY) return Buffer.from(serverEnv.WALLET_ENCRYPTION_KEY, "base64");
  // Only reachable with dev mocks: env.ts requires the key everywhere else.
  if (serverEnv.DEV_MOCKS) return createHash("sha256").update("bench-dev-only-wallet-key").digest();
  throw new Error("WALLET_ENCRYPTION_KEY is not set");
}

function subkey(purpose: string) {
  return Buffer.from(hkdfSync("sha256", masterKey(), Buffer.alloc(0), `bench-wallet-${purpose}`, 32));
}

/** Ties the ciphertext to its owner, so it can't be copied onto another member's row. */
function context(xUserId: string) {
  return Buffer.from(`wallet:${xUserId}`);
}

export function walletLookupHash(walletAddress: string) {
  return createHmac("sha256", subkey("lookup")).update(walletAddress).digest("base64url");
}

export function sealWallet(xUserId: string, wallet: WalletDetails): SealedWallet {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey("encryption"), iv).setAAD(context(xUserId));
  const body = Buffer.concat([cipher.update(JSON.stringify(wallet), "utf8"), cipher.final()]);
  return {
    walletCiphertext: [VERSION, iv, cipher.getAuthTag(), body]
      .map((part) => (typeof part === "string" ? part : part.toString("base64url")))
      .join("."),
    walletLookupHash: walletLookupHash(wallet.walletAddress),
  };
}

/** Throws if the ciphertext was changed, belongs to someone else or used another key. */
export function openWallet(xUserId: string, walletCiphertext: string): WalletDetails {
  const [version, iv, tag, body] = walletCiphertext.split(".");
  if (version !== VERSION || !iv || !tag || !body) throw new Error("Invalid wallet ciphertext");
  const decipher = createDecipheriv("aes-256-gcm", subkey("encryption"), Buffer.from(iv, "base64url"))
    .setAAD(context(xUserId))
    .setAuthTag(Buffer.from(tag, "base64url"));
  const plain = Buffer.concat([decipher.update(Buffer.from(body, "base64url")), decipher.final()]);
  return JSON.parse(plain.toString("utf8")) as WalletDetails;
}
