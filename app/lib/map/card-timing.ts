/**
 * When the Map tab's card opens, stays and closes (map-canvas.tsx), apart
 * from React and the scene, so that it can be tested with a clock of its
 * own.
 *
 * - **A point under the mouse** opens its card at once, when no card is
 *   open. The card closes a moment after the mouse has left both the point
 *   and the card (`CLOSE_MS`), and stays as long as the mouse is on it, so
 *   its address can be copied.
 * - **Another point under the mouse while a card is open** takes over only
 *   once the mouse has stayed on it (`SWITCH_MS`): in a crowded part of the
 *   map, a mouse on its way to the open card crosses other points.
 * - **A tap** (a touch screen) opens a point's card at once, and a tap on
 *   nothing closes it at once.
 * - **The view moving** closes the card at once: it is out of place.
 */

/** How long a card stays after the mouse has left its point and the card. */
export const CLOSE_MS = 300;

/** How long the mouse stays on another point before that point's card takes the open one's place. */
export const SWITCH_MS = 150;

/** The clock's timers; the browser's own by default. */
export type CardTimers = {
  set(run: () => void, ms: number): unknown;
  clear(handle: unknown): void;
};

const BROWSER_TIMERS: CardTimers = {
  set: (run, ms) => setTimeout(run, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type CardTiming<Spot> = {
  /** The scene: the point under the pointer, or none. "hover" for a mouse, "tap" for a finger. */
  point(number: number | null, spot: Spot | null, how: "hover" | "tap"): void;
  /** The mouse came onto the card. */
  enterCard(): void;
  /** The mouse left the card. */
  leaveCard(): void;
  /** The view was turned or zoomed. */
  moved(): void;
  /** Nothing pending fires any more. */
  dispose(): void;
};

export function createCardTiming<Spot>(deps: {
  show(number: number, spot: Spot): void;
  hide(): void;
  timers?: CardTimers;
}): CardTiming<Spot> {
  const timers = deps.timers ?? BROWSER_TIMERS;
  /** The point whose card is open. */
  let shown: number | null = null;
  /**
   * The mouse is on the card. A close asked for meanwhile waits for it to
   * leave: the scene says the pointer has left the map only after the card
   * has said the mouse came in (React tells of an entering at the browser's
   * pointerout, and the canvas's pointerleave follows), so clearing the
   * timer as the mouse comes onto the card isn't enough.
   */
  let onCard = false;
  let closing: unknown;
  let switching: unknown;

  const stop = () => {
    timers.clear(closing);
    timers.clear(switching);
  };
  const show = (number: number, spot: Spot) => {
    stop();
    shown = number;
    deps.show(number, spot);
  };
  const hide = () => {
    stop();
    onCard = false;
    if (shown === null) return;
    shown = null;
    deps.hide();
  };
  const closeSoon = () => {
    timers.clear(closing);
    closing = timers.set(() => {
      if (!onCard) hide();
    }, CLOSE_MS);
  };

  return {
    point(number, spot, how) {
      if (number === null || spot === null) {
        timers.clear(switching);
        if (how === "tap") hide();
        else closeSoon();
        return;
      }
      // The pointer is on the map, so not on the card.
      onCard = false;
      if (how === "hover" && shown !== null && shown !== number) {
        // Maybe only crossed on the way to the open card: that card stays
        // until the mouse has stayed here.
        stop();
        switching = timers.set(() => show(number, spot), SWITCH_MS);
        return;
      }
      show(number, spot);
    },
    enterCard() {
      onCard = true;
      stop();
    },
    leaveCard() {
      onCard = false;
      closeSoon();
    },
    moved: hide,
    dispose: stop,
  };
}
