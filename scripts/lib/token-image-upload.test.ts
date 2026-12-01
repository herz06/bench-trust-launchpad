/**
 * The token image's upload and read-back (token-image-upload.ts), on the fake
 * storage: an upload is read back before its URI is returned, a slow or
 * wrong gateway fails with the URI it read, and an upload made earlier is
 * read back without a second one. No network and no Arweave. That Turbo's
 * storage tells the URI before its own read-back is shown where that storage
 * is tested (app/lib/server/permanent-storage.test.ts).
 *   bun test --conditions=react-server scripts/lib/token-image-upload.test.ts
 */
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  PermanentStorageError,
  type PermanentStorage,
} from "../../app/lib/server/permanent-storage";
import { createFakePermanentStorage } from "../../app/lib/server/permanent-storage-fake.dev";
import {
  FAKE_STORAGE_IMAGE,
  isPermanentMetadataUri,
} from "../../app/lib/server/token-metadata";
import {
  IMAGE_READ_BACK,
  storeTokenImage,
  TokenImageNotReadBackError,
} from "./token-image-upload";

const IMAGE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7]);
const IMAGE_SHA256 = createHash("sha256").update(IMAGE).digest("hex");

/** A clock that only moves when the code under test sleeps. */
function fakeClock() {
  let time = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
  };
}

/** `storage`, with every call written down in order. */
function recorded(storage: PermanentStorage) {
  const events: string[] = [];
  const wrapped: PermanentStorage = {
    kind: storage.kind,
    async upload(bytes, contentType) {
      events.push("upload");
      return storage.upload(bytes, contentType);
    },
    async read(uri) {
      events.push("read");
      return storage.read(uri);
    },
  };
  return { events, storage: wrapped };
}

describe("storeTokenImage", () => {
  test("uploads once, reads the file back, and returns what to pin", async () => {
    const fake = createFakePermanentStorage();
    const { events, storage } = recorded(fake);
    const image = await storeTokenImage(storage, {
      bytes: IMAGE,
      contentType: "image/png",
    });
    expect(isPermanentMetadataUri(image.uri)).toBe(true);
    expect(image).toEqual({ uri: fake.uploads[0].uri, sha256: IMAGE_SHA256 });
    expect(events).toEqual(["upload", "read"]);
    expect(fake.uploads).toHaveLength(1);
    expect(fake.uploads[0].contentType).toBe("image/png");
    expect(Buffer.from(fake.uploads[0].bytes).equals(Buffer.from(IMAGE))).toBe(
      true
    );
  });

  test("waits for a gateway that is slow to show it", async () => {
    const fake = createFakePermanentStorage({ pendingReads: 3 });
    const clock = fakeClock();
    const { events, storage } = recorded(fake);
    const image = await storeTokenImage(
      storage,
      { bytes: IMAGE, contentType: "image/png" },
      { readBack: { ...clock, timeoutMs: 60_000, intervalMs: 5_000 } }
    );
    expect(events.filter((event) => event === "read")).toHaveLength(4);
    expect(clock.sleeps).toEqual([5_000, 5_000, 5_000]);
    expect(image.sha256).toBe(IMAGE_SHA256);
  });

  test("a gateway that never shows it fails with the URI, after one upload", async () => {
    const fake = createFakePermanentStorage();
    const clock = fakeClock();
    // The upload is taken; only afterwards the gateway stops answering.
    const storage: PermanentStorage = {
      kind: fake.kind,
      async upload(bytes, contentType) {
        const taken = await fake.upload(bytes, contentType);
        fake.faults.unreadable = true;
        return taken;
      },
      read: (uri) => fake.read(uri),
    };
    let caught: unknown;
    try {
      await storeTokenImage(
        storage,
        { bytes: IMAGE, contentType: "image/png" },
        { readBack: { ...clock, timeoutMs: 20_000, intervalMs: 5_000 } }
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TokenImageNotReadBackError);
    const error = caught as TokenImageNotReadBackError;
    expect(error.kind).toBe("timeout");
    expect(error.uri).toBe(fake.uploads[0].uri);
    expect(error.message).toContain("timeout");
    expect(fake.uploads).toHaveLength(1);
    expect(clock.sleeps.reduce((a, b) => a + b, 0)).toBe(20_000);
  });

  test("a gateway that serves other bytes fails as a mismatch, with the URI", async () => {
    const fake = createFakePermanentStorage({ serveWrongBytes: true });
    let caught: unknown;
    try {
      await storeTokenImage(fake, { bytes: IMAGE, contentType: "image/png" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TokenImageNotReadBackError);
    expect((caught as TokenImageNotReadBackError).kind).toBe("mismatch");
    expect((caught as TokenImageNotReadBackError).uri).toBe(
      fake.uploads[0].uri
    );
  });

  test("a refused upload is passed on as it is: nothing is read and nothing stored", async () => {
    const fake = createFakePermanentStorage({ failUploads: true });
    const { events, storage } = recorded(fake);
    let caught: unknown;
    try {
      await storeTokenImage(storage, {
        bytes: IMAGE,
        contentType: "image/png",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermanentStorageError);
    expect(caught).not.toBeInstanceOf(TokenImageNotReadBackError);
    expect((caught as PermanentStorageError).kind).toBe("upload-failed");
    expect(events).toEqual(["upload"]);
    expect(fake.uploads).toHaveLength(0);
  });

  test("an upload made earlier is read back, and never made again", async () => {
    const fake = createFakePermanentStorage();
    const { uri } = await fake.upload(IMAGE, "image/png");
    const { events, storage } = recorded(fake);
    const image = await storeTokenImage(storage, {
      bytes: IMAGE,
      contentType: "image/png",
      storedAt: uri,
    });
    expect(image).toEqual({ uri, sha256: IMAGE_SHA256 });
    expect(events).toEqual(["read"]);
    expect(fake.uploads).toHaveLength(1);
  });

  test("an earlier upload of another file is refused, with nothing uploaded", async () => {
    const fake = createFakePermanentStorage();
    const { events, storage } = recorded(fake);
    let caught: unknown;
    try {
      // The fake always holds the placeholder: other bytes than IMAGE.
      await storeTokenImage(storage, {
        bytes: IMAGE,
        contentType: "image/png",
        storedAt: FAKE_STORAGE_IMAGE.uri,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TokenImageNotReadBackError);
    expect((caught as TokenImageNotReadBackError).kind).toBe("mismatch");
    expect((caught as TokenImageNotReadBackError).uri).toBe(
      FAKE_STORAGE_IMAGE.uri
    );
    expect(events).toEqual(["read"]);
    expect(fake.uploads).toHaveLength(0);
  });

  test("what isn't an Arweave URI is refused as the earlier upload, before anything is read", async () => {
    const fake = createFakePermanentStorage();
    const { events, storage } = recorded(fake);
    let caught: unknown;
    try {
      await storeTokenImage(storage, {
        bytes: IMAGE,
        contentType: "image/png",
        storedAt: "https://bench.markets/token.png",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PermanentStorageError);
    expect((caught as PermanentStorageError).kind).toBe("bad-uri");
    expect(events).toEqual([]);
  });

  test("by default the gateway gets as long as a token's own file: 15 minutes", () => {
    expect(IMAGE_READ_BACK).toEqual({ timeoutMs: 900_000, intervalMs: 5_000 });
  });

  test("a call that names no time waits those 15 minutes, a read every 5 seconds", async () => {
    const fake = createFakePermanentStorage({ unreadable: true });
    const clock = fakeClock();
    let caught: unknown;
    try {
      await storeTokenImage(
        fake,
        {
          bytes: IMAGE,
          contentType: "image/png",
          storedAt: FAKE_STORAGE_IMAGE.uri,
        },
        // A clock only: how long and how often are the defaults.
        { readBack: { now: clock.now, sleep: clock.sleep } }
      );
    } catch (error) {
      caught = error;
    }
    expect((caught as TokenImageNotReadBackError).kind).toBe("timeout");
    expect(clock.sleeps).toHaveLength(180);
    expect(clock.sleeps.every((ms) => ms === 5_000)).toBe(true);
  });
});
