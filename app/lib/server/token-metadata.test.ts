import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { describe, expect, test } from "bun:test";
import "./test-env";
import {
  arweaveIdOf,
  arweaveUri,
  buildTokenMetadataJson,
  FAKE_STORAGE_IMAGE,
  isArweaveId,
  isPermanentMetadataUri,
  MAX_NAME_LENGTH,
  MAX_SYMBOL_LENGTH,
  MAX_TOKEN_NUMBER,
  MAX_URI_LENGTH,
  PLACEHOLDER_IMAGE_SHA256,
  requireTokenImage,
  tokenDescription,
  tokenFileName,
  tokenImageFor,
  TokenImageUnsetError,
  tokenName,
  tokenSymbol,
  TOKEN_IMAGE_SHA256,
  type TokenCluster,
  type TokenStorageKind,
} from "./token-metadata";

const PLACEHOLDER = readFileSync(
  new URL("../../../assets/token-image-placeholder.png", import.meta.url)
);
const TOKEN_IMAGE = readFileSync(
  new URL("../../../assets/token-image.png", import.meta.url)
);
/** Where the final image is on Arweave since 2026-12-01, written out a second time on purpose. */
const TOKEN_IMAGE_URI =
  "https://arweave.net/D9yS4SfXeBqOrHIOYAhveJp3-aE3JC0e8P19AIbDMM8";
const ID = "A".repeat(43);

describe("token metadata JSON", () => {
  test("is exactly the documented bytes: fixed key order, no whitespace", () => {
    const expected =
      '{"name":"TT 31","symbol":"TT31","description":"Bench Trust Token (TT 31)","image":"https://arweave.net/Kw7C9WoKm0xT45sFHCHsgOIJaE2D7CQNbB9ivNCmiZ4"}';
    const bytes = buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri);
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes).toEqual(new TextEncoder().encode(expected));
    // The same token always gets the same bytes, so the read-back compares bytes.
    expect(buildTokenMetadataJson(31, FAKE_STORAGE_IMAGE.uri)).toEqual(bytes);
  });

  test("one of Bench's trial tokens: its file says so in name and description; its symbol, and its name on-chain, are any token's", () => {
    const expected = `{"name":"Bench test token (TT 99000001): not a real Bench token","symbol":"TT99000001","description":"Bench test token (TT 99000001): not a real Bench token","image":"${FAKE_STORAGE_IMAGE.uri}"}`;
    expect(buildTokenMetadataJson(99_000_001, FAKE_STORAGE_IMAGE.uri)).toEqual(
      new TextEncoder().encode(expected)
    );
    // The program writes the on-chain name, and the read-back checks it with these.
    expect([tokenName(99_000_001), tokenSymbol(99_000_001)]).toEqual([
      "TT 99000001",
      "TT99000001",
    ]);
    // The last member's number below the range keeps a member's file.
    expect(
      new TextDecoder().decode(
        buildTokenMetadataJson(99_000_000, FAKE_STORAGE_IMAGE.uri)
      )
    ).toBe(
      `{"name":"TT 99000000","symbol":"TT99000000","description":"Bench Trust Token (TT 99000000)","image":"${FAKE_STORAGE_IMAGE.uri}"}`
    );
    expect([tokenFileName(31), tokenDescription(31)]).toEqual([
      "TT 31",
      "Bench Trust Token (TT 31)",
    ]);
    expect([tokenFileName(99_999_999), tokenDescription(99_999_999)]).toEqual([
      "Bench test token (TT 99999999): not a real Bench token",
      "Bench test token (TT 99999999): not a real Bench token",
    ]);
  });

  test("names and symbols are the program's (token_rules.rs), within Metaplex's limits", () => {
    expect([tokenName(1), tokenSymbol(1)]).toEqual(["TT 1", "TT1"]);
    expect([tokenName(10), tokenSymbol(10)]).toEqual(["TT 10", "TT10"]);
    expect([tokenName(31), tokenSymbol(31)]).toEqual(["TT 31", "TT31"]);
    expect(tokenSymbol(MAX_TOKEN_NUMBER)).toBe("TT99999999");
    expect(tokenSymbol(MAX_TOKEN_NUMBER)).toHaveLength(MAX_SYMBOL_LENGTH);
    expect(tokenName(MAX_TOKEN_NUMBER).length).toBeLessThanOrEqual(
      MAX_NAME_LENGTH
    );
    expect(tokenDescription(31)).toBe("Bench Trust Token (TT 31)");
    expect(arweaveUri(ID).length).toBeLessThanOrEqual(MAX_URI_LENGTH);
  });

  test("refuses the numbers the program refuses", () => {
    for (const number of [0, -1, 100_000_000, 1.5, NaN, Infinity, 2 ** 53]) {
      expect(() =>
        buildTokenMetadataJson(number, FAKE_STORAGE_IMAGE.uri)
      ).toThrow(RangeError);
    }
    expect(() => tokenSymbol(0)).toThrow(RangeError);
    expect(() => tokenName(100_000_000)).toThrow(RangeError);
  });

  test("refuses an image that isn't on Arweave", () => {
    expect(() =>
      buildTokenMetadataJson(31, "https://bench.markets/token.png")
    ).toThrow("The token image must be on Arweave");
  });
});

describe("the metadata URI rule (the program's is_metadata_uri)", () => {
  test("the program's own test vectors", () => {
    expect(isPermanentMetadataUri(`https://arweave.net/${ID}`)).toBe(true);
    expect(
      isPermanentMetadataUri(
        "https://arweave.net/abcdefghijklmnopqrstuvwxyzABCDEFGHIJ-_01234"
      )
    ).toBe(true);
    for (const uri of [
      `https://arweave.net/${"A".repeat(42)}`,
      `https://arweave.net/${"A".repeat(44)}`,
      `http://arweave.net/${ID}A`,
      `https://bench.markets/${"A".repeat(41)}`,
      `https://arweave.net/${"A".repeat(42)}=`,
      `https://arweave.net/${"A".repeat(42)}/`,
      "",
    ]) {
      expect(isPermanentMetadataUri(uri)).toBe(false);
    }
  });

  test("refuses any other prefix", () => {
    for (const uri of [
      `http://arweave.net/${ID}`,
      `https://www.arweave.net/${ID}`,
      `https://arweave.net${ID}`,
      `HTTPS://ARWEAVE.NET/${ID}`,
      `https://arweave.net.example.com/${ID}`,
      `https://arweave.net//${ID.slice(1)}`,
      ` https://arweave.net/${ID}`,
      `https://arweave.dev/${ID}`,
      ID,
    ]) {
      expect(isPermanentMetadataUri(uri)).toBe(false);
    }
  });

  test("refuses ids of the wrong length, or with anything after them", () => {
    for (const id of [
      "",
      "A".repeat(42),
      "A".repeat(44),
      `${ID}\n`,
      `${ID}?`,
      `${ID}#`,
    ]) {
      expect(isPermanentMetadataUri(`https://arweave.net/${id}`)).toBe(false);
    }
  });

  test("refuses characters outside base64url, including look-alikes", () => {
    for (const bad of ["+", "/", "=", ".", " ", "%", "é", "１", "А"]) {
      const id = `${bad}${"A".repeat(42)}`;
      expect(isArweaveId(id)).toBe(false);
      expect(isPermanentMetadataUri(`https://arweave.net/${id}`)).toBe(false);
    }
  });

  test("arweaveUri and arweaveIdOf round-trip, and refuse anything else", () => {
    expect(arweaveUri(ID)).toBe(`https://arweave.net/${ID}`);
    expect(arweaveIdOf(arweaveUri(ID))).toBe(ID);
    expect(() => arweaveUri("A".repeat(42))).toThrow("Not an Arweave id");
    expect(() => arweaveIdOf(`https://example.com/${ID}`)).toThrow(
      "Not a permanent Arweave URI"
    );
  });
});

describe("the token image", () => {
  test("the placeholder file matches the pinned SHA-256, and the fake storage's id is that hash", () => {
    const digest = createHash("sha256").update(PLACEHOLDER).digest();
    expect(digest.toString("hex")).toBe(PLACEHOLDER_IMAGE_SHA256);
    expect(FAKE_STORAGE_IMAGE.sha256).toBe(PLACEHOLDER_IMAGE_SHA256);
    expect(FAKE_STORAGE_IMAGE.uri).toBe(
      arweaveUri(digest.toString("base64url"))
    );
  });

  test("the placeholder is a plain 256×256 grey square, with no number on it", () => {
    expect(
      PLACEHOLDER.subarray(0, 8).equals(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).toBe(true);
    // IHDR: width, height, bit depth 8, colour type 2 (RGB), no interlace.
    expect(PLACEHOLDER.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(PLACEHOLDER.readUInt32BE(16)).toBe(256);
    expect(PLACEHOLDER.readUInt32BE(20)).toBe(256);
    expect([...PLACEHOLDER.subarray(24, 29)]).toEqual([8, 2, 0, 0, 0]);
    const idatLength = PLACEHOLDER.readUInt32BE(33);
    expect(PLACEHOLDER.subarray(37, 41).toString("ascii")).toBe("IDAT");
    const pixels = inflateSync(PLACEHOLDER.subarray(41, 41 + idatLength));
    expect(pixels.length).toBe(256 * (1 + 256 * 3));
    for (let row = 0; row < 256; row++) {
      const start = row * (1 + 256 * 3);
      expect(pixels[start]).toBe(0); // filter: none
      expect(
        pixels.subarray(start + 1, start + 1 + 256 * 3).every((b) => b === 0x80)
      ).toBe(true);
    }
  });

  test("the fake storage's tokens link the fake's placeholder, on localnet and a devnet fork", () => {
    expect(tokenImageFor("localnet", "fake")).toEqual(FAKE_STORAGE_IMAGE);
    expect(tokenImageFor("devnet", "fake")).toEqual(FAKE_STORAGE_IMAGE);
  });

  test("on the real Arweave, localnet and devnet link the placeholder once it's uploaded", () => {
    const devnet = tokenImageFor("devnet", "arweave");
    expect(tokenImageFor("localnet", "arweave")).toEqual(devnet);
    if (devnet) {
      expect(isPermanentMetadataUri(devnet.uri)).toBe(true);
      expect(devnet.uri).not.toBe(FAKE_STORAGE_IMAGE.uri);
      expect(devnet.sha256).toBe(PLACEHOLDER_IMAGE_SHA256);
    } else {
      expect(() => requireTokenImage("devnet", "arweave")).toThrow(
        TokenImageUnsetError
      );
    }
  });

  test("the final image's file matches the pinned SHA-256: a 1000 by 1000 PNG, small enough for a free upload", () => {
    expect(createHash("sha256").update(TOKEN_IMAGE).digest("hex")).toBe(
      TOKEN_IMAGE_SHA256
    );
    expect(TOKEN_IMAGE_SHA256).not.toBe(PLACEHOLDER_IMAGE_SHA256);
    expect(
      TOKEN_IMAGE.subarray(0, 8).equals(
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
      )
    ).toBe(true);
    // IHDR: width, height, bit depth 8, colour type 2 (RGB), no interlace.
    expect(TOKEN_IMAGE.subarray(12, 16).toString("ascii")).toBe("IHDR");
    expect(TOKEN_IMAGE.readUInt32BE(16)).toBe(1000);
    expect(TOKEN_IMAGE.readUInt32BE(20)).toBe(1000);
    expect([...TOKEN_IMAGE.subarray(24, 29)]).toEqual([8, 2, 0, 0, 0]);
    // scripts/upload-token-image.ts refuses 100 KiB and more: Turbo takes less free.
    expect(TOKEN_IMAGE.length).toBe(26_554);
    expect(TOKEN_IMAGE.length).toBeLessThan(100 * 1024);
  });

  test("mainnet links the final image, on the real Arweave only: never the placeholder, and with the fake storage nothing", () => {
    const mainnet = requireTokenImage("mainnet", "arweave");
    expect(mainnet).toEqual({
      uri: TOKEN_IMAGE_URI,
      sha256: TOKEN_IMAGE_SHA256,
    });
    expect(tokenImageFor("mainnet", "arweave")).toEqual(mainnet);
    // Neither placeholder: not devnet's on Arweave, not the fake's.
    const devnet = tokenImageFor("devnet", "arweave");
    expect(devnet?.sha256).toBe(PLACEHOLDER_IMAGE_SHA256);
    expect(devnet?.uri).not.toBe(TOKEN_IMAGE_URI);
    expect(FAKE_STORAGE_IMAGE.uri).not.toBe(TOKEN_IMAGE_URI);
    // A mainnet token's file, to the byte.
    expect(buildTokenMetadataJson(31, TOKEN_IMAGE_URI)).toEqual(
      new TextEncoder().encode(
        '{"name":"TT 31","symbol":"TT31","description":"Bench Trust Token (TT 31)","image":"https://arweave.net/D9yS4SfXeBqOrHIOYAhveJp3-aE3JC0e8P19AIbDMM8"}'
      )
    );
    // The fake storage makes no mainnet token.
    expect(tokenImageFor("mainnet", "fake")).toBeNull();
    expect(() => requireTokenImage("mainnet", "fake")).toThrow(
      TokenImageUnsetError
    );
    expect(() => requireTokenImage("mainnet", "fake")).toThrow(
      "No token image is set for mainnet with fake storage"
    );
  });

  test("every image set is a permanent URI with a hex SHA-256", () => {
    const clusters: TokenCluster[] = ["localnet", "devnet", "mainnet"];
    const kinds: TokenStorageKind[] = ["arweave", "fake"];
    for (const cluster of clusters) {
      for (const kind of kinds) {
        const image = tokenImageFor(cluster, kind);
        if (!image) continue;
        expect(requireTokenImage(cluster, kind)).toEqual(image);
        expect(isPermanentMetadataUri(image.uri)).toBe(true);
        expect(image.sha256).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });
});
