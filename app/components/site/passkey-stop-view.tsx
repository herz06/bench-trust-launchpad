"use client";

import {
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useSyncExternalStore,
} from "react";
import {
  approveWithOptions,
  passkeysAvailable,
} from "@/app/lib/passkeys/browser";
import { refusalOf } from "@/app/lib/passkeys/sign-in-steps";
import {
  askStopOptions,
  freshStopOptions,
  STOP_START,
  stopAfter,
  stopView,
  stopWithPasskey,
  type StopView,
} from "@/app/lib/passkeys/stop-page";
import type { AssertionOptionsJSON } from "@/app/lib/passkeys/wire";
import { STEP_PRIMARY, STEP_TEXT, StepCard } from "./step-card";

const subscribe = () => () => {};
const serverSupport = () => true;
const benchFetch = (input: string, init?: RequestInit) => fetch(input, init);

/**
 * The stop page (app/lib/passkeys/stop-page.ts says what it shows): any
 * passkey the member already has stops a new one that waits to replace
 * it. Signed out or signed in, with no X login and no code, and outside
 * the sign-up's gates (sign-up-gates.tsx), so new terms never stand in
 * its way.
 *
 * The prompt's challenge is asked for when the page opens, and again after
 * each try, so a press opens the prompt at once: Safari opens one only
 * while the press counts as the member's own.
 */
export function PasskeyStopView() {
  const [state, dispatch] = useReducer(stopAfter, STOP_START);
  const supported = useSyncExternalStore(
    subscribe,
    passkeysAvailable,
    serverSupport
  );
  const prepared = useRef<{ options: AssertionOptionsJSON; at: number } | null>(
    null
  );
  const inFlight = useRef(false);

  const prepare = useCallback(() => {
    askStopOptions(benchFetch)
      .then((options) => {
        prepared.current = { options, at: Date.now() };
      })
      .catch(() => {
        // The press asks for one itself.
        prepared.current = null;
      });
  }, []);

  useEffect(() => {
    if (passkeysAvailable()) prepare();
  }, [prepare]);

  const view = stopView(state, { supported });

  async function press() {
    if (view.primary.action === "home") {
      window.location.assign("/");
      return;
    }
    if (inFlight.current) return;
    inFlight.current = true;
    const options = freshStopOptions(prepared.current, Date.now());
    // Each challenge is used once.
    prepared.current = null;
    dispatch({ kind: "busy" });
    try {
      const result = await stopWithPasskey(
        { fetch: benchFetch, approve: approveWithOptions },
        options
      );
      dispatch({ kind: "result", result });
    } catch (cause) {
      dispatch({ kind: "refused", ...refusalOf(cause) });
      prepare();
    } finally {
      inFlight.current = false;
    }
  }

  return <StopCard view={view} onPress={() => void press()} />;
}

/** The stop page's card for `view`, as stopView says it. */
export function StopCard({
  view,
  onPress,
}: {
  view: StopView;
  onPress: () => void;
}) {
  return (
    <StepCard title={view.title} backdrop={false}>
      {view.text.map((line) => (
        <p key={line} className={STEP_TEXT}>
          {line}
        </p>
      ))}
      {view.error && (
        <p
          className="mx-auto mt-4 max-w-xs text-xs leading-5 text-error"
          role="alert"
        >
          {view.error}
        </p>
      )}
      <div className="mt-5 flex justify-center">
        <button
          type="button"
          className={STEP_PRIMARY}
          disabled={view.primary.disabled}
          onClick={onPress}
        >
          {view.primary.label}
        </button>
      </div>
      {view.hint && (
        <p className="mx-auto mt-4 max-w-xs text-[11px] leading-4 text-ink35">
          {view.hint}
        </p>
      )}
    </StepCard>
  );
}
