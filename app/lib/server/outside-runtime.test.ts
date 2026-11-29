import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { serverEnv } from "./env";
import { fakeXUserId } from "./fake-turnkey.dev";
import { devMailOutbox } from "./mail-outbox.dev";
import {
  confirmationCodeMail,
  invitationMail,
  type Mail,
  type Mailer,
} from "./mailer";
import {
  createServerMailer,
  createServerXDirectory,
  serverMailer,
  serverXDirectory,
} from "./outside-runtime";
import { XDirectoryError, type XDirectory } from "./x-directory";

/**
 * The wiring from the settings. The tests' own (test-env.ts) are a dev
 * build's with the fake X login and no key of Resend's or twitterapi.io's:
 * the mails stay in the dev outbox, the accounts are the fake login's, and
 * nothing outside is asked. Other settings are passed in, with keys that
 * stand for real ones; what would go outside then goes to `outside`.
 */

type Call = { url: string; init: RequestInit };

/** The world outside: every request to it is noted, and answered by `answer`. */
const outside: { calls: Call[]; answer: (call: Call) => Response } = {
  calls: [],
  answer: () => {
    throw new Error("Something outside was asked");
  },
};

/** What was written to the error log. */
let errors: string[];
let spies: ReturnType<typeof spyOn>[];

beforeEach(() => {
  outside.calls = [];
  outside.answer = () => {
    throw new Error("Something outside was asked");
  };
  errors = [];
  spies = [
    spyOn(globalThis, "fetch").mockImplementation((async (
      url: string | URL | Request,
      init?: RequestInit
    ) => {
      const call = { url: String(url), init: init ?? {} };
      outside.calls.push(call);
      return outside.answer(call);
    }) as unknown as typeof fetch),
    spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    }),
  ];
});

afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

let made = 0;
/** A mail no other test has made. */
const mail = (): Mail => {
  made += 1;
  return confirmationCodeMail({
    to: `member-${made}@runtime.example`,
    code: String(100_000 + made),
  });
};

const RESEND_KEY = "re_runtime-test-key";
const FROM = "Bench <hello@runtime.example>";
const X_KEY = "twitterapi-runtime-test-key";

const lena = () =>
  new Response(
    JSON.stringify({
      status: "success",
      data: { id: "1502834523", userName: "Lena_K", name: "Lena K." },
    })
  );
const LENA = {
  id: "1502834523",
  handle: "lena_k",
  name: "Lena K.",
  avatarUrl: null,
  followers: null,
};

describe("this server's mailer and X directory, from the tests' settings", () => {
  test("the settings: a dev build with the fake X login and no keys", () => {
    expect(serverEnv.DEV_MOCKS).toBe(true);
    expect(serverEnv.TURNKEY_FAKE).toBe(true);
    expect(serverEnv.RESEND_API_KEY).toBe("");
    expect(serverEnv.MAIL_FROM).toBe("");
    expect(serverEnv.TWITTERAPI_IO_KEY).toBe("");
  });

  test("the mailer keeps its mails in the dev outbox", async () => {
    const mailer = await serverMailer();
    const code = mail();
    const invitation = invitationMail({
      to: "lena@runtime.example",
      appUrl: serverEnv.APP_URL,
    });
    expect(await mailer.send(code)).toBe(true);
    expect(await mailer.send(invitation)).toBe(true);
    expect(devMailOutbox.newest().slice(0, 2)).toEqual([invitation, code]);
    expect(outside.calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("the directory is the fake X login's: every handle is an account under its fake id", async () => {
    const directory = await serverXDirectory();
    expect(await directory.byHandle("@Runtime_Member")).toEqual({
      id: fakeXUserId("runtime_member"),
      handle: "runtime_member",
      name: "Fake runtime_member",
      avatarUrl: null,
      followers: null,
    });
    expect(await directory.byHandle("not a handle")).toBeNull();
    // (A search isn't tried here: it reads the fake login's members from
    // the database, which these tests don't have. x-directory.dev.test.ts
    // runs one against a database that is none.)
    expect(outside.calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("each is made once", async () => {
    expect(serverMailer()).toBe(serverMailer());
    expect(await serverMailer()).toBe(await serverMailer());
    expect(serverXDirectory()).toBe(serverXDirectory());
    expect(await serverXDirectory()).toBe(await serverXDirectory());
  });
});

describe("the mailer from other settings", () => {
  test("with Resend's key and a sender, mails go to Resend with exactly those, dev build or not", async () => {
    for (const DEV_MOCKS of [false, true]) {
      outside.calls = [];
      outside.answer = () => new Response(JSON.stringify({ id: "an-id" }));
      const mailer = await createServerMailer({
        RESEND_API_KEY: RESEND_KEY,
        MAIL_FROM: FROM,
        DEV_MOCKS,
      });
      const sent = mail();
      expect(await mailer.send(sent)).toBe(true);
      expect(outside.calls).toHaveLength(1);
      const [{ url, init }] = outside.calls;
      expect(url).toBe("https://api.resend.com/emails");
      expect(init.headers).toEqual({
        Authorization: `Bearer ${RESEND_KEY}`,
        "Content-Type": "application/json",
      });
      expect(JSON.parse(init.body as string)).toEqual({
        from: FROM,
        to: [sent.to],
        subject: sent.subject,
        text: sent.text,
        html: sent.html,
      });
      // The outbox is for a dev build without a key: it gets none of these.
      expect(devMailOutbox.newest()).not.toContainEqual(sent);
    }
    expect(errors).toEqual([]);
  });

  test("a dev build without a key keeps its mails in the outbox, whatever the sender", async () => {
    for (const MAIL_FROM of ["", FROM]) {
      const mailer = await createServerMailer({
        RESEND_API_KEY: "",
        MAIL_FROM,
        DEV_MOCKS: true,
      });
      const sent = mail();
      expect(await mailer.send(sent)).toBe(true);
      expect(devMailOutbox.newest()[0]).toEqual(sent);
    }
    expect(outside.calls).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("without dev mocks there is no outbox: without a key nothing is sent or kept", async () => {
    const mailer = await createServerMailer({
      RESEND_API_KEY: "",
      MAIL_FROM: FROM,
      DEV_MOCKS: false,
    });
    const sent = mail();
    expect(await mailer.send(sent)).toBe(false);
    expect(devMailOutbox.newest()).not.toContainEqual(sent);
    expect(outside.calls).toEqual([]);
    expect(errors).toEqual(["[mail-alert] not sent: not_configured"]);
  });

  test("a production build has no outbox, even with settings that ask for one", async () => {
    const before = process.env.NODE_ENV;
    let made: Promise<Mailer>;
    try {
      // Only while the mailer is made: what it is made of is decided at once.
      Object.assign(process.env, { NODE_ENV: "production" });
      made = createServerMailer({
        RESEND_API_KEY: "",
        MAIL_FROM: "",
        DEV_MOCKS: true,
      });
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
    const sent = mail();
    expect(await (await made).send(sent)).toBe(false);
    expect(devMailOutbox.newest()).not.toContainEqual(sent);
    expect(errors).toEqual(["[mail-alert] not sent: not_configured"]);
  });
});

describe("the two keys (the verification round's N-06)", () => {
  const SECURITY_KEY = "re_security-test-key";
  const SECURITY_FROM = "Bench <security@runtime.example>";
  /** The key and the sender of each request that went to Resend. */
  const sentWith = () =>
    outside.calls.map(({ init }) => [
      (init.headers as Record<string, string>).Authorization,
      (JSON.parse(init.body as string) as { from: string }).from,
    ]);

  test("security mail goes with its own key and sender, the rest with the other", async () => {
    outside.answer = () => new Response(JSON.stringify({ id: "an-id" }));
    const mailer = await createServerMailer({
      RESEND_API_KEY: RESEND_KEY,
      MAIL_FROM: FROM,
      RESEND_SECURITY_API_KEY: SECURITY_KEY,
      SECURITY_MAIL_FROM: SECURITY_FROM,
      DEV_MOCKS: false,
    });
    expect(await mailer.send(mail())).toBe(true);
    expect(
      await mailer.send(
        invitationMail({
          to: "lena@runtime.example",
          appUrl: serverEnv.APP_URL,
        })
      )
    ).toBe(true);
    expect(sentWith()).toEqual([
      [`Bearer ${SECURITY_KEY}`, SECURITY_FROM],
      [`Bearer ${RESEND_KEY}`, FROM],
    ]);
    expect(errors).toEqual([]);
  });

  test("outside production, without a security key, security mail takes the other key; in production it isn't sent", async () => {
    outside.answer = () => new Response(JSON.stringify({ id: "an-id" }));
    const dev = await createServerMailer({
      RESEND_API_KEY: RESEND_KEY,
      MAIL_FROM: FROM,
      DEV_MOCKS: false,
    });
    expect(await dev.send(mail())).toBe(true);
    expect(sentWith()).toEqual([[`Bearer ${RESEND_KEY}`, FROM]]);

    outside.calls = [];
    const before = process.env.NODE_ENV;
    let made: Promise<Mailer>;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      made = createServerMailer({
        RESEND_API_KEY: RESEND_KEY,
        MAIL_FROM: FROM,
        DEV_MOCKS: false,
      });
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
    const production = await made;
    expect(await production.send(mail())).toBe(false);
    expect(
      await production.send(
        invitationMail({
          to: "lena@runtime.example",
          appUrl: serverEnv.APP_URL,
        })
      )
    ).toBe(true);
    expect(sentWith()).toEqual([[`Bearer ${RESEND_KEY}`, FROM]]);
    expect(errors).toEqual(["[mail-alert] not sent: not_configured"]);
  });

  test("the daily caps are asked before a mail goes, a security mail's with its address: one held back is sent nowhere", async () => {
    const asked: string[] = [];
    const mailer = await createServerMailer(
      { RESEND_API_KEY: RESEND_KEY, MAIL_FROM: FROM, DEV_MOCKS: false },
      {
        caps: {
          take: async (kind) => {
            asked.push(kind);
            return 0;
          },
          takeFor: async (kind, to) => {
            asked.push(`${kind} ${to}`);
            return "cap";
          },
        },
      }
    );
    const code = mail();
    expect(await mailer.send(code)).toBe(false);
    expect(asked).toEqual([`code ${code.to}`]);
    expect(outside.calls).toEqual([]);
    expect(errors).toEqual([
      "[mail-alert] not sent: the day's cap is reached (code)",
    ]);
  });
});

describe("the X directory from other settings", () => {
  test("without the fake X login it is twitterapi.io, with exactly the settings' key", async () => {
    for (const DEV_MOCKS of [false, true]) {
      outside.calls = [];
      outside.answer = lena;
      const directory = await createServerXDirectory({
        TWITTERAPI_IO_KEY: X_KEY,
        DEV_MOCKS,
        TURNKEY_FAKE: false,
      });
      expect(await directory.byHandle("lena_k")).toEqual(LENA);
      expect(outside.calls).toHaveLength(1);
      const [{ url, init }] = outside.calls;
      expect(url).toBe(
        "https://api.twitterapi.io/twitter/user/info?userName=lena_k"
      );
      expect(init.headers).toEqual({ "X-API-Key": X_KEY });
    }
    expect(errors).toEqual([]);
  });

  test("with the fake X login the accounts are the fake ones, whatever key there is", async () => {
    for (const TWITTERAPI_IO_KEY of ["", X_KEY]) {
      const directory = await createServerXDirectory({
        TWITTERAPI_IO_KEY,
        DEV_MOCKS: true,
        TURNKEY_FAKE: true,
      });
      expect((await directory.byHandle("lena_k"))?.id).toBe("fake_lena_k");
    }
    expect(outside.calls).toEqual([]);
  });

  test("the fake accounts need dev mocks too: the settings never give the fake login without them", async () => {
    outside.answer = lena;
    const directory = await createServerXDirectory({
      TWITTERAPI_IO_KEY: X_KEY,
      DEV_MOCKS: false,
      TURNKEY_FAKE: true,
    });
    expect(await directory.byHandle("lena_k")).toEqual(LENA);
    expect(outside.calls).toHaveLength(1);
  });

  test("without a key and without the fake X login nothing can be looked up", async () => {
    const directory = await createServerXDirectory({
      TWITTERAPI_IO_KEY: "",
      DEV_MOCKS: true,
      TURNKEY_FAKE: false,
    });
    const error = await directory.byHandle("lena_k").then(
      () => undefined,
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(XDirectoryError);
    expect((error as XDirectoryError).reason).toBe("not_configured");
    expect(outside.calls).toEqual([]);
    expect(errors).toEqual(["[x-directory] lookup failed: not_configured"]);
  });

  test("a production build has no fake accounts, even with settings that ask for them", async () => {
    const before = process.env.NODE_ENV;
    let made: Promise<XDirectory>;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      made = createServerXDirectory({
        TWITTERAPI_IO_KEY: X_KEY,
        DEV_MOCKS: true,
        TURNKEY_FAKE: true,
      });
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
    outside.answer = lena;
    expect(await (await made).byHandle("lena_k")).toEqual(LENA);
    expect(outside.calls).toHaveLength(1);
  });
});
