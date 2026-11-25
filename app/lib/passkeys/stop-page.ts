/**
 * The stop page (/passkey/stop), as plain functions, so the page
 * (app/components/site/passkey-stop-view.tsx) only draws what they say.
 *
 * A new passkey requested after a lost one works only 7 days later
 * (sign-in-steps.ts). Until then any passkey the member already has stops
 * it here, signed out: the replacement mail links to this page, and it
 * works without the mail too. It never asks for X or for a code, so
 * whoever took the X account and the mailbox can't use it, and the mails
 * say so. Bench finds the member by the passkey that signs.
 *
 * Here: the page's states (`stopAfter`), what each shows (`stopView`),
 * reading Bench's answers, and the press itself with its requests and the
 * prompt passed in (`stopWithPasskey`). No DOM, no server-only code.
 */
import { z } from "zod";
import {
  askBench,
  fallbackMessage,
  momentLabel,
  readPendingReplacement,
  sentence,
  SignInError,
  type SignInErrorCode,
} from "./sign-in-steps";
import {
  challengeSchema,
  credentialIdSchema,
  PASSKEY_ROUTES,
  transportSchema,
  type AssertionJSON,
  type AssertionOptionsJSON,
  type PendingReplacement,
  type StopOptions,
  type StopResult,
} from "./wire";

export type StopState =
  /** The page as it opens, or after a refusal (`error`). */
  | { at: "ready"; error: string | null }
  /** The passkey prompt, then Bench's answer. */
  | { at: "busy" }
  | { at: "stopped"; stopped: PendingReplacement }
  /** No new passkey was waiting. */
  | { at: "nothing" };

export const STOP_START: StopState = { at: "ready", error: null };

export type StopEvent =
  | { kind: "busy" }
  | { kind: "result"; result: StopResult }
  /** Bench refused, didn't answer, or the browser's prompt failed. */
  | { kind: "refused"; code: SignInErrorCode; message: string };

/** The page after `event`. Every refusal leaves the button there to press again. */
export function stopAfter(state: StopState, event: StopEvent): StopState {
  switch (event.kind) {
    case "busy":
      return { at: "busy" };
    case "result":
      return event.result.stopped
        ? { at: "stopped", stopped: event.result.stopped }
        : { at: "nothing" };
    case "refused":
      return {
        at: "ready",
        error:
          event.code === "prompt_failed"
            ? `${sentence(event.message)} If no prompt appeared, open this page in Safari or Chrome.`
            : event.message,
      };
  }
}

export type StopView = {
  title: string;
  text: string[];
  /** A smaller line under the button. */
  hint: string | null;
  primary: { action: "stop" | "home"; label: string; disabled: boolean };
  error: string | null;
};

const PHONE_HINT =
  "On a computer, a passkey on your phone works too: choose it in the prompt and scan the QR code.";

/** What the page shows: `supported` is whether this browser can use passkeys at all. */
export function stopView(
  state: StopState,
  context: { supported: boolean; timeZone?: string }
): StopView {
  const home = {
    action: "home" as const,
    label: "Go to Bench",
    disabled: false,
  };
  if (state.at === "stopped")
    return {
      title: "Stopped",
      text: [
        `Stopped: the passkey requested on ${momentLabel(
          state.stopped.requestedAt,
          context.timeZone
        )} won't work.`,
        "If you didn't ask for it, someone could sign in to your X account and read your mail: change both passwords.",
      ],
      hint: null,
      primary: home,
      error: null,
    };
  if (state.at === "nothing")
    return {
      title: "Nothing to stop",
      text: ["No new passkey was waiting."],
      hint: null,
      primary: home,
      error: null,
    };
  const intro = [
    "This stops a new passkey that was requested for your Bench account. Any passkey you already have can stop it.",
    "Bench never asks for your X login or a code on this page.",
  ];
  if (!context.supported)
    return {
      title: "Passkeys don't work in this browser",
      text: [
        ...intro,
        "This browser can't use passkeys: open this page in Safari or Chrome.",
      ],
      hint: null,
      primary: home,
      error: null,
    };
  return {
    title: "Stop a new passkey",
    text: intro,
    hint: PHONE_HINT,
    primary: {
      action: "stop",
      label:
        state.at === "busy"
          ? "Waiting for your passkey…"
          : "Stop it with your passkey",
      disabled: state.at === "busy",
    },
    error: state.at === "ready" ? state.error : null,
  };
}

// ---------------------------------------------------------------- Bench's answers

const stopOptionsSchema = z.object({
  options: z.object({
    challenge: challengeSchema,
    rpId: z.string().min(1).max(253),
    allowCredentials: z
      .array(
        z.object({
          id: credentialIdSchema,
          transports: z.array(transportSchema).max(7).optional(),
        })
      )
      .max(16),
    timeoutMs: z.number().int().positive(),
  }),
}) satisfies z.ZodType<StopOptions>;

/** The stop's passkey prompt as Bench sends it (wire.ts `StopOptions`), or null. */
export function readStopOptions(json: unknown): StopOptions | null {
  const parsed = stopOptionsSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

/** What the stop did (wire.ts `StopResult`), or null for anything else. */
export function readStopResult(json: unknown): StopResult | null {
  if (typeof json !== "object" || json === null || !("stopped" in json))
    return null;
  const stopped = (json as { stopped: unknown }).stopped;
  if (stopped === null) return { stopped: null };
  const replacement = readPendingReplacement(stopped);
  return replacement ? { stopped: replacement } : null;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type StopDeps = {
  fetch: FetchLike;
  /** The browser's passkey prompt (passkeys/browser.ts `approveWithOptions`). */
  approve: (options: AssertionOptionsJSON) => Promise<{
    assertion: AssertionJSON;
  }>;
};

/**
 * How long options asked for ahead are used. Bench's challenge lives 5
 * minutes and is used once; asked for ahead, the press opens the prompt at
 * once, while the browser still counts it as the member's own tap (Safari
 * wants that for a passkey).
 */
export const STOP_OPTIONS_FRESH_MS = 4 * 60 * 1000;

/** Options asked for ahead, if still fresh at `now`. */
export function freshStopOptions(
  prepared: { options: AssertionOptionsJSON; at: number } | null,
  now: number
): AssertionOptionsJSON | null {
  if (!prepared) return null;
  const age = now - prepared.at;
  return age >= 0 && age < STOP_OPTIONS_FRESH_MS ? prepared.options : null;
}

/** A fresh challenge for the stop's prompt (POST /api/passkey-stop/options). */
export async function askStopOptions(
  fetcher: FetchLike
): Promise<AssertionOptionsJSON> {
  const { options } = await askBench(
    fetcher,
    PASSKEY_ROUTES.stopOptions,
    {},
    readStopOptions
  );
  return options;
}

/**
 * The press: the member's passkey signs a fresh challenge (`prepared`, or
 * one asked for now) and Bench stops the waiting replacement of whoever
 * that passkey is (POST /api/passkey-stop). Throws `SignInError` with
 * Bench's code, or "prompt_failed".
 */
export async function stopWithPasskey(
  deps: StopDeps,
  prepared: AssertionOptionsJSON | null = null
): Promise<StopResult> {
  const options = prepared ?? (await askStopOptions(deps.fetch));
  let approval;
  try {
    approval = await deps.approve(options);
  } catch (error) {
    throw new SignInError(
      error instanceof Error && error.message
        ? error.message
        : fallbackMessage("prompt_failed"),
      "prompt_failed"
    );
  }
  return askBench(
    deps.fetch,
    PASSKEY_ROUTES.stop,
    { assertion: approval.assertion },
    readStopResult
  );
}
