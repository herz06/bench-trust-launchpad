"use client";

import { useState } from "react";
import { GuideDialog, type GuidePage } from "./how-it-works-dialog";
import order from "./assets/guide/trusted-sale-1.png";
import price from "./assets/guide/trusted-sale-2.png";
import fill from "./assets/guide/trusted-sale-3.png";

/**
 * "How the Trusted Sale works": the "i" in front of the sale page's Trusted
 * Sale heading opens it (the user, 2026-12-09: "it should be an information
 * button for people who join a trusted sale and want to know whats going
 * on"). Three pages, as How it works has them ("make it the three buttons
 * like the other how it works"), in the words the user kept that day ("turn
 * these three into cards, delete the rest of the text. Header should be How
 * it works The Price and The Fill"), cut further at their word since. The
 * Price's 100 SOL start is the template's (docs/creator-withdrawal-model.md,
 * Template).
 *
 * Every page has a picture at 1068 x 720, as How it works's do ("also add
 * small images taken from the UI that represent it"). The first two are
 * pieces of the sale's page, drawn in its own markup and stylesheet: the
 * deposit box with a trust level, and the sale's figures as a phone shows
 * them. Their example is a 100 SOL sale at $150 a SOL, with an order of
 * 4 SOL ($600) and a level of $30,000; its figures are what the app's own
 * functions give (projectedOpening, formatUsd), the launch's fee in. The
 * Fill's is a chart in the same style ("it should symbolize equal buy ins
 * at the curve"): the price rising as SOL goes in, each step's SOL split
 * equally among the orders still buying, until one is full and the sale
 * reaches another's trust level.
 */
const PAGES = [
  {
    image: order,
    title: "How it works",
    description:
      'A deposit is an order: SOL plus a trust level, the biggest the Trusted Sale may grow while you still buy. Your level stays hidden until the close, and "No limit" buys in full. You can withdraw until the owner closes the sale.',
  },
  {
    image: price,
    title: "The Price",
    description:
      "Every token starts at a 100 SOL market cap, and its price rises as SOL goes in. The Max figures on this page assume every order fills.",
  },
  {
    image: fill,
    title: "The Fill",
    description:
      "At the close, the sale fills from 0 upward. Each new bit of SOL is split equally among the orders still buying. An order stops when it's full or when the sale reaches its trust level, and gets back what it didn't buy.",
  },
] as const satisfies readonly GuidePage[];

/** The "i" before the panel's heading, and the guide it opens; the focus comes back to the "i" when it closes. */
export function TrustedSaleInfo() {
  const [open, setOpen] = useState(false);
  return (
    <GuideDialog
      name="How the Trusted Sale works"
      pages={PAGES}
      open={open}
      onOpenChange={setOpen}
      trigger={
        <button
          type="button"
          className="ts-info-btn"
          aria-label="How the Trusted Sale works"
          title="How the Trusted Sale works"
        >
          <svg
            viewBox="0 0 24 24"
            width="18"
            height="18"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="9.5" />
            <path d="M12 11v5.5M12 7.6h.01" />
          </svg>
        </button>
      }
    />
  );
}
