"use client";

import type { ReactNode } from "react";
import { SWRConfig } from "swr";
import { isQuiet } from "@/app/lib/quiet";
import { SessionProvider } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { ToastProvider } from "./bench-ui";
import { SignUpGates } from "./sign-up-gates";
import { TransactionPopupProvider } from "./transaction-popup-provider";

/**
 * What every real page stands in: who is signed in, the toast, and the
 * pop-up of a money action on its way. In front of every page, until a new
 * member has done both: the terms and the account's setup
 * (sign-up-gates.tsx). Every SWR read waits while the site is quiet, which
 * a pull's confirmation turns on (app/lib/quiet.ts).
 */
export function SiteProviders({
  initial,
  children,
}: {
  /** The member as the server read them for this page, or null. */
  initial: MePayload | null;
  children: ReactNode;
}) {
  return (
    <SWRConfig value={{ isPaused: isQuiet }}>
      <SessionProvider initial={initial}>
        <ToastProvider>
          <TransactionPopupProvider>
            {children}
            <SignUpGates />
          </TransactionPopupProvider>
        </ToastProvider>
      </SessionProvider>
    </SWRConfig>
  );
}
