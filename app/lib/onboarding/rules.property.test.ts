/**
 * Property tests of the sign-up's rules (rules.ts) against what a field may
 * hold (docs/docs-index.md, step 9, part 4): a Bench handle is 3 to 20 of
 * a-z, 0-9, "_" and "."; a name shows (two of its characters are ones a
 * reader sees) and holds nothing that turns its line around; an address is
 * an address and nothing around it, with a name on both sides of every dot;
 * a code is six digits. For each: what is kept meets its rule, keeping it
 * again changes nothing, and what is typed the ordinary way is kept.
 *
 * Which characters a reader sees is taken from Unicode's own properties
 * (default-ignorable, white space, marks), not from rules.ts. No network:
 *   bun test --conditions=react-server app/lib/onboarding/rules.property.test.ts
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "../property-testing";
import {
  benchHandleOf,
  displayNameOf,
  emailCodeOf,
  emailOf,
  isReservedBenchHandle,
} from "./rules";

/** Characters from every corner a member's keyboard, a paste or an attacker can reach. */
const characterArb = fc.oneof(
  { weight: 6, arbitrary: fc.constantFrom(..."abcxyzABCXYZ0189_.@-+ ") },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      "\u00e9",
      "\u00df",
      "\u0130",
      "\u0131",
      "\u017f",
      "\u212a",
      "\u212b",
      "\u03a9",
      "\u0436",
      "\u4e2d",
      "\ud55c",
      "\u0627",
      "\u{1f600}",
      "\u{1f44d}\u{1f3fd}",
      "\u{1f9d1}",
      "\u0301",
      "\u20dd",
      "\u200d",
      "\u200c",
      "\u200b",
      "\u2060",
      "\u2065",
      "\ufff0",
      "\u{e0080}",
      "\u{1d159}",
      "\u{13441}",
      "\u00ad",
      "\u00a0",
      "\u2003",
      "\u3000",
      "\ufeff",
      "\u2800",
      "\u3164",
      "\u115f",
      "\uffa0",
      "\u202e",
      "\u2066",
      "\u200f",
      "\u061c",
      "\t",
      "\n",
      "\r",
      "\u0000",
      "\u007f",
      "\u0085",
      "\u2028",
      "\u2029",
      "\ud800",
      "\udc00",
      "<",
      ">",
      "(",
      ")",
      "[",
      "]",
      ",",
      ";",
      ":",
      "\\",
      '"',
      "\u0663",
      "\uff13"
    ),
  },
  { weight: 1, arbitrary: fc.string({ unit: "grapheme", maxLength: 1 }) }
);
/** Text of any length up to `maxLength`, every length alike (fast-check's own lengths stay short). */
const textArb = (maxLength: number) =>
  fc
    .integer({ min: 0, max: maxLength })
    .chain((length) =>
      fc.array(characterArb, { minLength: length, maxLength: length })
    )
    .map((parts) => parts.join(""));

/**
 * Nobody sees it: Unicode's default-ignorable and white-space characters,
 * and the marks that only sit on another. Plus three that Unicode gives no
 * such property and that are drawn as nothing: the Braille blank, and the
 * musical null notehead and the Egyptian full blank where a font has them.
 */
const INVISIBLE =
  /[\p{Default_Ignorable_Code_Point}\p{White_Space}\p{M}\u2800\u{1d159}\u{13441}]/u;
/**
 * Unassigned code points: Unicode says nothing of how they look, so none
 * counts as one a reader sees. The generators give only those kept for
 * characters drawn as nothing (U+2065, U+FFF0, U+E0080, which INVISIBLE
 * names too; fast-check's own graphemes are all assigned). Others show as a
 * box, and rules.ts keeps them.
 */
const UNASSIGNED = /\p{Cn}/u;
/** Format characters, apart from the two joiners an address may hold (rules.ts: NOT_IN_AN_EMAIL). */
const otherFormat = (character: string) =>
  /\p{Cf}/u.test(character) && character !== "\u200c" && character !== "\u200d";

describe("a Bench handle (benchHandleOf)", () => {
  test("what is kept is 3 to 20 of a-z, 0-9, _ and ., keeps as itself, and is what was typed, trimmed, without one @, in lowercase", () => {
    fc.assert(
      fc.property(fc.oneof(textArb(24), fc.string()), (typed) => {
        const kept = benchHandleOf(typed);
        if (kept === null) return;
        expect(kept).toMatch(/^[a-z0-9_.]{3,20}$/);
        expect(benchHandleOf(kept)).toBe(kept);
        expect(kept).toBe(typed.trim().replace(/^@/, "").toLowerCase());
        // Typed with ASCII letters in either case, digits, _ and . only;
        // the one other character whose lowercase is a handle's is the
        // Kelvin sign, which becomes "k" (what is kept is ASCII all the same).
        expect(typed.trim().replace(/^@/, "")).toMatch(
          /^[a-zA-Z0-9_.\u212a]+$/
        );
      }),
      propertyOptions(500)
    );
  });

  test("any 3 to 20 of the allowed characters, in any case, with an @ and spaces around, are kept in lowercase", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 24 }).chain((length) =>
          fc.string({
            unit: fc.constantFrom(
              ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_."
            ),
            minLength: length,
            maxLength: length,
          })
        ),
        fc.constantFrom("", "@"),
        fc.constantFrom("", " ", "\t", "\u00a0"),
        (handle, at, space) => {
          const kept = benchHandleOf(`${space}${at}${handle}${space}`);
          expect(kept).toBe(
            handle.length >= 3 && handle.length <= 20
              ? handle.toLowerCase()
              : null
          );
          // The same in any case.
          expect(benchHandleOf(handle.toUpperCase())).toBe(
            benchHandleOf(handle)
          );
        }
      ),
      propertyOptions(400)
    );
  });

  test("Bench's own words are reserved whatever case they are typed in", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("admin", "bench", "support", "benchmarkets", "root"),
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        (word, upper) => {
          const typed = [...word]
            .map((ch, at) => (upper[at] ? ch.toUpperCase() : ch))
            .join("");
          expect(isReservedBenchHandle(benchHandleOf(typed)!)).toBe(true);
        }
      ),
      propertyOptions(100)
    );
  });
});

describe("a display name (displayNameOf)", () => {
  /** Short names mostly of what nobody sees, with a letter or two among it: where a name shows or doesn't. */
  const nearlyUnseenArb = fc
    .array(
      fc.oneof(
        { weight: 1, arbitrary: fc.constantFrom("L", "\u4e2d", "\u{1f600}") },
        {
          weight: 3,
          arbitrary: fc.constantFrom(
            " ",
            "\u2003",
            "\u200b",
            "\u200c",
            "\u200d",
            "\u2060",
            "\u00ad",
            "\ufeff",
            "\u0301",
            "\u3164",
            "\u115f",
            "\u2800",
            "\u2065",
            "\ufff0",
            "\u{e0080}",
            "\u{1d159}",
            "\u{13441}"
          ),
        }
      ),
      { minLength: 2, maxLength: 6 }
    )
    .map((parts) => parts.join(""));

  test("what is kept is the name trimmed, 2 to 50 characters, nothing that turns its line around or breaks it, two a reader sees, and keeps as itself", () => {
    fc.assert(
      fc.property(
        fc.oneof(textArb(60), fc.string({ maxLength: 60 }), nearlyUnseenArb),
        (typed) => {
          const kept = displayNameOf(typed);
          if (kept === null) return;
          expect(kept).toBe(typed.trim());
          const characters = [...kept];
          expect(characters.length >= 2 && characters.length <= 50).toBe(true);
          expect(kept).not.toMatch(
            /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u
          );
          // Two that show (unassigned code points aside: see the comment above UNASSIGNED).
          const seen = characters.filter(
            (ch) => !INVISIBLE.test(ch) && !UNASSIGNED.test(ch)
          );
          expect(seen.length >= 2).toBe(true);
          expect(displayNameOf(kept)).toBe(kept);
        }
      ),
      propertyOptions(500)
    );
  });

  test("letters a reader sees, 2 to 50 of them, with joiners, marks and spaces among them, are kept, however many units they take; 1 or 51 are not", () => {
    fc.assert(
      fc.property(
        fc
          .integer({ min: 1, max: 56 })
          .chain((length) =>
            fc.array(
              fc.constantFrom(
                "a",
                "Z",
                "\u00e9",
                "\u0436",
                "\u4e2d",
                "\u{1f600}",
                "\u{1f600}",
                "\u0627"
              ),
              { minLength: length, maxLength: length }
            )
          ),
        fc.array(
          fc.oneof(
            { weight: 8, arbitrary: fc.constant("") },
            {
              weight: 1,
              arbitrary: fc.constantFrom(" ", "\u0301", "\u200d", "\u00a0"),
            }
          ),
          { minLength: 56, maxLength: 56 }
        ),
        (letters, between) => {
          const name = letters
            .map((ch, at) => ch + between[at])
            .join("")
            .trim();
          // Two letters a reader sees, and 50 characters at most in all.
          const characters = [...name].length;
          expect(displayNameOf(` ${name} `)).toBe(
            letters.length >= 2 && characters <= 50 ? name : null
          );
        }
      ),
      propertyOptions(400)
    );
  });
});

describe("an email address (emailOf)", () => {
  /** A name of an address: letters and what addresses hold, of any length up to 40. */
  const labelArb = fc.integer({ min: 0, max: 40 }).chain((length) =>
    fc.string({
      unit: fc.constantFrom(..."abcxyz019-_+%"),
      minLength: length,
      maxLength: length,
    })
  );
  /** An address made of names and dots, sometimes empty ones, a top-level name of 1 to 4 letters, sometimes something written around it. */
  const addressArb = fc
    .record({
      local: fc.array(labelArb, { minLength: 1, maxLength: 3 }),
      domain: fc.array(labelArb, { minLength: 1, maxLength: 3 }),
      top: fc.integer({ min: 1, max: 4 }).chain((length) =>
        fc.string({
          unit: fc.constantFrom(..."abcz"),
          minLength: length,
          maxLength: length,
        })
      ),
      around: fc.constantFrom(
        ["", ""],
        ["", ""],
        ["", ""],
        ["<", ">"],
        ["Lena <", ">"],
        ['"', '"'],
        ["", " (Lena)"],
        ["", ";"],
        ["", ","],
        ["[", "]"],
        // A format character nobody sees, before or after the address
        // (step 10): the mark that turns the text around, which after a
        // one-letter ending stands in for its second letter; the zero-width
        // space; the word joiner.
        ["", "\u202e"],
        ["\u200b", ""],
        ["", "\u2060"]
      ),
    })
    .map(({ local, domain, top, around }) => ({
      address: `${around[0]}${local.join(".")}@${[...domain, top].join(".")}${around[1]}`,
      clean:
        around[0] === "" &&
        around[1] === "" &&
        [...local, ...domain].every((label) => label !== "") &&
        top.length >= 2,
    }));

  test("built from names and dots: kept exactly when every name is there, the top-level name has two letters, nothing is written around it, and it has 100 units at most", () => {
    fc.assert(
      fc.property(addressArb, ({ address, clean }) => {
        expect(emailOf(address)).toBe(
          clean && address.length <= 100 ? address : null
        );
      }),
      propertyOptions(500)
    );
  });

  test("what is kept is the address trimmed: at most 100 units, one @, a dotted domain, nothing around it, a name on both sides of every dot, and keeps as itself", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          textArb(120),
          fc.emailAddress(),
          fc.string({ maxLength: 40 }),
          addressArb.map(({ address }) => address),
          // An address with one character from anywhere put into it.
          addressArb.chain(({ address }) =>
            fc
              .tuple(fc.integer({ min: 0, max: address.length }), characterArb)
              .map(
                ([at, character]) =>
                  address.slice(0, at) + character + address.slice(at)
              )
          )
        ),
        (typed) => {
          const kept = emailOf(typed);
          if (kept === null) return;
          expect(kept).toBe(typed.trim());
          expect(kept.length <= 100).toBe(true);
          const [local, domain, ...more] = kept.split("@");
          expect(more).toEqual([]);
          expect(local.length > 0 && domain.includes(".")).toBe(true);
          // The top-level name: two characters at least.
          expect(domain.split(".").at(-1)!.length >= 2).toBe(true);
          for (const part of [...local.split("."), ...domain.split(".")])
            expect(part.length > 0).toBe(true);
          expect(kept).not.toMatch(/[\s\p{Cc}\p{Cs}<>()[\],;:\\"]/u);
          // No format character nobody sees, but the two joiners.
          expect([...kept].filter(otherFormat)).toEqual([]);
          expect(emailOf(kept)).toBe(kept);
        }
      ),
      propertyOptions(500)
    );
  });

  test("an ordinary address is kept as typed", () => {
    fc.assert(
      fc.property(
        fc.emailAddress(),
        fc.constantFrom("", " ", "\t"),
        (address, space) => {
          // fast-check's addresses follow RFC 5322's dot-atoms, some longer than Bench takes.
          fc.pre(address.length <= 100 && !/["(),:;<>[\\\]]/.test(address));
          expect(emailOf(`${space}${address}${space}`)).toBe(address);
        }
      ),
      propertyOptions(400)
    );
  });

  test("an ordinary address with the two joiners anywhere in it is kept as typed (step 10)", () => {
    fc.assert(
      fc.property(
        fc.emailAddress(),
        fc.array(fc.tuple(fc.nat(), fc.constantFrom("\u200c", "\u200d")), {
          minLength: 1,
          maxLength: 3,
        }),
        (address, joiners) => {
          fc.pre(
            address.length + joiners.length <= 100 &&
              !/["(),:;<>[\\\]]/.test(address)
          );
          // Each joiner put in at a place of its own, the ends included.
          let typed = address;
          for (const [pick, joiner] of joiners) {
            const at = pick % (typed.length + 1);
            typed = typed.slice(0, at) + joiner + typed.slice(at);
          }
          expect(emailOf(typed)).toBe(typed);
        }
      ),
      propertyOptions(400)
    );
  });
});

describe("the code from the mail (emailCodeOf)", () => {
  test("six digits with spaces anywhere are the six digits; anything else is no code", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.oneof(
            { weight: 6, arbitrary: fc.constantFrom(..."0123456789") },
            {
              weight: 2,
              arbitrary: fc.constantFrom(" ", "\t", "\n", "\u00a0", "\u2009"),
            },
            {
              weight: 1,
              arbitrary: fc.constantFrom(
                "a",
                "-",
                "\u0663",
                "\uff13",
                "\u0661"
              ),
            }
          ),
          { maxLength: 12 }
        ),
        (parts) => {
          const typed = parts.join("");
          const digits = typed.replace(/\s+/g, "");
          const code = emailCodeOf(typed);
          expect(code).toBe(/^[0-9]{6}$/.test(digits) ? digits : null);
          if (code) expect(emailCodeOf(code)).toBe(code);
        }
      ),
      propertyOptions(400)
    );
  });
});
