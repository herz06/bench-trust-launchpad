import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { notLoopbackDatabase } from "./loopback-database";

/**
 * The dev scripts take only a database on this machine (loopback-database.ts;
 * the second review's H-34): dev members and generated members, with wallets
 * anyone can derive, never go into one with real members.
 */

describe("a database on this machine", () => {
  test("localhost, 127.0.0.0/8 and ::1, however the URL writes them", () => {
    for (const url of [
      "postgres://postgres:postgres@localhost:5433/bench",
      "postgresql://postgres@LOCALHOST/bench",
      "postgres://postgres:postgres@127.0.0.1:5433/bench",
      "postgres://u@127.12.0.9/db",
      "postgres://u@[::1]:5433/db",
      "postgres://u@[0:0:0:0:0:0:0:1]/db",
      "postgres://u@[::ffff:127.0.0.1]/db",
    ])
      expect({ url, refused: notLoopbackDatabase(url) }).toEqual({
        url,
        refused: null,
      });
  });

  test("any other host is refused, and the reason names no part of the URL", () => {
    for (const url of [
      "postgres://bench:secret-password@db.bench.markets:5432/bench",
      "postgres://u@203.0.113.7/db",
      "postgres://u@10.0.0.5/db",
      "postgres://u@[2001:db8::1]/db",
      "postgres://u@[::ffff:203.0.113.7]/db",
      // Resolves elsewhere, or tries several hosts.
      "postgres://u@localhost.attacker.example/db",
      "postgres://u@localhost,db.bench.markets/db",
      // Not written as an address: getaddrinfo would read 127.1 as loopback, but nothing here guesses.
      "postgres://u@127.1/db",
      "postgres://u@2130706433/db",
    ]) {
      const refused = notLoopbackDatabase(url);
      expect({ url, refused }).toEqual({
        url,
        refused:
          "only a database on this machine (localhost, 127.0.0.1 or ::1): never one with real members",
      });
    }
    expect(notLoopbackDatabase("postgres:///bench")).toBe(
      "DATABASE_URL names no host: only one on this machine"
    );
    expect(notLoopbackDatabase("not a url")).toBe("DATABASE_URL isn't a URL");
    for (const url of [
      "postgres://bench:secret-password@db.bench.markets:5432/bench",
      "not a url with secret-password",
    ])
      expect(notLoopbackDatabase(url)).not.toContain("secret-password");
  });
});

/** The script itself, under node, as `npm run dev:members` runs it. Skipped without node. */
const NODE = Bun.which("node");
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const run = NODE ? describe : describe.skip;

run("npm run dev:members", () => {
  test("refuses a database that isn't on this machine before it connects, exit code 1", () => {
    const started = Date.now();
    const result = spawnSync(
      NODE!,
      [
        "--conditions=react-server",
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "--import",
        "./scripts/resolve-ts.mjs",
        "scripts/dev-members.ts",
        // TEST-NET-3: a connection would hang here, not fail.
        "postgres://postgres:secret-password@203.0.113.7:5432/bench",
      ],
      { cwd: ROOT, encoding: "utf8", timeout: 60_000 }
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "[dev-members] refused: only a database on this machine (localhost, 127.0.0.1 or ::1): never one with real members"
    );
    expect(result.stderr).not.toContain("secret-password");
    expect(result.stdout).toBe("");
    // At once: no connection was tried.
    expect(Date.now() - started).toBeLessThan(30_000);
  }, 60_000);
});
