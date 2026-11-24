/**
 * Builds the public Docs page (bench.markets/docs) as plain files and lays
 * them out as Cloudflare serves them (deploy/docs-site/wrangler.jsonc):
 *
 *   deploy/docs-site/dist/docs.html     the page, answering /docs
 *   deploy/docs-site/dist/docs/…        its files, answering /docs/…
 *   deploy/docs-site/dist/_headers      the headers sent with them
 *
 * `next build` runs with DOCS_EXPORT=1, which reads only the two
 * `*.docs.tsx` files of app/(docs-export)/ (next.config.ts). This script
 * then checks that the export is that one page and nothing of the app, and
 * that every address in it lies under /docs.
 *
 * Run: npm run build:docs-site
 */
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const exported = path.join(root, ".next-docs");
const site = path.join(root, "deploy", "docs-site");
const dist = path.join(site, "dist");

/** Everything the export may hold at its top: one page, Next's own "not found" page, their data files, and public/. */
const EXPECTED = [
  /^index\.(html|txt)$/,
  /^404\.html$/,
  /^_not-found(\.(html|txt))?$/,
  /^__next\..+\.txt$/,
  /^_next$/,
  /^favicon\.ico$/,
  /^media$/,
];

function fail(message) {
  console.error(`build-docs-site: ${message}`);
  process.exit(1);
}

rmSync(exported, { recursive: true, force: true });
const build = spawnSync(
  process.execPath,
  [path.join(root, "node_modules", "next", "dist", "bin", "next"), "build"],
  { cwd: root, stdio: "inherit", env: { ...process.env, DOCS_EXPORT: "1" } }
);
if (build.status !== 0) fail("next build failed");

const entries = readdirSync(exported);
const strangers = entries.filter(
  (name) => !EXPECTED.some((pattern) => pattern.test(name))
);
if (strangers.length > 0) {
  fail(`the export holds more than the Docs page: ${strangers.join(", ")}`);
}
if (!existsSync(path.join(exported, "index.html"))) fail("no index.html");

// Every address the page names must lie under /docs: a plain "/media/…"
// would ask bench.markets' own app for the file.
const html = readFileSync(path.join(exported, "index.html"), "utf8");
const outside = [
  ...html.matchAll(/(?:src|href|poster)="(\/(?!docs\/|\/)[^"]*)"/g),
].map((match) => match[1]);
if (outside.length > 0) {
  fail(`addresses outside /docs: ${[...new Set(outside)].join(", ")}`);
}

rmSync(dist, { recursive: true, force: true });
mkdirSync(path.join(dist, "docs"), { recursive: true });
for (const name of entries) {
  if (name === "index.html") continue;
  cpSync(path.join(exported, name), path.join(dist, "docs", name), {
    recursive: true,
  });
}
cpSync(path.join(exported, "index.html"), path.join(dist, "docs.html"));
cpSync(path.join(site, "_headers"), path.join(dist, "_headers"));

let files = 0;
let bytes = 0;
(function count(folder) {
  for (const name of readdirSync(folder)) {
    const full = path.join(folder, name);
    const info = statSync(full);
    if (info.isDirectory()) count(full);
    else {
      files += 1;
      bytes += info.size;
    }
  }
})(dist);
console.log(
  `build-docs-site: ${files} files, ${(bytes / 1e6).toFixed(1)} MB in ${path.relative(root, dist)}`
);
