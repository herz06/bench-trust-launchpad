import type { NextConfig } from "next";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from "next/constants";
import { agentDocsRewrites } from "./app/lib/docs/agent-request";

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

/**
 * The other security headers of every answer, beside the framing ones and
 * with them on pages too (the verification round's N-09; the proxy's
 * policy takes the place of the framing Content-Security-Policy alone):
 * - `X-Content-Type-Options: nosniff`: a browser takes an answer only as the
 *   type it says it is.
 * - `Referrer-Policy: strict-origin-when-cross-origin`: another site learns
 *   Bench's origin and never a page's path or query (a stop link's), as the
 *   Docs page says too (deploy/docs-site/_headers). Birdeye's chart still
 *   sees which site shows it.
 * - `Cross-Origin-Opener-Policy: same-origin`: a page that opened Bench, or
 *   one Bench opened, keeps no handle on the tab that holds the member's
 *   signing session. Bench opens no window and its X sign-in is a redirect,
 *   so nothing of its own needs one.
 * - `Strict-Transport-Security`, in production builds only: a browser that
 *   has seen Bench once goes to it, and to every subdomain of its domain,
 *   over https alone, for a year (subdomains since 2026-11-30, the user's
 *   decision: no subdomain may then be served over plain http). Not
 *   preloaded: a browser's built-in list takes months to leave again, so
 *   that waits until the setup has run for a while. The Docs page's own
 *   answers say the same (deploy/docs-site/_headers, worker.js).
 */
const SECURITY_HEADERS = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
];
/** HSTS, a production build's alone: `next dev` answers over http on this machine. */
const TRANSPORT_HEADERS = [
  {
    key: "Strict-Transport-Security",
    value: "max-age=31536000; includeSubDomains",
  },
];

/**
 * The most of a request's body Next copies for the proxy before a page
 * renders (the verification round's N-09): 1 byte. The proxy reads no body,
 * and Bench has no server actions, so no page takes one; Next's default, 10
 * MiB, let an outsider pin 10 MiB per open connection for as long as the
 * body was kept open. Next 16.4.6 refuses 0 ("must be larger than 0 bytes",
 * next/dist/server/config.js), so 1 is the least: past it Next copies
 * nothing more, and only the connection waits for the body's end. Page
 * paths that take no body at all are the edge's rule (the go-live list).
 */
export const PROXY_BODY_COPY_BYTES = 1;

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

/**
 * The app's own builds: the headers above, the proxy's copy of a body, and
 * the Docs page's address answering an agent with the docs as plain text
 * (app/lib/docs/agent-request.ts; docs/docs-index.md, step 33). That rule
 * comes before the page is looked up, and after the proxy has run: the
 * text goes out with a page's headers, which do it no harm.
 */
function appConfig(production: boolean): NextConfig {
  return {
    ...sharedConfig,
    experimental: { proxyClientMaxBodySize: PROXY_BODY_COPY_BYTES },
    async rewrites() {
      return {
        beforeFiles: agentDocsRewrites(),
        afterFiles: [],
        fallback: [],
      };
    },
    async headers() {
      return [
        {
          source: "/:path*",
          headers: [
            ...FRAMING_HEADERS,
            ...SECURITY_HEADERS,
            ...(production ? TRANSPORT_HEADERS : []),
          ],
        },
      ];
    },
  };
}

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

/**
 * The memory a build's type check may use, in MB. Next runs `tsc` as a
 * process of its own, and that takes its limit from the environment. Left
 * alone, Node stops it at about 2 GB on a machine with 8 (CI's, a laptop),
 * and since 2026-12 the types need 2.5: `@turnkey/core` and
 * `@turnkey/sdk-server` bring a copy of `@turnkey/http` each, whose type
 * files are 17 and 20 MB. A limit somebody set stays as it is.
 */
const TYPE_CHECK_MEMORY_MB = 4096;

function giveTypeCheckMemory() {
  const options = process.env.NODE_OPTIONS ?? "";
  if (/max[-_]old[-_]space[-_]size/.test(options)) return;
  process.env.NODE_OPTIONS =
    `${options} --max-old-space-size=${TYPE_CHECK_MEMORY_MB}`.trim();
}

export default function config(phase: string): NextConfig {
  if (phase === PHASE_PRODUCTION_BUILD) giveTypeCheckMemory();
  if (process.env.DOCS_EXPORT === "1") return docsExportConfig();
  return {
    ...appConfig(phase !== PHASE_DEVELOPMENT_SERVER),
    pageExtensions:
      phase === PHASE_DEVELOPMENT_SERVER
        ? [...DEV_PAGE_EXTENSIONS, ...PAGE_EXTENSIONS]
        : PAGE_EXTENSIONS,
  };
}
