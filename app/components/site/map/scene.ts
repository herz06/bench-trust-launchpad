import {
  BufferGeometry,
  CanvasTexture,
  Float32BufferAttribute,
  LineBasicMaterial,
  LineSegments,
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
import { sphereOf, type Position } from "@/app/lib/map/positions";

/**
 * The Map tab's 3D scene (three.js), drawn into a panel of the page
 * (map-canvas.tsx; the Map tab, docs/README__Bench.md). Loaded only on the
 * Map page, and only in the browser.
 *
 * - **Points** are circles that always face the viewer: "TT" small over the
 *   number, as a token's connections are drawn on its page (.cn-tt), or the
 *   person's picture where the viewer may see them. The viewer's own point
 *   has a teal ring.
 * - **Lines** are thin and grey; the viewer's own are teal.
 * - **Every color is the stylesheet's** (bench.css, both themes): read from
 *   its variables when the scene is drawn and again when the theme
 *   switches. The canvas itself is transparent: the page's background is
 *   the map's.
 * - **Turning and zooming** are three.js's OrbitControls: drag turns, the
 *   wheel or a pinch zooms within limits, a right-drag or two fingers pans.
 *   Nothing is clicked: the pointer over a point tells the page which one
 *   (`events.point`), and on a touch screen a tap does.
 * - **A frame is drawn only when something changes**: the points, the
 *   theme, the size, a picture that has loaded, or the view while it is
 *   being turned (and while it glides to a stop).
 */

/** What the scene draws of one point. */
export type ScenePoint = {
  number: number;
  position: Position;
  /** The circle's radius, in the map's units (app/lib/map/positions.ts: radiusOf). */
  radius: number;
  /** The picture's addresses, best first (app/lib/avatar.ts); none where the point is drawn by its number. */
  pictures: readonly string[];
  /** The signed-in viewer's own point. */
  self: boolean;
};

export type SceneLine = { from: number; to: number; mine: boolean };

/** Where a point is drawn, in CSS pixels of the panel (its own, before the page's zoom), and its circle's radius there. */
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
  /** Reads the stylesheet's colors again and redraws: the theme switched. */
  restyle(): void;
  /** The panel's size or the page's zoom changed. */
  resize(): void;
  /** Where a point is drawn now; null where it isn't, or is behind the viewer. */
  spotOf(number: number): ScreenSpot | null;
  dispose(): void;
};

/** A point's picture, in pixels: drawn once, shown at any size. */
const TEXTURE_SIZE = 128;
/** The circle's radius in that picture: room around it for the viewer's ring. */
const CIRCLE = 50;
/** The ring around the viewer's own point, in the picture's pixels. */
const RING = 8;
/** The edge of a circle, in the picture's pixels: .cn-tt's 1 px at 40 px across. */
const EDGE = 2.5;
/** How much larger the point under the pointer is drawn. */
const HOVER_SCALE = 1.15;
/** A tap: a touch that moves less than this many pixels and lasts less than this long. */
const TAP_PIXELS = 8;
const TAP_MS = 500;

/** The stylesheet's colors, as the scene uses them. */
type Palette = {
  /** A circle's fill: the page's background (--bg). */
  fill: string;
  /** The number (--ink) and the "TT" over it (--ink60). */
  ink: string;
  inkSoft: string;
  /** A circle's edge (--ink10). */
  edge: string;
  /** The viewer's ring (--brand). */
  ring: string;
  /** The lines: grey (--ink25 over --bg) and the viewer's own (--teal-text), in sRGB from 0 to 1. */
  line: [number, number, number];
  mine: [number, number, number];
  /** The page's typeface. */
  font: string;
};

/** A CSS color as red, green and blue from 0 to 1, and its alpha, as the browser reads it. */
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

/** The stylesheet's colors for the theme the page is in now. */
function readPalette(probe: CanvasRenderingContext2D): Palette {
  const style = getComputedStyle(document.documentElement);
  const value = (name: string) => style.getPropertyValue(name).trim();
  const [br, bg, bb] = rgbaOf(value("--bg"), probe);
  const [lr, lg, lb, la] = rgbaOf(value("--ink25"), probe);
  // A line is drawn solid: its color over the page's, as the browser
  // would blend it.
  const over = (line: number, page: number) => line * la + page * (1 - la);
  const [mr, mg, mb] = rgbaOf(value("--teal-text"), probe);
  return {
    fill: value("--bg"),
    ink: value("--ink"),
    inkSoft: value("--ink60"),
    edge: value("--ink10"),
    ring: value("--brand"),
    line: [over(lr, br), over(lg, bg), over(lb, bb)],
    mine: [mr, mg, mb],
    font: getComputedStyle(document.body).fontFamily,
  };
}

/** Draws one point's circle into its picture. */
function paint(
  context: CanvasRenderingContext2D,
  point: { number: number; self: boolean },
  picture: HTMLImageElement | null,
  palette: Palette
) {
  const center = TEXTURE_SIZE / 2;
  context.clearRect(0, 0, TEXTURE_SIZE, TEXTURE_SIZE);
  context.save();
  context.beginPath();
  context.arc(center, center, CIRCLE, 0, Math.PI * 2);
  context.fillStyle = palette.fill;
  context.fill();
  if (picture) {
    // The picture fills the circle, as an avatar does.
    context.clip();
    // A picture without a size of its own (some SVGs) fills the circle's
    // square.
    const shorter = Math.min(picture.naturalWidth, picture.naturalHeight);
    const scale = shorter > 0 ? (2 * CIRCLE) / shorter : 0;
    const width = scale > 0 ? picture.naturalWidth * scale : 2 * CIRCLE;
    const height = scale > 0 ? picture.naturalHeight * scale : 2 * CIRCLE;
    context.drawImage(
      picture,
      center - width / 2,
      center - height / 2,
      width,
      height
    );
  }
  context.restore();
  context.beginPath();
  context.arc(center, center, CIRCLE - EDGE / 2, 0, Math.PI * 2);
  context.lineWidth = EDGE;
  context.strokeStyle = palette.edge;
  context.stroke();
  if (!picture) {
    // "TT" small over the number, as .cn-tt: 8.5 px over 12.5 px in a
    // 40 px circle.
    const unit = (2 * CIRCLE) / 40;
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillStyle = palette.inkSoft;
    context.font = `500 ${8.5 * unit}px ${palette.font}`;
    context.fillText("TT", center, center - 6.25 * unit);
    const digits = String(point.number);
    let size = 12.5 * unit;
    context.font = `600 ${size}px ${palette.font}`;
    while (context.measureText(digits).width > CIRCLE * 1.6 && size > 8) {
      size -= 1;
      context.font = `600 ${size}px ${palette.font}`;
    }
    context.fillStyle = palette.ink;
    context.fillText(digits, center, center + 4.25 * unit);
  }
  if (point.self) {
    context.beginPath();
    context.arc(center, center, CIRCLE + RING / 2 + 1, 0, Math.PI * 2);
    context.lineWidth = RING;
    context.strokeStyle = palette.ring;
    context.stroke();
  }
}

/** One point as the scene keeps it. */
type Drawn = {
  point: ScenePoint;
  sprite: Sprite;
  texture: CanvasTexture;
  context: CanvasRenderingContext2D;
  /** The picture it was last painted with, and its theme's stamp. */
  painted: { picture: HTMLImageElement | null; theme: number; self: boolean };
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
  // A picture to a screen reader: what it shows is said in words above it.
  renderer.domElement.setAttribute("role", "img");
  renderer.domElement.setAttribute(
    "aria-label",
    "Map of Bench's tokens and their connections"
  );
  host.appendChild(renderer.domElement);

  const scene = new Scene();
  const camera = new PerspectiveCamera(50, 1, 0.1, 10_000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.rotateSpeed = 0.6;
  controls.zoomSpeed = 0.8;

  const probe = document.createElement("canvas").getContext("2d")!;
  let palette = readPalette(probe);
  /** Goes up by one whenever the theme switches: a point painted before is painted again. */
  let theme = 0;

  const lineMaterial = new LineBasicMaterial();
  const mineMaterial = new LineBasicMaterial();
  const lineSet = new LineSegments(new BufferGeometry(), lineMaterial);
  const mineSet = new LineSegments(new BufferGeometry(), mineMaterial);
  scene.add(lineSet, mineSet);
  const colorLines = () => {
    lineMaterial.color.setRGB(...palette.line, SRGBColorSpace);
    mineMaterial.color.setRGB(...palette.mine, SRGBColorSpace);
  };
  colorLines();

  const drawn = new Map<number, Drawn>();
  /** By address: a picture as it loaded, or null where it couldn't be. */
  const pictures = new Map<string, Promise<HTMLImageElement | null>>();
  /** By point: the picture it has, once loaded. */
  const loaded = new Map<number, HTMLImageElement | null>();
  let disposed = false;
  let fitted = false;
  let hovered: number | null = null;

  // ------------------------------------------------------------ frames

  let frame = 0;
  let turning = false;
  function render() {
    renderer.render(scene, camera);
  }
  function loop() {
    frame = 0;
    if (disposed) return;
    // While the view glides to a stop after a drag, the controls move it
    // (and may ask for the next frame themselves: one is enough).
    const moving = controls.update();
    render();
    if ((moving || turning) && !frame) frame = requestAnimationFrame(loop);
  }
  function wake() {
    if (!frame && !disposed) frame = requestAnimationFrame(loop);
  }
  // A press alone moves nothing: a click on a point keeps its card. Once
  // the view moves, the card is out of place, and the point under the
  // pointer is found again at the pointer's next move.
  controls.addEventListener("start", () => {
    turning = true;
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

  // ------------------------------------------------------------ size

  /** How much larger the page draws everything than its CSS pixels (bench.css: --page-zoom). */
  function pageZoom(): number {
    const own = (host as HTMLElement & { currentCSSZoom?: number })
      .currentCSSZoom;
    if (typeof own === "number" && own > 0) return own;
    const variable = parseFloat(
      getComputedStyle(document.documentElement).getPropertyValue("--page-zoom")
    );
    return variable > 0 ? variable : 1;
  }

  /** Paints every point again, in the colors and typeface the page has now. */
  function repaintAll() {
    palette = readPalette(probe);
    theme += 1;
    colorLines();
    for (const entry of drawn.values()) repaint(entry);
    wake();
  }
  // A point painted before the page's typeface had come is painted again
  // once it has.
  void document.fonts?.ready.then(() => {
    if (!disposed) repaintAll();
  });

  function resize() {
    const width = Math.max(1, host.clientWidth);
    const height = Math.max(1, host.clientHeight);
    // Sharp at the size the page really draws it.
    renderer.setPixelRatio(Math.min(3, window.devicePixelRatio * pageZoom()));
    renderer.setSize(width, height, true);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    wake();
  }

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

  function repaint(entry: Drawn) {
    const picture = loaded.get(entry.point.number) ?? null;
    if (
      entry.painted.picture === picture &&
      entry.painted.theme === theme &&
      entry.painted.self === entry.point.self
    )
      return;
    paint(entry.context, entry.point, picture, palette);
    entry.texture.needsUpdate = true;
    entry.painted = { picture, theme, self: entry.point.self };
  }

  function scaleOf(entry: Drawn) {
    // The sprite's picture is wider than its circle: the circle has the
    // point's radius.
    const across =
      ((2 * entry.point.radius * TEXTURE_SIZE) / 2 / CIRCLE) *
      (entry.point.number === hovered ? HOVER_SCALE : 1);
    entry.sprite.scale.set(across, across, 1);
  }

  function place(point: ScenePoint) {
    let entry = drawn.get(point.number);
    if (!entry) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = TEXTURE_SIZE;
      const context = canvas.getContext("2d")!;
      const texture = new CanvasTexture(canvas);
      texture.colorSpace = SRGBColorSpace;
      const sprite = new Sprite(
        new SpriteMaterial({ map: texture, transparent: true, alphaTest: 0.02 })
      );
      sprite.userData.number = point.number;
      scene.add(sprite);
      entry = {
        point,
        sprite,
        texture,
        context,
        painted: { picture: null, theme: -1, self: false },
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
    entry.sprite.material.dispose();
    entry.texture.dispose();
    drawn.delete(number);
    loaded.delete(number);
  }

  function setLines(
    set: LineSegments,
    lines: readonly SceneLine[],
    at: ReadonlyMap<number, Position>
  ) {
    const coordinates: number[] = [];
    for (const { from, to } of lines) {
      const a = at.get(from);
      const b = at.get(to);
      if (!a || !b) continue;
      coordinates.push(a.x, a.y, a.z, b.x, b.y, b.z);
    }
    set.geometry.dispose();
    const geometry = new BufferGeometry();
    geometry.setAttribute(
      "position",
      new Float32BufferAttribute(coordinates, 3)
    );
    set.geometry = geometry;
  }

  /** Puts the view in front of the whole network, all of it in sight. */
  function fit(points: readonly ScenePoint[]) {
    const { center, radius } = sphereOf(points);
    const halfAngle = ((camera.fov / 2) * Math.PI) / 180;
    // The narrower of the two angles of view decides.
    const narrower = Math.min(
      halfAngle,
      Math.atan(Math.tan(halfAngle) * camera.aspect)
    );
    const distance = (radius / Math.sin(narrower)) * 1.05;
    controls.target.set(center.x, center.y, center.z);
    camera.position.set(center.x, center.y, center.z + distance);
    camera.near = Math.max(0.1, distance / 200);
    camera.far = distance * 20;
    camera.updateProjectionMatrix();
    // Close enough to read a few circles, far enough to see it all small.
    controls.minDistance = Math.max(distance / 30, 2);
    controls.maxDistance = distance * 3;
    controls.update();
  }

  // ------------------------------------------------------------ the pointer

  const raycaster = new Raycaster();
  const pointer = new Vector2();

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
      const fromCenter = Math.hypot(uv.x - 0.5, uv.y - 0.5) * TEXTURE_SIZE;
      if (fromCenter <= CIRCLE) return hit.object.userData.number as number;
    }
    return null;
  }

  function spotOf(number: number): ScreenSpot | null {
    const entry = drawn.get(number);
    if (!entry) return null;
    const at = new Vector3().copy(entry.sprite.position).project(camera);
    if (at.z < -1 || at.z > 1) return null;
    const width = host.clientWidth;
    const height = host.clientHeight;
    const distance = camera.position.distanceTo(entry.sprite.position);
    const halfAngle = ((camera.fov / 2) * Math.PI) / 180;
    const radius =
      (entry.point.radius / (distance * Math.tan(halfAngle))) * (height / 2);
    return {
      x: ((at.x + 1) / 2) * width,
      y: ((1 - at.y) / 2) * height,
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

  const canvas = renderer.domElement;
  const onPointerMove = (event: PointerEvent) => {
    if (event.pointerType !== "mouse" || turning) return;
    const number = pointAt(event.clientX, event.clientY);
    if (number === hovered) return;
    hover(number);
    events.point(number, number === null ? null : spotOf(number), "hover");
  };
  const onPointerLeave = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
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
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointerup", onPointerUp);

  resize();

  return {
    draw(points, lines) {
      const wanted = new Set(points.map((point) => point.number));
      for (const number of [...drawn.keys()])
        if (!wanted.has(number)) forget(number);
      for (const point of points) place(point);
      const at = new Map(points.map((point) => [point.number, point.position]));
      setLines(
        lineSet,
        lines.filter((line) => !line.mine),
        at
      );
      setLines(
        mineSet,
        lines.filter((line) => line.mine),
        at
      );
      if (!fitted && points.length > 0) {
        fit(points);
        fitted = true;
      }
      if (hovered !== null && !wanted.has(hovered)) hover(null);
      wake();
    },
    restyle: repaintAll,
    resize,
    spotOf,
    dispose() {
      disposed = true;
      if (frame) cancelAnimationFrame(frame);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerleave", onPointerLeave);
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointerup", onPointerUp);
      controls.dispose();
      for (const number of [...drawn.keys()]) forget(number);
      lineSet.geometry.dispose();
      mineSet.geometry.dispose();
      lineMaterial.dispose();
      mineMaterial.dispose();
      renderer.dispose();
      canvas.remove();
    },
  };
}
