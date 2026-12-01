/**
 * What scripts/upload-token-image.ts does once the image, the key and the
 * upload worker are checked: the upload, unless it was made earlier, and
 * the read-back from the gateway (docs/creator-withdrawal-model.md, Token
 * metadata).
 *
 * An upload to Arweave is for good, and a fresh one can take minutes to
 * appear at arweave.net: on 2026-12-01 the final image's upload was taken at
 * once and the read-back ran out, and its address had to be worked out
 * again from the signature. So the script has the storage tell it the URI
 * the moment the file is taken (`onUploaded`), a read-back that fails here
 * names the URI it read, and `storedAt` takes an upload made earlier and
 * only reads it back: an image is never uploaded a second time for want of
 * its address.
 */
import { createHash } from "node:crypto";
import {
  PermanentStorageError,
  verifyTokenImage,
  type PermanentStorage,
  type VerifyOptions,
} from "../../app/lib/server/permanent-storage";
import {
  isPermanentMetadataUri,
  type TokenImage,
} from "../../app/lib/server/token-metadata";

/**
 * How long the gateway may take to serve a fresh upload: as long as a
 * token's own file may (docs/creator-withdrawal-model.md, Token metadata,
 * `uri`).
 */
export const IMAGE_READ_BACK: VerifyOptions = {
  timeoutMs: 15 * 60_000,
  intervalMs: 5_000,
};

/**
 * The image is stored at `uri`, and the gateway didn't serve it in time or
 * served other bytes. `kind` is the storage's own word for it (`timeout`,
 * `mismatch`, …).
 */
export class TokenImageNotReadBackError extends Error {
  readonly uri: string;
  readonly kind: string;

  constructor(uri: string, cause: unknown) {
    const kind = cause instanceof PermanentStorageError ? cause.kind : "error";
    super(
      `${kind}: ${cause instanceof Error ? cause.message : "the read-back failed"}`,
      { cause }
    );
    this.name = "TokenImageNotReadBackError";
    this.uri = uri;
    this.kind = kind;
  }
}

/**
 * Stores `image.bytes` for good, unless `image.storedAt` names an upload made
 * earlier, and reads the file back until the gateway serves exactly these
 * bytes. Returns what to pin in app/lib/server/token-metadata.ts.
 *
 * - `readBack` changes how long the gateway gets (`IMAGE_READ_BACK` where it
 *   says nothing); tests give it a clock.
 * - A read-back that fails here throws a `TokenImageNotReadBackError`, which
 *   carries the URI. What the storage's own `upload` throws is passed on as
 *   it is: a refusal, after which nothing is stored, or, from a storage that
 *   reads back itself (Turbo's), a read-back that failed after the file was
 *   taken, which is why the script listens to `onUploaded`.
 */
export async function storeTokenImage(
  storage: PermanentStorage,
  image: { bytes: Uint8Array; contentType: string; storedAt?: string },
  options: { readBack?: VerifyOptions } = {}
): Promise<TokenImage> {
  const sha256 = createHash("sha256").update(image.bytes).digest("hex");
  let uri = image.storedAt;
  if (uri === undefined) {
    ({ uri } = await storage.upload(image.bytes, image.contentType));
  } else if (!isPermanentMetadataUri(uri)) {
    throw new PermanentStorageError(
      "bad-uri",
      "What was given as the earlier upload isn't a permanent Arweave URI"
    );
  }
  try {
    await verifyTokenImage(
      storage,
      { uri, sha256 },
      { ...IMAGE_READ_BACK, ...options.readBack }
    );
  } catch (cause) {
    throw new TokenImageNotReadBackError(uri, cause);
  }
  return { uri, sha256 };
}
