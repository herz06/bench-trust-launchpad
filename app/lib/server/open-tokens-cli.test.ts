import "./test-env";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

/**
 * The job and the dev trigger run under node (npm run open-tokens, npm run
 * dev:connect), not Bun: their whole import graph must load there, with
 * scripts/resolve-ts.mjs and --experimental-transform-types (the generated
 * client's folder imports and enums). Skipped without node (WSL has none; CI
 * and Windows do).
 */
const NODE = Bun.which("node");
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const NODE_FLAGS = [
  "--conditions=react-server",
  "--experimental-transform-types",
  "--disable-warning=ExperimentalWarning",
  "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
  "--import",
  "./scripts/resolve-ts.mjs",
];

function runScript(script: string, args: string[]) {
  const result = spawnSync(NODE!, [...NODE_FLAGS, script, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const run = NODE ? describe : describe.skip;

run("the scripts under node", () => {
  test("open-tokens --help loads the job's whole import graph and prints the usage", () => {
    const { code, stdout, stderr } = runScript("scripts/open-tokens.ts", [
      "--help",
    ]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("npm run open-tokens -- --dry-run");
  }, 60_000);

  test("open-tokens refuses an unknown argument with the usage, exit code 2", () => {
    const { code, stderr } = runScript("scripts/open-tokens.ts", ["--yes"]);
    expect(code).toBe(2);
    expect(stderr).toContain("Unknown argument: --yes");
    expect(stderr).toContain("--max-sol <SOL>");
  }, 60_000);

  test("dev-connect loads its import graph and refuses without two handles", () => {
    const usage =
      "usage: npm run dev:connect -- [--connect-only] <handleA> <handleB>";
    const { code, stderr } = runScript("scripts/dev-connect.ts", ["only-one"]);
    expect(code).toBe(2);
    expect(stderr).toContain(usage);
    // --connect-only is a flag, not a handle: one handle is still refused.
    const flagged = runScript("scripts/dev-connect.ts", [
      "--connect-only",
      "only-one",
    ]);
    expect(flagged.code).toBe(2);
    expect(flagged.stderr).toContain(usage);
  }, 60_000);

  test("trusted-sale:devnet loads its import graph and refuses an unknown argument", () => {
    const { code, stderr } = runScript("scripts/trusted-sale-devnet.ts", [
      "--yes",
    ]);
    expect(code).toBe(2);
    expect(stderr).toContain("unknown argument --yes");
    expect(stderr).toContain("npm run trusted-sale:devnet --");
  }, 60_000);
});
