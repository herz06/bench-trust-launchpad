"use client";

import { address } from "@solana/kit";
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import {
  BENCH_HANDLE_RULE,
  benchHandleOf,
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailOf,
  isReservedBenchHandle,
} from "@/app/lib/onboarding/rules";
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import {
  noteTermsAccepted,
  subscribeTermsNote,
  termsAcceptedHere,
} from "@/app/lib/onboarding/visitor-terms";
import { setBotCheckToken } from "@/app/lib/passkeys/bot-check-token";
import {
  passkeysAvailable,
  type CreatedPasskey,
} from "@/app/lib/passkeys/browser";
import {
  pullKeyFollowUp,
  pullKeyFollowUpText,
  type PullKeyFollowUp,
} from "@/app/lib/passkeys/pull-key-follow-up";
import { takeReplaceIntent } from "@/app/lib/passkeys/replace-intent";
import {
  browserPasskeyNote,
  fetchPasskeyList,
  stopOptionsAhead,
  stopWaitingReplacement,
} from "@/app/lib/passkeys/settings-client";
import {
  localFormats,
  passkeySettingsMessage,
  signInPart,
} from "@/app/lib/passkeys/settings-panel";
import {
  fromX,
  RECOVERY_CODE_HINT,
  recoveryCodeOf,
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
import {
  turnstileSiteKey,
  turnstileToken,
} from "@/app/lib/passkeys/turnstile-widget";
import { createPullChainReader, readPullKeysState } from "@/app/lib/pull/chain";
import {
  fetchPasskeyConfig,
  startReplacement,
  type PasskeyConfig,
} from "@/app/lib/pull-keys/client";
import {
  passkeyErrorMessage,
  passkeyMayBeRetried,
  runPasskeyAction,
} from "@/app/lib/pull-keys/errors";
import { existingPasskey, knownPasskeysOf } from "@/app/lib/pull-keys/panel";
import { fetchMe } from "@/app/lib/session/client";
import { freshStopOptions } from "@/app/lib/passkeys/stop-page";
import type { AssertionOptionsJSON, SignedIn } from "@/app/lib/passkeys/wire";
import {
  abandonSignIn,
  completeSignIn,
  confirmRecoveryCode,
  createFirstPasskey,
  createRecoveryPasskey,
  finishFirstPasskey,
  forgetSignIn,
  makeFirstPasskey,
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
import { useTransactionPopup } from "./transaction-popup-provider";

const subscribe = () => () => {};

/**
 * What the sign-up's form holds, kept in this tab only (sessionStorage) while
 * it is open: X's step lasts about 4 minutes, and whoever runs past it signs
 * in with X again and finds what they typed. Gone once the sign-up is sent
 * or left.
 */
const SIGN_UP_FORM_KEY = "bench-sign-up-form";
type TypedForm = { handle: string; name: string; email: string };
function readTypedForm(): TypedForm | null {
  try {
    const raw = window.sessionStorage.getItem(SIGN_UP_FORM_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<TypedForm>;
    return typeof parsed.handle === "string" &&
      typeof parsed.name === "string" &&
      typeof parsed.email === "string"
      ? { handle: parsed.handle, name: parsed.name, email: parsed.email }
      : null;
  } catch {
    return null;
  }
}
function keepTypedForm(form: TypedForm | null) {
  try {
    if (form)
      window.sessionStorage.setItem(SIGN_UP_FORM_KEY, JSON.stringify(form));
    else window.sessionStorage.removeItem(SIGN_UP_FORM_KEY);
  } catch {
    // A browser that keeps nothing: the form starts from Bench's again.
  }
}

const termsHere = () => termsAcceptedHere(TERMS_VERSION);
// No line on the server's page: the browser says once it runs.
const termsOnServer = () => true;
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

/** What the end of a sign-in with a new passkey needs to offer the pull key's replacement. */
type PullKeyOffer = {
  followUp: Extract<PullKeyFollowUp, { kind: "start" }>;
  config: PasskeyConfig;
  wallet: string;
};

/** How long the end of a sign-in looks at the pull key before it goes on: Settings and My Token offer it too. */
const PULL_KEY_LOOK_MS = 10_000;

/**
 * Whether the signed-in owner's pull key must follow their new passkey
 * (pull-key-follow-up.ts), read from Bench (the member, their passkey) and
 * the chain (their wallet's keys). null for nothing to offer, or what
 * couldn't be read in time.
 */
async function lookAtPullKey(): Promise<PullKeyOffer | null> {
  const look = async (): Promise<PullKeyOffer | null> => {
    const me = await fetchMe();
    if (!me?.network || !me.wallet) return null;
    const [list, config] = await Promise.all([
      fetchPasskeyList(),
      fetchPasskeyConfig(),
    ]);
    const passkey =
      signInPart(list, browserPasskeyNote.known(), null).rows[0] ?? null;
    const state = await readPullKeysState(
      createPullChainReader(config.rpcUrl),
      config.programId,
      address(me.wallet)
    );
    const followUp = pullKeyFollowUp(state, passkey, Date.now());
    return followUp.kind === "start"
      ? { followUp, config, wallet: me.wallet }
      : null;
  };
  try {
    return await Promise.race([
      look(),
      new Promise<null>((resolve) =>
        window.setTimeout(() => resolve(null), PULL_KEY_LOOK_MS)
      ),
    ]);
  } catch {
    return null;
  }
}

/**
 * The sign-in's steps after X (app/lib/passkeys/sign-in-steps.ts says what
 * each shows): the passkey, a first passkey, a new passkey's code and its
 * replacement, a waiting replacement after signing in, and, after a sign-in
 * with a new passkey, its pull key's replacement. X sends the member to the
 * callback page, which draws this.
 *
 * - **The bot check** (Cloudflare Turnstile; the verification round's
 *   R-H-01): where the address carries X's answer, the widget runs first,
 *   in the box under the card, and its token goes with X's answer to Bench
 *   (bot-check-token.ts).
 * - **"Replace my passkey"** from Settings comes here after X, and the
 *   passkey's step opens on the replacement (replace-intent.ts).
 *
 * A passkey prompt opens straight from the press, with nothing awaited
 * before it: Safari opens one only while the press counts as the
 * member's own. The X code in the address is spent on the first load, so
 * it is taken out of the address; a reload goes on with the step the tab
 * kept.
 */
export function SignInStepsView() {
  const [page, dispatch] = useReducer(signInAfter, SIGN_IN_START);
  const popup = useTransactionPopup();
  const botBox = useRef<HTMLDivElement | null>(null);
  const pullKeyOffer = useRef<PullKeyOffer | null>(null);
  const [code, setCode] = useState("");
  // The sign-up's form (a first passkey's step for a member who hasn't
  // finished signing up), and the passkey its line made, which goes with it.
  const [handle, setHandle] = useState("");
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const created = useRef<CreatedPasskey | null>(null);
  const acceptedHere = useSyncExternalStore(
    subscribeTermsNote,
    termsHere,
    termsOnServer
  );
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
    const replace = takeReplaceIntent();
    (async () => {
      // X's answer goes to Bench with the bot check's token (R-H-01).
      if (fromX(search)) {
        const siteKey = await turnstileSiteKey();
        if (siteKey && botBox.current)
          setBotCheckToken(await turnstileToken(botBox.current, siteKey));
      }
      return openSignIn(search);
    })()
      .then((opening) => {
        if (opening.kind === "step") {
          // The sign-up's form starts with what this tab kept of it (a
          // sign-in with X again), else what Bench holds or the X account's.
          if (opening.step.step === "create" && opening.step.signUp) {
            const typed = readTypedForm();
            setHandle(typed?.handle ?? opening.step.signUp.benchHandle);
            setName(typed?.name ?? opening.step.signUp.name);
            setEmail(typed?.email ?? "");
          }
          // A phase-1 member's email starts empty, or with what they typed
          // in this tab: never with the address on file (T-02-1-V1).
          if (opening.step.step === "create" && opening.step.emailToConfirm)
            setEmail(readTypedForm()?.email ?? "");
          dispatch({
            kind: "opened",
            step: opening.step,
            returnTo: opening.returnTo,
            replace,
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
  const view = signInView(shownPage, {
    now,
    host,
    termsAcceptedHere: acceptedHere,
  });
  // What the sign-up's form holds, kept in this tab while it is shown.
  const onSignUpForm = view.signUpForm !== null;
  useEffect(() => {
    if (onSignUpForm) keepTypedForm({ handle, name, email });
  }, [onSignUpForm, handle, name, email]);
  // A passkey that can't go with the form any more (a new step, or one
  // Bench refused) is dropped: the line is done anew.
  const passkeyReady = page.screen.at === "step" && page.screen.passkeyReady;
  useEffect(() => {
    if (!passkeyReady) created.current = null;
  }, [passkeyReady]);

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

  /**
   * Bench opened the session: stored here, then on, unless a replacement
   * waits to be shown, or the passkey that signed in replaced the one
   * before and the owner's pull key is looked at first.
   */
  async function signedIn(answer: SignedIn) {
    const returnTo = await completeSignIn(answer);
    dispatch({ kind: "signed_in", signedIn: answer, returnTo });
    if (answer.replacement) return;
    if (answer.replaced) {
      await followPullKey(returnTo);
      return;
    }
    window.location.replace(returnTo);
  }

  /**
   * After a sign-in with a new passkey: the owner's pull key, if it isn't
   * that passkey, is offered to follow it (pull-key-follow-up.ts); never
   * started without a press. Nothing to offer, or nothing read in time, and
   * the page goes on: Settings and My Token offer it too.
   */
  async function followPullKey(returnTo: string) {
    dispatch({ kind: "pull_key_checking" });
    const offer = await lookAtPullKey();
    pullKeyOffer.current = offer;
    if (!offer) {
      forgetSignIn();
      window.location.replace(returnTo);
      return;
    }
    dispatch({
      kind: "pull_key_offer",
      text:
        pullKeyFollowUpText(offer.followUp, (seconds) =>
          localFormats.moment(new Date(seconds * 1000).toISOString())
        ) ?? "",
    });
  }

  /** Leaves the page; no step of this tab is left behind, nor the sign-up's form. */
  async function leave(to: string) {
    keepTypedForm(null);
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
      case "make_passkey":
        // The sign-up's passkey line: the prompt straight from the press, nothing sent.
        if (step?.step === "create") {
          const options = step.options;
          void run("create", async () => {
            created.current = await makeFirstPasskey(options);
            dispatch({ kind: "passkey_made" });
          });
        }
        return;
      case "sign_up": {
        if (step?.step !== "create" || screen.at !== "step") return;
        // A phase-1 member's form: the address they typed goes with the
        // passkey, which approves it; its code is confirmed once signed in
        // (sign-up-gates.tsx).
        if (!step.signUp) {
          const typed = emailOf(email);
          if (step.emailToConfirm && typed === null) {
            dispatch({
              kind: "refused",
              code: "sign_up_refused",
              message: `${EMAIL_RULE}.`,
            });
            return;
          }
          const made = created.current;
          if (!screen.passkeyReady || made === null) {
            dispatch({
              kind: "refused",
              code: "passkey_needed",
              message: "Set up your passkey first.",
            });
            return;
          }
          void run("sign_up", async () => {
            const answer = await finishFirstPasskey(
              made,
              step.emailToConfirm && typed !== null ? { email: typed } : {}
            );
            keepTypedForm(null);
            await signedIn(answer);
          });
          return;
        }
        // The rules Bench's server checks too, said before it is asked.
        const benchHandle = benchHandleOf(handle);
        const displayName = displayNameOf(name);
        const address = emailOf(email);
        const refuse = (message: string) =>
          dispatch({ kind: "refused", code: "sign_up_refused", message });
        if (benchHandle === null) return refuse(`${BENCH_HANDLE_RULE}.`);
        if (isReservedBenchHandle(benchHandle))
          return refuse("That handle is taken. Choose another.");
        if (displayName === null) return refuse(`${DISPLAY_NAME_RULE}.`);
        if (address === null) return refuse(`${EMAIL_RULE}.`);
        // The passkey can't be skipped (the user, 2026-11-30).
        const passkey = created.current;
        if (!screen.passkeyReady || passkey === null) {
          dispatch({
            kind: "refused",
            code: "passkey_needed",
            message: "Set up your passkey first.",
          });
          return;
        }
        void run("sign_up", async () => {
          const answer = await finishFirstPasskey(passkey, {
            signUp: {
              termsVersion: TERMS_VERSION,
              benchHandle,
              name: displayName,
              email: address,
            },
          });
          // Accepted with the sign-up: the welcome needn't come again here.
          noteTermsAccepted(TERMS_VERSION);
          keepTypedForm(null);
          await signedIn(answer);
        });
        return;
      }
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
        const digits = recoveryCodeOf(code);
        if (digits === null) {
          dispatch({
            kind: "refused",
            code: "code_wrong",
            message: RECOVERY_CODE_HINT,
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
        // A new passkey's pull key is looked at once, after its notice.
        if (
          screen.at === "signed_in" &&
          screen.replaced &&
          screen.pullKey === null
        ) {
          void followPullKey(page.returnTo);
          return;
        }
        forgetSignIn();
        window.location.replace(page.returnTo);
        return;
      case "start_pull_key": {
        const offer = pullKeyOffer.current;
        if (!offer || inFlight.current) return;
        inFlight.current = true;
        dispatch({ kind: "pull_key_starting" });
        const { followUp, config, wallet } = offer;
        popup
          .run({
            label: "Make your passkey approve pulls",
            run: (reached) =>
              runPasskeyAction(
                "replace",
                async (onStage) =>
                  startReplacement(
                    {
                      config,
                      wallet: address(wallet),
                      // The keys as the chain has them this moment: the approval names their counter.
                      state: await readPullKeysState(
                        createPullChainReader(config.rpcUrl),
                        config.programId,
                        address(wallet)
                      ),
                      knownPasskeys: knownPasskeysOf([followUp.passkey]),
                      existing: existingPasskey(followUp.passkey),
                    },
                    { onStage }
                  ),
                reached
              ),
            explain: passkeyErrorMessage,
            mayRetry: passkeyMayBeRetried,
          })
          .then(
            () => dispatch({ kind: "pull_key_started" }),
            (cause: unknown) =>
              dispatch({
                kind: "pull_key_refused",
                message: passkeyErrorMessage(cause),
              })
          )
          .finally(() => {
            inFlight.current = false;
          });
        return;
      }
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
    <>
      <SignInCard
        view={view}
        code={code}
        codeDisabled={page.screen.at === "step" && page.screen.busy !== null}
        onCode={setCode}
        form={{
          handle,
          name,
          email,
          onHandle: setHandle,
          onName: setName,
          onEmail: setEmail,
        }}
        onPress={press}
      />
      {/* Cloudflare Turnstile's widget: it shows itself only when it needs the member. */}
      <div ref={botBox} className="mt-4 flex justify-center" />
    </>
  );
}

/** The sign-up form's fields, held by the page. */
export type SignUpFormFields = {
  handle: string;
  name: string;
  email: string;
  onHandle: (value: string) => void;
  onName: (value: string) => void;
  onEmail: (value: string) => void;
};

/** The passkey's line of a first passkey's form: it can't be skipped (Continue says so). */
function PasskeyLine({
  form,
  onPress,
}: {
  form: NonNullable<SignInView["signUpForm"]>;
  onPress: (action: SignInAction) => void;
}) {
  return (
    <div className="si-f">
      <span>Passkey</span>
      {form.passkeyReady ? (
        <span className="si-user si-key-ready" role="status">
          ✓ Passkey created on this device
        </span>
      ) : (
        <button
          type="button"
          className="si-key"
          disabled={form.disabled}
          onClick={() => onPress("make_passkey")}
        >
          {form.passkeyBusy ? "Creating your passkey…" : "Create passkey"}
        </button>
      )}
      <small>
        Face ID, Touch ID or Windows Hello. Bench asks for it each time you sign
        in on a new browser.
      </small>
    </div>
  );
}

/**
 * The sign-up's form on a first passkey's step (since 2026-11-30): the
 * Bench handle, the name, the email, and the passkey as its last line,
 * which can't be skipped. Its button opens the prompt; the passkey goes to
 * Bench with the form, on Continue.
 */
function SignUpFormLines({
  form,
  fields,
  onPress,
}: {
  form: NonNullable<SignInView["signUpForm"]>;
  fields: SignUpFormFields;
  onPress: (action: SignInAction) => void;
}) {
  const emailLine = (
    <label className="si-f">
      <span>Email</span>
      <span className="si-user">
        <input
          type="email"
          maxLength={100}
          value={fields.email}
          placeholder="you@example.com"
          disabled={form.disabled}
          onChange={(event) => fields.onEmail(event.target.value)}
        />
      </span>
      <small>
        We send a code to confirm it. Used for notices and to replace a lost
        passkey, never shown to others.
      </small>
    </label>
  );
  // A phase-1 member's form: the email they type, and the passkey's line.
  if (form.emailOnly)
    return (
      <div className="mt-5 flex flex-col gap-3 text-left">
        {emailLine}
        <PasskeyLine form={form} onPress={onPress} />
      </div>
    );
  return (
    <div className="mt-5 flex flex-col gap-3 text-left">
      <label className="si-f">
        <span>Bench handle</span>
        <span className="si-user">
          <span>@</span>
          <input
            maxLength={21}
            value={fields.handle}
            placeholder="handle"
            disabled={form.disabled}
            onChange={(event) => fields.onHandle(event.target.value)}
          />
        </span>
      </label>
      <label className="si-f">
        <span>Name</span>
        <span className="si-user">
          <input
            maxLength={50}
            value={fields.name}
            placeholder="Your full name"
            disabled={form.disabled}
            onChange={(event) => fields.onName(event.target.value)}
          />
        </span>
      </label>
      {emailLine}
      <PasskeyLine form={form} onPress={onPress} />
      {form.termsLine && (
        <p className="si-terms-line">
          By continuing, you accept the{" "}
          <a href="/terms" target="_blank" rel="noopener">
            terms of service
          </a>
          .
        </p>
      )}
    </div>
  );
}

/**
 * The card for `view`, as signInView says it: the text, a waiting
 * replacement's notice, the code's field, the sign-up's form, the buttons.
 * Presses go to `onPress`.
 */
export function SignInCard({
  view,
  code,
  codeDisabled,
  onCode,
  form,
  onPress,
}: {
  view: SignInView;
  code: string;
  codeDisabled: boolean;
  onCode: (code: string) => void;
  /** The sign-up form's fields, where the page has the form. */
  form?: SignUpFormFields;
  onPress: (action: SignInAction) => void;
}) {
  // Enter in a field sends the form the card shows.
  const submits = view.codeField || view.signUpForm !== null;
  function submit(event: FormEvent) {
    event.preventDefault();
    if (view.primary && !view.primary.disabled) onPress(view.primary.action);
  }

  const buttonOf = (button: SignInButton, primary: boolean) => (
    <button
      key={button.action}
      type={primary && submits ? "submit" : "button"}
      className={
        primary
          ? STEP_PRIMARY
          : button.action === "lost"
            ? STEP_ACCENT
            : STEP_SECONDARY
      }
      disabled={button.disabled}
      onClick={primary && submits ? undefined : () => onPress(button.action)}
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
              maxLength={16}
              placeholder="12345678"
              value={code}
              disabled={codeDisabled}
              onChange={(event) => onCode(event.target.value)}
            />
          )}
          {view.signUpForm && form && (
            <SignUpFormLines
              form={view.signUpForm}
              fields={form}
              onPress={onPress}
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
