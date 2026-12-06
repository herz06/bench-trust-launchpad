/**
 * Types for what app/lib/map/positions.ts uses of d3-force-3d 3.0.6, which
 * ships none: the simulation and its forces, as its own sources
 * (node_modules/d3-force-3d/src) define them.
 */
declare module "d3-force-3d" {
  export interface SimulationNode {
    index?: number;
    x?: number;
    y?: number;
    z?: number;
    vx?: number;
    vy?: number;
    vz?: number;
    fx?: number | null;
    fy?: number | null;
    fz?: number | null;
  }

  export interface SimulationLink<Node extends SimulationNode> {
    source: Node | string | number;
    target: Node | string | number;
    index?: number;
  }

  export interface Force<Node extends SimulationNode> {
    (alpha: number): void;
    initialize?(nodes: Node[], random: () => number, dimensions: number): void;
  }

  export interface Simulation<Node extends SimulationNode> {
    tick(iterations?: number): this;
    stop(): this;
    alpha(): number;
    alpha(alpha: number): this;
    alphaMin(): number;
    alphaMin(min: number): this;
    alphaDecay(): number;
    alphaDecay(decay: number): this;
    velocityDecay(): number;
    velocityDecay(decay: number): this;
    randomSource(): () => number;
    randomSource(source: () => number): this;
    force(name: string): Force<Node> | undefined;
    force(name: string, force: Force<Node> | null): this;
    nodes(): Node[];
  }

  export function forceSimulation<Node extends SimulationNode>(
    nodes?: Node[],
    dimensions?: number
  ): Simulation<Node>;

  type PerNode<Node, Value> =
    Value | ((node: Node, index: number, nodes: Node[]) => Value);

  export interface LinkForce<
    Node extends SimulationNode,
    Link extends SimulationLink<Node>,
  > extends Force<Node> {
    id(id: (node: Node, index: number, nodes: Node[]) => string | number): this;
    distance(
      distance: number | ((link: Link, index: number, links: Link[]) => number)
    ): this;
    strength(
      strength: number | ((link: Link, index: number, links: Link[]) => number)
    ): this;
    iterations(iterations: number): this;
  }

  export function forceLink<
    Node extends SimulationNode,
    Link extends SimulationLink<Node>,
  >(links?: Link[]): LinkForce<Node, Link>;

  export interface ManyBodyForce<
    Node extends SimulationNode,
  > extends Force<Node> {
    strength(strength: PerNode<Node, number>): this;
    theta(theta: number): this;
    distanceMin(distance: number): this;
    distanceMax(distance: number): this;
  }

  export function forceManyBody<
    Node extends SimulationNode,
  >(): ManyBodyForce<Node>;

  export interface CollideForce<
    Node extends SimulationNode,
  > extends Force<Node> {
    radius(radius: PerNode<Node, number>): this;
    strength(strength: number): this;
    iterations(iterations: number): this;
  }

  export function forceCollide<Node extends SimulationNode>(
    radius?: PerNode<Node, number>
  ): CollideForce<Node>;

  export interface PositionForce<
    Node extends SimulationNode,
  > extends Force<Node> {
    strength(strength: PerNode<Node, number>): this;
  }

  export function forceX<Node extends SimulationNode>(
    x?: number
  ): PositionForce<Node>;
  export function forceY<Node extends SimulationNode>(
    y?: number
  ): PositionForce<Node>;
  export function forceZ<Node extends SimulationNode>(
    z?: number
  ): PositionForce<Node>;
}
