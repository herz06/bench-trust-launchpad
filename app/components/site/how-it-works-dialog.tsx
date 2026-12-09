"use client";

import Image, { type StaticImageData } from "next/image";
import { useState, type ReactNode } from "react";
import { Dialog } from "radix-ui";
import page1 from "./assets/guide/page1.png";
import page2 from "./assets/guide/page2.png";
import page3 from "./assets/guide/page3.png";

/**
 * "How it works": the prototype's three pages, in the user's words of
 * 2026-11-30 (UI round 10). It opens from the header on every page since
 * 2026-12-06 (how-it-works-button.tsx); until then from a button on the
 * Connections page. The first page says
 * that connections put money into each other's Trusted Sale, and that a
 * live token's owner can take the money at any time
 * (docs/creator-withdrawal-model.md). The second says no more than that
 * who is behind a token stays hidden from outsiders: when that ends (a
 * published profile, a pull: docs/README__Bench.md, Profile) is no longer
 * said here.
 */
const pages = [
  {
    image: page1,
    title: "1. Trust someone",
    description:
      "Connect with people you trust, put money into their Trusted Sale and let them put money into yours. Remember: once a token is live, its owner can take the money at any time.",
  },
  {
    image: page2,
    title: "2. Your network is traded",
    description:
      "Bring your token to the open market. Who is behind it stays hidden from outsiders. Trading decisions are driven by the trust in your network.",
  },
  {
    image: page3,
    title: "3. Keep your trust",
    description:
      "Leave the money you’re trusted with untouched, grow your reputation and earn fees on every trade.",
  },
] as const;

export function HowItWorksDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <GuideDialog
      name="How it works"
      pages={pages}
      open={open}
      onOpenChange={onOpenChange}
    />
  );
}

/** A page of a guide: its picture, and its title and words under it. */
export type GuidePage = {
  readonly image: StaticImageData;
  readonly title: string;
  readonly description: string;
};

/**
 * A guide of a few pages, one at a time, with a dot for each and Previous
 * and Next ("Got it" on the last): How it works's, and since 2026-12-09
 * the Trusted Sale's (trusted-sale-info.tsx). It opens on its first page
 * each time. The words of every page are laid under the shown one,
 * unseen, so the pop-up keeps one height from page to page. `trigger`: a
 * button that opens it, which gets the focus back once it closes.
 */
export function GuideDialog({
  name,
  pages: guide,
  open,
  onOpenChange,
  trigger,
}: {
  /** What the guide is called: its dots say "<name>, page 1 of 3". */
  name: string;
  pages: readonly GuidePage[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger?: ReactNode;
}) {
  const [pageIndex, setPageIndex] = useState(0);
  const page = guide[pageIndex] ?? guide[0];
  const last = pageIndex === guide.length - 1;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) setPageIndex(0);
    onOpenChange(nextOpen);
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
      {trigger && <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>}
      <Dialog.Portal>
        <Dialog.Overlay className="scrim how-scrim" />
        <Dialog.Content className="how" aria-describedby={undefined}>
          <Image
            className="how-img"
            src={page.image}
            alt=""
            width={1068}
            height={720}
            sizes="(min-width: 640px) 420px, 100vw"
          />
          <div className="how-body" aria-live="polite">
            <Dialog.Title asChild>
              <h2>{page.title}</h2>
            </Dialog.Title>
            <div className="how-stack">
              <p>{page.description}</p>
              {guide.map((item) => (
                <p key={item.title} className="how-sizer" aria-hidden="true">
                  {item.description}
                </p>
              ))}
            </div>
          </div>
          <div className="how-dots">
            {guide.map((item, index) => (
              <button
                key={item.title}
                type="button"
                className={index === pageIndex ? "on" : ""}
                onClick={() => setPageIndex(index)}
                aria-label={`${name}, page ${index + 1} of ${guide.length}`}
                aria-current={index === pageIndex ? "step" : undefined}
              />
            ))}
          </div>
          <div className="how-acts">
            <button
              type="button"
              className="how-prev"
              disabled={pageIndex === 0}
              onClick={() => setPageIndex((current) => current - 1)}
            >
              Previous
            </button>
            <button
              type="button"
              className="how-next"
              onClick={() =>
                last
                  ? handleOpenChange(false)
                  : setPageIndex((current) => current + 1)
              }
            >
              {last ? "Got it" : "Next"}
            </button>
          </div>
          <Dialog.Close className="how-x" aria-label="Close">
            <svg
              viewBox="0 0 24 24"
              width="16"
              height="16"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              aria-hidden="true"
            >
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </Dialog.Close>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
