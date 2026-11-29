"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useAccountSettings } from "@/app/lib/hooks/use-account-settings";
import { usePasskeyList } from "@/app/lib/hooks/use-passkey-list";
import {
  DISPLAY_NAME_RULE,
  displayNameOf,
  EMAIL_RULE,
  emailCodeOf,
  emailOf,
} from "@/app/lib/onboarding/rules";
import { justSentOnForm } from "@/app/lib/onboarding/setup";
import {
  approveEmailChange,
  PasskeySettingsError,
} from "@/app/lib/passkeys/settings-client";
import {
  emailApproval,
  localFormats,
  passkeySettingsMessage,
} from "@/app/lib/passkeys/settings-panel";
import { useSession } from "@/app/lib/session/session";
import {
  cancelEmailChange,
  changeDisplayName,
  confirmEmailChange,
  SettingsRequestError,
  startEmailChange,
} from "@/app/lib/settings/client";
import {
  addressNote,
  codeNote,
  emailStep,
  expiredNote,
  formNote,
  nameChanged,
  readAgainAfter,
} from "@/app/lib/settings/screen";
import { useToast } from "./bench-ui";

/** The clock in Unix seconds, read again every 10 seconds: a code's time runs out while the page is open. */
function useNowSeconds(): number {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const timer = window.setInterval(
      () => setNow(Math.floor(Date.now() / 1000)),
      10_000
    );
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * What a failed request is told as: Bench's own sentence, the passkey's
 * failure in the passkeys' words (an email change is approved with one),
 * or a general one.
 */
const sentenceOf = (cause: unknown, fallback: string) =>
  cause instanceof SettingsRequestError
    ? cause.message
    : cause instanceof PasskeySettingsError
      ? passkeySettingsMessage(cause, "email")
      : fallback;

/**
 * The member's display name (docs/README__Bench.md, Settings): saved at
 * once. The Bench handle stays what was chosen at sign-up: it is shown, and
 * can't be changed here.
 */
export function NamePanel() {
  const { settings, error, keep } = useAccountSettings();
  const { refresh } = useSession();
  const toast = useToast();
  const [typed, setTyped] = useState<string | null>(null);
  const [problem, setProblem] = useState("");
  const [pending, setPending] = useState(false);
  const current = settings?.name ?? null;
  const field = typed ?? current ?? "";

  async function save(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const name = displayNameOf(field);
    // The sentence Bench's server would answer with: said before it is asked.
    if (name === null) {
      setProblem(`${DISPLAY_NAME_RULE}.`);
      return;
    }
    setPending(true);
    setProblem("");
    try {
      await keep(await changeDisplayName(name));
      setTyped(null);
      toast("Your name is saved.");
      // The header and the lists of people read it again.
      await refresh().catch(() => {});
    } catch (cause) {
      setProblem(sentenceOf(cause, "Could not save that. Try again."));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="panel">
      <div className="sec-head">
        <h3>Name</h3>
      </div>
      {!settings ? (
        <p className="note" style={{ margin: 0 }} role="status">
          {error ? "Your settings can't be read right now." : "Loading…"}
        </p>
      ) : (
        <form onSubmit={save} noValidate>
          <label className="si-f">
            <span>Display name</span>
            <span className="si-user">
              <input
                maxLength={50}
                value={field}
                placeholder="Your name"
                onChange={(event) => setTyped(event.target.value)}
              />
            </span>
            <small>
              Your Bench handle, @{settings.benchHandle ?? "…"}, stays as it is.
            </small>
          </label>
          {problem && (
            <p className="err" role="alert">
              {problem}
            </p>
          )}
          <div className="st-acts">
            <button
              type="submit"
              className="btn primary"
              disabled={pending || !nameChanged(field, current, displayNameOf)}
            >
              {pending ? "Saving…" : "Save name"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/**
 * The member's email address (docs/README__Bench.md, Settings): a new one
 * is confirmed with a six-digit code sent to it, and the old one stays
 * until then; once it is confirmed, the old address is told. What the
 * panel shows is Bench's last answer (app/lib/settings/screen.ts): the
 * code's step names the address the code went to, never the form's.
 *
 * Sending a code, a new one too, is approved with the member's passkey
 * first (app/lib/passkeys/settings-client.ts: approveEmailChange): the
 * email is the way back to an account whose passkey is lost. While a new
 * passkey waits to replace theirs, that approval stops it, and the form
 * says so before it is sent. An address Bench's own code didn't confirm
 * (phase 1's, or one confirmed before 2026-11-28) gets no code to replace
 * the passkey until it is confirmed once more: the panel offers that, with
 * an empty field the member types their address into
 * (app/lib/settings/screen.ts: addressNote). Bench never sends the page such
 * an address, and the field is never filled in with anything Bench sent: a
 * writer of the database could have put a look-alike on file (the re-check
 * round's T-02-1-V1). Leaving the form empties the field.
 */
export function EmailPanel() {
  const { settings, error, keep, readAgain } = useAccountSettings();
  const passkeys = usePasskeyList();
  const toast = useToast();
  const [editing, setEditing] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState("");
  const [note, setNote] = useState("");
  const [pending, setPending] = useState(false);
  /** While a code is asked for: the passkey's prompt is open, or the request is on its way. */
  const [phase, setPhase] = useState<"passkey" | "sending">("sending");
  const now = useNowSeconds();

  if (!settings)
    return (
      <div className="panel">
        <div className="sec-head">
          <h3>Email</h3>
        </div>
        <p className="note" style={{ margin: 0 }} role="status">
          {error ? "Your settings can't be read right now." : "Loading…"}
        </p>
      </div>
    );
  const step = emailStep(settings, editing, now);
  const shownAddress = addressNote(settings, localFormats.day);
  const approval = emailApproval(passkeys.list, localFormats);
  // Whatever went wrong last, in whichever step the panel is on now: a
  // refusal that reads the settings again can move it to another one.
  const shownProblem = problem && (
    <p className="err" role="alert">
      {problem}
    </p>
  );

  /** Runs one request; its answer is the settings as they stand. */
  async function ask(
    run: () => Promise<Awaited<ReturnType<typeof startEmailChange>>>,
    after: { done?: () => void; refused?: (cause: unknown) => string }
  ) {
    setPending(true);
    setProblem("");
    setNote("");
    try {
      await keep(await run());
      after.done?.();
    } catch (cause) {
      setProblem(
        after.refused?.(cause) ??
          sentenceOf(cause, "Could not do that. Try again.")
      );
      if (cause instanceof SettingsRequestError && readAgainAfter(cause.code))
        await readAgain().catch(() => {});
    } finally {
      setPending(false);
    }
  }

  /** A code to `email`: a passkey approves it first, then Bench sends it. */
  async function approvedStart(email: string) {
    setPhase("passkey");
    const approved = await approveEmailChange(email);
    setPhase("sending");
    return startEmailChange(email, approved);
  }

  /** Bench took a passkey's approval: a new passkey that waited is stopped, so the list is read again. */
  const passkeysChanged = () => void passkeys.readAgain().catch(() => {});

  function send(event: FormEvent) {
    event.preventDefault();
    if (pending || approval.blocked) return;
    const email = emailOf(address);
    if (email === null) {
      setProblem(`${EMAIL_RULE}.`);
      return;
    }
    void ask(() => approvedStart(email), {
      done: () => {
        setEditing(false);
        setCode("");
        passkeysChanged();
      },
      // On the form: nothing of what was typed was saved.
      refused: (cause) =>
        cause instanceof SettingsRequestError && cause.code === "code_just_sent"
          ? justSentOnForm(cause.retryAfterSeconds, "Send code")
          : sentenceOf(cause, "Could not send a code. Try again."),
    });
  }

  function confirm(event: FormEvent) {
    event.preventDefault();
    if (pending) return;
    const digits = emailCodeOf(code);
    if (digits === null) {
      setProblem("Enter the six digits from the mail.");
      return;
    }
    void ask(() => confirmEmailChange(digits), {
      done: () => {
        setCode("");
        setAddress("");
        toast("Your new email address is confirmed.");
      },
    });
  }

  /** A new code, to the address Bench waits for. Never the form's. A passkey approves it too. */
  function sendAgain(sentTo: string) {
    if (pending || approval.blocked) return;
    void ask(() => approvedStart(sentTo), {
      done: () => {
        setNote("A new code is on its way.");
        passkeysChanged();
      },
    });
  }

  function cancel() {
    if (pending) return;
    void ask(() => cancelEmailChange(), {
      done: () => {
        setCode("");
        setEditing(false);
      },
    });
  }

  return (
    <div className="panel">
      <div className="sec-head">
        <h3>Email</h3>
      </div>
      {step.kind === "show" && (
        <>
          <p className="note" style={{ margin: 0 }}>
            {shownAddress.text}
          </p>
          {step.expiredFor !== null && !problem && (
            <p className="note" style={{ margin: 0 }} role="status">
              {expiredNote(step.expiredFor, step.email)}
            </p>
          )}
          {shownProblem}
          <div className="st-acts">
            {shownAddress.confirmAgain && (
              <button
                type="button"
                className="btn primary"
                onClick={() => {
                  // An empty field: the member types their address, and its
                  // code proves it. Nothing Bench sent is filled in
                  // (T-02-1-V1).
                  setAddress("");
                  setEditing(true);
                  setProblem("");
                  setNote("");
                }}
              >
                Confirm it
              </button>
            )}
            <button
              type="button"
              className="btn"
              onClick={() => {
                setEditing(true);
                setProblem("");
                setNote("");
              }}
            >
              Change email
            </button>
          </div>
        </>
      )}
      {step.kind === "form" && (
        <form onSubmit={send} noValidate>
          <label className="si-f">
            <span>New email address</span>
            <span className="si-user">
              <input
                type="email"
                maxLength={100}
                value={address}
                placeholder="you@example.com"
                autoFocus
                onChange={(event) => setAddress(event.target.value)}
              />
            </span>
            <small>{formNote(step.email)}</small>
          </label>
          <p className="note" style={{ margin: 0 }}>
            {approval.text}
          </p>
          {shownProblem}
          <div className="st-acts">
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={() => {
                // Nothing typed waits for the next time the form opens.
                setAddress("");
                setEditing(false);
                setProblem("");
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              className="btn primary"
              disabled={pending || approval.blocked}
            >
              {!pending
                ? "Send code"
                : phase === "passkey"
                  ? "Confirm with your passkey…"
                  : "Sending…"}
            </button>
          </div>
        </form>
      )}
      {step.kind === "code" && (
        <form onSubmit={confirm} noValidate>
          <p className="note" style={{ margin: 0 }}>
            {codeNote(step, now)}
          </p>
          <label className="si-f">
            <span>Code</span>
            <span className="si-user">
              <input
                inputMode="numeric"
                autoComplete="one-time-code"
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
                className="st-link"
                disabled={pending || approval.blocked}
                onClick={() => sendAgain(step.sentTo)}
              >
                Send a new code
              </button>
              , approved with your passkey.
            </small>
          </label>
          {approval.stops && (
            <p className="note" style={{ margin: 0 }}>
              {approval.stops}
            </p>
          )}
          {note && !problem && <p role="status">{note}</p>}
          {shownProblem}
          <div className="st-acts">
            <button
              type="button"
              className="btn"
              disabled={pending}
              onClick={cancel}
            >
              Keep my address
            </button>
            <button type="submit" className="btn primary" disabled={pending}>
              {pending ? "Confirming…" : "Confirm"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
