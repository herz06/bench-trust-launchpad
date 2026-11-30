import "./test-env";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  allowCodeMail,
  CODE_MAIL_LIMITS,
  createCodeMailLimit,
} from "./code-mail-limit";

const HOUR = 60 * 60_000;

/** A clock that only moves when a test moves it. */
function clock() {
  const state = { time: 1_762_900_000_000 };
  return { state, now: () => state.time };
}

describe("how many mails with a code go out", () => {
  test("to one address: 5 in an hour, whoever asks; in all: 200 in an hour (N-06; it was 1,000)", () => {
    expect(CODE_MAIL_LIMITS).toEqual({
      perAddress: { limit: 5, windowMs: HOUR },
      inAll: { limit: 200, windowMs: HOUR },
    });
  });

  test("the sixth mail to an address within the hour is held back, and the next hour's first goes", () => {
    const c = clock();
    const allow = createCodeMailLimit(CODE_MAIL_LIMITS, c.now);
    for (let sent = 0; sent < 5; sent++)
      expect(allow("lena@example.com")).toBe("ok");
    expect(allow("lena@example.com")).toBe("address_limit");
    expect(allow("lena@example.com")).toBe("address_limit");
    // Another address is another count.
    expect(allow("peter@example.com")).toBe("ok");
    c.state.time += HOUR - 1;
    expect(allow("lena@example.com")).toBe("address_limit");
    c.state.time += 1;
    expect(allow("lena@example.com")).toBe("ok");
  });

  test("an address counts as one however it is capitalized or spaced", () => {
    const allow = createCodeMailLimit(
      {
        perAddress: { limit: 2, windowMs: HOUR },
        inAll: CODE_MAIL_LIMITS.inAll,
      },
      clock().now
    );
    expect(allow("Lena@Example.com")).toBe("ok");
    expect(allow(" lena@example.COM ")).toBe("ok");
    expect(allow("LENA@EXAMPLE.COM")).toBe("address_limit");
  });

  test("past the count for all, every address is held back until the hour is over", () => {
    const c = clock();
    const allow = createCodeMailLimit(
      {
        perAddress: CODE_MAIL_LIMITS.perAddress,
        inAll: { limit: 3, windowMs: HOUR },
      },
      c.now
    );
    for (const address of ["a@example.com", "b@example.com", "c@example.com"])
      expect(allow(address)).toBe("ok");
    expect(allow("d@example.com")).toBe("overall_limit");
    expect(allow("a@example.com")).toBe("overall_limit");
    c.state.time += HOUR;
    expect(allow("d@example.com")).toBe("ok");
  });

  test("a mailbox that is full for the hour takes nothing from what everyone shares", () => {
    const allow = createCodeMailLimit(
      {
        perAddress: { limit: 1, windowMs: HOUR },
        inAll: { limit: 2, windowMs: HOUR },
      },
      clock().now
    );
    expect(allow("lena@example.com")).toBe("ok");
    // Held back by its own count, twenty times: none of them counts for all.
    for (let again = 0; again < 20; again++)
      expect(allow("lena@example.com")).toBe("address_limit");
    expect(allow("peter@example.com")).toBe("ok");
    expect(allow("third@example.com")).toBe("overall_limit");
  });
});

describe("this server's count", () => {
  let errors: string[];
  let spy: ReturnType<typeof spyOn>;
  beforeEach(() => {
    errors = [];
    spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
      errors.push(args.join(" "));
    });
  });
  afterEach(() => spy.mockRestore());

  test("lets five mails to an address through, and logs the sixth as a fixed line without the address", () => {
    const address = "Held.Back@code-mail-limit.example";
    for (let sent = 0; sent < 5; sent++)
      expect(allowCodeMail(address, "onboarding")).toBe(true);
    expect(errors).toEqual([]);
    expect(allowCodeMail(address.toLowerCase(), "onboarding")).toBe(false);
    expect(errors).toEqual(["[onboarding] code mail held back: address_limit"]);
  });

  test("the line names its caller: a change of address on the Settings page logs as the settings, counted with the sign-up's mails", () => {
    const address = "Changed.To@code-mail-limit.example";
    // The sign-up's and the settings' mails to one address are one count.
    for (let sent = 0; sent < 3; sent++)
      expect(allowCodeMail(address, "onboarding")).toBe(true);
    for (let sent = 0; sent < 2; sent++)
      expect(allowCodeMail(address, "settings")).toBe(true);
    expect(allowCodeMail(address, "settings")).toBe(false);
    expect(allowCodeMail(address, "onboarding")).toBe(false);
    expect(errors).toEqual([
      "[settings] code mail held back: address_limit",
      "[onboarding] code mail held back: address_limit",
    ]);
    for (const line of errors) {
      expect(line).not.toContain(address);
      expect(line).not.toContain(address.toLowerCase());
    }
  });

  test("each caller passes its own word: the sign-up's runtime the sign-up's, the settings' runtime the settings', the passkeys' the sign-in's, and the sign-up's for a sign-up's code sent with a first passkey", () => {
    const callsIn = (file: string) =>
      [
        ...readFileSync(path.join(import.meta.dir, file), "utf8")
          .replace(/\s+/g, " ")
          .matchAll(/allowCodeMail\(([^)]*)\)/g),
      ].map(([, args]) => args.trim());
    expect(callsIn("onboarding-runtime.ts")).toEqual(['mail.to, "onboarding"']);
    // A change of address's code, and since 2026-11-30 the code to the
    // address on file (account-settings.ts: startConfirmOnFile): both the
    // settings' own count.
    expect(callsIn("account-settings-runtime.ts")).toEqual([
      'mail.to, "settings"',
      'mail.to, "settings"',
    ]);
    // Since 2026-11-30 a new member's sign-up comes with their first passkey
    // (passkey-flows.ts: finishWithFirstPasskey): its code counts as the
    // sign-up's, wherever it is asked for.
    expect(callsIn("passkey-runtime.ts")).toEqual([
      'address, "sign-in"',
      'mail.to, "onboarding"',
    ]);
  });

  test("a lost passkey's codes have their own count per address: a used-up sign-up count doesn't hold them back, nor the other way round", () => {
    // The sign-up's and the settings' five go first: a lost passkey's code still goes out.
    const signUpFirst = "Sign.Up.First@code-mail-limit.example";
    for (let sent = 0; sent < 5; sent++)
      expect(allowCodeMail(signUpFirst, "onboarding")).toBe(true);
    expect(allowCodeMail(signUpFirst, "settings")).toBe(false);
    for (let sent = 0; sent < 5; sent++)
      expect(allowCodeMail(signUpFirst, "sign-in")).toBe(true);
    expect(allowCodeMail(signUpFirst, "sign-in")).toBe(false);
    // A lost passkey's five go first: the sign-up's still go out.
    const lostFirst = "Lost.Passkey.First@code-mail-limit.example";
    for (let sent = 0; sent < 5; sent++)
      expect(allowCodeMail(lostFirst, "sign-in")).toBe(true);
    expect(allowCodeMail(lostFirst, "sign-in")).toBe(false);
    for (let sent = 0; sent < 5; sent++)
      expect(allowCodeMail(lostFirst, "onboarding")).toBe(true);
    expect(allowCodeMail(lostFirst, "onboarding")).toBe(false);
    expect(errors).toEqual([
      "[settings] code mail held back: address_limit",
      "[sign-in] code mail held back: address_limit",
      "[sign-in] code mail held back: address_limit",
      "[onboarding] code mail held back: address_limit",
    ]);
  });

  // Last: it uses up this process's count of a lost passkey's codes for the hour.
  test("past the count for all, a code isn't sent for anyone: said with the mail alert's prefix, without the address", () => {
    // The tests above sent some of this hour's already: the rest go, each to its own address.
    let sent = 0;
    while (
      sent <= CODE_MAIL_LIMITS.inAll.limit &&
      allowCodeMail(`member-${sent}@code-mail-limit.example`, "sign-in")
    )
      sent += 1;
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThan(CODE_MAIL_LIMITS.inAll.limit);
    expect(errors).toEqual([
      "[mail-alert] [sign-in] code mail held back: overall_limit",
    ]);
  });
});
