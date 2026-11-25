/**
 * Bench knows one AMM, Meteora DLMM Pro. This fails when DAMM v2 comes back
 * into the app or the scripts: a word in any file under app/ or scripts/
 * that names it (`damm`, `cp_amm`, `cpAmm`) or its restart (`reseed`), in
 * any case, outside the places that must name the past. Each of those is
 * listed below with the words it may use and why: any other word fails,
 * even in a listed file. No network:
 *   bun test --conditions=react-server app/lib/one-amm.test.ts
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
/** A whole word that holds one of the four: `dammPool`, `reseedLamports`. */
const WORD = /[a-z0-9_]*(?:damm|cp_amm|cpamm|reseed)[a-z0-9_]*/gi;

/** Folders never read, wherever they are: installed or built. */
const SKIPPED_NAMES = new Set(["node_modules", ".next"]);
/**
 * Never read either: the generated client follows the program's interface
 * (`npm run codama:bench`), and this file names the four itself.
 */
const SKIPPED_PATHS = new Set(["app/generated", "app/lib/one-amm.test.ts"]);

type Allowed = {
  why: string;
  /** From the repository's root. */
  files: readonly string[];
  words: readonly string[];
};

/** The places that must name the past, with the words they may use. */
const ALLOWED: readonly Allowed[] = [
  {
    why: "The database's kind `reseeded` and its column `reseed_lamports` (packages/db, which doesn't change): a retired token's restarts stay readable.",
    files: [
      "app/lib/server/token-events-types.ts",
      "app/lib/server/token-events-store.ts",
      "app/lib/server/token-events.ts",
      "app/lib/server/index-tokens.ts",
      "app/lib/server/token-events-store.test.ts",
      "app/lib/server/token-events.test.ts",
      "app/lib/server/index-tokens.test.ts",
      "app/lib/server/market-handlers.test.ts",
      "app/lib/server/test-fixtures/program-actions/dlmm-e2e.json",
    ],
    words: ["reseed", "reseeded", "reseedLamports", "reseed_lamports"],
  },
  {
    why: "Logs recorded on devnet: a retired token's restart, which the event reader passes over.",
    files: ["app/lib/server/program-logs.fixture.json"],
    words: ["Reseed"],
  },
  {
    why: "Checks that what a member reads names no AMM.",
    files: [
      "app/lib/amm/trade-errors.dlmm.test.ts",
      "app/lib/my-token/screen.test.ts",
    ],
    words: ["damm"],
  },
];

/** Every text file under app/ and scripts/ but the skipped ones, by its path from the root. */
function textFiles(): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (SKIPPED_NAMES.has(name)) continue;
      const at = join(dir, name);
      const path = relative(ROOT, at).split(sep).join("/");
      if (SKIPPED_PATHS.has(path)) continue;
      if (statSync(at).isDirectory()) {
        walk(at);
        continue;
      }
      const bytes = readFileSync(at);
      // A file with a zero byte is no text (an image, an icon), as grep has it.
      if (bytes.includes(0)) continue;
      out.push({ path, text: bytes.toString("utf8") });
    }
  };
  for (const top of ["app", "scripts"]) walk(join(ROOT, top));
  return out;
}

/** Read once: the walk is the slow part. */
const FILES = textFiles();

const wordsIn = (text: string) =>
  new Set(Array.from(text.matchAll(WORD), ([word]) => word));

describe("Bench knows one AMM", () => {
  test("the check sees each of the four in any case, as a whole word", () => {
    expect([
      ...wordsIn("DAMM v2, cp_amm.so, a cpAmm pool, Reseed, reseedLamports"),
    ]).toEqual(["DAMM", "cp_amm", "cpAmm", "Reseed", "reseedLamports"]);
    expect(wordsIn("DLMM Pro, a seed, an AMM, the dam").size).toBe(0);
  });

  test("no file under app/ or scripts/ names DAMM v2 or its restart, but in the words the places listed may use", () => {
    // The walk reaches the app's code, its tests and the scripts.
    expect(FILES.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "app/lib/amm/venue.ts",
        "app/lib/server/launcher.test.ts",
        "scripts/settle-sales.ts",
      ])
    );
    const found: string[] = [];
    for (const { path, text } of FILES) {
      const allowed = new Set(
        ALLOWED.filter(({ files }) => files.includes(path)).flatMap(
          ({ words }) => words
        )
      );
      text.split("\n").forEach((line, at) => {
        for (const [word] of line.matchAll(WORD))
          if (!allowed.has(word)) found.push(`${path}:${at + 1}: ${word}`);
      });
    }
    expect(found).toEqual([]);
  });

  test("every place listed still uses a word of its entry, and every word listed is still used in one of its entry's files", () => {
    const used = new Map(FILES.map(({ path, text }) => [path, wordsIn(text)]));
    const stale: string[] = [];
    for (const { files, words } of ALLOWED) {
      for (const file of files)
        if (!words.some((word) => used.get(file)?.has(word)))
          stale.push(`${file} uses none of ${words.join(", ")}`);
      for (const word of words)
        if (!files.some((file) => used.get(file)?.has(word)))
          stale.push(`${word} is in none of ${files.join(", ")}`);
    }
    expect(stale).toEqual([]);
  });
});
