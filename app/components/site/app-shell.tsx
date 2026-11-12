"use client";

import Link from "next/link";
import { useState, type ReactNode } from "react";
import { usePortfolio } from "@/app/lib/hooks/use-portfolio";
import { lamportsLabel } from "@/app/lib/money";
import { useSession } from "@/app/lib/session/session";
import type { MePayload } from "@/app/lib/session/types";
import { useLogin } from "@/app/lib/session/use-login";
import { XLogoIcon } from "./bench-ui";
import { DepositDialog } from "./deposit-dialog";
import { ProfileMenu } from "./profile-menu";
import { Logo } from "./shared";

export type AppView = "connect" | "trade" | "leaderboard" | "profile" | "token";

/** The header's tabs, named as docs/README__Bench.md names them. */
const TABS = [
  { key: "connect", label: "Connections", href: "/" },
  { key: "trade", label: "Trade", href: "/trade" },
  { key: "leaderboard", label: "Leaderboard", href: "/leaderboard" },
] as const;

function TopRight({ profileActive }: { profileActive: boolean }) {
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
        <ProfileMenu
          handle={`@${me.handle}`}
          image={me.avatarUrl}
          walletAddress={null}
          active={profileActive}
        />
      </div>
    );
  return (
    <WalletTopRight me={me} wallet={me.wallet} profileActive={profileActive} />
  );
}

/**
 * The header's right side for a member with a wallet: the Deposit button,
 * the balance and the portfolio (docs/README__Bench.md, Header), in
 * dollars, read by the member's own browser from the chain
 * (app/lib/hooks/use-portfolio.ts), then the account menu. **On a phone**
 * (bench.css) the button and the two figures are left out, and Deposit is
 * in the account menu instead, with the balance beside it (decided
 * 2026-11-12): the tabs keep their room. One deposit dialog serves both.
 */
function WalletTopRight({
  me,
  wallet,
  profileActive,
}: {
  me: MePayload;
  wallet: string;
  profileActive: boolean;
}) {
  const [depositOpen, setDepositOpen] = useState(false);
  const { holdings, worth, solUsd, setup, failed } = usePortfolio(wallet);
  // "…" while the first read is on its way, "—" while it can't be read.
  const unknown = failed ? "—" : "…";
  const balance = holdings ? lamportsLabel(holdings.lamports, solUsd) : unknown;
  const portfolio = worth === null ? unknown : lamportsLabel(worth, solUsd);
  return (
    <div className="top-right">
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
      <span
        className="bal"
        title="What your tokens and trusted sale deposits are worth"
      >
        <small>Portfolio</small>
        <b className="num">{portfolio}</b>
      </span>
      <ProfileMenu
        handle={`@${me.handle}`}
        image={me.avatarUrl}
        walletAddress={wallet}
        active={profileActive}
        deposit={{ balance, open: () => setDepositOpen(true) }}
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
  children,
}: {
  view: AppView;
  /** Which tab stays highlighted on the token page. */
  tab?: "connect" | "trade" | "leaderboard" | "profile";
  children: ReactNode;
}) {
  const selected = tab ?? view;
  return (
    <div className={`v-${view}`}>
      <header className="top">
        <div className="wrap">
          <Logo />
          <nav className="tabs" aria-label="Main navigation">
            {TABS.map((item) => (
              <Link
                prefetch={false}
                key={item.key}
                href={item.href}
                className="tab"
                aria-current={selected === item.key ? "page" : undefined}
                style={{ textDecoration: "none" }}
              >
                {item.label}
              </Link>
            ))}
          </nav>
          {/* Profile lives in the account menu, which lights up on the profile and its token pages. */}
          <TopRight profileActive={selected === "profile"} />
        </div>
      </header>
      <main className="wrap">{children}</main>
    </div>
  );
}
