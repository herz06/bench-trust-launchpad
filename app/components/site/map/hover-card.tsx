"use client";

import { useLayoutEffect, useRef } from "react";
import type { MapCard } from "@/app/lib/map/model";
import { CopyAddress } from "../bench-ui";
import type { ScreenSpot } from "./scene";

/** The gap between a circle and its card, in CSS pixels. */
const GAP = 10;
/** How near a card comes to the map's edges. */
const MARGIN = 8;

/**
 * A point's card on the Map tab (app/lib/map/model.ts: mapCard): next to
 * its circle, on the right where it fits and else on the left, always
 * inside the map. It stays open while the mouse is on it, so its address
 * can be copied (`onEnter`, `onLeave`: map-canvas.tsx closes it a moment
 * after the mouse has left both). A finger's touch counts for neither: on
 * a touch screen the card stays until a tap elsewhere on the map, a tap on
 * its Copy button included.
 */
export function HoverCard({
  card,
  spot,
  onEnter,
  onLeave,
}: {
  card: MapCard;
  /** Where the point's circle is drawn in the map (scene.ts: spotOf). */
  spot: ScreenSpot;
  onEnter: () => void;
  onLeave: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Placed before the browser draws it, once its size is known.
  useLayoutEffect(() => {
    const element = ref.current;
    const map = element?.parentElement;
    if (!element || !map) return;
    const width = element.offsetWidth;
    const height = element.offsetHeight;
    const right = spot.x + spot.radius + GAP;
    const roomRight = right + width <= map.clientWidth - MARGIN;
    let left = roomRight ? right : spot.x - spot.radius - GAP - width;
    left = Math.max(MARGIN, Math.min(left, map.clientWidth - MARGIN - width));
    const top = Math.max(
      MARGIN,
      Math.min(spot.y - height / 2, map.clientHeight - MARGIN - height)
    );
    element.style.left = `${left}px`;
    element.style.top = `${top}px`;
  }, [spot, card]);

  return (
    <div
      ref={ref}
      className="map-card"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") onEnter();
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") onLeave();
      }}
    >
      <b className="map-card-head">{card.heading}</b>
      {card.figures ? (
        <dl className="map-card-figures">
          {card.figures.map((figure) => (
            <div key={figure.label}>
              <dt>{figure.label}</dt>
              <dd className={figure.tone}>{figure.value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="map-card-note">{card.note}</p>
      )}
      {card.mint && (
        <div className="map-card-addr">
          <CopyAddress address={card.mint} label="Token address" />
        </div>
      )}
    </div>
  );
}
