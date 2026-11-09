import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PullKeysDev } from "./pull-keys-dev";

/**
 * Dev page for pull-key registration (docs/connections-and-approvals.md,
 * Wallet authority): dev members, real passkeys, the relay. `*.dev.tsx` files
 * are routes only in dev builds (next.config.ts, pageExtensions), so this page
 * doesn't exist in production; the check below is a second guard.
 */
export const metadata: Metadata = { title: "Pull keys (dev)" };

export default function PullKeysDevPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <PullKeysDev />;
}
