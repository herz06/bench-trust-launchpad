"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { avatarSources } from "@/app/lib/avatar";
import { createCardTiming } from "@/app/lib/map/card-timing";
import { layoutMap, radiusOf, type Position } from "@/app/lib/map/positions";
import { mapCard, type MapModel } from "@/app/lib/map/model";
import { HoverCard } from "./hover-card";
import { MapControls } from "./map-controls";
import { createMapScene, type MapScene, type ScreenSpot } from "./scene";

/**
 * The Map tab's drawing (docs/README__Bench.md, Map): the 3D scene
 * (scene.ts) over the whole map, with a point's card and the view's
 * buttons (map-controls.tsx) over it. Loaded by map-view.tsx only in the
 * browser, and only on the Map page: three.js is large.
 *
 * - **The layout** (app/lib/map/positions.ts) is worked out again only when
 *   the network changes (another point or line), and the points that had a
 *   place keep it. The figures that change every five seconds only change
 *   the circles' sizes. Where the map's free room is taller than wide (a
 *   phone), the network stands upright, and stays so until the page is
 *   opened again.
 * - **The key's corner stays clear** (map-legend.tsx): the first view, and
 *   the one the home button goes back to, fit the network beside the key
 *   on a wide map, or under it (folded) on a phone, whichever leaves more
 *   room.
 * - **A card** opens while the mouse is over a point, and stays while the
 *   mouse is on the card, so its address can be copied. It closes a moment
 *   after the mouse has left both, or when the view is turned or zoomed.
 *   On a touch screen a tap on a point opens it, and it stays until a tap
 *   elsewhere on the map. When it opens, stays and closes:
 *   app/lib/map/card-timing.ts. While a card is open its point's lines
 *   are lit and the rest fades (scene.ts: focus), so the two never
 *   disagree.
 * - **The map fades in** once its first frame is drawn.
 * - **The scene follows** the map's size, the screen's pixel density and
 *   the light/dark switch.
 */

const MIDDLE: Position = { x: 0, y: 0, z: 0 };

/** The room left between the key and the network, in CSS pixels. */
const KEY_GAP = 12;

/**
 * The corner of the map the key covers, folded as on a phone, measured from
 * the map's left or its top, whichever leaves the larger room; and whether
 * that room is taller than wide.
 */
function roomOf(host: HTMLElement) {
  const width = host.clientWidth;
  const height = host.clientHeight;
  const key = host.closest(".map")?.querySelector<HTMLElement>(".map-legend");
  let left = 0;
  let top = 0;
  if (key && width > 0 && height > 0) {
    const map = host.getBoundingClientRect();
    const box = key.getBoundingClientRect();
    // A key opened on a phone counts as folded: it is open for a while only.
    const opened = key.hasAttribute("data-open")
      ? (key.querySelector(".map-key")?.getBoundingClientRect().height ?? 0)
      : 0;
    const right = box.right - map.left + KEY_GAP;
    const bottom = box.bottom - opened - map.top + KEY_GAP;
    if ((width - right) * height >= width * (height - bottom)) left = right;
    else top = bottom;
  }
  return { left, top, upright: height - top > width - left };
}

type Layout = {
  shape: string;
  positions: Map<number, Position>;
  /** Laid out upright (positions.ts), as it stays. */
  upright: boolean;
};

/** The network's shape, its points and lines: the layout changes only when this does. */
function shapeOf(model: MapModel): string {
  const points = model.points.map((point) => point.number).join(",");
  const lines = model.lines.map((line) => `${line.from}-${line.to}`).join(",");
  return `${points}|${lines}`;
}

/**
 * Draws `model` in `scene`, laying it out again where its shape has
 * changed: upright where `upright` says so the first time.
 */
function drawModel(
  scene: MapScene,
  model: MapModel,
  layout: { current: Layout | null },
  upright: () => boolean
) {
  const shape = shapeOf(model);
  if (layout.current?.shape !== shape) {
    const standing = layout.current?.upright ?? upright();
    layout.current = {
      shape,
      upright: standing,
      positions: layoutMap({
        points: model.points,
        lines: model.lines,
        previous: layout.current?.positions,
        upright: standing,
      }),
    };
  }
  const { positions } = layout.current;
  scene.draw(
    model.points.map((point) => ({
      number: point.number,
      position: positions.get(point.number) ?? MIDDLE,
      radius: radiusOf(point.size),
      kind: point.kind,
      pictures: point.person ? avatarSources(point.person.avatarUrl) : [],
      self: point.self,
    })),
    model.lines
  );
}

export default function MapCanvas({ model }: { model: MapModel }) {
  const scene = useRef<MapScene | null>(null);
  const layout = useRef<Layout | null>(null);
  /** The element the scene draws in. */
  const stage = useRef<HTMLElement | null>(null);
  /** The model last drawn: a scene made after it (a remount) draws it at once. */
  const latest = useRef<MapModel | null>(null);
  const [open, setOpen] = useState<{
    number: number;
    spot: ScreenSpot;
  } | null>(null);
  const [failed, setFailed] = useState(false);
  const [shown, setShown] = useState(false);
  const [card] = useState(() =>
    createCardTiming<ScreenSpot>({
      show: (number, spot) => setOpen({ number, spot }),
      hide: () => setOpen(null),
    })
  );
  useEffect(() => () => card.dispose(), [card]);
  // The card and the lit lines open and close together: the point whose
  // card is open is the one in focus.
  const focused = open?.number ?? null;
  useEffect(() => {
    scene.current?.focus(focused);
  }, [focused, shown]);

  // The scene lives as long as its panel: made when the panel is there,
  // and everything of it let go when the panel goes.
  const attach = useCallback(
    (host: HTMLDivElement | null) => {
      if (!host) return;
      let made: MapScene;
      try {
        made = createMapScene(host, { point: card.point, moved: card.moved });
      } catch {
        // No WebGL here: the page says so.
        setFailed(true);
        return;
      }
      scene.current = made;
      stage.current = host;
      // The key's corner is known before the first view is fitted.
      made.room(roomOf(host));
      if (latest.current) {
        drawModel(made, latest.current, layout, () => roomOf(host).upright);
        setShown(true);
      }

      const resized = new ResizeObserver(() => {
        made.resize();
        made.room(roomOf(host));
      });
      resized.observe(host);
      // The screen's pixel density changes with the browser's zoom, not
      // always the map's own size.
      const onWindow = () => made.resize();
      window.addEventListener("resize", onWindow);
      // The light/dark switch sets this attribute: the colors are read
      // again once it has.
      const themed = new MutationObserver(() => made.restyle());
      themed.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
      return () => {
        resized.disconnect();
        window.removeEventListener("resize", onWindow);
        themed.disconnect();
        // Its point is gone with the scene.
        card.moved();
        made.dispose();
        scene.current = null;
        stage.current = null;
        layout.current = null;
      };
    },
    [card]
  );

  useEffect(() => {
    latest.current = model;
    const host = stage.current;
    if (scene.current && host) {
      drawModel(scene.current, model, layout, () => roomOf(host).upright);
      setShown(true);
    }
  }, [model]);

  if (failed)
    return (
      <p className="map-note" role="status">
        This browser can&rsquo;t draw the map.
      </p>
    );

  const point =
    open === null
      ? undefined
      : model.points.find((one) => one.number === open.number);
  return (
    <div className="map-stage">
      <div
        className="map-gl"
        ref={attach}
        data-drawn={shown ? "" : undefined}
      />
      {open && point && (
        <HoverCard
          card={mapCard(point)}
          spot={open.spot}
          onEnter={card.enterCard}
          onLeave={card.leaveCard}
        />
      )}
      <MapControls
        onZoom={(direction) => scene.current?.zoom(direction)}
        onHome={() => scene.current?.home()}
      />
    </div>
  );
}
