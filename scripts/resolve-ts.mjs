// Lets Node 24 run the app's TypeScript (with its built-in type stripping)
// although files import the way Next and Bun resolve, not Node:
// - siblings without an extension, as phase 1's wallet-crypto.ts does
//   (`./env`), and it must stay byte-identical: retried with ".ts";
// - folders, as the generated client does (`export * from "./accounts"`,
//   `from "."`): retried with "/index.ts";
// - the `@/` alias for the project root (tsconfig.json `paths`).
//
// The generated client also has TypeScript enums, which only Node's
// --experimental-transform-types handles (type stripping alone refuses them).
//
// Usage: node --experimental-transform-types --import ./scripts/resolve-ts.mjs some-script.ts
import { registerHooks } from "node:module";

const RELATIVE = /^\.\.?(\/|$)/;
/** `.` and `..` themselves: only their index can be meant. */
const FOLDER = /^\.\.?$/;
const HAS_EXTENSION = /\.[cm]?[jt]sx?$/;
const ROOT = new URL("../", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const target = specifier.startsWith("@/")
      ? new URL(specifier.slice(2), ROOT).href
      : specifier;
    try {
      return nextResolve(target, context);
    } catch (error) {
      const local = RELATIVE.test(target) || target.startsWith("file:");
      if (local && !HAS_EXTENSION.test(target)) {
        const candidates = FOLDER.test(target)
          ? [`${target}/index.ts`]
          : [`${target}.ts`, `${target}/index.ts`];
        for (const candidate of candidates) {
          try {
            return nextResolve(candidate, context);
          } catch {
            // the next candidate
          }
        }
      }
      throw error;
    }
  },
});
