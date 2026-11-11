"use client";

/* eslint-disable @next/next/no-img-element -- avatars come from any X CDN host and are small */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { avatarSources } from "@/app/lib/avatar";
import { shortAddress } from "@/app/lib/short-address";
import { Dialog } from "radix-ui";

const hues = [
  "#008B7F",
  "#0E6E68",
  "#1F5F7A",
  "#3D6B4F",
  "#6B5A2E",
  "#5B3F6E",
  "#7A3F45",
  "#2F4F6F",
  "#14706B",
  "#456B2F",
];

function hueFor(handle: string) {
  return hues[
    [...handle].reduce((sum, c) => sum + c.charCodeAt(0), 0) % hues.length
  ];
}

export function Avatar({
  handle,
  url,
  size = "",
}: {
  handle: string;
  url?: string | null;
  size?: string;
}) {
  // Picture links go stale when someone changes their X photo, so fall back rather than show nothing.
  const [failed, setFailed] = useState({ url, count: 0 });
  const failures = failed.url === url ? failed.count : 0;
  const source = avatarSources(url)[failures];
  return (
    <span className={`av ${size}`} style={{ background: hueFor(handle) }}>
      {source ? (
        <img
          src={source}
          alt=""
          referrerPolicy="no-referrer"
          onError={() => setFailed({ url, count: failures + 1 })}
        />
      ) : (
        handle.replace("@", "").slice(0, 2).toUpperCase()
      )}
    </span>
  );
}

export function AnonAvatar({ size = "" }: { size?: string }) {
  return <span className={`av anon ${size}`}>?</span>;
}

export function XLogoIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <path
        fill="currentColor"
        d="M17.75 3h3.07l-6.7 7.66L22 21h-6.17l-4.83-6.32L5.48 21H2.4l7.17-8.2L2 3h6.32l4.37 5.78L17.75 3Zm-1.08 16.18h1.7L7.4 4.73H5.58l11.09 14.45Z"
      />
    </svg>
  );
}

export function XLink({ handle }: { handle: string }) {
  const clean = handle.replace(/^@/, "");
  return (
    <a
      className="xlink"
      href={`https://x.com/${encodeURIComponent(clean)}`}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`@${clean} on X`}
      onClick={(event) => event.stopPropagation()}
    >
      <XLogoIcon size={12} />
    </a>
  );
}

export function BackIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      width="18"
      height="18"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M19 12H5M12 19l-7-7 7-7" />
    </svg>
  );
}

export function Modal({
  open,
  onClose,
  title,
  children,
  blocking = false,
  wide = false,
}: {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  children: ReactNode;
  /** Can't be dismissed with Escape or a click outside. */
  blocking?: boolean;
  wide?: boolean;
}) {
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="scrim" />
        <Dialog.Content
          className="modal"
          aria-describedby={undefined}
          style={wide ? { width: "min(460px, calc(100% - 32px))" } : undefined}
          onEscapeKeyDown={(event) => {
            if (blocking) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (blocking) event.preventDefault();
          }}
        >
          <Dialog.Title asChild>
            <h2>{title}</h2>
          </Dialog.Title>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

const ToastContext = createContext<(message: string) => void>(() => {});

export function useToast() {
  return useContext(ToastContext);
}

export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const toast = useCallback((next: string) => {
    setMessage(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(null), 3_200);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return (
    <ToastContext.Provider value={toast}>
      {children}
      {message && (
        <div className="toast" role="status">
          {message}
        </div>
      )}
    </ToastContext.Provider>
  );
}

/** A shortened address with a copy button. Safe inside clickable rows. */
export function CopyAddress({
  address,
  label,
}: {
  address: string;
  /** What the address is, as in "Token address". */
  label: string;
}) {
  const toast = useToast();
  return (
    <>
      <span className="mono" title={address}>
        {shortAddress(address)}
      </span>{" "}
      <button
        type="button"
        className="copy-addr"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={(event) => {
          event.stopPropagation();
          navigator.clipboard.writeText(address).then(
            () => toast(`${label} copied`),
            () => toast("Copy failed")
          );
        }}
        onKeyDown={(event) => event.stopPropagation()}
      >
        <svg
          viewBox="0 0 24 24"
          width="13"
          height="13"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15V5a2 2 0 0 1 2-2h10" />
        </svg>
      </button>
    </>
  );
}
