import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { MarketDev } from "./market-dev";

/**
 * Dev page for the market's numbers (docs/docs-index.md, step 8): every live
 * token's price, market cap and "trusted with" as Bench's routes give them,
 * a token's pulls, fees and checks as Bench has stored them, and
 * GeckoTerminal's and Birdeye's embedded charts for any mainnet token. `*.dev.tsx` files are routes only in
 * dev builds (next.config.ts, pageExtensions), so this page doesn't exist in
 * production; the check below is a second guard. The real token pages come
 * with step 9.
 */
export const metadata: Metadata = { title: "Market (dev)" };

export default function MarketDevPage() {
  if (process.env.NODE_ENV === "production") notFound();
  return <MarketDev />;
}
