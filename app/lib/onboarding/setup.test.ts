import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import {
  justSentOnForm,
  SETUP_START,
  setupAfter,
  setupStep,
  waitingCodeOf,
  type SetupDialog,
  type SetupEvent,
} from "./setup";
import type { OnboardingState } from "./types";

/** Bench's answer: what it has saved, and the code it waits for. */
const answer = (
  held: {
    benchHandle?: string | null;
    name?: string | null;
    pendingEmail?: string | null;
  } = {}
): OnboardingState => ({
  terms: { version: "draft", accepted: true },
  onboarded: false,
  profile: {
    benchHandle: held.benchHandle ?? null,
    name: held.name ?? null,
    xHandle: "lena_x",
    xName: "Lena on X",
  },
  pendingEmail: held.pendingEmail ?? null,
  codeExpiresAt: held.pendingEmail ? 1_762_900_600 : null,
  resendAt: held.pendingEmail ? 1_762_900_060 : null,
});

const after = (...events: SetupEvent[]): SetupDialog =>
  events.reduce(setupAfter, SETUP_START);

const FIRST = answer({
  benchHandle: "lena_typo",
  name: "Lena",
  pendingEmail: "first@example.com",
});

describe("the code Bench waits for", () => {
  test("is what its answer says: the address, the handle and the name it has saved", () => {
    expect(waitingCodeOf(FIRST)).toEqual({
      sentTo: "first@example.com",
      benchHandle: "lena_typo",
      name: "Lena",
    });
  });

  test("none without an address a code went to", () => {
    expect(waitingCodeOf(answer({ benchHandle: "lena" }))).toBeNull();
    expect(
      waitingCodeOf({ ...answer(), pendingEmail: "" } as OnboardingState)
    ).toBeNull();
  });
});

describe("the sign-up's dialog", () => {
  test("opens on the form", () => {
    expect(setupStep(SETUP_START)).toBe("profile");
  });

  test("goes on at the code where a code is still waited for from an earlier visit", () => {
    const dialog = after({ kind: "loaded", state: FIRST });
    expect(setupStep(dialog)).toBe("code");
    expect(dialog.waiting?.sentTo).toBe("first@example.com");
  });

  test("stays on the form where Bench waits for no code", () => {
    expect(
      setupStep(
        after({ kind: "loaded", state: answer({ benchHandle: "lena" }) })
      )
    ).toBe("profile");
  });

  test("a saved form leads to the code, with what Bench saved", () => {
    const dialog = after({ kind: "saved", state: FIRST });
    expect(setupStep(dialog)).toBe("code");
    expect(dialog.waiting).toEqual({
      sentTo: "first@example.com",
      benchHandle: "lena_typo",
      name: "Lena",
    });
  });

  test("a form Bench refused because a code just went out stays the form: nothing in it was saved", () => {
    // The first form is saved and its code mailed. The member goes back,
    // corrects the handle and the address, and sends it within the minute.
    const dialog = after(
      { kind: "saved", state: FIRST },
      { kind: "edit" },
      { kind: "save_refused", code: "code_just_sent" }
    );
    expect(setupStep(dialog)).toBe("profile");
    // What the code confirms is still the first form's, and that is what
    // its step would say.
    expect(dialog.waiting).toEqual({
      sentTo: "first@example.com",
      benchHandle: "lena_typo",
      name: "Lena",
    });
  });

  test("the same from a dialog whose opening question was never answered", () => {
    const dialog = after({ kind: "save_refused", code: "code_just_sent" });
    expect(setupStep(dialog)).toBe("profile");
    expect(dialog.waiting).toBeNull();
  });

  test("no refusal of the form leads to the code's step", () => {
    for (const code of [
      "code_just_sent",
      "handle_taken",
      "invalid_handle",
      "invalid_name",
      "invalid_email",
      "rate_limited",
      "unavailable",
      "mail_unavailable",
      "request_failed",
      "terms_not_accepted",
      "already_set_up",
    ]) {
      expect(setupStep(after({ kind: "save_refused", code }))).toBe("profile");
      expect(
        setupStep(
          after(
            { kind: "saved", state: FIRST },
            { kind: "edit" },
            { kind: "save_refused", code }
          )
        )
      ).toBe("profile");
    }
  });

  test("a new code asked for too early leaves the code's step as it is", () => {
    const dialog = after(
      { kind: "saved", state: FIRST },
      { kind: "save_refused", code: "code_just_sent" }
    );
    expect(setupStep(dialog)).toBe("code");
    expect(dialog.waiting?.sentTo).toBe("first@example.com");
  });

  test("a mail that didn't go out leaves no code to enter: back to the form", () => {
    const dialog = after(
      { kind: "saved", state: FIRST },
      { kind: "save_refused", code: "mail_unavailable" }
    );
    expect(setupStep(dialog)).toBe("profile");
    expect(dialog.waiting).toBeNull();
  });

  test("a second form that was saved replaces what the code's step shows", () => {
    const second = answer({
      benchHandle: "lena",
      name: "Lena",
      pendingEmail: "second@example.com",
    });
    const dialog = after(
      { kind: "saved", state: FIRST },
      { kind: "edit" },
      { kind: "saved", state: second }
    );
    expect(setupStep(dialog)).toBe("code");
    expect(dialog.waiting).toEqual({
      sentTo: "second@example.com",
      benchHandle: "lena",
      name: "Lena",
    });
  });

  test("back to the form and back to the code change nothing Bench holds", () => {
    const edited = after({ kind: "saved", state: FIRST }, { kind: "edit" });
    expect(setupStep(edited)).toBe("profile");
    const back = setupAfter(edited, { kind: "enter_code" });
    expect(setupStep(back)).toBe("code");
    expect(back.waiting).toEqual(edited.waiting);
    // Without a code that is waited for there is no code's step to go to.
    expect(setupStep(after({ kind: "enter_code" }))).toBe("profile");
  });

  test("an address that is someone else's, and a code that is gone, lead back to the form", () => {
    for (const code of ["email_taken", "no_code"]) {
      const dialog = after(
        { kind: "saved", state: FIRST },
        { kind: "confirm_refused", code }
      );
      expect(setupStep(dialog)).toBe("profile");
      expect(dialog.waiting).toBeNull();
    }
  });

  test("a wrong, an expired and a used-up code stay at the code's step, where a new one is asked for", () => {
    for (const code of [
      "wrong_code",
      "code_expired",
      "too_many_attempts",
      "rate_limited",
      "request_failed",
    ]) {
      const dialog = after(
        { kind: "saved", state: FIRST },
        { kind: "confirm_refused", code }
      );
      expect(setupStep(dialog)).toBe("code");
      expect(dialog.waiting?.sentTo).toBe("first@example.com");
    }
  });

  test("the opening question's answer doesn't undo what happened since", () => {
    // It was asked before the form was saved and arrives after.
    const stale = answer({ benchHandle: null, pendingEmail: null });
    const saved = after(
      { kind: "saved", state: FIRST },
      { kind: "loaded", state: stale }
    );
    expect(setupStep(saved)).toBe("code");
    expect(saved.waiting?.sentTo).toBe("first@example.com");
    // And it doesn't pull a member who went back to the form to the code.
    const editing = after(
      { kind: "save_refused", code: "handle_taken" },
      { kind: "loaded", state: FIRST }
    );
    expect(setupStep(editing)).toBe("profile");
    expect(editing.waiting).toBeNull();
  });
});

describe("what the form says about a code that just went out", () => {
  test("that nothing was changed, and when to send it again", () => {
    expect(justSentOnForm(42)).toBe(
      "A code went out less than a minute ago, so nothing was changed. Press Continue again in 42 seconds."
    );
    expect(justSentOnForm(1)).toBe(
      "A code went out less than a minute ago, so nothing was changed. Press Continue again in 1 second."
    );
    expect(justSentOnForm(0.2)).toBe(
      "A code went out less than a minute ago, so nothing was changed. Press Continue again in 1 second."
    );
  });

  test("names the form's own button where it isn't Continue", () => {
    expect(justSentOnForm(30, "Send code")).toBe(
      "A code went out less than a minute ago, so nothing was changed. Press Send code again in 30 seconds."
    );
  });

  test("without a number of seconds: in a minute", () => {
    for (const seconds of [null, 0, -3, Number.NaN, Infinity])
      expect(justSentOnForm(seconds)).toBe(
        "A code went out less than a minute ago, so nothing was changed. Press Continue again in a minute."
      );
  });
});

// The re-check round's T-02-1-V1: the dialog names, and sends a new code
// to, only the address Bench's answer gives, which is one Bench wrote there
// with its code; and its field holds only what the member typed.
describe("the sign-up's dialog itself (app/components/site/sign-up-gates.tsx)", () => {
  /** The dialog as it runs: without its comments. */
  const dialog = readFileSync(
    fileURLToPath(
      new URL("../../components/site/sign-up-gates.tsx", import.meta.url)
    ),
    "utf8"
  )
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  test('fills the address field only with what the member types: "use another address" opens it empty', () => {
    const filled = [...dialog.matchAll(/setEmail\(([^)]*)\)/g)].map(
      (call) => call[1]
    );
    expect(filled.length).toBeGreaterThan(0);
    for (const value of filled)
      expect(['""', "event.target.value"]).toContain(value);
    const toForm = dialog.slice(
      dialog.indexOf("function toForm()"),
      dialog.indexOf("async function confirm()")
    );
    expect(toForm).toContain('setEmail("")');
    expect(toForm).not.toContain("sentTo");
  });

  test("sends a new code only to the address Bench's answer names", () => {
    const sendAgain = dialog.slice(
      dialog.indexOf("function sendAgain()"),
      dialog.indexOf("function toForm()")
    );
    expect(sendAgain).toContain("emailOf(waiting.sentTo)");
    expect(sendAgain).not.toContain("emailOf(email)");
  });

  test("an answer without a waiting address leaves nothing to send a new code to", () => {
    expect(waitingCodeOf(answer({ benchHandle: "lena", name: "Lena" }))).toBe(
      null
    );
    expect(
      setupStep(after({ kind: "loaded", state: answer({ name: "Lena" }) }))
    ).toBe("profile");
  });
});
