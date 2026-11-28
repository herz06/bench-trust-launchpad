import "server-only";
import { readFile } from "node:fs/promises";
import {
  createKeyPairFromBytes,
  getAddressFromPublicKey,
  signBytes,
  type Address,
  type SignatureBytes,
} from "@solana/kit";
import {
  fileErrorCode,
  KeypairFileError,
  keypairBytesOf,
} from "../chain/keypair-bytes";
import { serverEnv } from "./env";
import { guardedSigner, refuseTestKey } from "./server-keys";

/**
 * Bench's payer: pays the fees and rent of members' transactions, so nobody
 * needs SOL. Its key is a Solana CLI keypair file outside git
 * (BENCH_PAYER_KEYPAIR_PATH; `*-keypair.json` and anchor/keys/ are
 * gitignored): on local and devnet the developer's, in production a secret
 * the host holds as a file (decided 2026-11-27: the user generates the key
 * and shares only its public key; server-keys.ts says the rest).
 *
 * The key's bytes never leave this module: they are never logged, and no
 * error quotes them (`loadKeypairFile`). It signs only once the program's
 * global settings on the chain name it as Bench's payer (`benchPayer`;
 * server-keys.ts: guardedSigner).
 */
export type MessageSigner = {
  address: Address;
  /** Ed25519 signature over a transaction's message bytes. */
  sign(message: Uint8Array): Promise<SignatureBytes>;
};

/** A keypair file's bytes, read without quoting them (../chain/keypair-bytes.ts). */
export { KeypairFileError, keypairBytesOf };

/**
 * Reads a keypair file (a JSON array of 64 bytes, as the Solana CLI writes
 * it); the private key stays non-extractable. Every failure is a
 * KeypairFileError that names nothing of the file's contents.
 */
export async function loadKeypairFile(path: string): Promise<MessageSigner> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    throw new KeypairFileError(
      `The keypair file can't be read${fileErrorCode(error)}`
    );
  }
  const bytes = keypairBytesOf(text);
  let keyPair: CryptoKeyPair;
  try {
    keyPair = await createKeyPairFromBytes(bytes);
  } catch {
    throw new KeypairFileError(
      "The keypair file doesn't hold an Ed25519 key pair"
    );
  } finally {
    bytes.fill(0);
  }
  const address = await getAddressFromPublicKey(keyPair.publicKey);
  return { address, sign: (message) => signBytes(keyPair.privateKey, message) };
}

/**
 * The loaded payer, on `globalThis`: one per process however Next splits the
 * instrumentation's modules from the routes', as the approval key is
 * (approval-signer.ts; the verification round's N-25).
 */
const PAYER_KEY = Symbol.for("bench.benchPayer");
type PayerScope = { [PAYER_KEY]?: Promise<MessageSigner> };

/**
 * Bench's payer, loaded once: refused if its key's secret is public
 * (server-keys.ts: PUBLIC_TEST_KEYS). It signs only once the program's
 * global settings name it, and the approval key where this server holds one
 * (server-keys.ts: guardedSigner): until then, and while the settings can't
 * be read, each signature is refused.
 */
export function benchPayer(): Promise<MessageSigner> {
  const path = serverEnv.BENCH_PAYER_KEYPAIR_PATH;
  if (!path)
    return Promise.reject(new Error("BENCH_PAYER_KEYPAIR_PATH is not set"));
  const scope = globalThis as PayerScope;
  return (scope[PAYER_KEY] ??= loadKeypairFile(path)
    .then((loaded) =>
      guardedSigner(refuseTestKey(loaded, "Bench's payer"), "payer")
    )
    .catch((error: unknown) => {
      delete scope[PAYER_KEY]; // a fixed file can be loaded on the next request
      throw error;
    }));
}
