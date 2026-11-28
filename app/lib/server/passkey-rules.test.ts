import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { propertyOptions } from "@/app/lib/property-testing";
import {
  MAX_PASSKEYS,
  PASSKEY_HOLD_MS,
  REPLACEMENT_DELAY_MS,
} from "@/app/lib/passkeys/wire";
import {
  addedAt,
  approvingPasskeys,
  canAdd,
  canRemove,
  canRemovePasskey,
  effectivePasskeys,
  firstPasskeyAllowed,
  heldUntil,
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
 * is false. Made a month ago unless `createdAt` says otherwise, so long
 * past any hold. Ids sort in the order rows are made.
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

describe("a passkey added in Settings is held for 6 days", () => {
  test("it approves nothing until 6 days after it was added, then like any other", () => {
    const first = row("active", null, true, later(-20 * DAY));
    const added = row("active", null, true, later(-2 * DAY));
    const rows = [first, added];
    expect(heldUntil(added, rows, NOW)).toEqual(later(4 * DAY));
    expect(approvingPasskeys(rows, NOW)).toEqual([first]);
    // It still counts as the member's: it signs in, and is one of the four.
    expect(effectivePasskeys(rows, NOW).usable).toEqual([first, added]);
    expect(usableByCredential(rows, added.credentialId, NOW)).toBe(added);
    // At the moment its 6 days are over, and after.
    expect(heldUntil(added, rows, later(4 * DAY))).toBeNull();
    expect(heldUntil(added, rows, later(4 * DAY - 1))).toEqual(later(4 * DAY));
    expect(approvingPasskeys(rows, later(4 * DAY))).toEqual([first, added]);
    expect(PASSKEY_HOLD_MS).toBe(6 * DAY);
  });

  test("it ends at least a day before a replacement asked for at the same time takes effect (decided 2026-11-28)", () => {
    // So a passkey added when a replacement is asked for can still stop it,
    // for a day: with both at 7 days it could only in the last moments.
    expect(REPLACEMENT_DELAY_MS - PASSKEY_HOLD_MS).toBeGreaterThanOrEqual(DAY);
  });

  test("the member's first passkey is never held, even one made a moment ago", () => {
    const first = row("active", null, true, NOW);
    expect(heldUntil(first, [first], NOW)).toBeNull();
    expect(approvingPasskeys([first], NOW)).toEqual([first]);
    // The first of all the member's rows, an ended one too: a passkey
    // added after the first was removed is held all the same.
    const removed = row("removed", null, true, later(-1 * DAY));
    const added = row("active", null, true, NOW);
    expect(heldUntil(added, [removed, added], NOW)).toEqual(later(6 * DAY));
    expect(heldUntil(added, [added, removed], NOW)).toEqual(later(6 * DAY));
  });

  test("an added passkey is made after every row before it, so it is never taken for the first", () => {
    const first = row("active", null, true, NOW);
    // A server whose clock is behind the one that made the first passkey.
    const behind = later(-60_000);
    expect(addedAt([first], behind)).toEqual(later(1));
    expect(addedAt([first], later(5_000))).toEqual(later(5_000));
    expect(addedAt([], behind)).toEqual(behind);
    const added = row("active", null, true, addedAt([first], behind));
    expect(heldUntil(first, [first, added], NOW)).toBeNull();
    expect(heldUntil(added, [first, added], NOW)).not.toBeNull();
    // Nor is a replacement, even one whose server's clock was behind.
    const replacement = row("pending", later(7 * DAY), true, later(-DAY));
    expect(heldUntil(first, [replacement, first], NOW)).toBeNull();
  });

  test("a replacement is never held: it waited its own 7 days", () => {
    const old = row("active", null, true, later(-30 * DAY));
    const replacement = row("pending", NOW, true, later(-7 * DAY));
    expect(heldUntil(replacement, [old, replacement], NOW)).toBeNull();
    expect(approvingPasskeys([old, replacement], NOW)).toEqual([replacement]);
  });

  test("the last passkey that approves can't be removed while the others are held", () => {
    const first = row("active", null, true, later(-20 * DAY));
    const added = row("active", null, true, later(-1 * DAY));
    const rows = [first, added];
    expect(canRemove(rows, NOW)).toBe(true);
    // The held one can go; the one that approves can't.
    expect(canRemovePasskey(rows, added.id, NOW)).toBe(true);
    expect(canRemovePasskey(rows, first.id, NOW)).toBe(false);
    // Once the hold is over, either.
    expect(canRemovePasskey(rows, first.id, later(6 * DAY))).toBe(true);
    // With a second that approves, the first can go now.
    const older = row("active", null, true, later(-10 * DAY));
    expect(canRemovePasskey([first, older, added], first.id, NOW)).toBe(true);
    // Never the last, and never one that isn't usable.
    expect(canRemovePasskey([first], first.id, NOW)).toBe(false);
    const ended = row("removed");
    expect(canRemovePasskey([first, added, ended], ended.id, NOW)).toBe(false);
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

/**
 * What the store does with the rules (passkey-store.ts follows the same
 * steps). Every change in Settings needs a passkey that approves, one past
 * its hold; only the first passkey needs none.
 */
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
  const approves = approvingPasskeys(current, now).length > 0;
  switch (step.kind) {
    case "add":
      if (current.length === 0) current = [row("active", null, true, now)];
      else if (approves && canAdd(current, now)) {
        current = [...current, row("active", null, true, now)];
        // A passkey-approved change stops a waiting replacement.
        if (waiting)
          current = current.map((r) =>
            r.id === waiting.id ? { ...r, state: "cancelled" as const } : r
          );
      }
      break;
    case "remove":
      if (
        approves &&
        usable.length > 0 &&
        canRemovePasskey(current, usable[step.pick % usable.length].id, now)
      ) {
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
          row(
            "pending",
            new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
            true,
            now
          ),
        ];
      }
      break;
    case "stop":
      if (waiting && approves)
        current = current.map((r) =>
          r.id === waiting.id ? { ...r, state: "cancelled" as const } : r
        );
      break;
    case "wait":
      break;
  }
  return current;
}

test("over any history: never more than four usable, never none after the first, always one that approves, at most one waiting", () => {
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
        // Something can always approve: holds never leave a member without.
        if (rows.length > 0)
          expect(approvingPasskeys(rows, now).length).toBeGreaterThan(0);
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
