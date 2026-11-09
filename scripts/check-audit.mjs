// Fails if `npm audit` finds an advisory in the production dependencies that
// scripts/reviewed-advisories.json doesn't cover: a new advisory, a reviewed
// one in a package path the review didn't cover, or one whose severity
// changed. Each review holds only where it was made (for the Turbo SDK's
// dependencies: inside the sandboxed upload worker), so a new path needs a new
// look. Reviewed advisories that npm no longer reports are only listed, to
// be removed. Needs the npm registry (network).
//
//   npm run check:audit

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const REVIEWED = "scripts/reviewed-advisories.json";

function fail(message) {
  console.error(`[check-audit] ${message}`);
  process.exit(1);
}

// Through the npm that runs this script (`npm run`), else npm on the PATH.
const npmCli = process.env.npm_execpath;
const auditArgs = ["audit", "--omit=dev", "--json"];
const run = npmCli?.endsWith(".js")
  ? spawnSync(process.execPath, [npmCli, ...auditArgs], { encoding: "utf8" })
  : spawnSync("npm", auditArgs, {
      encoding: "utf8",
      shell: process.platform === "win32",
    });
let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  fail(`npm audit gave no report (exit code ${run.status})`);
}
if (report.error || !report.vulnerabilities) {
  fail(
    `npm audit failed: ${report.error?.summary ?? "no vulnerabilities field"}`
  );
}

/** Every advisory npm reports, once per package path. */
const found = [];
for (const entry of Object.values(report.vulnerabilities)) {
  for (const via of entry.via) {
    // A string names a vulnerable dependency, reported in its own entry.
    if (typeof via !== "object") continue;
    const id = String(via.url).match(/GHSA(-[0-9a-z]{4}){3}/)?.[0];
    if (!id)
      fail(`npm audit reported an advisory without a GHSA id: ${via.url}`);
    for (const path of entry.nodes) {
      found.push({
        id,
        package: via.name,
        severity: via.severity,
        title: via.title,
        path,
      });
    }
  }
}

const reviewed = JSON.parse(readFileSync(REVIEWED, "utf8")).advisories;
const reviewOf = (advisory) =>
  reviewed.find((r) => r.id === advisory.id && r.package === advisory.package);

const problems = [];
for (const advisory of found) {
  const review = reviewOf(advisory);
  const where = `${advisory.id} ${advisory.package} (${advisory.severity}) at ${advisory.path}: ${advisory.title}`;
  if (!review) problems.push(`not reviewed: ${where}`);
  else if (!review.paths.includes(advisory.path))
    problems.push(`reviewed, but not at this path: ${where}`);
  else if (review.severity !== advisory.severity)
    problems.push(`reviewed as ${review.severity}, now: ${where}`);
}

const stale = reviewed.filter(
  (r) => !found.some((a) => a.id === r.id && a.package === r.package)
);
for (const review of stale) {
  console.log(
    `[check-audit] no longer reported, remove it from ${REVIEWED}: ${review.id} ${review.package}`
  );
}

const ids = new Set(found.map((a) => a.id));
if (problems.length > 0) {
  for (const problem of problems) console.error(`[check-audit] ${problem}`);
  fail(
    `${problems.length} finding(s) need a review: fix them, or add them to ${REVIEWED} with a reason`
  );
}
console.log(
  `[check-audit] ${ids.size} advisories in the production dependencies, all reviewed (${REVIEWED})`
);
