import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "@/app/lib/property-testing";
import { REPLACEMENT_DELAY_MS } from "@/app/lib/passkeys/wire";
import {
  effectivePasskeys,
  firstPasskeyAllowed,
  settlement,
  usableByCredential,
  type PasskeyRow,
  type PasskeyState,
} from "./passkey-rules";

const NOW = new Date("2026-12-01T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const later = (ms: number) => new Date(NOW.getTime() + ms);
let next = 0;
/**
 * A row; a replacement is announced (its mail went out) unless `announced`
 * is false. Made a month ago unless `createdAt` says otherwise. Ids sort in
 * the order rows are made.
 */
const row = (
  state: PasskeyState,
  activatesAt: Date | null = null,
  announced = true,
  createdAt: Date = later(-30 * DAY)
): PasskeyRow => ({
  id: `row-${String(++next).padStart(6, "0")}`,
  credentialId: `credential-${next}`,
  state,
  activatesAt,
  announcedAt: activatesAt && announced ? NOW : null,
  createdAt,
});

describe("which passkey counts", () => {
  test("the active one, while a replacement waits; the replacement counts for nothing", () => {
    const a = row("active");
    const waiting = row("pending", later(1));
    const ended = row("removed");
    const answer = effectivePasskeys([a, waiting, ended], NOW);
    expect(answer.usable).toEqual([a]);
    expect(answer.waiting).toBe(waiting);
    expect(answer.matured).toBeNull();
    expect(
      usableByCredential([a, waiting], waiting.credentialId, NOW)
    ).toBeNull();
    expect(usableByCredential([a, waiting], a.credentialId, NOW)).toBe(a);
  });

  test("once its date has passed, the replacement alone, even before that is written down", () => {
    const a = row("active");
    const replacement = row("pending", NOW);
    const answer = effectivePasskeys([a, replacement], NOW);
    expect(answer.usable).toEqual([replacement]);
    expect(answer.matured).toBe(replacement);
    expect(
      usableByCredential([a, replacement], a.credentialId, NOW)
    ).toBeNull();
    expect(settlement([a, replacement], NOW)).toEqual({
      activate: replacement.id,
      replace: [a.id],
    });
  });

  test("nothing to write down while nothing has matured", () => {
    expect(
      settlement([row("active"), row("pending", later(1))], NOW)
    ).toBeNull();
    expect(settlement([row("active")], NOW)).toBeNull();
  });
});

describe("a replacement written down as active before its date (the verification round's N-04)", () => {
  test("counts for nothing until its date: a writer of the database who flips it early gains nothing", () => {
    // What a writer can do as bench_app: the old passkey marked replaced,
    // the announced replacement marked active, days before its date.
    const old = row("replaced");
    const early = row("active", later(5 * DAY), true, later(-2 * DAY));
    const answer = effectivePasskeys([old, early], NOW);
    expect(answer.usable).toEqual([]);
    expect(
      usableByCredential([old, early], early.credentialId, NOW)
    ).toBeNull();
    // At its date, and after, it is the member's passkey, as the settlement would have made it.
    expect(effectivePasskeys([old, early], later(5 * DAY)).usable).toEqual([
      early,
    ]);
    expect(
      usableByCredential([old, early], early.credentialId, later(6 * DAY))
    ).toBe(early);
  });

  test("beside the member's own passkey, which still counts", () => {
    const own = row("active");
    const early = row("active", later(3 * DAY), true, later(-4 * DAY));
    expect(effectivePasskeys([own, early], NOW).usable).toEqual([own]);
  });

  test("a passkey made at sign-in (no date) counts at once, as ever", () => {
    const first = row("active", null, true, NOW);
    expect(effectivePasskeys([first], NOW).usable).toEqual([first]);
  });
});

describe("a replacement nobody was told of", () => {
  test("counts for nothing: it neither waits nor takes effect, even long after its date", () => {
    const a = row("active");
    const untold = row("pending", later(-1), false);
    for (const at of [NOW, later(365 * DAY)]) {
      const answer = effectivePasskeys([a, untold], at);
      expect(answer.usable).toEqual([a]);
      expect(answer.waiting).toBeNull();
      expect(answer.matured).toBeNull();
      expect(settlement([a, untold], at)).toBeNull();
      expect(
        usableByCredential([a, untold], untold.credentialId, at)
      ).toBeNull();
    }
  });

  test("once told of, it waits, then takes effect at its date", () => {
    const a = row("active");
    const told = row("pending", later(1));
    expect(effectivePasskeys([a, told], NOW).waiting).toBe(told);
    expect(settlement([a, told], later(1))).toEqual({
      activate: told.id,
      replace: [a.id],
    });
  });
});

describe("what a replacement taking effect replaces", () => {
  test("the passkey in use, never one that had already ended (and one from before one passkey per member, should any be left)", () => {
    const removed = row("removed");
    const cancelled = row("cancelled");
    const replaced = row("replaced");
    const a = row("active");
    const b = row("active");
    const replacement = row("pending", NOW);
    expect(
      settlement([removed, a, cancelled, replaced, b, replacement], NOW)
    ).toEqual({ activate: replacement.id, replace: [a.id, b.id] });
  });
});

describe("what X alone may do", () => {
  test("set up a first passkey only for a member who never had one", () => {
    expect(firstPasskeyAllowed([])).toBe(true);
    expect(firstPasskeyAllowed([row("removed")])).toBe(false);
    expect(firstPasskeyAllowed([row("cancelled")])).toBe(false);
    expect(firstPasskeyAllowed([row("pending", later(DAY))])).toBe(false);
  });
});

/** A member's history: a first passkey, replacements started and stopped, a writer's early flip, time passing. */
type Step =
  | { kind: "first" }
  | { kind: "request" }
  | { kind: "stop" }
  | { kind: "flip" }
  | { kind: "wait"; ms: number };

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.constant<Step>({ kind: "first" }),
  fc.constant<Step>({ kind: "request" }),
  fc.constant<Step>({ kind: "stop" }),
  fc.constant<Step>({ kind: "flip" }),
  fc
    .integer({ min: 0, max: 10 * DAY })
    .map<Step>((ms) => ({ kind: "wait", ms }))
);

/**
 * What the store does with the rules (passkey-store.ts follows the same
 * steps): a first passkey with X alone, a replacement with X and a code
 * (one waits at a time, a new request cancels the one before), a stop by
 * the member's passkey, the settlement at each read; and what a database
 * writer may do as bench_app: flip an announced replacement to active early,
 * after marking the passkey in use replaced (one active row per member).
 */
function apply(rows: PasskeyRow[], step: Step, now: Date): PasskeyRow[] {
  let current = rows;
  const settle = settlement(current, now);
  if (settle)
    current = current.map((r) =>
      r.id === settle.activate
        ? { ...r, state: "active" as const }
        : settle.replace.includes(r.id)
          ? { ...r, state: "replaced" as const }
          : r
    );
  const { usable, waiting } = effectivePasskeys(current, now);
  switch (step.kind) {
    case "first":
      if (firstPasskeyAllowed(current))
        current = [row("active", null, true, now)];
      break;
    case "request":
      if (current.length > 0)
        current = [
          ...current.map((r) =>
            r.state === "pending" ? { ...r, state: "cancelled" as const } : r
          ),
          row(
            "pending",
            new Date(now.getTime() + REPLACEMENT_DELAY_MS),
            true,
            now
          ),
        ];
      break;
    case "stop":
      if (waiting && usable.length > 0)
        current = current.map((r) =>
          r.id === waiting.id ? { ...r, state: "cancelled" as const } : r
        );
      break;
    case "flip":
      if (waiting)
        current = current.map((r) =>
          r.id === waiting.id
            ? { ...r, state: "active" as const }
            : r.state === "active"
              ? { ...r, state: "replaced" as const }
              : r
        );
      break;
    case "wait":
      break;
  }
  return current;
}

test("over any history: at most one passkey counts, at most one waits, none ended counts, and none before its date", () => {
  fc.assert(
    fc.property(fc.array(stepArbitrary, { maxLength: 40 }), (steps) => {
      let rows: PasskeyRow[] = [];
      let now = NOW;
      for (const step of steps) {
        if (step.kind === "wait") now = new Date(now.getTime() + step.ms);
        rows = apply(rows, step, now);
        const { usable } = effectivePasskeys(rows, now);
        expect(usable.length).toBeLessThanOrEqual(1);
        expect(
          rows.filter((r) => r.state === "pending").length
        ).toBeLessThanOrEqual(1);
        // Ended rows stay ended: nothing in the effective answer is ended,
        // and no replacement counts before its date, however it is marked.
        for (const r of usable) {
          expect(["active", "pending"]).toContain(r.state);
          if (r.activatesAt) expect(r.activatesAt <= now).toBe(true);
        }
      }
    }),
    propertyOptions(300)
  );
});
