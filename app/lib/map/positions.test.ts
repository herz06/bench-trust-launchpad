import { describe, expect, test } from "bun:test";
import {
  frameOf,
  layoutMap,
  radiusOf,
  SMALLEST_RADIUS,
  type Position,
} from "./positions";

/**
 * The map's layout (positions.ts): the same network always in the same
 * places, every coordinate a number, connected points nearer than the
 * rest, busy points apart with what they share between them, the map's
 * shape, upright on a tall map, small groups close, points that had a
 * place keeping it on a refresh, and the circles' radii.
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

/**
 * Three busy points connected to each other (1, 2, 3) and ten that are
 * connected to all three (4 to 13), as on devnet; eight of 1's own (14 to
 * 21) and six of 2's (22 to 27); an arm of three from 3 (28 to 30); and a
 * pair connected only to each other (31, 32).
 */
const HUB_POINTS = Array.from({ length: 32 }, (_, i) => ({
  number: i + 1,
  size: i === 0 ? 1 : 0,
}));
const SHARED = [4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
const OWN = [14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27];
const HUB_LINES = [
  { from: 1, to: 2 },
  { from: 1, to: 3 },
  { from: 2, to: 3 },
  ...SHARED.flatMap((number) =>
    [1, 2, 3].map((hub) => ({ from: number, to: hub }))
  ),
  ...OWN.map((number) => ({ from: number, to: number < 22 ? 1 : 2 })),
  { from: 28, to: 3 },
  { from: 29, to: 28 },
  { from: 30, to: 29 },
  { from: 31, to: 32 },
];

const distance = (a: Position, b: Position) =>
  Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

const mean = (values: readonly number[]) =>
  values.reduce((sum, value) => sum + value, 0) / values.length;

/** How far the points spread along one axis. */
const spread = (placed: Map<number, Position>, axis: "x" | "y" | "z") => {
  const values = [...placed.values()].map((at) => at[axis]);
  return Math.max(...values) - Math.min(...values);
};

/** The view the first-view tests use: 50 degrees high, twice as wide as high. */
const VIEW = { fov: 50, aspect: 2 };
const tanUp = Math.tan((25 * Math.PI) / 180);

/**
 * How much of the view each circle reaches from where `frameOf` puts the
 * camera, its margin included: 1 at an edge. Its middle is drawn at its
 * own depth, its radius as at the view's middle (scene.ts).
 */
function reachOf(
  points: readonly { position: Position; radius: number }[],
  frame: { center: Position; distance: number }
): number[] {
  const { center, distance: away } = frame;
  return points.map(({ position, radius }) => {
    const depth = away - (position.z - center.z);
    return Math.max(
      ((Math.abs(position.x - center.x) / depth + radius / away) * 1.08) /
        (tanUp * VIEW.aspect),
      ((Math.abs(position.y - center.y) / depth + radius / away) * 1.08) / tanUp
    );
  });
}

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

  test("what busy points share stands between them, and each one's own connections around it, farther out", () => {
    const placed = layoutMap({ points: HUB_POINTS, lines: HUB_LINES });
    const hubs = [1, 2, 3].map((number) => placed.get(number)!);
    const middle = {
      x: mean(hubs.map((at) => at.x)),
      y: mean(hubs.map((at) => at.y)),
      z: mean(hubs.map((at) => at.z)),
    };
    const shared = mean(
      SHARED.map((number) => distance(placed.get(number)!, middle))
    );
    const own = mean(
      OWN.map((number) => distance(placed.get(number)!, middle))
    );
    expect(shared * 1.5).toBeLessThan(own);
  });

  test("it lies in the map's shape: wider than tall, and less deep than tall", () => {
    const placed = layoutMap({ points: HUB_POINTS, lines: HUB_LINES });
    expect(spread(placed, "x")).toBeGreaterThan(1.4 * spread(placed, "y"));
    expect(spread(placed, "y")).toBeGreaterThan(spread(placed, "z"));
  });

  test("on a tall map it stands upright: the same places, turned a quarter round, and kept on a refresh", () => {
    const lying = layoutMap({ points: HUB_POINTS, lines: HUB_LINES });
    const upright = layoutMap({
      points: HUB_POINTS,
      lines: HUB_LINES,
      upright: true,
    });
    for (const [number, at] of lying) {
      const stood = upright.get(number)!;
      expect(stood.x).toBeCloseTo(-at.y, 9);
      expect(stood.y).toBeCloseTo(at.x, 9);
      expect(stood.z).toBeCloseTo(at.z, 9);
    }
    expect(spread(upright, "y")).toBeGreaterThan(spread(upright, "x"));
    const after = layoutMap({
      points: [...HUB_POINTS, { number: 40, size: 0 }],
      lines: [...HUB_LINES, { from: 40, to: 30 }],
      previous: upright,
      upright: true,
    });
    for (const [number, at] of upright) expect(after.get(number)).toEqual(at);
  });

  test("a small group of its own stays within the network's reach", () => {
    const placed = layoutMap({ points: HUB_POINTS, lines: HUB_LINES });
    const middle = { x: 0, y: 0, z: 0 };
    const farthest = Math.max(
      ...[...placed]
        .filter(([number]) => number < 31)
        .map(([, at]) => distance(at, middle))
    );
    for (const number of [31, 32])
      expect(distance(placed.get(number)!, middle)).toBeLessThan(farthest);
  });

  test("a point without lines stays close by", () => {
    const placed = layoutMap({ points: POINTS, lines: LINES });
    const middle = { x: 0, y: 0, z: 0 };
    const farthest = Math.max(
      ...POINTS.filter((point) => point.number !== 13).map((point) =>
        distance(placed.get(point.number)!, middle)
      )
    );
    expect(distance(placed.get(13)!, middle)).toBeLessThan(farthest * 3);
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
});

describe("the first view", () => {
  test("at the network's middle, every circle whole and the view filled, a nearer circle's place spread out and its size as at the middle", () => {
    const points = [
      { position: { x: -120, y: 0, z: 0 }, radius: 4 },
      { position: { x: 200, y: 40, z: 0 }, radius: 12 },
      { position: { x: 0, y: -80, z: 60 }, radius: 4 },
    ];
    const frame = frameOf(points, VIEW);
    // The mean of the three points.
    expect(frame.center.x).toBeCloseTo(80 / 3, 12);
    expect(frame.center.y).toBeCloseTo(-40 / 3, 12);
    expect(frame.center.z).toBeCloseTo(20, 12);
    const reach = reachOf(points, frame);
    for (const one of reach) expect(one).toBeLessThanOrEqual(1 + 1e-12);
    // The nearest circle, the third, touches the view's bottom edge.
    expect(reach[2]).toBeCloseTo(1, 12);
    expect(Math.max(reach[0], reach[1])).toBeLessThan(1);
  });

  test("it turns around the network's middle: a long arm doesn't pull it out of the core", () => {
    // A core of eight circles, and an arm of two reaching far out.
    const core = [-10, 10].flatMap((x) =>
      [-10, 10].flatMap((y) =>
        [-10, 10].map((z) => ({ position: { x, y, z }, radius: 4 }))
      )
    );
    const points = [
      ...core,
      { position: { x: 150, y: 0, z: 0 }, radius: 4 },
      { position: { x: 300, y: 0, z: 0 }, radius: 4 },
    ];
    const frame = frameOf(points, VIEW);
    // The middle of the box would stand halfway out along the arm, at 145.
    expect(frame.center.x).toBeCloseTo(45, 12);
    expect(frame.center.y).toBeCloseTo(0, 12);
    expect(frame.center.z).toBeCloseTo(0, 12);
    // The arm's end is still in sight, at the view's edge.
    const reach = reachOf(points, frame);
    for (const one of reach) expect(one).toBeLessThanOrEqual(1 + 1e-12);
    expect(reach[9]).toBeCloseTo(1, 12);
  });

  test("a small network isn't drawn as large as the panel; nothing to show: the middle", () => {
    const one = frameOf(
      [{ position: { x: 5, y: 6, z: 7 }, radius: SMALLEST_RADIUS }],
      VIEW
    );
    expect(one.center).toEqual({ x: 5, y: 6, z: 7 });
    // A lone small circle is a twelfth of the panel's height across.
    expect((2 * SMALLEST_RADIUS) / (2 * one.distance * tanUp)).toBeCloseTo(
      1 / 12,
      12
    );
    const none = frameOf([], VIEW);
    expect(none.center).toEqual({ x: 0, y: 0, z: 0 });
    expect(none.distance).toBe(one.distance);
  });
});
