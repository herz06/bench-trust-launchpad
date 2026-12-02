import { describe, expect, test } from "bun:test";
import { PasskeySettingsError } from "./settings-client";
import {
  alsoStops,
  emailApproval,
  localFormats,
  PASSKEY_LABEL,
  passkeySettingsMessage,
  readListAgainAfter,
  replaceBlocked,
  replacementWarning,
  replaceText,
  rowDates,
  rowMarks,
  signInPart,
  waitingDates,
  type Formats,
} from "./settings-panel";
import type { PasskeyList, PasskeySummary } from "./wire";

/** Times written as they came, so the texts show which time went where. */
const f: Formats = {
  day: (iso) => `day(${iso.slice(0, 10)})`,
  moment: (iso) => `moment(${iso.slice(0, 16)})`,
};
const KEY_A = `02${"aa".repeat(32)}`;
const KEY_B = `03${"bb".repeat(32)}`;
const KEY_C = `02${"cc".repeat(32)}`;

const summary = (over: Partial<PasskeySummary>): PasskeySummary => ({
  id: "id-a",
  credentialId: "cred-a",
  publicKey: KEY_A,
  state: "active",
  createdAt: "2026-11-19T10:00:00.000Z",
  lastUsedAt: "2026-11-25T08:30:00.000Z",
  activatesAt: null,
  ...over,
});
const A = summary({});
const B = summary({
  id: "id-b",
  credentialId: "cred-b",
  publicKey: KEY_B,
  createdAt: "2026-11-20T10:00:00.000Z",
  lastUsedAt: null,
});
const PENDING = summary({
  id: "id-c",
  credentialId: "cred-c",
  publicKey: KEY_C,
  state: "pending",
  createdAt: "2026-11-24T12:00:00.000Z",
  lastUsedAt: null,
  activatesAt: "2026-12-01T12:00:00.000Z",
});
const REPLACEMENT = {
  requestedAt: "2026-11-24T12:00:00.000Z",
  activatesAt: "2026-12-01T12:00:00.000Z",
};
const list = (over: Partial<PasskeyList> = {}): PasskeyList => ({
  passkeys: [A],
  replacement: null,
  ...over,
});
const waitingList = list({
  passkeys: [A, PENDING],
  replacement: REPLACEMENT,
});

describe("the member's passkey as the page shows it", () => {
  test("one, named, with whether this browser knows it and whether it is fully set up (approves pulls)", () => {
    expect(signInPart(list(), ["cred-a"], [KEY_A.toUpperCase()])).toEqual({
      rows: [
        {
          id: "id-a",
          credentialId: "cred-a",
          publicKey: KEY_A,
          label: PASSKEY_LABEL,
          here: true,
          madeAt: A.createdAt,
          lastUsedAt: A.lastUsedAt,
          pullKey: true,
        },
      ],
      waiting: null,
      replacement: null,
    });
    expect(PASSKEY_LABEL).toBe("Your passkey");
    // Pull keys not known (not read yet, or no token): neither yes nor no.
    expect(signInPart(list(), [], null).rows[0].pullKey).toBeNull();
    // Read, and not among them: no.
    expect(signInPart(list(), [], [KEY_B]).rows[0].pullKey).toBe(false);
  });

  test("one per member: should Bench answer more, the first is the one shown", () => {
    const part = signInPart(list({ passkeys: [A, B] }), [], null);
    expect(part.rows.map((row) => row.id)).toEqual(["id-a"]);
  });

  test("none yet: no row", () => {
    expect(signInPart(list({ passkeys: [] }), [], null).rows).toEqual([]);
  });

  test("a waiting passkey is apart from the member's, with Bench's dates", () => {
    const part = signInPart(waitingList, [], []);
    expect(part.rows.map((row) => row.id)).toEqual(["id-a"]);
    expect(part.waiting).toEqual({
      id: "id-c",
      requestedAt: REPLACEMENT.requestedAt,
      activatesAt: PENDING.activatesAt!,
    });
    expect(part.replacement).toEqual(REPLACEMENT);
    // Without the request's own dates, the passkey's.
    expect(
      signInPart(list({ passkeys: [A, PENDING] }), [], []).waiting
    ).toEqual({
      id: "id-c",
      requestedAt: PENDING.createdAt,
      activatesAt: PENDING.activatesAt!,
    });
  });
});

describe("what the page says", () => {
  test("the passkey's dates and marks", () => {
    const [a] = signInPart(list(), ["cred-a"], [KEY_A]).rows;
    expect(rowDates(a, f)).toBe(
      "Made day(2026-11-19) · last used day(2026-11-25)"
    );
    const [b] = signInPart(list({ passkeys: [B] }), [], [KEY_A]).rows;
    expect(rowDates(b, f)).toBe("Made day(2026-11-20)");
    expect(rowMarks(a)).toBe("On this device · Fully set up");
    expect(rowMarks(b)).toBeNull();
  });

  test("a waiting passkey: when it was asked for, and the moment it works from", () => {
    const { waiting } = signInPart(waitingList, [], []);
    expect(waitingDates(waiting!, f)).toBe(
      "Requested day(2026-11-24) · works from moment(2026-12-01T12:00)"
    );
    expect(replacementWarning(REPLACEMENT, f)).toBe(
      "A new passkey was requested on day(2026-11-24), with your X account and a code from your email. From moment(2026-12-01T12:00) it works and replaces your passkey. If it wasn't you, stop it now with your passkey."
    );
  });

  test("while a new passkey waits, an approved email change says before it is confirmed that it stops it too", () => {
    expect(alsoStops(null, f)).toBeNull();
    const stops =
      "This also stops the new passkey requested on day(2026-11-24): it won't replace your passkey.";
    expect(alsoStops(REPLACEMENT, f)).toBe(stops);
    expect(emailApproval(waitingList, f)).toEqual({
      blocked: false,
      text: `Your passkey approves the change. ${stops}`,
      stops: `A new code is approved with your passkey too. ${stops}`,
    });
    // Nothing waits: nothing of it is said.
    expect(emailApproval(list(), f)).toEqual({
      blocked: false,
      text: "Your passkey approves the change.",
      stops: null,
    });
  });

  test("an email change can't be approved without a passkey; Bench decides while its answer isn't known", () => {
    expect(emailApproval(list({ passkeys: [PENDING] }), f)).toEqual({
      blocked: true,
      text: "Your passkey is made when you sign in: sign out, then sign in with X again. An email change is approved with it.",
      stops: null,
    });
    expect(emailApproval(list({ passkeys: [] }), f).blocked).toBe(true);
    expect(emailApproval(null, f)).toEqual({
      blocked: false,
      text: "Your passkey approves the change.",
      stops: null,
    });
  });
});

describe("Replace my passkey: the lost passkey's path, from Settings", () => {
  test("says what happens: X, a code to the email, a new passkey on this device, 7 days, and the sign-out first", () => {
    const part = signInPart(list(), [], null);
    expect(replaceText(part, false, f)).toEqual([
      "For a new phone or computer, or a lost passkey: make a new passkey on this device. Bench asks for your X account and sends a code to your email first.",
      "The new passkey works 7 days later and then replaces yours. Until then your passkey keeps working, and it can stop the new one.",
      "You are signed out here first, and sign in with X again.",
    ]);
  });

  test("a member of the network is told that pulls follow 7 days later", () => {
    const part = signInPart(list(), [], null);
    expect(replaceText(part, true, f)).toContain(
      "If your passkey approves pulls, the new one approves them only after 7 more days: start that once you sign in with it."
    );
  });

  test("while a new passkey waits, it says the 7 days start again", () => {
    const part = signInPart(waitingList, [], null);
    expect(replaceText(part, false, f)).toContain(
      "It also replaces the new passkey requested on day(2026-11-24): the 7 days start again."
    );
  });

  test("it needs a proven address, one at least 7 days old; Bench decides while its answer isn't known", () => {
    expect(replaceBlocked(null, f)).toBeNull();
    expect(
      replaceBlocked({ emailProven: true, emailNewUntil: null }, f)
    ).toBeNull();
    expect(replaceBlocked({ emailProven: false, emailNewUntil: null }, f)).toBe(
      "Confirm your email address first, under Email: the code for a new passkey goes there."
    );
    const until = Date.parse("2026-12-03T09:30:00.000Z") / 1000;
    expect(replaceBlocked({ emailProven: true, emailNewUntil: until }, f)).toBe(
      "Your email address is new: it gets a code for a new passkey from moment(2026-12-03T09:30)."
    );
    expect(
      replaceBlocked({ emailProven: true, emailNewUntil: until }, localFormats)
    ).toContain("Dec 3, 2026");
  });
});

describe("what a failure is told as", () => {
  const SECRET = "the error's own words";
  const refused = (code: string, stage = "send", message = SECRET) =>
    new PasskeySettingsError(code as never, message, 400, stage as never);
  const device = (cause: unknown) =>
    new PasskeySettingsError("device", SECRET, 0, "approve", cause);

  test("Bench's refusals in this page's words, with that nothing was changed", () => {
    expect(passkeySettingsMessage(refused("step_expired"), "stop")).toBe(
      "The approval took too long: each one lasts 5 minutes. Try again. Nothing was changed."
    );
    expect(
      passkeySettingsMessage(refused("wrong_passkey", "options"), "email")
    ).toBe(
      "That passkey can't approve this: use your passkey on Bench. Nothing was changed."
    );
    // One this page has no words for: Bench's own sentence, ended.
    expect(
      passkeySettingsMessage(
        refused("mail_unavailable", "send", "Mail is down"),
        "stop"
      )
    ).toBe("Mail is down. Nothing was changed.");
  });

  test("the device's own words never, its known refusals in this page's", () => {
    expect(
      passkeySettingsMessage(
        device(new Error("The passkey prompt was cancelled or timed out")),
        "stop"
      )
    ).toBe(
      "The passkey prompt was closed or ran out of time. Nothing was changed."
    );
    for (const cause of [new Error(SECRET), SECRET, null])
      expect(passkeySettingsMessage(device(cause), "stop")).toBe(
        "The passkey's answer couldn't be used. Nothing was changed."
      );
    expect(passkeySettingsMessage(new Error(SECRET), "stop")).toBe(
      "Something went wrong. Nothing was changed."
    );
  });

  test("no answer: at the send the change may have been made; before it, nothing was", () => {
    const failed = (stage: string) =>
      new PasskeySettingsError("request_failed", SECRET, 0, stage as never);
    expect(passkeySettingsMessage(failed("send"), "stop")).toBe(
      "Bench's answer didn't come back, so the change may have been made. Look at your passkey before you try again."
    );
    expect(passkeySettingsMessage(failed("options"), "stop")).toBe(
      "Bench didn't answer, so nothing was changed. Check your connection and try again."
    );
    expect(passkeySettingsMessage(failed("read"), "read")).toBe(
      "Your passkey can't be read right now. Try again in a moment."
    );
    // A refused read changes nothing, and says so no further.
    expect(passkeySettingsMessage(refused("signed_out", "read"), "read")).toBe(
      "You aren't signed in any more. Sign in again."
    );
  });

  test("Bench's answer is read again after a send that failed; not after a prompt that was closed", () => {
    expect(readListAgainAfter(refused("rate_limited", "send"))).toBe(true);
    expect(
      readListAgainAfter(
        new PasskeySettingsError("request_failed", SECRET, 0, "send")
      )
    ).toBe(true);
    expect(readListAgainAfter(refused("rate_limited", "options"))).toBe(false);
    expect(readListAgainAfter(device(new Error(SECRET)))).toBe(false);
    expect(readListAgainAfter(new Error(SECRET))).toBe(true);
  });
});
