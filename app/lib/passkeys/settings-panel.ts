/**
 * What the Settings page shows of a member's sign-in passkey, and what it
 * says around its changes, worked out from Bench's answer (wire.ts:
 * PasskeyList), this browser's note of the passkeys it made or used
 * (settings-client.ts) and, for a member of the network, whether it is their
 * pull key (app/lib/pull-keys/panel.ts). Pure, so the page only draws it.
 *
 * One passkey per member (decided 2026-11-28): no list, no adding and no
 * removing. A new one, for a lost phone or a new device, comes only as a
 * replacement ("Replace my passkey"): X, a code to the member's address, and
 * 7 days, the same path as a lost passkey's (sign-in-steps.ts).
 *
 * Times come as Bench sends them (ISO); the page passes how it writes a day
 * and a moment, so these texts don't depend on where they run.
 */
import type { SignInPasskey } from "../pull-keys/panel";
import { PasskeySettingsError } from "./settings-client";
import type { PasskeyList, PendingReplacement } from "./wire";

export type SignInRow = SignInPasskey & {
  madeAt: string;
  lastUsedAt: string | null;
  /** It approves pulls (a pull key); null where that isn't known, or the member has no token. */
  pullKey: boolean | null;
};

/** A new passkey asked for at sign-in: it waits, and then replaces the member's. */
export type WaitingPasskey = {
  id: string;
  requestedAt: string;
  activatesAt: string;
};

export type SignInPart = {
  /** The member's passkey: one, or none before their first sign-in with one. */
  rows: SignInRow[];
  waiting: WaitingPasskey | null;
  /** What Bench says of the waiting request (wire.ts); null when none waits. */
  replacement: PendingReplacement | null;
};

/** What the page calls the member's passkey. */
export const PASSKEY_LABEL = "Your passkey";

/**
 * The sign-in passkey as the page shows it. `known` is this browser's note;
 * `pullKeys` the hex keys a pull takes now, or null where that isn't known.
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
    // One per member: should Bench ever answer more, the first is the one shown.
    rows: active.slice(0, 1).map((passkey) => ({
      id: passkey.id,
      credentialId: passkey.credentialId,
      publicKey: passkey.publicKey,
      label: PASSKEY_LABEL,
      here: known.includes(passkey.credentialId),
      madeAt: passkey.createdAt,
      lastUsedAt: passkey.lastUsedAt,
      pullKey: pulls ? pulls.includes(passkey.publicKey.toLowerCase()) : null,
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

/** The passkey's first line under its name: when it was made, and last used. */
export function rowDates(row: SignInRow, f: Formats): string {
  return row.lastUsedAt
    ? `Made ${f.day(row.madeAt)} · last used ${f.day(row.lastUsedAt)}`
    : `Made ${f.day(row.madeAt)}`;
}

/** The passkey's marks: on this device, and whether it approves pulls; null for none. */
export function rowMarks(row: SignInRow): string | null {
  const marks = [
    row.here ? "On this device" : null,
    // The user's words, 2026-12-02: a passkey that approves pulls is "fully set up".
    row.pullKey ? "Fully set up" : null,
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
  return `A new passkey was requested on ${f.day(replacement.requestedAt)}, with your X account and a code from your email. From ${f.moment(replacement.activatesAt)} it works and replaces your passkey. If it wasn't you, stop it now with your passkey.`;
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
    ? `This also stops the new passkey requested on ${f.day(replacement.requestedAt)}: it won't replace your passkey.`
    : null;
}

/**
 * Whether "Replace my passkey" can start, and why not: it needs an address
 * Bench proved (Settings, Email), and one confirmed at least 7 days ago
 * while the member has their passkey (the verification round's R-H-08-V1).
 * `settings` is null while Bench's answer isn't known: Bench then decides.
 */
export function replaceBlocked(
  settings: { emailProven: boolean; emailNewUntil: number | null } | null,
  f: Formats
): string | null {
  if (!settings) return null;
  if (!settings.emailProven)
    return "Confirm your email address first, under Email: the code for a new passkey goes there.";
  if (settings.emailNewUntil !== null)
    return `Your email address is new: it gets a code for a new passkey from ${f.moment(
      new Date(settings.emailNewUntil * 1000).toISOString()
    )}.`;
  return null;
}

/**
 * What "Replace my passkey" says before the member goes on: the same path as
 * a lost passkey's, from a sign-in with X. A new passkey on this device,
 * after a code to the member's address, works 7 days later and replaces
 * theirs; until then theirs works and can stop it. For an owner, the
 * passkey that approves pulls follows with its own 7 days.
 */
export function replaceText(
  part: SignInPart,
  network: boolean,
  f: Formats
): string[] {
  return [
    "For a new phone or computer, or a lost passkey: make a new passkey on this device. Bench asks for your X account and sends a code to your email first.",
    "The new passkey works 7 days later and then replaces yours. Until then your passkey keeps working, and it can stop the new one.",
    network
      ? "If your passkey approves pulls, the new one approves them only after 7 more days: start that once you sign in with it."
      : null,
    part.replacement
      ? `It also replaces the new passkey requested on ${f.day(part.replacement.requestedAt)}: the 7 days start again.`
      : null,
    "You are signed out here first, and sign in with X again.",
  ].filter((text) => text !== null);
}

/**
 * What the email form says about its passkey: the change is approved with
 * it, so a member without one can't send it (`blocked`). `stops` is what
 * the code's step says beside "Send a new code", which is approved with the
 * passkey too, while a new passkey waits; null otherwise. `list` is null
 * while Bench's answer isn't known: Bench then decides.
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
    text: `Your passkey approves the change.${stops ? ` ${stops}` : ""}`,
    stops: stops && `A new code is approved with your passkey too. ${stops}`,
  };
}

/** What a sign-in passkey change was. */
export type SignInAction = "read" | "stop" | "email";

const NOTHING = "Nothing was changed.";

/** The device's refusals as browser.ts words them: fixed sentences of this repo's own. */
const DEVICE_REFUSALS: Readonly<Record<string, string>> = {
  "The passkey prompt was cancelled or timed out":
    "The passkey prompt was closed or ran out of time.",
  "Passkeys don't work on this address (check the origin)":
    "Passkeys don't work on this address.",
  "This browser doesn't support passkeys":
    "This browser doesn't support passkeys.",
  "The passkey didn't sign": "The passkey didn't answer.",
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
      return "That passkey can't approve this: use your passkey on Bench.";
    case "passkey_refused":
      return "Bench couldn't accept that passkey's answer.";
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

/**
 * What to tell the member when a change of their sign-in passkey, or the
 * read of it, didn't go through. Never a device's or a browser's own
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
      return "Your passkey can't be read right now. Try again in a moment.";
    if (error.stage === "send")
      return "Bench's answer didn't come back, so the change may have been made. Look at your passkey before you try again.";
    return `Bench didn't answer, so nothing was changed. Check your connection and try again.`;
  }
  if (error.code === "device") {
    const said = error.cause instanceof Error ? error.cause.message : "";
    const text = Object.hasOwn(DEVICE_REFUSALS, said)
      ? DEVICE_REFUSALS[said]
      : "The passkey's answer couldn't be used.";
    return `${text} ${NOTHING}`;
  }
  if (action === "read") return refusalText(error);
  return `${refusalText(error)} ${NOTHING}`;
}

/** Whether Bench's answer must be read again after a failure: what the page shows is then Bench's word. */
export function readListAgainAfter(error: unknown): boolean {
  if (!(error instanceof PasskeySettingsError)) return true;
  return error.stage === "send";
}
