"use client";

import { usePathname } from "next/navigation";
import {
  useEffect,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type FormEvent,
} from "react";
import { Dialog } from "radix-ui";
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
import { TERMS_VERSION } from "@/app/lib/onboarding/terms";
import {
  noteTermsAccepted,
  subscribeTermsNote,
  termsAcceptedHere,
  termsStepOf,
} from "@/app/lib/onboarding/visitor-terms";
import {
  EMAIL_UNDO_PAGE,
  SIGN_IN_PAGE_PATH,
  STOP_PAGE,
} from "@/app/lib/passkeys/page-paths";
import {
  approveEmailChange,
  PasskeySettingsError,
} from "@/app/lib/passkeys/settings-client";
import { passkeySettingsMessage } from "@/app/lib/passkeys/settings-panel";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import {
  confirmEmailChange,
  confirmEmailOnFile,
  fetchAccountSettings,
  SettingsRequestError,
  startEmailChange,
} from "@/app/lib/settings/client";
import type { AccountSettings } from "@/app/lib/settings/types";
import { Modal } from "./bench-ui";
import { LogoImage } from "./shared";

/** What a failed request is told as: Bench's own sentence, or a general one. */
const sentenceOf = (cause: unknown, fallback: string) =>
  cause instanceof OnboardingRequestError
    ? cause.message
    : cause instanceof PasskeySettingsError
      ? passkeySettingsMessage(cause, "email")
      : fallback;

/**
 * The welcome that asks for the terms, as Meteora's does (decided
 * 2026-11-14): pressing Enter accepts them; they are on their own page
 * behind the link. It can't be closed by Escape or a click outside. `onLeave`
 * puts an X in its corner, the way out for a signed-in member (it signs them
 * out); a visitor's welcome has none.
 */
function WelcomeDialog({
  busy,
  error,
  onEnter,
  onLeave,
}: {
  busy: "accept" | "leave" | null;
  error: string;
  onEnter: () => void;
  onLeave?: () => void;
}) {
  const enterRef = useRef<HTMLButtonElement>(null);
  return (
    <Dialog.Root open>
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content
          className="modal welcome"
          // Enter has the focus, not the X: pressing the Enter key accepts
          // and never signs out.
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            enterRef.current?.focus();
          }}
          // Escape or a click outside does nothing.
          onEscapeKeyDown={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <div className="welcome-band">
            <LogoImage />
            {onLeave && (
              <button
                type="button"
                className="welcome-x"
                aria-label="Close and sign out"
                disabled={busy !== null}
                onClick={onLeave}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M4 4l8 8M12 4l-8 8" />
                </svg>
              </button>
            )}
          </div>
          <div className="welcome-body">
            <Dialog.Title asChild>
              <h2>Welcome to Bench</h2>
            </Dialog.Title>
            <Dialog.Description asChild>
              <p>
                By clicking Enter, you confirm that you understand and accept
                the{" "}
                <a href="/terms" target="_blank" rel="noopener">
                  terms of service
                </a>
                .
              </p>
            </Dialog.Description>
            {error && (
              <p className="err" role="alert">
                {error}
              </p>
            )}
            <button
              ref={enterRef}
              type="button"
              className="btn primary welcome-enter"
              disabled={busy !== null}
              onClick={onEnter}
            >
              {busy === "accept"
                ? "Saving…"
                : busy === "leave"
                  ? "Signing out…"
                  : "Enter"}
            </button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The terms before signing in (since 2026-11-30, UI round 10;
 * app/lib/onboarding/visitor-terms.ts): the welcome in front of every page
 * until this browser has accepted the terms as they stand now. Enter keeps
 * that here; it is recorded for the account once the visitor signs in
 * (RecordTerms). No X: the terms come before anything else.
 */
function VisitorTermsGate() {
  return (
    <WelcomeDialog
      busy={null}
      error=""
      onEnter={() => noteTermsAccepted(TERMS_VERSION)}
    />
  );
}

/** Reads `cause`: new terms since this page was loaded reload it, to show the new text. */
function reloadOnNewTerms(cause: unknown): boolean {
  if (
    cause instanceof OnboardingRequestError &&
    cause.code === "terms_changed"
  ) {
    window.location.reload();
    return true;
  }
  return false;
}

/**
 * The terms for a signed-in member whose account doesn't hold them as they
 * stand now, in a browser that didn't accept them before signing in (new
 * terms, or a browser that keeps nothing): the welcome, in front of every
 * page (docs/creator-withdrawal-model.md, Token creation, rule 3: signing up
 * is the consent). Accepting is stored on the server, per version of the
 * text, and noted in this browser too. The X in the corner is the way out:
 * it signs the member out.
 */
function TermsGate({ failure = "" }: { failure?: string }) {
  const { refresh, signOut } = useSession();
  const [busy, setBusy] = useState<"accept" | "leave" | null>(null);
  const [error, setError] = useState(failure);

  async function accept() {
    if (busy) return;
    setBusy("accept");
    setError("");
    try {
      await acceptTerms(TERMS_VERSION);
      noteTermsAccepted(TERMS_VERSION);
      await refresh();
    } catch (cause) {
      if (reloadOnNewTerms(cause)) return;
      setError(sentenceOf(cause, "Could not save that. Try again."));
    } finally {
      setBusy(null);
    }
  }

  async function leave() {
    if (busy) return;
    setBusy("leave");
    try {
      // Ends in a full page load.
      await signOut();
    } finally {
      setBusy(null);
    }
  }

  return (
    <WelcomeDialog
      busy={busy}
      error={error}
      onEnter={() => void accept()}
      onLeave={() => void leave()}
    />
  );
}

/**
 * A member who accepted the terms in this browser before signing in: the
 * page records that for their account, once, with nothing in front of the
 * page meanwhile. Should it fail, the welcome asks as after signing in
 * (TermsGate), with what went wrong.
 */
function RecordTerms() {
  const { refresh } = useSession();
  const [failure, setFailure] = useState<string | null>(null);
  const started = useRef(false);
  useEffect(() => {
    // Once per mount, also where development runs effects twice.
    if (started.current) return;
    started.current = true;
    acceptTerms(TERMS_VERSION)
      .then(() => refresh())
      .catch((cause: unknown) => {
        if (reloadOnNewTerms(cause)) return;
        setFailure(sentenceOf(cause, "Could not save that. Try again."));
      });
  }, [refresh]);
  return failure === null ? null : <TermsGate failure={failure} />;
}

/** The code of a refusal as the dialog's steps go by it (app/lib/onboarding/setup.ts). */
const codeOf = (cause: unknown) =>
  cause instanceof OnboardingRequestError ? cause.code : "request_failed";

/**
 * The step after the terms (docs/README__Bench.md, Signing Up): a Bench
 * handle, a name and an email address, which is confirmed with a six-digit
 * code sent to it. The passkey was made at sign-in, before this, and
 * approves the address before its code is sent, a new code too, as a change
 * of address in Settings is (the email is the way back to a lost passkey).
 * It can't be closed: whoever doesn't finish signs out, and finds it again
 * at the next sign-in, with what was saved so far.
 *
 * The code's step shows what Bench holds, never what stands in the form
 * (app/lib/onboarding/setup.ts): the code confirms the handle Bench saved,
 * and a handle can't be changed afterwards. The address it names, and sends
 * a new code to, is one Bench wrote there with its code: Bench answers no
 * other (app/lib/server/onboarding.ts: shownCode; the re-check round's
 * T-02-1-V1). And the form's field holds only what the member typed: "use
 * another address" opens it empty.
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
  /** While a form is sent: the passkey's prompt is open, or the request is on its way. */
  const [phase, setPhase] = useState<"passkey" | "saving">("saving");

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
      // The member's passkey approves exactly this address first.
      setPhase("passkey");
      const approval = await approveEmailChange(fields.email);
      setPhase("saving");
      const state = await saveSignUp(fields, approval);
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

  /**
   * "Send a new code": to the address Bench holds, for the handle it holds.
   * Never the form's. Bench holds an address only where it wrote it there
   * with its code (T-02-1-V1).
   */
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

  /**
   * "use another address": back to the form, with an empty field. Nothing
   * Bench sent is filled in (the re-check round's T-02-1-V1): the member
   * types the address their passkey approves.
   */
  function toForm() {
    setEmail("");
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
          Signed in with X and your passkey. Choose your Bench handle and add an
          email address: your passkey approves it, then we send a code to
          confirm it.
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
              <small>
                Used for notices and to replace a lost passkey, never shown to
                others.
              </small>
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
            {pending
              ? phase === "passkey" && step === "profile"
                ? "Confirm with your passkey…"
                : "Saving…"
              : step === "profile"
                ? "Continue"
                : "Confirm"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** A settings route's sentence, or a general one. */
const settingsSentence = (cause: unknown, fallback: string) =>
  cause instanceof SettingsRequestError
    ? cause.message
    : cause instanceof PasskeySettingsError
      ? passkeySettingsMessage(cause, "email")
      : fallback;

/**
 * The member's address confirmed before anything else (since 2026-11-30, the
 * user's decision: everybody who signs in has a confirmed address; phase
 * 1's database was never touched, so the address on file is the member's).
 * Bench sends a code to the address on file, shown partly hidden, without
 * the member typing it (POST /api/settings/email/on-file), and the code
 * confirms it as Settings' confirmation does. A member with no address on
 * file, or who can't read that mailbox, enters another one, approved with
 * their passkey, as in Settings. It can't be closed: Sign out is the way out.
 */
function EmailConfirmGate() {
  const { refresh, signOut } = useSession();
  const [settings, setSettings] = useState<AccountSettings | null>(null);
  /** On the address on file, or on another one the member types. */
  const [other, setOther] = useState(false);
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  const opened = useRef(false);

  // Where Bench stands: a code that waits, or one to send to the address on file.
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    (async () => {
      const state = await fetchAccountSettings();
      if (state.pendingEmail === null && state.emailOnFileMasked !== null)
        return confirmEmailOnFile();
      return state;
    })()
      .then((state) => {
        setSettings(state);
        if (state.pendingEmail === null && state.emailOnFileMasked === null)
          setOther(true);
      })
      .catch((cause: unknown) => {
        setError(
          settingsSentence(cause, "Could not send the code. Try again.")
        );
        // The page shows what it can: the code's field, or the address's.
        fetchAccountSettings()
          .then(setSettings)
          .catch(() => {});
      });
  }, []);

  const waiting = settings?.pendingEmail ?? null;
  /** The address the code went to, as the page may show it. */
  const sentTo =
    waiting === null
      ? null
      : !other && settings?.emailOnFileMasked
        ? settings.emailOnFileMasked
        : waiting;
  const onCode = waiting !== null && !(other && email !== "");

  async function run(work: () => Promise<void>, fallback: string) {
    if (pending) return;
    setPending(true);
    setError("");
    setNote("");
    try {
      await work();
    } catch (cause) {
      setError(settingsSentence(cause, fallback));
    } finally {
      setPending(false);
    }
  }

  /** "Send a new code": to the address on file again, or to the one typed (approved anew). */
  function sendAgain() {
    void run(async () => {
      if (!other) setSettings(await confirmEmailOnFile());
      else {
        const address = emailOf(email);
        if (address === null) throw new Error(`${EMAIL_RULE}.`);
        setSettings(
          await startEmailChange(address, await approveEmailChange(address))
        );
      }
      setNote("A new code is on its way.");
    }, "Could not send the code. Try again.");
  }

  /** Another address: typed, approved with the passkey, then its code. */
  function sendToTyped() {
    const address = emailOf(email);
    if (address === null) {
      setError(`${EMAIL_RULE}.`);
      return;
    }
    void run(async () => {
      setSettings(
        await startEmailChange(address, await approveEmailChange(address))
      );
      setCode("");
      setEmail("");
    }, "Could not send the code. Try again.");
  }

  function confirm() {
    const digits = emailCodeOf(code);
    if (digits === null) {
      setError("Enter the six digits from the mail.");
      return;
    }
    void run(async () => {
      await confirmEmailChange(digits);
      // Confirmed: the page behind this dialog is the member's now.
      await refresh();
    }, "Could not confirm that. Try again.");
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (onCode) confirm();
    else sendToTyped();
  }

  return (
    <Modal open onClose={() => {}} blocking title="Confirm your email address">
      <p>
        {settings === null
          ? "Sending a code to the address on your account…"
          : onCode
            ? `Enter the six-digit code we sent to ${sentTo}. Your email is how you replace a lost passkey.`
            : "Enter your email address. Your passkey approves it, then we send a code to confirm it. It's how you replace a lost passkey."}
      </p>
      <form
        style={{ display: "flex", flexDirection: "column", gap: 12 }}
        autoComplete="off"
        noValidate
        onSubmit={submit}
      >
        {settings !== null &&
          (onCode ? (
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
                  onClick={() => {
                    setOther(true);
                    setEmail("");
                    setCode("");
                    setError("");
                    setNote("");
                    setSettings({ ...settings, pendingEmail: null });
                  }}
                >
                  use another address
                </button>
                .
              </small>
            </label>
          ) : (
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
            </label>
          ))}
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
          <button
            className="btn primary"
            type="submit"
            disabled={pending || settings === null}
          >
            {pending ? "Saving…" : onCode ? "Confirm" : "Send the code"}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** This browser's note of the terms; null on the server and while the page hydrates, where it isn't known. */
function useTermsAcceptedHere(): boolean | null {
  return useSyncExternalStore(
    subscribeTermsNote,
    () => termsAcceptedHere(TERMS_VERSION),
    () => null
  );
}

/**
 * What stands between a visitor or a new member and the pages: the terms,
 * before signing in since 2026-11-30 (VisitorTermsGate), then, once signed
 * in, the account's setup. Both sit in front of every page, the trade box
 * included, and neither can be closed. A member who has done both sees
 * nothing of this.
 */
export function SignUpGates() {
  const { me } = useSession();
  const pathname = usePathname();
  const acceptedHere = useTermsAcceptedHere();
  // The terms' own page, which the welcome links to, and the privacy
  // policy and the docs, which the footer links to, can be read before the
  // terms are accepted. So can the sign-in's own steps, the stop page for
  // a new passkey and the page that changes an address back: new terms must
  // never keep a member from finishing a sign-in, from stopping a passkey
  // someone else asked for, or from taking their address back.
  if (
    pathname === "/terms" ||
    pathname === "/privacy" ||
    pathname === "/docs" ||
    pathname === SIGN_IN_PAGE_PATH ||
    pathname === STOP_PAGE ||
    pathname === EMAIL_UNDO_PAGE
  )
    return null;
  if (!me || !me.terms) {
    // What this browser accepted is known only once the page runs here.
    if (acceptedHere === null) return null;
    const step = termsStepOf({
      signedIn: me !== null,
      memberAccepted: me?.terms ?? false,
      acceptedHere,
    });
    if (step === "visitor") return <VisitorTermsGate />;
    // A key per member: nothing typed for one stays for another.
    if (me && step === "record") return <RecordTerms key={me.tokenNumber} />;
    if (me && step === "member") return <TermsGate key={me.tokenNumber} />;
    return null;
  }
  if (!me.onboarded) return <AccountSetupGate key={me.tokenNumber} me={me} />;
  // Since 2026-11-30: an address Bench never proved is confirmed first.
  if (me.emailToConfirm) return <EmailConfirmGate key={me.tokenNumber} />;
  return null;
}
