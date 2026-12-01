/**
 * Uploads a token image to Arweave through Turbo, once per image, and prints
 * the URI and SHA-256 to pin in app/lib/server/token-metadata.ts
 * (docs/creator-withdrawal-model.md, Token creation). By default it uploads
 * the placeholder, assets/token-image-placeholder.png; the final image is
 * assets/token-image.png. Each must have the SHA-256 pinned for it
 * (PLACEHOLDER_IMAGE_SHA256, TOKEN_IMAGE_SHA256).
 *
 *   node --conditions=react-server --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./scripts/resolve-ts.mjs scripts/upload-token-image.ts --keypair <uploader-keypair.json> [--file <image>] [--upload | --verify <uri>]
 *
 * - Without --upload it only checks the image, the key and the upload worker
 *   (offline: the sandboxed worker derives the uploader's address), and says
 *   what it would upload. Uploads are permanent and public.
 * - With --upload it says the upload's URI as soon as Turbo has taken the
 *   file, then reads it back from arweave.net, which can take minutes for a
 *   fresh upload: up to 15 here. If the read-back runs out, the image is
 *   stored all the same: --verify <uri> in the place of --upload reads it
 *   back later and uploads nothing. (On 2026-12-01 the final image's upload
 *   ran out after the storage's own 60 seconds, before this script said any
 *   URI: hence both.)
 * - Turbo uploads files under 105 KiB free. This refuses larger images, so the
 *   uploader key needs no credits.
 * - The keypair is the environment's dedicated uploader key
 *   (METADATA_UPLOADER_KEYPAIR_PATH, the default), never bench_payer's. It is
 *   read, never printed. Its address is printed: it signs the upload, publicly,
 *   on Arweave.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import {
  createTurboStorage,
  PermanentStorageError,
  type TurboStorage,
} from "../app/lib/server/permanent-storage";
import {
  ARWEAVE_GATEWAY,
  PLACEHOLDER_IMAGE_SHA256,
  TOKEN_IMAGE_SHA256,
} from "../app/lib/server/token-metadata";
import {
  IMAGE_READ_BACK,
  storeTokenImage,
  TokenImageNotReadBackError,
} from "./lib/token-image-upload";

const PLACEHOLDER_PATH = "assets/token-image-placeholder.png";
const TOKEN_IMAGE_PATH = "assets/token-image.png";
/** The repository's two images, each with the SHA-256 pinned for it in token-metadata.ts. */
const PINNED_SHA256: Record<string, string> = {
  [resolve(PLACEHOLDER_PATH)]: PLACEHOLDER_IMAGE_SHA256,
  [resolve(TOKEN_IMAGE_PATH)]: TOKEN_IMAGE_SHA256,
};
/** Turbo's free tier counts the signature and tags too; this keeps a margin below 105 KiB. */
const MAX_FREE_BYTES = 100 * 1024;
const CONTENT_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const USAGE =
  "usage: node --conditions=react-server --import ./scripts/resolve-ts.mjs scripts/upload-token-image.ts --keypair <uploader-keypair.json> [--file <image>] [--upload | --verify <uri>]";

function fail(message: string): never {
  console.error(`[upload-token-image] ${message}`);
  process.exit(1);
}

let keypairPath = process.env.METADATA_UPLOADER_KEYPAIR_PATH;
let file = PLACEHOLDER_PATH;
let upload = false;
/** An upload made earlier, to read back with nothing uploaded (--verify). */
let storedAt: string | undefined;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--keypair" && args[i + 1]) keypairPath = args[++i];
  else if (arg === "--file" && args[i + 1]) file = args[++i];
  else if (arg === "--upload") upload = true;
  else if (arg === "--verify" && args[i + 1]) storedAt = args[++i];
  else fail(USAGE);
}
if (!keypairPath || (upload && storedAt !== undefined)) fail(USAGE);

const contentType = CONTENT_TYPES[extname(file).toLowerCase()];
if (!contentType) fail("The image must be a .png, .jpg, .webp or .gif file");

let bytes: Uint8Array;
try {
  bytes = new Uint8Array(await readFile(file));
} catch {
  fail(`Can't read ${file}`);
}
if (bytes.length > MAX_FREE_BYTES) {
  fail(
    `The image has ${bytes.length} bytes; Bench's uploads stay under ${MAX_FREE_BYTES} bytes, which Turbo takes free`
  );
}
const sha256 = createHash("sha256").update(bytes).digest("hex");
const pinned = PINNED_SHA256[resolve(file)];
if (pinned !== undefined && sha256 !== pinned) {
  fail(
    "The image's SHA-256 doesn't match the one pinned for it in token-metadata.ts; pin the file you mean to upload first"
  );
}

let storage: TurboStorage;
/** Where this run's upload is, once Turbo has taken it: said at once, and kept for a read-back that fails. */
let uploadedAt: string | undefined;
try {
  storage = await createTurboStorage({
    uploaderKeypairPath: keypairPath,
    // The storage reads an upload back itself before it returns: as long for that.
    verify: IMAGE_READ_BACK,
    onUploaded: (uri) => {
      uploadedAt = uri;
      console.log(
        `[upload-token-image] uploaded as ${uri}: stored for good, whatever follows`
      );
    },
  });
} catch (error) {
  fail(error instanceof Error ? error.message : "Can't read the uploader key");
}

console.log(
  `[upload-token-image] ${file}: ${bytes.length} bytes, ${contentType}, SHA-256 ${sha256}`
);
console.log(`[upload-token-image] uploader ${storage.uploader}`);
try {
  await storage.selfCheck();
} catch (error) {
  fail(
    `The upload worker's self-check failed: ${error instanceof Error ? error.message : "no answer"}`
  );
}
console.log(
  "[upload-token-image] the upload worker runs in its sandbox and signs as the uploader"
);
if (!upload && storedAt === undefined) {
  console.log(
    "[upload-token-image] checked only: add --upload to store it on Arweave, permanently and publicly"
  );
  process.exit(0);
}

console.log(
  `[upload-token-image] ${ARWEAVE_GATEWAY} gets up to 15 minutes to serve it`
);
try {
  const image = await storeTokenImage(storage, {
    bytes,
    contentType,
    storedAt,
  });
  console.log(
    `[upload-token-image] read back from ${image.uri}: it serves this image`
  );
  console.log("Pin it in app/lib/server/token-metadata.ts:");
  console.log(`  { uri: "${image.uri}", sha256: "${image.sha256}" }`);
} catch (error) {
  const notReadBack = error instanceof TokenImageNotReadBackError;
  const why = notReadBack
    ? error.message
    : error instanceof PermanentStorageError
      ? `${error.kind}: ${error.message}`
      : error instanceof Error
        ? error.message
        : "The upload failed";
  const kind =
    notReadBack || error instanceof PermanentStorageError ? error.kind : null;
  // Where the image is, if it is anywhere: this run's upload, or the one --verify named.
  const at = uploadedAt ?? (notReadBack ? error.uri : undefined);
  if (at === undefined) fail(why);
  if (kind === "mismatch") fail(`${why}: what ${at} serves isn't this image`);
  fail(
    uploadedAt !== undefined
      ? `${why}. The image is stored at ${at} for good: don't upload it again. Run this with --verify ${at} in the place of --upload once ${ARWEAVE_GATEWAY} serves it`
      : `${why}: ${at} doesn't serve this image (yet). Nothing was uploaded; run this again later`
  );
}
