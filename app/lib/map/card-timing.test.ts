import { describe, expect, test } from "bun:test";
import {
  CLOSE_MS,
  createCardTiming,
  SWITCH_MS,
  type CardTimers,
} from "./card-timing";

/**
 * When the Map tab's card opens, stays and closes (card-timing.ts), on a
 * clock of the test's own: what the page was told, in order.
 */

function setUp() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers: CardTimers = {
    set(run, ms) {
      const id = next++;
      pending.set(id, { at: now + ms, run });
      return id;
    },
    clear(handle) {
      pending.delete(handle as number);
    },
  };
  const told: string[] = [];
  const card = createCardTiming<string>({
    show: (number, spot) => told.push(`show ${number} at ${spot}`),
    hide: () => told.push("hide"),
    timers,
  });
  /** Lets `ms` pass, running what falls due, in its order. */
  const wait = (ms: number) => {
    const until = now + ms;
    for (;;) {
      const due = [...pending]
        .filter(([, timer]) => timer.at <= until)
        .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
      if (!due) break;
      pending.delete(due[0]);
      now = due[1].at;
      due[1].run();
    }
    now = until;
  };
  return { card, told, wait, pending };
}

describe("the map's card", () => {
  test("a point under the mouse opens its card at once; it closes a moment after the mouse has left", () => {
    const { card, told, wait } = setUp();
    card.point(23, "a", "hover");
    expect(told).toEqual(["show 23 at a"]);
    card.point(null, null, "hover");
    wait(CLOSE_MS - 1);
    expect(told).toEqual(["show 23 at a"]);
    wait(1);
    expect(told).toEqual(["show 23 at a", "hide"]);
  });

  test("the mouse on the card keeps it open, also when the map says the pointer left after the card said it came", () => {
    const { card, told, wait } = setUp();
    card.point(18, "a", "hover");
    // Over the gap between the circle and its card.
    card.point(null, null, "hover");
    // Onto the card: the card hears of it first, the map after.
    card.enterCard();
    card.point(null, null, "hover");
    wait(10 * CLOSE_MS);
    expect(told).toEqual(["show 18 at a"]);
    // Off the card: it closes a moment later.
    card.leaveCard();
    wait(CLOSE_MS);
    expect(told).toEqual(["show 18 at a", "hide"]);
  });

  test("a point crossed on the way to the card leaves the open card where it is", () => {
    const { card, told, wait } = setUp();
    card.point(37, "a", "hover");
    card.point(9, "b", "hover");
    wait(SWITCH_MS - 1);
    card.point(null, null, "hover");
    card.enterCard();
    card.point(null, null, "hover");
    wait(10 * CLOSE_MS);
    expect(told).toEqual(["show 37 at a"]);
  });

  test("a point crossed right onto the card leaves the open card where it is", () => {
    const { card, told, wait } = setUp();
    card.point(37, "a", "hover");
    card.point(9, "b", "hover");
    card.enterCard();
    card.point(null, null, "hover");
    wait(10 * CLOSE_MS);
    expect(told).toEqual(["show 37 at a"]);
  });

  test("another point where the mouse stays brings its own card", () => {
    const { card, told, wait } = setUp();
    card.point(37, "a", "hover");
    card.point(9, "b", "hover");
    wait(SWITCH_MS - 1);
    expect(told).toEqual(["show 37 at a"]);
    wait(1);
    expect(told).toEqual(["show 37 at a", "show 9 at b"]);
    // And back: the first point takes over again once the mouse has stayed.
    card.point(37, "c", "hover");
    wait(SWITCH_MS - 1);
    expect(told).toEqual(["show 37 at a", "show 9 at b"]);
    wait(1);
    expect(told).toEqual(["show 37 at a", "show 9 at b", "show 37 at c"]);
  });

  test("back onto the open card's own point: it stays, and the point crossed before doesn't take over", () => {
    const { card, told, wait } = setUp();
    card.point(37, "a", "hover");
    card.point(9, "b", "hover");
    card.point(37, "a", "hover");
    wait(10 * CLOSE_MS);
    expect(told).toEqual(["show 37 at a", "show 37 at a"]);
  });

  test("on a touch screen a tap opens a card at once, also over an open one, and a tap on nothing closes it at once", () => {
    const { card, told } = setUp();
    card.point(23, "a", "tap");
    card.point(9, "b", "tap");
    expect(told).toEqual(["show 23 at a", "show 9 at b"]);
    card.point(null, null, "tap");
    expect(told).toEqual(["show 23 at a", "show 9 at b", "hide"]);
  });

  test("the view moving closes the card at once, and nothing that was waiting comes after", () => {
    const { card, told, wait, pending } = setUp();
    card.point(37, "a", "hover");
    card.point(9, "b", "hover");
    card.moved();
    card.moved();
    wait(10 * CLOSE_MS);
    expect(told).toEqual(["show 37 at a", "hide"]);
    expect(pending.size).toBe(0);
  });

  test("let go: nothing waiting fires", () => {
    const { card, told, wait, pending } = setUp();
    card.point(23, "a", "hover");
    card.point(null, null, "hover");
    card.dispose();
    wait(10 * CLOSE_MS);
    expect(told).toEqual(["show 23 at a"]);
    expect(pending.size).toBe(0);
  });
});
