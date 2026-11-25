import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "@/app/lib/property-testing";
import { MAX_PASSKEYS } from "@/app/lib/passkeys/wire";
import {
  canAdd,
  canRemove,
  effectivePasskeys,
  firstPasskeyAllowed,
  settlement,
  usableByCredential,
  type PasskeyRow,
  type PasskeyState,
} from "./passkey-rules";

const NOW = new Date("2026-12-01T12:00:00Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
let next = 0;
/** A row; a replacement is announced (its mail went out) unless `announced` is false. */
const row = (
  state: PasskeyState,
  activatesAt: Date | null = null,
  announced = true
): PasskeyRow => ({
  id: `row-${++next}`,
  credentialId: `credential-${next}`,
  state,
  activatesAt,
  announcedAt: activatesAt && announced ? NOW : null,
});

describe("which passkeys count", () => {
  test("the active ones, while a replacement waits; the replacement counts for nothing", () => {
    const a = row("active");
    const b = row("active");
    const waiting = row("pending", later(1));
    const ended = row("removed");
    const answer = effectivePasskeys([a, b, waiting, ended], NOW);
    expect(answer.usable).toEqual([a, b]);
    expect(answer.waiting).toBe(waiting);
    expect(answer.matured).toBeNull();
    expect(
      usableByCredential([a, b, waiting], waiting.credentialId, NOW)
    ).toBeNull();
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

describe("a replacement nobody was told of", () => {
  test("counts for nothing: it neither waits nor takes effect, even long after its date", () => {
    const a = row("active");
    const untold = row("pending", later(-1), false);
    for (const at of [NOW, later(365 * 24 * 60 * 60 * 1000)]) {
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
  test("the passkeys in use, never one that had already ended", () => {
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

describe("what a member may do", () => {
  test("X alone sets up a first passkey only for a member who never had one", () => {
    expect(firstPasskeyAllowed([])).toBe(true);
    expect(firstPasskeyAllowed([row("removed")])).toBe(false);
    expect(firstPasskeyAllowed([row("cancelled")])).toBe(false);
  });

  test("up to four passkeys, and never the last one removed", () => {
    const four = [row("active"), row("active"), row("active"), row("active")];
    expect(canAdd(four, NOW)).toBe(false);
    expect(canAdd(four.slice(0, 3), NOW)).toBe(true);
    expect(canRemove(four.slice(0, 2), NOW)).toBe(true);
    expect(canRemove(four.slice(0, 1), NOW)).toBe(false);
    // A matured replacement is one passkey: the old ones don't count any more.
    const matured = [...four, row("pending", NOW)];
    expect(canAdd(matured, NOW)).toBe(true);
    expect(canRemove(matured, NOW)).toBe(false);
  });
});

/** A member's history: adds, removes, replacements started and stopped, time passing. */
type Step =
  | { kind: "add" }
  | { kind: "remove"; pick: number }
  | { kind: "request" }
  | { kind: "stop" }
  | { kind: "wait"; ms: number };

const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.constant<Step>({ kind: "add" }),
  fc.nat().map<Step>((pick) => ({ kind: "remove", pick })),
  fc.constant<Step>({ kind: "request" }),
  fc.constant<Step>({ kind: "stop" }),
  fc
    .integer({ min: 0, max: 10 * 24 * 60 * 60 * 1000 })
    .map<Step>((ms) => ({ kind: "wait", ms }))
);

/** What the store does with the rules (passkey-store.ts follows the same steps). */
function apply(rows: PasskeyRow[], step: Step, now: Date): PasskeyRow[] {
  // Every change first writes down a matured replacement.
  const settle = settlement(rows, now);
  let current = settle
    ? rows.map((r) =>
        r.id === settle.activate
          ? { ...r, state: "active" as const }
          : settle.replace.includes(r.id)
            ? { ...r, state: "replaced" as const }
            : r
      )
    : rows;
  const { usable, waiting } = effectivePasskeys(current, now);
  switch (step.kind) {
    case "add":
      if (current.length === 0 || canAdd(current, now))
        current = [...current, row("active")];
      // A passkey-approved change stops a waiting replacement.
      if (waiting && current.length > 1)
        current = current.map((r) =>
          r.id === waiting.id ? { ...r, state: "cancelled" as const } : r
        );
      break;
    case "remove":
      if (canRemove(current, now)) {
        const target = usable[step.pick % usable.length];
        current = current.map((r) =>
          r.id === target.id || r.id === waiting?.id
            ? {
                ...r,
                state:
                  r.id === target.id
                    ? ("removed" as const)
                    : ("cancelled" as const),
              }
            : r
        );
      }
      break;
    case "request":
      if (current.length > 0) {
        current = current.map((r) =>
          r.id === waiting?.id ? { ...r, state: "cancelled" as const } : r
        );
        current = [
          ...current,
          row("pending", new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)),
        ];
      }
      break;
    case "stop":
      if (waiting && usable.length > 0)
        current = current.map((r) =>
          r.id === waiting.id ? { ...r, state: "cancelled" as const } : r
        );
      break;
    case "wait":
      break;
  }
  return current;
}

test("over any history: never more than four usable, never none after the first, at most one waiting", () => {
  fc.assert(
    fc.property(fc.array(stepArbitrary, { maxLength: 40 }), (steps) => {
      let rows: PasskeyRow[] = [];
      let now = NOW;
      for (const step of steps) {
        if (step.kind === "wait") now = new Date(now.getTime() + step.ms);
        rows = apply(rows, step, now);
        const { usable } = effectivePasskeys(rows, now);
        expect(usable.length).toBeLessThanOrEqual(MAX_PASSKEYS);
        if (rows.length > 0) expect(usable.length).toBeGreaterThan(0);
        expect(
          rows.filter((r) => r.state === "pending").length
        ).toBeLessThanOrEqual(1);
        // Ended rows stay ended: nothing in the effective answer is ended.
        for (const r of usable)
          expect(["active", "pending"]).toContain(r.state);
      }
    }),
    propertyOptions(300)
  );
});
