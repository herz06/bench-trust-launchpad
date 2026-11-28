/**
 * What the Settings page shows of a member's sign-in passkeys, and what it
 * says around their changes, worked out from Bench's list (wire.ts:
 * PasskeyList), this browser's note of the passkeys it made or used
 * (settings-client.ts) and, for a member of the network, which of them are
 * pull keys (app/lib/pull-keys/panel.ts). Pure, so the page only draws it.
 *
 * Times come as Bench sends them (ISO); the page passes how it writes a day
 * and a moment, so these texts don't depend on where they run.
 */
import type { SignInPasskey } from "../pull-keys/panel";
import { PasskeySettingsError } from "./settings-client";
import type { PasskeyList, PendingReplacement } from "./wire";

export type SignInRow = SignInPasskey & {
  addedAt: string;
  lastUsedAt: string | null;
  /** It approves pulls (a pull key); null where that isn't known, or the member has no token. */
  pullKey: boolean | null;
  /**
   * Added in Settings less than 7 days ago: when it starts to approve. It
   * signs in already, but approves nothing until then (wire.ts:
   * PasskeySummary). null for one that approves.
   */
  approvesFrom: string | null;
};

/** A new passkey asked for at sign-in after losing every passkey: it waits, and then replaces the others. */
export type WaitingPasskey = {
  id: string;
  requestedAt: string;
  activatesAt: string;
};

export type SignInPart = {
  /** The usable passkeys, in Bench's order. */
  rows: SignInRow[];
  waiting: WaitingPasskey | null;
  /** What Bench says of the waiting request (wire.ts); null when none waits. */
  replacement: PendingReplacement | null;
  /** Fewer than the 4 a member can have. */
  canAdd: boolean;
  /** More than one: the last passkey can't be removed. */
  canRemove: boolean;
};

/**
 * The sign-in passkeys as the page lists them. `known` is this browser's
 * note; `pullKeys` the hex keys a pull takes now, or null where that isn't
 * known.
 */
export function signInPart(
  list: PasskeyList,
  known: readonly string[],
  pullKeys: readonly string[] | null
): SignInPart {
  const active = list.passkeys.filter((passkey) => passkey.state === "active");
  const pending = list.passkeys.find((passkey) => passkey.state === "pending");
  const activatesAt =
    pending?.activatesAt ?? list.replacement?.activatesAt ?? null;
  const pulls = pullKeys?.map((key) => key.toLowerCase()) ?? null;
  return {
    rows: active.map((passkey, index) => ({
      id: passkey.id,
      credentialId: passkey.credentialId,
      publicKey: passkey.publicKey,
      label: `Passkey ${index + 1}`,
      here: known.includes(passkey.credentialId),
      addedAt: passkey.createdAt,
      lastUsedAt: passkey.lastUsedAt,
      pullKey: pulls ? pulls.includes(passkey.publicKey.toLowerCase()) : null,
      approvesFrom: passkey.approvesFrom,
    })),
    waiting:
      pending && activatesAt
        ? {
            id: pending.id,
            requestedAt: list.replacement?.requestedAt ?? pending.createdAt,
            activatesAt,
          }
        : null,
    replacement: list.replacement,
    canAdd: list.canAdd,
    canRemove: list.canRemove,
  };
}

/** How the page writes a time: a day ("Nov 19, 2026") and a moment ("Nov 19, 2026, 3:04 PM"). */
export type Formats = {
  day(iso: string): string;
  moment(iso: string): string;
};

/** The page's own: US English, as the site's other dates, in this browser's time zone. */
export const localFormats: Formats = {
  day: (iso) =>
    new Date(iso).toLocaleDateString("en-US", { dateStyle: "medium" }),
  moment: (iso) =>
    new Date(iso).toLocaleString("en-US", {
      dateStyle: "medium",
      timeStyle: "short",
    }),
};

/** A row's first line under its name: when it was added, and last used. */
export function rowDates(row: SignInRow, f: Formats): string {
  return row.lastUsedAt
    ? `Added ${f.day(row.addedAt)} · last used ${f.day(row.lastUsedAt)}`
    : `Added ${f.day(row.addedAt)}`;
}

/** A row's line while it is held: from when it approves. null for one that approves. */
export function rowHold(row: SignInRow, f: Formats): string | null {
  return row.approvesFrom ? `Approves from ${f.day(row.approvesFrom)}` : null;
}

/**
 * Whether `row` can be removed: never the last passkey, and never the last
 * that approves while the others are held. Bench decides again.
 */
export function canRemoveRow(part: SignInPart, row: SignInRow): boolean {
  if (!part.canRemove) return false;
  return (
    row.approvesFrom !== null ||
    part.rows.some(
      (other) => other.id !== row.id && other.approvesFrom === null
    )
  );
}

/** What a Remove button says when it can't be pressed; null when it can. */
export function removeBlocked(part: SignInPart, row: SignInRow): string | null {
  if (!part.canRemove) return "Your only passkey can't be removed";
  if (!canRemoveRow(part, row))
    return "Your other passkeys approve only 7 days after they were added: this one can't be removed until then";
  return null;
}

/** A row's marks: on this device, and whether it approves pulls; null for none. */
export function rowMarks(row: SignInRow): string | null {
  const marks = [
    row.here ? "On this device" : null,
    row.pullKey ? "Approves pulls" : null,
  ].filter((mark) => mark !== null);
  return marks.length > 0 ? marks.join(" · ") : null;
}

/** The waiting passkey's line under its name. */
export function waitingDates(waiting: WaitingPasskey, f: Formats): string {
  return `Requested ${f.day(waiting.requestedAt)} · works from ${f.moment(waiting.activatesAt)}`;
}

/** What the page says while a new passkey waits to replace the member's. */
export function replacementWarning(
  replacement: PendingReplacement,
  f: Formats
): string {
  return `A new passkey was requested on ${f.day(replacement.requestedAt)}, with your X account and a code from your email, as when every passkey is lost. From ${f.moment(replacement.activatesAt)} it works and replaces the passkeys above. If it wasn't you, stop it now: any of your passkeys can.`;
}

/**
 * What a passkey-approved change says before the member confirms it, while
 * a new passkey waits: Bench stops that one with it. null when none waits.
 */
export function alsoStops(
  replacement: PendingReplacement | null,
  f: Formats
): string | null {
  return replacement
    ? `This also stops the new passkey requested on ${f.day(replacement.requestedAt)}: it won't replace your passkeys.`
    : null;
}

/** What the add's question says (asked only while a new passkey waits). */
export function addText(part: SignInPart, f: Formats): string[] {
  return [
    "Your device makes the new passkey, and one of your passkeys approves it.",
    alsoStops(part.replacement, f),
  ].filter((text) => text !== null);
}

/** What the removal's question says about `row`. */
export function removeText(
  part: SignInPart,
  row: SignInRow,
  f: Formats
): string[] {
  const here = part.rows.filter((candidate) => candidate.here);
  return [
    "You can't sign in with it afterwards. One of your passkeys approves the removal, this one included. You stay signed in here, and your other devices are signed out of Bench. A signing key copied from one of them still works until your next sign-in.",
    row.pullKey
      ? "It still approves pulls until you remove it from pulls, under Passkeys for pulls."
      : null,
    row.here && here.length === 1
      ? "It is the only passkey this browser knows. Make sure you can use another one: without any, a new passkey takes 7 days."
      : null,
    alsoStops(part.replacement, f),
  ].filter((text) => text !== null);
}

/**
 * What the email form says about its passkey: the change is approved with
 * one, so a member without any can't send it (`blocked`). `stops` is what
 * the code's step says beside "Send a new code", which is approved with a
 * passkey too, while a new passkey waits; null otherwise. `list` is null
 * while Bench's list isn't known: Bench then decides.
 */
export function emailApproval(
  list: PasskeyList | null,
  f: Formats
): { blocked: boolean; text: string; stops: string | null } {
  if (list && !list.passkeys.some((passkey) => passkey.state === "active"))
    return {
      blocked: true,
      text: "Your passkey is made when you sign in: sign out, then sign in with X again. An email change is approved with it.",
      stops: null,
    };
  const stops = alsoStops(list?.replacement ?? null, f);
  return {
    blocked: false,
    text: `One of your passkeys approves the change.${stops ? ` ${stops}` : ""}`,
    stops: stops && `A new code is approved with your passkey too. ${stops}`,
  };
}

/** What a sign-in passkey change was. */
export type SignInAction = "read" | "add" | "remove" | "stop" | "email";

const NOTHING = "Nothing was changed.";

/** The device's refusals as browser.ts words them: fixed sentences of this repo's own. */
const DEVICE_REFUSALS: Readonly<Record<string, string>> = {
  "The passkey prompt was cancelled or timed out":
    "The passkey prompt was closed or ran out of time.",
  "This device already has that passkey":
    "This device holds one of your passkeys already: make the new one on another device, or on a security key.",
  "Passkeys don't work on this address (check the origin)":
    "Passkeys don't work on this address.",
  "This browser doesn't support passkeys":
    "This browser doesn't support passkeys.",
  "No passkey was created": "The device made no passkey.",
  "The passkey didn't sign": "The passkey didn't answer.",
  "The passkey isn't ES256 (P-256), which Bench needs":
    "That kind of passkey can't be used on Bench: it needs one that uses P-256.",
};

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Bench's refusals, in this page's words; any other is Bench's own sentence. */
function refusalText(error: PasskeySettingsError): string {
  switch (error.code) {
    case "signed_out":
      return "You aren't signed in any more. Sign in again.";
    case "rate_limited":
      return "Too many tries. Wait a few minutes, then try again.";
    case "too_many_tries":
      return "Too many tries. Wait a while, then try again.";
    case "step_expired":
      return "The approval took too long: each one lasts 5 minutes. Try again.";
    case "wrong_passkey":
      return "That passkey can't approve this: use one of the passkeys in your list.";
    case "passkey_refused":
      return "Bench couldn't accept that passkey's answer.";
    case "limit_reached":
      return "You have 4 passkeys, the most there can be. Remove one first.";
    case "last_passkey":
      return "Your only passkey can't be removed.";
    case "last_approver":
      return "Your other passkeys are new and approve nothing for 7 days after they were added, so this one can't be removed until then.";
    case "passkey_held":
      return "That passkey was added less than 7 days ago and approves nothing yet: use one of your other passkeys.";
    case "not_found":
      return "That passkey isn't in your list any more.";
    case "no_passkey":
      return "Your passkey is made when you sign in: sign out, then sign in with X again.";
    case "forbidden":
      return "Make changes from Bench's own page.";
    case "not_configured":
      return "Passkeys can't be changed on Bench right now.";
    case "bad_request":
      return "Bench couldn't read that request.";
    default:
      return sentence(error.message);
  }
}

/** After a failed add, where the device made a passkey Bench didn't take: what to do with it. */
const ORPHAN =
  "The passkey your device just made isn't one of Bench's: you can delete it in your device's list of passkeys.";

/**
 * What to tell the member when a change of their sign-in passkeys, or the
 * read of them, didn't go through. Never a device's or a browser's own
 * words; Bench's own sentence only for a refusal this page has none for.
 */
export function passkeySettingsMessage(
  error: unknown,
  action: SignInAction
): string {
  if (!(error instanceof PasskeySettingsError))
    return `Something went wrong. ${NOTHING}`;
  if (error.code === "request_failed") {
    if (error.stage === "read")
      return "Your passkeys can't be read right now. Try again in a moment.";
    if (error.stage === "send")
      return "Bench's answer didn't come back, so the change may have been made. Look at your passkeys before you try again.";
    return `Bench didn't answer, so nothing was changed. Check your connection and try again.`;
  }
  // Made on the device, and not taken: from the approval on.
  const orphan =
    action === "add" && (error.stage === "approve" || error.stage === "send")
      ? ` ${ORPHAN}`
      : "";
  if (error.code === "device") {
    const said = error.cause instanceof Error ? error.cause.message : "";
    const text = Object.hasOwn(DEVICE_REFUSALS, said)
      ? DEVICE_REFUSALS[said]
      : "The passkey's answer couldn't be used.";
    return `${text} ${NOTHING}${orphan}`;
  }
  if (action === "read") return refusalText(error);
  return `${refusalText(error)} ${NOTHING}${orphan}`;
}

/** Whether the list must be read again after a failure: what the page shows is then Bench's word. */
export function readListAgainAfter(error: unknown): boolean {
  if (!(error instanceof PasskeySettingsError)) return true;
  return error.stage === "send" || error.code === "not_found";
}
