import { describe, expect, test } from "bun:test";
import {
  layoutMap,
  radiusOf,
  SMALLEST_RADIUS,
  sphereOf,
  type Position,
} from "./positions";

/**
 * The map's layout (positions.ts): the same network always in the same
 * places, every coordinate a number, connected points nearer than the
 * rest, points that had a place keeping it on a refresh, and the circles'
 * radii.
 */

/** Two groups of six, each a ring with a spoke, joined by one line; and one point alone. */
const POINTS = Array.from({ length: 13 }, (_, i) => ({
  number: i + 1,
  size: i === 0 ? 1 : i % 3 === 0 ? 0.5 : 0,
}));
const LINES = [
  ...[1, 2, 3, 4, 5, 6].map((n) => ({ from: n, to: (n % 6) + 1 })),
  ...[7, 8, 9, 10, 11, 12].map((n) => ({ from: n, to: n === 12 ? 7 : n + 1 })),
  { from: 1, to: 4 },
  { from: 7, to: 10 },
  { from: 3, to: 9 },
];

const distance = (a: Position, b: Position) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

describe("the map's layout", () => {
  test("the same network, in any order, always lands in the same places", () => {
    const first = layoutMap({ points: POINTS, lines: LINES });
    const again = layoutMap({
      points: [...POINTS].reverse(),
      lines: [...LINES].reverse(),
    });
    expect(first.size).toBe(13);
    for (const [number, at] of first) {
      const other = again.get(number)!;
      expect(other.x).toBeCloseTo(at.x, 9);
      expect(other.y).toBeCloseTo(at.y, 9);
      expect(other.z).toBeCloseTo(at.z, 9);
    }
  });

  test("every coordinate is a number, the network sits around the middle, and it spreads in all three dimensions", () => {
    const placed = layoutMap({ points: POINTS, lines: LINES });
    const all = [...placed.values()];
    for (const at of all)
      expect([at.x, at.y, at.z].every(Number.isFinite)).toBe(true);
    for (const axis of ["x", "y", "z"] as const) {
      const mean = all.reduce((sum, at) => sum + at[axis], 0) / all.length;
      expect(Math.abs(mean)).toBeLessThan(1e-9);
      const spread =
        Math.max(...all.map((at) => at[axis])) -
        Math.min(...all.map((at) => at[axis]));
      expect(spread).toBeGreaterThan(SMALLEST_RADIUS);
    }
  });

  test("connected points stand nearer each other than unconnected ones, and circles don't sit on each other", () => {
    const placed = layoutMap({ points: POINTS, lines: LINES });
    const linked = LINES.map(({ from, to }) =>
      distance(placed.get(from)!, placed.get(to)!)
    );
    const meanLinked = linked.reduce((a, b) => a + b, 0) / linked.length;
    const pairs: number[] = [];
    for (const a of POINTS)
      for (const b of POINTS)
        if (
          a.number < b.number &&
          !LINES.some(
            ({ from, to }) =>
              (from === a.number && to === b.number) ||
              (from === b.number && to === a.number)
          )
        )
          pairs.push(distance(placed.get(a.number)!, placed.get(b.number)!));
    const meanOthers = pairs.reduce((a, b) => a + b, 0) / pairs.length;
    expect(meanLinked).toBeLessThan(meanOthers);
    for (const a of POINTS)
      for (const b of POINTS)
        if (a.number < b.number)
          expect(
            distance(placed.get(a.number)!, placed.get(b.number)!)
          ).toBeGreaterThan((radiusOf(a.size) + radiusOf(b.size)) * 0.8);
  });

  test("a point without lines stays close by", () => {
    const placed = layoutMap({ points: POINTS, lines: LINES });
    const { radius } = sphereOf(
      POINTS.filter((point) => point.number !== 13).map((point) => ({
        position: placed.get(point.number)!,
        radius: radiusOf(point.size),
      }))
    );
    expect(distance(placed.get(13)!, { x: 0, y: 0, z: 0 })).toBeLessThan(
      radius * 3
    );
  });

  test("on a refresh, every point that had a place keeps it; a new one settles next to the point it is connected with", () => {
    const before = layoutMap({ points: POINTS, lines: LINES });
    const after = layoutMap({
      points: [...POINTS, { number: 20, size: 0 }],
      lines: [...LINES, { from: 20, to: 8 }],
      previous: before,
    });
    for (const [number, at] of before) expect(after.get(number)).toEqual(at);
    const added = after.get(20)!;
    expect([added.x, added.y, added.z].every(Number.isFinite)).toBe(true);
    const nearest = [...before.entries()].sort(
      ([, a], [, b]) => distance(a, added) - distance(b, added)
    );
    // Among the points nearest to it is the one it is connected with.
    expect(nearest.slice(0, 4).map(([number]) => number)).toContain(8);
  });

  test("nothing to place: nothing; one point: in the middle", () => {
    expect(layoutMap({ points: [], lines: [] }).size).toBe(0);
    expect(
      layoutMap({ points: [{ number: 7, size: 0 }], lines: [] }).get(7)
    ).toEqual({ x: 0, y: 0, z: 0 });
  });

  test("a line to a number that isn't a point is left out, not a failure", () => {
    const placed = layoutMap({
      points: POINTS,
      lines: [...LINES, { from: 1, to: 99 }, { from: 5, to: 5 }],
    });
    expect(placed.size).toBe(13);
  });
});

describe("the circles' sizes", () => {
  test("the smallest at size 0, three times as wide at size 1; anything else within those", () => {
    expect(radiusOf(0)).toBe(SMALLEST_RADIUS);
    expect(radiusOf(1)).toBe(3 * SMALLEST_RADIUS);
    expect(radiusOf(0.5)).toBe(2 * SMALLEST_RADIUS);
    expect(radiusOf(-1)).toBe(SMALLEST_RADIUS);
    expect(radiusOf(7)).toBe(3 * SMALLEST_RADIUS);
    expect(radiusOf(Number.NaN)).toBe(SMALLEST_RADIUS);
  });

  test("the sphere around the network holds every circle whole", () => {
    const sphere = sphereOf([
      { position: { x: -10, y: 0, z: 0 }, radius: 4 },
      { position: { x: 10, y: 0, z: 0 }, radius: 12 },
    ]);
    expect(sphere.center).toEqual({ x: 0, y: 0, z: 0 });
    expect(sphere.radius).toBe(22);
    expect(sphereOf([]).radius).toBe(SMALLEST_RADIUS);
  });
});
