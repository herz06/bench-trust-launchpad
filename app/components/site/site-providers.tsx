"use client";

import type { ReactNode } from "react";
import { SessionProvider } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { ToastProvider } from "./bench-ui";
import { TransactionPopupProvider } from "./transaction-popup-provider";

/** What every real page stands in: who is signed in, the toast, and the pop-up of a money action on its way. */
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
      <ToastProvider>
        <TransactionPopupProvider>{children}</TransactionPopupProvider>
      </ToastProvider>
    </SessionProvider>
  );
}
