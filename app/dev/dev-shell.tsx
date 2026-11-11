"use client";

import { ThemeProvider } from "next-themes";
import type { PropsWithChildren } from "react";
import { ThemeToggle } from "../components/theme-toggle";

const PAGES = [
  ["/dev/market", "Market"],
  ["/dev/pull", "Pull"],
  ["/dev/pull-keys", "Pull keys"],
  ["/", "Site"],
] as const;

/**
 * What the dev pages stand in: the light/dark switch they are written for
 * (dark by default, as before) and a bar to get from one to the other. The
 * links are plain anchors: the real pages have another root layout, and the
 * dev pages keep no state worth a client-side navigation.
 */
export function DevShell({ children }: PropsWithChildren) {
  return (
    <ThemeProvider attribute="class" defaultTheme="dark">
      <nav className="flex items-center gap-4 border-b border-border-low px-4 py-2 text-sm text-muted">
        <span className="font-medium text-foreground">Bench dev</span>
        {PAGES.map(([href, label]) => (
          <a key={href} href={href} className="hover:text-foreground">
            {label}
          </a>
        ))}
        <span className="ml-auto">
          <ThemeToggle />
        </span>
      </nav>
      {children}
    </ThemeProvider>
  );
}
