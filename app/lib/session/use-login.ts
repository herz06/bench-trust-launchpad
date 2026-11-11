"use client";

import { useCallback, useState } from "react";

/**
 * "Sign in with X": starts the sign-in, which leaves the page for X and comes
 * back to where the member was (app/lib/turnkey/client.ts). So `pending` only
 * ends if the start itself failed.
 */
export function useLogin() {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const login = useCallback(async () => {
    setPending(true);
    setError("");
    try {
      const turnkey = await import("../turnkey/client");
      await turnkey.startXSignIn();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "X sign-in failed");
      setPending(false);
    }
  }, []);
  return { login, pending, error };
}
