import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { displayNameOf } from "../onboarding/rules";
import {
  addressNote,
  codeNote,
  emailStep,
  expiredNote,
  formNote,
  nameChanged,
  readAgainAfter,
  SESSIONS_NOTE,
} from "./screen";
import type { AccountSettings } from "./types";

const settings = (over: Partial<AccountSettings> = {}): AccountSettings => ({
  benchHandle: "lena",
  name: "Lena",
  email: "lena@example.com",
  emailProven: true,
  emailOnFile: false,
  emailNewUntil: null,
  pendingEmail: null,
  codeExpiresAt: null,
  resendAt: null,
  ...over,
});

const NOW = 1_762_900_000;

describe("what the email panel says of the address (the verification round's R-H-08, R-H-08-V1)", () => {
  const day = (iso: string) => `day(${iso})`;

  test("a proven address: shown, nothing to do", () => {
    expect(addressNote(settings(), day)).toEqual({
      text: "Your address: lena@example.com. It is never shown to others.",
      confirmAgain: false,
    });
  });

  // The re-check round's T-02-1-V1: an address on file Bench didn't prove
  // (phase 1's, confirmed before 2026-11-28, or a writer's look-alike) is
  // never sent to the page, and the panel names none: the member types theirs.
  test("one Bench didn't prove: not named, and the member is asked to enter theirs and confirm it", () => {
    const onFile = settings({
      email: null,
      emailProven: false,
      emailOnFile: true,
    });
    expect(addressNote(onFile, day)).toEqual({
      text: "Your account has an email address from before that Bench hasn't confirmed. Enter your email address and confirm it with a code: until then Bench sends no code to replace your passkey.",
      confirmAgain: true,
    });
    // Whatever an answer holds, an address Bench didn't prove is never shown.
    const unproven = addressNote(
      settings({ emailProven: false, emailOnFile: true }),
      day
    );
    expect(unproven.text).not.toContain("lena@example.com");
    expect(unproven.confirmAgain).toBe(true);
    expect(
      addressNote(settings({ emailProven: false }), day).text
    ).not.toContain("lena@example.com");
    // Its steps name none either, so nothing of it can be filled in.
    for (const editing of [false, true])
      expect(emailStep(onFile, editing, NOW)).toMatchObject({ email: null });
  });

  test("one confirmed less than 7 days ago: from when it gets a lost passkey's code", () => {
    expect(
      addressNote(settings({ emailNewUntil: 1_765_000_000 }), day)
    ).toEqual({
      text: `Your address: lena@example.com. It is never shown to others. It was confirmed less than 7 days ago, so it gets a code to replace your passkey from day(${new Date(
        1_765_000_000_000
      ).toISOString()}).`,
      confirmAgain: false,
    });
  });

  test("none: a lost passkey can't be replaced", () => {
    expect(
      addressNote(settings({ email: null, emailProven: false }), day)
    ).toEqual({
      text: "No email address is confirmed for your account. Without one, your passkey can't be replaced if you lose it.",
      confirmAgain: false,
    });
  });
});

describe("what the email panel shows", () => {
  test("the confirmed address, and the form once the member presses Change", () => {
    expect(emailStep(settings(), false, NOW)).toEqual({
      kind: "show",
      email: "lena@example.com",
      expiredFor: null,
    });
    expect(emailStep(settings(), true, NOW)).toEqual({
      kind: "form",
      email: "lena@example.com",
    });
    // A member from before addresses were asked for has none.
    expect(emailStep(settings({ email: null }), false, NOW)).toEqual({
      kind: "show",
      email: null,
      expiredFor: null,
    });
  });

  const waiting = settings({
    pendingEmail: "new@example.com",
    codeExpiresAt: NOW + 600,
    resendAt: NOW + 60,
  });

  test("a code that is waited for: the address Bench holds, whatever the form says, and whether or not the form is open", () => {
    for (const editing of [false, true])
      expect(emailStep(waiting, editing, NOW)).toEqual({
        kind: "code",
        email: "lena@example.com",
        sentTo: "new@example.com",
        expiresAt: NOW + 600,
      });
  });

  test("a code whose time is up is no longer waited for, though the page hasn't heard so from Bench yet", () => {
    for (const now of [NOW + 600, NOW + 601, NOW + 86_400])
      expect(emailStep(waiting, false, now)).toEqual({
        kind: "show",
        email: "lena@example.com",
        expiredFor: "new@example.com",
      });
    // The form for a new try, which is how a new code is asked for then.
    expect(emailStep(waiting, true, NOW + 600)).toEqual({
      kind: "form",
      email: "lena@example.com",
    });
    // A second before: still the code's step.
    expect(emailStep(waiting, false, NOW + 599).kind).toBe("code");
  });

  test("an address without a code's time is no code to enter", () => {
    expect(
      emailStep(settings({ pendingEmail: "new@example.com" }), false, NOW)
    ).toEqual({ kind: "show", email: "lena@example.com", expiredFor: null });
  });

  // T-02-1-V1: Bench sends no waiting address it didn't write there with its
  // code, so the page has none to name or to send a new code to.
  test("without a waiting address from Bench, there is no code's step, and so nothing to send a new code to", () => {
    for (const editing of [false, true])
      expect(emailStep(settings(), editing, NOW).kind).not.toBe("code");
  });
});

describe("the email panel itself (app/components/site/account-panels.tsx)", () => {
  /** The panel as it runs: without its comments. */
  const panel = readFileSync(
    fileURLToPath(
      new URL("../../components/site/account-panels.tsx", import.meta.url)
    ),
    "utf8"
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  test('fills the address field only with what the member types: "Confirm it" opens it empty, and leaving the form empties it (T-02-1-V1)', () => {
    const filled = [...panel.matchAll(/setAddress\(([^)]*)\)/g)].map(
      (call) => call[1]
    );
    expect(filled.length).toBeGreaterThan(0);
    for (const value of filled)
      expect(['""', "event.target.value"]).toContain(value);
    // "Confirm it" opens the form with an empty field; Cancel empties it.
    const confirmIt = panel.slice(
      panel.indexOf("shownAddress.confirmAgain"),
      panel.indexOf("Confirm it")
    );
    expect(confirmIt).toContain('setAddress("")');
    const cancel = panel.slice(
      panel.lastIndexOf("onClick", panel.indexOf("Cancel")),
      panel.indexOf("Cancel")
    );
    expect(cancel).toContain('setAddress("")');
    // A new code goes only to the address Bench's answer names.
    expect(panel).toContain("sendAgain(step.sentTo)");
  });
});

describe("what the email panel says", () => {
  test("under the form: the address that stays until the code is entered, or that none is confirmed", () => {
    expect(formNote("lena@example.com")).toBe(
      "We send a code to it. lena@example.com stays your address until you enter that code."
    );
    expect(formNote(null)).toBe(
      "We send a code to it. Until you enter that code, no address is confirmed for your account."
    );
  });

  test("at the code: where it went, how long it is good for, from the code's own time", () => {
    const step = {
      kind: "code" as const,
      email: "lena@example.com",
      sentTo: "new@example.com",
      expiresAt: NOW + 600,
    };
    expect(codeNote(step, NOW)).toBe(
      "Enter the six-digit code we sent to new@example.com. It expires in 10 minutes. Until you enter it, lena@example.com stays your address."
    );
    // After a reload four and a half minutes later: what is left, not ten.
    expect(codeNote(step, NOW + 270)).toContain("It expires in 5 minutes.");
    expect(codeNote(step, NOW + 541)).toContain(
      "It expires in less than a minute."
    );
    expect(codeNote(step, NOW + 480)).toContain("It expires in 2 minutes.");
    expect(codeNote(step, NOW + 540)).toContain("It expires in 1 minute.");
    expect(codeNote({ ...step, email: null }, NOW)).toContain(
      "Until you enter it, no address is confirmed for your account."
    );
  });

  test("once a code has run out", () => {
    expect(expiredNote("new@example.com", "lena@example.com")).toBe(
      "The code sent to new@example.com has expired, so nothing was changed. lena@example.com is still your address. Change it again to get a new code."
    );
    expect(expiredNote("new@example.com", null)).toBe(
      "The code sent to new@example.com has expired, so nothing was changed. Change it again to get a new code."
    );
  });
});

describe("after a refusal or a failure", () => {
  test("the settings are read again where the code may be gone, the change made, or an answer lost", () => {
    for (const code of [
      "no_code",
      "code_expired",
      "too_many_attempts",
      "email_taken",
      "not_set_up",
      // A mail that didn't go out took its code back.
      "mail_unavailable",
      // A confirmation may have been made although its answer says otherwise.
      "unavailable",
      "request_failed",
    ])
      expect(readAgainAfter(code)).toBe(true);
    for (const code of [
      "wrong_code",
      "bad_request",
      "rate_limited",
      "code_just_sent",
      "invalid_email",
    ])
      expect(readAgainAfter(code)).toBe(false);
  });
});

describe("the name panel's button", () => {
  test("only for a name that is one, and another than the one saved", () => {
    expect(nameChanged("Lena K.", "Lena", displayNameOf)).toBe(true);
    expect(nameChanged("  Lena  ", "Lena", displayNameOf)).toBe(false);
    expect(nameChanged("L", "Lena", displayNameOf)).toBe(false);
    expect(nameChanged("​​", null, displayNameOf)).toBe(false);
    expect(nameChanged("Lena", null, displayNameOf)).toBe(true);
  });
});

describe("what the page says ends a session (the second review's H-09)", () => {
  test("a sign-in anywhere ends the others; the rest end only Bench's, not a copied signing key", () => {
    expect(SESSIONS_NOTE).toEqual([
      "You stay signed in on a device for up to 30 days. Signing in again, on any device, signs out every other one, its signing key included.",
      "Signing out, changing your email, or a new passkey taking over from your old one signs your other devices out of Bench. A copy of a signing key that someone took from one of them still works until your next sign-in, or for up to 30 days: if you think that happened, sign in again.",
    ]);
    // Never the promise the page made before: that a removal signs out everywhere.
    expect(SESSIONS_NOTE.join(" ")).not.toContain("everywhere");
  });
});
