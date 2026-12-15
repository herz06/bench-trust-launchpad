import { describe, expect, test } from "bun:test";
import {
  CHART_BACKGROUND,
  chartAddress,
  chartTheme,
  chartThemeForSite,
} from "./chart-theme";

/** TT 10 on devnet. */
const MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy";

describe("chartThemeForSite", () => {
  test("light where the site is light, dark where it is dark", () => {
    expect(chartThemeForSite("light")).toBe("light");
    expect(chartThemeForSite("dark")).toBe("dark");
  });

  test("dark, the site's default, for anything else: before the browser knows, or a theme the charts haven't", () => {
    for (const siteTheme of [undefined, "", "system", "LIGHT", "sepia"])
      expect(chartThemeForSite(siteTheme)).toBe("dark");
  });
});

describe("what goes into a frame's address", () => {
  test("an address as it came, and nothing else", () => {
    expect(chartAddress(MINT, "mint")).toBe(MINT);
    for (const bad of [
      "",
      "TT 10",
      MINT.slice(0, 31),
      `${MINT}11`,
      `0${MINT.slice(1)}`,
      "1".repeat(44),
      `${MINT}?theme=x`,
      `${MINT}/../../x`,
      `${MINT}#x`,
      ` ${MINT}`,
      `${MINT}\n`,
      "https://evil.example/x",
      "//evil.example/x",
      "javascript:alert(1)",
      undefined,
      null,
      7,
      {},
      [MINT],
    ])
      expect(() => chartAddress(bad as string, "pool")).toThrow(
        "The pool isn't a base58 address"
      );
  });

  test("a theme, dark where none is given; nothing else", () => {
    expect(chartTheme(undefined)).toBe("dark");
    expect(chartTheme("dark")).toBe("dark");
    expect(chartTheme("light")).toBe("light");
    for (const bad of ["", "system", "dark&x=1", "DARK"])
      expect(() => chartTheme(bad as "dark")).toThrow(
        "The theme is dark or light"
      );
  });

  test("each theme has its colour, six hex digits as both charts take it", () => {
    for (const colour of Object.values(CHART_BACKGROUND))
      expect(colour).toMatch(/^#[0-9A-F]{6}$/);
  });
});
