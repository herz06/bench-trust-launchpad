/**
 * A Solana CLI keypair file's bytes, read without ever quoting them (the
 * second review's H-26 and T19): the server's key loaders
 * (app/lib/server/bench-payer.ts) and the admin scripts (scripts/lib/
 * keypair-file.ts) share it. No server-only code.
 *
 * Node's own JSON.parse error quotes the text around the first character
 * it can't read, up to ten characters on each side and the whole text where
 * it is short (Node 24.22, checked 2026-11-27: `Unexpected token '﻿',
 * "﻿[174,47,1"... is not valid JSON` for a file saved with a byte-order
 * mark). For a keypair file that is the start of the secret, so its message
 * is never passed on: every refusal here is a fixed one.
 */

/** Why a keypair file didn't load: a fixed message, naming nothing of the file's contents. */
export class KeypairFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeypairFileError";
  }
}

const NOT_A_KEYPAIR = "The keypair file isn't a JSON array of 64 bytes";

/**
 * The bytes of a keypair file's text: a JSON array of 64 whole numbers from
 * 0 to 255, as the Solana CLI writes it (the secret seed, then the public
 * key). Throws KeypairFileError, quoting nothing.
 */
export function keypairBytesOf(text: string): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new KeypairFileError(NOT_A_KEYPAIR);
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 64 ||
    !parsed.every(
      (value) => Number.isInteger(value) && value >= 0 && value <= 255
    )
  )
    throw new KeypairFileError(NOT_A_KEYPAIR);
  return Uint8Array.from(parsed as number[]);
}

/** The error code of a file that can't be read (ENOENT, EACCES), as a suffix; nothing else of the error. */
export function fileErrorCode(error: unknown): string {
  return typeof error === "object" &&
    error !== null &&
    "code" in error &&
    typeof error.code === "string"
    ? ` (${error.code})`
    : "";
}
