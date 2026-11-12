"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { DropdownMenu } from "radix-ui";
import { useSession } from "@/app/lib/session/session";
import { Avatar } from "./bench-ui";

function shortWallet(address: string) {
  return `${address.slice(0, 8)}...${address.slice(-8)}`;
}

export function ProfileMenu({
  handle,
  image,
  walletAddress,
  active,
}: {
  /** Includes the leading @. */
  handle: string;
  image: string | null | undefined;
  /** The member's own wallet; null only while they have none. */
  walletAddress: string | null;
  active: boolean;
}) {
  const { signOut } = useSession();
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
    <DropdownMenu.Root modal={false}>
      <DropdownMenu.Trigger asChild>
        <button
          type="button"
          className={`wallet who-btn ${active ? "on" : ""}`}
          aria-label="Open account menu"
        >
          <Avatar handle={handle} url={image} size="sm" />
          <span className="mono">{handle}</span>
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
              <svg className="pmenu-end" viewBox="0 0 16 16" aria-hidden="true">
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
              <span className="pmenu-wallet">
                <small>{copied ? "Copied" : "Wallet"}</small>
                <span className="mono" title={walletAddress}>
                  {shortWallet(walletAddress)}
                </span>
              </span>
              <svg className="pmenu-end" viewBox="0 0 16 16" aria-hidden="true">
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

          <DropdownMenu.Item asChild className="pmenu-row">
            <Link prefetch={false} href="/settings">
              <svg
                className="pmenu-start"
                viewBox="0 0 16 16"
                aria-hidden="true"
              >
                <circle cx="8" cy="8" r="2.25" />
                <path d="M8 1.75v1.6M8 12.65v1.6M1.75 8h1.6M12.65 8h1.6M3.6 3.6l1.13 1.13M11.27 11.27l1.13 1.13M3.6 12.4l1.13-1.13M11.27 4.73l1.13-1.13" />
              </svg>
              <b>Settings</b>
              <svg className="pmenu-end" viewBox="0 0 16 16" aria-hidden="true">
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
  );
}
