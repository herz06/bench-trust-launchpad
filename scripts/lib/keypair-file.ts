/**
 * A keypair file an admin script is given (the admin's, bench_payer's, the
 * Jito test key), read without quoting its bytes in any error
 * (app/lib/chain/keypair-bytes.ts; the second review's H-26 and T19).
 */
import { readFileSync } from "node:fs";
import {
  fileErrorCode,
  KeypairFileError,
  keypairBytesOf,
} from "../../app/lib/chain/keypair-bytes";

/** The 64 bytes of the keypair file at `path`; a KeypairFileError, quoting nothing of it, otherwise. */
export function readKeypairFileBytes(path: string): Uint8Array {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new KeypairFileError(
      `The keypair file can't be read${fileErrorCode(error)}`
    );
  }
  return keypairBytesOf(text);
}
