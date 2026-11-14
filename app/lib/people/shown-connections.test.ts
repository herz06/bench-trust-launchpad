import { describe, expect, test } from "bun:test";
import { CONNECTIONS_SHOWN, shownDots } from "./shown-connections";

describe("how many of an owner's connections a page draws", () => {
  test("five at most", () => {
    expect(CONNECTIONS_SHOWN).toBe(5);
  });

  test("the Trade page's plain dots fill up to five after the viewer's own", () => {
    expect(shownDots(12, 2)).toBe(3);
    expect(shownDots(12, 0)).toBe(5);
    expect(shownDots(12, 5)).toBe(0);
  });

  test("never more dots than the owner has connections, and never below none", () => {
    expect(shownDots(2, 0)).toBe(2);
    expect(shownDots(1, 1)).toBe(0);
    expect(shownDots(0, 0)).toBe(0);
    // A count that lags behind the viewer's own connections.
    expect(shownDots(1, 3)).toBe(0);
  });
});
