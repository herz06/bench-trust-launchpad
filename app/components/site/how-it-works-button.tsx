"use client";

import {
  createContext,
  useCallback,
  useContext,
  useState,
  type ReactNode,
} from "react";
import { DropdownMenu } from "radix-ui";
import { useSession } from "@/app/lib/session/session";
import { HowItWorksDialog } from "./how-it-works-dialog";

/**
 * "How it works" opens from the header, on every page and for everyone (the
 * user, 2026-12-06: "the how it works button should be moved into the
 * header, next to the light/dark button and in the same shape it should
 * keep the i circle and doesn't need the how it works"). Until then it was
 * a button with those words under the invite field of Connections, which
 * only a member in the network sees.
 *
 * It follows the light/dark switch (theme-switch.tsx): a round button left
 * of the switch; where the header has no room for it (bench.css: .how-btn),
 * a row of the account menu above Docs, or a button at the end of the page
 * when signed out, where there is no menu. One guide serves all three: the
 * shell holds it (app-shell.tsx).
 */
const HowItWorksContext = createContext<(() => void) | null>(null);

/** Holds the guide, and whether it is open, for the three places that open it. */
export function HowItWorksProvider({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  return (
    <HowItWorksContext.Provider value={show}>
      {children}
      <HowItWorksDialog open={open} onOpenChange={setOpen} />
    </HowItWorksContext.Provider>
  );
}

function useHowItWorks() {
  const show = useContext(HowItWorksContext);
  if (!show)
    throw new Error("How it works must be opened inside HowItWorksProvider");
  return show;
}

/** The "i" in a circle, as the button on Connections had it. */
function InfoIcon({
  className,
  small,
}: {
  className: string;
  small?: boolean;
}) {
  // The menu's icons are drawn on a 16-unit grid, the header's on 24.
  return small ? (
    <svg className={className} viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="8" cy="8" r="6" />
      <path d="M8 7.35v3.3M8 5.35h.01" />
    </svg>
  ) : (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M12 11v5M12 8h.01" />
    </svg>
  );
}

/**
 * The header's round button, left of the light/dark switch and in its
 * shape. `withWallet`: the header also holds Deposit, the balance and the
 * portfolio, so it runs out of room sooner.
 */
export function HowItWorksButton({
  withWallet = false,
}: {
  withWallet?: boolean;
}) {
  const show = useHowItWorks();
  return (
    <button
      type="button"
      className={withWallet ? "btn how-btn with-wallet" : "btn how-btn"}
      aria-label="How it works"
      aria-haspopup="dialog"
      title="How it works"
      onClick={show}
    >
      <InfoIcon className="theme-ic" />
    </button>
  );
}

/**
 * The account menu's row where the header has no room for the button
 * (bench.css: .pmenu-how), above Docs. `withWallet` as for HowItWorksButton.
 */
export function HowItWorksMenuItem({
  withWallet = false,
}: {
  withWallet?: boolean;
}) {
  const show = useHowItWorks();
  return (
    <DropdownMenu.Item
      className={
        withWallet ? "pmenu-row pmenu-how with-wallet" : "pmenu-row pmenu-how"
      }
      onSelect={() => show()}
    >
      <InfoIcon className="pmenu-start" small />
      <span>How it works</span>
    </DropdownMenu.Item>
  );
}

/**
 * The footer's button, where the header has no room for its own and the
 * visitor isn't signed in, so has no account menu (bench.css: .foot-how).
 */
export function FooterHowItWorks() {
  const { me } = useSession();
  const show = useHowItWorks();
  if (me) return null;
  return (
    <button
      type="button"
      className="foot-how"
      aria-haspopup="dialog"
      onClick={show}
    >
      How it works
    </button>
  );
}
