import "server-only";
import { createHash } from "node:crypto";
import {
  MAX_READ_BYTES,
  PermanentStorageError,
  type PermanentStorage,
} from "./permanent-storage";
import { arweaveIdOf, arweaveUri, FAKE_STORAGE_IMAGE } from "./token-metadata";

/**
 * The fake permanent storage, for tests, Surfpool and rehearsals on a devnet
 * fork (this file is `*.dev.ts`). It stands in for Arweave through Turbo
 * (permanent-storage.ts) wherever nothing should go onto the real Arweave,
 * where every upload stays public for good:
 *
 * - Files live in memory, in one process. A file's id is the base64url
 *   SHA-256 of its bytes: 43 characters, the form of an Arweave id that the
 *   program accepts, and the same for the same bytes in every run. Nothing is
 *   stored under these ids on the real Arweave, so wallets and explorers show
 *   no metadata for tokens made with them.
 * - It always serves the placeholder image at `FAKE_STORAGE_IMAGE.uri`, as if
 *   it had been uploaded beforehand.
 * - Tests can make it fail, slow or wrong (`faults`).
 *
 * Refused in production, and scripts/check-production-build.mjs fails a
 * production build that contains it. It can't make a mainnet token either:
 * `requireTokenImage("mainnet", "fake")` throws.
 */

/** The marker scripts/check-production-build.mjs looks for: a production build must never contain the fake. */
export const FAKE_STORAGE_KEY = "bench-fake-storage-v1";

function assertFake() {
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      `The fake permanent storage (${FAKE_STORAGE_KEY}) is refused in production`
    );
  }
}

/**
 * assets/token-image-placeholder.png, which the fake serves at
 * `FAKE_STORAGE_IMAGE.uri`. A test checks it matches the file and the pinned
 * SHA-256.
 */
const PLACEHOLDER_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAQAAAAEACAIAAADTED8xAAAB+UlEQVR42u3TMQ0AAAzDsEIv9N7DMBtCpKTwWCTAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAYAA4ABwABgADAAGAAMAAbAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAwABgADgAHAAGAAMAAYAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGAAOAAcAAYAAwABgADAAGgGs8MBaBo6VkSAAAAABJRU5ErkJggg==";

/** The fake's id for `bytes`: their SHA-256, base64url. */
export function fakeStorageId(bytes: Uint8Array): string {
  assertFake();
  return createHash("sha256").update(bytes).digest("base64url");
}

/** What tests can make go wrong. Everything is off at first; change it at any time. */
export type FakeStorageFaults = {
  /** Uploads fail as `upload-failed`. */
  failUploads: boolean;
  /** Each new upload answers "not found" (retryable) this many times before it's readable, like a gateway that hasn't seen it yet. */
  pendingReads: number;
  /** Every read answers "not found" (retryable), the placeholder's too, as if the gateway were down. */
  unreadable: boolean;
  /** Reads serve other bytes than were stored, the placeholder's too. */
  serveWrongBytes: boolean;
};

export type FakeUpload = {
  uri: string;
  contentType: string;
  bytes: Uint8Array;
};

export type FakePermanentStorage = PermanentStorage & {
  readonly kind: "fake";
  /** Every upload so far, in order, repeats included: tests check what was uploaded, or that nothing was. */
  readonly uploads: readonly FakeUpload[];
  readonly faults: FakeStorageFaults;
};

type StoredFile = { bytes: Uint8Array; pendingReads: number };

/** A new, empty fake storage (apart from the placeholder image). */
export function createFakePermanentStorage(
  faults: Partial<FakeStorageFaults> = {}
): FakePermanentStorage {
  assertFake();
  const files = new Map<string, StoredFile>([
    [
      arweaveIdOf(FAKE_STORAGE_IMAGE.uri),
      {
        bytes: Uint8Array.from(Buffer.from(PLACEHOLDER_PNG_BASE64, "base64")),
        pendingReads: 0,
      },
    ],
  ]);
  const uploads: FakeUpload[] = [];
  const state: FakeStorageFaults = {
    failUploads: false,
    pendingReads: 0,
    unreadable: false,
    serveWrongBytes: false,
    ...faults,
  };
  return {
    kind: "fake",
    uploads,
    faults: state,
    async upload(bytes, contentType) {
      if (state.failUploads) {
        throw new PermanentStorageError(
          "upload-failed",
          "The fake storage refused the upload"
        );
      }
      if (bytes.length > MAX_READ_BYTES) {
        throw new PermanentStorageError(
          "too-large",
          "The file is larger than any token file"
        );
      }
      const copy = Uint8Array.from(bytes);
      const id = fakeStorageId(copy);
      const uri = arweaveUri(id);
      if (!files.has(id))
        files.set(id, { bytes: copy, pendingReads: state.pendingReads });
      uploads.push({ uri, contentType, bytes: Uint8Array.from(copy) });
      return { uri };
    },
    async read(uri) {
      let id: string;
      try {
        id = arweaveIdOf(uri);
      } catch {
        throw new PermanentStorageError(
          "bad-uri",
          "Not a permanent Arweave URI"
        );
      }
      const file = files.get(id);
      const notFound = () =>
        new PermanentStorageError(
          "unavailable",
          "The fake storage has no such file (yet)",
          { retryable: true }
        );
      if (!file || state.unreadable) throw notFound();
      if (file.pendingReads > 0) {
        file.pendingReads--;
        throw notFound();
      }
      const bytes = Uint8Array.from(file.bytes);
      if (state.serveWrongBytes) {
        if (bytes.length === 0) return Uint8Array.of(0);
        bytes[bytes.length - 1] ^= 0xff;
      }
      return bytes;
    },
  };
}

const globalFake = globalThis as typeof globalThis & {
  benchFakeStorage?: FakePermanentStorage;
};

/**
 * One fake storage per process (a script, or the dev server's routes), so
 * what one part uploads another can read.
 */
export function sharedFakePermanentStorage(): FakePermanentStorage {
  assertFake();
  return (globalFake.benchFakeStorage ??= createFakePermanentStorage());
}
