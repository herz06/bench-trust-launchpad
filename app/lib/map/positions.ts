import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  forceZ,
  type SimulationNode,
} from "d3-force-3d";

/**
 * Where each point of the map stands, in three dimensions (the Map tab;
 * app/lib/map/model.ts). Worked out in one go before the first frame, with
 * d3-force-3d: connected points pull together, all points push each other
 * apart, circles keep from overlapping, and a gentle pull to the middle
 * keeps points without lines close by. Nothing flies around on the page.
 *
 * - **The same network always looks the same:** the points start from
 *   fixed places, in the order of their numbers, and the simulation's
 *   random source is d3's own seeded one.
 * - **On a refresh, points keep their places** (`previous`): they are
 *   pinned, and only new points settle in, next to a point they are
 *   connected with, or else in the middle.
 */

/** A point's place, in the map's units. */
export type Position = { x: number; y: number; z: number };

/** The smallest circle's radius, in the map's units. */
export const SMALLEST_RADIUS = 4;

/** A point's radius in the map's units: the smallest at size 0, three times as wide at size 1 (MapPoint.size). */
export function radiusOf(size: number): number {
  const clamped = Number.isFinite(size) ? Math.min(1, Math.max(0, size)) : 0;
  return SMALLEST_RADIUS * (1 + 2 * clamped);
}

/** How many steps a layout takes from scratch (d3's alpha from 1 to its minimum), and after a refresh. */
export const LAYOUT_STEPS = 300;
export const REFRESH_STEPS = 120;

/** The golden angle: new points' offsets around their anchor, spread by their number. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

type Node = SimulationNode & { id: number; radius: number };
type Link = { source: number | Node; target: number | Node };

export function layoutMap(input: {
  points: readonly { number: number; size: number }[];
  lines: readonly { from: number; to: number }[];
  /** Where points stood before: they stay there. */
  previous?: ReadonlyMap<number, Position>;
}): Map<number, Position> {
  const previous = input.previous ?? new Map<number, Position>();
  const points = [...input.points].sort((a, b) => a.number - b.number);
  const placed = new Map<number, Position>();
  if (points.length === 0) return placed;
  const numbers = new Set(points.map((point) => point.number));
  // Each pair once, the smaller number first, in the order of the numbers:
  // the steps work through the lines in turn, so their order would move
  // the result.
  const pairs = new Map<string, { from: number; to: number }>();
  for (const { from, to } of input.lines)
    if (from !== to && numbers.has(from) && numbers.has(to)) {
      const [low, high] = from < to ? [from, to] : [to, from];
      pairs.set(`${low}-${high}`, { from: low, to: high });
    }
  const lines = [...pairs.values()].sort(
    (a, b) => a.from - b.from || a.to - b.to
  );
  const kept = points.filter((point) => previous.has(point.number));
  const fresh = kept.length === 0;

  // Where a new point starts on a refresh: next to the first point it is
  // connected with that already has a place, or else in their middle.
  const middle: Position = { x: 0, y: 0, z: 0 };
  for (const point of kept) {
    const at = previous.get(point.number)!;
    middle.x += at.x / kept.length;
    middle.y += at.y / kept.length;
    middle.z += at.z / kept.length;
  }
  const anchorOf = (number: number): Position => {
    for (const { from, to } of lines) {
      const other = from === number ? to : to === number ? from : null;
      const at = other === null ? undefined : previous.get(other);
      if (at) return at;
    }
    return middle;
  };

  const nodes: Node[] = points.map((point) => {
    const node: Node = { id: point.number, radius: radiusOf(point.size) };
    const before = previous.get(point.number);
    if (before) {
      node.x = node.fx = before.x;
      node.y = node.fy = before.y;
      node.z = node.fz = before.z;
    } else if (!fresh) {
      const anchor = anchorOf(point.number);
      const angle = point.number * GOLDEN_ANGLE;
      const away = 3 * SMALLEST_RADIUS;
      node.x = anchor.x + away * Math.cos(angle);
      node.y = anchor.y + away * Math.sin(angle);
      node.z = anchor.z + away * Math.cos(angle * 1.7);
    }
    // From scratch, d3 places every point itself: on a spiral, by index.
    return node;
  });
  const links: Link[] = lines.map(({ from, to }) => ({
    source: from,
    target: to,
  }));
  const radius = (end: number | Node) =>
    typeof end === "number" ? SMALLEST_RADIUS : end.radius;

  // d3 starts a timer as the simulation is made: stopped at once, the
  // steps are taken here, all of them before anything is drawn.
  const simulation = forceSimulation(nodes, 3)
    .stop()
    .force(
      "link",
      forceLink<Node, Link>(links)
        .id((node) => node.id)
        .distance((link) => 22 + radius(link.source) + radius(link.target))
    )
    .force("charge", forceManyBody<Node>().strength(-60).distanceMax(260))
    .force(
      "collide",
      forceCollide<Node>((node) => node.radius + 1.5)
    )
    .force("x", forceX<Node>(0).strength(0.04))
    .force("y", forceY<Node>(0).strength(0.04))
    .force("z", forceZ<Node>(0).strength(0.04));
  simulation.tick(fresh ? LAYOUT_STEPS : REFRESH_STEPS);

  // From scratch the network is put in the middle; after a refresh nothing
  // moves that had a place.
  const shift: Position = { x: 0, y: 0, z: 0 };
  if (fresh)
    for (const node of nodes) {
      shift.x += (node.x ?? 0) / nodes.length;
      shift.y += (node.y ?? 0) / nodes.length;
      shift.z += (node.z ?? 0) / nodes.length;
    }
  for (const node of nodes) {
    const position = {
      x: (node.x ?? 0) - shift.x,
      y: (node.y ?? 0) - shift.y,
      z: (node.z ?? 0) - shift.z,
    };
    // A step that went wrong leaves no point out of reach.
    placed.set(
      node.id,
      [position.x, position.y, position.z].every(Number.isFinite)
        ? position
        : { ...middle }
    );
  }
  return placed;
}

/**
 * The smallest sphere around the middle of `points` that holds every circle
 * whole: where the camera looks, and how far back it stands to show the
 * whole network.
 */
export function sphereOf(
  points: readonly { position: Position; radius: number }[]
): { center: Position; radius: number } {
  if (points.length === 0)
    return { center: { x: 0, y: 0, z: 0 }, radius: SMALLEST_RADIUS };
  const center: Position = { x: 0, y: 0, z: 0 };
  for (const { position } of points) {
    center.x += position.x / points.length;
    center.y += position.y / points.length;
    center.z += position.z / points.length;
  }
  let radius = SMALLEST_RADIUS;
  for (const { position, radius: own } of points) {
    const distance = Math.hypot(
      position.x - center.x,
      position.y - center.y,
      position.z - center.z
    );
    radius = Math.max(radius, distance + own);
  }
  return { center, radius };
}
