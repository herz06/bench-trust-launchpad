"use client";

import { useState } from "react";
import type { MapModel } from "@/app/lib/map/model";
import { money } from "@/app/lib/money";

/** "24", "1,204", "20,000+" for a list that was cut. */
function figure(n: number, cut = false): string {
  return `${n.toLocaleString("en-US")}${cut ? "+" : ""}`;
}

function Chevron() {
  return (
    <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path
        d="M4 6l4 4 4-4"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * The Map tab's key (docs/README__Bench.md, Map), at the map's top left
 * (the user, 2026-12-05: "The nr of tokens and connections above, then
 * legend defining circle, connection and size", "in the top left corner"):
 * how many tokens and connections the map has, then what each thing drawn
 * means, with a sample drawn as the map draws it (bench.css: .map-ring,
 * .map-line) and, where it counts something, how many there are. A
 * signed-in member's own circle and lines get a row of their own. On a
 * phone the key folds into the counts and a button that opens it.
 */
export function MapLegend({ model }: { model: MapModel | null }) {
  const [open, setOpen] = useState(false);
  const self = model?.points.some((point) => point.self) ?? false;
  return (
    <aside
      className="map-legend map-glass"
      aria-label="Map key"
      data-open={open ? "" : undefined}
    >
      <div className="map-legend-counts">
        <div>
          <small>Tokens</small>
          <b className="num">{model ? figure(model.tokens) : "–"}</b>
        </div>
        <div>
          <small>Connections</small>
          <b className="num">
            {model ? figure(model.lines.length, !model.complete) : "–"}
          </b>
        </div>
      </div>
      <button
        type="button"
        className="map-legend-toggle"
        aria-expanded={open}
        aria-controls="map-key"
        onClick={() => setOpen((was) => !was)}
      >
        Key
        <Chevron />
      </button>
      <div className="map-key" id="map-key">
        <ul>
          <li>
            <span className="map-swatch" aria-hidden="true">
              <i className="map-ring live" />
            </span>
            Live token
            {model && <em className="num">{figure(model.counts.live)}</em>}
          </li>
          <li>
            <span className="map-swatch" aria-hidden="true">
              <i className="map-ring sale" />
            </span>
            Trusted Sale
            {model && <em className="num">{figure(model.counts.sale)}</em>}
          </li>
          <li>
            <span className="map-swatch" aria-hidden="true">
              <i className="map-ring none" />
            </span>
            No token yet
            {model && <em className="num">{figure(model.counts.none)}</em>}
          </li>
          <li>
            <span className="map-swatch" aria-hidden="true">
              <i className="map-line" />
            </span>
            Connection
          </li>
          <li>
            <span className="map-swatch" aria-hidden="true">
              <i className="map-ring s1" />
              <i className="map-ring s2" />
              <i className="map-ring s3" />
            </span>
            <span className="map-key-two">
              Size: trusted with
              {model?.largest && (
                <small className="num">up to {money(model.largest)}</small>
              )}
            </span>
          </li>
          {self && (
            <>
              <li>
                <span className="map-swatch" aria-hidden="true">
                  <i className="map-ring you" />
                </span>
                You
              </li>
              <li>
                <span className="map-swatch" aria-hidden="true">
                  <i className="map-line mine" />
                </span>
                Your connections
              </li>
            </>
          )}
        </ul>
        <p className="map-hint">
          <span className="fine">Drag to turn · Scroll to zoom</span>
          <span className="coarse">Drag to turn · Pinch to zoom</span>
        </p>
      </div>
    </aside>
  );
}
