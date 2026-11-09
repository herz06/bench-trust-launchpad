"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { finishXSignIn } from "../../../lib/turnkey/client";

/**
 * X sends the member back here (phase 1's callback path, registered with the
 * X app). The page finishes the sign-in in the browser, as bench-network's
 * callback page does, then returns to where the member started.
 */
export default function TurnkeyCallbackPage() {
  const [error, setError] = useState<string | null>(null);
  const handled = useRef(false);

  useEffect(() => {
    if (handled.current) return;
    handled.current = true;
    finishXSignIn(window.location.search)
      .then((returnTo) => window.location.replace(returnTo))
      .catch((reason: unknown) =>
        setError(reason instanceof Error ? reason.message : "X sign-in failed")
      );
  }, []);

  return (
    <main className="mx-auto flex min-h-[60vh] w-full max-w-md flex-col items-center justify-center gap-4 px-4 text-center text-foreground">
      <h1 className="text-lg font-semibold">
        {error ? "Sign-in failed" : "Signing you in with X…"}
      </h1>
      {error && (
        <>
          <p className="text-sm text-muted">{error}</p>
          <Link
            className="rounded-lg border border-border px-4 py-2 text-sm"
            href="/"
          >
            Back to Bench
          </Link>
        </>
      )}
    </main>
  );
}
