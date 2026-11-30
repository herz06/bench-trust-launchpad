import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { DISPLAY_NAME_RULE, EMAIL_RULE } from "../onboarding/rules";
import type { AccountSettings, SettingsErrorPayload } from "../settings/types";
import {
  cancelEmailChange,
  changeDisplayName,
  confirmEmailChange,
  SettingsError,
  startEmailChange,
} from "./account-settings";
import {
  handleAccountSettings,
  handleCancelEmailChange,
  handleChangeDisplayName,
  handleConfirmEmailChange,
  handleStartEmailChange,
  handleUndoEmailChange,
  type SettingsAction,
  type SettingsHandlerDependencies,
} from "./account-settings-handlers";

const ORIGIN = "http://localhost:3002";
const ME = "11111111-1111-4111-8111-111111111111";
const SETTINGS: AccountSettings = {
  benchHandle: "lena.k",
  name: "Lena K.",
  email: "lena@old.example",
  emailProven: true,
  emailOnFile: false,
  emailOnFileMasked: null,
  emailNewUntil: null,
  pendingEmail: "lena@new.example",
  codeExpiresAt: 1_794_400_600,
  resendAt: 1_794_400_060,
};
/** The undo link a confirmed change hands the replaced address's mail. */
/** What account-settings.ts answers when the notice to the replaced address didn't go out. */
const NOTICE_UNSENT =
  "The mail to your current address couldn't be sent, so your address wasn't changed. Your code still works: please try again later.";

const UNDO = {
  member: ME,
  token: "T".repeat(43),
  until: new Date("2026-12-05T10:00:00.000Z"),
};
/** Stands for what must never reach a log or an answer. */
const SECRET = "lena@new.example typed 482913 as Lena K.";

let asked: string[];
let errors: string[];
let spy: ReturnType<typeof spyOn>;
beforeEach(() => {
  asked = [];
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  spy.mockRestore();
  // Whatever a test did: every line is a route's name with a fixed ending
  // or a refusal's code, or the one line about a notice. None holds an
  // address, a code, a name, a member or anything an error said.
  for (const line of errors)
    expect(line).toMatch(
      /^\[settings\] ((state|name|email|confirm|cancel|undo) (failed|refused: [a-z_]+)|notice not sent)$/
    );
});

function deps(
  overrides: Partial<SettingsHandlerDependencies> = {}
): SettingsHandlerDependencies {
  return {
    sameOrigin: (request) => request.headers.get("origin") === ORIGIN,
    member: async () => ({ id: ME, setUp: true }),
    allow: (memberId, what) => {
      asked.push(`allow ${what} ${memberId}`);
      return true;
    },
    settings: async (memberId) => {
      asked.push(`settings ${memberId}`);
      return SETTINGS;
    },
    changeDisplayName: async (memberId, name) => {
      asked.push(`changeDisplayName ${memberId} ${JSON.stringify(name)}`);
    },
    startEmailChange: async (memberId, email) => {
      asked.push(`startEmailChange ${memberId} ${JSON.stringify(email)}`);
    },
    confirmEmailChange: async (memberId, code, tellReplaced) => {
      asked.push(`confirmEmailChange ${memberId} ${code}`);
      // As account-settings.ts does: the address it replaces is told first,
      // and the change stands only once that mail went out.
      let sent = false;
      try {
        sent = (await tellReplaced("lena@old.example", UNDO)) === true;
      } catch {
        // Nothing went out.
      }
      if (!sent)
        throw new SettingsError("notice_unavailable", 503, NOTICE_UNSENT);
      return { previousEmail: "lena@old.example", undo: UNDO };
    },
    confirmOnFile: async (memberId) => {
      asked.push(`confirmOnFile ${memberId}`);
    },
    cancelEmailChange: async (memberId) => {
      asked.push(`cancelEmailChange ${memberId}`);
    },
    mailEmailChanged: async (to, undo) => {
      asked.push(
        `mailEmailChanged ${to}${undo ? ` undo ${undo.token.slice(0, 4)}` : ""}`
      );
      return true;
    },
    undoEmailChange: async (member, token) => {
      asked.push(`undoEmailChange ${member} ${token.slice(0, 4)}`);
      return { replaced: "lena@new.example" };
    },
    mailEmailChangedBack: async (to) => {
      asked.push(`mailEmailChangedBack ${to}`);
      return true;
    },
    allowUndo: () => {
      asked.push("allowUndo");
      return true;
    },
    ...overrides,
  };
}

/** A page's own GET: a browser sends no origin with it. */
const get = (path: string) => new Request(`${ORIGIN}${path}`);
const post = (path: string, body: unknown, origin: string | null = ORIGIN) =>
  new Request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(origin === null ? {} : { origin }),
    },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
/** A refusal's status and code; its answer is private and holds nothing but the error. */
const refused = async (response: Response) => {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = (await response.json()) as SettingsErrorPayload;
  expect(Object.keys(body)).toEqual(["error"]);
  return [response.status, body.error.code];
};
/** The body of an answer that says how the member's settings stand. */
const stands = async (response: Response) => {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  return response.json();
};

const state = (d: SettingsHandlerDependencies) =>
  handleAccountSettings(get("/api/settings"), d);
const name = (
  d: SettingsHandlerDependencies,
  body: unknown = { name: "Lena K." },
  origin: string | null = ORIGIN
) => handleChangeDisplayName(post("/api/settings/name", body, origin), d);
const email = (
  d: SettingsHandlerDependencies,
  body: unknown = { email: "lena@new.example" },
  origin: string | null = ORIGIN
) => handleStartEmailChange(post("/api/settings/email", body, origin), d);
const confirm = (
  d: SettingsHandlerDependencies,
  body: unknown = { code: "482913" },
  origin: string | null = ORIGIN
) =>
  handleConfirmEmailChange(
    post("/api/settings/email/confirm", body, origin),
    d
  );
const cancel = (
  d: SettingsHandlerDependencies,
  body: unknown = {},
  origin: string | null = ORIGIN
) =>
  handleCancelEmailChange(post("/api/settings/email/cancel", body, origin), d);

type Route = (
  d: SettingsHandlerDependencies,
  origin?: string | null
) => Promise<Response>;
/** The routes that do something: the four POSTs. */
type Step = Exclude<SettingsAction, "state">;
/** Each route, asked for something it would answer, from Bench's page or from `origin`. */
const POSTS: Array<[Step, Route]> = [
  ["name", (d, origin) => name(d, undefined, origin)],
  ["email", (d, origin) => email(d, undefined, origin)],
  ["confirm", (d, origin) => confirm(d, undefined, origin)],
  ["cancel", (d, origin) => cancel(d, undefined, origin)],
];
const ROUTES: Array<[SettingsAction, Route]> = [
  ["state", (d) => state(d)],
  ...POSTS,
];
/** A POST's handler, asked with `body`. */
const WITH_BODY: Record<
  Step,
  (d: SettingsHandlerDependencies, body: unknown) => Promise<Response>
> = { name, email, confirm, cancel };

/** What each POST does when it goes through, as the fakes note it. */
const DONE: Record<Step, string[]> = {
  name: [`changeDisplayName ${ME} "Lena K."`],
  email: [`startEmailChange ${ME} "lena@new.example"`],
  confirm: [
    `confirmEmailChange ${ME} 482913`,
    "mailEmailChanged lena@old.example undo TTTT",
  ],
  cancel: [`cancelEmailChange ${ME}`],
};

describe("who may ask the settings routes", () => {
  test("every route answers the signed-in member who is set up, whoever they are: no invitation is asked for", async () => {
    for (const [what, route] of ROUTES) {
      asked = [];
      expect(await stands(await route(deps()))).toEqual(SETTINGS);
      // The limit asked is the route's own, for the session's member; then
      // what the route does; then how their settings stand after it.
      expect(asked).toEqual([
        `allow ${what} ${ME}`,
        ...(what === "state" ? [] : DONE[what]),
        `settings ${ME}`,
      ]);
    }
    expect(errors).toEqual([]);
  });

  test("a POST from anywhere but Bench's own page is refused before the session is read", async () => {
    const untouched = {
      member: async () => {
        throw new Error("the session was read");
      },
    };
    for (const [, route] of POSTS) {
      for (const origin of ["https://evil.example", "null", null])
        expect(await refused(await route(deps(untouched), origin))).toEqual([
          403,
          "forbidden",
        ]);
      // Whatever the request says of itself: the dependency decides.
      expect(
        await refused(
          await route(deps({ ...untouched, sameOrigin: () => false }))
        )
      ).toEqual([403, "forbidden"]);
    }
    expect(asked).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("the GET is not held to an origin: a browser sends none with its own page's GET", async () => {
    const response = await state(
      deps({
        sameOrigin: () => {
          throw new Error("the origin was asked for");
        },
      })
    );
    expect(await stands(response)).toEqual(SETTINGS);
    expect(errors).toEqual([]);
  });

  test("nobody signed in, a member who isn't set up, a member over their limit: refused in that order, before anything is read or done", async () => {
    for (const [what, route] of ROUTES) {
      asked = [];
      // Nobody, whatever else would be refused too.
      expect(
        await refused(
          await route(deps({ member: async () => null, allow: () => false }))
        )
      ).toEqual([401, "signed_out"]);
      expect(
        await refused(
          await route(deps({ member: async () => ({ id: "", setUp: true }) }))
        )
      ).toEqual([401, "signed_out"]);
      expect(asked).toEqual([]);

      // Not set up: said before their limit is asked, and so not counted.
      const notSetUp = await route(
        deps({ member: async () => ({ id: ME, setUp: false }) })
      );
      expect(notSetUp.status).toBe(403);
      expect(notSetUp.headers.get("cache-control")).toBe("private, no-store");
      expect(await notSetUp.json()).toEqual({
        error: { code: "not_set_up", message: "Finish signing up first" },
      });
      expect(asked).toEqual([]);

      const limited = deps({
        allow: (memberId, asking) => {
          asked.push(`allow ${asking} ${memberId}`);
          return false;
        },
      });
      expect(await refused(await route(limited))).toEqual([
        429,
        "rate_limited",
      ]);
      // Nothing was read, saved, mailed, confirmed or dropped.
      expect(asked).toEqual([`allow ${what} ${ME}`]);
    }
    // The limit comes before the body is looked at: asking is what counts.
    for (const route of Object.values(WITH_BODY))
      expect(
        await refused(await route(deps({ allow: () => false }), "not json"))
      ).toEqual([429, "rate_limited"]);
    expect(errors).toEqual([]);
  });

  test("each of these refusals says the same on every route", async () => {
    const said = async (response: Response) =>
      ((await response.json()) as SettingsErrorPayload).error;
    for (const [, route] of ROUTES) {
      expect(
        await said(await route(deps({ member: async () => null })))
      ).toEqual({ code: "signed_out", message: "Sign in first" });
      expect(await said(await route(deps({ allow: () => false })))).toEqual({
        code: "rate_limited",
        message: "Too many requests. Try again later.",
      });
    }
    for (const [, route] of POSTS)
      expect(await said(await route(deps(), "https://evil.example"))).toEqual({
        code: "forbidden",
        message: "Send settings requests from Bench's own page",
      });
    // What a body that isn't the route's is told.
    const asksFor: Record<Step, string> = {
      name: "Send a name",
      email: "Send an email address",
      confirm: "Enter the six-digit code from the mail",
      cancel: "Send an empty object",
    };
    for (const [what, route] of Object.entries(WITH_BODY) as Array<
      [Step, (typeof WITH_BODY)[Step]]
    >)
      expect(await said(await route(deps(), "not json"))).toEqual({
        code: "bad_request",
        message: asksFor[what],
      });
  });

  test("anything unexpected answers 503 with one fixed line and no detail", async () => {
    const failing = () => {
      throw new Error(`select failed: ${SECRET}`);
    };
    const every: SettingsAction[] = [
      "state",
      "name",
      "email",
      "confirm",
      "cancel",
    ];
    const broken: Array<
      [Partial<SettingsHandlerDependencies>, SettingsAction[]]
    > = [
      [{ member: failing }, every],
      [{ allow: failing }, every],
      [{ settings: failing }, every],
      // The GET asks for no origin and does nothing but read.
      [{ sameOrigin: failing }, ["name", "email", "confirm", "cancel"]],
      [{ changeDisplayName: failing }, ["name"]],
      [{ startEmailChange: failing }, ["email"]],
      [{ confirmEmailChange: failing }, ["confirm"]],
      [{ cancelEmailChange: failing }, ["cancel"]],
    ];
    for (const [overrides, routes] of broken) {
      for (const [what, route] of ROUTES) {
        if (!routes.includes(what)) continue;
        errors = [];
        const response = await route(deps(overrides));
        expect(response.status).toBe(503);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "unavailable",
            message:
              "Your settings aren't available right now. Please try again.",
          },
        });
        expect(errors).toEqual([`[settings] ${what} failed`]);
      }
    }
  });
});

describe("bodies (the second review's H-14)", () => {
  test("every POST refuses a body over 16 KiB with 413, after the member and their limit, and does nothing", async () => {
    for (const [step, route] of Object.entries(WITH_BODY)) {
      asked = [];
      const response = await route(deps(), {
        padding: "x".repeat(17_000),
      });
      expect([step, ...(await refused(response))]).toEqual([
        step,
        413,
        "too_large",
      ]);
      expect(asked).toEqual([`allow ${step} ${ME}`]);
    }
  });
});

describe("GET /api/settings", () => {
  test("the member's settings: their own fields, and nothing else a dependency hands over", async () => {
    const response = await state(
      deps({
        settings: async () =>
          ({
            ...SETTINGS,
            id: ME,
            xUserId: "1790000000000000001",
            emailCodeHash: "8d969eef6ecad3c2",
            walletCiphertext: "v1.sealed",
            walletLookupHash: "lookup-hash",
            tokenNumber: 31,
          }) as AccountSettings,
      })
    );
    const text = await response.clone().text();
    const body = await stands(response);
    expect(body).toEqual(SETTINGS);
    expect(Object.keys(body)).toEqual([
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
    for (const extra of [
      ME,
      "1790000000000000001",
      "8d969eef6ecad3c2",
      "v1.sealed",
      "lookup-hash",
      "tokenNumber",
    ])
      expect(text).not.toContain(extra);
  });

  test("a member with nothing waiting, and one with nothing at all: nulls stay nulls", async () => {
    const settled: AccountSettings = {
      ...SETTINGS,
      pendingEmail: null,
      codeExpiresAt: null,
      resendAt: null,
    };
    expect(
      await stands(await state(deps({ settings: async () => settled })))
    ).toEqual(settled);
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
    expect(
      await stands(await state(deps({ settings: async () => bare })))
    ).toEqual(bare);
    // An address on file Bench hasn't proven: the answer says only that
    // there is one (the re-check round's T-02-1-V1).
    const onFile: AccountSettings = { ...bare, emailOnFile: true };
    expect(
      await stands(await state(deps({ settings: async () => onFile })))
    ).toEqual(onFile);
  });

  test("a session for a member the database doesn't have is nobody's", async () => {
    expect(
      await refused(await state(deps({ settings: async () => null })))
    ).toEqual([401, "signed_out"]);
    expect(errors).toEqual([]);
  });
});

describe("POST /api/settings/name", () => {
  test("passes on the name as the rule keeps it, for the session's member, and answers their settings as they stand now", async () => {
    expect(await stands(await name(deps(), { name: "  Lena K.\n" }))).toEqual(
      SETTINGS
    );
    expect(asked).toEqual([
      `allow name ${ME}`,
      `changeDisplayName ${ME} "Lena K."`,
      `settings ${ME}`,
    ]);
  });

  test("a name that isn't one is refused by the rule's own sentence, and nothing is asked", async () => {
    for (const typed of [
      "",
      " ",
      "L",
      "Lena\tK",
      "Lena‮K",
      // However long: a name that is too long is the name's refusal.
      "x".repeat(10_000),
    ]) {
      const response = await name(deps(), { name: typed });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        error: { code: "invalid_name", message: DISPLAY_NAME_RULE },
      });
    }
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a body that isn't a name and nothing else is refused", async () => {
    for (const body of [
      "not json",
      "",
      {},
      null,
      ["Lena K."],
      "Lena K.",
      { name: 5 },
      { name: null },
      { name: ["Lena K."] },
      // Whose name it is, is the session's to say: a body can't name another.
      { name: "Lena K.", memberId: "22222222-2222-4222-8222-222222222222" },
      { name: "Lena K.", id: "22222222-2222-4222-8222-222222222222" },
      // The Bench handle stays what it is.
      { name: "Lena K.", benchHandle: "lena" },
      { name: "Lena K.", email: "lena@new.example" },
    ])
      expect(await refused(await name(deps(), body))).toEqual([
        400,
        "bad_request",
      ]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("POST /api/settings/email", () => {
  test("passes on the address as the rule keeps it, for the session's member, and answers their settings as they stand now", async () => {
    expect(
      await stands(await email(deps(), { email: " Lena@New.Example " }))
    ).toEqual(SETTINGS);
    expect(asked).toEqual([
      `allow email ${ME}`,
      `startEmailChange ${ME} "Lena@New.Example"`,
      `settings ${ME}`,
    ]);
  });

  test("an address that isn't one is refused by the rule's own sentence, and nothing is asked", async () => {
    for (const typed of [
      "",
      "lena",
      "lena@example",
      "Lena <lena@new.example>",
      `${"x".repeat(10_000)}@example.com`,
    ]) {
      const response = await email(deps(), { email: typed });
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        error: { code: "invalid_email", message: EMAIL_RULE },
      });
    }
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("a body that isn't an address and nothing else is refused", async () => {
    for (const body of [
      "not json",
      {},
      null,
      ["lena@new.example"],
      "lena@new.example",
      { email: 5 },
      { email: null },
      { email: ["lena@new.example"] },
      { email: "lena@new.example", memberId: ME },
      // The code comes from the mail, and confirming is its own request.
      { email: "lena@new.example", code: "482913" },
      { email: "lena@new.example", confirmed: true },
    ])
      expect(await refused(await email(deps(), body))).toEqual([
        400,
        "bad_request",
      ]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("POST /api/settings/email/confirm", () => {
  test("passes on the code's six digits for the session's member; once confirmed, the address that was replaced is told, and then the answer is how their settings stand now", async () => {
    const changed = {
      ...SETTINGS,
      email: "lena@new.example",
      pendingEmail: null,
    };
    const response = await confirm(
      deps({
        settings: async (memberId) => {
          asked.push(`settings ${memberId}`);
          return changed;
        },
      }),
      { code: " 482 913\n" }
    );
    expect(await stands(response)).toEqual(changed);
    // The notice only after the change is confirmed.
    expect(asked).toEqual([
      `allow confirm ${ME}`,
      `confirmEmailChange ${ME} 482913`,
      "mailEmailChanged lena@old.example undo TTTT",
      `settings ${ME}`,
    ]);
    expect(errors).toEqual([]);
  });

  test("a member who had no address before, or none Bench proved: nobody is told", async () => {
    const response = await confirm(
      deps({
        confirmEmailChange: async (memberId, code) => {
          asked.push(`confirmEmailChange ${memberId} ${code}`);
          return { previousEmail: null, undo: null };
        },
      })
    );
    expect(await stands(response)).toEqual(SETTINGS);
    expect(asked).toEqual([
      `allow confirm ${ME}`,
      `confirmEmailChange ${ME} 482913`,
      `settings ${ME}`,
    ]);
    expect(errors).toEqual([]);
  });

  test("a notice that didn't go out: the change isn't made, the answer says so, and the settings aren't read", async () => {
    const unsent: Array<SettingsHandlerDependencies["mailEmailChanged"]> = [
      async () => false,
      async () => {
        throw new Error(`resend said no to ${SECRET} lena@old.example`);
      },
      () => {
        throw new Error("no mailer at all");
      },
      // Whatever a mailer answers that isn't true was not sent.
      async () => "yes" as unknown as boolean,
      async () => undefined as unknown as boolean,
    ];
    for (const mailEmailChanged of unsent) {
      asked = [];
      errors = [];
      const response = await confirm(deps({ mailEmailChanged }));
      expect(await refused(response)).toEqual([503, "notice_unavailable"]);
      expect(asked).toEqual([
        `allow confirm ${ME}`,
        `confirmEmailChange ${ME} 482913`,
      ]);
      // One fixed line, without the address or what the mailer said.
      expect(errors).toEqual([
        "[settings] confirm refused: notice_unavailable",
      ]);
    }
  });

  test("the confirmation is handed this server's mailer: each notice it asks for is mailed as asked, and the mailer's answer handed back", async () => {
    const answers: boolean[] = [];
    const response = await confirm(
      deps({
        confirmEmailChange: async (memberId, code, tellReplaced) => {
          asked.push(`confirmEmailChange ${memberId} ${code}`);
          answers.push(
            await tellReplaced("lena@old.example", UNDO),
            await tellReplaced("lena@older.example", null)
          );
          return { previousEmail: "lena@old.example", undo: UNDO };
        },
        mailEmailChanged: async (to, undo) => {
          asked.push(
            `mailEmailChanged ${to}${undo ? ` undo ${undo.token.slice(0, 4)}` : ""}`
          );
          return to === "lena@old.example";
        },
      })
    );
    expect(await stands(response)).toEqual(SETTINGS);
    expect(answers).toEqual([true, false]);
    expect(asked).toEqual([
      `allow confirm ${ME}`,
      `confirmEmailChange ${ME} 482913`,
      "mailEmailChanged lena@old.example undo TTTT",
      "mailEmailChanged lena@older.example",
      `settings ${ME}`,
    ]);
  });

  test("the answer waits for the notice: nothing is left to do once it is out", async () => {
    let release!: (sent: boolean) => void;
    const mailing = new Promise<boolean>((resolve) => (release = resolve));
    let answered = false;
    const answering = confirm(
      deps({
        mailEmailChanged: (to) => {
          asked.push(`mailEmailChanged ${to}`);
          return mailing;
        },
      })
    ).then((response) => {
      answered = true;
      return response;
    });
    // While the mailer hasn't answered there is no answer, and the settings
    // aren't read yet.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);
    expect(asked.at(-1)).toBe("mailEmailChanged lena@old.example");
    release(true);
    expect(await stands(await answering)).toEqual(SETTINGS);
    expect(asked.at(-1)).toBe(`settings ${ME}`);
    expect(errors).toEqual([]);
  });

  test("a confirmation that is refused, or fails, tells nobody", async () => {
    for (const error of [
      new SettingsError("wrong_code", 400, "That code isn't right."),
      new SettingsError("email_taken", 409, "That address is used."),
      new Error(SECRET),
    ]) {
      asked = [];
      const response = await confirm(
        deps({
          confirmEmailChange: async () => {
            throw error;
          },
        })
      );
      expect(response.status).not.toBe(200);
      expect(asked).toEqual([`allow confirm ${ME}`]);
    }
  });

  test("the address that was replaced is told even if the settings can't be read afterwards", async () => {
    const response = await confirm(
      deps({
        settings: async () => {
          throw new Error(SECRET);
        },
      })
    );
    expect(await refused(response)).toEqual([503, "unavailable"]);
    expect(asked).toEqual([
      `allow confirm ${ME}`,
      `confirmEmailChange ${ME} 482913`,
      "mailEmailChanged lena@old.example undo TTTT",
    ]);
    expect(errors).toEqual(["[settings] confirm failed"]);
  });

  test("text that can't be a code is a bad request, and is never counted as a guess", async () => {
    for (const body of [
      "not json",
      {},
      null,
      "482913",
      { code: "" },
      { code: "48291" },
      { code: "4829133" },
      { code: "48291a" },
      { code: "four82913" },
      { code: 482913 },
      { code: ["482913"] },
      { code: null },
      { code: `${" ".repeat(60)}482913` },
      { code: "482913", memberId: ME },
      // Which address a code confirms is what Bench holds, not what is sent.
      { code: "482913", email: "elsewhere@example.com" },
    ]) {
      const response = await confirm(deps(), body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: {
          code: "bad_request",
          message: "Enter the six-digit code from the mail",
        },
      });
    }
    // The count of wrong guesses lives behind confirmEmailChange: never
    // asked, and nobody was told of a change.
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("POST /api/settings/email/cancel", () => {
  test("drops the session's member's change, and answers their settings as they stand now", async () => {
    const dropped = {
      ...SETTINGS,
      pendingEmail: null,
      codeExpiresAt: null,
      resendAt: null,
    };
    const response = await cancel(
      deps({
        settings: async (memberId) => {
          asked.push(`settings ${memberId}`);
          return dropped;
        },
      })
    );
    expect(await stands(response)).toEqual(dropped);
    expect(asked).toEqual([
      `allow cancel ${ME}`,
      `cancelEmailChange ${ME}`,
      `settings ${ME}`,
    ]);
    expect(errors).toEqual([]);
  });

  test("a body that isn't an empty object is refused, and nothing is dropped", async () => {
    for (const body of [
      "not json",
      "",
      null,
      [],
      "cancel",
      // Whose change is dropped is the session's to say.
      { memberId: "22222222-2222-4222-8222-222222222222" },
      { email: "lena@new.example" },
      { code: "482913" },
    ])
      expect(await refused(await cancel(deps(), body))).toEqual([
        400,
        "bad_request",
      ]);
    expect(asked.filter((line) => !line.startsWith("allow"))).toEqual([]);
    expect(errors).toEqual([]);
  });
});

describe("a refusal of the settings themselves", () => {
  /** Each refusal a dependency can come back with, and the route it comes from. */
  const REFUSALS: Array<[Step, SettingsError]> = [
    ["name", new SettingsError("signed_out", 401, "Sign in first")],
    ["name", new SettingsError("not_set_up", 403, "Finish signing up.")],
    ["name", new SettingsError("invalid_name", 400, "Not a name.")],
    ["email", new SettingsError("not_set_up", 403, "Finish signing up.")],
    ["email", new SettingsError("invalid_email", 400, "Not an address.")],
    ["email", new SettingsError("same_email", 400, "That is yours already.")],
    ["email", new SettingsError("code_just_sent", 429, "Wait 42 seconds.", 42)],
    [
      "email",
      new SettingsError("mail_unavailable", 503, "The mail didn't go out."),
    ],
    ["confirm", new SettingsError("bad_request", 400, "Not a code.")],
    ["confirm", new SettingsError("not_set_up", 403, "Finish signing up.")],
    ["confirm", new SettingsError("no_code", 409, "No code.")],
    ["confirm", new SettingsError("code_expired", 410, "Expired.")],
    ["confirm", new SettingsError("too_many_attempts", 429, "Too many tries.")],
    [
      "confirm",
      new SettingsError(
        "wrong_code",
        400,
        "That code isn't right. Check the mail and try again."
      ),
    ],
    [
      "confirm",
      new SettingsError(
        "email_taken",
        409,
        "That email address is already used on Bench. Use another one."
      ),
    ],
    ["cancel", new SettingsError("not_set_up", 403, "Finish signing up.")],
    ["cancel", new SettingsError("signed_out", 401, "Sign in first")],
  ];

  test("is answered with its own status, code and sentence, and noted as one fixed line", async () => {
    for (const [what, error] of REFUSALS) {
      asked = [];
      errors = [];
      const refusing = async () => {
        throw error;
      };
      const route = POSTS.find(([step]) => step === what)![1];
      const response = await route(
        deps({
          changeDisplayName: refusing,
          startEmailChange: refusing,
          confirmEmailChange: refusing,
          cancelEmailChange: refusing,
        })
      );
      expect(response.status).toBe(error.status);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({
        error:
          error.code === "code_just_sent"
            ? {
                code: error.code,
                message: error.message,
                retryAfterSeconds: 42,
              }
            : { code: error.code, message: error.message },
      });
      expect(errors).toEqual([`[settings] ${what} refused: ${error.code}`]);
      // The member's settings aren't read for an answer that is a refusal,
      // and nobody is told of a change.
      expect(asked).toEqual([`allow ${what} ${ME}`]);
    }
  });

  test("names the seconds to wait only where a refusal has them, zero included", async () => {
    const waiting = async (seconds: number | undefined) => {
      const response = await email(
        deps({
          startEmailChange: async () => {
            throw new SettingsError("code_just_sent", 429, "Wait.", seconds);
          },
        })
      );
      return ((await response.json()) as SettingsErrorPayload).error;
    };
    expect(await waiting(1)).toEqual({
      code: "code_just_sent",
      message: "Wait.",
      retryAfterSeconds: 1,
    });
    expect(await waiting(0)).toEqual({
      code: "code_just_sent",
      message: "Wait.",
      retryAfterSeconds: 0,
    });
    expect(await waiting(undefined)).toEqual({
      code: "code_just_sent",
      message: "Wait.",
    });
  });

  test("when reading the settings is what refuses, that is the answer too", async () => {
    const response = await state(
      deps({
        settings: async () => {
          throw new SettingsError("not_set_up", 403, "Finish signing up first");
        },
      })
    );
    expect(await refused(response)).toEqual([403, "not_set_up"]);
    expect(errors).toEqual(["[settings] state refused: not_set_up"]);
  });

  test("the log never holds what a member typed or what an error said", async () => {
    await email(
      deps({
        startEmailChange: async () => {
          throw new SettingsError("same_email", 400, SECRET);
        },
      })
    );
    await confirm(
      deps({
        confirmEmailChange: async () => {
          throw new Error(SECRET);
        },
      })
    );
    await confirm(
      deps({
        mailEmailChanged: async () => {
          throw new Error(SECRET);
        },
      })
    );
    await name(deps(), { name: "‮Lena" });
    await email(deps(), { email: "not an address" });
    await confirm(deps(), { code: "wrong!" });
    await cancel(deps(), { email: "lena@new.example" });
    expect(errors).toEqual([
      "[settings] email refused: same_email",
      "[settings] confirm failed",
      "[settings] confirm refused: notice_unavailable",
    ]);
  });
});

describe("after a POST went through", () => {
  test("a member the database no longer has is nobody; settings that can't be read are a 503", async () => {
    for (const [what, route] of POSTS) {
      asked = [];
      errors = [];
      expect(
        await refused(
          await route(
            deps({
              settings: async (memberId) => {
                asked.push(`settings ${memberId}`);
                return null;
              },
            })
          )
        )
      ).toEqual([401, "signed_out"]);
      // The step itself was taken.
      expect(asked).toEqual([
        `allow ${what} ${ME}`,
        ...DONE[what],
        `settings ${ME}`,
      ]);
      expect(errors).toEqual([]);

      expect(
        await refused(
          await route(
            deps({
              settings: async () => {
                throw new Error(SECRET);
              },
            })
          )
        )
      ).toEqual([503, "unavailable"]);
      expect(errors).toEqual([`[settings] ${what} failed`]);
    }
  });
});

describe("the routes and the database's side say the same of the same refusal", () => {
  /** What a call was refused with, by the database's side, before it asks the database anything. */
  const refusalOf = async (call: Promise<unknown>) => {
    const error = await call.then(
      () => null,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(SettingsError);
    const { status, code, message } = error as SettingsError;
    return { status, error: { code, message } };
  };
  const answerOf = async (response: Response) => ({
    status: response.status,
    error: ((await response.json()) as SettingsErrorPayload).error,
  });
  const clock = { now: () => new Date("2026-11-12T12:00:00Z") };

  test("a name that isn't one", async () => {
    expect(await answerOf(await name(deps(), { name: "?" }))).toEqual(
      await refusalOf(changeDisplayName(ME, "?", clock))
    );
  });

  test("an address that isn't one", async () => {
    expect(await answerOf(await email(deps(), { email: "nowhere" }))).toEqual(
      await refusalOf(
        startEmailChange(ME, "nowhere", {
          ...clock,
          newCode: () => "482913",
          send: async () => true,
          approve: async () => {},
        })
      )
    );
  });

  test("text that can't be a code", async () => {
    expect(await answerOf(await confirm(deps(), { code: "48291" }))).toEqual(
      await refusalOf(
        confirmEmailChange(ME, "48291", {
          ...clock,
          tellReplaced: async () => {
            throw new Error("a notice was asked for");
          },
        })
      )
    );
  });

  test("nobody signed in", async () => {
    expect(
      await answerOf(await cancel(deps({ member: async () => null })))
    ).toEqual(await refusalOf(cancelEmailChange("not-a-member", clock)));
  });
});

describe("POST /api/settings/email/undo (the verification round's R-H-08-V1)", () => {
  const LINK = { member: ME, token: "T".repeat(43) };
  const undo = (
    d: SettingsHandlerDependencies,
    body: unknown = LINK,
    origin: string | null = ORIGIN
  ) => handleUndoEmailChange(post("/api/settings/email/undo", body, origin), d);

  test("no session is asked: the link's member and token, the browser's limit, then the undo, then the notice to the address it replaced", async () => {
    let sessionRead = false;
    const response = await undo(
      deps({
        member: async () => {
          sessionRead = true;
          return null;
        },
      })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ undone: true });
    expect(sessionRead).toBe(false);
    expect(asked).toEqual([
      "allowUndo",
      `undoEmailChange ${ME} TTTT`,
      "mailEmailChangedBack lena@new.example",
    ]);
    expect(errors).toEqual([]);
  });

  test("from another page, over the limit, or with a body that isn't a link: nothing is undone", async () => {
    expect(
      await refused(await undo(deps(), LINK, "https://evil.example"))
    ).toEqual([403, "forbidden"]);
    expect(asked).toEqual([]);
    expect(await refused(await undo(deps({ allowUndo: () => false })))).toEqual(
      [429, "rate_limited"]
    );
    for (const body of [
      {},
      { member: ME },
      { member: "not-a-member", token: LINK.token },
      { member: ME, token: "short" },
      { ...LINK, extra: true },
    ]) {
      asked.length = 0;
      expect(await refused(await undo(deps(), body))).toEqual([
        410,
        "undo_expired",
      ]);
      expect(asked).toEqual(["allowUndo"]);
    }
  });

  test("a link that doesn't hold is refused with the database's word, and noted by its code alone", async () => {
    const response = await undo(
      deps({
        undoEmailChange: async () => {
          throw new SettingsError(
            "undo_expired",
            410,
            "This link doesn't change anything any more."
          );
        },
      })
    );
    expect(await refused(response)).toEqual([410, "undo_expired"]);
    expect(errors).toEqual(["[settings] undo refused: undo_expired"]);
  });

  test("an undo that replaced no proven address tells nobody; a notice that didn't go out changes nothing", async () => {
    await undo(deps({ undoEmailChange: async () => ({ replaced: null }) }));
    expect(asked).toEqual(["allowUndo"]);
    const response = await undo(
      deps({ mailEmailChangedBack: async () => false })
    );
    expect(await response.json()).toEqual({ undone: true });
    expect(errors).toEqual(["[settings] notice not sent"]);
  });

  test("anything unexpected answers 503 with one fixed line and no detail", async () => {
    const response = await undo(
      deps({
        undoEmailChange: async () => {
          throw new Error(SECRET);
        },
      })
    );
    expect(await refused(response)).toEqual([503, "unavailable"]);
    expect(errors).toEqual(["[settings] undo failed"]);
  });
});
