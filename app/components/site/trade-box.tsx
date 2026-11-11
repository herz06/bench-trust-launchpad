"use client";

import type { MarketTokenPayload } from "@/app/lib/market/types";

/**
 * Buying and selling a live token. Until its parts are in (the quote, the
 * transaction, the checks before signing), the box says so.
 */
export function TradeBox({ market }: { market: MarketTokenPayload }) {
  return (
    <div className="trade-box">
      <p className="note" style={{ margin: 0 }}>
        Buying and selling TT {market.token.number} is being built.
      </p>
    </div>
  );
}
