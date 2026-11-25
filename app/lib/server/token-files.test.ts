import "./test-env";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { PermanentStorageError } from "./permanent-storage";
import { createFakePermanentStorage } from "./permanent-storage-fake.dev";
import {
  prepareTokenFile,
  STORED_FILE_READ,
  tokenFileFor,
  type StoredTokenFile,
  type TokenFileDependencies,
  type TokenFileStore,
} from "./token-files";
import {
  buildTokenMetadataJson,
  FAKE_STORAGE_IMAGE,
  JSON_CONTENT_TYPE,
} from "./token-metadata";

const sha256 = (bytes: Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

/** token_files as a map, with the calls it got. */
function memoryStore(rows = new Map<number, StoredTokenFile>()) {
  const saves: Array<{ number: number; file: StoredTokenFile; at: Date }> = [];
  const store: TokenFileStore & {
    rows: Map<number, StoredTokenFile>;
    saves: typeof saves;
    failFind?: boolean;
    failSave?: boolean;
  } = {
    rows,
    saves,
    async find(number) {
      if (store.failFind) throw new Error("the database is down");
      const row = rows.get(number);
      return row ? { ...row } : null;
    },
    async save(number, file, at) {
      if (store.failSave) throw new Error("the database is down");
      saves.push({ number, file: { ...file }, at });
      rows.set(number, { ...file });
    },
  };
  return store;
}

const AT = new Date("2026-11-25T19:00:00Z");

function world(faults: Parameters<typeof createFakePermanentStorage>[0] = {}) {
  const storage = createFakePermanentStorage(faults);
  const files = memoryStore();
  let time = 0;
  const clock = {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
  const deps: TokenFileDependencies = {
    storage,
    image: FAKE_STORAGE_IMAGE,
    files,
    uploadVerify: { sleep: clock.sleep, now: clock.now },
    storedRead: { ...STORED_FILE_READ, sleep: clock.sleep, now: clock.now },
    now: () => AT,
  };
  return { storage, files, deps, elapsed: () => time };
}

const fileOf = (number: number) =>
  buildTokenMetadataJson(number, FAKE_STORAGE_IMAGE.uri);

describe("uploading a number's file ahead", () => {
  test("uploads the exact file once and keeps its link, its hash and its storage", async () => {
    const w = world();
    expect(await prepareTokenFile(55, w.deps)).toBe("uploaded");
    expect(w.storage.uploads).toHaveLength(1);
    expect(w.storage.uploads[0].contentType).toBe(JSON_CONTENT_TYPE);
    expect(w.storage.uploads[0].bytes).toEqual(fileOf(55));
    expect(w.files.saves).toEqual([
      {
        number: 55,
        file: {
          uri: w.storage.uploads[0].uri,
          contentSha256: sha256(fileOf(55)),
          storageKind: "fake",
        },
        at: AT,
      },
    ]);
  });

  test("a file kept already isn't uploaded again", async () => {
    const w = world();
    await prepareTokenFile(55, w.deps);
    expect(await prepareTokenFile(55, w.deps)).toBe("already-stored");
    expect(w.storage.uploads).toHaveLength(1);
    expect(w.files.saves).toHaveLength(1);
  });

  test("a kept file for another image, or on another storage, is replaced", async () => {
    const w = world();
    w.files.rows.set(55, {
      uri: `https://arweave.net/${"b".repeat(43)}`,
      contentSha256: sha256(new TextEncoder().encode("the old image's file")),
      storageKind: "fake",
    });
    expect(await prepareTokenFile(55, w.deps)).toBe("uploaded");
    w.files.rows.set(56, {
      uri: `https://arweave.net/${"c".repeat(43)}`,
      contentSha256: sha256(fileOf(56)),
      storageKind: "arweave",
    });
    expect(await prepareTokenFile(56, w.deps)).toBe("uploaded");
    expect(w.storage.uploads.map((upload) => upload.bytes)).toEqual([
      fileOf(55),
      fileOf(56),
    ]);
    expect(w.files.rows.get(56)?.storageKind).toBe("fake");
  });

  test("a database that can't be read counts as no file kept", async () => {
    const w = world();
    w.files.failFind = true;
    expect(await prepareTokenFile(55, w.deps)).toBe("uploaded");
  });

  test("an upload that fails keeps nothing, and says so", async () => {
    const w = world({ failUploads: true });
    const error = await prepareTokenFile(55, w.deps).catch((e) => e);
    expect(error).toBeInstanceOf(PermanentStorageError);
    expect(w.files.saves).toEqual([]);
  });

  test("an upload that doesn't read back exactly keeps nothing", async () => {
    const w = world({ serveWrongBytes: true });
    const error = await prepareTokenFile(55, w.deps).catch((e) => e);
    expect((error as PermanentStorageError).kind).toBe("mismatch");
    expect(w.files.saves).toEqual([]);
  });

  test("only numbers the program takes", async () => {
    const w = world();
    for (const number of [0, -1, 1.5, 100_000_000])
      await expect(prepareTokenFile(number, w.deps)).rejects.toThrow();
    expect(w.storage.uploads).toEqual([]);
  });
});

describe("the opener's link for a number", () => {
  test("a file kept ahead that reads back exactly: its link at once, nothing uploaded", async () => {
    const w = world();
    await prepareTokenFile(55, w.deps);
    const kept = w.files.rows.get(55)!.uri;
    expect(await tokenFileFor(55, w.deps)).toEqual({ uri: kept, ahead: true });
    expect(w.storage.uploads).toHaveLength(1);
    expect(w.elapsed()).toBe(0);
  });

  test("no file kept: a new upload, read back, and its link kept for a retry", async () => {
    const w = world();
    const { uri, ahead } = await tokenFileFor(55, w.deps);
    expect(ahead).toBe(false);
    expect(w.storage.uploads.map((upload) => upload.uri)).toEqual([uri]);
    expect(w.files.rows.get(55)).toEqual({
      uri,
      contentSha256: sha256(fileOf(55)),
      storageKind: "fake",
    });
  });

  test("a kept link that serves another file is never used: a new upload takes its place", async () => {
    const w = world();
    await prepareTokenFile(56, w.deps);
    // Number 55's row, with 55's hash, but the link of 56's file.
    w.files.rows.set(55, {
      uri: w.files.rows.get(56)!.uri,
      contentSha256: sha256(fileOf(55)),
      storageKind: "fake",
    });
    const { uri, ahead } = await tokenFileFor(55, w.deps);
    expect(ahead).toBe(false);
    expect(uri).not.toBe(w.files.rows.get(56)!.uri);
    expect(w.storage.uploads.at(-1)!.bytes).toEqual(fileOf(55));
    expect(w.files.rows.get(55)!.uri).toBe(uri);
  });

  test("a kept link that isn't served within the stored read's time: a new upload", async () => {
    const w = world();
    // A row whose file the storage doesn't have (a fake storage restarted, a gateway that lost it).
    w.files.rows.set(55, {
      uri: `https://arweave.net/${"d".repeat(43)}`,
      contentSha256: sha256(fileOf(55)),
      storageKind: "fake",
    });
    const { ahead } = await tokenFileFor(55, w.deps);
    expect(ahead).toBe(false);
    // It waited the stored read's time, not the upload's minutes.
    expect(w.elapsed()).toBe(STORED_FILE_READ.timeoutMs!);
    expect(w.storage.uploads).toHaveLength(1);
  });

  test("a kept file still on its way is waited for within the stored read's time", async () => {
    const w = world();
    await prepareTokenFile(55, w.deps);
    // The gateway answers "not yet" twice more before it serves the kept file again.
    const id = w.files.rows.get(55)!.uri;
    const read = w.storage.read.bind(w.storage);
    let misses = 2;
    w.storage.read = async (uri) => {
      if (uri === id && misses-- > 0)
        throw new PermanentStorageError("unavailable", "not yet", {
          retryable: true,
        });
      return read(uri);
    };
    expect(await tokenFileFor(55, w.deps)).toEqual({ uri: id, ahead: true });
    expect(w.storage.uploads).toHaveLength(1);
    expect(w.elapsed()).toBe(2 * STORED_FILE_READ.intervalMs!);
  });

  test("a kept row with a link the program wouldn't take is passed over", async () => {
    const w = world();
    w.files.rows.set(55, {
      uri: `https://bench.markets/${"e".repeat(43)}`,
      contentSha256: sha256(fileOf(55)),
      storageKind: "fake",
    });
    expect((await tokenFileFor(55, w.deps)).ahead).toBe(false);
  });

  test("a kept row from the other storage is passed over", async () => {
    const w = world();
    await prepareTokenFile(55, w.deps);
    w.files.rows.set(55, { ...w.files.rows.get(55)!, storageKind: "arweave" });
    expect((await tokenFileFor(55, w.deps)).ahead).toBe(false);
  });

  test("a database that can't be read or written doesn't stop the opening: a new upload", async () => {
    const w = world();
    w.files.failFind = true;
    w.files.failSave = true;
    const { uri, ahead } = await tokenFileFor(55, w.deps);
    expect(ahead).toBe(false);
    expect(uri).toBe(w.storage.uploads[0].uri);
  });

  test("an upload that fails throws, as the opener's upload always did", async () => {
    const w = world({ failUploads: true });
    await expect(tokenFileFor(55, w.deps)).rejects.toBeInstanceOf(
      PermanentStorageError
    );
  });
});
