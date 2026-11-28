import { describe, expect, test } from "bun:test";
import { PasskeySettingsError } from "./settings-client";
import {
  addText,
  alsoStops,
  canRemoveRow,
  emailApproval,
  localFormats,
  passkeySettingsMessage,
  readListAgainAfter,
  removeBlocked,
  removeText,
  replacementWarning,
  rowDates,
  rowHold,
  rowMarks,
  signInPart,
  waitingDates,
  type Formats,
  type SignInPart,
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
  approvesFrom: null,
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
  passkeys: [A, B],
  replacement: null,
  canAdd: true,
  canRemove: true,
  ...over,
});
const waitingList = list({
  passkeys: [A, B, PENDING],
  replacement: REPLACEMENT,
});

describe("the sign-in passkeys as the page lists them", () => {
  test("each usable one in Bench's order, named, with whether this browser knows it and whether it approves pulls", () => {
    expect(signInPart(list(), ["cred-b"], [KEY_A.toUpperCase()])).toEqual({
      rows: [
        {
          id: "id-a",
          credentialId: "cred-a",
          publicKey: KEY_A,
          label: "Passkey 1",
          here: false,
          addedAt: A.createdAt,
          lastUsedAt: A.lastUsedAt,
          pullKey: true,
          approvesFrom: null,
        },
        {
          id: "id-b",
          credentialId: "cred-b",
          publicKey: KEY_B,
          label: "Passkey 2",
          here: true,
          addedAt: B.createdAt,
          lastUsedAt: null,
          pullKey: false,
          approvesFrom: null,
        },
      ],
      waiting: null,
      replacement: null,
      canAdd: true,
      canRemove: true,
    });
    // Pull keys not known (not read yet, or no token): neither yes nor no.
    expect(signInPart(list(), [], null).rows.map((row) => row.pullKey)).toEqual(
      [null, null]
    );
  });

  test("a waiting passkey is apart from the usable ones, with Bench's dates", () => {
    const part = signInPart(waitingList, [], []);
    expect(part.rows.map((row) => row.id)).toEqual(["id-a", "id-b"]);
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

  test("Bench's word on adding and removing", () => {
    const part = signInPart(list({ canAdd: false, canRemove: false }), [], []);
    expect([part.canAdd, part.canRemove]).toEqual([false, false]);
  });
});

describe("what the page says", () => {
  const part = (over: Partial<PasskeyList> = {}, known: string[] = []) =>
    signInPart(list(over), known, [KEY_A]);

  test("a row's dates and marks", () => {
    const [a, b] = part({}, ["cred-a"]).rows;
    expect(rowDates(a, f)).toBe(
      "Added day(2026-11-19) · last used day(2026-11-25)"
    );
    expect(rowDates(b, f)).toBe("Added day(2026-11-20)");
    expect(rowMarks(a)).toBe("On this device · Approves pulls");
    expect(rowMarks(b)).toBeNull();
  });

  test("a waiting passkey: when it was asked for, and the moment it works from", () => {
    const { waiting } = signInPart(waitingList, [], []);
    expect(waitingDates(waiting!, f)).toBe(
      "Requested day(2026-11-24) · works from moment(2026-12-01T12:00)"
    );
    expect(replacementWarning(REPLACEMENT, f)).toBe(
      "A new passkey was requested on day(2026-11-24), with your X account and a code from your email, as when every passkey is lost. From moment(2026-12-01T12:00) it works and replaces the passkeys above. If it wasn't you, stop it now: any of your passkeys can."
    );
  });

  test("while a new passkey waits, every approved change says before it is confirmed that it stops it too", () => {
    expect(alsoStops(null, f)).toBeNull();
    const stops =
      "This also stops the new passkey requested on day(2026-11-24): it won't replace your passkeys.";
    expect(alsoStops(REPLACEMENT, f)).toBe(stops);
    const waiting = signInPart(waitingList, ["cred-a"], [KEY_A]);
    expect(addText(waiting, f)).toEqual([
      "Your device makes the new passkey, and one of your passkeys approves it.",
      stops,
    ]);
    expect(removeText(waiting, waiting.rows[1], f).at(-1)).toBe(stops);
    expect(emailApproval(waitingList, f)).toEqual({
      blocked: false,
      text: `One of your passkeys approves the change. ${stops}`,
      stops: `A new code is approved with your passkey too. ${stops}`,
    });
    // Nothing waits: nothing of it is said.
    const settled = part({}, ["cred-a"]);
    expect(addText(settled, f)).toHaveLength(1);
    for (const row of settled.rows)
      expect(removeText(settled, row, f).join(" ")).not.toContain("stops");
    expect(emailApproval(list(), f)).toEqual({
      blocked: false,
      text: "One of your passkeys approves the change.",
      stops: null,
    });
  });

  test("a removal says what stays: a pull key still approves pulls, and the only passkey this browser knows is pointed out", () => {
    const settled: SignInPart = part({}, ["cred-a"]);
    const [a, b] = settled.rows;
    expect(removeText(settled, a, f)).toEqual([
      "You can't sign in with it afterwards. One of your passkeys approves the removal, this one included. You stay signed in here, and your other devices are signed out of Bench. A signing key copied from one of them still works until your next sign-in.",
      "It still approves pulls until you remove it from pulls, under Passkeys for pulls.",
      "It is the only passkey this browser knows. Make sure you can use another one: without any, a new passkey takes 7 days.",
    ]);
    expect(removeText(settled, b, f)).toHaveLength(1);
    // Where this browser knows both, neither is the only one.
    const both = part({}, ["cred-a", "cred-b"]);
    expect(removeText(both, both.rows[0], f)).toHaveLength(2);
  });

  test("an email change can't be approved without a passkey; Bench decides while the list isn't known", () => {
    expect(emailApproval(list({ passkeys: [PENDING] }), f)).toEqual({
      blocked: true,
      text: "Your passkey is made when you sign in: sign out, then sign in with X again. An email change is approved with it.",
      stops: null,
    });
    expect(emailApproval(list({ passkeys: [] }), f).blocked).toBe(true);
    expect(emailApproval(null, f)).toEqual({
      blocked: false,
      text: "One of your passkeys approves the change.",
      stops: null,
    });
  });
});

describe("a passkey added less than 7 days ago (H-05)", () => {
  const held = summary({
    id: "id-h",
    credentialId: "cred-h",
    publicKey: KEY_C,
    createdAt: "2026-11-27T12:00:00.000Z",
    approvesFrom: "2026-12-04T12:00:00.000Z",
  });

  test("says from when it approves; one that approves says nothing of it", () => {
    const part = signInPart(list({ passkeys: [A, held] }), [], null);
    expect(part.rows.map((row) => rowHold(row, f))).toEqual([
      null,
      "Approves from day(2026-12-04)",
    ]);
    expect(rowHold(part.rows[1], localFormats)).toBe(
      "Approves from Dec 4, 2026"
    );
  });

  test("the last passkey that approves can't be removed while the others are held; a held one can", () => {
    const part = signInPart(list({ passkeys: [A, held] }), [], null);
    const [first, added] = part.rows;
    expect(canRemoveRow(part, first)).toBe(false);
    expect(removeBlocked(part, first)).toBe(
      "Your other passkeys approve only 7 days after they were added: this one can't be removed until then"
    );
    expect(canRemoveRow(part, added)).toBe(true);
    expect(removeBlocked(part, added)).toBeNull();
    // With another that approves, either can go.
    const three = signInPart(list({ passkeys: [A, B, held] }), [], null);
    expect(three.rows.map((row) => canRemoveRow(three, row))).toEqual([
      true,
      true,
      true,
    ]);
    // Never the last.
    const only = signInPart(
      list({ passkeys: [A], canRemove: false }),
      [],
      null
    );
    expect(canRemoveRow(only, only.rows[0])).toBe(false);
    expect(removeBlocked(only, only.rows[0])).toBe(
      "Your only passkey can't be removed"
    );
  });

  test("Bench's refusals of a held passkey, in this page's words", () => {
    const refused = (code: "passkey_held" | "last_approver") =>
      passkeySettingsMessage(
        new PasskeySettingsError(code, "Bench's words", 403, "send"),
        "remove"
      );
    expect(refused("passkey_held")).toBe(
      "That passkey was added less than 7 days ago and approves nothing yet: use one of your other passkeys. Nothing was changed."
    );
    expect(refused("last_approver")).toBe(
      "Your other passkeys are new and approve nothing for 7 days after they were added, so this one can't be removed until then. Nothing was changed."
    );
  });
});

describe("what a failure is told as", () => {
  const SECRET = "the error's own words";
  const refused = (code: string, stage = "send", message = SECRET) =>
    new PasskeySettingsError(code as never, message, 400, stage as never);
  const device = (stage: "create" | "approve", cause: unknown) =>
    new PasskeySettingsError("device", SECRET, 0, stage, cause);

  test("Bench's refusals in this page's words, with that nothing was changed", () => {
    expect(passkeySettingsMessage(refused("last_passkey"), "remove")).toBe(
      "Your only passkey can't be removed. Nothing was changed."
    );
    expect(passkeySettingsMessage(refused("step_expired"), "stop")).toBe(
      "The approval took too long: each one lasts 5 minutes. Try again. Nothing was changed."
    );
    expect(
      passkeySettingsMessage(refused("wrong_passkey", "options"), "email")
    ).toBe(
      "That passkey can't approve this: use one of the passkeys in your list. Nothing was changed."
    );
    // One this page has no words for: Bench's own sentence, ended.
    expect(
      passkeySettingsMessage(
        refused("mail_unavailable", "send", "Mail is down"),
        "remove"
      )
    ).toBe("Mail is down. Nothing was changed.");
  });

  test("the device's own words never, its known refusals in this page's", () => {
    expect(
      passkeySettingsMessage(
        device(
          "approve",
          new Error("The passkey prompt was cancelled or timed out")
        ),
        "remove"
      )
    ).toBe(
      "The passkey prompt was closed or ran out of time. Nothing was changed."
    );
    expect(
      passkeySettingsMessage(
        device("create", new Error("This device already has that passkey")),
        "add"
      )
    ).toBe(
      "This device holds one of your passkeys already: make the new one on another device, or on a security key. Nothing was changed."
    );
    for (const cause of [new Error(SECRET), SECRET, null])
      expect(passkeySettingsMessage(device("approve", cause), "stop")).toBe(
        "The passkey's answer couldn't be used. Nothing was changed."
      );
    expect(passkeySettingsMessage(new Error(SECRET), "add")).toBe(
      "Something went wrong. Nothing was changed."
    );
  });

  test("an add that fails once the device has made its passkey says what to do with it", () => {
    const orphan =
      "The passkey your device just made isn't one of Bench's: you can delete it in your device's list of passkeys.";
    expect(
      passkeySettingsMessage(
        device(
          "approve",
          new Error("The passkey prompt was cancelled or timed out")
        ),
        "add"
      )
    ).toContain(orphan);
    expect(passkeySettingsMessage(refused("limit_reached"), "add")).toBe(
      `You have 4 passkeys, the most there can be. Remove one first. Nothing was changed. ${orphan}`
    );
    // Before the device made one: nothing to say of it.
    expect(
      passkeySettingsMessage(refused("rate_limited", "options"), "add")
    ).not.toContain(orphan);
    expect(
      passkeySettingsMessage(
        device("create", new Error("No passkey was created")),
        "add"
      )
    ).not.toContain(orphan);
  });

  test("no answer: at the send the change may have been made; before it, nothing was", () => {
    const failed = (stage: string) =>
      new PasskeySettingsError("request_failed", SECRET, 0, stage as never);
    expect(passkeySettingsMessage(failed("send"), "remove")).toBe(
      "Bench's answer didn't come back, so the change may have been made. Look at your passkeys before you try again."
    );
    expect(passkeySettingsMessage(failed("options"), "add")).toBe(
      "Bench didn't answer, so nothing was changed. Check your connection and try again."
    );
    expect(passkeySettingsMessage(failed("read"), "read")).toBe(
      "Your passkeys can't be read right now. Try again in a moment."
    );
    // A refused read changes nothing, and says so no further.
    expect(passkeySettingsMessage(refused("signed_out", "read"), "read")).toBe(
      "You aren't signed in any more. Sign in again."
    );
  });

  test("the list is read again after a send that failed and a passkey that is gone; not after a prompt that was closed", () => {
    expect(readListAgainAfter(refused("not_found", "options"))).toBe(true);
    expect(readListAgainAfter(refused("limit_reached", "send"))).toBe(true);
    expect(
      readListAgainAfter(
        new PasskeySettingsError("request_failed", SECRET, 0, "send")
      )
    ).toBe(true);
    expect(readListAgainAfter(refused("rate_limited", "options"))).toBe(false);
    expect(readListAgainAfter(device("approve", new Error(SECRET)))).toBe(
      false
    );
  });
});
