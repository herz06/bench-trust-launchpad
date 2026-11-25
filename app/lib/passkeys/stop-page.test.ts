import { describe, expect, test } from "bun:test";
import { SignInError } from "./sign-in-steps";
import {
  askStopOptions,
  freshStopOptions,
  readStopOptions,
  readStopResult,
  STOP_OPTIONS_FRESH_MS,
  STOP_START,
  stopAfter,
  stopView,
  stopWithPasskey,
  type StopEvent,
  type StopState,
} from "./stop-page";
import type { AssertionJSON, AssertionOptionsJSON } from "./wire";

const OPTIONS: AssertionOptionsJSON = {
  challenge: "s".repeat(43),
  rpId: "bench.markets",
  allowCredentials: [],
  timeoutMs: 120_000,
};
const ASSERTION: AssertionJSON = {
  credentialId: "Y3JlZGVudGlhbC0x",
  authenticatorData: "YXV0aERhdGE",
  clientDataJSON: "Y2xpZW50RGF0YQ",
  signature: "c2lnbmF0dXJl",
};
const STOPPED = {
  requestedAt: "2026-12-02T14:05:00.000Z",
  activatesAt: "2026-12-09T14:05:00.000Z",
};

const after = (...events: StopEvent[]): StopState =>
  events.reduce(stopAfter, STOP_START);
const shown = (state: StopState, supported = true) =>
  stopView(state, { supported, timeZone: "UTC" });

describe("the stop page", () => {
  test("says what it stops, with what, and what it never asks for", () => {
    const view = shown(STOP_START);
    expect(view.title).toBe("Stop a new passkey");
    expect(view.text).toEqual([
      "This stops a new passkey that was requested for your Bench account. Any passkey you already have can stop it.",
      "Bench never asks for your X login or a code on this page.",
    ]);
    expect(view.hint).toBe(
      "On a computer, a passkey on your phone works too: choose it in the prompt and scan the QR code."
    );
    expect(view.primary).toEqual({
      action: "stop",
      label: "Stop it with your passkey",
      disabled: false,
    });
    expect(view.error).toBeNull();
  });

  test("waits for the passkey with the button held", () => {
    expect(shown(after({ kind: "busy" })).primary).toEqual({
      action: "stop",
      label: "Waiting for your passkey…",
      disabled: true,
    });
  });

  test("a stopped request, with its date in the member's time", () => {
    const view = shown(
      after({ kind: "busy" }, { kind: "result", result: { stopped: STOPPED } })
    );
    expect(view.title).toBe("Stopped");
    expect(view.text[0]).toBe(
      "Stopped: the passkey requested on Dec 2, 14:05 won't work."
    );
    expect(view.primary.action).toBe("home");
  });

  test("nothing waiting is said as plainly", () => {
    const view = shown(
      after({ kind: "busy" }, { kind: "result", result: { stopped: null } })
    );
    expect(view.title).toBe("Nothing to stop");
    expect(view.text).toEqual(["No new passkey was waiting."]);
  });

  test("a wrong passkey or too many tries: Bench's sentence, and the button again", () => {
    for (const code of ["wrong_passkey", "rate_limited"] as const) {
      const state = after(
        { kind: "busy" },
        { kind: "refused", code, message: `Refused: ${code}.` }
      );
      expect(state).toEqual({ at: "ready", error: `Refused: ${code}.` });
      expect(shown(state).primary.disabled).toBe(false);
      expect(shown(state).error).toBe(`Refused: ${code}.`);
    }
  });

  test("a prompt that didn't finish says where else to open the page", () => {
    const state = after(
      { kind: "busy" },
      {
        kind: "refused",
        code: "prompt_failed",
        message: "The passkey prompt was cancelled or timed out",
      }
    );
    expect(shown(state).error).toBe(
      "The passkey prompt was cancelled or timed out. If no prompt appeared, open this page in Safari or Chrome."
    );
  });

  test("a browser without passkeys keeps the text and offers no button that can't work", () => {
    const view = shown(STOP_START, false);
    expect(view.title).toBe("Passkeys don't work in this browser");
    expect(view.text).toContain(
      "Bench never asks for your X login or a code on this page."
    );
    expect(view.text.at(-1)).toBe(
      "This browser can't use passkeys: open this page in Safari or Chrome."
    );
    expect(view.primary.action).toBe("home");
  });
});

describe("Bench's answers on the stop page", () => {
  test("the prompt's options", () => {
    expect(readStopOptions({ options: OPTIONS })).toEqual({ options: OPTIONS });
    expect(
      readStopOptions({ options: { ...OPTIONS, challenge: "x" } })
    ).toBeNull();
    expect(readStopOptions(OPTIONS)).toBeNull();
  });

  test("what the stop did", () => {
    expect(readStopResult({ stopped: null })).toEqual({ stopped: null });
    expect(readStopResult({ stopped: STOPPED })).toEqual({ stopped: STOPPED });
    for (const json of [null, {}, { stopped: {} }, { stopped: "yes" }])
      expect(readStopResult(json)).toBeNull();
  });
});

/** What a press that should fail threw. */
const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as SignInError
  );

describe("the press", () => {
  type Call = { path: string; body: unknown };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  /** Bench answering `answers` in turn; every call noted. */
  const bench = (...answers: Response[]) => {
    const calls: Call[] = [];
    return {
      calls,
      fetch: async (path: string, init?: RequestInit) => {
        calls.push({
          path,
          body: init?.body ? JSON.parse(String(init.body)) : undefined,
        });
        const answer = answers.shift();
        if (!answer) throw new Error("no more answers");
        return answer;
      },
    };
  };

  test("a fresh challenge, the passkey signs it, and Bench stops the request", async () => {
    const server = bench(
      json({ options: OPTIONS }),
      json({ stopped: STOPPED })
    );
    const prompted: AssertionOptionsJSON[] = [];
    const result = await stopWithPasskey({
      fetch: server.fetch,
      approve: async (options) => {
        prompted.push(options);
        return { assertion: ASSERTION };
      },
    });
    expect(result).toEqual({ stopped: STOPPED });
    expect(prompted).toEqual([OPTIONS]);
    expect(server.calls).toEqual([
      { path: "/api/passkey-stop/options", body: {} },
      { path: "/api/passkey-stop", body: { assertion: ASSERTION } },
    ]);
  });

  test("a refused challenge opens no prompt", async () => {
    const server = bench(
      json({ error: { code: "rate_limited", message: "Wait a minute." } }, 429)
    );
    let prompts = 0;
    const caught = await failure(
      stopWithPasskey({
        fetch: server.fetch,
        approve: async () => {
          prompts += 1;
          return { assertion: ASSERTION };
        },
      })
    );
    expect(caught).toBeInstanceOf(SignInError);
    expect(caught.code).toBe("rate_limited");
    expect(prompts).toBe(0);
  });

  test("a prompt that didn't finish sends nothing more", async () => {
    const server = bench(json({ options: OPTIONS }));
    const caught = await failure(
      stopWithPasskey({
        fetch: server.fetch,
        approve: async () => {
          throw new Error("The passkey prompt was cancelled or timed out");
        },
      })
    );
    expect(caught.code).toBe("prompt_failed");
    expect(caught.message).toBe(
      "The passkey prompt was cancelled or timed out"
    );
    expect(server.calls).toHaveLength(1);
  });

  test("a passkey Bench doesn't know is Bench's refusal", async () => {
    const server = bench(
      json({ options: OPTIONS }),
      json(
        {
          error: {
            code: "wrong_passkey",
            message: "That passkey can't stop it.",
          },
        },
        403
      )
    );
    const caught = await failure(
      stopWithPasskey({
        fetch: server.fetch,
        approve: async () => ({ assertion: ASSERTION }),
      })
    );
    expect(caught.code).toBe("wrong_passkey");
    expect(caught.message).toBe("That passkey can't stop it.");
  });

  test("options asked for ahead open the prompt with nothing sent first", async () => {
    const server = bench(json({ stopped: null }));
    const order: string[] = [];
    const result = await stopWithPasskey(
      {
        fetch: async (path, init) => {
          order.push(path);
          return server.fetch(path, init);
        },
        approve: async () => {
          order.push("prompt");
          return { assertion: ASSERTION };
        },
      },
      OPTIONS
    );
    expect(result).toEqual({ stopped: null });
    expect(order).toEqual(["prompt", "/api/passkey-stop"]);
  });

  test("asking ahead is the options request alone", async () => {
    const server = bench(json({ options: OPTIONS }));
    expect(await askStopOptions(server.fetch)).toEqual(OPTIONS);
    expect(server.calls).toEqual([
      { path: "/api/passkey-stop/options", body: {} },
    ]);
  });

  test("options asked for ahead count for 4 minutes, Bench's 5 less a margin", () => {
    const at = 1_000_000;
    const prepared = { options: OPTIONS, at };
    expect(STOP_OPTIONS_FRESH_MS).toBe(240_000);
    expect(freshStopOptions(prepared, at)).toEqual(OPTIONS);
    expect(freshStopOptions(prepared, at + STOP_OPTIONS_FRESH_MS - 1)).toEqual(
      OPTIONS
    );
    expect(freshStopOptions(prepared, at + STOP_OPTIONS_FRESH_MS)).toBeNull();
    expect(freshStopOptions(prepared, at - 1)).toBeNull();
    expect(freshStopOptions(null, at)).toBeNull();
  });
});
