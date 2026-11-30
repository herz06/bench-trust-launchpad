import "./test-env";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { SettingsError } from "./account-settings";
import type { SettingsAction } from "./account-settings-handlers";
import {
  accountSettingsDependencies,
  allowSettings,
  SETTINGS_LIMITS,
} from "./account-settings-runtime";
import type { Database } from "./db";
import { NO_MAIL_SERVER } from "./mail-domain";
import { devMailOutbox } from "./mail-outbox.dev";
import { emailChangedMail } from "./mailer";
import { limitersFollowSystemTime } from "./test-clock";
import { TEST_APP_ORIGIN } from "./test-env";

/**
 * The settings routes' wiring, as far as it goes without a database: the
 * limits, who counts as set up, the origin check, the notice's mail, and
 * what each route file does. The routes through these dependencies, against
 * Postgres, are in account-settings.test.ts.
 */

const MINUTE = 60_000;
const ACTIONS: SettingsAction[] = [
  "state",
  "name",
  "email",
  "confirm",
  "cancel",
];

let errors: string[];
let spy: ReturnType<typeof spyOn>;
let undoClock: () => void;
beforeEach(() => {
  undoClock = limitersFollowSystemTime();
  errors = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    errors.push(line.join(" "));
  });
});
afterEach(() => {
  undoClock();
  spy.mockRestore();
  setSystemTime();
});

/** A member nobody has counted yet: the limiters live as long as the process. */
const newMember = () => crypto.randomUUID();

/** A database that nothing may ask: whatever touches it fails. */
const untouchable = new Proxy(
  {},
  {
    get() {
      throw new Error("the database was asked");
    },
  }
) as Database;

describe("each route's limit per member", () => {
  test("is the one decided for it", () => {
    expect(SETTINGS_LIMITS).toEqual({
      state: { limit: 120, windowMs: 10 * MINUTE },
      name: { limit: 20, windowMs: 60 * MINUTE },
      // Each can send a mail to an address the member typed.
      email: { limit: 10, windowMs: 60 * MINUTE },
      confirm: { limit: 30, windowMs: 10 * MINUTE },
      cancel: { limit: 20, windowMs: 10 * MINUTE },
    });
  });

  test("so many requests in its time, then no more until the time is up", () => {
    const start = new Date("2026-11-12T12:00:00Z");
    for (const action of ACTIONS) {
      const { limit, windowMs } = SETTINGS_LIMITS[action];
      const member = newMember();
      setSystemTime(start);
      for (let n = 0; n < limit; n++)
        expect(allowSettings(member, action)).toBe(true);
      expect(allowSettings(member, action)).toBe(false);
      setSystemTime(new Date(start.getTime() + windowMs - 1));
      expect(allowSettings(member, action)).toBe(false);
      setSystemTime(new Date(start.getTime() + windowMs));
      expect(allowSettings(member, action)).toBe(true);
    }
  });

  test("counted per member and per route: one member's requests take nothing from another's, or from their own other routes", () => {
    const member = newMember();
    const other = newMember();
    for (const action of ACTIONS) {
      const { limit } = SETTINGS_LIMITS[action];
      for (let n = 0; n < limit; n++) allowSettings(member, action);
      expect(allowSettings(member, action)).toBe(false);
      expect(allowSettings(other, action)).toBe(true);
      // Every other route is still open to a member who used this one up.
      const fresh = newMember();
      for (let n = 0; n < limit; n++) allowSettings(fresh, action);
      expect(allowSettings(fresh, action)).toBe(false);
      for (const another of ACTIONS.filter((route) => route !== action))
        expect(allowSettings(fresh, another)).toBe(true);
    }
  });

  test("the routes' dependencies ask exactly these limits", () => {
    const deps = accountSettingsDependencies();
    for (const action of ACTIONS) {
      const member = newMember();
      for (let n = 0; n < SETTINGS_LIMITS[action].limit; n++)
        expect(deps.allow(member, action)).toBe(true);
      expect(deps.allow(member, action)).toBe(false);
      expect(allowSettings(member, action)).toBe(false);
    }
  });
});

describe("who asks", () => {
  const ME = "11111111-1111-4111-8111-111111111111";

  test("nobody is signed in: nobody, and the database isn't asked", async () => {
    const deps = accountSettingsDependencies({
      database: untouchable,
      sessionUser: async () => null,
    });
    expect(await deps.member()).toBeNull();
  });

  test("a member who hasn't finished signing up isn't set up, whatever terms they accepted: those aren't even read", async () => {
    const deps = accountSettingsDependencies({
      database: untouchable,
      sessionUser: async () => ({ id: ME, onboardedAt: null }),
    });
    expect(await deps.member()).toEqual({ id: ME, setUp: false });
  });

  test("a member who has finished is set up only with the terms as they stand: they are asked for, in Bench's database", async () => {
    const asking = accountSettingsDependencies({
      database: untouchable,
      sessionUser: async () => ({ id: ME, onboardedAt: new Date() }),
    });
    // The terms are read from the database, which this one refuses.
    await expect(asking.member()).rejects.toThrow();
    // An id that names no member accepted nothing (onboarding.ts).
    const nobody = accountSettingsDependencies({
      database: untouchable,
      sessionUser: async () => ({ id: "not-an-id", onboardedAt: new Date() }),
    });
    expect(await nobody.member()).toEqual({ id: "not-an-id", setUp: false });
  });

  test("a member is their id and whether they are set up: nothing else of their row", async () => {
    const deps = accountSettingsDependencies({
      database: untouchable,
      sessionUser: async () =>
        ({
          id: ME,
          onboardedAt: null,
          email: "me@example.com",
          xUserId: "1790000000000000001",
          walletCiphertext: "sealed",
          walletLookupHash: "hash",
        }) as never,
    });
    expect(Object.keys((await deps.member())!).sort()).toEqual(["id", "setUp"]);
  });
});

describe("the routes' dependencies", () => {
  test("take Bench's own origin for a POST and no other", () => {
    const { sameOrigin } = accountSettingsDependencies();
    const from = (origin?: string) =>
      new Request(`${TEST_APP_ORIGIN}/api/settings/name`, {
        method: "POST",
        headers: origin === undefined ? {} : { origin },
      });
    expect(sameOrigin(from(TEST_APP_ORIGIN))).toBe(true);
    for (const origin of [
      undefined,
      "null",
      "https://evil.example",
      `${TEST_APP_ORIGIN}.evil.example`,
      TEST_APP_ORIGIN.replace("http:", "https:"),
    ])
      expect(sameOrigin(from(origin))).toBe(false);
  });

  test("are the settings' own steps: each refuses what it refuses before the database is asked", async () => {
    const deps = accountSettingsDependencies({ database: untouchable });
    const member = newMember();
    const refusal = async (call: Promise<unknown>) => {
      const error = await call.then(
        () => null,
        (thrown: unknown) => thrown
      );
      expect(error).toBeInstanceOf(SettingsError);
      return (error as SettingsError).code;
    };
    expect(await refusal(deps.changeDisplayName(member, "?"))).toBe(
      "invalid_name"
    );
    expect(await refusal(deps.startEmailChange(member, "nowhere", null))).toBe(
      "invalid_email"
    );
    expect(
      await refusal(
        deps.confirmEmailChange(member, "48291", async () => {
          throw new Error("a notice was asked for");
        })
      )
    ).toBe("bad_request");
    expect(await refusal(deps.cancelEmailChange("not-an-id"))).toBe(
      "signed_out"
    );
    expect(await deps.settings("not-an-id")).toBeNull();
  });

  test("an address whose domain has no mail server is refused, in plain words, before the passkeys or the database are asked (N-06)", async () => {
    const asked: string[] = [];
    const deps = accountSettingsDependencies({
      database: untouchable,
      mailDomain: async (address) => {
        asked.push(address);
        return "no_mail";
      },
    });
    const error = await deps
      .startEmailChange(newMember(), "lena@nomail.example", null)
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SettingsError);
    expect([
      (error as SettingsError).code,
      (error as SettingsError).status,
      (error as SettingsError).message,
    ]).toEqual(["invalid_email", 400, NO_MAIL_SERVER]);
    expect(asked).toEqual(["lena@nomail.example"]);
  });

  test("the address that was replaced is told through this server's mailer, with Bench's own address as the link, and the undo link under it", async () => {
    const deps = accountSettingsDependencies({ database: untouchable });
    const to = "replaced@runtime.settings.example";
    const undo = {
      member: "11111111-1111-4111-8111-111111111111",
      token: "T".repeat(43),
      until: new Date("2026-12-05T10:00:00.000Z"),
    };
    // The tests' settings name no Resend key: the mail is kept in the dev
    // outbox, and counts as sent.
    expect(await deps.mailEmailChanged(to, undo)).toBe(true);
    expect(devMailOutbox.newest().filter((mail) => mail.to === to)).toEqual([
      emailChangedMail({
        to,
        appUrl: TEST_APP_ORIGIN,
        undo: {
          url: `${TEST_APP_ORIGIN}/email/undo#${undo.member}.${undo.token}`,
          until: undo.until,
        },
      }),
    ]);
    // Without one, the mail leads to Settings.
    const plain = "replaced.plain@runtime.settings.example";
    expect(await deps.mailEmailChanged(plain, null)).toBe(true);
    expect(devMailOutbox.newest().filter((mail) => mail.to === plain)).toEqual([
      emailChangedMail({ to: plain, appUrl: TEST_APP_ORIGIN, undo: null }),
    ]);
    expect(errors).toEqual([]);
  });

  test("an undo's notice goes to the address the change had put there, through the same mailer", async () => {
    const deps = accountSettingsDependencies({ database: untouchable });
    const to = "changed.back@runtime.settings.example";
    expect(await deps.mailEmailChangedBack(to)).toBe(true);
    expect(
      devMailOutbox.newest().filter((mail) => mail.to === to)
    ).toHaveLength(1);
  });

  test("the undo is limited per browser: its 21st request in 10 minutes from one address is refused", () => {
    const deps = accountSettingsDependencies({ database: untouchable });
    const from = (address: string) =>
      new Request("http://localhost:3002/api/settings/email/undo", {
        method: "POST",
        headers: { "x-forwarded-for": address },
      });
    for (let tried = 0; tried < 20; tried++)
      expect(deps.allowUndo(from("198.51.100.23"))).toBe(true);
    expect(deps.allowUndo(from("198.51.100.23"))).toBe(false);
    expect(deps.allowUndo(from("198.51.100.24"))).toBe(true);
  });

  test("a notice carries no code, and is not counted among the mails that do: a sixth to one address goes out like the first", async () => {
    const deps = accountSettingsDependencies({ database: untouchable });
    const to = "often.replaced@runtime.settings.example";
    for (let sent = 0; sent < 8; sent++)
      expect(await deps.mailEmailChanged(to, null)).toBe(true);
    expect(
      devMailOutbox.newest().filter((mail) => mail.to === to)
    ).toHaveLength(8);
    expect(errors).toEqual([]);
  });
});

describe("the settings routes", () => {
  const ROOT = path.resolve(import.meta.dir, "../../..");
  /** Each route file, what it answers, and the handler it hands the request to. */
  const ROUTES: Array<[string, "GET" | "POST", string]> = [
    ["app/api/settings/route.ts", "GET", "handleAccountSettings"],
    ["app/api/settings/name/route.ts", "POST", "handleChangeDisplayName"],
    ["app/api/settings/email/route.ts", "POST", "handleStartEmailChange"],
    [
      "app/api/settings/email/confirm/route.ts",
      "POST",
      "handleConfirmEmailChange",
    ],
    [
      "app/api/settings/email/cancel/route.ts",
      "POST",
      "handleCancelEmailChange",
    ],
    ["app/api/settings/email/undo/route.ts", "POST", "handleUndoEmailChange"],
    // Since 2026-11-30: a code to the address on file, to confirm it as it is.
    [
      "app/api/settings/email/on-file/route.ts",
      "POST",
      "handleConfirmEmailOnFile",
    ],
  ];
  /** A source without its comments: what it does, not what it says about itself. */
  const codeOf = (source: string) =>
    source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  test("every file under /api/settings is one of these seven", () => {
    const found: string[] = [];
    const walk = (directory: string) => {
      for (const name of readdirSync(directory)) {
        const file = path.join(directory, name);
        if (statSync(file).isDirectory()) walk(file);
        else found.push(path.relative(ROOT, file).split(path.sep).join("/"));
      }
    };
    walk(path.join(ROOT, "app/api/settings"));
    expect(found.sort()).toEqual(ROUTES.map(([file]) => file).sort());
  });

  test("each hands the request to its handler with this server's dependencies, and answers nothing of its own", () => {
    for (const [file, method, handler] of ROUTES) {
      const source = codeOf(readFileSync(path.join(ROOT, file), "utf8"));
      const returns = [...source.matchAll(/\breturn\b[^;]*;/g)].map(
        ([statement]) => statement.replace(/\s+/g, " ")
      );
      expect({ file, returns }).toEqual({
        file,
        returns: [`return ${handler}(request, accountSettingsDependencies());`],
      });
      // One method, and no answer made in the route itself.
      expect({
        file,
        methods: [
          ...source.matchAll(/export (?:async )?function ([A-Z]+)\b/g),
        ].map(([, name]) => name),
      }).toEqual({ file, methods: [method] });
      expect({ file, own: /\bResponse\b/.test(source) }).toEqual({
        file,
        own: false,
      });
      // Answered on every request, never at build time.
      expect(source).toContain('export const dynamic = "force-dynamic";');
    }
  });

  test("a POST from another origin is refused before any session or database", async () => {
    const modules = await Promise.all([
      import("@/app/api/settings/name/route"),
      import("@/app/api/settings/email/route"),
      import("@/app/api/settings/email/confirm/route"),
      import("@/app/api/settings/email/cancel/route"),
    ]);
    for (const { POST, dynamic } of modules) {
      expect(dynamic).toBe("force-dynamic");
      for (const origin of ["https://evil.example", undefined]) {
        const response = await POST(
          new Request(`${TEST_APP_ORIGIN}/api/settings/x`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              ...(origin === undefined ? {} : { origin }),
            },
            body: JSON.stringify({
              name: "Lena K.",
              email: "lena@example.com",
              code: "482913",
            }),
          })
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(await response.json()).toEqual({
          error: {
            code: "forbidden",
            message: "Send settings requests from Bench's own page",
          },
        });
      }
    }
    expect(errors).toEqual([]);
  });

  test("without a session to read, a route answers that the settings are unavailable, never anyone's", async () => {
    // Outside a request there are no cookies to read: the session's code
    // fails, and the routes answer 503 with a fixed line.
    const { GET, dynamic } = await import("@/app/api/settings/route");
    expect(dynamic).toBe("force-dynamic");
    const response = await GET(new Request(`${TEST_APP_ORIGIN}/api/settings`));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({
      error: {
        code: "unavailable",
        message: "Your settings aren't available right now. Please try again.",
      },
    });
    // And a POST from Bench's own page, whose session can't be read either.
    const { POST } = await import("@/app/api/settings/email/cancel/route");
    const posted = await POST(
      new Request(`${TEST_APP_ORIGIN}/api/settings/email/cancel`, {
        method: "POST",
        headers: {
          origin: TEST_APP_ORIGIN,
          "content-type": "application/json",
        },
        body: "{}",
      })
    );
    expect(posted.status).toBe(503);
    expect(errors).toEqual([
      "[settings] state failed",
      "[settings] cancel failed",
    ]);
  });
});
