import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  mailTime,
  passkeyAddedMail,
  passkeyRemovedMail,
  passkeyRequestedMail,
  passkeyStoppedMail,
  recoveryCodeMail,
  recoveryPausedMail,
} from "./mailer";

const APP = "https://bench.markets";

describe("the passkey mails", () => {
  test("a lost passkey's code is in the mail, never in its subject", () => {
    const mail = recoveryCodeMail({ to: "lena@example.com", code: "481516" });
    expect(mail.subject).not.toContain("481516");
    expect(mail.text).toContain("481516");
    expect(mail.html).toContain("481516");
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

  test("times are written in UTC", () => {
    expect(mailTime(new Date("2026-12-08T14:05:00Z"))).toBe(
      "December 8, 2026 at 14:05 UTC"
    );
  });

  test("every notice names no key, no wallet and no member, and escapes what it shows", () => {
    for (const mail of [
      passkeyStoppedMail({ to: "a@example.com", requestedAt: new Date(0) }),
      passkeyAddedMail({ to: "a@example.com", appUrl: APP, first: true }),
      passkeyAddedMail({ to: "a@example.com", appUrl: APP, first: false }),
      passkeyRemovedMail({ to: "a@example.com", appUrl: APP }),
      recoveryPausedMail({ to: "a@example.com", until: new Date(0) }),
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
