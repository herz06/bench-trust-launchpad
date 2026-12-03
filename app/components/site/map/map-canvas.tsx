"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { avatarSources } from "@/app/lib/avatar";
import { layoutMap, radiusOf, type Position } from "@/app/lib/map/positions";
import { mapCard, type MapModel } from "@/app/lib/map/model";
import { HoverCard } from "./hover-card";
import { createMapScene, type MapScene, type ScreenSpot } from "./scene";

/**
 * The Map tab's drawing (docs/README__Bench.md, Map): the 3D scene
 * (scene.ts) in a panel of the page, with a point's card over it. Loaded
 * by map-view.tsx only in the browser, and only on the Map page: three.js
 * is large.
 *
 * - **The layout** (app/lib/map/positions.ts) is worked out again only when
 *   the network changes (another point or line), and the points that had a
 *   place keep it. The figures that change every five seconds only change
 *   the circles' sizes.
 * - **A card** opens while the pointer is over a point, or at a tap on a
 *   touch screen, and closes a moment after the pointer has left both the
 *   point and the card, at a tap elsewhere, or when the view is turned or
 *   zoomed.
 * - **The scene follows** the panel's size, the page's zoom on a wide
 *   window (bench.css: --page-zoom) and the light/dark switch.
 */

/** How long a card stays after the pointer has left its point and the card. */
const CLOSE_MS = 300;

const MIDDLE: Position = { x: 0, y: 0, z: 0 };

type Layout = { shape: string; positions: Map<number, Position> };

/** The network's shape, its points and lines: the layout changes only when this does. */
function shapeOf(model: MapModel): string {
  const points = model.points.map((point) => point.number).join(",");
  const lines = model.lines.map((line) => `${line.from}-${line.to}`).join(",");
  return `${points}|${lines}`;
}

/** Draws `model` in `scene`, laying it out again where its shape has changed. */
function drawModel(
  scene: MapScene,
  model: MapModel,
  layout: { current: Layout | null }
) {
  const shape = shapeOf(model);
  if (layout.current?.shape !== shape)
    layout.current = {
      shape,
      positions: layoutMap({
        points: model.points,
        lines: model.lines,
        previous: layout.current?.positions,
      }),
    };
  const { positions } = layout.current;
  scene.draw(
    model.points.map((point) => ({
      number: point.number,
      position: positions.get(point.number) ?? MIDDLE,
      radius: radiusOf(point.size),
      pictures: point.person ? avatarSources(point.person.avatarUrl) : [],
      self: point.self,
    })),
    model.lines
  );
}

export default function MapCanvas({ model }: { model: MapModel }) {
  const scene = useRef<MapScene | null>(null);
  const layout = useRef<Layout | null>(null);
  /** The model last drawn: a scene made after it (a remount) draws it at once. */
  const latest = useRef<MapModel | null>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState<{
    number: number;
    spot: ScreenSpot;
  } | null>(null);
  const [failed, setFailed] = useState(false);

  const keepOpen = useCallback(() => clearTimeout(closing.current), []);
  const closeSoon = useCallback(() => {
    clearTimeout(closing.current);
    closing.current = setTimeout(() => setOpen(null), CLOSE_MS);
  }, []);
  const closeNow = useCallback(() => {
    clearTimeout(closing.current);
    setOpen(null);
  }, []);

  // The scene lives as long as its panel: made when the panel is there,
  // and everything of it let go when the panel goes.
  const attach = useCallback(
    (host: HTMLDivElement | null) => {
      if (!host) return;
      let made: MapScene;
      try {
        made = createMapScene(host, {
          point(number, spot, how) {
            if (number !== null && spot) {
              clearTimeout(closing.current);
              setOpen({ number, spot });
            } else if (how === "tap") closeNow();
            else closeSoon();
          },
          moved: closeNow,
        });
      } catch {
        // No WebGL here: the page says so.
        setFailed(true);
        return;
      }
      scene.current = made;
      if (latest.current) drawModel(made, latest.current, layout);

      const resized = new ResizeObserver(() => made.resize());
      resized.observe(host);
      // The page's zoom changes with the window's width, not always the
      // panel's own size.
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
        clearTimeout(closing.current);
        made.dispose();
        scene.current = null;
        layout.current = null;
      };
    },
    [closeNow, closeSoon]
  );

  useEffect(() => {
    latest.current = model;
    if (scene.current) drawModel(scene.current, model, layout);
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
      <div className="map-gl" ref={attach} />
      {open && point && (
        <HoverCard
          card={mapCard(point)}
          spot={open.spot}
          onEnter={keepOpen}
          onLeave={closeSoon}
        />
      )}
    </div>
  );
}
