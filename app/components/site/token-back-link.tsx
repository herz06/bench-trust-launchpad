"use client";

import Link from "next/link";
import { BackIcon } from "./bench-ui";

/** The page a visitor came from, which a token page's back link leads to. */
export type From = "trade" | "connect" | "profile";

const FROM_LABEL: Record<From, string> = {
  trade: "Trade",
  connect: "Connections",
  profile: "Profile",
};
const FROM_HREF: Record<From, string> = {
  trade: "/trade",
  connect: "/",
  profile: "/profile",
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
