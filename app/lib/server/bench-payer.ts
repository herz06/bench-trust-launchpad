import "server-only";
import { readFile } from "node:fs/promises";
import {
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  signBytes,
  type Address,
  type SignatureBytes,
} from "@solana/kit";
import { serverEnv } from "./env";

/**
 * Bench's payer: pays the fees and rent of members' transactions, so nobody
 * needs SOL. For local and devnet it's a Solana CLI keypair file outside git
 * (BENCH_PAYER_KEYPAIR_PATH; `*-keypair.json` and anchor/keys/ are gitignored).
 * Where production keeps this key is decided before mainnet.
 */
export type MessageSigner = {
  address: Address;
  /** Ed25519 signature over a transaction's message bytes. */
  sign(message: Uint8Array): Promise<SignatureBytes>;
};

/** Reads a keypair file (a JSON array of 64 bytes); the private key stays non-extractable. */
export async function loadKeypairFile(path: string): Promise<MessageSigner> {
  const bytes = Uint8Array.from(
    JSON.parse(await readFile(path, "utf8")) as number[]
  );
  if (bytes.length !== 64) throw new Error("A keypair file holds 64 bytes");
  const keyPair = await createKeyPairFromBytes(bytes);
  bytes.fill(0);
  const address = await getAddressFromPublicKey(keyPair.publicKey);
  return { address, sign: (message) => signBytes(keyPair.privateKey, message) };
}

let payer: Promise<MessageSigner> | undefined;

/** Bench's payer, loaded once. */
export function benchPayer(): Promise<MessageSigner> {
  const path = serverEnv.BENCH_PAYER_KEYPAIR_PATH;
  if (!path)
    return Promise.reject(new Error("BENCH_PAYER_KEYPAIR_PATH is not set"));
  payer ??= loadKeypairFile(path).catch((error: unknown) => {
    payer = undefined; // a fixed file can be loaded on the next request
    throw error;
  });
  return payer;
}
