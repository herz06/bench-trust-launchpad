/**
 * Uploads a token image to Arweave through Turbo, once per image, and prints
 * the URI and SHA-256 to pin in app/lib/server/token-metadata.ts
 * (docs/creator-withdrawal-model.md, Token creation). By default it uploads
 * the placeholder, assets/token-image-placeholder.png, whose SHA-256 must
 * match the pinned PLACEHOLDER_IMAGE_SHA256.
 *
 *   node --conditions=react-server --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --import ./scripts/resolve-ts.mjs scripts/upload-token-image.ts --keypair <uploader-keypair.json> [--file <image>] [--upload]
 *
 * - Without --upload it only checks the image, the key and the upload worker
 *   (offline: the sandboxed worker derives the uploader's address), and says
 *   what it would upload. Uploads are permanent and public.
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
  uploadAndVerify,
  type TurboStorage,
} from "../app/lib/server/permanent-storage";
import { PLACEHOLDER_IMAGE_SHA256 } from "../app/lib/server/token-metadata";

const PLACEHOLDER_PATH = "assets/token-image-placeholder.png";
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
  "usage: node --conditions=react-server --import ./scripts/resolve-ts.mjs scripts/upload-token-image.ts --keypair <uploader-keypair.json> [--file <image>] [--upload]";

function fail(message: string): never {
  console.error(`[upload-token-image] ${message}`);
  process.exit(1);
}

let keypairPath = process.env.METADATA_UPLOADER_KEYPAIR_PATH;
let file = PLACEHOLDER_PATH;
let upload = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--keypair" && args[i + 1]) keypairPath = args[++i];
  else if (arg === "--file" && args[i + 1]) file = args[++i];
  else if (arg === "--upload") upload = true;
  else fail(USAGE);
}
if (!keypairPath) fail(USAGE);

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
if (
  resolve(file) === resolve(PLACEHOLDER_PATH) &&
  sha256 !== PLACEHOLDER_IMAGE_SHA256
) {
  fail(
    "The placeholder's SHA-256 doesn't match PLACEHOLDER_IMAGE_SHA256 in token-metadata.ts; pin the file you mean to upload first"
  );
}

let storage: TurboStorage;
try {
  storage = await createTurboStorage({ uploaderKeypairPath: keypairPath });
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
if (!upload) {
  console.log(
    "[upload-token-image] checked only: add --upload to store it on Arweave, permanently and publicly"
  );
  process.exit(0);
}

try {
  const { uri } = await uploadAndVerify(storage, bytes, contentType);
  console.log(`[upload-token-image] uploaded, and read back from ${uri}`);
  console.log("Pin it in app/lib/server/token-metadata.ts:");
  console.log(`  { uri: "${uri}", sha256: "${sha256}" }`);
} catch (error) {
  fail(
    error instanceof PermanentStorageError
      ? `${error.kind}: ${error.message}`
      : error instanceof Error
        ? error.message
        : "The upload failed"
  );
}
