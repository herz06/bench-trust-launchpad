import "./test-env";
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
  test("to one address: 5 in an hour, whoever asks; in all: 1,000 in an hour", () => {
    expect(CODE_MAIL_LIMITS).toEqual({
      perAddress: { limit: 5, windowMs: HOUR },
      inAll: { limit: 1_000, windowMs: HOUR },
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
      expect(allowCodeMail(address)).toBe(true);
    expect(errors).toEqual([]);
    expect(allowCodeMail(address.toLowerCase())).toBe(false);
    expect(errors).toEqual(["[onboarding] code mail held back: address_limit"]);
  });
});
