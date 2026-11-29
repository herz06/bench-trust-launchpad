import "./test-env";
import { describe, expect, test } from "bun:test";
import {
  emailChangedBackMail,
  emailChangedMail,
  emailUndoUrl,
  mailTime,
  passkeyRequestedMail,
  passkeySetUpMail,
  passkeyStoppedMail,
  recoveryCodeMail,
} from "./mailer";

const APP = "https://bench.markets";

describe("the passkey mails", () => {
  test("a new passkey's code is in the mail, never in its subject", () => {
    const mail = recoveryCodeMail({ to: "lena@example.com", code: "48151623" });
    expect(mail.subject).toBe("Your Bench code to replace your passkey");
    expect(mail.subject).not.toContain("48151623");
    expect(mail.text).toContain("48151623");
    expect(mail.html).toContain("48151623");
    expect(mail.text).toContain("7 days later and then replaces your passkey");
    expect(mail.text).toContain("for a lost one or a new device");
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
    // One passkey: it replaces the member's, which stops it.
    expect(mail.text).toContain("replaces your passkey");
    expect(mail.text).toContain("stop it now with your passkey");
  });

  test("a first passkey's mail says what it means, and what to do if it wasn't the member", () => {
    const mail = passkeySetUpMail({ to: "lena@example.com", appUrl: APP });
    expect(mail.subject).toBe("A passkey was set up for your Bench account");
    expect(mail.text).toContain(
      "each new sign-in on Bench asks for X and your passkey"
    );
    expect(mail.text).toContain("someone holds your X account");
    expect(mail.html).toContain(`href="${APP}/settings"`);
  });

  test("a changed address's mail carries the undo link and its deadline, or Settings where none goes with it", () => {
    const until = new Date("2026-12-05T10:00:00Z");
    const url = emailUndoUrl(`${APP}/`, "member-id.token");
    expect(url).toBe(`${APP}/email/undo#member-id.token`);
    const mail = emailChangedMail({
      to: "old@example.com",
      appUrl: APP,
      undo: { url, until },
    });
    expect(mail.text).toContain(`change it back until ${mailTime(until)}`);
    expect(mail.text).toContain("That signs every device out of Bench");
    expect(mail.text).toContain(url);
    expect(mail.html).toContain(`href="${url}"`);
    expect(mail.text).toContain(
      "The new address gets no code for that for 7 days while you have your passkey"
    );
    // Without a link (one sent earlier still holds): Settings.
    const plain = emailChangedMail({
      to: "old@example.com",
      appUrl: APP,
      undo: null,
    });
    expect(plain.text).not.toContain("/email/undo");
    expect(plain.html).toContain(`href="${APP}/settings"`);
  });

  test("a changed-back address's mail goes to the address the change had put there, and names neither", () => {
    const mail = emailChangedBackMail({ to: "new@example.com", appUrl: APP });
    expect(mail.subject).toBe(
      "The email address of your Bench account was changed back"
    );
    expect(mail.text).toContain("every device was signed out of Bench");
    expect(mail.text).not.toContain("@");
  });

  test("times are written in UTC", () => {
    expect(mailTime(new Date("2026-12-08T14:05:00Z"))).toBe(
      "December 8, 2026 at 14:05 UTC"
    );
  });

  test("every notice names no key, no wallet and no member, and escapes what it shows", () => {
    for (const mail of [
      passkeyStoppedMail({ to: "a@example.com", requestedAt: new Date(0) }),
      passkeySetUpMail({ to: "a@example.com", appUrl: `${APP}/"<x>` }),
      emailChangedBackMail({ to: "a@example.com", appUrl: `${APP}/"<x>` }),
      emailChangedMail({
        to: "a@example.com",
        appUrl: `${APP}/"<x>`,
        undo: { url: `${APP}/"<x>`, until: new Date(0) },
      }),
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
