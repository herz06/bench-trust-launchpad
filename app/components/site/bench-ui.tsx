"use client";

/* eslint-disable @next/next/no-img-element -- avatars come from any X CDN host and are small */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { avatarSources } from "@/app/lib/avatar";
import {
  badgeLabel,
  badgeWords,
  type BadgeCount,
  type SeenKind,
} from "@/app/lib/badges/seen";
import { sparkShape } from "@/app/lib/market/spark";
import { shortAddress } from "@/app/lib/short-address";
import { Dialog, Tooltip } from "radix-ui";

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

/** Why a locked part of the site is locked (decided 2026-11-14). */
export const INVITE_TIP = "You need an invite to unlock this";

/** Why Connections is locked for a visitor who isn't signed in (the user, 2026-12-01: "when hovering it should say 'sign in to view'"). */
export const SIGN_IN_TIP = "Sign in to view";

/** A small padlock. */
export function LockIcon() {
  return (
    <svg className="lock-ic" viewBox="0 0 16 16" aria-hidden="true">
      <rect x="3.25" y="7" width="9.5" height="6.75" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </svg>
  );
}

/**
 * A short note for `children` on hover, on focus and on a tap, since a
 * phone has no hover; drawn outside the page's boxes, which may scroll or
 * cut it off. `children` is one element that can take focus.
 */
export function TapTooltip({
  tip,
  children,
}: {
  tip: ReactNode;
  children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  return (
    <Tooltip.Provider delayDuration={100}>
      <Tooltip.Root open={open} onOpenChange={setOpen}>
        <Tooltip.Trigger
          asChild
          onClick={(event) => {
            // Kept open after a tap, which would otherwise close it.
            event.preventDefault();
            setOpen(true);
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => setOpen(false), 2500);
          }}
        >
          {children}
        </Tooltip.Trigger>
        <Tooltip.Portal>
          <Tooltip.Content className="bstack-tip" side="top" sideOffset={6}>
            {tip}
          </Tooltip.Content>
        </Tooltip.Portal>
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

/**
 * A tab that opens once someone invites the member (decided 2026-11-14), or,
 * for a visitor, once they sign in (`tip`: SIGN_IN_TIP): its name with a
 * small lock, going nowhere; why it is locked shows below it on hover, on
 * focus and on a tap (TapTooltip).
 */
export function LockedTab({
  label,
  className = "",
  role,
  tip = INVITE_TIP,
}: {
  label: string;
  className?: string;
  /** "tab" inside a tablist. */
  role?: "tab";
  /** Why it is locked. Default: an invite is needed. */
  tip?: string;
}) {
  return (
    <TapTooltip tip={tip}>
      <button
        type="button"
        className={`locked ${className}`}
        role={role}
        aria-selected={role === "tab" ? false : undefined}
        aria-disabled="true"
        aria-label={`${label}: ${tip}`}
      >
        {label}
        <LockIcon />
      </button>
    </TapTooltip>
  );
}

/**
 * A token's 7-day line (app/lib/market/spark.ts): green where the newest
 * price is at least the oldest, red where it is lower; "—" where there is
 * no line (devnet, which GeckoTerminal doesn't follow).
 */
export function Spark({
  series,
  width = 96,
  height = 28,
}: {
  /** Dollar prices, oldest first. */
  series: readonly number[] | null | undefined;
  width?: number;
  height?: number;
}) {
  const shape = sparkShape(series, width, height);
  if (!shape) return <span className="note">—</span>;
  const color = shape.rising ? "var(--up)" : "var(--down)";
  return (
    <svg
      className="spark"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      aria-hidden="true"
    >
      <path d={shape.area} fill={color} opacity=".12" />
      <path d={shape.line} fill="none" stroke={color} strokeWidth="1.5" />
      <circle cx={shape.end[0]} cy={shape.end[1]} r="2.2" fill={color} />
    </svg>
  );
}

/** The loading sign: a small turning ring where a figure isn't read yet. */
export function LoadingSign({ label = "Loading" }: { label?: string }) {
  return <span className="ldr" role="status" aria-label={label} />;
}

/**
 * A small number beside a tab or a picture (app/lib/badges/seen.ts), and
 * its words for whoever can't see it. Nothing where there is none.
 */
export function CountBadge({
  kind,
  badge,
}: {
  kind: SeenKind;
  badge: BadgeCount | null;
}) {
  const label = badgeLabel(badge);
  if (label === null) return null;
  return (
    <>
      <span className="nbadge" aria-hidden="true">
        {label}
      </span>
      <span className="sr-only">, {badgeWords(kind, badge)}</span>
    </>
  );
}

/**
 * The image every Bench token carries (assets/token-image.png, on Arweave
 * since 2026-12-01): a 128-pixel copy, served by the app itself.
 */
export const TOKEN_IMAGE_SRC = "/media/token-image.png";

/** A token's own image, as round as a picture (token-avatar.tsx). */
export function TokenImage({ size = "" }: { size?: string }) {
  return (
    <span className={`av ${size} av-token`}>
      <img src={TOKEN_IMAGE_SRC} alt="" />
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
  full = false,
}: {
  address: string;
  /** What the address is, as in "Token address". */
  label: string;
  /** The whole address instead of its ends. */
  full?: boolean;
}) {
  const toast = useToast();
  return (
    <>
      <span className={full ? "mono addr-full" : "mono"} title={address}>
        {full ? address : shortAddress(address)}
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
