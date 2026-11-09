// Fails if the production build (`next build`) contains dev-only code: the dev
// wallets' marker, or a dev page or route. Dev login and mocks must never be
// part of a production build (docs/connections-and-approvals.md, Approval
// flow, Environments). Run after `next build`.
//
// Usage: node scripts/check-production-build.mjs
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const BUILD = ".next";
/** DEV_WALLET_KEY in app/lib/server/dev-wallets.dev.ts. */
const MARKER = "bench-dev-wallet-v1";
/** `next dev` output and build caches aren't part of the production build. */
const SKIP = new Set([join(BUILD, "dev"), join(BUILD, "cache")]);
const MANIFESTS = [
  join(BUILD, "app-path-routes-manifest.json"),
  join(BUILD, "server", "app-paths-manifest.json"),
];
const DEV_ROUTE = /(^|\/)(api\/)?dev(\/|$)/;

if (!existsSync(join(BUILD, "BUILD_ID"))) {
  console.error(
    "[check-production-build] no production build: run `npm run build` first"
  );
  process.exit(1);
}

const problems = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (SKIP.has(path)) continue;
    const stats = statSync(path);
    if (stats.isDirectory()) walk(path);
    else if (
      stats.size < 50 * 1024 * 1024 &&
      readFileSync(path, "utf8").includes(MARKER)
    ) {
      problems.push(
        `dev wallet code in ${relative(".", path).split(sep).join("/")}`
      );
    }
  }
}
walk(BUILD);

for (const manifest of MANIFESTS) {
  if (!existsSync(manifest)) continue;
  const entries = Object.entries(JSON.parse(readFileSync(manifest, "utf8")));
  for (const [key, value] of entries) {
    for (const route of [key, String(value)]) {
      if (DEV_ROUTE.test(route.replace(/^\//, "")))
        problems.push(`dev route ${route} in ${manifest}`);
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems)
    console.error(`[check-production-build] ${problem}`);
  process.exit(1);
}
console.log(
  "[check-production-build] no dev code or dev routes in the production build"
);
