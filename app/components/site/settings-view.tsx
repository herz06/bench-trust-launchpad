"use client";

import { useSession } from "@/app/lib/session/session";
import { SESSIONS_NOTE } from "@/app/lib/settings/screen";
import { useLogin } from "@/app/lib/session/use-login";
import { EmailPanel, NamePanel } from "./account-panels";
import { AppShell } from "./app-shell";
import { PasskeysPanel } from "./passkeys-panel";

/**
 * The Settings page (docs/README__Bench.md, Settings), reached from the
 * account menu. It holds three things: the passkeys (the ones a sign-in
 * asks for, and for a member of the network which of them approve a pull),
 * the email address, and the display name; and says what ends a session.
 * The Bench handle is not here: it stays what was chosen at sign-up.
 */
export function SettingsView() {
  const { me } = useSession();
  const { login, pending } = useLogin();
  return (
    <AppShell view="profile">
      <section aria-label="Settings">
        <div className="st">
          <h1>Settings</h1>
          {me ? (
            <>
              <PasskeysPanel me={me} />
              <EmailPanel />
              <NamePanel />
              <div className="panel" id="sessions">
                <div className="sec-head">
                  <h3>Signing in</h3>
                </div>
                {SESSIONS_NOTE.map((text) => (
                  <p key={text} className="note" style={{ margin: 0 }}>
                    {text}
                  </p>
                ))}
              </div>
            </>
          ) : (
            <div className="panel">
              <p className="note" style={{ margin: 0 }}>
                Sign in to see your settings.
              </p>
              <div className="st-acts">
                <button
                  type="button"
                  className="btn primary"
                  disabled={pending}
                  onClick={() => void login()}
                >
                  {pending ? "Connecting…" : "Sign in with X"}
                </button>
              </div>
            </div>
          )}
        </div>
      </section>
    </AppShell>
  );
}
