"use client";

import { useEffect, useState, type FormEvent } from "react";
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
} from "@/app/lib/onboarding/rules";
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

/**
 * The step after the terms (docs/README__Bench.md, Signing Up): a Bench
 * handle, a name and an email address, which is confirmed with a six-digit
 * code sent to it. No passkey is asked for. It can't be closed: whoever
 * doesn't finish signs out, and finds it again at the next sign-in, with
 * what was saved so far.
 */
function AccountSetupGate({ me }: { me: MePayload }) {
  const { refresh, signOut } = useSession();
  const [step, setStep] = useState<"profile" | "code">("profile");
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
        if (!active || !state.pendingEmail) return;
        setEmail(state.pendingEmail);
        setStep("code");
      })
      .catch(() => {
        // The form works without it: it starts from what the page knows.
      });
    return () => {
      active = false;
    };
  }, []);

  /** Saves the handle and the name, and has a code sent. Leads to the code step. */
  async function sendCode() {
    const fields = {
      benchHandle: benchHandleOf(handle),
      name: displayNameOf(name),
      email: emailOf(email),
    };
    // The sentences Bench's server would answer with: said before it is asked.
    if (fields.benchHandle === null) {
      setError(`${BENCH_HANDLE_RULE}.`);
      return;
    }
    if (fields.name === null) {
      setError(`${DISPLAY_NAME_RULE}.`);
      return;
    }
    if (fields.email === null) {
      setError(`${EMAIL_RULE}.`);
      return;
    }
    setPending(true);
    setError("");
    setNote("");
    try {
      await saveSignUp({
        benchHandle: fields.benchHandle,
        name: fields.name,
        email: fields.email,
      });
      setCode("");
      // Asked for again from the code's own step: say that another is coming.
      setNote(step === "code" ? "A new code is on its way." : "");
      setStep("code");
    } catch (cause) {
      // A code went out less than a minute ago: it is the one to enter.
      if (
        cause instanceof OnboardingRequestError &&
        cause.code === "code_just_sent"
      )
        setStep("code");
      setError(sentenceOf(cause, "Could not save that. Try again."));
    } finally {
      setPending(false);
    }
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
      // The member has finished: the page behind this dialog is theirs now.
      await refresh();
    } catch (cause) {
      // The address is another member's: only whoever reads its mail gets
      // to know. They choose another.
      if (
        cause instanceof OnboardingRequestError &&
        (cause.code === "email_taken" || cause.code === "no_code")
      ) {
        setStep("profile");
        setCode("");
      }
      setError(sentenceOf(cause, "Could not confirm that. Try again."));
    } finally {
      setPending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    void (step === "profile" ? sendCode() : confirm());
  }

  return (
    <Modal open onClose={() => {}} blocking title="Set up your account">
      {step === "profile" ? (
        <p>
          Signed in with X. Choose your Bench handle and add an email address:
          we send a code to confirm it.
        </p>
      ) : (
        <p>
          Enter the six-digit code we sent to {email}. It expires in 10 minutes.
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
                onClick={() => void sendCode()}
              >
                Send a new code
              </button>{" "}
              or{" "}
              <button
                type="button"
                className="colo-how"
                disabled={pending}
                onClick={() => {
                  setStep("profile");
                  setError("");
                  setNote("");
                }}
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
