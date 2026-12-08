"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BadgeCount } from "@/app/lib/badges/seen";
import { useHeaderBadges } from "@/app/lib/hooks/use-badges";
import { usePortfolio } from "@/app/lib/hooks/use-portfolio";
import { mapShownTo } from "@/app/lib/map/access";
import { balanceLabel } from "@/app/lib/money";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { useLogin } from "@/app/lib/session/use-login";
import {
  CountBadge,
  INVITE_TIP,
  LoadingSign,
  LockedTab,
  SIGN_IN_TIP,
  XLogoIcon,
} from "./bench-ui";
import { DepositDialog } from "./deposit-dialog";
import { HowItWorksButton, HowItWorksProvider } from "./how-it-works-button";
import { ProfileMenu } from "./profile-menu";
import { Logo } from "./shared";
import { SiteFooter } from "./site-footer";
import { ThemeSwitch } from "./theme-switch";

export type AppView =
  "connect" | "trade" | "leaderboard" | "map" | "profile" | "token" | "terms";

/**
 * The header's tabs, named as docs/README__Bench.md names them. Map is
 * drawn for founders only until it opens to everyone (app/lib/map/access.ts).
 */
const TABS = [
  { key: "connect", label: "Connections", href: "/" },
  { key: "trade", label: "Trade", href: "/trade" },
  { key: "leaderboard", label: "Leaderboard", href: "/leaderboard" },
  { key: "map", label: "Map", href: "/map" },
] as const;

function TopRight({
  profileActive,
  depositors,
}: {
  profileActive: boolean;
  depositors: BadgeCount | null;
}) {
  const { me } = useSession();
  const { login, pending, error } = useLogin();

  if (!me) {
    return (
      <div className="top-right">
        {error && (
          <span className="err-box" role="alert">
            {error}
          </span>
        )}
        <HowItWorksButton />
        <ThemeSwitch />
        <button
          type="button"
          className="btn primary"
          disabled={pending}
          onClick={() => void login()}
        >
          <XLogoIcon />
          {pending ? (
            "Please wait"
          ) : (
            // One piece, so the button's gap stands between the logo and
            // the words and not inside them.
            <span>
              Sign in
              {/* Left out on a phone, where the header has no room for it (bench.css). */}
              <span className="si-with"> with X</span>
            </span>
          )}
        </button>
      </div>
    );
  }

  // A member whose wallet is still being made has only the menu.
  if (!me.wallet)
    return (
      <div className="top-right">
        <HowItWorksButton />
        <ThemeSwitch />
        <ProfileMenu
          handle={`@${me.handle}`}
          image={me.avatarUrl}
          walletAddress={null}
          active={profileActive}
        />
      </div>
    );
  return (
    <WalletTopRight
      me={me}
      wallet={me.wallet}
      profileActive={profileActive}
      depositors={depositors}
    />
  );
}

/**
 * The header's right side for a member with a wallet: the How it works
 * button, the light/dark switch, the Deposit button, the balance and the
 * portfolio (docs/README__Bench.md, Header), in
 * dollars, read by the member's own browser from the chain
 * (app/lib/hooks/use-portfolio.ts), then the account menu. The portfolio
 * is a link to My Portfolio (since 2026-12-08). **On a phone**
 * (bench.css) the two round buttons, Deposit and the two figures are left
 * out, and Deposit is in the account menu instead, with the balance beside
 * it (decided 2026-11-12), the switch under it (2026-11-23) and How it
 * works above Docs (2026-12-06): the tabs keep their room. One deposit
 * dialog serves both.
 */
function WalletTopRight({
  me,
  wallet,
  profileActive,
  depositors,
}: {
  me: MePayload;
  wallet: string;
  profileActive: boolean;
  /** New depositors in the member's trusted sale, for the account menu's picture and its Profile row. */
  depositors: BadgeCount | null;
}) {
  const [depositOpen, setDepositOpen] = useState(false);
  const { holdings, worth, solUsd, rateRead, setup, failed } =
    usePortfolio(wallet);
  // In dollars from the first figure on: the loading sign stays until the
  // dollar rate is in as well, so a figure doesn't turn from SOL into
  // dollars (decided 2026-11-14). SOL, to three decimals, only where Bench
  // has no rate; "—" while a figure can't be read.
  const figure = (lamports: bigint | null): ReactNode =>
    lamports === null ? (
      failed ? (
        "—"
      ) : (
        <LoadingSign />
      )
    ) : rateRead || failed ? (
      balanceLabel(lamports, solUsd)
    ) : (
      <LoadingSign />
    );
  const balance = figure(holdings?.lamports ?? null);
  const portfolio = figure(worth);
  return (
    <div className="top-right">
      <HowItWorksButton withWallet />
      <ThemeSwitch withWallet />
      <button
        type="button"
        className="btn sm dep-btn"
        aria-label="Deposit"
        onClick={() => setDepositOpen(true)}
      >
        <span className="dep-t">Deposit</span>
        <svg
          viewBox="0 0 24 24"
          width="14"
          height="14"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          aria-hidden="true"
        >
          <path d="M12 5v14M5 12h14" />
        </svg>
        <span className="dep-bal num">{balance}</span>
      </button>
      <span className="bal" title="Your Bench wallet">
        <small>Balance</small>
        <b className="num">{balance}</b>
      </span>
      {/* Opens My Portfolio, the profile's second tab (the user, 2026-12-08). */}
      <Link
        className="bal"
        href="/profile?tab=portfolio"
        title="What your tokens and Trusted Sale deposits are worth"
      >
        <small>Portfolio</small>
        <b className="num">{portfolio}</b>
      </Link>
      <ProfileMenu
        handle={`@${me.handle}`}
        image={me.avatarUrl}
        walletAddress={wallet}
        active={profileActive}
        deposit={{ balance, open: () => setDepositOpen(true) }}
        depositors={depositors}
      />
      <DepositDialog
        open={depositOpen}
        onOpenChange={setDepositOpen}
        walletAddress={wallet}
        cluster={setup?.config.cluster ?? null}
      />
    </div>
  );
}

export function AppShell({
  view,
  tab,
  counted,
  children,
}: {
  view: AppView;
  /** Which tab stays highlighted on the token page. */
  tab?: "connect" | "trade" | "leaderboard" | "map" | "profile";
  /** The page that shows what a badge counts, and so clears it: the badge isn't drawn here. */
  counted?: "invites" | "depositors";
  children: ReactNode;
}) {
  const selected = tab ?? view;
  const { me } = useSession();
  // The header's small numbers (the user, 2026-12-02): new invitations on
  // Connections, new depositors on the account menu's picture.
  const badges = useHeaderBadges(me, {
    invites: counted !== "invites",
    depositors: counted !== "depositors",
  });
  // Founders only, until the Map opens to everyone: anyone else has the
  // three tabs of before, from the first paint (the layout's member).
  const shown = TABS.filter((item) => item.key !== "map" || mapShownTo(me));
  // On a phone the tabs scroll sideways (bench.css, max-width 640px), and
  // a fourth, Map, stands past the screen's edge: the current tab is
  // brought into sight, also once the header has the member's buttons.
  const tabs = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = tabs.current;
    const tab = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !tab) return;
    const strip = nav.getBoundingClientRect();
    const own = tab.getBoundingClientRect();
    if (own.right > strip.right) nav.scrollLeft += own.right - strip.right;
    else if (own.left < strip.left) nav.scrollLeft -= strip.left - own.left;
  }, [selected, me]);
  // Connections is a member's page, and opens with their first invite:
  // until then its tab is locked, for a visitor who isn't signed in too
  // (the user, 2026-12-01: "the Connections are locked when signed out- same
  // as signed in but no invitations"), and says why. null: not locked.
  const lockedTip = (key: string) => {
    if (key !== "connect") return null;
    if (me === null) return SIGN_IN_TIP;
    return me.network ? null : INVITE_TIP;
  };
  return (
    // At least as tall as the window, so the footer stands at the end of
    // the page, after everything else, and doesn't stay in place while
    // the page scrolls (bench.css: .shell). "How it works" opens from the
    // header, the account menu or the footer: the one guide is held here.
    <HowItWorksProvider>
      <div className={`v-${view} shell`}>
        <header className="top">
          <div className="wrap">
            <Logo />
            <nav className="tabs" aria-label="Main navigation" ref={tabs}>
              {shown.map((item) => {
                const tip = lockedTip(item.key);
                return tip !== null ? (
                  <LockedTab
                    key={item.key}
                    label={item.label}
                    className="tab"
                    tip={tip}
                  />
                ) : (
                  <Link
                    prefetch={false}
                    key={item.key}
                    href={item.href}
                    className="tab"
                    aria-current={selected === item.key ? "page" : undefined}
                    style={{ textDecoration: "none" }}
                  >
                    {item.label}
                    {item.key === "connect" && (
                      <CountBadge kind="invites" badge={badges.invites} />
                    )}
                  </Link>
                );
              })}
            </nav>
            {/* Profile lives in the account menu, which lights up on the profile and its token pages. */}
            <TopRight
              profileActive={selected === "profile"}
              depositors={badges.depositors}
            />
          </div>
        </header>
        <main className="wrap">{children}</main>
        <SiteFooter />
      </div>
    </HowItWorksProvider>
  );
}
