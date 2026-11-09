import "server-only";
import { createHmac } from "node:crypto";
import {
  createKeyPairFromPrivateKeyBytes,
  getAddressFromPublicKey,
  signBytes,
  type Address,
  type ReadonlyUint8Array,
  type SignatureBytes,
} from "@solana/kit";
import { serverEnv } from "./env";
import { sealWallet, type SealedWallet } from "./wallet-crypto";

/**
 * Dev wallets: real Ed25519 keypairs for dev members (`dev_<handle>`), so the
 * pull-key flow can run end to end on localnet and devnet without Turnkey.
 * Only in dev builds (this file is `*.dev.ts`) and only with BENCH_DEV_MOCKS=1
 * outside production. Anyone can rebuild these keys from the X user id, so
 * they must never hold anything of value.
 */

/**
 * The HMAC key the seeds derive from. It's also the marker that
 * scripts/check-production-build.mjs looks for: a production build must never
 * contain it.
 */
export const DEV_WALLET_KEY = "bench-dev-wallet-v1";

function assertDevMocks() {
  if (process.env.NODE_ENV === "production" || !serverEnv.DEV_MOCKS) {
    throw new Error("Dev wallets need BENCH_DEV_MOCKS=1 outside production");
  }
}

/** The 32-byte Ed25519 seed of a dev member's wallet. */
export function devWalletSeed(xUserId: string): Uint8Array {
  return new Uint8Array(
    createHmac("sha256", DEV_WALLET_KEY).update(xUserId).digest()
  );
}

async function devKeyPair(xUserId: string) {
  assertDevMocks();
  return createKeyPairFromPrivateKeyBytes(devWalletSeed(xUserId));
}

export async function devWalletAddress(xUserId: string): Promise<Address> {
  return getAddressFromPublicKey((await devKeyPair(xUserId)).publicKey);
}

/** The dev member's wallet, sealed like a real one, in phase 1's dev-mock shape. */
export async function sealDevWallet(xUserId: string): Promise<SealedWallet> {
  return sealWallet(xUserId, {
    turnkeySubOrganizationId: `dev-suborg-${xUserId}`,
    turnkeyWalletId: `dev-wallet-${xUserId}`,
    walletAddress: await devWalletAddress(xUserId),
  });
}

/** The dev member's signature over a transaction's message bytes. */
export async function devSign(
  xUserId: string,
  message: ReadonlyUint8Array
): Promise<SignatureBytes> {
  return signBytes((await devKeyPair(xUserId)).privateKey, message);
}
