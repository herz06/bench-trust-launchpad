import "./test-env";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

/**
 * The catch-up job runs under node (npm run settle-sales), not Bun: its whole
 * import graph must load there, with scripts/resolve-ts.mjs and
 * --experimental-transform-types (the generated client's folder imports and
 * enums). Skipped without node (WSL has none; CI and Windows do).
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

function runScript(args: string[]) {
  const result = spawnSync(
    NODE!,
    [...NODE_FLAGS, "scripts/settle-sales.ts", ...args],
    { cwd: ROOT, encoding: "utf8", timeout: 60_000 }
  );
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}

const run = NODE ? describe : describe.skip;

run("settle-sales under node", () => {
  test("--help loads the job's whole import graph and prints the usage", () => {
    const { code, stdout, stderr } = runScript(["--help"]);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(stdout).toContain("npm run settle-sales -- --dry-run");
    expect(stdout).toContain("npm run settle-sales -- --run --max-sol <SOL>");
  }, 60_000);

  test("an unknown argument is refused with the usage, exit code 2", () => {
    const { code, stdout, stderr } = runScript(["--yes"]);
    expect(code).toBe(2);
    expect(stderr).toContain("Unknown argument: --yes");
    expect(stderr).toContain("--max-sol <SOL>");
    expect(stdout).toBe("");
  }, 60_000);

  test("--run without --max-sol is refused before anything is read or sent", () => {
    const { code, stdout, stderr } = runScript(["--run"]);
    expect(code).toBe(2);
    expect(stderr).toContain("--run needs --max-sol");
    expect(stdout).toBe("");
  }, 60_000);
});

describe("npm run settle-sales", () => {
  test("runs the script the way the other jobs run: under node, with the server's settings", () => {
    const { scripts } = JSON.parse(
      readFileSync(new URL("../../../package.json", import.meta.url), "utf8")
    ) as { scripts: Record<string, string> };
    expect(scripts["settle-sales"]).toBe(
      scripts["open-tokens"].replace(
        "scripts/open-tokens.ts",
        "scripts/settle-sales.ts"
      )
    );
  });
});
