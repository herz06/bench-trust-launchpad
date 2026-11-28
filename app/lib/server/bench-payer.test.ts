import "./test-env";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { getAddressDecoder, type Address } from "@solana/kit";
import {
  benchPayer,
  KeypairFileError,
  keypairBytesOf,
  loadKeypairFile,
} from "./bench-payer";

/**
 * Bench's payer's keypair file (the second review's H-26 and T19): it loads
 * in every environment, and nothing of its bytes ever shows in an error.
 */

const tempDir = mkdtempSync(join(tmpdir(), "bench-payer-"));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

/** A real keypair file's text: a JSON array of the seed and the public key, as the Solana CLI writes it. */
function keypairText(): { text: string; bytes: number[]; address: Address } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey
    .export({ format: "der", type: "pkcs8" })
    .subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const bytes = [...seed, ...pub];
  return {
    text: JSON.stringify(bytes),
    bytes,
    address: getAddressDecoder().decode(pub),
  };
}

const write = (name: string, text: string) => {
  const path = join(tempDir, name);
  writeFileSync(path, text);
  return path;
};

/** Every run of three or more of the secret's digits, as an error could quote them. */
function digitsOf(bytes: number[]): string[] {
  const text = bytes.slice(0, 32).join(",");
  const runs: string[] = [];
  for (let at = 0; at + 7 <= text.length; at++)
    runs.push(text.slice(at, at + 7));
  return runs;
}

describe("a keypair file", () => {
  test("loads: the key's address, and it signs", async () => {
    const key = keypairText();
    const signer = await loadKeypairFile(write("good.json", key.text));
    expect(signer.address).toBe(key.address);
    expect((await signer.sign(new Uint8Array([1, 2, 3]))).length).toBe(64);
  });

  test("T19: whatever is wrong with it, the error is a fixed one and quotes nothing of the file", async () => {
    const key = keypairText();
    const cases: Record<string, string> = {
      // Node 24's JSON.parse quotes the text around what it can't read:
      // `Unexpected token '﻿', "﻿[174,47,1"... is not valid JSON`.
      "a byte-order mark": `﻿${key.text}`,
      "a character inside": key.text.replace(/,/, ",x"),
      "cut short": key.text.slice(0, 40),
      "something after it": `${key.text}x`,
      "a base58 secret pasted instead":
        "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi",
      "63 bytes": JSON.stringify(key.bytes.slice(0, 63)),
      "a number past 255": JSON.stringify([...key.bytes.slice(0, 63), 256]),
      "a fraction": JSON.stringify([...key.bytes.slice(0, 63), 1.5]),
      "an object": JSON.stringify({ secret: key.bytes }),
      // The right length, but the public half isn't the secret's.
      "another key's public half": JSON.stringify([
        ...key.bytes.slice(0, 32),
        ...keypairText().bytes.slice(32),
      ]),
    };
    for (const [name, text] of Object.entries(cases)) {
      const error = await loadKeypairFile(
        write(`${name.replace(/\W+/g, "-")}.json`, text)
      ).then(
        () => null,
        (caught: unknown) => caught
      );
      expect({ name, error }).toMatchObject({
        name,
        error: expect.any(KeypairFileError),
      });
      const said = `${(error as Error).name}: ${(error as Error).message} ${String((error as Error).stack ?? "")}`;
      for (const run of digitsOf(key.bytes)) expect(said).not.toContain(run);
      expect(said).not.toContain("4vJ9JU1b");
      expect(said).not.toContain("secret");
    }
  });

  test("a file that can't be read says its code, not its path's contents", async () => {
    const error = await loadKeypairFile(join(tempDir, "missing.json")).then(
      () => null,
      (caught: unknown) => caught as Error
    );
    expect(error).toBeInstanceOf(KeypairFileError);
    expect(error?.message).toBe("The keypair file can't be read (ENOENT)");
  });

  test("keypairBytesOf takes exactly 64 whole numbers from 0 to 255", () => {
    const key = keypairText();
    expect([...keypairBytesOf(key.text)]).toEqual(key.bytes);
    for (const text of ["[]", "[-1]", "null", '"text"', "[1,2,3]"])
      expect(() => keypairBytesOf(text)).toThrow(KeypairFileError);
  });
});

describe("T19: why no JSON.parse message is passed on", () => {
  // Node is what the jobs and the server run on (Node 24 in CI); the
  // suite itself runs on Bun, whose JSON.parse says less.
  const node = Bun.which("node");
  test.skipIf(!node)(
    "Node's JSON.parse quotes the start of a keypair file saved with a byte-order mark",
    () => {
      const run = Bun.spawnSync([
        node!,
        "-e",
        'try { JSON.parse("\\uFEFF[174,47,154,13,220,1]") } catch (e) { process.stdout.write(e.message) }',
      ]);
      const message = run.stdout.toString();
      // e.g. `Unexpected token '﻿', "﻿[174,47,1"... is not valid JSON`
      expect(message).toContain("174,47");
    }
  );
});

describe("Bench's payer", () => {
  test("without a setting there is none (test-env.ts sets none), and a failed load isn't kept", async () => {
    await expect(benchPayer()).rejects.toThrow(
      /BENCH_PAYER_KEYPAIR_PATH is not set/
    );
    await expect(benchPayer()).rejects.toThrow(
      /BENCH_PAYER_KEYPAIR_PATH is not set/
    );
  });
});
