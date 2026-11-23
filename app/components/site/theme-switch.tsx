"use client";

import { useSyncExternalStore } from "react";
import { useTheme } from "next-themes";
import { DropdownMenu } from "radix-ui";
import { useSession } from "@/app/lib/session/session";

const subscribe = () => () => {};

/**
 * The light/dark switch (decided 2026-11-23): the site opens light, and a
 * member's choice is remembered in their browser (site-providers.tsx). It
 * sits in the header, left of Deposit. Where the header has no room for it
 * (bench.css: up to 740 px wide, or up to 1024 px when the header holds
 * Deposit, the balance and the portfolio), it is in the account menu by
 * Deposit instead, or in the footer when signed out: as on a phone, where
 * Deposit moves into the menu too.
 *
 * What a page shows of the theme (colors, the logo, these icons) follows the
 * `data-theme` attribute in CSS, so it is right before React runs. What
 * React knows of it, the pressed state, waits until the page runs in the
 * browser: the server can't know a member's choice, and the first render in
 * the browser must match the server's.
 */
export function useThemeSwitch() {
  const { resolvedTheme, setTheme } = useTheme();
  const inBrowser = useSyncExternalStore(
    subscribe,
    () => true,
    () => false
  );
  const dark = inBrowser && resolvedTheme === "dark";
  return {
    inBrowser,
    dark,
    toggle() {
      // The attribute is the theme as shown, also before React has read it.
      const shown =
        resolvedTheme ?? document.documentElement.getAttribute("data-theme");
      setTheme(shown === "dark" ? "light" : "dark");
    },
  };
}

function MoonIcon({
  className,
  small,
}: {
  className: string;
  small?: boolean;
}) {
  // The menu's icons are drawn on a 16-unit grid, the header's on 24.
  return small ? (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 2a4 4 0 0 0 6 6 6 6 0 1 1-6-6Z" />
    </svg>
  ) : (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
    </svg>
  );
}

function SunIcon({ className }: { className: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2m-7.07-17.07 1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" />
    </svg>
  );
}

/**
 * The header's round switch: a moon in light mode, a sun in dark mode.
 * `withWallet`: the header also holds Deposit, the balance and the
 * portfolio, so it runs out of room sooner.
 */
export function ThemeSwitch({ withWallet = false }: { withWallet?: boolean }) {
  const { inBrowser, dark, toggle } = useThemeSwitch();
  return (
    <button
      type="button"
      className={withWallet ? "btn theme-btn with-wallet" : "btn theme-btn"}
      aria-label="Dark mode"
      aria-pressed={inBrowser ? dark : undefined}
      title="Dark mode"
      onClick={toggle}
    >
      <MoonIcon className="theme-ic theme-ic-moon" />
      <SunIcon className="theme-ic theme-ic-sun" />
    </button>
  );
}

/**
 * The account menu's row where the header has no room for the switch
 * (bench.css: .pmenu-theme), under Deposit. Pressing it keeps the menu
 * open, so the change can be seen. `withWallet` as for ThemeSwitch.
 */
export function ThemeMenuItem({
  withWallet = false,
}: {
  withWallet?: boolean;
}) {
  const { dark, toggle } = useThemeSwitch();
  return (
    <DropdownMenu.CheckboxItem
      className={
        withWallet
          ? "pmenu-row pmenu-theme with-wallet"
          : "pmenu-row pmenu-theme"
      }
      checked={dark}
      onCheckedChange={() => toggle()}
      onSelect={(event) => event.preventDefault()}
    >
      <MoonIcon className="pmenu-start" small />
      <span>Dark mode</span>
      <span className="switch-track" aria-hidden="true" />
    </DropdownMenu.CheckboxItem>
  );
}

/**
 * The footer's switch, where the header has no room for it and the visitor
 * isn't signed in, so has no account menu (bench.css: .foot-theme).
 */
export function FooterThemeSwitch() {
  const { me } = useSession();
  const { inBrowser, dark, toggle } = useThemeSwitch();
  if (me) return null;
  return (
    <button
      type="button"
      role="switch"
      aria-checked={inBrowser ? dark : false}
      className="foot-theme"
      onClick={toggle}
    >
      Dark mode
      <span className="switch-track" aria-hidden="true" />
    </button>
  );
}
