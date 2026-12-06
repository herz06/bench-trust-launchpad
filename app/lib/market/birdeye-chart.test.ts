import { describe, expect, test } from "bun:test";
import { birdeyeChartUrl, chartThemeForSite } from "./birdeye-chart";

/** TT 10 on devnet, and an address standing in for its pool. */
const MINT = "9wvkEK7qnaD9KccWaqdoQKQW89yQieHHEHXBaaFFKpy";
const POOL = "63zAy5vdAJG84q2quHi5wajT1RbrmjCDdXM5hvmXQfpu";

describe("birdeyeChartUrl", () => {
  test("the token's own pair as 15-minute candles in UTC, dark, without the drawing toolbar, on the cards' colour", () => {
    expect(birdeyeChartUrl({ mint: MINT, pool: POOL })).toBe(
      `https://embed.birdeye.so/tv-widget/${MINT}?chain=solana&viewMode=pair&pairAddress=${POOL}&chartInterval=15&chartType=CANDLE&chartTimezone=UTC&chartLeftToolbar=hide&theme=dark` +
        "&chartOverrides=paneProperties.backgroundType%3Asolid&chartOverrides=paneProperties.background%3A%230A1A1C&cssCustomProperties=--tv-color-pane-background%3A%230A1A1C"
    );
  });

  test("the theme and the interval can be chosen", () => {
    const url = new URL(
      birdeyeChartUrl({
        mint: MINT,
        pool: POOL,
        theme: "light",
        interval: "1D",
      })
    );
    expect(url.origin).toBe("https://embed.birdeye.so");
    expect(url.pathname).toBe(`/tv-widget/${MINT}`);
    expect([...url.searchParams]).toEqual([
      ["chain", "solana"],
      ["viewMode", "pair"],
      ["pairAddress", POOL],
      ["chartInterval", "1D"],
      ["chartType", "CANDLE"],
      ["chartTimezone", "UTC"],
      ["chartLeftToolbar", "hide"],
      ["theme", "light"],
      // The light cards' colour, one key:value to a parameter.
      ["chartOverrides", "paneProperties.backgroundType:solid"],
      ["chartOverrides", "paneProperties.background:#FFFFFF"],
      ["cssCustomProperties", "--tv-color-pane-background:#FFFFFF"],
    ]);
    for (const interval of ["1", "3", "5", "30", "60", "120", "240", "1W"])
      expect(
        new URL(
          birdeyeChartUrl({ mint: MINT, pool: POOL, interval })
        ).searchParams.get("chartInterval")
      ).toBe(interval);
  });

  test("refuses a mint or a pool that isn't a base58 address", () => {
    const notAddresses = [
      "",
      "TT 10",
      // Too short (31 characters), and too long (45).
      MINT.slice(0, 31),
      `${MINT}11`,
      // The right length, but 0, O, I and l aren't base58.
      `0${MINT.slice(1)}`,
      `O${MINT.slice(1)}`,
      `I${MINT.slice(1)}`,
      `l${MINT.slice(1)}`,
      // Base58 of the right length that isn't 32 bytes.
      "1".repeat(44),
      // Text that would change where the frame points.
      `${MINT}?theme=x`,
      `${MINT}/../../x`,
      `${MINT}#x`,
      ` ${MINT}`,
      `${MINT}\n`,
      "https://evil.example/tv-widget/x",
      "//evil.example/x",
      "javascript:alert(1)",
    ];
    for (const bad of notAddresses) {
      expect(() => birdeyeChartUrl({ mint: bad, pool: POOL })).toThrow(
        "The mint isn't a base58 address"
      );
      expect(() => birdeyeChartUrl({ mint: MINT, pool: bad })).toThrow(
        "The pool isn't a base58 address"
      );
    }
    // What isn't even text.
    for (const bad of [undefined, null, 7, {}, [MINT]])
      expect(() =>
        birdeyeChartUrl({ mint: bad as unknown as string, pool: POOL })
      ).toThrow("The mint isn't a base58 address");
  });

  test("refuses a theme or an interval the widget doesn't know", () => {
    for (const theme of ["", "system", "dark&x=1", "DARK"])
      expect(() =>
        birdeyeChartUrl({ mint: MINT, pool: POOL, theme: theme as "dark" })
      ).toThrow("The theme is dark or light");
    for (const interval of ["", "15m", "1d", "D", "1 D", "15&theme=x", "99999"])
      expect(() =>
        birdeyeChartUrl({ mint: MINT, pool: POOL, interval })
      ).toThrow("Not a chart interval");
    expect(() =>
      birdeyeChartUrl({
        mint: MINT,
        pool: POOL,
        interval: 15 as unknown as string,
      })
    ).toThrow("Not a chart interval");
  });

  test("every address that passes stays one path segment and one value", () => {
    // The lowest and the highest address there are, and the shortest.
    for (const address of [
      "11111111111111111111111111111111",
      "JEKNVnkbo3jma5nREBBJCDoXFVeKkD56V3xKrvRmWxFG",
      "So11111111111111111111111111111111111111112",
    ]) {
      const url = new URL(birdeyeChartUrl({ mint: address, pool: address }));
      expect(url.origin).toBe("https://embed.birdeye.so");
      expect(url.pathname).toBe(`/tv-widget/${address}`);
      expect(url.searchParams.get("pairAddress")).toBe(address);
      expect(url.hash).toBe("");
      // Eight settings, and the three of the cards' colour.
      expect([...url.searchParams]).toHaveLength(11);
    }
  });
});

describe("chartThemeForSite", () => {
  test("light where the site is light, dark where it is dark", () => {
    expect(chartThemeForSite("light")).toBe("light");
    expect(chartThemeForSite("dark")).toBe("dark");
  });

  test("dark, the site's default, for anything else: before the browser knows, or a theme the widget hasn't", () => {
    for (const siteTheme of [undefined, "", "system", "LIGHT", "sepia"])
      expect(chartThemeForSite(siteTheme)).toBe("dark");
  });

  test("what it gives is a theme the address takes", () => {
    for (const siteTheme of ["light", "dark", undefined])
      expect(
        new URL(
          birdeyeChartUrl({
            mint: MINT,
            pool: POOL,
            theme: chartThemeForSite(siteTheme),
          })
        ).searchParams.get("theme")
      ).toBe(siteTheme === "light" ? "light" : "dark");
  });
});
