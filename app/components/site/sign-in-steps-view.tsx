"use client";

import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { emailCodeOf } from "@/app/lib/onboarding/rules";
import { passkeysAvailable } from "@/app/lib/passkeys/browser";
import {
  stopOptionsAhead,
  stopWaitingReplacement,
} from "@/app/lib/passkeys/settings-client";
import { passkeySettingsMessage } from "@/app/lib/passkeys/settings-panel";
import {
  refusalOf,
  refusalOutcome,
  SIGN_IN_START,
  signInAfter,
  signInView,
  type SignInAction,
  type SignInBusy,
  type SignInButton,
  type SignInPage,
  type SignInParagraph,
  type SignInView,
} from "@/app/lib/passkeys/sign-in-steps";
import { freshStopOptions } from "@/app/lib/passkeys/stop-page";
import type { AssertionOptionsJSON, SignedIn } from "@/app/lib/passkeys/wire";
import {
  abandonSignIn,
  completeSignIn,
  confirmRecoveryCode,
  createFirstPasskey,
  createRecoveryPasskey,
  forgetSignIn,
  openSignIn,
  requestRecoveryCode,
  restartSignIn,
  resumeSignIn,
  signInWithPasskey,
} from "@/app/lib/turnkey/client";
import {
  STEP_ACCENT,
  STEP_LINK,
  STEP_NOTICE,
  STEP_PRIMARY,
  STEP_SECONDARY,
  STEP_TEXT,
  StepCard,
  StepLoader,
} from "./step-card";

const subscribe = () => () => {};
const serverHost = () => "bench.markets";
const browserHost = () => window.location.host;
const serverSupport = () => true;

/** A paragraph of the card, with its link if it has one. */
function Paragraph({ paragraph }: { paragraph: SignInParagraph }) {
  if (typeof paragraph === "string")
    return <p className={STEP_TEXT}>{paragraph}</p>;
  return (
    <p className={STEP_TEXT}>
      {paragraph.before}
      <a className={STEP_LINK} href={paragraph.link.href}>
        {paragraph.link.label}
      </a>
      {paragraph.after}
    </p>
  );
}

/**
 * The sign-in's steps after X (app/lib/passkeys/sign-in-steps.ts says what
 * each shows): the passkey, a first passkey, a lost passkey's code and its
 * replacement, and a waiting replacement after signing in. X sends the
 * member to the callback page, which draws this.
 *
 * A passkey prompt opens straight from the press, with nothing awaited
 * before it: Safari opens one only while the press counts as the
 * member's own. The X code in the address is spent on the first load, so
 * it is taken out of the address; a reload goes on with the step the tab
 * kept.
 */
export function SignInStepsView() {
  const [page, dispatch] = useReducer(signInAfter, SIGN_IN_START);
  const [code, setCode] = useState("");
  const [now, setNow] = useState(0);
  const supported = useSyncExternalStore(
    subscribe,
    passkeysAvailable,
    serverSupport
  );
  const host = useSyncExternalStore(subscribe, browserHost, serverHost);
  const opened = useRef(false);
  const inFlight = useRef(false);
  /** A stop's challenge asked for while a waiting replacement is shown: the press opens its prompt at once. */
  const stopAhead = useRef<{
    options: AssertionOptionsJSON;
    at: number;
  } | null>(null);
  const offerStop =
    page.screen.at === "signed_in" &&
    page.screen.replacement !== null &&
    !page.screen.stopped &&
    !page.screen.stopping;

  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    if (!passkeysAvailable()) {
      // No step can be finished here: X's pending login and the key go.
      void abandonSignIn();
      return;
    }
    const search = window.location.search;
    openSignIn(search)
      .then((opening) => {
        if (opening.kind === "step") {
          dispatch({
            kind: "opened",
            step: opening.step,
            returnTo: opening.returnTo,
          });
          return;
        }
        if (opening.replacement) {
          dispatch({
            kind: "reopened_signed_in",
            replacement: opening.replacement,
            returnTo: opening.returnTo,
          });
          return;
        }
        window.location.replace(opening.returnTo);
      })
      .catch((cause: unknown) =>
        dispatch({ kind: "refused", ...refusalOf(cause) })
      )
      .finally(() => {
        // X's code is spent: a reload goes on from what the tab kept.
        if (search)
          window.history.replaceState(null, "", window.location.pathname);
      });
  }, []);

  // Settings' stop is asked for its challenge ahead, as the stop page asks
  // for its own: Safari opens a passkey prompt only while the press counts
  // as the member's tap. Each one works once, so a new one after each try.
  useEffect(() => {
    if (!offerStop || stopAhead.current) return;
    let active = true;
    stopOptionsAhead()
      .then((options) => {
        if (active) stopAhead.current = { options, at: Date.now() };
      })
      .catch(() => {
        // The press asks again.
      });
    return () => {
      active = false;
    };
  }, [offerStop]);

  // The clock for "a new code", while the code's step is shown.
  const onCode =
    page.screen.at === "step" && page.screen.step.step === "recovery_code";
  useEffect(() => {
    if (!onCode) return;
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 1_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [onCode]);

  const shownPage: SignInPage = supported
    ? page
    : { ...page, screen: { at: "unsupported" } };
  const view = signInView(shownPage, { now, host });

  /** Runs a press's work; a refusal is shown, and Bench asked again where it says so. */
  async function run(busy: SignInBusy, work: () => Promise<void>) {
    if (inFlight.current) return;
    inFlight.current = true;
    dispatch({ kind: "busy", busy });
    try {
      await work();
    } catch (cause) {
      const refusal = refusalOf(cause);
      dispatch({ kind: "refused", ...refusal });
      if (refusalOutcome(refusal.code) === "refresh") {
        try {
          dispatch({ kind: "refreshed", step: await resumeSignIn() });
        } catch (again) {
          dispatch({ kind: "refused", ...refusalOf(again) });
        }
      }
    } finally {
      inFlight.current = false;
    }
  }

  /** Bench opened the session: stored here, then on, unless a replacement waits to be shown. */
  async function signedIn(answer: SignedIn) {
    const returnTo = await completeSignIn(answer);
    dispatch({ kind: "signed_in", signedIn: answer, returnTo });
    if (!answer.replacement) window.location.replace(returnTo);
  }

  /** Leaves the page; no step of this tab is left behind. */
  async function leave(to: string) {
    await abandonSignIn();
    window.location.replace(to);
  }

  function press(action: SignInAction) {
    const screen = page.screen;
    const step = screen.at === "step" ? screen.step : null;
    switch (action) {
      case "approve":
        if (step?.step === "passkey") {
          const options = step.options;
          void run("passkey", async () =>
            signedIn(await signInWithPasskey(options))
          );
        }
        return;
      case "create":
        if (step?.step === "create") {
          const options = step.options;
          void run("create", async () =>
            signedIn(await createFirstPasskey(options))
          );
        }
        return;
      case "create_recovery":
        if (step?.step === "recovery_passkey") {
          const options = step.options;
          void run("create", async () =>
            dispatch({
              kind: "requested",
              requested: await createRecoveryPasskey(options),
            })
          );
        }
        return;
      case "lost":
        dispatch({ kind: "lost" });
        return;
      case "back":
        dispatch({ kind: "back" });
        return;
      case "send_code":
      case "resend_code":
        void run("send_code", async () =>
          dispatch({ kind: "step", step: await requestRecoveryCode() })
        );
        return;
      case "confirm_code": {
        const digits = emailCodeOf(code);
        if (digits === null) {
          dispatch({
            kind: "refused",
            code: "code_wrong",
            message: "Enter the six digits from the mail.",
          });
          return;
        }
        void run("confirm_code", async () => {
          const next = await confirmRecoveryCode(digits);
          setCode("");
          dispatch({ kind: "step", step: next });
        });
        return;
      }
      case "stop":
        // Signed in by now: Settings' stop, here, with one of the member's
        // passkeys. Its prompt opens straight from the press.
        if (inFlight.current) return;
        inFlight.current = true;
        dispatch({ kind: "stopping" });
        {
          const prepared = freshStopOptions(stopAhead.current, Date.now());
          stopAhead.current = null;
          void stopWaitingReplacement({}, prepared)
            .then(() => {
              // A reload shows nothing more to stop.
              forgetSignIn();
              dispatch({ kind: "stopped" });
            })
            .catch((cause: unknown) =>
              dispatch({
                kind: "stop_refused",
                message: passkeySettingsMessage(cause, "stop"),
              })
            )
            .finally(() => {
              inFlight.current = false;
            });
        }
        return;
      case "continue":
        forgetSignIn();
        window.location.replace(page.returnTo);
        return;
      case "retry":
        dispatch({ kind: "retrying" });
        resumeSignIn()
          .then((next) => dispatch({ kind: "step", step: next }))
          .catch((cause: unknown) =>
            dispatch({ kind: "refused", ...refusalOf(cause) })
          );
        return;
      case "restart":
        dispatch({ kind: "retrying" });
        // Leaves for X; only a failure to get there comes back here.
        restartSignIn(page.returnTo).catch((cause: unknown) =>
          dispatch({ kind: "refused", ...refusalOf(cause) })
        );
        return;
      case "home":
        void leave("/");
        return;
    }
  }

  return (
    <SignInCard
      view={view}
      code={code}
      codeDisabled={page.screen.at === "step" && page.screen.busy !== null}
      onCode={setCode}
      onPress={press}
    />
  );
}

/**
 * The card for `view`, as signInView says it: the text, a waiting
 * replacement's notice, the code's field, the buttons. Presses go to
 * `onPress`.
 */
export function SignInCard({
  view,
  code,
  codeDisabled,
  onCode,
  onPress,
}: {
  view: SignInView;
  code: string;
  codeDisabled: boolean;
  onCode: (code: string) => void;
  onPress: (action: SignInAction) => void;
}) {
  function submit(event: FormEvent) {
    event.preventDefault();
    if (view.primary && !view.primary.disabled) onPress(view.primary.action);
  }

  const buttonOf = (button: SignInButton, primary: boolean) => (
    <button
      key={button.action}
      type={primary && view.codeField ? "submit" : "button"}
      className={
        primary
          ? STEP_PRIMARY
          : button.action === "lost"
            ? STEP_ACCENT
            : STEP_SECONDARY
      }
      disabled={button.disabled}
      onClick={
        primary && view.codeField ? undefined : () => onPress(button.action)
      }
    >
      {button.label}
    </button>
  );

  return (
    <StepCard title={view.title}>
      {view.text.map((paragraph, index) => (
        <Paragraph key={index} paragraph={paragraph} />
      ))}
      {view.notice && (
        <p className={STEP_NOTICE} role="note">
          {view.notice}
        </p>
      )}
      {view.loading ? (
        <StepLoader />
      ) : (
        <form noValidate autoComplete="off" onSubmit={submit}>
          {view.codeField && (
            <input
              aria-label="The code from the mail"
              className="mx-auto mt-4 block w-full max-w-[14rem] rounded-2xl border border-rim bg-field px-4 py-2.5 text-center font-mono text-lg tracking-[0.3em] text-ink placeholder:text-ink35"
              inputMode="numeric"
              autoComplete="one-time-code"
              autoFocus
              maxLength={12}
              placeholder="123456"
              value={code}
              disabled={codeDisabled}
              onChange={(event) => onCode(event.target.value)}
            />
          )}
          {view.error && (
            <p
              className="mx-auto mt-4 max-w-xs text-xs leading-5 text-error"
              role="alert"
            >
              {view.error}
            </p>
          )}
          {view.note && !view.error && (
            <p
              className="mx-auto mt-4 max-w-xs text-xs leading-5 text-brand-text"
              role="status"
            >
              {view.note}
            </p>
          )}
          {view.primary && (
            <div className="mt-5 flex justify-center">
              {buttonOf(view.primary, true)}
            </div>
          )}
          {view.secondary.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center justify-center gap-x-2 gap-y-1">
              {view.secondary.map((button) => buttonOf(button, false))}
            </div>
          )}
        </form>
      )}
    </StepCard>
  );
}
