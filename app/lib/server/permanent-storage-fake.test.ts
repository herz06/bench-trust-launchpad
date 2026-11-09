import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import "./test-env";
import { PermanentStorageError } from "./permanent-storage";
import {
  createFakePermanentStorage,
  FAKE_STORAGE_KEY,
  fakeStorageId,
  sharedFakePermanentStorage,
} from "./permanent-storage-fake.dev";
import {
  arweaveUri,
  buildTokenMetadataJson,
  FAKE_STORAGE_IMAGE,
  isPermanentMetadataUri,
  JSON_CONTENT_TYPE,
  PLACEHOLDER_IMAGE_SHA256,
} from "./token-metadata";

const read = (path: string) =>
  readFileSync(new URL(`../../../${path}`, import.meta.url));
const JSON_31 = buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri);
const JSON_32 = buildTokenMetadataJson(32, FAKE_STORAGE_IMAGE.uri);

async function readError(promise: Promise<unknown>) {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(PermanentStorageError);
  return error as PermanentStorageError;
}

describe("fake permanent storage", () => {
  test("serves the placeholder image, exactly the committed file, at FAKE_STORAGE_IMAGE.uri", async () => {
    const bytes = await createFakePermanentStorage().read(
      FAKE_STORAGE_IMAGE.uri
    );
    expect(
      Buffer.from(bytes).equals(read("assets/token-image-placeholder.png"))
    ).toBe(true);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      PLACEHOLDER_IMAGE_SHA256
    );
  });

  test("ids are the base64url SHA-256 of the bytes: the form the program accepts, the same in every run", async () => {
    const storage = createFakePermanentStorage();
    const { uri } = await storage.upload(JSON_31, JSON_CONTENT_TYPE);
    const id = createHash("sha256").update(JSON_31).digest("base64url");
    expect(fakeStorageId(JSON_31)).toBe(id);
    expect(uri).toBe(arweaveUri(id));
    expect(isPermanentMetadataUri(uri)).toBe(true);
    expect(
      (await createFakePermanentStorage().upload(JSON_31, JSON_CONTENT_TYPE))
        .uri
    ).toBe(uri);
    expect((await storage.upload(JSON_32, JSON_CONTENT_TYPE)).uri).not.toBe(
      uri
    );
    expect(await storage.read(uri)).toEqual(JSON_31);
  });

  test("records every upload in order, and keeps its own copy of the bytes", async () => {
    const storage = createFakePermanentStorage();
    const bytes = Uint8Array.from(JSON_31);
    const { uri } = await storage.upload(bytes, JSON_CONTENT_TYPE);
    await storage.upload(JSON_32, JSON_CONTENT_TYPE);
    await storage.upload(bytes, JSON_CONTENT_TYPE);
    bytes.fill(0);
    expect(storage.uploads.map((u) => u.uri)).toEqual([
      uri,
      arweaveUri(fakeStorageId(JSON_32)),
      uri,
    ]);
    expect(storage.uploads[0].contentType).toBe(JSON_CONTENT_TYPE);
    expect(storage.uploads[0].bytes).toEqual(JSON_31);
    expect(await storage.read(uri)).toEqual(JSON_31);
  });

  test("a file it doesn't have is retryable; a URI that isn't permanent is not", async () => {
    const storage = createFakePermanentStorage();
    const missing = await readError(
      storage.read(arweaveUri(fakeStorageId(JSON_31)))
    );
    expect([missing.kind, missing.retryable]).toEqual(["unavailable", true]);
    const bad = await readError(storage.read("https://bench.markets/31.json"));
    expect([bad.kind, bad.retryable]).toEqual(["bad-uri", false]);
  });

  test("faults: failed uploads, slow reads, a gateway that's down, wrong bytes", async () => {
    const storage = createFakePermanentStorage();

    storage.faults.failUploads = true;
    expect(
      (await readError(storage.upload(JSON_31, JSON_CONTENT_TYPE))).kind
    ).toBe("upload-failed");
    expect(storage.uploads).toEqual([]);
    storage.faults.failUploads = false;

    storage.faults.pendingReads = 2;
    const { uri } = await storage.upload(JSON_31, JSON_CONTENT_TYPE);
    storage.faults.pendingReads = 0;
    for (let i = 0; i < 2; i++) {
      expect((await readError(storage.read(uri))).retryable).toBe(true);
    }
    expect(await storage.read(uri)).toEqual(JSON_31);

    storage.faults.unreadable = true;
    expect((await readError(storage.read(uri))).kind).toBe("unavailable");
    expect((await readError(storage.read(FAKE_STORAGE_IMAGE.uri))).kind).toBe(
      "unavailable"
    );
    storage.faults.unreadable = false;

    storage.faults.serveWrongBytes = true;
    expect(await storage.read(uri)).not.toEqual(JSON_31);
    expect((await storage.read(uri)).length).toBe(JSON_31.length);
    storage.faults.serveWrongBytes = false;
    expect(await storage.read(uri)).toEqual(JSON_31);
  });

  test("refuses a file larger than any token file", async () => {
    const storage = createFakePermanentStorage();
    expect(
      (
        await readError(
          storage.upload(new Uint8Array(1024 * 1024 + 1), "image/png")
        )
      ).kind
    ).toBe("too-large");
  });

  test("one shared store per process", async () => {
    const shared = sharedFakePermanentStorage();
    expect(sharedFakePermanentStorage()).toBe(shared);
    const { uri } = await shared.upload(JSON_31, JSON_CONTENT_TYPE);
    expect(await sharedFakePermanentStorage().read(uri)).toEqual(JSON_31);
  });

  test("is refused in production", () => {
    const before = process.env.NODE_ENV;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      expect(() => createFakePermanentStorage()).toThrow(
        `The fake permanent storage (${FAKE_STORAGE_KEY}) is refused in production`
      );
      expect(() => sharedFakePermanentStorage()).toThrow(FAKE_STORAGE_KEY);
      expect(() => fakeStorageId(JSON_31)).toThrow(FAKE_STORAGE_KEY);
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
  });

  test("its marker is what the production-build check looks for, and only the fake contains it", () => {
    expect(FAKE_STORAGE_KEY).toBe("bench-fake-storage-v1");
    expect(read("scripts/check-production-build.mjs").toString()).toContain(
      `"${FAKE_STORAGE_KEY}"`
    );
    for (const file of [
      "app/lib/server/permanent-storage.ts",
      "app/lib/server/token-metadata.ts",
      "app/lib/server/mint-grinding.ts",
    ]) {
      expect(read(file).toString()).not.toContain(FAKE_STORAGE_KEY);
    }
  });
});
