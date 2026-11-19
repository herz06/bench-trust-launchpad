/**
 * The slippage a member sets in the trade box, as this browser keeps it
 * (slippage-setting.ts): written as the box shows it, typed back, kept
 * between visits, and the default wherever the browser keeps nothing
 * usable. No network:
 *   bun test --conditions=react-server app/lib/trade/slippage-setting.test.ts
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_SLIPPAGE_BPS, SLIPPAGE_PRESETS_BPS } from "./quote";
import {
  createSlippageSetting,
  isSlippageBps,
  SLIPPAGE_STORAGE_KEY,
  SLIPPAGE_WARNING_ABOVE_BPS,
  slippageFromPercent,
  slippageLabel,
  slippageSetting,
  type SlippageStorage,
} from "./slippage-setting";

/** A storage over a map, as a browser's localStorage. */
function memory(items: Record<string, string> = {}) {
  const map = new Map(Object.entries(items));
  const storage: SlippageStorage = {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => void map.set(key, value),
  };
  return { storage, map };
}

describe("a slippage as the trade box writes it, and typed back", () => {
  test("the presets and the bounds, in percent, without trailing zeros", () => {
    expect(SLIPPAGE_PRESETS_BPS.map(slippageLabel)).toEqual([
      "0.5%",
      "1%",
      "2.5%",
      "5%",
      "10%",
    ]);
    expect(slippageLabel(10n)).toBe("0.1%");
    expect(slippageLabel(2_500n)).toBe("25%");
    expect(slippageLabel(375n)).toBe("3.75%");
    expect(slippageLabel(1_205n)).toBe("12.05%");
    expect(slippageLabel(DEFAULT_SLIPPAGE_BPS)).toBe("2.5%");
  });

  test("a value typed in percent, from 0.1% to 25%, to the hundredth", () => {
    for (const [typed, bps] of [
      ["3", 300n],
      ["0.5", 50n],
      ["0.1", 10n],
      ["12.25", 1_225n],
      ["25", 2_500n],
      ["25.00", 2_500n],
      [" 2.5 ", 250n],
      ["2.5%", 250n],
      // While a member is still typing "3.5".
      ["3.", 300n],
    ] as const)
      expect(slippageFromPercent(typed)).toBe(bps);
    // Every label typed back is the same slippage.
    for (const bps of [...SLIPPAGE_PRESETS_BPS, 10n, 375n, 2_500n])
      expect(slippageFromPercent(slippageLabel(bps))).toBe(bps);
  });

  test("anything else, and a value outside the bounds, is none", () => {
    for (const typed of [
      "",
      ".",
      "0",
      "0.09",
      "0.05",
      "25.01",
      "26",
      "100",
      "3.333",
      ".5",
      "1,5",
      "-1",
      "1e1",
      "abc",
      "%",
    ])
      expect(slippageFromPercent(typed)).toBeNull();
  });

  test("the bounds are 0.1% and 25%, and the line about bots comes above 10%", () => {
    expect([9n, 10n, 2_500n, 2_501n].map(isSlippageBps)).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(SLIPPAGE_WARNING_ABOVE_BPS).toBe(1_000n);
  });
});

describe("the member's slippage, kept in the browser", () => {
  test("the default until one is chosen; the choice from then on, and on the next visit", () => {
    const { storage, map } = memory();
    const setting = createSlippageSetting(() => storage);
    expect(setting.read()).toBe(DEFAULT_SLIPPAGE_BPS);
    setting.write(100n);
    expect(setting.read()).toBe(100n);
    expect(map.get(SLIPPAGE_STORAGE_KEY)).toBe("100");
    // A reload: a new page over the same storage.
    expect(createSlippageSetting(() => storage).read()).toBe(100n);
  });

  test("a slippage outside the bounds isn't kept", () => {
    const { storage, map } = memory();
    const setting = createSlippageSetting(() => storage);
    setting.write(1_000n);
    for (const bps of [0n, 9n, 2_501n, -250n]) setting.write(bps);
    expect(setting.read()).toBe(1_000n);
    expect(map.get(SLIPPAGE_STORAGE_KEY)).toBe("1000");
  });

  test("anything unexpected in the browser is the default", () => {
    for (const item of [
      "abc",
      "",
      "9",
      "2501",
      "250.5",
      "-250",
      " 250",
      "2.5%",
      '{"bps":250}',
      "999999",
    ]) {
      const { storage } = memory({ [SLIPPAGE_STORAGE_KEY]: item });
      expect(createSlippageSetting(() => storage).read()).toBe(
        DEFAULT_SLIPPAGE_BPS
      );
    }
  });

  test("a browser that keeps nothing: the choice holds for the visit, and the next one starts at the default", () => {
    const blocked: SlippageStorage = {
      getItem: () => {
        throw new Error("SecurityError");
      },
      setItem: () => {
        throw new Error("SecurityError");
      },
    };
    for (const storage of [() => null, () => blocked]) {
      const setting = createSlippageSetting(storage);
      expect(setting.read()).toBe(DEFAULT_SLIPPAGE_BPS);
      setting.write(500n);
      expect(setting.read()).toBe(500n);
      expect(createSlippageSetting(storage).read()).toBe(DEFAULT_SLIPPAGE_BPS);
    }
    // Storage that can't be reached at all, as a getter that throws.
    const unreachable = createSlippageSetting(() => {
      throw new Error("SecurityError");
    });
    expect(unreachable.read()).toBe(DEFAULT_SLIPPAGE_BPS);
    unreachable.write(50n);
    expect(unreachable.read()).toBe(50n);
  });

  test("a full storage: the choice still holds on this page, over what was kept before", () => {
    const { storage, map } = memory({ [SLIPPAGE_STORAGE_KEY]: "100" });
    const full: SlippageStorage = {
      getItem: storage.getItem,
      setItem: () => {
        throw new Error("QuotaExceededError");
      },
    };
    const setting = createSlippageSetting(() => full);
    expect(setting.read()).toBe(100n);
    setting.write(1_000n);
    expect(setting.read()).toBe(1_000n);
    expect(map.get(SLIPPAGE_STORAGE_KEY)).toBe("100");
  });

  test("whoever listens is told of each choice made on the page, until they stop", () => {
    const { storage } = memory();
    const setting = createSlippageSetting(() => storage);
    let told = 0;
    const stop = setting.subscribe(() => (told += 1));
    setting.write(50n);
    setting.write(100n);
    expect(told).toBe(2);
    // A slippage that isn't kept isn't news.
    setting.write(0n);
    expect(told).toBe(2);
    stop();
    setting.write(250n);
    expect(told).toBe(2);
  });
});

describe("the browser's own setting", () => {
  const had = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  afterEach(() => {
    if (had) Object.defineProperty(globalThis, "localStorage", had);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  test("reads the browser's localStorage, under the item's name", () => {
    const { storage } = memory({ [SLIPPAGE_STORAGE_KEY]: "1000" });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => storage,
    });
    expect(slippageSetting.read()).toBe(1_000n);
  });

  test("the default where the browser has no localStorage, or won't give it", () => {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => undefined,
    });
    expect(slippageSetting.read()).toBe(DEFAULT_SLIPPAGE_BPS);
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new Error("SecurityError");
      },
    });
    expect(slippageSetting.read()).toBe(DEFAULT_SLIPPAGE_BPS);
  });
});
