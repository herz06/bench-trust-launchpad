import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

/**
 * Every answer of Bench's site says no other site may show it in a frame
 * (decided 2026-11-13, step 10): a passkey approval made on a framed page
 * carries `crossOrigin: true`, and a framed page can be dressed up to get a
 * press it wasn't meant for. `frame-ancestors 'none'` says it to browsers
 * that read Content-Security-Policy, `X-Frame-Options: DENY` to older ones;
 * both refuse Bench's own pages too. They say only who may frame Bench: the
 * frame Bench shows (Birdeye's chart) is the page's own policy's to allow.
 * On a page, proxy.ts's strict policy (content-security-policy.ts), which
 * says frame-ancestors 'none' too, takes this header's place: Next sets the
 * proxy's headers after these. Everything the proxy doesn't run for (the
 * API, static files) keeps these two.
 */
const FRAMING_HEADERS = [
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Frame-Options", value: "DENY" },
];

/** What every build shares; the app's own builds add the framing headers. */
const sharedConfig: NextConfig = {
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

const nextConfig: NextConfig = {
  ...sharedConfig,
  async headers() {
    return [{ source: "/:path*", headers: FRAMING_HEADERS }];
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

/**
 * The public Docs page (bench.markets/docs, decided 2026-11-24): the concept
 * paper as plain files, built by `npm run build:docs-site` (`DOCS_EXPORT=1`).
 *
 * That build reads only `*.docs.tsx` and `*.docs.ts` files, which is one
 * layout and one page (app/(docs-export)/), so none of the app's pages,
 * routes or server code is in it; the app's own builds never read those two
 * files. It lives under `/docs`: Next prefixes its own files, and
 * `publicPath` (app/lib/public-path.ts) the files of `public/`. A static
 * export can't send headers, so whoever serves the files sends the framing
 * headers above (deploy/docs-site/_headers).
 */
const DOCS_BASE_PATH = "/docs";
const DOCS_PAGE_EXTENSIONS = ["docs.tsx", "docs.ts"];

function docsExportConfig(): NextConfig {
  return {
    ...sharedConfig,
    output: "export",
    // Its own build folder, so that it never meets a running dev server's.
    distDir: ".next-docs",
    basePath: DOCS_BASE_PATH,
    images: { unoptimized: true },
    env: { NEXT_PUBLIC_BASE_PATH: DOCS_BASE_PATH },
    pageExtensions: DOCS_PAGE_EXTENSIONS,
  };
}

export default function config(phase: string): NextConfig {
  if (process.env.DOCS_EXPORT === "1") return docsExportConfig();
  return {
    ...nextConfig,
    pageExtensions:
      phase === PHASE_DEVELOPMENT_SERVER
        ? [...DEV_PAGE_EXTENSIONS, ...PAGE_EXTENSIONS]
        : PAGE_EXTENSIONS,
  };
}
