import { describe, expect, test } from "bun:test";
import { displayNameOf } from "../onboarding/rules";
import { emailStep, nameChanged, readAgainAfter } from "./screen";
import type { AccountSettings } from "./types";

const settings = (over: Partial<AccountSettings> = {}): AccountSettings => ({
  benchHandle: "lena",
  name: "Lena",
  email: "lena@example.com",
  pendingEmail: null,
  codeExpiresAt: null,
  resendAt: null,
  ...over,
});

describe("what the email panel shows", () => {
  test("the confirmed address, and the form once the member presses Change", () => {
    expect(emailStep(settings(), false)).toEqual({
      kind: "show",
      email: "lena@example.com",
    });
    expect(emailStep(settings(), true)).toEqual({
      kind: "form",
      email: "lena@example.com",
    });
    // A member from before addresses were asked for has none.
    expect(emailStep(settings({ email: null }), false)).toEqual({
      kind: "show",
      email: null,
    });
  });

  test("a code that is waited for: the address Bench holds, whatever the form says, and whether or not the form is open", () => {
    const waiting = settings({
      pendingEmail: "new@example.com",
      codeExpiresAt: 1_762_900_600,
      resendAt: 1_762_900_060,
    });
    for (const editing of [false, true])
      expect(emailStep(waiting, editing)).toEqual({
        kind: "code",
        email: "lena@example.com",
        sentTo: "new@example.com",
        expiresAt: 1_762_900_600,
      });
  });

  test("an address without a code's time is no code to enter", () => {
    expect(
      emailStep(settings({ pendingEmail: "new@example.com" }), false).kind
    ).toBe("show");
  });
});

describe("after a refused code", () => {
  test("the settings are read again where the code may be gone, or the change made", () => {
    for (const code of [
      "no_code",
      "code_expired",
      "too_many_attempts",
      "email_taken",
      "not_set_up",
    ])
      expect(readAgainAfter(code)).toBe(true);
    for (const code of [
      "wrong_code",
      "bad_request",
      "rate_limited",
      "request_failed",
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
