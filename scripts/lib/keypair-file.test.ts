import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { KeypairFileError } from "../../app/lib/chain/keypair-bytes";
import { readKeypairFileBytes } from "./keypair-file";

const dir = mkdtempSync(join(tmpdir(), "bench-keypair-file-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("an admin script's keypair file (the second review's T19)", () => {
  test("64 bytes read as they are", () => {
    const bytes = Array.from({ length: 64 }, (_, i) => (i * 7) % 256);
    const path = join(dir, "good.json");
    writeFileSync(path, JSON.stringify(bytes));
    expect([...readKeypairFileBytes(path)]).toEqual(bytes);
  });

  test("a file that isn't one is refused in fixed words, quoting none of its bytes", () => {
    const secret = "[174,47,154,13,220,98,201,33,7,250";
    for (const [name, text] of [
      ["bom", `﻿${secret},1]`],
      ["cut", secret],
      ["letter", `${secret},x]`],
    ]) {
      const path = join(dir, `${name}.json`);
      writeFileSync(path, text);
      let error: unknown;
      try {
        readKeypairFileBytes(path);
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(KeypairFileError);
      const said = `${String(error)} ${(error as Error).stack ?? ""}`;
      for (const piece of ["174,47", "154,13", "220,98", "250"])
        expect(said).not.toContain(piece);
    }
    expect(() => readKeypairFileBytes(join(dir, "none.json"))).toThrow(
      "The keypair file can't be read (ENOENT)"
    );
  });
});
