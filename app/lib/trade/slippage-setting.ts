import {
  DEFAULT_SLIPPAGE_BPS,
  MAX_SLIPPAGE_BPS,
  MIN_SLIPPAGE_BPS,
} from "./quote";

/**
 * The slippage a member allows their trades (docs/creator-withdrawal-model.md,
 * Fees: Slippage): chosen in the trade box, from 0.1% to 25%, and kept in
 * this browser only. Bench is never told. A trade that would fill more than
 * that much worse than its quote is refused (quote.ts: minimumOut).
 *
 * - **Where:** `localStorage`, as whole basis points ("250"). Every access is
 *   in try/catch: storage can be missing or blocked (a private window, a
 *   browser's settings). The choice then holds for the visit, and the next
 *   one starts at the default.
 * - **Anything unexpected is the default:** an item that isn't a whole
 *   number of basis points within the bounds counts as nothing kept.
 */

/** The item's name in localStorage. */
export const SLIPPAGE_STORAGE_KEY = "bench-slippage-bps";

/**
 * Above this the trade box says, in one line, that a bot can take up to
 * that share of the trade: 10%, the highest of the presets.
 */
export const SLIPPAGE_WARNING_ABOVE_BPS = 1_000n;

/** What the setting needs of `localStorage`: tests pass their own. */
export type SlippageStorage = Pick<Storage, "getItem" | "setItem">;

/** Whether a trade may be made with `bps` of slippage. */
export function isSlippageBps(bps: bigint): boolean {
  return bps >= MIN_SLIPPAGE_BPS && bps <= MAX_SLIPPAGE_BPS;
}

/** A slippage as the trade box writes it: "2.5%", "0.1%", "12.25%". */
export function slippageLabel(bps: bigint): string {
  const hundredths = bps % 100n;
  if (hundredths === 0n) return `${bps / 100n}%`;
  const fraction = hundredths.toString().padStart(2, "0").replace(/0$/, "");
  return `${bps / 100n}.${fraction}%`;
}

/**
 * A slippage typed in percent ("3", "0.5", "12.25", a "%" after it or not),
 * in basis points. Null for anything else, and for a value outside 0.1% to
 * 25%.
 */
export function slippageFromPercent(text: string): bigint | null {
  const typed = /^([0-9]{1,2})(?:\.([0-9]{0,2}))?%?$/.exec(text.trim());
  if (!typed) return null;
  const bps = BigInt(typed[1]) * 100n + BigInt((typed[2] ?? "").padEnd(2, "0"));
  return isSlippageBps(bps) ? bps : null;
}

/** What the trade box reads and writes the member's slippage through. Never throws. */
export type SlippageSetting = {
  /**
   * The member's slippage, in basis points: what they chose on this page,
   * else what the browser keeps, else the default.
   */
  read(): bigint;
  /** Keeps `bps` as the member's slippage; one outside the bounds is ignored. */
  write(bps: bigint): void;
  /** Tells `listener` of every choice made on this page. Returns how to stop. */
  subscribe(listener: () => void): () => void;
};

/** The setting over `storage`, which gives null where there is none to use. */
export function createSlippageSetting(
  storage: () => SlippageStorage | null
): SlippageSetting {
  /**
   * The choice made on this page. It holds where the browser keeps nothing,
   * or couldn't keep it (its storage full).
   */
  let chosen: bigint | null = null;
  const listeners = new Set<() => void>();
  const kept = (): bigint | null => {
    try {
      const item = storage()?.getItem(SLIPPAGE_STORAGE_KEY) ?? null;
      if (item === null || !/^[0-9]{1,5}$/.test(item)) return null;
      const bps = BigInt(item);
      return isSlippageBps(bps) ? bps : null;
    } catch {
      return null;
    }
  };
  return {
    read: () => chosen ?? kept() ?? DEFAULT_SLIPPAGE_BPS,
    write(bps) {
      if (!isSlippageBps(bps)) return;
      chosen = bps;
      try {
        storage()?.setItem(SLIPPAGE_STORAGE_KEY, bps.toString());
      } catch {
        // Blocked or full: the choice holds for this visit only.
      }
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** This browser's own: its localStorage, where it has one and gives it. */
export const slippageSetting = createSlippageSetting(() => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
});
