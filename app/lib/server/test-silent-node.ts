import { spyOn } from "bun:test";

/**
 * A node that never answers (the second review's T12, for H-33): every
 * JSON-RPC request to it waits for ever, and heeds no abort, except the
 * methods `answered` gives a result for. Only the time limits Bench puts
 * around each call can end a request to it. `asked` lists the methods asked,
 * in order; `restore` puts the real fetch back.
 */
export function silentNode(answered: Record<string, unknown> = {}) {
  const asked: string[] = [];
  const spy = spyOn(globalThis, "fetch").mockImplementation((async (
    _input: unknown,
    init?: RequestInit
  ) => {
    const body = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
    };
    asked.push(body.method);
    if (Object.hasOwn(answered, body.method))
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: answered[body.method],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    return new Promise<Response>(() => {});
  }) as typeof fetch);
  return { asked, restore: () => spy.mockRestore() };
}

/** A simulation's answer that passes: no error, nothing logged. */
export const SIMULATION_PASSED = {
  context: { slot: 1 },
  value: {
    err: null,
    logs: [],
    accounts: null,
    returnData: null,
    unitsConsumed: 1,
  },
};
