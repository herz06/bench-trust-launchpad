import { describe, expect, test } from "bun:test";
import {
  noteTermsAccepted,
  termsAcceptedHere,
  termsStepOf,
  VISITOR_TERMS_KEY,
  type TermsNoteStorage,
} from "./visitor-terms";

/** A localStorage of its own for each test. */
function memoryStorage(): TermsNoteStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => {
      items.set(name, value);
    },
  };
}

/** A browser that blocks its storage: every access throws. */
const blocked: TermsNoteStorage = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
};

describe("the note that this browser accepted the terms", () => {
  test("a version accepted here counts, another version doesn't", () => {
    const storage = memoryStorage();
    expect(termsAcceptedHere("v2", storage)).toBe(false);
    noteTermsAccepted("v2", storage);
    expect(storage.items.get(VISITOR_TERMS_KEY)).toBe("v2");
    expect(termsAcceptedHere("v2", storage)).toBe(true);
    // New terms: the browser accepted the old ones only.
    expect(termsAcceptedHere("v3", storage)).toBe(false);
  });

  test("a browser without storage, or one that blocks it, accepted nothing and throws nothing", () => {
    expect(termsAcceptedHere("v2", null)).toBe(false);
    expect(termsAcceptedHere("v2", blocked)).toBe(false);
    expect(() => noteTermsAccepted("v2", blocked)).not.toThrow();
    expect(() => noteTermsAccepted("v2", null)).not.toThrow();
  });
});

describe("what the page does about the terms", () => {
  test("a visitor meets the welcome until this browser accepted the terms", () => {
    expect(
      termsStepOf({
        signedIn: false,
        memberAccepted: false,
        acceptedHere: false,
      })
    ).toBe("visitor");
    expect(
      termsStepOf({
        signedIn: false,
        memberAccepted: false,
        acceptedHere: true,
      })
    ).toBeNull();
  });

  test("a member: recorded from the browser's acceptance, asked again only without one", () => {
    // Accepted before signing in: the page records it for the account.
    expect(
      termsStepOf({ signedIn: true, memberAccepted: false, acceptedHere: true })
    ).toBe("record");
    // New terms, or a browser that keeps nothing: the welcome after signing in.
    expect(
      termsStepOf({
        signedIn: true,
        memberAccepted: false,
        acceptedHere: false,
      })
    ).toBe("member");
    // The account holds them: nothing, whatever the browser kept.
    for (const acceptedHere of [true, false])
      expect(
        termsStepOf({ signedIn: true, memberAccepted: true, acceptedHere })
      ).toBeNull();
  });
});
