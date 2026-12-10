import "../../app/lib/server/test-env";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

/**
 * The devnet scripts run under node (`npm run close-and-launch:devnet` and
 * the others), not Bun: each one's whole import graph must load there, with
 * scripts/resolve-ts.mjs and --experimental-transform-types. Node resolves
 * less than Bun and Next do. From 2026-11-28 to 2026-12-10 the
 * close-and-launch script reached `next/headers` through the session's
 * module and stopped before its first line, and no test saw it: the
 * end-to-end tests load the same modules under Bun.
 *
 * Each script is started the way its `npm run` line starts it, without the
 * line's env file (the tests' settings stand in), and with an argument it
 * doesn't know: it refuses that right after its imports, before it reads a
 * setting, the database or the chain. Skipped without node.
 */
const NODE = Bun.which("node");
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const { scripts } = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8")
) as { scripts: Record<string, string> };

/** The arguments of an `npm run` line that starts node, without its env file. */
function nodeArgumentsOf(name: string): string[] {
  const [program, ...args] = scripts[name].split(" ");
  expect(program).toBe("node");
  return args.filter((arg) => !arg.startsWith("--env-file"));
}

const DEVNET_SCRIPTS = [
  "close-and-launch:devnet",
  "pull:devnet",
  "trade:devnet",
  "trusted-sale:devnet",
] as const;

const run = NODE ? describe : describe.skip;

run("the devnet scripts under node", () => {
  for (const name of DEVNET_SCRIPTS)
    test(`npm run ${name} loads its whole import graph and refuses an unknown argument with its usage`, () => {
      const result = spawnSync(
        NODE!,
        [...nodeArgumentsOf(name), "--no-such-step"],
        { cwd: ROOT, encoding: "utf8", timeout: 60_000 }
      );
      expect(result.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
      expect(result.stderr).toContain(`usage: npm run ${name}`);
      expect(result.stdout).toBe("");
      expect(result.status).toBe(2);
    }, 60_000);
});
