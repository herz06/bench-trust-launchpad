import "./test-env";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createServerAlertSender, installServerAlerts } from "./alerts-runtime";
import { serverEnv } from "./env";
import { devMailOutbox } from "./mail-outbox.dev";

/**
 * The alert sender from the settings. The tests' own (test-env.ts) are a
 * dev build's without a key of Resend's and without ALERT_EMAILS: nothing
 * is mailed. Other settings are passed in, with keys that stand for real
 * ones; what would go to Resend then goes to `outside`.
 */

type Call = { url: string; init: RequestInit };
const outside: { calls: Call[] } = { calls: [] };
let spies: ReturnType<typeof spyOn>[];
let info: string[];

beforeEach(() => {
  outside.calls = [];
  info = [];
  spies = [
    spyOn(globalThis, "fetch").mockImplementation((async (
      url: string | URL | Request,
      init?: RequestInit
    ) => {
      outside.calls.push({ url: String(url), init: init ?? {} });
      return new Response(JSON.stringify({ id: "an-id" }));
    }) as unknown as typeof fetch),
    spyOn(console, "info").mockImplementation((...parts: unknown[]) => {
      info.push(parts.join(" "));
    }),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

const SETTINGS: Parameters<typeof createServerAlertSender>[0] = {
  ALERT_EMAILS: ["first@alerts.example", "second@alerts.example"],
  RESEND_API_KEY: "re_notices-test-key",
  RESEND_SECURITY_API_KEY: "re_security-test-key",
  SECURITY_MAIL_FROM: "Bench security <security@alerts.example>",
  MAIL_FROM: "Bench <hello@alerts.example>",
  DEV_MOCKS: false,
  SOLANA_CLUSTER: "mainnet",
};

/** Each request to Resend: its key, its sender, whom it went to and its subject. */
const sent = () =>
  outside.calls.map(({ url, init }) => {
    const body = JSON.parse(init.body as string) as {
      from: string;
      to: string[];
      subject: string;
    };
    return [
      url,
      (init.headers as Record<string, string>).Authorization,
      body.from,
      body.to,
      body.subject,
    ];
  });

describe("the alert sender from the server's settings", () => {
  test("without ALERT_EMAILS there is none: the tests' settings, and any settings without an address", async () => {
    expect(serverEnv.ALERT_EMAILS).toEqual([]);
    expect(await createServerAlertSender(serverEnv, "web")).toBeNull();
    expect(
      await createServerAlertSender({ ...SETTINGS, ALERT_EMAILS: [] }, "jobs")
    ).toBeNull();
    expect(outside.calls).toEqual([]);
  });

  test("an alert goes to every address through the security mail's key and sender, and says which process and chain it is from", async () => {
    const sender = await createServerAlertSender(SETTINGS, "jobs");
    sender!.note("[alert] the day's spending can't be read: nothing is sent");
    await sender!.flush();
    const subject =
      "Bench alert (jobs, mainnet): [alert] the day's spending can't be read: nothing is sent";
    expect(sent()).toEqual([
      [
        "https://api.resend.com/emails",
        "Bearer re_security-test-key",
        SETTINGS.SECURITY_MAIL_FROM,
        ["first@alerts.example"],
        subject,
      ],
      [
        "https://api.resend.com/emails",
        "Bearer re_security-test-key",
        SETTINGS.SECURITY_MAIL_FROM,
        ["second@alerts.example"],
        subject,
      ],
    ]);
    // The web server's say so too.
    outside.calls = [];
    const web = await createServerAlertSender(
      { ...SETTINGS, SOLANA_CLUSTER: "devnet" },
      "web"
    );
    web!.note("[payer-alert] the day's total is reached: deposit");
    await web!.flush();
    expect(sent()[0][4]).toBe(
      "Bench alert (web, devnet): [payer-alert] the day's total is reached: deposit"
    );
  });

  test("outside production a missing security key is the other key's, and a missing security sender the other sender; in production nothing goes out with the other key", async () => {
    const settings = {
      ...SETTINGS,
      RESEND_SECURITY_API_KEY: "",
      SECURITY_MAIL_FROM: "",
      ALERT_EMAILS: ["one@alerts.example"],
    };
    const dev = await createServerAlertSender(settings, "web");
    dev!.note("[alert] in development");
    await dev!.flush();
    expect(sent().map((row) => row.slice(1, 3))).toEqual([
      ["Bearer re_notices-test-key", SETTINGS.MAIL_FROM],
    ]);

    outside.calls = [];
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const before = process.env.NODE_ENV;
    try {
      Object.assign(process.env, { NODE_ENV: "production" });
      const production = await createServerAlertSender(settings, "web");
      production!.note("[alert] in production");
      await production!.flush();
    } finally {
      Object.assign(process.env, { NODE_ENV: before });
    }
    expect(outside.calls).toEqual([]);
    // Said by the mailer, as a mail that wasn't sent; never mailed in turn.
    expect(errors.mock.calls[0]).toEqual([
      "[mail-alert] not sent: not_configured",
    ]);
    errors.mockRestore();
  });

  test("a dev build without a key keeps the mails in its outbox and says each one's subject", async () => {
    const sender = await createServerAlertSender(
      {
        ...SETTINGS,
        RESEND_API_KEY: "",
        RESEND_SECURITY_API_KEY: "",
        DEV_MOCKS: true,
        ALERT_EMAILS: ["one@alerts.example"],
        SOLANA_CLUSTER: "localnet",
      },
      "jobs"
    );
    sender!.note("[jobs] [alert] settle-sales: a run failed (exit code 1)");
    await sender!.flush();
    expect(outside.calls).toEqual([]);
    const subject =
      "Bench alert (jobs, localnet): [jobs] [alert] settle-sales: a run failed (exit code 1)";
    expect(devMailOutbox.newest()[0]).toMatchObject({
      to: "one@alerts.example",
      subject,
    });
    expect(info).toEqual([`[alerts] kept in the dev outbox: ${subject}`]);
    // The weekly mail goes the same way.
    expect(
      await sender!.tell("Bench jobs (jobs, localnet): still running", ["line"])
    ).toBe(true);
    expect(devMailOutbox.newest()[0]).toMatchObject({
      subject: "Bench jobs (jobs, localnet): still running",
      text: "line\n",
    });
  });
});

describe("the web server's alerts (instrumentation.ts)", () => {
  /** A console that keeps what it was asked to log. */
  function fakeConsole() {
    const logged: string[] = [];
    const keep = (...parts: unknown[]) => void logged.push(parts.join(" "));
    return {
      logged,
      target: { log: keep, info: keep, warn: keep, error: keep },
    };
  }

  test("with ALERT_EMAILS the server's console is tapped, as the web server on its chain, and one line says to how many addresses", async () => {
    const { target, logged } = fakeConsole();
    const sender = await installServerAlerts(SETTINGS, target);
    expect(logged).toEqual([
      "[alerts] lines marked as alerts are mailed to 2 addresses",
    ]);
    // No address in that line.
    expect(logged.join("\n")).not.toContain("@");
    target.error("[turnkey-alert] rate limited: getUsers (server, sign-in)");
    target.error("[market] people: unreadable");
    // Gathered for ten seconds: nothing has gone out yet.
    expect(outside.calls).toEqual([]);
    // What the tap handed over is what a mail carries: the marked line, as the web server's.
    await sender!.flush();
    expect(sent().map((row) => row.slice(3))).toEqual([
      [
        ["first@alerts.example"],
        "Bench alert (web, mainnet): [turnkey-alert] rate limited: getUsers (server, sign-in)",
      ],
      [
        ["second@alerts.example"],
        "Bench alert (web, mainnet): [turnkey-alert] rate limited: getUsers (server, sign-in)",
      ],
    ]);
    expect(
      (JSON.parse(outside.calls[0].init.body as string) as { text: string })
        .text
    ).not.toContain("unreadable");
    // Both lines were logged as before, after the one that says the tap is on.
    expect(logged.slice(1)).toEqual([
      "[turnkey-alert] rate limited: getUsers (server, sign-in)",
      "[market] people: unreadable",
    ]);

    const one = fakeConsole();
    await installServerAlerts(
      { ...SETTINGS, ALERT_EMAILS: ["one@alerts.example"] },
      one.target
    );
    expect(one.logged).toEqual([
      "[alerts] lines marked as alerts are mailed to 1 address",
    ]);
  });

  test("without it nothing is tapped, and one line says so", async () => {
    const { target, logged } = fakeConsole();
    const before = { ...target };
    expect(
      await installServerAlerts({ ...SETTINGS, ALERT_EMAILS: [] }, target)
    ).toBeNull();
    expect(logged).toEqual([
      "[alerts] ALERT_EMAILS isn't set: alerts stay in the log, and nothing is mailed",
    ]);
    expect(target).toEqual(before);
  });

  test("the server installs them last at its start, after every check has passed", () => {
    const source = readFileSync(
      path.resolve(import.meta.dir, "../../../instrumentation.ts"),
      "utf8"
    )
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "")
      .replace(/\s+/g, " ");
    expect(source).toContain(
      "await checkClusterAtStart({ browser: true }); await installServerAlerts(serverEnv); }"
    );
    expect(source.match(/installServerAlerts\(/g)).toHaveLength(1);
  });
});
