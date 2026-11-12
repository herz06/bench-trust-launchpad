// Fails if the production build (`next build`) contains dev-only code: the
// marker of the dev wallets, the fake Turnkey organization, the fake
// permanent storage, the software passkey, the dev mail outbox or the fake
// X accounts, or a dev page or route.
// Dev login and mocks must never be part of a production build
// (docs/connections-and-approvals.md, Approval flow, Environments). Run after
// `next build`.
//
// Usage: node scripts/check-production-build.mjs
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const BUILD = ".next";
/** Dev-only code, by its marker. */
const MARKERS = {
  // DEV_WALLET_KEY in app/lib/server/dev-wallets.dev.ts
  "bench-dev-wallet-v1": "dev wallet code",
  // FAKE_TURNKEY_KEY in app/lib/server/fake-turnkey.dev.ts
  "bench-fake-turnkey-v1": "fake Turnkey code",
  // FAKE_STORAGE_KEY in app/lib/server/permanent-storage-fake.dev.ts
  "bench-fake-storage-v1": "fake permanent storage code",
  // DEV_PULL_KEY_DOMAIN in app/lib/pull-keys/software-passkey.dev.ts
  "bench-dev-pull-key-v1": "software passkey code",
  // DEV_MAIL_OUTBOX_KEY in app/lib/server/mail-outbox.dev.ts
  "bench-dev-mail-outbox-v1": "dev mail outbox code",
  // FAKE_X_DIRECTORY_KEY in app/lib/server/x-directory.dev.ts
  "bench-fake-x-directory-v1": "fake X accounts code",
};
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
    else if (stats.size < 50 * 1024 * 1024) {
      const text = readFileSync(path, "utf8");
      for (const [marker, what] of Object.entries(MARKERS)) {
        if (text.includes(marker))
          problems.push(
            `${what} in ${relative(".", path).split(sep).join("/")}`
          );
      }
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
