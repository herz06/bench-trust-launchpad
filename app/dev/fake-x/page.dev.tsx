"use client";

import { useState, type FormEvent } from "react";

/**
 * Dev builds only: the fake X login (TURNKEY_FAKE=1). Bench's sign-in sends
 * the browser here instead of x.com; pick the handle to sign in as, and the
 * page returns to Bench's callback with a code, as X's "Authorize app" does.
 * Every fake account's wallet key can be rebuilt by anyone: devnet and
 * localnet only.
 */
export default function FakeXPage() {
  const [handle, setHandle] = useState("herz0g");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function authorize(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const params = new URLSearchParams(window.location.search);
    const response = await fetch("/api/dev/fake-x/authorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        handle,
        clientId: params.get("client_id") ?? "",
        redirectUri: params.get("redirect_uri") ?? "",
        state: params.get("state") ?? "",
        codeChallenge: params.get("code_challenge") ?? "",
        codeChallengeMethod: params.get("code_challenge_method") ?? "",
      }),
    });
    const body = (await response.json().catch(() => null)) as {
      location?: string;
      error?: string;
    } | null;
    if (response.ok && body?.location) {
      window.location.assign(body.location);
      return;
    }
    setError(body?.error ?? `The fake X login answered ${response.status}`);
    setBusy(false);
  }

  function cancel() {
    const params = new URLSearchParams(window.location.search);
    const back = new URL(
      params.get("redirect_uri") ?? "/",
      window.location.origin
    );
    back.searchParams.set("error", "access_denied");
    back.searchParams.set("state", params.get("state") ?? "");
    window.location.assign(back.toString());
  }

  return (
    <main className="mx-auto w-full max-w-md space-y-6 px-4 py-16 text-foreground">
      <header className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-wider text-muted">
          Dev only · fake X login
        </p>
        <h1 className="text-2xl font-semibold">Authorize Bench</h1>
        <p className="text-sm text-muted">
          Stands in for X while Bench runs against the fake Turnkey
          organization. Pick the X handle to sign in as.
        </p>
      </header>
      <form
        className="space-y-4 rounded-xl border border-border bg-card p-5"
        onSubmit={authorize}
      >
        <label className="flex flex-col gap-1 text-sm">
          <span className="text-muted">X handle</span>
          <input
            className="rounded-lg border border-input bg-background px-3 py-2 font-mono"
            value={handle}
            onChange={(event) => setHandle(event.target.value)}
            pattern="@?[A-Za-z0-9_]{1,15}"
            required
          />
        </label>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <div className="flex gap-3">
          <button
            type="submit"
            className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground disabled:opacity-50"
            disabled={busy}
          >
            {busy ? "Authorizing…" : `Sign in as @${handle.replace(/^@/, "")}`}
          </button>
          <button
            type="button"
            className="rounded-lg border border-border px-4 py-2 text-sm"
            onClick={cancel}
            disabled={busy}
          >
            Cancel
          </button>
        </div>
      </form>
    </main>
  );
}
