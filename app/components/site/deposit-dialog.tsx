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
 * The member's own wallet address, to send SOL to from outside: as a QR
 * code and as text to copy (docs/README__Bench.md, Header: deposits need to
 * be SOL on Solana). It names the cluster the app runs on, so nobody sends
 * real SOL to a devnet wallet, and shows the address only once it knows
 * that cluster (`cluster`; null while the trade config isn't loaded).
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
      title={cluster ? `Deposit ${cluster} SOL` : "Deposit SOL"}
      description={
        cluster
          ? `Send SOL on Solana ${clusterName(cluster)} to this wallet address.`
          : "Send SOL on Solana to this wallet address."
      }
    >
      {/* The address only with its cluster: nobody sends real SOL to it by mistake. */}
      {cluster === null ? (
        <p className="m-0 text-center text-sm text-[#002B2F]/60" role="status">
          Loading…
        </p>
      ) : (
        <div className="flex flex-col items-center">
          <div className="rounded-2xl border border-[#002B2F]/10 bg-white p-3 shadow-[0_8px_30px_rgba(0,43,47,0.08)]">
            <QRCodeSVG
              value={walletAddress}
              size={208}
              level="M"
              marginSize={1}
              bgColor="#ffffff"
              fgColor="#002B2F"
              title={
                cluster
                  ? `${clusterName(cluster)} SOL deposit address`
                  : "SOL deposit address"
              }
            />
          </div>

          <button
            type="button"
            onClick={() => void copyAddress()}
            className={`group mt-5 flex w-full items-center gap-3 rounded-xl border px-4 py-3 text-left transition ${
              copied
                ? "border-[#008B7F]/25 bg-[#F0F9F6]"
                : "border-[#002B2F]/10 bg-[#F4F8F7] hover:border-[#008B7F]/30 hover:bg-[#EDF6F4]"
            }`}
            aria-label={
              copied ? "Deposit address copied" : "Copy deposit address"
            }
          >
            <span
              className="min-w-0 flex-1 truncate font-mono text-xs text-[#002B2F]/75"
              title={walletAddress}
            >
              {walletAddress}
            </span>
            <span
              className={`shrink-0 ${copied ? "text-[#00766C]" : "text-[#002B2F]/45 group-hover:text-[#00766C]"}`}
            >
              <CopyIcon copied={copied} />
            </span>
          </button>
          <p
            aria-live="polite"
            className="mt-2 min-h-5 text-xs font-medium text-[#00766C]"
          >
            {copied ? "Address copied" : "Click the address to copy it"}
          </p>
        </div>
      )}
    </ResponsiveDialog>
  );
}
