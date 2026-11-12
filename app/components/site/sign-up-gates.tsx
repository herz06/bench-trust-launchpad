"use client";

import { useEffect, useReducer, useState, type FormEvent } from "react";
import {
  acceptTerms,
  confirmEmail,
  fetchOnboarding,
  OnboardingRequestError,
  saveSignUp,
} from "@/app/lib/onboarding/client";
import {
  BENCH_HANDLE_RULE,
  benchHandleOf,
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
  isReservedBenchHandle,
} from "@/app/lib/onboarding/rules";
import {
  justSentOnForm,
  SETUP_START,
  setupAfter,
  setupStep,
  waitingCodeOf,
} from "@/app/lib/onboarding/setup";
import {
  TERMS,
  TERMS_ARE_A_DRAFT,
  TERMS_VERSION,
} from "@/app/lib/onboarding/terms";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { Modal } from "./bench-ui";

/** What a failed request is told as: Bench's own sentence, or a general one. */
const sentenceOf = (cause: unknown, fallback: string) =>
  cause instanceof OnboardingRequestError ? cause.message : fallback;

/**
 * The terms, in front of every page until the member has accepted them as
 * they stand now (docs/creator-withdrawal-model.md, Token creation, rule 3:
 * signing up is the consent). Accepting is stored on the server, per
 * version of the text. It can't be closed: whoever doesn't accept signs out.
 */
function TermsGate() {
  const { refresh, signOut } = useSession();
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function accept() {
    if (!checked || busy) return;
    setBusy(true);
    setError("");
    try {
      await acceptTerms(TERMS_VERSION);
      await refresh();
    } catch (cause) {
      // The text has changed since this page was loaded: show the new one.
      if (
        cause instanceof OnboardingRequestError &&
        cause.code === "terms_changed"
      ) {
        window.location.reload();
        return;
      }
      setError(sentenceOf(cause, "Could not save that. Try again."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => {}} blocking wide title="Terms of Service">
      {TERMS_ARE_A_DRAFT && (
        <p>
          A short draft, until Bench&apos;s terms are final. You will be asked
          again when they are.
        </p>
      )}
      <div
        className="h-56 overflow-y-auto rounded-2xl border border-[#002B2F]/8 bg-[#E7F0EF] px-4 py-3 text-xs leading-5 text-[#002B2F]/70"
        tabIndex={0}
      >
        {TERMS.map((section, index) => (
          <div key={section.heading} className={index === 0 ? "" : "mt-3"}>
            <b className="block text-[#002B2F]">{section.heading}</b>
            {section.text}
          </div>
        ))}
      </div>
      <label className="flex cursor-pointer items-start gap-3 rounded-2xl border border-[#002B2F]/10 bg-[#F3F8F7] p-4 text-sm leading-5">
        <input
          type="checkbox"
          checked={checked}
          onChange={(event) => setChecked(event.target.checked)}
          className="mt-0.5 h-4 w-4 shrink-0 accent-[#008B7F]"
        />
        <span>I have read and agree to the Terms of Service</span>
      </label>
      {error && (
        <p className="err" role="alert">
          {error}
        </p>
      )}
      <div className="modal-acts">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => void signOut()}
        >
          Sign out
        </button>
        <button
          type="button"
          className="btn primary"
          disabled={!checked || busy}
          onClick={() => void accept()}
        >
          {busy ? "Saving…" : "Accept and continue"}
        </button>
      </div>
    </Modal>
  );
}

/** The code of a refusal as the dialog's steps go by it (app/lib/onboarding/setup.ts). */
const codeOf = (cause: unknown) =>
  cause instanceof OnboardingRequestError ? cause.code : "request_failed";

/**
 * The step after the terms (docs/README__Bench.md, Signing Up): a Bench
 * handle, a name and an email address, which is confirmed with a six-digit
 * code sent to it. No passkey is asked for. It can't be closed: whoever
 * doesn't finish signs out, and finds it again at the next sign-in, with
 * what was saved so far.
 *
 * The code's step shows what Bench holds, never what stands in the form
 * (app/lib/onboarding/setup.ts): the code confirms the handle Bench saved,
 * and a handle can't be changed afterwards.
 */
function AccountSetupGate({ me }: { me: MePayload }) {
  const { refresh, signOut } = useSession();
  const [dialog, dispatch] = useReducer(setupAfter, SETUP_START);
  const step = setupStep(dialog);
  const waiting = dialog.waiting;
  const [handle, setHandle] = useState(me.benchHandle ?? me.xHandle);
  const [name, setName] = useState(me.name ?? "");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);

  // A code that is still waited for (the page was loaded again meanwhile):
  // the dialog goes on where it was.
  useEffect(() => {
    let active = true;
    fetchOnboarding()
      .then((state) => {
        if (active) dispatch({ kind: "loaded", state });
      })
      .catch(() => {
        // The form works without it: it starts from what the page knows.
      });
    return () => {
      active = false;
    };
  }, []);

  /** The member has finished, or has to accept new terms first: the page behind this dialog knows after it has asked. */
  async function standsElsewhere(cause: unknown) {
    const refused = codeOf(cause);
    if (refused !== "already_set_up" && refused !== "terms_not_accepted")
      return;
    await refresh().catch(() => {});
  }

  /**
   * Sends a form to Bench, which saves the handle and the name and mails a
   * code. `again` says it is the form Bench already holds, sent for a new
   * code from the code's own step.
   */
  async function save(
    fields: { benchHandle: string; name: string; email: string },
    again: boolean
  ) {
    setPending(true);
    setError("");
    setNote("");
    try {
      const state = await saveSignUp(fields);
      dispatch({ kind: "saved", state });
      setCode("");
      if (waitingCodeOf(state) === null)
        setError("No code is waiting. Send the form again.");
      else if (again) setNote("A new code is on its way.");
    } catch (cause) {
      dispatch({ kind: "save_refused", code: codeOf(cause) });
      setError(
        // On the form: what was typed since the last code was not saved.
        cause instanceof OnboardingRequestError &&
          cause.code === "code_just_sent" &&
          !again
          ? justSentOnForm(cause.retryAfterSeconds)
          : sentenceOf(cause, "Could not save that. Try again.")
      );
      await standsElsewhere(cause);
    } finally {
      setPending(false);
    }
  }

  /** The form as it stands: checked here with the server's own rules, then sent. */
  function sendForm() {
    const benchHandle = benchHandleOf(handle);
    const displayName = displayNameOf(name);
    const address = emailOf(email);
    // The sentences Bench's server would answer with: said before it is asked.
    if (benchHandle === null) {
      setError(`${BENCH_HANDLE_RULE}.`);
      return;
    }
    if (isReservedBenchHandle(benchHandle)) {
      setError("That handle is taken. Choose another.");
      return;
    }
    if (displayName === null) {
      setError(`${DISPLAY_NAME_RULE}.`);
      return;
    }
    if (address === null) {
      setError(`${EMAIL_RULE}.`);
      return;
    }
    void save({ benchHandle, name: displayName, email: address }, false);
  }

  /** "Send a new code": to the address Bench holds, for the handle it holds. Never the form's. */
  function sendAgain() {
    const benchHandle = waiting?.benchHandle
      ? benchHandleOf(waiting.benchHandle)
      : null;
    const displayName = waiting?.name ? displayNameOf(waiting.name) : null;
    const address = waiting ? emailOf(waiting.sentTo) : null;
    if (benchHandle === null || displayName === null || address === null) {
      // Bench holds no whole form to send again: the member fills it in.
      toForm();
      setError("Fill in the form again to get a new code.");
      return;
    }
    void save({ benchHandle, name: displayName, email: address }, true);
  }

  /** "use another address": back to the form, which starts from the address the code went to. */
  function toForm() {
    if (email.trim() === "" && waiting) setEmail(waiting.sentTo);
    dispatch({ kind: "edit" });
    setError("");
    setNote("");
  }

  async function confirm() {
    const digits = emailCodeOf(code);
    if (digits === null) {
      setError("Enter the six digits from the mail.");
      return;
    }
    setPending(true);
    setError("");
    setNote("");
    try {
      await confirmEmail(digits);
    } catch (cause) {
      // An address that is another member's: only whoever reads its mail
      // gets to know. They choose another.
      dispatch({ kind: "confirm_refused", code: codeOf(cause) });
      if (codeOf(cause) === "email_taken" || codeOf(cause) === "no_code")
        setCode("");
      setError(sentenceOf(cause, "Could not confirm that. Try again."));
      await standsElsewhere(cause);
      setPending(false);
      return;
    }
    // The member has finished: the page behind this dialog is theirs now.
    try {
      await refresh();
    } catch {
      // Confirmed all the same: the page finds out when it asks next.
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    if (step === "profile") sendForm();
    else void confirm();
  }

  return (
    <Modal open onClose={() => {}} blocking title="Set up your account">
      {step === "profile" || !waiting ? (
        <p>
          Signed in with X. Choose your Bench handle and add an email address:
          we send a code to confirm it.
        </p>
      ) : (
        <p>
          Enter the six-digit code we sent to {waiting.sentTo}. It expires in 10
          minutes.
          {waiting.benchHandle &&
            ` It confirms your Bench handle @${waiting.benchHandle}, which can't be changed afterwards.`}
        </p>
      )}
      <form
        style={{ display: "flex", flexDirection: "column", gap: 12 }}
        autoComplete="off"
        noValidate
        onSubmit={submit}
      >
        {step === "profile" ? (
          <>
            <label className="si-f">
              <span>Bench handle</span>
              <span className="si-user">
                <span>@</span>
                <input
                  maxLength={21}
                  value={handle}
                  placeholder="handle"
                  onChange={(event) => setHandle(event.target.value)}
                />
              </span>
            </label>
            <label className="si-f">
              <span>Name</span>
              <span className="si-user">
                <input
                  maxLength={50}
                  value={name}
                  placeholder="Your full name"
                  onChange={(event) => setName(event.target.value)}
                />
              </span>
            </label>
            <label className="si-f">
              <span>Email</span>
              <span className="si-user">
                <input
                  type="email"
                  maxLength={100}
                  value={email}
                  placeholder="you@example.com"
                  onChange={(event) => setEmail(event.target.value)}
                />
              </span>
              <small>Used for notices, never shown to others.</small>
            </label>
            {waiting && (
              <small>
                A code is waiting at {waiting.sentTo}
                {waiting.benchHandle
                  ? `, for @${waiting.benchHandle}`
                  : ""}.{" "}
                <button
                  type="button"
                  className="colo-how"
                  disabled={pending}
                  onClick={() => {
                    dispatch({ kind: "enter_code" });
                    setError("");
                    setNote("");
                  }}
                >
                  Enter that code
                </button>
              </small>
            )}
          </>
        ) : (
          <label className="si-f">
            <span>Code</span>
            <span className="si-user">
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                maxLength={12}
                value={code}
                placeholder="123456"
                onChange={(event) => setCode(event.target.value)}
              />
            </span>
            <small>
              No mail?{" "}
              <button
                type="button"
                className="colo-how"
                disabled={pending}
                onClick={sendAgain}
              >
                Send a new code
              </button>{" "}
              or{" "}
              <button
                type="button"
                className="colo-how"
                disabled={pending}
                onClick={toForm}
              >
                use another address
              </button>
              .
            </small>
          </label>
        )}
        {note && !error && <p role="status">{note}</p>}
        {error && (
          <p className="err" role="alert">
            {error}
          </p>
        )}
        <div className="modal-acts">
          <button
            type="button"
            className="btn"
            disabled={pending}
            onClick={() => void signOut()}
          >
            Sign out
          </button>
          <button className="btn primary" type="submit" disabled={pending}>
            {pending ? "Saving…" : step === "profile" ? "Continue" : "Confirm"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/**
 * What stands between a new member and the pages: the terms, then the
 * account's setup. Both sit in front of every page, the trade box
 * included, and neither can be closed. A member who has done both sees
 * nothing of this.
 */
export function SignUpGates() {
  const { me } = useSession();
  if (!me) return null;
  // A key per member: nothing typed for one stays for another.
  if (!me.terms) return <TermsGate key={me.tokenNumber} />;
  if (!me.onboarded) return <AccountSetupGate key={me.tokenNumber} me={me} />;
  return null;
}
