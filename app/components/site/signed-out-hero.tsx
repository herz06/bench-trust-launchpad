"use client";

import { useLogin } from "@/app/lib/session/use-login";
import { XLogoIcon } from "./bench-ui";
import { Mark } from "./shared";

/** What the home page shows someone who isn't signed in. */
export function SignedOutHero() {
  const { login, pending, error } = useLogin();
  return (
    <div className="colo">
      <div className="colo-hero">
        <Mark className="colo-mark" />
        <h1>An invite-only network backed by trust</h1>
        <p className="colo-lead">
          Sign in with X and your passkey to see your connections and invite
          people. People find you by your X handle.
        </p>
        <div className="si-hero">
          <button
            type="button"
            className="btn primary xl"
            disabled={pending}
            onClick={() => void login()}
          >
            <XLogoIcon />
            {pending ? "Connecting…" : "Sign in with X"}
          </button>
        </div>
        {error && (
          <p className="err" role="alert" style={{ marginTop: 12 }}>
            {error}
          </p>
        )}
      </div>
    </div>
  );
}
