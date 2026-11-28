"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { ThemeProvider } from "next-themes";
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
 *
 * The theme (decided 2026-11-23): light until a member presses the switch
 * (theme-switch.tsx), then their choice, kept in their browser under a key
 * of its own (the dev pages keep theirs under next-themes' default). It is
 * set as `data-theme` on <html> by a small script before the page is shown,
 * and bench.css takes every color from it. Under the strict
 * Content-Security-Policy (proxy.ts) that script carries the page's nonce,
 * or the browser refuses it and a dark page would flash light.
 *
 * That script only ever runs in the server's HTML. A page the browser draws
 * without it (Next's not-found page, sent as a bare error document because
 * the site has two root layouts) would make React create it in the browser,
 * where scripts never run, and warn about it: there it is marked as data,
 * and the provider sets the theme itself.
 */
const subscribe = () => () => {};
const SCRIPT_AS_DATA = { type: "application/json" };

/**
 * The theme's provider, apart from the rest: when it renders again once the
 * page runs (the script's type changes), the providers inside it don't.
 */
function SiteThemeProvider({
  nonce,
  children,
}: {
  nonce?: string;
  children: ReactNode;
}) {
  // True on the server and while React takes over the server's HTML;
  // false once the page runs, and on a page drawn without that HTML.
  const fromServer = useSyncExternalStore(
    subscribe,
    () => false,
    () => true
  );
  return (
    <ThemeProvider
      scriptProps={fromServer ? undefined : SCRIPT_AS_DATA}
      nonce={nonce}
      attribute="data-theme"
      defaultTheme="light"
      enableSystem={false}
      storageKey="bench-theme"
      disableTransitionOnChange
    >
      {children}
    </ThemeProvider>
  );
}

export function SiteProviders({
  initial,
  nonce,
  children,
}: {
  /** The member as the server read them for this page, or null. */
  initial: MePayload | null;
  /** The page's Content-Security-Policy nonce (proxy.ts), for the theme's script. */
  nonce?: string;
  children: ReactNode;
}) {
  return (
    <SiteThemeProvider nonce={nonce}>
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
    </SiteThemeProvider>
  );
}
