"use client";

import Image from "next/image";
import { useState } from "react";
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
  const [pageIndex, setPageIndex] = useState(0);
  const page = pages[pageIndex] ?? pages[0];
  const last = pageIndex === pages.length - 1;

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) setPageIndex(0);
    onOpenChange(nextOpen);
  }

  return (
    <Dialog.Root open={open} onOpenChange={handleOpenChange}>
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
            <p>{page.description}</p>
          </div>
          <div className="how-dots">
            {pages.map((item, index) => (
              <button
                key={item.title}
                type="button"
                className={index === pageIndex ? "on" : ""}
                onClick={() => setPageIndex(index)}
                aria-label={`How it works, page ${index + 1} of ${pages.length}`}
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
