import { describe, expect, test } from "bun:test";
import { createRefusalReporter, REPORT_EVERY_MS } from "./refusal-report";
import { TURNKEY_REFUSAL_ROUTE } from "./refusals";

// The browser's report of a refusal of Turnkey's (refusal-report.ts; the
// verification round's N-01): two words to Bench's own route, quietly.

function reporter() {
  const sent: { url: string; init: RequestInit }[] = [];
  let now = 1_000_000;
  const report = createRefusalReporter({
    fetch: async (url, init) => {
      sent.push({ url, init });
      return new Response(null, { status: 204 });
    },
    now: () => now,
  });
  return {
    report,
    sent,
    later: (ms: number) => {
      now += ms;
    },
  };
}

describe("the browser's report of Turnkey's refusals", () => {
  test("posts the refusal and the call, and nothing else, to Bench's own route, even as the page is left", () => {
    const { report, sent } = reporter();
    report("rate", "signTransaction");
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe(TURNKEY_REFUSAL_ROUTE);
    expect(sent[0].url).toBe("/api/turnkey/refused");
    expect(sent[0].init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      keepalive: true,
    });
    expect(JSON.parse(String(sent[0].init.body))).toEqual({
      refusal: "rate",
      call: "signTransaction",
    });
  });

  test("once a minute for each kind and call", () => {
    const { report, sent, later } = reporter();
    report("rate", "fetchWallets");
    report("rate", "fetchWallets");
    report("rate", "signTransaction");
    report("quota", "signTransaction");
    expect(sent).toHaveLength(3);
    later(REPORT_EVERY_MS - 1);
    report("rate", "fetchWallets");
    expect(sent).toHaveLength(3);
    later(1);
    report("rate", "fetchWallets");
    expect(sent).toHaveLength(4);
  });

  test("a report that fails, or can't be sent, is let go quietly", async () => {
    const failing = createRefusalReporter({
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect(() => failing("rate", "signTransaction")).not.toThrow();
    const missing = createRefusalReporter({
      fetch: () => {
        throw new Error("no fetch");
      },
    });
    expect(() => missing("quota", "fetchWallets")).not.toThrow();
    // The failure's promise settles without an unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
});
