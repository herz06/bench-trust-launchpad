// Lets Node 24 run the app's TypeScript (with its built-in type stripping)
// although some files import siblings without an extension, as phase 1's
// wallet-crypto.ts does (`./env`), and it must stay byte-identical. A
// relative import that fails is retried with ".ts".
//
// Usage: node --import ./scripts/resolve-ts.mjs some-script.ts
import { registerHooks } from "node:module";

const RELATIVE = /^\.\.?\//;
const HAS_EXTENSION = /\.[cm]?[jt]sx?$/;

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (RELATIVE.test(specifier) && !HAS_EXTENSION.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});
