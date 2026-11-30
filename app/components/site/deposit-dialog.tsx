"use client";

import { useEffect, useRef, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { ResponsiveDialog } from "./ui/responsive-dialog";

function CopyIcon({ copied }: { copied: boolean }) {
  return copied ? (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="h-4 w-4">
      <path
        d="m4.5 10.25 3.25 3.25 7.75-7.75"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
        strokeWidth="1.75"
      />
    </svg>
  ) : (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="h-4 w-4">
      <rect
        x="6.5"
        y="6.5"
        width="9"
        height="9"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.5"
      />
      <path
        d="M4 12.5V5.75C4 4.78 4.78 4 5.75 4h6.75"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.5"
      />
    </svg>
  );
}

/** "devnet" as a name: "Devnet". */
function clusterName(cluster: string): string {
  return cluster.charAt(0).toUpperCase() + cluster.slice(1);
}

/**
 * The cluster a dialog names: a test cluster's, so nobody sends real SOL to
 * a devnet wallet. Mainnet isn't named: its SOL is simply SOL (decided
 * 2026-11-30, when mainnet became a cluster of the app).
 */
function namedCluster(cluster: string | null): string | null {
  return cluster === null || cluster === "mainnet" ? null : cluster;
}

/**
 * The member's own wallet address, to send SOL to from outside: as a QR
 * code and as text to copy (docs/README__Bench.md, Header: deposits need to
 * be SOL on Solana). It names a test cluster the app runs on, so nobody
 * sends real SOL to a devnet wallet (mainnet goes unnamed: `namedCluster`),
 * and shows the address only once it knows the cluster (`cluster`; null
 * while the trade config isn't loaded).
 * Nothing is asked of anyone: the address is the member's own, from their
 * session.
 */
export function DepositDialog({
  open,
  onOpenChange,
  walletAddress,
  cluster,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  walletAddress: string;
  cluster: string | null;
}) {
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const named = namedCluster(cluster);

  useEffect(
    () => () => {
      clearTimeout(copyTimerRef.current);
    },
    []
  );

  async function copyAddress() {
    try {
      await navigator.clipboard.writeText(walletAddress);
    } catch {
      // The browser didn't allow it: the address stays on screen to copy by hand.
      return;
    }
    setCopied(true);
    clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1800);
  }

  return (
    <ResponsiveDialog
      open={open}
      onOpenChange={onOpenChange}
      title={named ? `Deposit ${named} SOL` : "Deposit SOL"}
      description={
        named
          ? `Send SOL on Solana ${clusterName(named)} to this wallet address.`
          : "Send SOL on Solana to this wallet address."
      }
    >
      {/* The address only with its cluster: nobody sends real SOL to it by mistake. */}
      {cluster === null ? (
        <p className="m-0 text-center text-sm text-ink/60" role="status">
          Loading…
        </p>
      ) : (
        <div className="flex flex-col items-center">
          <div className="rounded-2xl border border-ink/10 bg-white p-3 [box-shadow:var(--sh-qr)]">
            <QRCodeSVG
              value={walletAddress}
              size={208}
              level="M"
              marginSize={1}
              bgColor="#ffffff"
              fgColor="#002B2F"
              title={
                named
                  ? `${clusterName(named)} SOL deposit address`
                  : "SOL deposit address"
              }
            />
          </div>

          <button
            type="button"
            onClick={() => void copyAddress()}
            className={`group mt-5 flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition ${
              copied
                ? "border-brand/25 bg-ok-soft"
                : "border-ink/10 bg-field hover:border-brand/30 hover:bg-field-hover"
            }`}
            aria-label={
              copied ? "Deposit address copied" : "Copy deposit address"
            }
          >
            <span
              className="min-w-0 flex-1 truncate font-mono text-xs text-ink/75"
              title={walletAddress}
            >
              {walletAddress}
            </span>
            <span
              className={`shrink-0 ${copied ? "text-brand-strong" : "text-ink/45 group-hover:text-brand-strong"}`}
            >
              <CopyIcon copied={copied} />
            </span>
          </button>
          <p
            aria-live="polite"
            className="mt-2 min-h-5 text-xs font-medium text-brand-strong"
          >
            {copied ? "Address copied" : "Click the address to copy it"}
          </p>
        </div>
      )}
    </ResponsiveDialog>
  );
}
