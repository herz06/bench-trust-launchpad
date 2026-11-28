import "./test-env";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { register } from "../../../instrumentation";

/**
 * Next's `register()` (instrumentation.ts): the server keys' check at start
 * (server-keys.ts, whose own tests cover what it refuses), on Node.js only.
 */

afterEach(() => {
  delete process.env.NEXT_RUNTIME;
});

describe("register()", () => {
  test("on the edge runtime it does nothing", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    process.env.NEXT_RUNTIME = "edge";
    await register();
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  test("on Node.js it checks the keys: the tests' settings name none, which development allows, and the line names no key", async () => {
    const info = spyOn(console, "info").mockImplementation(() => {});
    process.env.NEXT_RUNTIME = "nodejs";
    await register();
    expect(info).toHaveBeenCalledTimes(1);
    expect(String(info.mock.calls[0][0])).toBe(
      "[server-keys] no bench_payer and no approval key loaded; neither signs before the program's settings on the chain name them"
    );
    info.mockRestore();
  });
});
