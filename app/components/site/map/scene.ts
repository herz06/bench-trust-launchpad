import {
  CanvasTexture,
  Fog,
  PerspectiveCamera,
  Raycaster,
  Scene,
  SRGBColorSpace,
  Sprite,
  SpriteMaterial,
  Vector2,
  Vector3,
  WebGLRenderer,
} from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { LineMaterial } from "three/addons/lines/LineMaterial.js";
import { LineSegments2 } from "three/addons/lines/LineSegments2.js";
import { LineSegmentsGeometry } from "three/addons/lines/LineSegmentsGeometry.js";
import type { MapPointKind } from "@/app/lib/map/model";
import {
  frameOf,
  SMALLEST_RADIUS,
  type Position,
} from "@/app/lib/map/positions";

/**
 * The Map tab's 3D scene (three.js), drawn over the whole map
 * (map-canvas.tsx; the Map tab, docs/README__Bench.md). Loaded only on the
 * Map page, and only in the browser.
 *
 * - **Points** are circles that always face the viewer: the token's number
 *   on a disc, or the person's picture where the viewer may see them, with
 *   a thin ring, as wide on a large circle as on a small one (one pen for
 *   all), in the colour of what the point stands for, as the site rings
 *   avatars and colours its pills: teal for a live token, amber for one in
 *   its trusted sale, a grey dashed ring for a member whose token isn't
 *   open yet. A soft shadow lifts it off the map; the viewer's own glows
 *   teal.
 * - **Sizes** say only what a token is trusted with: every circle is drawn
 *   the size it would be at the view's middle, however near or far it
 *   stands, so circles of one size look alike (the user, 2026-12-06: "why
 *   are circles with no token yet bigger than trusted sale tokens?": they
 *   were the same size, the nearer drawn larger). A zoom makes them all
 *   larger or smaller together.
 * - **Lines** are smooth and of one width on any screen (three's
 *   LineMaterial, in CSS pixels), soft ink, drawn behind the circles; the
 *   viewer's own are teal. The point whose card is open (`focus`) has its
 *   lines lit and its neighbours kept, and everything else fades.
 * - **Depth:** what stands farther back fades, the circles into the map's
 *   own background and the lines into its glow (fog), and passes behind
 *   what stands in front, so the network reads as three-dimensional before
 *   it is turned.
 * - **Every colour is the stylesheet's** (bench.css, both themes: --map-*,
 *   --teal-text, --warn, --faint): read from its variables when the scene
 *   is drawn and again when the theme switches. The canvas itself is
 *   transparent over the map's glow (.map).
 * - **Turning and zooming** are three.js's OrbitControls: drag turns, the
 *   wheel or a pinch zooms within limits, a right-drag or two fingers pans.
 *   The buttons zoom, and go back to the first view, by gliding there
 *   (`zoom`, `home`). Nothing is clicked: the pointer over a point tells
 *   the page which one (`events.point`), and on a touch screen a tap does.
 * - **A frame is drawn only when something changes**: the points, the
 *   theme, the size, a picture that has loaded, the focus, or the view
 *   while it is turned, glides, or coasts to a stop.
 */

/** What the scene draws of one point. */
export type ScenePoint = {
  number: number;
  position: Position;
  /** The circle's radius, its ring included, in the map's units (app/lib/map/positions.ts: radiusOf). */
  radius: number;
  /** What the point stands for: its ring's colour. */
  kind: MapPointKind;
  /** The picture's addresses, best first (app/lib/avatar.ts); none where the point is drawn by its number. */
  pictures: readonly string[];
  /** The signed-in viewer's own point. */
  self: boolean;
};

export type SceneLine = { from: number; to: number; mine: boolean };

/** Where a point is drawn, in CSS pixels of the map, and its circle's radius there. */
export type ScreenSpot = { x: number; y: number; radius: number };

export type MapSceneEvents = {
  /**
   * The pointer is over a point, or over none (null). "hover" for a mouse,
   * which only hovers; "tap" for a tap on a touch screen, which opens a
   * point's card (or, on no point, closes it).
   */
  point(
    number: number | null,
    spot: ScreenSpot | null,
    how: "hover" | "tap"
  ): void;
  /** The view is being turned or zoomed: a card at a point's old spot is out of place. */
  moved(): void;
};

export type MapScene = {
  /** Draws these points and lines. The first time, the view is fitted to the whole network; after that it stays where the viewer put it. */
  draw(points: readonly ScenePoint[], lines: readonly SceneLine[]): void;
  /** Lights this point's lines and neighbours and fades the rest; null lights nothing. */
  focus(number: number | null): void;
  /** Glides one step nearer (1) or farther (-1). */
  zoom(direction: 1 | -1): void;
  /** Glides back to the first view: the whole network in sight, as it first stood. */
  home(): void;
  /** Reads the stylesheet's colours again and redraws: the theme switched. */
  restyle(): void;
  /** The map's size changed. */
  resize(): void;
  /**
   * Keeps a corner of the map clear in the first view, and in the one
   * `home` goes back to: the key's, at the top left. `left` is how far it
   * reaches from the map's left edge, or `top` how far down from its top;
   * the network is fitted into the rest, its middle in the rest's middle.
   */
  room(clear: { left: number; top: number }): void;
  /** Where a point is drawn now; null where it isn't, or is behind the viewer. */
  spotOf(number: number): ScreenSpot | null;
  dispose(): void;
};

/**
 * Every circle is drawn in a square of this many units (a picture of it,
 * once, shown at any size): 256 pixels for a picture, the viewer's own and
 * the larger circles, 128 for the rest, which are never drawn large.
 */
const UNITS = 256;
const SMALL_PICTURE = 128;
/** The circle's outer edge, its ring included: the point's radius. Around it, room for its shadow and the viewer's glow. */
const OUTER = 100;
/**
 * The ring of the smallest circle (a larger circle's is as wide in the map,
 * so a smaller share of it: ringOf), and the band of the disc's colour
 * between the ring and the number or picture.
 */
const RING = 11;
const BAND = 8;

/**
 * A circle's ring, in its own units, by its radius in the map: drawn with
 * one pen for every circle (the user, 2026-12-06: "the outline of tokens
 * should be thinner"; it had been a fixed share of each circle, heavy on
 * the large ones). To half a unit: a base is drawn once per width.
 */
function ringOf(radius: number) {
  const ring = (RING * SMALLEST_RADIUS) / Math.max(radius, SMALLEST_RADIUS);
  return Math.round(ring * 2) / 2;
}

/** The disc that holds the number or the picture, inside a ring this wide. */
function discOf(ring: number) {
  return OUTER - ring - BAND;
}
/** How much larger the point under the pointer is drawn. */
const HOVER_SCALE = 1.15;
/** A tap: a touch that moves less than this many pixels and lasts less than this long. */
const TAP_PIXELS = 8;
const TAP_MS = 500;
/** The lines' widths, in CSS pixels: every line, the viewer's own, and those of the point in focus. */
const LINE_WIDTH = 1.25;
const MINE_WIDTH = 1.6;
const LIT_WIDTH = 2;
/** How strong the viewer's own lines are; what is out of focus keeps this share of its strength. */
const MINE_OPACITY = 0.9;
const FADED = 0.2;
/**
 * The fade with depth, from where the view turns about (in the network's
 * radius around its middle): the lines fade into the glow from a little in
 * front of it to well behind it, the circles keep at least this much.
 */
const FOG_FROM = -0.1;
const FOG_TO = 2.4;
const DEEPEST = 0.45;
/** How far one press of a zoom button goes, and how long a glide takes. */
const ZOOM_STEP = 1.45;
const GLIDE_MS = 320;

/** Draw order: the lines first, then the circles over them. */
const LINES_FIRST = 0;
const CIRCLES_AFTER = 10;

/** The stylesheet's colours, as the scene uses them. */
type Palette = {
  /** A circle's disc (--map-disc), and a member's without a token (--surface-2). */
  disc: string;
  noneDisc: string;
  /** The number (--ink), and a member's without a token (--muted). */
  ink: string;
  muted: string;
  /** The rings: live (--teal-text), in its sale (--warn), no token yet (--faint). */
  ring: Record<MapPointKind, string>;
  /** The shadow under a circle (--map-shadow). */
  shadow: string;
  /** The lines (--map-line, its alpha their strength) and the viewer's own (--teal-text), in sRGB from 0 to 1. */
  line: [number, number, number];
  lineAlpha: number;
  mine: [number, number, number];
  /** What far lines fade into: the middle of the map's glow (--map-glow). */
  glow: string;
  /** The page's typeface. */
  font: string;
};

/** A CSS colour as red, green and blue from 0 to 1, and its alpha, as the browser reads it. */
function rgbaOf(
  css: string,
  probe: CanvasRenderingContext2D
): [number, number, number, number] {
  // A value the browser can't read leaves the last one standing: start
  // from none.
  probe.fillStyle = "transparent";
  probe.fillStyle = css;
  const read = String(probe.fillStyle);
  const hex = /^#([\da-f]{2})([\da-f]{2})([\da-f]{2})$/i.exec(read);
  if (hex)
    return [
      parseInt(hex[1], 16) / 255,
      parseInt(hex[2], 16) / 255,
      parseInt(hex[3], 16) / 255,
      1,
    ];
  const parts = /^rgba?\(([^)]*)\)$/i.exec(read)?.[1].split(/[\s,/]+/);
  if (parts && parts.length >= 3) {
    const [r, g, b, a] = parts.map(Number);
    return [r / 255, g / 255, b / 255, Number.isFinite(a) ? a : 1];
  }
  return [0, 0, 0, 0];
}

/** The stylesheet's colours for the theme the page is in now. */
function readPalette(probe: CanvasRenderingContext2D): Palette {
  const style = getComputedStyle(document.documentElement);
  const value = (name: string) => style.getPropertyValue(name).trim();
  const [lr, lg, lb, la] = rgbaOf(value("--map-line"), probe);
  const [mr, mg, mb] = rgbaOf(value("--teal-text"), probe);
  return {
    disc: value("--map-disc"),
    noneDisc: value("--surface-2"),
    ink: value("--ink"),
    muted: value("--muted"),
    ring: {
      live: value("--teal-text"),
      sale: value("--warn"),
      none: value("--faint"),
    },
    shadow: value("--map-shadow"),
    line: [lr, lg, lb],
    lineAlpha: la,
    mine: [mr, mg, mb],
    glow: value("--map-glow"),
    font: getComputedStyle(document.body).fontFamily,
  };
}

/** A square canvas of `size` pixels, drawn on in UNITS (its 2D context, scaled). */
function square(size: number) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = size;
  const context = canvas.getContext("2d")!;
  context.setTransform(size / UNITS, 0, 0, size / UNITS, 0, 0);
  return { canvas, context };
}

const CENTER = UNITS / 2;

function circle(context: CanvasRenderingContext2D, radius: number) {
  context.beginPath();
  context.arc(CENTER, CENTER, radius, 0, Math.PI * 2);
}

/**
 * What every circle of one kind has in common, drawn once per theme and
 * size and then copied (a shadow's blur is slow to draw for each circle):
 * the viewer's glow, the shadow, the disc with its band, and the ring.
 */
function paintBase(
  size: number,
  kind: MapPointKind,
  self: boolean,
  ring: number,
  palette: Palette
): HTMLCanvasElement {
  const { canvas, context } = square(size);
  // A shadow's blur and offset are in the canvas's own pixels, not in
  // UNITS.
  const pixels = size / UNITS;
  if (self) {
    // Only the blurred shadow of a circle drawn outside the picture falls
    // into it: a glow in the ring's teal.
    context.save();
    context.globalAlpha = 0.6;
    context.shadowColor = palette.ring.live;
    context.shadowBlur = 24 * pixels;
    context.shadowOffsetX = size * 2;
    context.beginPath();
    context.arc(CENTER - UNITS * 2, CENTER, OUTER + 4, 0, Math.PI * 2);
    context.fillStyle = palette.ring.live;
    context.fill();
    context.restore();
  }
  // The disc and its band, as one, with the soft shadow under them.
  context.save();
  context.shadowColor = palette.shadow;
  context.shadowBlur = 14 * pixels;
  context.shadowOffsetY = 4 * pixels;
  circle(context, OUTER - ring);
  context.fillStyle = kind === "none" ? palette.noneDisc : palette.disc;
  context.fill();
  context.restore();
  // The ring: what the point stands for.
  context.save();
  circle(context, OUTER - ring / 2);
  context.lineWidth = ring;
  context.strokeStyle = palette.ring[kind];
  if (kind === "none") {
    // Dashed, as the site draws someone without a picture (.av.anon): a
    // few long dashes, which stay dashes at a small circle's size.
    const around = 2 * Math.PI * (OUTER - ring / 2);
    const dashes = 8;
    context.setLineDash([(around / dashes) * 0.6, (around / dashes) * 0.4]);
  }
  context.stroke();
  context.restore();
  return canvas;
}

/** Draws one point's circle: its base, then its number or its picture. */
function paint(
  context: CanvasRenderingContext2D,
  point: { number: number; kind: MapPointKind },
  picture: HTMLImageElement | null,
  base: HTMLCanvasElement,
  ring: number,
  palette: Palette
) {
  const disc = discOf(ring);
  context.clearRect(0, 0, UNITS, UNITS);
  context.drawImage(base, 0, 0, UNITS, UNITS);
  if (picture) {
    // The picture fills the disc, as an avatar does.
    context.save();
    circle(context, disc);
    context.clip();
    // A picture without a size of its own (some SVGs) fills the disc's
    // square.
    const shorter = Math.min(picture.naturalWidth, picture.naturalHeight);
    const scale = shorter > 0 ? (2 * disc) / shorter : 0;
    const width = scale > 0 ? picture.naturalWidth * scale : 2 * disc;
    const height = scale > 0 ? picture.naturalHeight * scale : 2 * disc;
    context.drawImage(
      picture,
      CENTER - width / 2,
      CENTER - height / 2,
      width,
      height
    );
    context.restore();
    return;
  }
  // The number alone: "TT" over it can't be read at a small circle's size
  // (the card and the key say it). As large as fits the disc.
  const digits = String(point.number);
  let font = 0.9 * disc;
  context.font = `600 ${font}px ${palette.font}`;
  while (context.measureText(digits).width > 1.36 * disc && font > 20) {
    font -= 2;
    context.font = `600 ${font}px ${palette.font}`;
  }
  const measured = context.measureText(digits);
  context.textAlign = "center";
  context.textBaseline = "alphabetic";
  context.fillStyle = point.kind === "none" ? palette.muted : palette.ink;
  // Centred on the digits' own height, not the font's.
  context.fillText(
    digits,
    CENTER,
    CENTER +
      (measured.actualBoundingBoxAscent - measured.actualBoundingBoxDescent) / 2
  );
}

/** One point as the scene keeps it. */
type Drawn = {
  point: ScenePoint;
  sprite: Sprite;
  material: SpriteMaterial;
  /** Its picture's canvas and texture: the texture is made anew when the canvas's size changes. */
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  texture: CanvasTexture;
  /** How strong the focus leaves it: 1, or FADED. */
  focus: number;
  /** What it was last painted with, and its theme's stamp. */
  painted: {
    picture: HTMLImageElement | null;
    theme: number;
    self: boolean;
    kind: MapPointKind | null;
    size: number;
    ring: number;
  };
};

/** Lines drawn in one width and colour. */
function lineSet(width: number, order: number) {
  const material = new LineMaterial({
    linewidth: width,
    worldUnits: false,
    transparent: true,
    depthWrite: false,
    fog: true,
  });
  const set = new LineSegments2(new LineSegmentsGeometry(), material);
  set.renderOrder = order;
  set.visible = false;
  return { set, material };
}

/** OrbitControls' coasting after a drag, which it has no public way to stop (three 0.187). */
type Coasting = {
  _sphericalDelta?: { set(a: number, b: number, c: number): unknown };
  _panOffset?: { set(a: number, b: number, c: number): unknown };
};

/**
 * The scene in `host`, an element of the page that it fills. Throws where
 * the browser can't draw WebGL: the page says so instead.
 */
export function createMapScene(
  host: HTMLElement,
  events: MapSceneEvents
): MapScene {
  const renderer = new WebGLRenderer({ antialias: true, alpha: true });
  renderer.setClearAlpha(0);
  renderer.domElement.className = "map-canvas";
  // A picture to a screen reader: the key says in words what it shows.
  renderer.domElement.setAttribute("role", "img");
  renderer.domElement.setAttribute(
    "aria-label",
    "Map of Bench's tokens and their connections"
  );
  host.appendChild(renderer.domElement);

  const scene = new Scene();
  const fog = new Fog(0, 1, 2);
  scene.fog = fog;
  const camera = new PerspectiveCamera(50, 1, 0.1, 10_000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.rotateSpeed = 0.6;
  controls.zoomSpeed = 0.8;
  // An open hand over the map, a closed one while it is dragged.
  controls.cursorStyle = "grab";
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)");

  const probe = document.createElement("canvas").getContext("2d")!;
  let palette = readPalette(probe);
  /** Goes up by one whenever the theme switches: a point painted before is painted again. */
  let theme = 0;
  /** The bases drawn for this theme, by kind, glow, size and ring. */
  let bases = new Map<string, HTMLCanvasElement>();
  function baseOf(
    size: number,
    kind: MapPointKind,
    self: boolean,
    ring: number
  ) {
    const key = `${size} ${kind} ${self} ${ring}`;
    let base = bases.get(key);
    if (!base) {
      base = paintBase(size, kind, self, ring, palette);
      bases.set(key, base);
    }
    return base;
  }

  const plain = lineSet(LINE_WIDTH, LINES_FIRST);
  const mine = lineSet(MINE_WIDTH, LINES_FIRST + 1);
  const lit = lineSet(LIT_WIDTH, LINES_FIRST + 2);
  // The lines of the point in focus stay clear of the fade.
  lit.material.fog = false;
  scene.add(plain.set, mine.set, lit.set);

  const drawn = new Map<number, Drawn>();
  /** By address: a picture as it loaded, or null where it couldn't be. */
  const pictures = new Map<string, Promise<HTMLImageElement | null>>();
  /** By point: the picture it has, once loaded. */
  const loaded = new Map<number, HTMLImageElement | null>();
  /** The lines as last drawn, where their points stood, and what they were. */
  let lines: readonly SceneLine[] = [];
  let at = new Map<number, Position>();
  let linesShape = "";
  let disposed = false;
  let fitted = false;
  let hovered: number | null = null;
  let focused: number | null = null;
  /** The network's radius around its middle, ring included: how deep the fade goes. */
  let reach = SMALLEST_RADIUS;

  function colorAll() {
    plain.material.color.setRGB(...palette.line, SRGBColorSpace);
    mine.material.color.setRGB(...palette.mine, SRGBColorSpace);
    lit.material.color.setRGB(...palette.mine, SRGBColorSpace);
    fog.color.setStyle(palette.glow, SRGBColorSpace);
    shade();
  }

  /** How strong each set of lines and each circle is drawn, for the focus. */
  function shade() {
    const fade = focused === null ? 1 : FADED;
    plain.material.opacity = palette.lineAlpha * fade;
    mine.material.opacity = MINE_OPACITY * fade;
    lit.material.opacity = 1;
    const near = new Set<number>();
    if (focused !== null) {
      near.add(focused);
      for (const line of lines)
        if (line.from === focused) near.add(line.to);
        else if (line.to === focused) near.add(line.from);
    }
    for (const entry of drawn.values())
      entry.focus =
        focused === null || near.has(entry.point.number) ? 1 : FADED;
  }
  colorAll();

  // ------------------------------------------------------------ frames

  let frame = 0;
  let turning = false;
  /** The view moves by itself: coasting after a drag, or gliding. */
  let moving = false;
  /** A glide under way: a zoom changes only the distance, so a turn still coasting goes on; going home moves the view and where it turns about. */
  let glide:
    | { kind: "zoom"; from: number; to: number; start: number }
    | {
        kind: "home";
        from: { position: Vector3; target: Vector3 };
        to: { position: Vector3; target: Vector3 };
        start: number;
      }
    | null = null;

  /** Fades what stands farther back: the lines into the glow, each circle by its own strength. */
  function fade() {
    const distance = camera.position.distanceTo(controls.target);
    const near = Math.max(0, distance + FOG_FROM * reach);
    const far = Math.max(near + 1, distance + FOG_TO * reach);
    fog.near = near;
    fog.far = far;
    for (const entry of drawn.values()) {
      const depth = camera.position.distanceTo(entry.sprite.position);
      const t = Math.min(1, Math.max(0, (depth - near) / (far - near)));
      entry.material.opacity = (1 - t * (1 - DEEPEST)) * entry.focus;
    }
  }

  function render() {
    fade();
    // A zoom changes the distance every circle is sized by.
    const distance = middleDistance();
    for (const entry of drawn.values()) scaleOf(entry, distance);
    renderer.render(scene, camera);
  }

  function step(now: number) {
    if (!glide) return;
    const t = still?.matches ? 1 : Math.min(1, (now - glide.start) / GLIDE_MS);
    // Fast at first, then easing into place.
    const eased = 1 - (1 - t) ** 3;
    if (glide.kind === "zoom") {
      const offset = camera.position.clone().sub(controls.target);
      offset.setLength(glide.from + (glide.to - glide.from) * eased);
      camera.position.copy(controls.target).add(offset);
    } else {
      camera.position.lerpVectors(
        glide.from.position,
        glide.to.position,
        eased
      );
      controls.target.lerpVectors(glide.from.target, glide.to.target, eased);
    }
    if (t >= 1) glide = null;
  }

  function loop(now: number) {
    frame = 0;
    if (disposed) return;
    step(now);
    // While the view coasts to a stop after a drag, the controls move it
    // (and may ask for the next frame themselves: one is enough).
    const coasting = controls.update();
    render();
    const wasMoving = moving;
    moving = coasting || glide !== null;
    if ((moving || turning) && !frame) frame = requestAnimationFrame(loop);
    // Once it stands still, what is under a resting mouse is found again.
    if (wasMoving && !moving && !turning) lookAgain();
  }
  function wake() {
    if (!frame && !disposed) frame = requestAnimationFrame(loop);
  }
  // A press alone moves nothing: a click on a point keeps its card. Once
  // the view moves, the card is out of place, and the point under the
  // pointer is found again once it stands still.
  controls.addEventListener("start", () => {
    turning = true;
    // A drag or the wheel takes over from a glide.
    glide = null;
    wake();
  });
  controls.addEventListener("end", () => {
    turning = false;
    wake();
  });
  controls.addEventListener("change", () => {
    hover(null);
    events.moved();
    wake();
  });

  /** Stops a turn still coasting after a drag, so a glide home ends where it should. */
  function stopCoasting() {
    const inner = controls as unknown as Coasting;
    inner._sphericalDelta?.set(0, 0, 0);
    inner._panOffset?.set(0, 0, 0);
  }

  // ------------------------------------------------------------ size

  /** The corner kept clear (`room`), at most half the map each way. */
  let clear = { left: 0, top: 0 };

  /**
   * Draws the view's middle in the middle of the map less the corner kept
   * clear: the picture is moved over by half the corner, so turning and
   * zooming still go around the network's middle.
   */
  function offset() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    const left = Math.min(clear.left, width / 2);
    const top = Math.min(clear.top, height / 2);
    if (left > 0 || top > 0)
      camera.setViewOffset(width, height, -left / 2, -top / 2, width, height);
    else camera.clearViewOffset();
  }

  /** The view the network is fitted to: the map less the corner kept clear. */
  function viewFor() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    const across = width - Math.min(clear.left, width / 2);
    const up = height - Math.min(clear.top, height / 2);
    const half = Math.atan(
      Math.tan((camera.fov * Math.PI) / 360) * (up / height)
    );
    return { fov: (half * 360) / Math.PI, aspect: across / up };
  }

  function resize() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    // The map isn't drawn larger on a wide window (bench.css: the map's
    // main has no --page-zoom), so a CSS pixel is the screen's.
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
    // Its CSS size is the map's (.map-canvas): only the drawing size here.
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    offset();
    camera.updateProjectionMatrix();
    wake();
  }

  /** Paints every point again, in the colours and typeface the page has now. */
  function repaintAll() {
    palette = readPalette(probe);
    theme += 1;
    bases = new Map();
    colorAll();
    for (const entry of drawn.values()) repaint(entry);
    wake();
  }
  // A point painted before the page's typeface had come is painted again
  // once it has.
  void document.fonts?.ready.then(() => {
    if (!disposed) repaintAll();
  });

  // ------------------------------------------------------------ points

  function pictureOf(sources: readonly string[]) {
    const key = sources.join(" ");
    let found = pictures.get(key);
    if (!found) {
      found = new Promise<HTMLImageElement | null>((resolve) => {
        const tryFrom = (index: number) => {
          if (index >= sources.length) return resolve(null);
          const image = new Image();
          // Drawn into the scene, the picture must allow it (X's do), and
          // it goes without the page's address, as the site's avatars do.
          image.crossOrigin = "anonymous";
          image.referrerPolicy = "no-referrer";
          image.decoding = "async";
          image.onload = () => resolve(image);
          image.onerror = () => tryFrom(index + 1);
          image.src = sources[index];
        };
        tryFrom(0);
      });
      pictures.set(key, found);
    }
    return found;
  }

  /** How many pixels a point's picture has: more where it is drawn large or holds a picture. */
  function sizeOf(point: ScenePoint, picture: HTMLImageElement | null) {
    return picture || point.self || point.radius >= 2 * SMALLEST_RADIUS
      ? UNITS
      : SMALL_PICTURE;
  }

  /**
   * A texture of a point's canvas. Its colours stay as drawn, not
   * premultiplied by their alpha: three converts the colours to the
   * screen's after the alpha, which would turn a faded circle into a pale
   * blot. Where its edge meets nothing, the edge darkens a little: only
   * the ring's and the shadow's, which are dark or coloured anyway.
   */
  function textureOf(canvas: HTMLCanvasElement) {
    const texture = new CanvasTexture(canvas);
    texture.colorSpace = SRGBColorSpace;
    return texture;
  }

  function repaint(entry: Drawn) {
    const picture = loaded.get(entry.point.number) ?? null;
    const { painted, point } = entry;
    const size = sizeOf(point, picture);
    // A circle whose size changed (what it is trusted with) keeps the
    // same pen: its ring's share of it changes.
    const ring = ringOf(point.radius);
    if (
      painted.picture === picture &&
      painted.theme === theme &&
      painted.self === point.self &&
      painted.kind === point.kind &&
      painted.size === size &&
      painted.ring === ring
    )
      return;
    if (size !== entry.canvas.width) {
      // Another size: a canvas and a texture of its own.
      const made = square(size);
      entry.canvas = made.canvas;
      entry.context = made.context;
      entry.texture.dispose();
      entry.texture = textureOf(made.canvas);
      entry.material.map = entry.texture;
      entry.material.needsUpdate = true;
    }
    paint(
      entry.context,
      point,
      picture,
      baseOf(size, point.kind, point.self, ring),
      ring,
      palette
    );
    entry.texture.needsUpdate = true;
    entry.painted = {
      picture,
      theme,
      self: point.self,
      kind: point.kind,
      size,
      ring,
    };
  }

  /** How far the camera stands from where the view turns about: every circle is drawn the size it would be there. */
  function middleDistance() {
    return Math.max(1e-6, camera.position.distanceTo(controls.target));
  }

  /**
   * A circle's size: as at the view's middle, wherever it stands. Its
   * material doesn't shrink it with depth (sizeAttenuation), so its scale
   * is its size one unit from the camera: three's sprite shader multiplies
   * it by the circle's depth.
   */
  function scaleOf(entry: Drawn, distance = middleDistance()) {
    // The sprite's picture is wider than its circle: the circle has the
    // point's radius.
    const across =
      ((2 * entry.point.radius * UNITS) / 2 / OUTER) *
      (entry.point.number === hovered ? HOVER_SCALE : 1);
    entry.sprite.scale.set(across / distance, across / distance, 1);
  }

  function place(point: ScenePoint) {
    let entry = drawn.get(point.number);
    if (!entry) {
      const { canvas, context } = square(sizeOf(point, null));
      const texture = textureOf(canvas);
      const material = new SpriteMaterial({
        map: texture,
        transparent: true,
        alphaTest: 0.02,
        // The circles fade by their own strength (fade()), into whatever
        // is behind them.
        fog: false,
        // Not smaller farther back: scaleOf sizes it as at the view's
        // middle.
        sizeAttenuation: false,
      });
      const sprite = new Sprite(material);
      sprite.renderOrder = CIRCLES_AFTER;
      sprite.userData.number = point.number;
      scene.add(sprite);
      entry = {
        point,
        sprite,
        material,
        canvas,
        context,
        texture,
        focus: 1,
        painted: {
          picture: null,
          theme: -1,
          self: false,
          kind: null,
          size: 0,
          ring: 0,
        },
      };
      drawn.set(point.number, entry);
    }
    entry.point = point;
    entry.sprite.position.set(
      point.position.x,
      point.position.y,
      point.position.z
    );
    scaleOf(entry);
    // A point drawn by its number now drops the picture it had.
    if (point.pictures.length === 0) loaded.delete(point.number);
    repaint(entry);
    if (point.pictures.length > 0) {
      void pictureOf(point.pictures).then((picture) => {
        if (disposed) return;
        const current = drawn.get(point.number);
        // Only for the point as it still is: the same addresses (each draw
        // hands over new lists of them).
        if (
          !current ||
          current.point.pictures.join(" ") !== point.pictures.join(" ")
        )
          return;
        loaded.set(point.number, picture);
        repaint(current);
        wake();
      });
    }
  }

  function forget(number: number) {
    const entry = drawn.get(number);
    if (!entry) return;
    scene.remove(entry.sprite);
    entry.material.dispose();
    entry.texture.dispose();
    drawn.delete(number);
    loaded.delete(number);
  }

  /** Puts these lines in `set`, in a geometry of their own (the old one is let go). */
  function setLines(set: LineSegments2, chosen: readonly SceneLine[]) {
    const coordinates: number[] = [];
    for (const { from, to } of chosen) {
      const a = at.get(from);
      const b = at.get(to);
      if (!a || !b) continue;
      coordinates.push(a.x, a.y, a.z, b.x, b.y, b.z);
    }
    set.geometry.dispose();
    const geometry = new LineSegmentsGeometry();
    if (coordinates.length > 0) geometry.setPositions(coordinates);
    set.geometry = geometry;
    set.visible = coordinates.length > 0;
  }

  /** The lit lines: those of the point in focus. */
  function lightLines() {
    setLines(
      lit.set,
      focused === null
        ? []
        : lines.filter((line) => line.from === focused || line.to === focused)
    );
  }

  /** The view in front of the whole network, every circle in sight, turning around the network's middle (positions.ts: frameOf). */
  function frameFor(points: Iterable<ScenePoint>) {
    const all = [...points];
    const { center, distance } = frameOf(all, viewFor());
    reach = SMALLEST_RADIUS;
    for (const { position, radius } of all)
      reach = Math.max(
        reach,
        Math.hypot(
          position.x - center.x,
          position.y - center.y,
          position.z - center.z
        ) + radius
      );
    camera.near = Math.max(0.1, distance / 200);
    camera.far = distance * 20;
    camera.updateProjectionMatrix();
    // Close enough for a circle to fill much of the map, far enough to
    // see the whole network small.
    controls.minDistance = 2 * SMALLEST_RADIUS;
    controls.maxDistance = distance * 3;
    return {
      position: new Vector3(center.x, center.y, center.z + distance),
      target: new Vector3(center.x, center.y, center.z),
    };
  }

  function fit(points: readonly ScenePoint[]) {
    const view = frameFor(points);
    controls.target.copy(view.target);
    camera.position.copy(view.position);
    controls.update();
  }

  // ------------------------------------------------------------ the pointer

  const raycaster = new Raycaster();
  const pointer = new Vector2();
  /** Where a mouse last was over the map; null once it has left. */
  let mouse: { x: number; y: number } | null = null;

  /** The point at these coordinates of the window, if any: its circle, not the corners of its picture. */
  function pointAt(clientX: number, clientY: number): number | null {
    const box = renderer.domElement.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return null;
    pointer.set(
      ((clientX - box.left) / box.width) * 2 - 1,
      -((clientY - box.top) / box.height) * 2 + 1
    );
    raycaster.setFromCamera(pointer, camera);
    const sprites = [...drawn.values()].map((entry) => entry.sprite);
    for (const hit of raycaster.intersectObjects(sprites, false)) {
      const uv = hit.uv;
      if (!uv) continue;
      const fromCenter = Math.hypot(uv.x - 0.5, uv.y - 0.5) * UNITS;
      if (fromCenter <= OUTER) return hit.object.userData.number as number;
    }
    return null;
  }

  function spotOf(number: number): ScreenSpot | null {
    const entry = drawn.get(number);
    if (!entry) return null;
    const point = new Vector3().copy(entry.sprite.position).project(camera);
    if (point.z < -1 || point.z > 1) return null;
    const width = host.clientWidth;
    const height = host.clientHeight;
    // Drawn the size it would be at the view's middle (scaleOf).
    const distance = middleDistance();
    const halfAngle = ((camera.fov / 2) * Math.PI) / 180;
    const radius =
      (entry.point.radius / (distance * Math.tan(halfAngle))) * (height / 2);
    return {
      x: ((point.x + 1) / 2) * width,
      y: ((1 - point.y) / 2) * height,
      radius,
    };
  }

  function hover(number: number | null) {
    if (number === hovered) return;
    const before = hovered === null ? undefined : drawn.get(hovered);
    hovered = number;
    if (before) scaleOf(before);
    const now = number === null ? undefined : drawn.get(number);
    if (now) scaleOf(now);
    wake();
  }

  /** The point under a resting mouse, found again once the view stands still. */
  function lookAgain() {
    if (!mouse) return;
    const number = pointAt(mouse.x, mouse.y);
    if (number === hovered) return;
    hover(number);
    events.point(number, number === null ? null : spotOf(number), "hover");
  }

  const canvas = renderer.domElement;
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    mouse = { x: event.clientX, y: event.clientY };
    // While the view moves a card would close again at the next frame:
    // the point under the mouse is found once it stands still.
    if (turning || moving) return;
    const number = pointAt(event.clientX, event.clientY);
    if (number === hovered) return;
    hover(number);
    events.point(number, number === null ? null : spotOf(number), "hover");
  };
  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    mouse = null;
    hover(null);
    events.point(null, null, "hover");
  };
  let press: { x: number; y: number; at: number } | null = null;
  const onPointerDown = (event: PointerEvent) => {
    press =
      event.pointerType === "mouse"
        ? null
        : { x: event.clientX, y: event.clientY, at: performance.now() };
  };
  const onPointerUp = (event: PointerEvent) => {
    const start = press;
    press = null;
    if (!start || event.pointerType === "mouse") return;
    const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    if (moved > TAP_PIXELS || performance.now() - start.at > TAP_MS) return;
    const number = pointAt(event.clientX, event.clientY);
    hover(number);
    events.point(number, number === null ? null : spotOf(number), "tap");
  };
  // After the browser has given the drawing back (a phone that ran short
  // of memory), everything is drawn again.
  const onRestored = () => {
    for (const entry of drawn.values()) entry.texture.needsUpdate = true;
    wake();
  };
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);
  canvas.addEventListener("webglcontextrestored", onRestored);

  resize();

  return {
    draw(points, drawnLines) {
      const wanted = new Set(points.map((point) => point.number));
      for (const number of [...drawn.keys()])
        if (!wanted.has(number)) forget(number);
      for (const point of points) place(point);
      // The lines are made again only where they or their points' places
      // changed: the figures that change every five seconds change sizes.
      const shape = drawnLines
        .map((line) => `${line.from}-${line.to}${line.mine ? "m" : ""}`)
        .join(",");
      const samePlaces =
        points.length === at.size &&
        points.every((point) => at.get(point.number) === point.position);
      lines = drawnLines;
      if (shape !== linesShape || !samePlaces) {
        at = new Map(points.map((point) => [point.number, point.position]));
        linesShape = shape;
        setLines(
          plain.set,
          lines.filter((line) => !line.mine)
        );
        setLines(
          mine.set,
          lines.filter((line) => line.mine)
        );
        if (focused !== null && !wanted.has(focused)) focused = null;
        lightLines();
      }
      shade();
      if (!fitted && points.length > 0) {
        fit(points);
        fitted = true;
      }
      if (hovered !== null && !wanted.has(hovered)) hover(null);
      wake();
    },
    focus(number) {
      const next = number !== null && drawn.has(number) ? number : null;
      if (next === focused) return;
      focused = next;
      lightLines();
      shade();
      wake();
    },
    zoom(direction) {
      const now = camera.position.distanceTo(controls.target);
      // A second press while a zoom glides goes on from where it was
      // going.
      const from = glide?.kind === "zoom" ? glide.to : now;
      const to = Math.min(
        controls.maxDistance,
        Math.max(
          controls.minDistance,
          from * (direction === 1 ? 1 / ZOOM_STEP : ZOOM_STEP)
        )
      );
      glide = { kind: "zoom", from: now, to, start: performance.now() };
      wake();
    },
    home() {
      if (drawn.size === 0) return;
      stopCoasting();
      const to = frameFor([...drawn.values()].map((entry) => entry.point));
      glide = {
        kind: "home",
        from: {
          position: camera.position.clone(),
          target: controls.target.clone(),
        },
        to,
        start: performance.now(),
      };
      wake();
    },
    restyle: repaintAll,
    resize,
    room(next) {
      if (next.left === clear.left && next.top === clear.top) return;
      clear = { left: Math.max(0, next.left), top: Math.max(0, next.top) };
      offset();
      camera.updateProjectionMatrix();
      wake();
    },
    spotOf,
    dispose() {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("webglcontextrestored", onRestored);
      controls.dispose();
      for (const number of [...drawn.keys()]) forget(number);
      for (const { set, material } of [plain, mine, lit]) {
        set.geometry.dispose();
        material.dispose();
      }
      renderer.dispose();
      canvas.remove();
    },
  };
}
