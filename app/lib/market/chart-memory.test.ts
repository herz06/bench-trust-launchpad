import { describe, expect, test } from "bun:test";
import {
  CHART_MEMORY_KEY,
  CHART_MEMORY_WITHOUT_STORAGE,
  chartKeptApart,
  chartMemoryTheme,
  keepChartMemory,
  subscribeToChartMemory,
  type ChartMemoryStorage,
} from "./chart-memory";

function memoryStorage(): ChartMemoryStorage & { items: Map<string, string> } {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => {
      items.set(name, value);
    },
  };
}

const blocked: ChartMemoryStorage = {
  getItem: () => {
    throw new Error("blocked");
  },
  setItem: () => {
    throw new Error("blocked");
  },
};

describe("which theme's chart this browser keeps", () => {
  test("none until a chart is shown; then the theme it was first shown in", () => {
    const storage = memoryStorage();
    expect(chartMemoryTheme(storage)).toBeNull();
    expect(keepChartMemory("dark", storage)).toBe("dark");
    expect(storage.items.get(CHART_MEMORY_KEY)).toBe("dark");
    expect(chartMemoryTheme(storage)).toBe("dark");
  });

  test("the first theme stays: showing the chart in the other one changes nothing", () => {
    const storage = memoryStorage();
    keepChartMemory("light", storage);
    expect(keepChartMemory("dark", storage)).toBe("light");
    expect(keepChartMemory("light", storage)).toBe("light");
    expect(chartMemoryTheme(storage)).toBe("light");
    expect(storage.items.size).toBe(1);
  });

  test("anything but a theme in its place counts as nothing kept, and the next chart shown writes over it", () => {
    for (const other of ["", "1", "LIGHT", "sepia", '"dark"']) {
      const storage = memoryStorage();
      storage.items.set(CHART_MEMORY_KEY, other);
      expect(chartMemoryTheme(storage)).toBeNull();
      expect(keepChartMemory("dark", storage)).toBe("dark");
      expect(chartMemoryTheme(storage)).toBe("dark");
    }
  });
});

describe("where the browser keeps nothing: the rule from before, light keeps the ordinary frame", () => {
  test("it is light", () => {
    expect(CHART_MEMORY_WITHOUT_STORAGE).toBe("light");
  });

  test("no storage, or one that lets nothing be read: light from the start, whatever theme is shown, and nothing thrown", () => {
    for (const storage of [null, blocked]) {
      expect(chartMemoryTheme(storage)).toBe("light");
      expect(keepChartMemory("dark", storage)).toBe("light");
      expect(chartMemoryTheme(storage)).toBe("light");
      // So the dark chart keeps its memory apart there, and the light one doesn't.
      expect(chartKeptApart(chartMemoryTheme(storage), "dark")).toBe(true);
      expect(chartKeptApart(chartMemoryTheme(storage), "light")).toBe(false);
    }
  });

  test("a storage that reads and refuses the note (full, or read-only): light from the first chart shown", () => {
    const readOnly: ChartMemoryStorage = {
      getItem: () => null,
      setItem: blocked.setItem,
    };
    expect(chartMemoryTheme(readOnly)).toBeNull();
    expect(keepChartMemory("dark", readOnly)).toBe("light");
    expect(chartMemoryTheme(readOnly)).toBe("light");
    expect(keepChartMemory("dark", readOnly)).toBe("light");
  });

  test("a storage that takes the note without a word and keeps none: the same", () => {
    const forgetful: ChartMemoryStorage = {
      getItem: () => null,
      setItem: () => {},
    };
    expect(keepChartMemory("dark", forgetful)).toBe("light");
    expect(chartMemoryTheme(forgetful)).toBe("light");
  });

  test("one storage's refusal says nothing of another", () => {
    keepChartMemory("dark", { getItem: () => null, setItem: blocked.setItem });
    expect(chartMemoryTheme(memoryStorage())).toBeNull();
  });
});

describe("which chart keeps its memory apart", () => {
  test("neither before the first chart's note is settled", () => {
    expect(chartKeptApart(null, "light")).toBe(false);
    expect(chartKeptApart(null, "dark")).toBe(false);
  });

  test("the other theme's, once one theme's chart is kept: never both, never the keeper's", () => {
    expect(chartKeptApart("light", "light")).toBe(false);
    expect(chartKeptApart("light", "dark")).toBe(true);
    expect(chartKeptApart("dark", "dark")).toBe(false);
    expect(chartKeptApart("dark", "light")).toBe(true);
  });

  test("a visitor who stays in one theme has the ordinary frame, whichever theme it is", () => {
    for (const theme of ["light", "dark"] as const) {
      const storage = memoryStorage();
      const kept = keepChartMemory(theme, storage);
      expect(chartKeptApart(kept, theme)).toBe(false);
      expect(chartKeptApart(chartMemoryTheme(storage), theme)).toBe(false);
    }
  });
});

describe("being told of the note", () => {
  test("told when it is written, once, and not after the end", () => {
    const storage = memoryStorage();
    let told = 0;
    const end = subscribeToChartMemory(() => {
      told += 1;
    });
    keepChartMemory("light", storage);
    expect(told).toBe(1);
    // Already kept: nothing is written, and nobody is told.
    keepChartMemory("dark", storage);
    keepChartMemory("light", storage);
    expect(told).toBe(1);
    end();
    keepChartMemory("dark", memoryStorage());
    expect(told).toBe(1);
  });

  test("told when a storage refuses it too: the answer changed, to light", () => {
    let told = 0;
    const end = subscribeToChartMemory(() => {
      told += 1;
    });
    const readOnly: ChartMemoryStorage = {
      getItem: () => null,
      setItem: blocked.setItem,
    };
    keepChartMemory("dark", readOnly);
    expect(told).toBe(1);
    // No storage at all: the answer was light before and is light after.
    keepChartMemory("dark", null);
    expect(told).toBe(1);
    end();
  });
});
