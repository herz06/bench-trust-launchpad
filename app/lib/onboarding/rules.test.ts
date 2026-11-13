import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import {
  BENCH_HANDLE_RULE,
  benchHandleOf,
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
  isReservedBenchHandle,
} from "./rules";

/** What isn't text at all, as a request's body can hold it. */
const NOT_TEXT = [
  undefined,
  null,
  5,
  {},
  ["lena"],
  true,
] as unknown as string[];

describe("a Bench handle", () => {
  test("is kept trimmed, without one leading @, lowercase", () => {
    expect(benchHandleOf("lena")).toBe("lena");
    expect(benchHandleOf("  lena\t\n")).toBe("lena");
    expect(benchHandleOf("@lena")).toBe("lena");
    expect(benchHandleOf(" @Lena.K_9 ")).toBe("lena.k_9");
    expect(benchHandleOf("LENA")).toBe("lena");
  });

  test("has 3 to 20 characters", () => {
    expect(benchHandleOf("ab")).toBeNull();
    expect(benchHandleOf("abc")).toBe("abc");
    expect(benchHandleOf("a".repeat(20))).toBe("a".repeat(20));
    expect(benchHandleOf("a".repeat(21))).toBeNull();
    // The @ and the spaces around it don't count.
    expect(benchHandleOf("@ab")).toBeNull();
    expect(benchHandleOf(` @${"a".repeat(20)} `)).toBe("a".repeat(20));
    expect(benchHandleOf("")).toBeNull();
    expect(benchHandleOf("   ")).toBeNull();
    expect(benchHandleOf("@")).toBeNull();
  });

  test("uses letters a to z, digits, underscores and dots, and nothing else", () => {
    expect(benchHandleOf("a_b.c_9")).toBe("a_b.c_9");
    expect(benchHandleOf("...")).toBe("...");
    expect(benchHandleOf("___")).toBe("___");
    expect(benchHandleOf("007")).toBe("007");
    for (const handle of [
      "lena k",
      "lena-k",
      "lena@k",
      "léna",
      "lena!",
      "lena/k",
      "лена",
      "lena\u200b",
      "le\nna",
      // Only one @ is dropped, and only in front.
      "@@lena",
      "lena@",
      // No space between the @ and the handle.
      "@ lena",
    ])
      expect(benchHandleOf(handle)).toBeNull();
  });

  test("is text", () => {
    for (const value of NOT_TEXT) expect(benchHandleOf(value)).toBeNull();
  });

  test("Bench's own words are nobody's: phase 1's list, and Bench's name", () => {
    for (const handle of [
      "admin",
      "administrator",
      "bench",
      "benchmarkets",
      "help",
      "support",
      "team",
      "official",
      "staff",
      "root",
      "system",
      "api",
      "www",
      "mod",
      "moderator",
      "security",
      "settings",
      "me",
      "you",
      "null",
      "undefined",
    ]) {
      expect({ handle, reserved: isReservedBenchHandle(handle) }).toEqual({
        handle,
        reserved: true,
      });
      // However it is typed: the rule is asked with the handle as it is kept.
      const typed = benchHandleOf(` @${handle.toUpperCase()} `);
      if (handle.length >= 3) expect(typed).toBe(handle);
    }
    for (const handle of ["lena", "bench_fan", "admin1", "the.team", "nul"])
      expect(isReservedBenchHandle(handle)).toBe(false);
  });
});

describe("a display name", () => {
  test("is kept trimmed, and otherwise as typed", () => {
    expect(displayNameOf("Lena K.")).toBe("Lena K.");
    expect(displayNameOf("  Lena K. \n")).toBe("Lena K.");
    expect(displayNameOf("lena  k")).toBe("lena  k");
    expect(displayNameOf("LENA")).toBe("LENA");
    expect(displayNameOf("@lena")).toBe("@lena");
  });

  test("has 2 to 50 characters, each counted once however many units it takes", () => {
    expect(displayNameOf("L")).toBeNull();
    expect(displayNameOf(" L ")).toBeNull();
    expect(displayNameOf("")).toBeNull();
    expect(displayNameOf("     ")).toBeNull();
    expect(displayNameOf("Li")).toBe("Li");
    expect(displayNameOf("x".repeat(50))).toBe("x".repeat(50));
    expect(displayNameOf("x".repeat(51))).toBeNull();
    expect(displayNameOf(` ${"x".repeat(50)} `)).toBe("x".repeat(50));
    // Any script.
    expect(displayNameOf("李娜")).toBe("李娜");
    expect(displayNameOf("لينا")).toBe("لينا");
    // A plain emoji is one character, though it takes two units in the text.
    expect(displayNameOf("🙂")).toBeNull();
    expect(displayNameOf("🙂🙂")).toBe("🙂🙂");
    expect(displayNameOf("🙂".repeat(50))).toBe("🙂".repeat(50));
    expect(displayNameOf("🙂".repeat(51))).toBeNull();
    expect(displayNameOf(`${"x".repeat(49)}🙂`)).toBe(`${"x".repeat(49)}🙂`);
    expect(displayNameOf(`${"x".repeat(50)}🙂`)).toBeNull();
    // And a very long text is refused like any other that is too long.
    expect(displayNameOf("x".repeat(1_000_000))).toBeNull();
  });

  test("holds no control character: no tab, no line break, nothing unprintable", () => {
    for (const control of [
      "\t",
      "\n",
      "\r",
      "\u0000",
      "\u0007",
      "\u001b",
      "\u007f",
      "\u0085",
      "\u009f",
    ])
      expect(displayNameOf(`Lena${control}K`)).toBeNull();
    // A space is no control character.
    expect(displayNameOf("Lena K")).toBe("Lena K");
  });

  test("holds no line or paragraph separator, and nothing that turns the text around it", () => {
    for (const mark of [
      "\u2028",
      "\u2029",
      "\u202a",
      "\u202b",
      "\u202c",
      "\u202d",
      "\u202e",
      "\u2066",
      "\u2067",
      "\u2068",
      "\u2069",
    ])
      expect(displayNameOf(`Lena${mark}K`)).toBeNull();
    // The characters next to those are ordinary ones.
    for (const ordinary of ["\u2027", "\u202f", "\u2030", "\u2065", "\u206a"])
      expect(displayNameOf(`Lena${ordinary}K`)).toBe(`Lena${ordinary}K`);
    // An emoji joined from several stays whole, and counts as its parts.
    expect(displayNameOf("👨\u200d👩\u200d👧 family")).toBe(
      "👨\u200d👩\u200d👧 family"
    );
    // Five characters each: ten of them are 50, eleven are too many.
    const family = "👨\u200d👩\u200d👧";
    expect(displayNameOf(family.repeat(10))).toBe(family.repeat(10));
    expect(displayNameOf(family.repeat(11))).toBeNull();
  });

  test("holds nothing that turns its line around, however small", () => {
    // The marks that only say which way the next characters run.
    for (const mark of ["\u061c", "\u200e", "\u200f"])
      expect(displayNameOf(`Lena${mark}K`)).toBeNull();
  });

  test("shows: at least two of its characters are ones a reader sees", () => {
    for (const unseen of [
      // Zero-width characters, a soft hyphen, the mark that starts a file.
      "\u200b\u200b",
      "\u200c\u200d\u2060",
      "\u00ad\u00ad\u00ad",
      "\ufeff\ufeff",
      // Letters that are drawn as nothing: the Hangul fillers, the Braille blank.
      "\u3164\u3164",
      "\u115f\u1160",
      "\uffa0\uffa0\uffa0",
      "\u2800\u2800",
      // Code points Unicode keeps for characters drawn as nothing, not yet
      // given one (step 10): no other class names them.
      "\u2065\u2065",
      "\ufff0\ufff1",
      "\u{e0080}\u{e0081}",
      // Symbols that the fonts that have them draw blank (step 10): the
      // musical null notehead, the Egyptian full blank.
      "\u{1d159}\u{1d159}",
      "\u{13441}\u{13441}",
      "L\u{1d159}\u{13441}",
      // Spaces of other kinds between two characters nobody sees.
      "\u200b \u2003 \u200b",
      // Marks with nothing to sit on.
      "\u0301\u0301",
      // One character that shows is one too few.
      "L\u200b",
      "\u200bL\u200b\u200b",
      "\u3164L",
    ])
      expect({ unseen, kept: displayNameOf(unseen) }).toEqual({
        unseen,
        kept: null,
      });
    // Two that show are a name, whatever stands between them.
    for (const name of ["L\u200bi", "Li\u0301", "\u3164Li", "L \u200b i"])
      expect(displayNameOf(name)).toBe(name);
    // A script that joins its letters with a zero-width character, and an
    // emoji with its selector.
    expect(
      displayNameOf("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645")
    ).toBe("\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645");
    expect(displayNameOf("\u2764\ufe0f\u2764\ufe0f")).toBe(
      "\u2764\ufe0f\u2764\ufe0f"
    );
    expect(displayNameOf("\u2764\ufe0f")).toBeNull();
  });

  test("holds no half character", () => {
    expect(displayNameOf("Lena\ud83d")).toBeNull();
    expect(displayNameOf("\ude42Lena")).toBeNull();
    expect(displayNameOf("Lena🙂")).toBe("Lena🙂");
  });

  test("is text", () => {
    for (const value of NOT_TEXT) expect(displayNameOf(value)).toBeNull();
  });
});

describe("an email address", () => {
  test("is kept trimmed, and otherwise as typed: not lowercased", () => {
    expect(emailOf("lena@example.com")).toBe("lena@example.com");
    expect(emailOf("  Lena@Example.com\n")).toBe("Lena@Example.com");
    expect(emailOf("lena+bench@mail.example.co.uk")).toBe(
      "lena+bench@mail.example.co.uk"
    );
    expect(emailOf("lena.k@exämple.com")).toBe("lena.k@exämple.com");
  });

  test("has something before one @, and a domain with a dot and an ending of two characters or more", () => {
    expect(emailOf("a@b.co")).toBe("a@b.co");
    for (const email of [
      "",
      "lena",
      "lena@",
      "@example.com",
      "lena@example",
      "lena@example.",
      "lena@example.c",
      "lena@.com",
      "lena@@example.com",
      "lena@exa@mple.com",
      "lena@example.com@",
      "le na@example.com",
      "lena@exam ple.com",
      "lena@example.c om",
      "lena\t@example.com",
      "lena@example.com\nbcc:other@example.com",
      "lena\u00a0@example.com",
    ])
      expect(emailOf(email)).toBeNull();
  });

  test("holds the two joiners some scripts write their words with, and no other format character (step 10)", () => {
    // A Persian domain and a Persian name with the zero-width non-joiner,
    // and a Devanagari domain with the zero-width joiner after a virama:
    // IDNA2008 allows both there.
    for (const email of [
      "info@\u0646\u0627\u0645\u0647\u200c\u0627\u06cc.ir",
      "\u0639\u0644\u06cc\u200c\u0631\u0636\u0627@example.ir",
      "user@\u0915\u094d\u200d\u0937.example",
    ])
      expect(emailOf(email)).toBe(email);
    // Every other format character is refused, nobody sees them: the mark
    // that turns the text around (before the address's end, or standing in
    // for a letter of its ending), the zero-width space, the word joiner, a
    // soft hyphen pasted with it.
    for (const email of [
      "a\u202eb@example.com",
      "a@a.a\u202e",
      "lena\u200b@example.com",
      "lena@exa\u2060mple.com",
      "lena\u00ad@example.com",
    ])
      expect(emailOf(email)).toBeNull();
  });

  test("is an address and nothing around it: no name, no list, no comment", () => {
    for (const email of [
      "Lena<lena@example.com>",
      "<lena@example.com>",
      "lena@example.com>",
      "lena(work)@example.com",
      "lena@example.com(work)",
      "lena,peter@example.com",
      "lena;peter@example.com",
      "mailto:lena@example.com",
      '"lena"@example.com',
      "lena\\@example.com",
      "lena@[127.0.0.1]",
    ])
      expect({ email, kept: emailOf(email) }).toEqual({ email, kept: null });
    // What addresses do hold besides letters and digits.
    for (const email of [
      "o'brien@example.com",
      "lena_k-2+bench@sub-domain.example.org",
      "lena/k=1!#$%&*?^`{|}~@example.com",
    ])
      expect(emailOf(email)).toBe(email);
  });

  test("has a name on both sides of every dot", () => {
    for (const email of [
      "a@b..com",
      "lena@example..com",
      "lena@.example.com",
      ".lena@example.com",
      "lena.@example.com",
      "le..na@example.com",
      "lena@example.com.",
    ])
      expect({ email, kept: emailOf(email) }).toEqual({ email, kept: null });
    expect(emailOf("le.na@mail.example.com")).toBe("le.na@mail.example.com");
  });

  test("has at most 100 characters", () => {
    const local = (length: number) =>
      "x".repeat(length - "@example.com".length);
    expect(emailOf(`${local(100)}@example.com`)).toHaveLength(100);
    expect(emailOf(`${local(101)}@example.com`)).toBeNull();
    // The spaces around it don't count.
    expect(emailOf(`  ${local(100)}@example.com  `)).toHaveLength(100);
    expect(emailOf(`${"x".repeat(1_000_000)}@example.com`)).toBeNull();
  });

  test("holds no control character and no half character", () => {
    for (const broken of ["\u0000", "\u0007", "\u001b", "\u007f", "\u0090"])
      expect(emailOf(`le${broken}na@example.com`)).toBeNull();
    expect(emailOf("lena\ud83d@example.com")).toBeNull();
    expect(emailOf("lena@example\ude42.com")).toBeNull();
    expect(emailOf("lena🙂@example.com")).toBe("lena🙂@example.com");
  });

  test("is text", () => {
    for (const value of NOT_TEXT) expect(emailOf(value)).toBeNull();
  });
});

describe("the code from the mail", () => {
  test("is its six digits, leading zeros kept", () => {
    expect(emailCodeOf("482913")).toBe("482913");
    expect(emailCodeOf("048291")).toBe("048291");
    expect(emailCodeOf("000000")).toBe("000000");
  });

  test("is taken without the spaces typed or pasted with it", () => {
    expect(emailCodeOf(" 482913 ")).toBe("482913");
    expect(emailCodeOf("482 913")).toBe("482913");
    expect(emailCodeOf("4 8 2 9 1 3")).toBe("482913");
    expect(emailCodeOf("\t482\u00a0913\r\n")).toBe("482913");
  });

  test("is exactly six digits and nothing else", () => {
    for (const code of [
      "",
      "      ",
      "48291",
      "4829133",
      "48291a",
      "482-913",
      "482.913",
      "+48291",
      "-48291",
      "4829１3",
      "４８２９１３",
      "٤٨٢٩١٣",
      "482913\u0000",
      "0x1f4a",
      "1e5000",
    ])
      expect(emailCodeOf(code)).toBeNull();
  });

  test("is text", () => {
    for (const value of NOT_TEXT) expect(emailCodeOf(value)).toBeNull();
  });
});

describe("the rules as sentences", () => {
  test("say what the rules are", () => {
    expect(BENCH_HANDLE_RULE).toContain("3 to 20");
    expect(DISPLAY_NAME_RULE).toContain("2 to 50");
    expect(EMAIL_RULE).toContain("email address");
  });
});

describe("the rules' own source", () => {
  test("is written in characters a reader can see: the marks a name may not hold are named by their numbers", () => {
    const source = readFileSync(path.join(import.meta.dir, "rules.ts"), "utf8");
    const unseen = [...source].filter(
      (character) => character !== "\n" && !/^[ -~]$/.test(character)
    );
    expect(unseen).toEqual([]);
  });
});

describe("what the page shares with the server", () => {
  test("rules, terms and types load nothing: no server code can follow them into a browser", () => {
    for (const file of ["rules.ts", "terms.ts", "types.ts"]) {
      const source = readFileSync(path.join(import.meta.dir, file), "utf8");
      // Without comments: what the file does, not what it says about itself.
      const code = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect({ file, loads: /\b(import|require)\b/.test(code) }).toEqual({
        file,
        loads: false,
      });
    }
  });
});
