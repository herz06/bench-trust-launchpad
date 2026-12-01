"use client";

import { useId, type ReactNode } from "react";
import { AppShell } from "./app-shell";
import { ConnectionLoader, Mark } from "./shared";

/**
 * The card the sign-in's steps and the stop page stand in: the card in the
 * middle, as the callback page has always looked, with the site's empty
 * page, its header and its footer, blurred behind it (`backdrop`; the
 * signed-out home stood there until 2026-12-01, when that page went). The
 * stop page has the page's plain background instead: no header behind it
 * with "Sign in with X", on a page that says Bench never asks for the X
 * login there. The card scrolls when
 * it is taller than the window (a phone with its keyboard open). Nothing
 * here loads Turnkey's client, so the stop page stays light.
 */
export function StepCard({
  title,
  backdrop = true,
  children,
}: {
  title: string;
  /** The site's empty page, blurred behind the card. */
  backdrop?: boolean;
  children: ReactNode;
}) {
  const titleId = useId();
  return (
    <main className="relative min-h-dvh overflow-hidden bg-page text-ink">
      {backdrop && (
        <div
          inert
          aria-hidden="true"
          className="pointer-events-none fixed inset-0 scale-[1.015] select-none blur-[5px]"
        >
          <AppShell view="trade">{null}</AppShell>
        </div>
      )}
      <div
        className={`fixed inset-0 overflow-y-auto ${backdrop ? "bg-page/35 backdrop-blur-[2px]" : ""}`}
      >
        <div className="grid min-h-full place-items-center p-6">
          <section
            aria-labelledby={titleId}
            className="step-card w-[min(calc(100%-32px),430px)] rounded-[28px] border border-rim/70 bg-raised/95 p-6 text-center [box-shadow:var(--sh-glass)] sm:p-8"
          >
            <Mark className="mx-auto mb-4 h-7 w-7 text-brand" />
            <h1
              id={titleId}
              className="text-sm font-medium tracking-[-0.015em]"
            >
              {title}
            </h1>
            {children}
          </section>
        </div>
      </div>
    </main>
  );
}

/** The card's loader, as the callback page has always shown it. */
export function StepLoader() {
  return (
    <div className="mt-3">
      <ConnectionLoader />
    </div>
  );
}

/** The card's main button: dark, as the callback page's was. */
export const STEP_PRIMARY =
  "inline-flex items-center justify-center rounded-full bg-ink px-5 py-2 text-xs font-medium text-on-ink no-underline transition hover:bg-brand hover:text-on-color disabled:cursor-default disabled:opacity-60 disabled:hover:bg-ink disabled:hover:text-on-ink";

/** The card's quieter buttons. */
export const STEP_SECONDARY =
  "rounded-full px-3 py-1.5 text-xs font-medium text-ink50 transition hover:text-ink disabled:cursor-default disabled:opacity-60 disabled:hover:text-ink50";

/** A quieter button that leads somewhere new ("Lost your passkey?"): teal. */
export const STEP_ACCENT =
  "rounded-full px-3 py-1.5 text-xs font-medium text-brand-text transition hover:text-brand-strong disabled:cursor-default disabled:opacity-60 disabled:hover:text-brand-text";

/** The card's text: small and muted, as the callback page's error was. */
export const STEP_TEXT = "mx-auto mt-2 max-w-xs text-xs leading-5 text-ink50";

/** A boxed notice on the card: a waiting replacement. */
export const STEP_NOTICE =
  "mx-auto mt-4 max-w-xs rounded-2xl border border-rim bg-field px-4 py-3 text-left text-xs leading-5 text-ink";

/** A link inside the card's text. */
export const STEP_LINK =
  "font-medium text-brand-text underline underline-offset-2";
