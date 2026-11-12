"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useSession } from "@/app/lib/session/session";
import { useLogin } from "@/app/lib/session/use-login";
import { XLogoIcon } from "./bench-ui";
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

  return (
    <div className="top-right">
      <ProfileMenu
        handle={`@${me.handle}`}
        image={me.avatarUrl}
        walletAddress={me.wallet}
        active={profileActive}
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
