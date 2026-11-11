"use client";

import type { ReactNode } from "react";
import { SessionProvider } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { ToastProvider } from "./bench-ui";

/** What every real page stands in: who is signed in, and the toast. */
export function SiteProviders({
  initial,
  children,
}: {
  /** The member as the server read them for this page, or null. */
  initial: MePayload | null;
  children: ReactNode;
}) {
  return (
    <SessionProvider initial={initial}>
      <ToastProvider>{children}</ToastProvider>
    </SessionProvider>
  );
}
