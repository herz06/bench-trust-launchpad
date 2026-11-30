import { describe, expect, test } from "bun:test";
import type { AssertionJSON } from "../passkeys/wire";
import type { FetchLike } from "../trusted-sale/client";
import {
  cancelEmailChange,
  changeDisplayName,
  confirmEmailChange,
  fetchAccountSettings,
  SettingsRequestError,
  startEmailChange,
} from "./client";
import type { AccountSettings } from "./types";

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
    (caught: unknown) => caught as SettingsRequestError
  );

const SETTINGS: AccountSettings = {
  benchHandle: "lena",
  name: "Lena B",
  email: "lena@old.example",
  emailProven: true,
  emailOnFile: false,
  emailOnFileMasked: null,
  emailNewUntil: null,
  pendingEmail: "lena@new.example",
  codeExpiresAt: 1_762_900_723,
  resendAt: 1_762_900_183,
};
/** A member with nothing waiting. */
const SETTLED: AccountSettings = {
  ...SETTINGS,
  pendingEmail: null,
  codeExpiresAt: null,
  resendAt: null,
};

/** A current passkey's approval of the new address (app/lib/passkeys/settings-client.ts). */
const APPROVAL: AssertionJSON = {
  credentialId: "AQEBAQEBAQEBAQEBAQEBAQ",
  authenticatorData: "SZYN5YgOjGh0NBcPZHZgW4_krrmihjLHmVzzuoMdl2MFAAAAAA",
  clientDataJSON: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0In0",
  signature: "MEUCIQDdAiEA",
};

const post = (path: string, body: unknown): Call => ({
  path,
  init: {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  },
});

describe("a member's settings", () => {
  test("one GET, never from a copy", async () => {
    const server = bench(() => json(SETTINGS));
    expect(await fetchAccountSettings(server)).toEqual(SETTINGS);
    expect(server.calls).toEqual([
      { path: "/api/settings", init: { method: "GET", cache: "no-store" } },
    ]);
  });

  test("nulls are settings too: a member with nothing waiting, or with nothing at all", async () => {
    expect(await fetchAccountSettings(bench(() => json(SETTLED)))).toEqual(
      SETTLED
    );
    const bare: AccountSettings = {
      benchHandle: null,
      name: null,
      email: null,
      emailProven: false,
      emailOnFile: false,
      emailOnFileMasked: null,
      emailNewUntil: null,
      pendingEmail: null,
      codeExpiresAt: null,
      resendAt: null,
    };
    expect(await fetchAccountSettings(bench(() => json(bare)))).toEqual(bare);
    // An address on file Bench hasn't proven: only that there is one
    // (the re-check round's T-02-1-V1).
    const onFile: AccountSettings = { ...bare, emailOnFile: true };
    expect(await fetchAccountSettings(bench(() => json(onFile)))).toEqual(
      onFile
    );
  });

  test("the answer's ten fields, and nothing else it holds", async () => {
    const answered = await fetchAccountSettings(
      bench(() => json({ ...SETTINGS, id: "a-member", wallet: "an-address" }))
    );
    expect(answered).toEqual(SETTINGS);
    expect(Object.keys(answered)).toEqual([
      "benchHandle",
      "name",
      "email",
      "emailProven",
      "emailOnFile",
      "emailOnFileMasked",
      "emailNewUntil",
      "pendingEmail",
      "codeExpiresAt",
      "resendAt",
    ]);
  });

  test("no answer, or one that isn't a member's settings, is a failed request", async () => {
    const unreachable = await failure(
      fetchAccountSettings({
        fetch: async () => {
          throw new TypeError("fetch failed");
        },
      })
    );
    expect([
      unreachable.code,
      unreachable.status,
      unreachable.message,
      unreachable.retryAfterSeconds,
    ]).toEqual([
      "request_failed",
      0,
      "Bench didn't answer. Check your connection and try again.",
      null,
    ]);
    const without = (field: keyof AccountSettings) => {
      const rest: Partial<AccountSettings> = { ...SETTINGS };
      delete rest[field];
      return rest;
    };
    for (const answer of [
      () => new Response("<html>", { status: 200 }),
      () => json(null),
      () => json({}),
      () => json([SETTINGS]),
      () => json("settings"),
      // Each field must be there, and be a text, a time or null.
      () => json(without("benchHandle")),
      () => json(without("name")),
      () => json(without("email")),
      () => json(without("emailProven")),
      () => json(without("emailOnFile")),
      () => json(without("emailNewUntil")),
      () => json(without("pendingEmail")),
      () => json(without("codeExpiresAt")),
      () => json(without("resendAt")),
      () => json({ ...SETTINGS, emailProven: "yes" }),
      () => json({ ...SETTINGS, emailOnFile: "lena@old.example" }),
      () => json({ ...SETTINGS, emailNewUntil: "soon" }),
      () => json({ ...SETTINGS, benchHandle: 5 }),
      () => json({ ...SETTINGS, name: ["Lena B"] }),
      () => json({ ...SETTINGS, email: { address: "lena@old.example" } }),
      () => json({ ...SETTINGS, pendingEmail: true }),
      () => json({ ...SETTINGS, codeExpiresAt: "soon" }),
      () => json({ ...SETTINGS, resendAt: "1762900183" }),
      // A time must be a number one can count with.
      () =>
        new Response(JSON.stringify(SETTINGS).replace("1762900723", "1e999"), {
          status: 200,
        }),
      () =>
        new Response(JSON.stringify(SETTINGS).replace("1762900183", "-1e999"), {
          status: 200,
        }),
      // An error that came with a 200 is no settings.
      () => json({ error: { code: "unavailable", message: "Not now." } }),
    ]) {
      const unreadable = await failure(fetchAccountSettings(bench(answer)));
      expect([
        unreadable.code,
        unreadable.status,
        unreadable.message,
        unreadable.retryAfterSeconds,
      ]).toEqual(["request_failed", 0, "Bench's answer can't be read", null]);
    }
  });
});

describe("the four changes", () => {
  test("a new name goes out alone", async () => {
    const server = bench(() => json(SETTINGS));
    expect(await changeDisplayName("Lena B", server)).toEqual(SETTINGS);
    expect(server.calls).toEqual([
      post("/api/settings/name", { name: "Lena B" }),
    ]);
  });

  test("a new address goes out with a passkey's approval of it, and nothing else", async () => {
    const server = bench(() => json(SETTINGS));
    expect(
      await startEmailChange("lena@new.example", APPROVAL, server)
    ).toEqual(SETTINGS);
    expect(server.calls).toEqual([
      post("/api/settings/email", {
        email: "lena@new.example",
        approval: APPROVAL,
      }),
    ]);
  });

  test("the code goes out alone", async () => {
    const done = { ...SETTLED, email: "lena@new.example" };
    const server = bench(() => json(done));
    expect(await confirmEmailChange("123456", server)).toEqual(done);
    expect(server.calls).toEqual([
      post("/api/settings/email/confirm", { code: "123456" }),
    ]);
  });

  test("a cancel sends nothing but an empty object", async () => {
    const server = bench(() => json(SETTLED));
    expect(await cancelEmailChange(server)).toEqual(SETTLED);
    expect(server.calls).toEqual([post("/api/settings/email/cancel", {})]);
    expect(server.calls[0].init.body).toBe("{}");
  });

  test("each asks its own route once, and none asks again by itself", async () => {
    const server = bench(() => json(SETTINGS));
    await fetchAccountSettings(server);
    await changeDisplayName("Lena B", server);
    await startEmailChange("lena@new.example", APPROVAL, server);
    await confirmEmailChange("123456", server);
    await cancelEmailChange(server);
    expect(
      server.calls.map(({ path, init }) => `${init.method} ${path}`)
    ).toEqual([
      "GET /api/settings",
      "POST /api/settings/name",
      "POST /api/settings/email",
      "POST /api/settings/email/confirm",
      "POST /api/settings/email/cancel",
    ]);
  });
});

describe("a refusal", () => {
  test("is told with the server's code, its sentence and its status", async () => {
    const refused = await failure(
      confirmEmailChange(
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
    expect(refused).toBeInstanceOf(SettingsRequestError);
    expect(refused).toBeInstanceOf(Error);
    expect(refused.name).toBe("SettingsRequestError");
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
      startEmailChange(
        "lena@new.example",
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
    expect([refused.code, refused.status, refused.retryAfterSeconds]).toEqual([
      "code_just_sent",
      429,
      42,
    ]);
    // No wait at all is a wait of nothing, not none.
    const none = await failure(
      startEmailChange(
        "lena@new.example",
        APPROVAL,
        bench(() =>
          json({ error: { code: "code_just_sent", retryAfterSeconds: 0 } }, 429)
        )
      )
    );
    expect(none.retryAfterSeconds).toBe(0);
    // A wait that isn't a number one can count with is none.
    for (const seconds of ['"soon"', "null", "[42]", "true", "1e999"]) {
      const odd = await failure(
        startEmailChange(
          "lena@new.example",
          APPROVAL,
          bench(
            () =>
              new Response(
                `{"error":{"code":"code_just_sent","retryAfterSeconds":${seconds}}}`,
                { status: 429 }
              )
          )
        )
      );
      expect([odd.code, odd.retryAfterSeconds]).toEqual([
        "code_just_sent",
        null,
      ]);
    }
  });

  test("a refusal that answers with settings is a refusal all the same", async () => {
    const refused = await failure(
      changeDisplayName(
        "Lena B",
        bench(() => json(SETTINGS, 403))
      )
    );
    expect([refused.code, refused.status, refused.message]).toEqual([
      "request_failed",
      403,
      "Bench answered 403",
    ]);
  });

  test("an error page without Bench's words is told by its status", async () => {
    const plain = await failure(
      cancelEmailChange(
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
