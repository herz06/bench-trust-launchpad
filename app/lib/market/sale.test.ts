import { describe, expect, test } from "bun:test";
import { CLOSE_LAPSE, REOPEN_WAIT, SalePhase } from "../../generated/bench";
import { effectivePhase } from "../server/launch-chain";
import { closableFrom, salePhaseOf } from "./sale";

describe("where a trusted sale stands", () => {
  const CLOSED_AT = 1_800_000_000n;
  const DAY = 24n * 60n * 60n;

  test("an open sale is open, a launched one live, whenever anyone looks", () => {
    for (const now of [0n, CLOSED_AT, CLOSED_AT + 100n * DAY]) {
      expect(salePhaseOf({ phase: SalePhase.Open, closedAt: 0n }, now)).toBe(
        "open"
      );
      expect(
        salePhaseOf({ phase: SalePhase.Live, closedAt: CLOSED_AT }, now)
      ).toBe("live");
    }
    // A sale that reopened after a lapse and wasn't closed again is open,
    // whatever its close was.
    expect(
      salePhaseOf(
        { phase: SalePhase.Open, closedAt: CLOSED_AT },
        CLOSED_AT + DAY
      )
    ).toBe("open");
  });

  test("after a lapse, the owner may close again a day later", () => {
    expect(REOPEN_WAIT).toBe(DAY);
    // Never reopened: nothing holds a close back.
    expect(
      closableFrom({ phase: SalePhase.Open, closedAt: 0n, reopenedAt: 0n })
    ).toBe(0n);
    // Stored as closed and lapsed: a day from the lapse itself.
    const lapse = CLOSED_AT + CLOSE_LAPSE;
    expect(
      closableFrom({
        phase: SalePhase.Closed,
        closedAt: CLOSED_AT,
        reopenedAt: 0n,
      })
    ).toBe(lapse + DAY);
    // Reopened by a deposit or withdrawal, which stored the lapse's time.
    expect(
      closableFrom({
        phase: SalePhase.Open,
        closedAt: 0n,
        reopenedAt: lapse,
      })
    ).toBe(lapse + DAY);
  });

  test("a closed sale is closed for 7 days, and lapsed from the second they are over", () => {
    const closed = { phase: SalePhase.Closed, closedAt: CLOSED_AT };
    expect(CLOSE_LAPSE).toBe(7n * DAY);
    expect(salePhaseOf(closed, CLOSED_AT)).toBe("closed");
    expect(salePhaseOf(closed, CLOSED_AT + 1n)).toBe("closed");
    expect(salePhaseOf(closed, CLOSED_AT + 6n * DAY)).toBe("closed");
    // The last second of the 7 days still belongs to the launch.
    expect(salePhaseOf(closed, CLOSED_AT + 7n * DAY - 1n)).toBe("closed");
    // Exactly 7 days old: open again.
    expect(salePhaseOf(closed, CLOSED_AT + 7n * DAY)).toBe("lapsed");
    expect(salePhaseOf(closed, CLOSED_AT + 7n * DAY + 1n)).toBe("lapsed");
    expect(salePhaseOf(closed, CLOSED_AT + 400n * DAY)).toBe("lapsed");
    // A clock that is behind the close: closed.
    expect(salePhaseOf(closed, CLOSED_AT - DAY)).toBe("closed");
  });

  test("it is the program's rule: lapsed and open are what the backend treats as open", () => {
    const shownAs = {
      [SalePhase.Open]: ["open", "lapsed"],
      [SalePhase.Closed]: ["closed"],
      [SalePhase.Live]: ["live"],
    };
    for (const phase of [SalePhase.Open, SalePhase.Closed, SalePhase.Live])
      for (const closedAt of [0n, 1n, CLOSED_AT])
        for (const after of [
          -DAY,
          0n,
          1n,
          CLOSE_LAPSE - 1n,
          CLOSE_LAPSE,
          CLOSE_LAPSE + 1n,
          10n * CLOSE_LAPSE,
        ]) {
          const state = { phase, closedAt };
          const now = closedAt + after;
          const shown = salePhaseOf(state, now);
          expect(shownAs[effectivePhase(state, now)]).toContain(shown);
          // "lapsed" is only ever said of a sale stored as closed.
          if (shown === "lapsed") expect(phase).toBe(SalePhase.Closed);
          if (phase === SalePhase.Open) expect(shown).toBe("open");
        }
  });

  test("a phase this client doesn't know is never shown as open: closed, whatever the clock says", () => {
    for (const unknown of [3, 4, 255, -1, 1.5, NaN, "Open", null, undefined])
      for (const closedAt of [0n, CLOSED_AT])
        for (const now of [0n, CLOSED_AT, CLOSED_AT + 100n * DAY])
          expect(
            salePhaseOf(
              { phase: unknown as unknown as SalePhase, closedAt },
              now
            )
          ).toBe("closed");
  });
});
