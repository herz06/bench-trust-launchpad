"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { DropdownMenu } from "radix-ui";
import { badgeLabel, badgeWords, type BadgeCount } from "@/app/lib/badges/seen";
import { useSession } from "@/app/lib/session/session";
import { Avatar, CountBadge } from "./bench-ui";
import { HowItWorksMenuItem } from "./how-it-works-button";
import { ThemeMenuItem } from "./theme-switch";
import { WithdrawDialog } from "./withdraw-dialog";

function shortWallet(address: string) {
  return `${address.slice(0, 6)}…${address.slice(-6)}`;
}

export function ProfileMenu({
  handle,
  image,
  walletAddress,
  active,
  deposit,
  depositors = null,
}: {
  /** Includes the leading @. */
  handle: string;
  image: string | null | undefined;
  /** The member's own wallet; null only while they have none. */
  walletAddress: string | null;
  active: boolean;
  /**
   * Deposit, with the balance beside it: in the menu on a phone only
   * (bench.css: .pmenu-deposit), where the header has no room for its
   * button (app-shell.tsx). Opens the header's deposit dialog.
   */
  deposit?: { balance: ReactNode; open(): void };
  /** New depositors in the member's trusted sale (app/lib/badges/seen.ts), on the pill's top right corner and on the Profile row; null for none. */
  depositors?: BadgeCount | null;
}) {
  const { signOut } = useSession();
  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  async function copyWallet() {
    if (!walletAddress) return;
    try {
      await navigator.clipboard.writeText(walletAddress);
    } catch {
      return;
    }
    setCopied(true);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
  }

  async function handleSignOut() {
    setSigningOut(true);
    try {
      // Ends in a full page load, so nothing of this member stays on screen.
      await signOut();
    } finally {
      setSigningOut(false);
    }
  }

  return (
    <>
      {/* Not modal: a modal menu fights the withdraw dialog it opens over body pointer events. */}
      <DropdownMenu.Root modal={false}>
        <DropdownMenu.Trigger asChild>
          <button
            type="button"
            className={`wallet who-btn ${active ? "on" : ""}`}
            aria-label={
              badgeLabel(depositors) === null
                ? "Open account menu"
                : `Open account menu, ${badgeWords("depositors", depositors)}`
            }
          >
            <Avatar handle={handle} url={image} size="sm" />
            <span className="mono">{handle}</span>
            {/* On the pill's top right corner (the user, 2026-12-02). */}
            <CountBadge kind="depositors" badge={depositors} />
          </button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content
            className="pmenu"
            align="end"
            sideOffset={8}
            collisionPadding={12}
          >
            <DropdownMenu.Item asChild className="pmenu-row">
              <Link
                prefetch={false}
                href="/profile"
                aria-current={active ? "page" : undefined}
              >
                <svg
                  className="pmenu-start"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <circle cx="8" cy="5.5" r="2.75" />
                  <path d="M2.75 13.5c.6-2.4 2.7-4 5.25-4s4.65 1.6 5.25 4" />
                </svg>
                <b>Profile</b>
                <CountBadge kind="depositors" badge={depositors} />
                <svg
                  className="pmenu-end"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M6 3.5 10.5 8 6 12.5" />
                </svg>
              </Link>
            </DropdownMenu.Item>

            {walletAddress && (
              <DropdownMenu.Item
                className="pmenu-row"
                aria-label={
                  copied ? "Wallet address copied" : "Copy wallet address"
                }
                onSelect={(event) => {
                  event.preventDefault();
                  void copyWallet();
                }}
              >
                {/* One line, as tall as the other rows. */}
                <svg
                  className="pmenu-start"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <rect x="2" y="4" width="12" height="9.5" rx="2" />
                  <path d="M4.5 4V3.5A1.5 1.5 0 0 1 6 2h5.5M10.5 8.75h1" />
                </svg>
                <b>{copied ? "Copied" : "Wallet"}</b>
                <span className="mono pmenu-addr" title={walletAddress}>
                  {shortWallet(walletAddress)}
                </span>
                <svg
                  className="pmenu-end"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  {copied ? (
                    <path d="M3.5 8.5l3 3 6-7" />
                  ) : (
                    <>
                      <rect x="5.5" y="5.5" width="8" height="8" rx="1.5" />
                      <path d="M3 10.5V4a1.5 1.5 0 0 1 1.5-1.5H11" />
                    </>
                  )}
                </svg>
              </DropdownMenu.Item>
            )}

            {deposit && (
              <DropdownMenu.Item
                className="pmenu-row pmenu-deposit"
                onSelect={() => deposit.open()}
              >
                <svg
                  className="pmenu-start"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M8 2.5v8M4.5 7 8 10.5 11.5 7M2.5 13.5h11" />
                </svg>
                <span>Deposit</span>
                <span className="num" style={{ marginLeft: "auto" }}>
                  {deposit.balance}
                </span>
              </DropdownMenu.Item>
            )}

            {/* Where the header has no room for the switch (bench.css: .pmenu-theme). */}
            <ThemeMenuItem withWallet={deposit !== undefined} />

            {walletAddress && (
              <DropdownMenu.Item
                className="pmenu-row"
                onSelect={() => setWithdrawOpen(true)}
              >
                <svg
                  className="pmenu-start"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M8 10.5v-8M4.5 6 8 2.5 11.5 6M2.5 13.5h11" />
                </svg>
                <span>Withdraw</span>
              </DropdownMenu.Item>
            )}

            <DropdownMenu.Item asChild className="pmenu-row">
              <Link prefetch={false} href="/settings">
                {/* A gear wheel: the circle with rays it was is the header's sun (UI round 6, 2026-11-23). */}
                <svg
                  className="pmenu-start"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M6.81 3.25L6.93 1.59A6.5 6.5 0 0 1 9.07 1.59L9.19 3.25A4.9 4.9 0 0 1 10.52 3.8L11.77 2.71A6.5 6.5 0 0 1 13.29 4.23L12.2 5.48A4.9 4.9 0 0 1 12.75 6.81L14.41 6.93A6.5 6.5 0 0 1 14.41 9.07L12.75 9.19A4.9 4.9 0 0 1 12.2 10.52L13.29 11.77A6.5 6.5 0 0 1 11.77 13.29L10.52 12.2A4.9 4.9 0 0 1 9.19 12.75L9.07 14.41A6.5 6.5 0 0 1 6.93 14.41L6.81 12.75A4.9 4.9 0 0 1 5.48 12.2L4.23 13.29A6.5 6.5 0 0 1 2.71 11.77L3.8 10.52A4.9 4.9 0 0 1 3.25 9.19L1.59 9.07A6.5 6.5 0 0 1 1.59 6.93L3.25 6.81A4.9 4.9 0 0 1 3.8 5.48L2.71 4.23A6.5 6.5 0 0 1 4.23 2.71L5.48 3.8A4.9 4.9 0 0 1 6.81 3.25Z" />
                  <circle cx="8" cy="8" r="2" />
                </svg>
                <b>Settings</b>
                <svg
                  className="pmenu-end"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M6 3.5 10.5 8 6 12.5" />
                </svg>
              </Link>
            </DropdownMenu.Item>

            {/* Where the header has no room for its button (bench.css: .pmenu-how). */}
            <HowItWorksMenuItem withWallet={deposit !== undefined} />

            {/* Bench's docs, in the same tab (the user, 2026-12-02: "Docs should not be opening in a new tab, staying in the same one"; a new tab since UI round 6, 2026-11-23); the footer links there too. */}
            <DropdownMenu.Item asChild className="pmenu-row">
              <Link prefetch={false} href="/docs">
                <svg
                  className="pmenu-start"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M4 1.75h5.25L12 4.5v9.75H4Z" />
                  <path d="M9.25 1.75V4.5H12M6.25 8.25h3.5M6.25 10.75h3.5" />
                </svg>
                <b>Docs</b>
                <svg
                  className="pmenu-end"
                  viewBox="0 0 16 16"
                  aria-hidden="true"
                >
                  <path d="M6 3.5 10.5 8 6 12.5" />
                </svg>
              </Link>
            </DropdownMenu.Item>

            <DropdownMenu.Item
              className="pmenu-row"
              disabled={signingOut}
              onSelect={(event) => {
                event.preventDefault();
                void handleSignOut();
              }}
            >
              <span>{signingOut ? "Signing out…" : "Sign out"}</span>
            </DropdownMenu.Item>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      {walletAddress && (
        <WithdrawDialog
          open={withdrawOpen}
          onOpenChange={setWithdrawOpen}
          walletAddress={walletAddress}
        />
      )}
    </>
  );
}
