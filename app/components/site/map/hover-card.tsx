"use client";

import { useLayoutEffect, useRef } from "react";
import {
  STATUS_LABEL,
  type MapCard,
  type MapPointKind,
} from "@/app/lib/map/model";
import { CopyAddress, LoadingSign } from "../bench-ui";
import type { ScreenSpot } from "./scene";

/** A status's pill, as the Connections page draws Live and Trusted Sale (bench.css: .pill). */
const PILL: Record<MapPointKind, string> = {
  live: "pill live",
  sale: "pill presale",
  none: "pill off",
};

/** The gap between a circle and its card, in CSS pixels. */
const GAP = 10;
/** How near a card comes to the map's edges. */
const MARGIN = 8;

/**
 * A point's card on the Map tab (app/lib/map/model.ts: mapCard): its
 * number with its status's pill, a live token's figures and its address,
 * next to its circle: on the right where it fits, else on the left, else
 * (a phone's narrow map) below it or above it, always inside the map and
 * never over its circle while there is room elsewhere. On a wide window
 * the card is drawn larger with the rest of the page (bench.css:
 * .map-card-box), while its place is in the map's own pixels, where the
 * scene puts its circle. It stays open while the mouse is on it, so its
 * address can be copied (`onEnter`, `onLeave`: map-canvas.tsx closes it a moment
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
    const across = (x: number) =>
      Math.max(MARGIN, Math.min(x, map.clientWidth - MARGIN - width));
    const down = (y: number) =>
      Math.max(MARGIN, Math.min(y, map.clientHeight - MARGIN - height));
    const right = spot.x + spot.radius + GAP;
    const left = spot.x - spot.radius - GAP - width;
    const below = spot.y + spot.radius + GAP;
    const above = spot.y - spot.radius - GAP - height;
    let place: [number, number];
    if (right + width <= map.clientWidth - MARGIN)
      place = [right, down(spot.y - height / 2)];
    else if (left >= MARGIN) place = [left, down(spot.y - height / 2)];
    else if (below + height <= map.clientHeight - MARGIN)
      place = [across(spot.x - width / 2), below];
    else if (above >= MARGIN) place = [across(spot.x - width / 2), above];
    // No room anywhere: as near as the map allows.
    else place = [across(right), down(spot.y - height / 2)];
    element.style.left = `${place[0]}px`;
    element.style.top = `${place[1]}px`;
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
      <div className="map-card-box map-glass">
        <div className="map-card-head">
          <b>{card.heading}</b>
          <span className={PILL[card.status]}>{STATUS_LABEL[card.status]}</span>
        </div>
        {card.figures && (
          <dl className="map-card-figures">
            {card.figures.map((figure) => (
              <div key={figure.label}>
                <dt>{figure.label}</dt>
                <dd className={figure.tone}>{figure.value}</dd>
              </div>
            ))}
          </dl>
        )}
        {card.note && (
          <p className="map-card-note">
            <LoadingSign label="Loading its figures" />
          </p>
        )}
        {card.mint && (
          <div className="map-card-addr">
            <CopyAddress address={card.mint} label="Token address" />
          </div>
        )}
      </div>
    </div>
  );
}
