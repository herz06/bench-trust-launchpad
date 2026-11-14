"use client";

import Link from "next/link";
import { BackIcon } from "./bench-ui";

/** The page a visitor came from, which a token page's back link leads to. */
export type From = "trade" | "connect" | "profile" | "portfolio";

const FROM_LABEL: Record<From, string> = {
  trade: "Trade",
  connect: "Connections",
  profile: "Profile",
  portfolio: "Portfolio",
};
const FROM_HREF: Record<From, string> = {
  trade: "/trade",
  connect: "/",
  profile: "/profile",
  // My Portfolio is the profile's second tab (decided 2026-11-14).
  portfolio: "/profile?tab=portfolio",
};

/** The way back from a token's page, live or not, to where its visitor came from. */
export function BackLink({ from }: { from: From }) {
  return (
    <Link
      className="back"
      href={FROM_HREF[from]}
      aria-label={`Back to ${FROM_LABEL[from]}`}
      style={{ textDecoration: "none" }}
    >
      <BackIcon />
      {FROM_LABEL[from]}
    </Link>
  );
}
