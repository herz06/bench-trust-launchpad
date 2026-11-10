import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PullDev } from "./pull-dev";

/**
 * Dev page for the pull (docs/creator-withdrawal-model.md, Pull without
 * warning): the member signed in with X pulls their own token's liquidity
 * with a real passkey, through the browser's own code and Bench's relay.
 * `*.dev.tsx` files are routes only in dev builds (next.config.ts,
 * pageExtensions), so this page doesn't exist in production; the check below
 * is a second guard. The real button and its page come with step 9.
 */
export const metadata: Metadata = { title: "Pull (dev)" };

export default function PullDevPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <PullDev />;
}
