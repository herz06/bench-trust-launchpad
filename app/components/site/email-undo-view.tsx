"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { readUndoLink, sendUndo } from "@/app/lib/passkeys/email-undo";
import { STEP_PRIMARY, STEP_TEXT, StepCard } from "./step-card";

type State =
  | { at: "ready" }
  | { at: "sending" }
  | { at: "done" }
  | { at: "failed"; message: string };

const NO_LINK =
  "This link isn't whole: open it again from the mail, or sign in to Bench and look at your settings.";

const subscribe = () => () => {};
/** The link's fragment as the page was opened with it, kept once it leaves the address bar. */
let openedWith: string | null = null;
const browserHash = () => (openedWith ??= window.location.hash);
/** The server's page has no fragment: the link is read in the browser. */
const serverHash = () => null;

/**
 * The page that changes a member's address back (app/lib/passkeys/
 * email-undo.ts): the link's member and token are read from its fragment
 * and taken out of the address bar, and sent only on the press.
 */
export function EmailUndoView() {
  const hash = useSyncExternalStore(subscribe, browserHash, serverHash);
  const link = hash === null ? null : readUndoLink(hash);
  const [state, setState] = useState<State>({ at: "ready" });

  useEffect(() => {
    // Out of the address bar (and the history): the token works once anyway.
    if (window.location.hash)
      window.history.replaceState(null, "", window.location.pathname);
  }, []);

  async function press() {
    if (state.at !== "ready" || !link) return;
    setState({ at: "sending" });
    const outcome = await sendUndo(link);
    setState(
      outcome.undone
        ? { at: "done" }
        : { at: "failed", message: outcome.message }
    );
  }

  if (hash === null)
    return (
      <StepCard title="Change your address back?">
        <p className={STEP_TEXT}>Reading the link…</p>
      </StepCard>
    );
  if (state.at === "done")
    return (
      <StepCard title="Your address is changed back">
        <p className={STEP_TEXT}>
          Your Bench account&apos;s address is the one this link was mailed to
          again, and every device is signed out of Bench. Sign in again with X
          and your passkey.
        </p>
        <p className={STEP_TEXT}>
          If you didn&apos;t make the change, someone could approve things with
          your passkey in a browser of yours: check your devices and browser
          extensions.
        </p>
      </StepCard>
    );
  if (state.at === "failed" || !link)
    return (
      <StepCard title="Nothing was changed">
        <p className={STEP_TEXT}>
          {state.at === "failed" ? state.message : NO_LINK}
        </p>
      </StepCard>
    );
  return (
    <StepCard title="Change your address back?">
      <p className={STEP_TEXT}>
        Your Bench account&apos;s email address was changed. This puts back the
        address this link was mailed to, and signs every device out of Bench.
      </p>
      <div className="mt-5 flex justify-center">
        <button
          type="button"
          className={STEP_PRIMARY}
          disabled={state.at !== "ready"}
          onClick={() => void press()}
        >
          {state.at === "sending" ? "Changing it back…" : "Change it back"}
        </button>
      </div>
    </StepCard>
  );
}
