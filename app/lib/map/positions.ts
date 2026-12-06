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
 * - **Hubs stand apart** (the user, 2026-12-06: "order the connections in
 *   a way that makes the network clearer"): a point pushes the others away
 *   the harder the more connections it has (`PUSH`), so the busiest points
 *   don't crowd into one knot: each stands with its own connections around
 *   it, and the points they share stand between them.
 * - **The network lies in the map's shape:** pulled to the middle harder up
 *   and down than across, and harder still in depth (`PULL`), it spreads
 *   wider than tall, as the map on a wide screen, and about a third as deep
 *   as wide, so fewer circles stand in front of others in the first view;
 *   it is still three-dimensional when turned. On a tall map it stands
 *   upright, the same arrangement turned a quarter round (`upright`).
 * - **A small group stays close:** a point or a few points not connected
 *   to the largest group are pulled to the middle harder (`APART`), so they
 *   don't drift off and make the rest small.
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

/** The room a line leaves between the two circles it joins, in the map's units: a little more than one small circle's width. */
const LINE_GAP = 10;

/**
 * How hard a point pushes the others away: this times the square root of
 * its connections and one (d3's charge), as far as PUSH_REACH. A point
 * with 24 connections pushes five times as hard as one without.
 */
const PUSH = -45;
const PUSH_REACH = 400;

/** How hard each point is pulled to the middle, across, up and down, and in depth. */
const PULL = { x: 0.03, y: 0.08, z: 0.25 };

/** How many times harder a point outside the largest group is pulled across and up and down. */
const APART = 6;

/** The golden angle: new points' offsets around their anchor, spread by their number. */
const GOLDEN_ANGLE = Math.PI * (3 - Math.sqrt(5));

type Node = SimulationNode & { id: number; radius: number };
type Link = { source: number | Node; target: number | Node };

/** A place on a wide map, turned a quarter round for a tall one; and back. */
const standUp = (at: Position): Position => ({ x: -at.y, y: at.x, z: at.z });
const lieDown = (at: Position): Position => ({ x: at.y, y: -at.x, z: at.z });

/**
 * The connections each point has, and the points in the largest group of
 * points connected to each other (all of them, where two groups are as
 * large).
 */
function structureOf(
  numbers: readonly number[],
  lines: readonly { from: number; to: number }[]
) {
  const degree = new Map<number, number>();
  const parent = new Map(numbers.map((number) => [number, number]));
  const rootOf = (number: number): number => {
    let root = number;
    while (parent.get(root) !== root) root = parent.get(root)!;
    parent.set(number, root);
    return root;
  };
  for (const { from, to } of lines) {
    degree.set(from, (degree.get(from) ?? 0) + 1);
    degree.set(to, (degree.get(to) ?? 0) + 1);
    parent.set(rootOf(from), rootOf(to));
  }
  const sizes = new Map<number, number>();
  for (const number of numbers)
    sizes.set(rootOf(number), (sizes.get(rootOf(number)) ?? 0) + 1);
  const largest = Math.max(...sizes.values());
  const main = new Set(
    numbers.filter((number) => sizes.get(rootOf(number)) === largest)
  );
  return { degree, main };
}

export function layoutMap(input: {
  points: readonly { number: number; size: number }[];
  lines: readonly { from: number; to: number }[];
  /** Where points stood before: they stay there. */
  previous?: ReadonlyMap<number, Position>;
  /**
   * The map is taller than wide: the network stands upright. `previous`
   * is then where points stood upright, as this returned them.
   */
  upright?: boolean;
}): Map<number, Position> {
  const upright = input.upright ?? false;
  // Worked out lying down, as on a wide map, and stood up at the end.
  const previous = new Map(
    [...(input.previous ?? new Map<number, Position>())].map(
      ([number, at]) => [number, upright ? lieDown(at) : at] as const
    )
  );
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
  const { degree, main } = structureOf(
    points.map((point) => point.number),
    lines
  );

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
        .distance(
          (link) => LINE_GAP + radius(link.source) + radius(link.target)
        )
    )
    .force(
      "charge",
      forceManyBody<Node>()
        .strength((node) => PUSH * Math.sqrt((degree.get(node.id) ?? 0) + 1))
        .distanceMax(PUSH_REACH)
    )
    .force(
      "collide",
      forceCollide<Node>((node) => node.radius + 2)
    )
    .force(
      "x",
      forceX<Node>(0).strength(
        (node) => PULL.x * (main.has(node.id) ? 1 : APART)
      )
    )
    .force(
      "y",
      forceY<Node>(0).strength(
        (node) => PULL.y * (main.has(node.id) ? 1 : APART)
      )
    )
    .force("z", forceZ<Node>(0).strength(PULL.z));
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
    const at = [position.x, position.y, position.z].every(Number.isFinite)
      ? position
      : { ...middle };
    placed.set(node.id, upright ? standUp(at) : at);
  }
  return placed;
}

/**
 * The least half-height of the first view, in the map's units: a network of
 * a few points isn't drawn as large as the panel.
 */
const LEAST_HALF_VIEW = 12 * SMALLEST_RADIUS;

/**
 * Where the camera first stands: in front of the network, looking along −z
 * as the scene starts, at the network's middle, and just far enough back
 * that every circle is whole in a view of this angle (`fov`, the vertical
 * one, in degrees) and shape (`aspect`, its width over its height), with a
 * margin around it. Every circle is drawn the size it would be at the
 * middle, however near or far it stands (scene.ts), and counts as such:
 * only where it is drawn spreads out the nearer it stands.
 *
 * The middle is the mean of the points, where `layoutMap` puts a network
 * laid out from scratch, and the view turns around it (scene.ts): the bulk
 * of the network stays in place while it turns, and its long arms swing
 * around it. The middle of the box around the circles would stand out
 * along an arm, and the core would swing instead (the user, 2026-12-03:
 * "it feels weird moving the model, like it is weirdly centered").
 */
export function frameOf(
  points: readonly { position: Position; radius: number }[],
  view: { fov: number; aspect: number },
  margin = 1.08
): { center: Position; distance: number } {
  const tanUp = Math.tan((view.fov * Math.PI) / 360);
  const tanAcross = tanUp * view.aspect;
  const center: Position = { x: 0, y: 0, z: 0 };
  let distance = LEAST_HALF_VIEW / tanUp;
  if (points.length === 0) return { center, distance };
  for (const { position } of points)
    for (const axis of ["x", "y", "z"] as const)
      center[axis] += position[axis] / points.length;
  for (const { position, radius } of points) {
    const across = Math.abs(position.x - center.x) * margin;
    const up = Math.abs(position.y - center.y) * margin;
    // How much nearer the camera the circle stands than the middle.
    const nearer = position.z - center.z;
    distance = Math.max(
      distance,
      whole(across, radius * margin, nearer, tanAcross),
      whole(up, radius * margin, nearer, tanUp),
      nearer + 2 * radius
    );
  }
  return { center, distance };
}

/**
 * The least distance d from the camera to the middle at which a circle is
 * whole within half the view, whose half-angle has the tangent `tan`: the
 * circle's middle `off` the view's middle that way and `nearer` the camera
 * than it, the circle drawn the size it would be at the middle. Its far
 * edge, at off / (d − nearer) + radius / d, meets the view's edge at the
 * larger root of tan·d² − (tan·nearer + off + radius)·d + radius·nearer.
 */
function whole(off: number, radius: number, nearer: number, tan: number) {
  const sum = tan * nearer + off + radius;
  return (sum + Math.sqrt(sum * sum - 4 * tan * radius * nearer)) / (2 * tan);
}
