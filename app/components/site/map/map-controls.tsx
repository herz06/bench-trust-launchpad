"use client";

const STROKE = {
  stroke: "currentColor",
  strokeWidth: 1.7,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

/**
 * The Map tab's buttons for the view, at the map's bottom right: zoom in,
 * zoom out, and back to the whole map as it first showed. The wheel, a
 * pinch and dragging do the same (scene.ts); these are for a mouse without
 * a wheel, and for whoever has lost the network from sight.
 */
export function MapControls({
  onZoom,
  onHome,
}: {
  onZoom: (direction: 1 | -1) => void;
  onHome: () => void;
}) {
  return (
    <div className="map-controls map-glass" role="group" aria-label="View">
      <button type="button" aria-label="Zoom in" onClick={() => onZoom(1)}>
        <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <path d="M9 4v10M4 9h10" {...STROKE} />
        </svg>
      </button>
      <button type="button" aria-label="Zoom out" onClick={() => onZoom(-1)}>
        <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <path d="M4 9h10" {...STROKE} />
        </svg>
      </button>
      <button type="button" aria-label="Show the whole map" onClick={onHome}>
        <svg viewBox="0 0 18 18" fill="none" aria-hidden="true">
          <path
            d="M3 6.5V4.5A1.5 1.5 0 0 1 4.5 3h2M11.5 3h2A1.5 1.5 0 0 1 15 4.5v2M15 11.5v2a1.5 1.5 0 0 1-1.5 1.5h-2M6.5 15h-2A1.5 1.5 0 0 1 3 13.5v-2"
            {...STROKE}
          />
          <circle cx="9" cy="9" r="2" {...STROKE} />
        </svg>
      </button>
    </div>
  );
}
