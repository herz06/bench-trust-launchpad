import { describe, expect, test } from "bun:test";
import type { FetchLike } from "../trusted-sale/client";
import {
  acceptTerms,
  confirmEmail,
  fetchOnboarding,
  OnboardingRequestError,
  saveSignUp,
} from "./client";
import type { OnboardingState } from "./types";

type Call = { path: string; init: RequestInit };

/** Bench's server, as far as the helpers ask it: every call is noted and answered by `answer`. */
function bench(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch: FetchLike = async (path, init) => {
    const call = { path, init: init ?? {} };
    calls.push(call);
    return answer(call);
  };
  return { fetch, calls };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const failure = (work: Promise<unknown>) =>
  work.then(
    () => {
      throw new Error("expected a failure");
    },
    (caught: unknown) => caught as OnboardingRequestError
  );

const STATE: OnboardingState = {
  terms: { version: "draft-2026-11-11", accepted: true },
  onboarded: false,
  profile: {
    benchHandle: "lena",
    name: "Lena B",
    xHandle: "lena_x",
    xName: "Lena",
  },
  pendingEmail: "lena@example.com",
  codeExpiresAt: 1_762_900_723,
  resendAt: 1_762_900_183,
};

const post = (path: string, body: unknown): Call => ({
  path,
  init: {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  },
});

/** A passkey's answer over the address's challenge (passkeys/settings-client.ts: approveEmailChange). */
const APPROVAL = {
  credentialId: "Y3JlZA",
  authenticatorData: "YXV0aA",
  clientDataJSON: "Y2xpZW50",
  signature: "c2ln",
};

describe("where a member stands with signing up", () => {
  test("one GET, never from a copy", async () => {
    const server = bench(() => json(STATE));
    expect(await fetchOnboarding(server)).toEqual(STATE);
    expect(server.calls).toEqual([
      { path: "/api/onboarding", init: { method: "GET", cache: "no-store" } },
    ]);
  });

  test("no answer, or one that isn't a state, is a failed request", async () => {
    const unreachable = await failure(
      fetchOnboarding({
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      })
    );
    expect([unreachable.code, unreachable.status]).toEqual([
      "request_failed",
      0,
    ]);
    for (const answer of [
      new Response("<html>", { status: 200 }),
      json(null),
      json({}),
      json({ terms: { version: "v", accepted: true } }),
    ]) {
      const unreadable = await failure(fetchOnboarding(bench(() => answer)));
      expect(unreadable.code).toBe("request_failed");
    }
  });
});

describe("the three steps", () => {
  test("accepting the terms names the version the page showed", async () => {
    const server = bench(() => json(STATE));
    expect(await acceptTerms("draft-2026-11-11", server)).toEqual(STATE);
    expect(server.calls).toEqual([
      post("/api/onboarding/terms", { version: "draft-2026-11-11" }),
    ]);
  });

  test("the handle, the name, the address and the passkey's approval of it go out, and nothing else", async () => {
    const server = bench(() => json(STATE));
    const input = {
      benchHandle: "lena",
      name: "Lena B",
      email: "lena@example.com",
      // Whatever else an object passed here holds stays in the browser.
      code: "123456",
    };
    expect(await saveSignUp(input, APPROVAL, server)).toEqual(STATE);
    expect(server.calls).toEqual([
      post("/api/onboarding/profile", {
        benchHandle: "lena",
        name: "Lena B",
        email: "lena@example.com",
        approval: APPROVAL,
      }),
    ]);
  });

  test("the code goes out alone", async () => {
    const done = { ...STATE, onboarded: true, pendingEmail: null };
    const server = bench(() => json(done));
    expect(await confirmEmail("123456", server)).toEqual(done);
    expect(server.calls).toEqual([
      post("/api/onboarding/confirm", { code: "123456" }),
    ]);
  });
});

describe("a refusal", () => {
  test("is told with the server's code, its sentence and its status", async () => {
    const refused = await failure(
      confirmEmail(
        "123456",
        bench(() =>
          json(
            {
              error: {
                code: "email_taken",
                message:
                  "That email address is already used on Bench. Use another one.",
              },
            },
            409
          )
        )
      )
    );
    expect(refused).toBeInstanceOf(OnboardingRequestError);
    expect([
      refused.code,
      refused.status,
      refused.message,
      refused.retryAfterSeconds,
    ]).toEqual([
      "email_taken",
      409,
      "That email address is already used on Bench. Use another one.",
      null,
    ]);
  });

  test("a code that was just sent says how long to wait", async () => {
    const refused = await failure(
      saveSignUp(
        { benchHandle: "lena", name: "Lena B", email: "lena@example.com" },
        APPROVAL,
        bench(() =>
          json(
            {
              error: {
                code: "code_just_sent",
                message: "A code was just sent.",
                retryAfterSeconds: 42,
              },
            },
            429
          )
        )
      )
    );
    expect([refused.code, refused.retryAfterSeconds]).toEqual([
      "code_just_sent",
      42,
    ]);
    // A wait that isn't a number is none.
    const odd = await failure(
      saveSignUp(
        { benchHandle: "lena", name: "Lena B", email: "lena@example.com" },
        APPROVAL,
        bench(() =>
          json(
            { error: { code: "code_just_sent", retryAfterSeconds: "soon" } },
            429
          )
        )
      )
    );
    expect(odd.retryAfterSeconds).toBeNull();
  });

  test("an error page without Bench's words is told by its status", async () => {
    const plain = await failure(
      acceptTerms(
        "draft-2026-11-11",
        bench(() => new Response("Bad gateway", { status: 502 }))
      )
    );
    expect([plain.code, plain.status, plain.message]).toEqual([
      "request_failed",
      502,
      "Bench answered 502",
    ]);
  });
});
