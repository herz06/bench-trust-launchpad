"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import useSWR from "swr";
import { fetchMe, sameMember } from "./client";
import { forgetMemberNotes } from "./member-notes";
import type { MePayload } from "./types";

/** How often a page asks again who is signed in, besides on focus. */
const SESSION_REFRESH_MS = 300_000;

type SessionValue = {
  status: "authenticated" | "unauthenticated";
  me: MePayload | null;
  /** Reads the member again, after something about them changed. */
  refresh(): Promise<void>;
  signOut(): Promise<void>;
};

const SessionContext = createContext<SessionValue | null>(null);

/**
 * Who is signed in, for every component of the real pages. The first value
 * comes from the server with the page (app/(site)/layout.tsx), so there is no
 * loading state. If a later answer is about someone else, or about nobody,
 * the page loads again: nothing of one member may stay on screen for another.
 */
export function SessionProvider({
  initial,
  children,
}: {
  initial: MePayload | null;
  children: ReactNode;
}) {
  const { data, mutate } = useSWR<MePayload | null>("me", () => fetchMe(), {
    fallbackData: initial,
    revalidateOnFocus: true,
    refreshInterval: SESSION_REFRESH_MS,
  });
  const me = data ?? null;

  useEffect(() => {
    if (!sameMember(me, initial)) window.location.reload();
  }, [me, initial]);

  const refresh = useCallback(async () => {
    await mutate();
  }, [mutate]);

  const signOut = useCallback(async () => {
    // Loaded here, not with the page: Turnkey's client is large, and only
    // signing in, signing out and signing a transaction need it.
    const turnkey = await import("../turnkey/client");
    await turnkey.signOut();
    // Nothing that names the wallet or the passkeys stays in this browser (N-28).
    forgetMemberNotes();
    window.location.replace("/");
  }, []);

  const value = useMemo<SessionValue>(
    () => ({
      status: me ? "authenticated" : "unauthenticated",
      me,
      refresh,
      signOut,
    }),
    [me, refresh, signOut]
  );
  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSession(): SessionValue {
  const value = useContext(SessionContext);
  if (!value) throw new Error("useSession must run inside SessionProvider");
  return value;
}
