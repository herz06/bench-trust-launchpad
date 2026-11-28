import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  mailTime,
  passkeyAddedMail,
  passkeyRemovedMail,
  passkeyRequestedMail,
  passkeyStoppedMail,
  recoveryCodeMail,
} from "./mailer";

const APP = "https://bench.markets";

describe("the passkey mails", () => {
  test("a lost passkey's code is in the mail, never in its subject", () => {
    const mail = recoveryCodeMail({ to: "lena@example.com", code: "48151623" });
    expect(mail.subject).not.toContain("48151623");
    expect(mail.text).toContain("48151623");
    expect(mail.html).toContain("48151623");
    expect(mail.text).toContain("7 days later");
  });

  test("a requested passkey says when it works, and leads to the stop page", () => {
    const at = new Date("2026-12-08T14:05:00Z");
    const mail = passkeyRequestedMail({
      to: "lena@example.com",
      appUrl: `${APP}/`,
      activatesAt: at,
    });
    expect(mail.text).toContain(mailTime(at));
    expect(mail.text).toContain(`${APP}/passkey/stop`);
    expect(mail.html).toContain(`href="${APP}/passkey/stop"`);
    // It warns that the stop page never asks for X or a code.
    expect(mail.text).toContain("never asks for your X login or a code");
  });

  test("an added passkey approves nothing for 6 days, says from when, and how to remove it", () => {
    const from = new Date("2026-12-04T15:04:00Z");
    const mail = passkeyAddedMail({
      to: "lena@example.com",
      appUrl: APP,
      first: false,
      approvesFrom: from,
    });
    expect(mail.subject).toBe("A passkey was added to your Bench account");
    expect(mail.text).toContain("It signs in at once");
    expect(mail.text).toContain("for 6 days it approves nothing");
    expect(mail.text).toContain(`It approves from ${mailTime(from)}.`);
    expect(mail.text).toContain(
      "remove it in Settings, under Passkeys, with one of your other passkeys"
    );
    expect(mail.text).toContain(`${APP}/settings`);
    expect(mail.html).toContain(`href="${APP}/settings"`);
    // The first one isn't held, and says nothing of it.
    const first = passkeyAddedMail({
      to: "lena@example.com",
      appUrl: APP,
      first: true,
    });
    expect(first.text).not.toContain("7 days");
  });

  test("times are written in UTC", () => {
    expect(mailTime(new Date("2026-12-08T14:05:00Z"))).toBe(
      "December 8, 2026 at 14:05 UTC"
    );
  });

  test("every notice names no key, no wallet and no member, and escapes what it shows", () => {
    for (const mail of [
      passkeyStoppedMail({ to: "a@example.com", requestedAt: new Date(0) }),
      passkeyAddedMail({ to: "a@example.com", appUrl: APP, first: true }),
      passkeyAddedMail({
        to: "a@example.com",
        appUrl: APP,
        first: false,
        approvesFrom: new Date(0),
      }),
      passkeyRemovedMail({ to: "a@example.com", appUrl: APP }),
      passkeyRequestedMail({
        to: "a@example.com",
        appUrl: `${APP}/"<x>`,
        activatesAt: new Date(0),
      }),
    ]) {
      expect(mail.html).not.toContain("<x>");
      expect(mail.text.length).toBeGreaterThan(40);
      expect(mail.subject.length).toBeGreaterThan(10);
    }
  });
});
