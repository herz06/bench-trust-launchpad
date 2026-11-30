import { describe, expect, test } from "bun:test";
import {
  BUY_WARNING_KEY,
  buyWarningHidden,
  hideBuyWarning,
  type BuyWarningStorage,
} from "./buy-warning";

function memoryStorage(): BuyWarningStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => {
      items.set(name, value);
    },
  };
}

const blocked: BuyWarningStorage = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
};

describe("Don't show this again, before a buy", () => {
  test("shown until the member ticks it, then skipped in this browser", () => {
    const storage = memoryStorage();
    expect(buyWarningHidden(storage)).toBe(false);
    hideBuyWarning(storage);
    expect(storage.items.get(BUY_WARNING_KEY)).toBe("1");
    expect(buyWarningHidden(storage)).toBe(true);
  });

  test("a browser without storage, or one that blocks it, always shows it and throws nothing", () => {
    expect(buyWarningHidden(null)).toBe(false);
    expect(buyWarningHidden(blocked)).toBe(false);
    expect(() => hideBuyWarning(blocked)).not.toThrow();
    expect(() => hideBuyWarning(null)).not.toThrow();
  });
});
