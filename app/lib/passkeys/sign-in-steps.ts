/**
 * The sign-in after X, step by step, as plain functions, so the callback
 * page (app/components/site/sign-in-steps-view.tsx) only draws what they
 * say. What the browser and Bench's server send each other is in wire.ts.
 *
 * The rule (decided 2026-11-25): X, then the member's passkey, which
 * Bench's server checks before it opens the signing session. A member
 * without a passkey yet creates one right there. One passkey per member
 * (decided 2026-11-28): whoever lost it, or wants it on a new device
 * ("Replace my passkey" in Settings, which comes here after X), gets a code
 * at their confirmed email and creates a new passkey on this device: it
 * works only 7 days later and then replaces the old one, and X with the
 * code never opens a session. Until then the old passkey still works, and
 * stops it on the stop page (stop-page.ts). Once a new passkey has taken
 * over, an owner's pull key may still be the old one: the end of the
 * sign-in offers its replacement (pull-key-follow-up.ts).
 *
 * Here: the page's state and how each answer, refusal and press moves it
 * (`signInAfter`), what each state shows (`signInView`), reading Bench's
 * answers (`askBench`, `readSignInStep` and the others), and what the tab
 * keeps of an open step across a reload (`parseSignInMemo`,
 * `signInOpening`). No DOM, no server-only code.
 */
import { z } from "zod";
import { safeReturnTo } from "../return-to";
import {
  challengeSchema,
  credentialIdSchema,
  PASSKEY_ERROR_CODES,
  RECOVERY_CODE_DIGITS,
  recoveryCodeSchema,
  REPLACEMENT_DELAY_MS,
  sessionPublicKeySchema,
  SIGN_IN_STEP_MS,
  STOP_PAGE_PATH,
  transportSchema,
  type PasskeyErrorCode,
  type PendingReplacement,
  type ReplacementRequested,
  type SignedIn,
  type SignInStep,
} from "./wire";

export { SIGN_IN_PAGE_PATH } from "./page-paths";

/**
 * A lost passkey's code as it is sent: its eight digits, without the
 * spaces someone typed or pasted between or around them; null for anything
 * that isn't exactly eight digits.
 */
export function recoveryCodeOf(typed: string): string | null {
  if (typeof typed !== "string") return null;
  const code = typed.replace(/\s+/g, "");
  return recoveryCodeSchema.safeParse(code).success ? code : null;
}

/** What the page says when the typed code isn't eight digits. */
export const RECOVERY_CODE_HINT = `Enter the ${RECOVERY_CODE_DIGITS} digits from the mail.`;

/** The days a lost passkey's replacement waits, as the pages say it. */
export const REPLACEMENT_DAYS = Math.round(
  REPLACEMENT_DELAY_MS / (24 * 60 * 60 * 1000)
);

// ---------------------------------------------------------------- refusals

/** Bench's codes, and the browser's own for what never reached an answer. */
export type SignInErrorCode =
  | PasskeyErrorCode
  /** Bench didn't answer, or the connection broke. */
  | "request_failed"
  /** Bench answered something that can't be read. */
  | "unreadable"
  /** What X sent back doesn't check out: cancelled, expired, or another sign-in's. */
  | "x_callback"
  /** The browser's passkey prompt didn't finish: cancelled, timed out, refused. */
  | "prompt_failed"
  /** The browser keeps no site data, where the signing key lives. */
  | "storage_blocked"
  /** The sign-up's form sent before its passkey line was done (since 2026-11-30). */
  | "passkey_needed";

/** A refusal or a failure on the way, with a sentence for the member. */
export class SignInError extends Error {
  constructor(
    message: string,
    readonly code: SignInErrorCode = "sign_in_failed",
    /** Where the member started from, when the sign-in knew it: "Sign in with X again" goes back there. */
    readonly returnTo: string | null = null
  ) {
    super(message);
    this.name = "SignInError";
  }
}

/** A sentence for each code, for answers that carry none of their own. */
const FALLBACK: Record<SignInErrorCode, string> = {
  bad_request: "Bench couldn't read that request.",
  forbidden: "Bench refused that request.",
  not_configured: "Signing in isn't available right now.",
  signed_out: "You're signed out. Sign in with X again.",
  rate_limited: "Too many tries for now. Wait a minute and try again.",
  step_expired: "This sign-in ran out of time. Sign in with X again.",
  wrong_passkey: "That passkey isn't your passkey on Bench. Try again.",
  too_many_tries: "Too many tries. Sign in with X again.",
  passkey_refused: "Bench can't use that passkey. Try again.",
  has_passkey: "Your account already has a passkey.",
  no_email: "Your account has no confirmed email address.",
  address_new:
    "Your email address was confirmed less than 7 days ago, so it gets no code to replace your passkey yet.",
  code_wrong: "That code isn't right. Check the mail and try again.",
  code_expired: "That code has expired. Ask for a new one.",
  code_limit: "Too many codes for now. Try again tomorrow.",
  mail_unavailable:
    "The mail couldn't be sent, so nothing changed. Try again later.",
  no_passkey: "Your passkey is made when you sign in. Sign in with X again.",
  bot_check:
    "Bench couldn't confirm that a person is signing in. Sign in with X again.",
  wallet_mismatch: "Your wallet doesn't match your account.",
  barred: "This account is barred from signing in. Please contact Bench.",
  sign_up_refused: "Bench couldn't save that. Check the form and try again.",
  sign_in_failed: "Signing in failed. Sign in with X again.",
  request_failed: "Bench didn't answer. Check your connection and try again.",
  unreadable: "Bench's answer can't be read. Sign in with X again.",
  x_callback: "The X sign-in didn't go through. Please try again.",
  prompt_failed: "The passkey prompt didn't finish.",
  storage_blocked:
    "This browser blocks site storage, where your signing key lives. Allow site data for Bench and try again.",
  passkey_needed: "Set up your passkey first.",
};

/** `text` as a sentence: trimmed, with a full stop if it has none. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return trimmed;
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** The sentence for `code` when Bench gave none. */
export function fallbackMessage(code: SignInErrorCode): string {
  return FALLBACK[code];
}

const KNOWN_CODES: readonly string[] = PASSKEY_ERROR_CODES;

/** Bench's refusal (`PasskeyErrorBody`): its code and the sentence the member reads. */
export function readPasskeyError(json: unknown): {
  code: SignInErrorCode;
  message: string;
} {
  const error =
    typeof json === "object" && json !== null && "error" in json
      ? (json as { error?: unknown }).error
      : null;
  const raw =
    typeof error === "object" && error !== null
      ? (error as { code?: unknown; message?: unknown })
      : {};
  const code: SignInErrorCode =
    typeof raw.code === "string" && KNOWN_CODES.includes(raw.code)
      ? (raw.code as PasskeyErrorCode)
      : "request_failed";
  const message =
    typeof raw.message === "string" && raw.message.trim() !== ""
      ? sentence(raw.message.slice(0, 400))
      : FALLBACK[code];
  return { code, message };
}

/** Whatever a press threw, as a refusal: a `SignInError` as it is, anything else as a failed sign-in. */
export function refusalOf(cause: unknown): {
  code: SignInErrorCode;
  message: string;
  returnTo: string | null;
} {
  if (cause instanceof SignInError)
    return {
      code: cause.code,
      message: cause.message,
      returnTo: cause.returnTo,
    };
  return {
    code: "sign_in_failed",
    message:
      cause instanceof Error && cause.message
        ? sentence(cause.message)
        : FALLBACK.sign_in_failed,
    returnTo: null,
  };
}

/** What a refusal leaves of the step the member is on. */
export type RefusalOutcome =
  /** The step stays: the member reads why and tries again. */
  | "stay"
  /** Bench is asked where the step stands now (GET /api/auth/pending). */
  | "refresh"
  /** No confirmed email after all: a lost passkey can't be replaced. */
  | "no_email"
  /** The step is over: sign in with X again. */
  | "restart";

export function refusalOutcome(code: SignInErrorCode): RefusalOutcome {
  switch (code) {
    case "wrong_passkey":
    case "passkey_refused":
    case "code_wrong":
    case "code_expired":
    case "mail_unavailable":
    case "address_new":
    case "rate_limited":
    case "request_failed":
    case "prompt_failed":
    case "sign_up_refused":
    case "passkey_needed":
      return "stay";
    case "has_passkey":
      return "refresh";
    case "no_email":
      return "no_email";
    default:
      return "restart";
  }
}

/** Codes after which Bench holds no step any more, so the tab forgets it too. */
export function stepIsOver(code: SignInErrorCode): boolean {
  return code === "step_expired" || code === "too_many_tries";
}

/**
 * What the browser's prompt says when this device already holds one of the
 * passkeys the options exclude (pull-keys/webauthn.ts, `explain`). During
 * a replacement that means the member has a passkey right here.
 */
export const DEVICE_HAS_PASSKEY = "This device already has that passkey";

const NO_PROMPT_HINT =
  "If no prompt appeared, sign in from Safari or Chrome instead.";

// ---------------------------------------------------------------- Bench's answers

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * One request to Bench: a GET when `body` is undefined, else a JSON POST.
 * Answers what `read` makes of the answer, or throws `SignInError` with
 * Bench's code and sentence ("request_failed" without an answer,
 * "unreadable" for one `read` refuses).
 */
export async function askBench<T>(
  fetcher: FetchLike,
  path: string,
  body: unknown,
  read: (json: unknown) => T | null
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(
      path,
      body === undefined
        ? { method: "GET", cache: "no-store" }
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
            cache: "no-store",
          }
    );
  } catch {
    throw new SignInError(FALLBACK.request_failed, "request_failed");
  }
  const json: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const { code, message } = readPasskeyError(json);
    throw new SignInError(message, code);
  }
  const answer = read(json);
  if (answer === null) throw new SignInError(FALLBACK.unreadable, "unreadable");
  return answer;
}

const isoDate = z
  .string()
  .min(1)
  .max(40)
  .refine((text) => Number.isFinite(Date.parse(text)), "must be a date");

const handleSchema = z.string().min(1).max(64);

const descriptorSchema = z.object({
  id: credentialIdSchema,
  transports: z.array(transportSchema).max(7).optional(),
});

const assertionOptionsSchema = z.object({
  challenge: challengeSchema,
  rpId: z.string().min(1).max(253),
  allowCredentials: z.array(descriptorSchema).max(16),
  timeoutMs: z.number().int().positive(),
});

const creationOptionsSchema = z.object({
  challenge: challengeSchema,
  rpId: z.string().min(1).max(253),
  rpName: z.string().min(1).max(64),
  user: z.object({
    id: z
      .string()
      .min(1)
      .max(86)
      .regex(/^[A-Za-z0-9_-]+$/),
    name: z.string().min(1).max(64),
    displayName: z.string().min(1).max(64),
  }),
  excludeCredentials: z.array(descriptorSchema).max(16),
  timeoutMs: z.number().int().positive(),
});

const replacementSchema = z.object({
  requestedAt: isoDate,
  activatesAt: isoDate,
});

const signInStepSchema = z.discriminatedUnion("step", [
  z.object({
    step: z.literal("passkey"),
    handle: handleSchema,
    options: assertionOptionsSchema,
    replacement: replacementSchema.nullable(),
    recoveryEmail: z.string().min(1).max(254).nullable(),
    expiresAt: isoDate,
  }),
  z.object({
    step: z.literal("create"),
    handle: handleSchema,
    options: creationOptionsSchema,
    signUp: z
      .object({
        benchHandle: z.string().max(64),
        name: z.string().max(200),
      })
      .nullable(),
    emailOnFile: z.string().min(1).max(254).nullable(),
    expiresAt: isoDate,
  }),
  z.object({
    step: z.literal("recovery_code"),
    handle: handleSchema,
    sentTo: z.string().min(1).max(254),
    resendAt: isoDate,
    expiresAt: isoDate,
  }),
  z.object({
    step: z.literal("recovery_passkey"),
    handle: handleSchema,
    options: creationOptionsSchema,
    expiresAt: isoDate,
  }),
]) satisfies z.ZodType<SignInStep>;

const signedInSchema = z.object({
  sessionJwt: z.string().min(1).max(8192),
  expiresAt: isoDate,
  replacement: replacementSchema.nullable(),
  replaced: z.boolean(),
}) satisfies z.ZodType<SignedIn>;

const replacementRequestedSchema = z.object({
  step: z.literal("recovery_requested"),
  activatesAt: isoDate,
}) satisfies z.ZodType<ReplacementRequested>;

/** A waiting replacement as Bench sends it, or null for anything else. */
export function readPendingReplacement(
  json: unknown
): PendingReplacement | null {
  const parsed = replacementSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** The step after X as Bench answers it (wire.ts `SignInStep`), or null. */
export function readSignInStep(json: unknown): SignInStep | null {
  const parsed = signInStepSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** The end of a sign-in (wire.ts `SignedIn`), or null. */
export function readSignedIn(json: unknown): SignedIn | null {
  const parsed = signedInSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** The end of a lost passkey's request (wire.ts `ReplacementRequested`), or null. */
export function readReplacementRequested(
  json: unknown
): ReplacementRequested | null {
  const parsed = replacementRequestedSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------- what the tab keeps

/** Where the tab keeps an open step (sessionStorage: this tab only). */
export const SIGN_IN_MEMO_KEY = "bench-sign-in-step";

/** How long a finished sign-in's notice comes back after a reload; after that the page goes on. */
export const SIGNED_IN_NOTICE_MS = 30 * 60 * 1000;

/**
 * What the tab keeps while a step is open, so a reload (iOS reloads the tab
 * while the member fetches a code from Mail) goes on where it was: the X
 * code in the address is spent by then. The session key itself waits in
 * IndexedDB, unregistered, which is why nothing may clear unused key pairs
 * while a step is open.
 */
export type SignInMemo = {
  /** Where the member goes once signed in. */
  returnTo: string;
  /** The browser's session key (public, compressed P-256 in hex), sent again with the passkey. */
  publicKey: string;
  startedAt: number;
  /** Set once signed in with a replacement waiting: its notice is shown again after a reload. */
  finished: { replacement: PendingReplacement; at: number } | null;
};

const memoSchema = z.object({
  returnTo: z.string().max(2048),
  publicKey: sessionPublicKeySchema,
  startedAt: z.number().finite(),
  finished: z
    .object({ replacement: replacementSchema, at: z.number().finite() })
    .nullable(),
});

/**
 * Reads what the tab keeps; null if missing, malformed, or an open step
 * older than any step lives (so its key can be cleared).
 */
export function parseSignInMemo(
  raw: string | null,
  now = Date.now()
): SignInMemo | null {
  if (!raw) return null;
  let memo: SignInMemo;
  try {
    memo = memoSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
  if (memo.startedAt > now + 60_000) return null;
  if (!memo.finished && memo.startedAt + SIGN_IN_STEP_MS + 60_000 < now)
    return null;
  return { ...memo, returnTo: safeReturnTo(memo.returnTo) };
}

/** Whether the address carries X's answer (a code and a state, or an error). */
export function fromX(search: string): boolean {
  const params = new URLSearchParams(search);
  return params.has("code") || params.has("state") || params.has("error");
}

/**
 * What the callback page does when it loads:
 * - "x": finish what X sent;
 * - "resume": ask Bench for the step this tab keeps (a reload: X's code in
 *   the address was spent by the first load);
 * - "notice": show again the waiting replacement of a finished sign-in;
 * - "leave": that sign-in finished long ago: go on.
 *
 * X's answer is new only with its pending login beside it (`startXSignIn`
 * wrote it, the first load took it): without one, the address is an old
 * load's, and what the tab keeps counts.
 */
export function signInOpening(input: {
  fromX: boolean;
  pendingLogin: boolean;
  memo: SignInMemo | null;
  now: number;
}): "x" | "resume" | "notice" | "leave" {
  const { memo } = input;
  if (!memo || (input.fromX && input.pendingLogin)) return "x";
  if (!memo.finished) return "resume";
  return memo.finished.at + SIGNED_IN_NOTICE_MS > input.now
    ? "notice"
    : "leave";
}

// ---------------------------------------------------------------- the page's state

/** What a press set going: a prompt, a request, or both. */
export type SignInBusy =
  /** The passkey prompt, then Bench's check. */
  | "passkey"
  /** A new passkey's prompt, then Bench's check; on the sign-up's form, the prompt alone. */
  | "create"
  /** The sign-up's form with its passkey, to Bench. */
  | "sign_up"
  | "send_code"
  | "confirm_code"
  /** Asking Bench where the step stands. */
  | "refresh";

export type StepScreen = {
  at: "step";
  step: SignInStep;
  /** "Lost your passkey?" is open (from the passkey's step). */
  lost: boolean;
  /** The member came from Settings' "Replace my passkey": the same path, said as a replacement. */
  replacing: boolean;
  /** Bench said there is no confirmed email after all. */
  noEmail: boolean;
  /** The sign-up's passkey line is done: a passkey made on this device waits to go with the form. */
  passkeyReady: boolean;
  busy: SignInBusy | null;
  error: string | null;
  note: string | null;
};

export type SignInScreen =
  /** Finishing X's part, or picking up the step after a reload. */
  | { at: "opening" }
  /** This browser can't use passkeys. */
  | { at: "unsupported" }
  | StepScreen
  /** A lost passkey's replacement was requested: no session, it works from `activatesAt`. */
  | { at: "requested"; activatesAt: string }
  /**
   * Signed in. With a replacement waiting, it is shown before the member
   * goes on, and stopped right here with a passkey, as Settings stops one
   * (the member is signed in by now): `stopping` while that runs,
   * `stopped` once it did, `error` if it didn't. Signed in with a passkey
   * that replaced the one before (`replaced`), the owner's pull key is
   * looked at next (`pullKey`).
   */
  | {
      at: "signed_in";
      replacement: PendingReplacement | null;
      stopping: boolean;
      stopped: boolean;
      error: string | null;
      replaced: boolean;
      pullKey: PullKeyStage | null;
    }
  /** The sign-in can't go on. `retry`: Bench never answered, so it is asked again. */
  | { at: "failed"; message: string; retry: boolean };

/**
 * The pull key following the passkey, at the end of a sign-in with a new
 * passkey (pull-key-follow-up.ts): being looked at, offered (with what the
 * page says, and while it starts), or started.
 */
export type PullKeyStage =
  | { at: "checking" }
  | { at: "offer"; text: string; starting: boolean; error: string | null }
  | { at: "started" };

export type SignInPage = {
  screen: SignInScreen;
  /** Where the member goes once signed in, and starts again from. */
  returnTo: string;
  /** The masked address the last code went to, for the lost passkey's last screen. */
  sentTo: string | null;
};

export const SIGN_IN_START: SignInPage = {
  screen: { at: "opening" },
  returnTo: "/",
  sentTo: null,
};

export type SignInEvent =
  /** `passkeysAvailable()` is false. */
  | { kind: "unsupported" }
  /**
   * The step after X, or the one a reload picked up. `replace`: the member
   * came from Settings' "Replace my passkey", so the passkey's step opens on
   * the replacement.
   */
  | { kind: "opened"; step: SignInStep; returnTo: string; replace?: boolean }
  /** A reload after the sign-in, with its waiting replacement still to show. */
  | {
      kind: "reopened_signed_in";
      replacement: PendingReplacement;
      returnTo: string;
    }
  /** Bench answered with the next step: a code sent, a code confirmed. */
  | { kind: "step"; step: SignInStep }
  /** Bench said where the step stands after a refusal; the refusal stays shown. */
  | { kind: "refreshed"; step: SignInStep }
  /** "Try again" after Bench didn't answer: asking it again. */
  | { kind: "retrying" }
  /** A press set a prompt or a request going. */
  | { kind: "busy"; busy: SignInBusy }
  /** The sign-up's passkey line: the passkey is made, and waits for the form. */
  | { kind: "passkey_made" }
  /** "Lost your passkey?", and back from it. */
  | { kind: "lost" }
  | { kind: "back" }
  /** Bench opened the session and the browser stored it. */
  | { kind: "signed_in"; signedIn: SignedIn; returnTo: string }
  /** "Stop it", signed in: the passkey's prompt, then Settings' stop. */
  | { kind: "stopping" }
  | { kind: "stopped" }
  | { kind: "stop_refused"; message: string }
  /** The owner's pull key is being looked at, after a sign-in with a new passkey. */
  | { kind: "pull_key_checking" }
  /** It isn't their passkey: its replacement is offered, with what the page says. */
  | { kind: "pull_key_offer"; text: string }
  /** "Make it approve pulls": the replacement is on its way, in the transaction pop-up. */
  | { kind: "pull_key_starting" }
  | { kind: "pull_key_started" }
  | { kind: "pull_key_refused"; message: string }
  /** A lost passkey's replacement is requested. */
  | { kind: "requested"; requested: ReplacementRequested }
  /** Bench refused, didn't answer, or the browser's prompt failed. */
  | {
      kind: "refused";
      code: SignInErrorCode;
      message: string;
      returnTo?: string | null;
    };

const onStep = (step: SignInStep, replacing = false): StepScreen => ({
  at: "step",
  step,
  lost: replacing && step.step === "passkey",
  replacing,
  noEmail: false,
  passkeyReady: false,
  busy: null,
  error: null,
  note: null,
});

const sentToOf = (step: SignInStep, before: string | null) =>
  step.step === "recovery_code" ? step.sentTo : before;

const signedInScreen = (
  replacement: PendingReplacement | null,
  replaced = false
): SignInScreen => ({
  at: "signed_in",
  replacement,
  stopping: false,
  stopped: false,
  error: null,
  replaced,
  pullKey: null,
});

/** The page after `event`. */
export function signInAfter(page: SignInPage, event: SignInEvent): SignInPage {
  const screen = page.screen;
  switch (event.kind) {
    case "unsupported":
      return { ...page, screen: { at: "unsupported" } };
    case "opened":
      return {
        returnTo: safeReturnTo(event.returnTo),
        sentTo: sentToOf(event.step, page.sentTo),
        screen: onStep(event.step, event.replace === true),
      };
    case "reopened_signed_in":
      return {
        ...page,
        returnTo: safeReturnTo(event.returnTo),
        screen: signedInScreen(event.replacement),
      };
    case "step": {
      // A new code on the code's own step: say that it went out.
      const again =
        screen.at === "step" &&
        screen.step.step === "recovery_code" &&
        event.step.step === "recovery_code";
      const replacing = screen.at === "step" && screen.replacing;
      return {
        ...page,
        sentTo: sentToOf(event.step, page.sentTo),
        screen: {
          ...onStep(event.step),
          replacing,
          note: again ? "A new code is on its way." : null,
        },
      };
    }
    case "refreshed":
      return {
        ...page,
        sentTo: sentToOf(event.step, page.sentTo),
        screen: {
          ...onStep(event.step),
          replacing: screen.at === "step" && screen.replacing,
          error: screen.at === "step" ? screen.error : null,
        },
      };
    case "retrying":
      return { ...page, screen: { at: "opening" } };
    case "busy":
      if (screen.at !== "step") return page;
      return {
        ...page,
        screen: { ...screen, busy: event.busy, error: null, note: null },
      };
    case "passkey_made":
      if (screen.at !== "step" || screen.step.step !== "create") return page;
      return {
        ...page,
        screen: {
          ...screen,
          passkeyReady: true,
          busy: null,
          error: null,
          note: null,
        },
      };
    case "lost":
      if (screen.at !== "step" || screen.step.step !== "passkey") return page;
      return {
        ...page,
        screen: { ...screen, lost: true, busy: null, error: null, note: null },
      };
    case "back":
      if (screen.at !== "step") return page;
      return {
        ...page,
        screen: { ...screen, lost: false, busy: null, error: null, note: null },
      };
    case "signed_in":
      return {
        ...page,
        returnTo: safeReturnTo(event.returnTo),
        screen: signedInScreen(
          event.signedIn.replacement,
          event.signedIn.replaced
        ),
      };
    case "stopping":
      if (screen.at !== "signed_in" || !screen.replacement || screen.stopped)
        return page;
      return { ...page, screen: { ...screen, stopping: true, error: null } };
    case "stopped":
      if (screen.at !== "signed_in") return page;
      return {
        ...page,
        screen: { ...screen, stopping: false, stopped: true, error: null },
      };
    case "stop_refused":
      if (screen.at !== "signed_in") return page;
      return {
        ...page,
        screen: {
          ...screen,
          stopping: false,
          error: sentence(event.message) || FALLBACK.request_failed,
        },
      };
    case "pull_key_checking":
      if (screen.at !== "signed_in") return page;
      return { ...page, screen: { ...screen, pullKey: { at: "checking" } } };
    case "pull_key_offer":
      if (screen.at !== "signed_in") return page;
      return {
        ...page,
        screen: {
          ...screen,
          pullKey: {
            at: "offer",
            text: event.text,
            starting: false,
            error: null,
          },
        },
      };
    case "pull_key_starting":
      if (screen.at !== "signed_in" || screen.pullKey?.at !== "offer")
        return page;
      return {
        ...page,
        screen: {
          ...screen,
          pullKey: { ...screen.pullKey, starting: true, error: null },
        },
      };
    case "pull_key_started":
      if (screen.at !== "signed_in") return page;
      return { ...page, screen: { ...screen, pullKey: { at: "started" } } };
    case "pull_key_refused":
      if (screen.at !== "signed_in" || screen.pullKey?.at !== "offer")
        return page;
      return {
        ...page,
        screen: {
          ...screen,
          pullKey: {
            ...screen.pullKey,
            starting: false,
            error: sentence(event.message) || FALLBACK.request_failed,
          },
        },
      };
    case "requested":
      return {
        ...page,
        screen: { at: "requested", activatesAt: event.requested.activatesAt },
      };
    case "refused":
      return refusedPage(page, event);
  }
}

function refusedPage(
  page: SignInPage,
  event: Extract<SignInEvent, { kind: "refused" }>
): SignInPage {
  const returnTo = event.returnTo
    ? safeReturnTo(event.returnTo)
    : page.returnTo;
  const screen = page.screen;
  const message = sentence(event.message) || FALLBACK[event.code];
  const failed = (text: string, retry = false): SignInPage => ({
    ...page,
    returnTo,
    screen: { at: "failed", message: text, retry },
  });
  if (screen.at !== "step")
    // Nothing to stay on: before the first step, or after the last.
    return failed(message, event.code === "request_failed");
  if (event.code === "prompt_failed") {
    // This device holds one of the member's passkeys: it isn't lost.
    if (
      screen.step.step === "recovery_passkey" &&
      event.message.startsWith(DEVICE_HAS_PASSKEY)
    )
      return failed(
        "This device already holds your passkey, so there is nothing to replace here. Sign in with X again and continue with it."
      );
    return {
      ...page,
      returnTo,
      screen: {
        ...screen,
        busy: null,
        error: `${message} ${NO_PROMPT_HINT}`,
        note: null,
      },
    };
  }
  switch (refusalOutcome(event.code)) {
    case "stay":
      return {
        ...page,
        returnTo,
        screen: {
          ...screen,
          // A passkey Bench refused can't go again: the line is done anew.
          passkeyReady:
            screen.passkeyReady &&
            event.code !== "passkey_refused" &&
            event.code !== "wrong_passkey",
          busy: null,
          error: message,
          note: null,
        },
      };
    case "refresh":
      return {
        ...page,
        returnTo,
        screen: {
          ...screen,
          busy: "refresh",
          error: message,
          note: null,
        },
      };
    case "no_email":
      return {
        ...page,
        returnTo,
        screen: {
          ...screen,
          lost: true,
          noEmail: true,
          busy: null,
          error: null,
          note: null,
        },
      };
    case "restart":
      return failed(message);
  }
}

// ---------------------------------------------------------------- what the page shows

/** What a button does; the page maps each to its handler. */
export type SignInAction =
  /** "Continue with your passkey". */
  | "approve"
  /** "Create your passkey": the first one. */
  | "create"
  /** The sign-up's passkey line: the prompt, nothing sent yet. */
  | "make_passkey"
  /** The sign-up's "Continue": the form and its passkey, to Bench. */
  | "sign_up"
  | "lost"
  | "back"
  | "send_code"
  | "confirm_code"
  | "resend_code"
  /** "Create your new passkey": a lost passkey's replacement. */
  | "create_recovery"
  /**
   * Stops a waiting replacement with a passkey, signed in: Settings' stop,
   * on this page (never the signed-out stop page).
   */
  | "stop"
  /** Signed in: on to where the member came from. */
  | "continue"
  /** Signed in with a new passkey: its pull key's replacement starts, in the transaction pop-up. */
  | "start_pull_key"
  /** Ask Bench again where the step stands. */
  | "retry"
  /** "Sign in with X again". */
  | "restart"
  | "home";

export type SignInButton = {
  action: SignInAction;
  label: string;
  disabled: boolean;
};

/** A paragraph, or one with a link in it. */
export type SignInParagraph =
  | string
  | {
      before: string;
      link: { label: string; href: string };
      after: string;
    };

export type SignInView = {
  title: string;
  text: SignInParagraph[];
  /** A boxed notice under the text: a waiting replacement. */
  notice: string | null;
  /** The code's field, on the code's step. */
  codeField: boolean;
  /**
   * The sign-up's form, on a first passkey's step for a member who hasn't
   * finished signing up (since 2026-11-30): the handle, the name, the email
   * and the passkey line. Its fields' values are the page's own.
   */
  signUpForm: SignUpFormView | null;
  /** The main button. */
  primary: SignInButton | null;
  /** Quieter buttons under it. */
  secondary: SignInButton[];
  error: string | null;
  note: string | null;
  /** The loader instead of buttons: the page is busy on its own. */
  loading: boolean;
};

/** What the sign-up's form shows besides its fields. */
export type SignUpFormView = {
  /**
   * A phase-1 member's form (since 2026-11-30): only their address on file,
   * partly hidden and not to be typed, and the passkey's line; null for a
   * new member's whole form.
   */
  emailOnFile: string | null;
  /** The passkey line is done. */
  passkeyReady: boolean;
  /** The passkey line's prompt is open. */
  passkeyBusy: boolean;
  /** The fields and the line while something runs. */
  disabled: boolean;
  /**
   * A line saying that continuing accepts the terms: where this browser
   * didn't accept them before signing in (a browser that keeps nothing).
   */
  termsLine: boolean;
};

export type SignInViewContext = {
  /** The clock, for when a new code may be asked for. */
  now: number;
  /**
   * Whether this browser accepted the terms as they stand before signing in
   * (app/lib/onboarding/visitor-terms.ts); true when left out.
   */
  termsAcceptedHere?: boolean;
  /** The site's host, as the stop page's address is written ("bench.markets"). */
  host: string;
  /** The member's time zone; their browser's own when left out. */
  timeZone?: string;
};

/** A moment in the member's local time, with the date and the time: "Dec 2, 14:05". */
export function momentLabel(iso: string, timeZone?: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  return date.toLocaleString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone,
  });
}

/** How a new code's button reads while it can't be asked for yet; null once it can. */
export function resendWait(
  resendAt: string,
  now: number,
  timeZone?: string
): string | null {
  const at = Date.parse(resendAt);
  if (!Number.isFinite(at) || now <= 0) return null;
  const seconds = Math.ceil((at - now) / 1000);
  if (seconds <= 0) return null;
  return seconds < 100
    ? `New code in ${seconds} s`
    : `New code at ${new Date(at).toLocaleTimeString("en-US", {
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZone,
      })}`;
}

/** An X handle as the page writes it: "@lena". */
export const handleLabel = (handle: string) => `@${handle.replace(/^@+/, "")}`;

const button = (
  action: SignInAction,
  label: string,
  disabled = false
): SignInButton => ({ action, label, disabled });

const PHONE_HINT =
  "On a computer, a passkey on your phone works too: choose it in the prompt and scan the QR code.";

const BLANK: Omit<SignInView, "title"> = {
  text: [],
  notice: null,
  codeField: false,
  signUpForm: null,
  primary: null,
  secondary: [],
  error: null,
  note: null,
  loading: false,
};

/** What the page shows for `page`. */
export function signInView(
  page: SignInPage,
  context: SignInViewContext
): SignInView {
  const screen = page.screen;
  const when = (iso: string) => momentLabel(iso, context.timeZone);
  switch (screen.at) {
    case "opening":
      return { ...BLANK, title: "Connecting your X account...", loading: true };
    case "unsupported":
      return {
        ...BLANK,
        title: "Passkeys don't work in this browser",
        text: [
          "Signing in to Bench needs a passkey, and this browser can't use one. In-app browsers, X's among them, often can't.",
          `Open ${context.host} in Safari or Chrome to sign in.`,
        ],
        primary: button("home", "Return home"),
      };
    case "step":
      return stepView(screen, page, context, when);
    case "requested":
      return {
        ...BLANK,
        title: "New passkey requested",
        text: [
          `Your new passkey works from ${when(screen.activatesAt)} and then replaces your passkey. ${
            page.sentTo
              ? `We sent a mail to ${page.sentTo}.`
              : "We sent you a mail about it."
          } Until then your passkey still works.`,
          {
            before: "If this wasn't you, stop it at ",
            link: {
              label: `${context.host}${STOP_PAGE_PATH}`,
              href: STOP_PAGE_PATH,
            },
            after: ".",
          },
        ],
        primary: button("home", "Return home"),
      };
    case "signed_in":
      if (screen.pullKey?.at === "offer")
        return {
          ...BLANK,
          title: "Your passkey approves no pulls yet",
          text: [screen.pullKey.text],
          error: screen.pullKey.error,
          primary: button(
            "start_pull_key",
            screen.pullKey.starting
              ? "Waiting for your passkey…"
              : "Make it approve pulls",
            screen.pullKey.starting
          ),
          secondary: [button("continue", "Not now", screen.pullKey.starting)],
        };
      if (screen.pullKey?.at === "started")
        return {
          ...BLANK,
          title: "Your passkey approves pulls in 7 days",
          text: [
            "The replacement has started, and Bench mailed you about it. Until it takes effect, the passkey before yours approves pulls and can stop it.",
          ],
          primary: button("continue", "Continue"),
        };
      if (!screen.replacement || screen.pullKey?.at === "checking")
        return { ...BLANK, title: "Signing you in…", loading: true };
      if (screen.stopped)
        return {
          ...BLANK,
          title: "Stopped",
          text: [
            `Stopped: the passkey requested on ${when(
              screen.replacement.requestedAt
            )} won't work.`,
            "If you didn't ask for it, someone could sign in to your X account and read your mail: change both passwords.",
          ],
          primary: button("continue", "Continue"),
        };
      return {
        ...BLANK,
        title: "A new passkey is waiting",
        text: [
          `A new passkey was requested on ${when(
            screen.replacement.requestedAt
          )}. It will work from ${when(
            screen.replacement.activatesAt
          )} and replace yours, unless you stop it.`,
        ],
        error: screen.error,
        primary: button(
          "stop",
          screen.stopping ? "Waiting for your passkey…" : "Stop it",
          screen.stopping
        ),
        secondary: [button("continue", "Continue", screen.stopping)],
      };
    case "failed":
      return {
        ...BLANK,
        title: "Sign-in failed",
        text: [screen.message],
        primary: screen.retry
          ? button("retry", "Try again")
          : button("restart", "Sign in with X again"),
        secondary: [button("home", "Return home")],
      };
  }
}

function stepView(
  screen: StepScreen,
  page: SignInPage,
  context: SignInViewContext,
  when: (iso: string) => string
): SignInView {
  const step = screen.step;
  const busy = screen.busy !== null;
  const shown = { error: screen.error, note: screen.note };
  const cancel = button("home", "Cancel", busy);
  switch (step.step) {
    case "passkey": {
      const lostTitle = screen.replacing
        ? "Replace your passkey"
        : "Lost your passkey?";
      if (screen.lost && (screen.noEmail || step.recoveryEmail === null))
        return {
          ...BLANK,
          ...shown,
          title: lostTitle,
          text: [
            "Your account has no confirmed email address Bench can send a code to, so your passkey can't be replaced. Confirm your address in Settings, under Email, while you can still sign in.",
            `If you still have your passkey on another device, use it. ${PHONE_HINT}`,
          ],
          primary: button("back", "Back", busy),
        };
      if (screen.lost)
        return {
          ...BLANK,
          ...shown,
          title: lostTitle,
          text: [
            `We'll send an ${RECOVERY_CODE_DIGITS}-digit code to ${step.recoveryEmail}. With it you create a new passkey on this device.`,
            `It works ${REPLACEMENT_DAYS} days later and then replaces your passkey: you can't sign in with it before then. Until then your passkey still works, and it can stop the new one.`,
            PHONE_HINT,
          ],
          notice: step.replacement
            ? `A new passkey is already waiting: it works from ${when(
                step.replacement.activatesAt
              )}. Asking again starts the ${REPLACEMENT_DAYS} days over.`
            : null,
          primary: button(
            "send_code",
            screen.busy === "send_code" ? "Sending…" : "Send the code",
            busy
          ),
          secondary: [button("back", "Back", busy)],
        };
      return {
        ...BLANK,
        ...shown,
        title: `Welcome back, ${handleLabel(step.handle)}`,
        text: [
          "Confirm it's you with your passkey. Bench asks for it each time you sign in on a new browser.",
        ],
        notice: step.replacement
          ? `A new passkey was requested on ${when(
              step.replacement.requestedAt
            )}. It works from ${when(
              step.replacement.activatesAt
            )} and then replaces yours, unless you stop it once you're signed in.`
          : null,
        primary: button(
          "approve",
          screen.busy === "passkey"
            ? "Waiting for your passkey…"
            : "Continue with your passkey",
          busy
        ),
        secondary: [
          button(
            "lost",
            screen.replacing ? "Replace your passkey" : "Lost your passkey?",
            busy
          ),
          cancel,
        ],
      };
    }
    case "create":
      if (step.signUp)
        return {
          ...BLANK,
          ...shown,
          title: "Set up your account",
          text: [
            `Welcome, ${handleLabel(step.handle)}. Choose your Bench handle, add your name and email, and create your passkey.`,
          ],
          signUpForm: {
            emailOnFile: null,
            passkeyReady: screen.passkeyReady,
            passkeyBusy: screen.busy === "create",
            disabled: busy,
            termsLine: context.termsAcceptedHere === false,
          },
          primary: button(
            "sign_up",
            screen.busy === "sign_up" ? "Saving…" : "Continue",
            busy
          ),
          secondary: [cancel],
        };
      // A phase-1 member with an address Bench never proved: the address
      // beside the passkey's line, as a new member's form has them.
      if (step.emailOnFile)
        return {
          ...BLANK,
          ...shown,
          title: `Welcome back, ${handleLabel(step.handle)}`,
          text: [
            "Create your passkey, then confirm your email address with the code we send to it.",
          ],
          signUpForm: {
            emailOnFile: step.emailOnFile,
            passkeyReady: screen.passkeyReady,
            passkeyBusy: screen.busy === "create",
            disabled: busy,
            termsLine: context.termsAcceptedHere === false,
          },
          primary: button(
            "sign_up",
            screen.busy === "sign_up" ? "Saving…" : "Continue",
            busy
          ),
          secondary: [cancel],
        };
      return {
        ...BLANK,
        ...shown,
        title: "Create your passkey",
        text: [
          `Welcome, ${handleLabel(step.handle)}. Bench now asks for a passkey each time you sign in on a new browser.`,
          "It stays on this device: Face ID, Touch ID or Windows Hello.",
        ],
        primary: button(
          "create",
          screen.busy === "create"
            ? "Creating your passkey…"
            : "Create your passkey",
          busy
        ),
        secondary: [cancel],
      };
    case "recovery_code": {
      const wait = resendWait(step.resendAt, context.now, context.timeZone);
      return {
        ...BLANK,
        ...shown,
        title: "Enter the code",
        text: [
          `We sent an ${RECOVERY_CODE_DIGITS}-digit code to ${page.sentTo ?? step.sentTo}.`,
        ],
        codeField: true,
        primary: button(
          "confirm_code",
          screen.busy === "confirm_code" ? "Checking…" : "Confirm",
          busy
        ),
        secondary: [
          button(
            "resend_code",
            screen.busy === "send_code"
              ? "Sending…"
              : (wait ?? "Send a new code"),
            busy || wait !== null || context.now <= 0
          ),
          cancel,
        ],
      };
    }
    case "recovery_passkey":
      return {
        ...BLANK,
        ...shown,
        title: "Create your new passkey",
        text: [
          "It stays on this device: Face ID, Touch ID or Windows Hello.",
          `It works ${REPLACEMENT_DAYS} days from now and then replaces your passkey. Until then your passkey still works, and it can stop the new one.`,
        ],
        primary: button(
          "create_recovery",
          screen.busy === "create"
            ? "Creating your passkey…"
            : "Create your new passkey",
          busy
        ),
        secondary: [cancel],
      };
  }
}
