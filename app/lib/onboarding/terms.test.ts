import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { TERMS, TERMS_ARE_A_DRAFT, TERMS_VERSION } from "./terms";

describe("Bench's terms, as a member accepts them", () => {
  test("are a draft, and say so", () => {
    expect(TERMS_ARE_A_DRAFT).toBe(true);
    expect(TERMS_VERSION).toBe("draft-2026-11-11");
  });

  test("say that a member's trusted sale opens at their first connection", () => {
    // docs/creator-withdrawal-model.md, Token creation and trusted sale
    // opening, rule 3: Bench's terms MUST say this.
    const sections = TERMS.filter(({ text }) =>
      text.includes("Your trusted sale opens at your first connection.")
    );
    expect(sections).toHaveLength(1);
    // And that signing up is the consent to it.
    expect(sections[0].text).toContain("Signing up is your consent to that");
  });

  test("are short: five to eight sections, each with a heading and a few sentences", () => {
    expect(TERMS.length).toBeGreaterThanOrEqual(5);
    expect(TERMS.length).toBeLessThanOrEqual(8);
    for (const section of TERMS) {
      expect(Object.keys(section).sort()).toEqual(["heading", "text"]);
      for (const part of [section.heading, section.text]) {
        // Not empty, and nothing around or inside it that a page would have to clean up.
        expect(part.trim().length).toBeGreaterThan(0);
        expect(part).toBe(part.trim());
        expect(part).not.toMatch(/\s{2,}|[\n\t]/);
      }
      expect(section.heading.length).toBeLessThanOrEqual(60);
      expect(section.text.length).toBeGreaterThanOrEqual(40);
      expect(section.text.length).toBeLessThanOrEqual(400);
      expect(section.text).toEndWith(".");
    }
    const headings = TERMS.map(({ heading }) => heading);
    expect(new Set(headings).size).toBe(headings.length);
  });

  test("have a new version whenever their text changes", () => {
    // A member accepts a version, and that record is never changed
    // (terms_acceptances). If this fails, the text was changed: give
    // TERMS_VERSION a new value in terms.ts, so that everyone is asked
    // again, and then put the new text's hash and version here.
    const text = createHash("sha256")
      .update(JSON.stringify(TERMS))
      .digest("hex");
    expect({ version: TERMS_VERSION, text }).toEqual({
      version: "draft-2026-11-11",
      text: "d9eb49fccbb23825cef6914828481bcaf9b3f9b9a202f14bcb3c31e9fea7736e",
    });
  });
});
