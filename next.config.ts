import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

/**
 * Every answer of Bench's site says no other site may show it in a frame
 * (decided 2026-11-13, step 10): a passkey approval made on a framed page
 * carries `crossOrigin: true`, and a framed page can be dressed up to get a
 * press it wasn't meant for. `frame-ancestors 'none'` says it to browsers
 * that read Content-Security-Policy, `X-Frame-Options: DENY` to older ones;
 * both refuse Bench's own pages too. They say only who may frame Bench: the
 * frames Bench shows (Turnkey's, Birdeye's chart) are untouched. No other
 * code of the app sets either header.
 */
const FRAMING_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
];

const nextConfig: NextConfig = {
  async headers() {
    return [{ source: "/:path*", headers: FRAMING_HEADERS }];
  },
  serverExternalPackages: ["ws"],
  // Phase 1's database package (packages/db) ships TypeScript source.
  transpilePackages: ["@bench-network/db"],
  // @solana/kit-plugin-payer's browser bundle has a spurious `import 'fs'`
  // from the payerFromFile export. Stub it out for the client bundle.
  turbopack: {
    resolveAlias: {
      fs: { browser: "./empty-module.js" },
    },
  },
  webpack: (config, { isServer }) => {
    if (!isServer) {
      config.resolve.fallback = { ...config.resolve.fallback, fs: false };
    }
    return config;
  },
};

/** Page and route files every build reads. */
const PAGE_EXTENSIONS = ["tsx", "ts", "jsx", "js"];
/**
 * Dev-only pages and routes are named `*.dev.tsx` / `*.dev.ts` (the pull-key
 * dev page, the dev members route). Only `next dev` reads them, so production
 * builds don't contain them: dev mocks must never be part of a production
 * build (docs/connections-and-approvals.md, Approval flow, Environments).
 * scripts/check-production-build.mjs checks the build output.
 */
const DEV_PAGE_EXTENSIONS = ["dev.tsx", "dev.ts"];

export default function config(phase: string): NextConfig {
  return {
    ...nextConfig,
    pageExtensions:
      phase === PHASE_DEVELOPMENT_SERVER
        ? [...DEV_PAGE_EXTENSIONS, ...PAGE_EXTENSIONS]
        : PAGE_EXTENSIONS,
  };
}
