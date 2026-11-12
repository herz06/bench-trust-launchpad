/**
 * Where the sign-up's dialog stands (app/components/site/sign-up-gates.tsx),
 * as plain functions, so the dialog only draws it.
 *
 * The rule: the code's step shows only what Bench holds. The address a code
 * went to and the handle it confirms are taken from Bench's own answers,
 * never from what stands in the form: the form may have been changed since,
 * and a change that Bench refused was never saved. That matters because
 * the code confirms the handle with the address, and a Bench handle can't
 * be changed afterwards.
 *
 * So a refusal never leads to the code's step, and the step never names
 * anything the form holds. No server-only code.
 */
import type { OnboardingState } from "./types";

/** A code Bench waits for: where it was sent, and what it confirms. */
export type WaitingCode = {
  /** The address the code was mailed to. */
  sentTo: string;
  /** The Bench handle and the name Bench has saved: what the code makes final. */
  benchHandle: string | null;
  name: string | null;
};

export type SetupDialog = {
  /** The code Bench last said it waits for; null if it waits for none. */
  waiting: WaitingCode | null;
  /** The member went back to the form although a code is waited for. */
  editing: boolean;
  /**
   * Something has happened in the dialog since it opened. The answer to the
   * question it asked on opening is older than that and no longer counts.
   */
  touched: boolean;
};

/** A dialog that has just opened: the form, until Bench says a code is waited for. */
export const SETUP_START: SetupDialog = {
  waiting: null,
  editing: false,
  touched: false,
};

export type SetupEvent =
  /** Bench answered the question the dialog asked on opening. */
  | { kind: "loaded"; state: OnboardingState }
  /** Bench saved the form and mailed a code. */
  | { kind: "saved"; state: OnboardingState }
  /** Bench refused the form or a new code, or didn't answer. */
  | { kind: "save_refused"; code: string }
  /** Bench refused a code that was typed in. */
  | { kind: "confirm_refused"; code: string }
  /** "use another address": back to the form. */
  | { kind: "edit" }
  /** From the form back to the code that is waited for. */
  | { kind: "enter_code" };

/** The code Bench waits for, as its answer says it; null if it waits for none. */
export function waitingCodeOf(state: OnboardingState): WaitingCode | null {
  if (typeof state.pendingEmail !== "string" || state.pendingEmail === "")
    return null;
  return {
    sentTo: state.pendingEmail,
    benchHandle: state.profile.benchHandle,
    name: state.profile.name,
  };
}

/** The dialog after `event`. */
export function setupAfter(
  dialog: SetupDialog,
  event: SetupEvent
): SetupDialog {
  switch (event.kind) {
    case "loaded":
      // Older than anything that happened here since.
      if (dialog.touched) return dialog;
      return {
        waiting: waitingCodeOf(event.state),
        editing: false,
        touched: false,
      };
    case "saved":
      return {
        waiting: waitingCodeOf(event.state),
        editing: false,
        touched: true,
      };
    case "save_refused":
      // The mail didn't go out: Bench took its code back, and the one
      // before it stopped counting when that one was written.
      if (event.code === "mail_unavailable")
        return { waiting: null, editing: false, touched: true };
      // Anything else was refused before anything was written: the dialog
      // stays where the member is. In particular a code that went out less
      // than a minute ago does not lead to the code's step: what the form
      // holds now was not saved.
      return { ...dialog, touched: true };
    case "confirm_refused":
      // No code is left that this address could be confirmed with.
      if (event.code === "email_taken" || event.code === "no_code")
        return { waiting: null, editing: false, touched: true };
      return { ...dialog, touched: true };
    case "edit":
      return { ...dialog, editing: true, touched: true };
    case "enter_code":
      return { ...dialog, editing: false, touched: true };
  }
}

/** The step the dialog shows: the code's only while Bench waits for one and the member hasn't gone back to the form. */
export function setupStep(dialog: SetupDialog): "profile" | "code" {
  return dialog.waiting !== null && !dialog.editing ? "code" : "profile";
}

/**
 * What the form says when Bench refused it because a code went out less
 * than a minute ago: nothing of what the form holds was saved, and when it
 * can be sent again with `button`, the form's own button.
 */
export function justSentOnForm(
  retryAfterSeconds: number | null,
  button = "Continue"
): string {
  const seconds =
    retryAfterSeconds !== null &&
    Number.isFinite(retryAfterSeconds) &&
    retryAfterSeconds > 0
      ? Math.ceil(retryAfterSeconds)
      : null;
  const when =
    seconds === null
      ? "in a minute"
      : `in ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
  return `A code went out less than a minute ago, so nothing was changed. Press ${button} again ${when}.`;
}
