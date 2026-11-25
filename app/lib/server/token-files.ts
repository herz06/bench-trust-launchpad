import "server-only";
import { createHash } from "node:crypto";
import {
  readWhenAvailable,
  uploadAndVerify,
  type PermanentStorage,
  type VerifyOptions,
} from "./permanent-storage";
import {
  assertTokenNumber,
  buildTokenMetadataJson,
  isPermanentMetadataUri,
  JSON_CONTENT_TYPE,
  type TokenImage,
  type TokenStorageKind,
} from "./token-metadata";

/**
 * Each token number's metadata file, uploaded ahead of its token
 * (docs/creator-withdrawal-model.md, Token metadata; docs/connections-and-
 * approvals.md §4), so that a token opens at its first connection in
 * seconds, not after the minutes arweave.net takes to serve a new file.
 *
 * - The file holds the number alone (name, symbol, description and the
 *   shared image: token-metadata.ts), and a member's number is fixed when
 *   their row is made, so the file can go up long before the token: when the
 *   member finishes signing up (onboarding-runtime.ts), or by the go-live
 *   job's `--prepare-files` (open-tokens-job.ts). Uploads are free (Turbo
 *   takes files under 105 KiB for nothing); the token, and what it costs,
 *   still comes only with a connection.
 * - `token_files` keeps each number's link (migration 0015). A row is a hint
 *   and never trusted: the opener reads the file back from the gateway now
 *   and compares it byte for byte with the file it builds itself, before any
 *   token links it (`tokenFileFor`). A row that doesn't serve exactly that
 *   file is passed over for a new upload, as if there were none.
 * - Nothing here logs. Errors name no URI.
 */

/** A number's file as `token_files` keeps it. */
export type StoredTokenFile = {
  uri: string;
  /** SHA-256 of the file's bytes, hex. */
  contentSha256: string;
  storageKind: TokenStorageKind;
};

/** Where links are kept: the database (token-members.ts: `databaseTokenFiles`), or a test's map. */
export type TokenFileStore = {
  /** The number's file, or null. */
  find(number: number): Promise<StoredTokenFile | null>;
  /** Stores the number's file, in the place of any earlier one. */
  save(number: number, file: StoredTokenFile, uploadedAt: Date): Promise<void>;
};

/**
 * A file stored ahead was served when it was stored (Turbo's upload returns
 * only once the gateway serves it): if it doesn't read back within this, the
 * opener uploads a new one, as without it.
 */
export const STORED_FILE_READ: VerifyOptions = {
  timeoutMs: 10_000,
  intervalMs: 2_000,
};

export type TokenFileDependencies = {
  storage: PermanentStorage;
  image: TokenImage;
  files: TokenFileStore;
  /** How long a new upload may take to be served (token-opening-runtime.ts: UPLOAD_READ_BACK). */
  uploadVerify?: VerifyOptions;
  /** How long a stored file may take to read back (default STORED_FILE_READ). */
  storedRead?: VerifyOptions;
  now?: () => Date;
};

const sha256Hex = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && Buffer.from(a).equals(Buffer.from(b));

/** The number's file as it must be now: its bytes and their hash. */
function expectedFile(number: number, image: TokenImage) {
  assertTokenNumber(number);
  const bytes = buildTokenMetadataJson(number, image.uri);
  return { bytes, sha256: sha256Hex(bytes) };
}

/** Whether a stored row is for this file, on this storage, with a link the program takes. */
function storedFor(
  stored: StoredTokenFile | null,
  expected: { sha256: string },
  kind: TokenStorageKind
): stored is StoredTokenFile {
  return (
    stored !== null &&
    stored.contentSha256 === expected.sha256 &&
    stored.storageKind === kind &&
    isPermanentMetadataUri(stored.uri)
  );
}

/** A lookup that fails is no stored file: the database is only a hint here. */
async function findQuietly(
  files: TokenFileStore,
  number: number
): Promise<StoredTokenFile | null> {
  try {
    return await files.find(number);
  } catch {
    return null;
  }
}

export type PrepareOutcome = "uploaded" | "already-stored";

/**
 * Uploads `number`'s file ahead of its token and keeps its link, unless the
 * link of exactly this file, on this storage, is kept already. Sends nothing
 * on-chain. The upload is read back from the gateway and compared before its
 * link is kept (`uploadAndVerify`; Turbo's upload itself waits until
 * arweave.net serves the file, up to `uploadVerify`), so this can take
 * minutes: callers run it in the background.
 */
export async function prepareTokenFile(
  number: number,
  deps: TokenFileDependencies
): Promise<PrepareOutcome> {
  const expected = expectedFile(number, deps.image);
  if (
    storedFor(
      await findQuietly(deps.files, number),
      expected,
      deps.storage.kind
    )
  )
    return "already-stored";
  const { uri } = await uploadAndVerify(
    deps.storage,
    expected.bytes,
    JSON_CONTENT_TYPE,
    deps.uploadVerify
  );
  await deps.files.save(
    number,
    { uri, contentSha256: expected.sha256, storageKind: deps.storage.kind },
    (deps.now ?? (() => new Date()))()
  );
  return "uploaded";
}

/**
 * The link the opener passes to `create_token` for `number` (token-opening.ts,
 * step 5), read back from the gateway byte for byte now: the file stored ahead
 * when it serves exactly the file this number needs, else a new upload, whose
 * link is then kept for a retry. Throws as `uploadAndVerify` does.
 */
export async function tokenFileFor(
  number: number,
  deps: TokenFileDependencies
): Promise<{ uri: string; ahead: boolean }> {
  const expected = expectedFile(number, deps.image);
  const stored = await findQuietly(deps.files, number);
  if (storedFor(stored, expected, deps.storage.kind)) {
    try {
      const served = await readWhenAvailable(
        deps.storage,
        stored.uri,
        deps.storedRead ?? STORED_FILE_READ
      );
      if (sameBytes(served, expected.bytes))
        return { uri: stored.uri, ahead: true };
    } catch {
      // Not readable now: a new upload, as without it.
    }
  }
  const { uri } = await uploadAndVerify(
    deps.storage,
    expected.bytes,
    JSON_CONTENT_TYPE,
    deps.uploadVerify
  );
  try {
    await deps.files.save(
      number,
      { uri, contentSha256: expected.sha256, storageKind: deps.storage.kind },
      (deps.now ?? (() => new Date()))()
    );
  } catch {
    // The link is verified; not keeping it only costs a retry an upload.
  }
  return { uri, ahead: false };
}
