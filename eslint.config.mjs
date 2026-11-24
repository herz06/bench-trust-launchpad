import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    // The public Docs page's build and what Cloudflare gets of it:
    ".next-docs/**",
    "deploy/docs-site/dist/**",
    "**/.wrangler/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated Codama files:
    "app/generated/**",
    // Devnet spike (own package, web3.js v1):
    "spike/**",
    // Phase 1's database package, kept byte-identical (own tsconfig, Bun):
    "packages/db/**",
    // Local Claude Code settings and agent worktrees:
    ".claude/**",
  ]),
]);

export default eslintConfig;
