import { describe, expect, test } from "bun:test";
import { TERMS } from "./onboarding/terms";
import {
  SECURITY_CONTACT,
  SECURITY_TXT_DAYS,
  securityTxt,
} from "./security-contact";

/**
 * Bench's security contact and the file the site publishes it in
 * (security-contact.ts; RFC 9116). The route that answers it
 * (app/.well-known/security.txt/route.ts) only adds the content type.
 *   bun test app/lib/security-contact.test.ts
 */

const NOW = new Date("2026-12-01T15:45:30.123Z");

describe("Bench's security contact", () => {
  test("is the address the user named", () => {
    // Written out a second time: a slip in the constant fails here.
    expect(SECURITY_CONTACT).toBe("erik@bench.markets");
  });

  test("the terms name the same address, where they speak of reporting a weakness", () => {
    const naming = TERMS.flatMap(({ heading, blocks }) =>
      blocks.some(
        (block) => typeof block === "string" && block.includes(SECURITY_CONTACT)
      )
        ? [heading]
        : []
    );
    expect(naming).toEqual(["Acceptable use"]);
  });
});

describe("security.txt", () => {
  test("holds the two fields RFC 9116 requires, and the language", () => {
    expect(securityTxt(NOW)).toBe(
      [
        "Contact: mailto:erik@bench.markets",
        "Expires: 2027-05-30T15:45:30Z",
        "Preferred-Languages: en",
        "",
      ].join("\n")
    );
  });

  test("holds for the days it says, counted from the moment it is asked for, and less than a year", () => {
    const line = securityTxt(NOW)
      .split("\n")
      .find((text) => text.startsWith("Expires: "));
    const expires = new Date(line!.slice("Expires: ".length));
    // To the second: the file drops the milliseconds.
    expect(expires.getTime()).toBe(
      Math.floor(NOW.getTime() / 1000) * 1000 + SECURITY_TXT_DAYS * 86_400_000
    );
    expect(SECURITY_TXT_DAYS).toBeGreaterThanOrEqual(30);
    expect(SECURITY_TXT_DAYS).toBeLessThan(365);
  });

  test("every line is a field of its own, and the file ends with a line break", () => {
    const text = securityTxt(NOW);
    expect(text.endsWith("\n")).toBe(true);
    const lines = text.split("\n").slice(0, -1);
    for (const line of lines) expect(line).toMatch(/^[A-Za-z-]+: \S.*$/);
    // One contact, one end: a second of either would leave a reader to choose.
    for (const field of ["Contact", "Expires"])
      expect(
        lines.filter((line) => line.startsWith(`${field}: `))
      ).toHaveLength(1);
    expect(text).not.toContain("\r");
  });
});
