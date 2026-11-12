"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import { Drawer } from "vaul";

const DESKTOP_QUERY = "(min-width: 640px)";

function subscribeToDesktopChange(notify: () => void) {
  const mediaQuery = window.matchMedia(DESKTOP_QUERY);
  mediaQuery.addEventListener("change", notify);
  return () => mediaQuery.removeEventListener("change", notify);
}

function getDesktopSnapshot() {
  return window.matchMedia(DESKTOP_QUERY).matches;
}

function useIsDesktop() {
  return useSyncExternalStore(
    subscribeToDesktopChange,
    getDesktopSnapshot,
    () => false
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="h-5 w-5">
      <path
        d="m5 5 10 10M15 5 5 15"
        fill="none"
        stroke="currentColor"
        strokeLinecap="round"
        strokeWidth="1.5"
      />
    </svg>
  );
}

function ExpandIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg viewBox="0 0 20 20" aria-hidden="true" className="h-5 w-5">
      {expanded ? (
        <path
          d="M8 3v5H3m9 9v-5h5M3 8l5-5m4 14 5-5"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
      ) : (
        <path
          d="M7 3H3v4m10 10h4v-4M3 7l5-5m4 16 5-5"
          fill="none"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
      )}
    </svg>
  );
}

export function ResponsiveDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  expanded = false,
  onExpandedChange,
  blocking = false,
  edgeToEdge = false,
  titleHidden = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children: ReactNode;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  blocking?: boolean;
  edgeToEdge?: boolean;
  titleHidden?: boolean;
}) {
  const isDesktop = useIsDesktop();
  const overlayClassName = blocking
    ? "fixed inset-0 z-[200] bg-[#002B2F]/25 backdrop-blur-md"
    : "fixed inset-0 z-50 bg-[#002B2F]/35 backdrop-blur-[2px]";
  const contentLayer = blocking ? "z-[201]" : "z-50";
  const surface = blocking
    ? "border border-white/70 bg-white/95 shadow-[0_30px_90px_rgba(0,43,47,0.22)]"
    : "bg-white shadow-[0_24px_80px_rgba(0,43,47,0.24)]";
  const expandButton = onExpandedChange && (
    <button
      type="button"
      onClick={() => onExpandedChange(!expanded)}
      className="absolute left-4 top-4 grid h-8 w-8 place-items-center rounded-full text-[#002B2F]/45 transition hover:bg-[#F3F8F7] hover:text-[#002B2F]"
      aria-label={expanded ? "Exit full screen" : "Expand terms"}
    >
      <ExpandIcon expanded={expanded} />
    </button>
  );

  if (isDesktop) {
    return (
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay className={overlayClassName} />
          <Dialog.Content
            className={`${contentLayer} ${surface} fixed text-[#002B2F] outline-none ${
              edgeToEdge ? "overflow-hidden p-0" : "p-6"
            } ${
              expanded
                ? "inset-0 rounded-none"
                : "left-1/2 top-1/2 w-[min(calc(100%-32px),420px)] -translate-x-1/2 -translate-y-1/2 rounded-3xl"
            }`}
          >
            <Dialog.Title
              className={
                titleHidden
                  ? "sr-only"
                  : "text-center text-xl font-medium tracking-[-0.025em]"
              }
            >
              {title}
            </Dialog.Title>
            {description && (
              <Dialog.Description className="mt-2 text-center text-sm text-[#002B2F]/55">
                {description}
              </Dialog.Description>
            )}
            <div className={edgeToEdge ? "" : "mt-6"}>{children}</div>
            {expandButton}
            <Dialog.Close
              className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-[#002B2F]/45 transition hover:bg-[#F3F8F7] hover:text-[#002B2F]"
              aria-label="Close"
            >
              <CloseIcon />
            </Dialog.Close>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    );
  }

  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange}>
      <Drawer.Portal>
        <Drawer.Overlay className={overlayClassName} />
        <Drawer.Content
          className={`${contentLayer} ${surface} fixed pb-[max(1.25rem,env(safe-area-inset-bottom))] text-[#002B2F] outline-none ${
            edgeToEdge ? "overflow-hidden px-0" : "px-5"
          } ${
            expanded
              ? "inset-0 pt-6"
              : `inset-x-0 bottom-0 rounded-t-[28px] ${edgeToEdge ? "pt-0" : "pt-3"}`
          }`}
        >
          {!expanded && (
            <div
              className={
                edgeToEdge
                  ? "absolute left-1/2 top-3 z-10 h-1.5 w-11 -translate-x-1/2 rounded-full bg-white/65 shadow-sm"
                  : "mx-auto mb-5 h-1.5 w-11 rounded-full bg-[#002B2F]/15"
              }
            />
          )}
          <Drawer.Title
            className={
              titleHidden
                ? "sr-only"
                : "text-center text-xl font-medium tracking-[-0.025em]"
            }
          >
            {title}
          </Drawer.Title>
          {description && (
            <Drawer.Description className="mt-2 text-center text-sm text-[#002B2F]/55">
              {description}
            </Drawer.Description>
          )}
          <div className={edgeToEdge ? "" : "mt-6"}>{children}</div>
          {expandButton}
          <Drawer.Close
            className="absolute right-4 top-4 grid h-8 w-8 place-items-center rounded-full text-[#002B2F]/45 transition hover:bg-[#F3F8F7] hover:text-[#002B2F]"
            aria-label="Close"
          >
            <CloseIcon />
          </Drawer.Close>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}
