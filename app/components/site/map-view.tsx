"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";
import { useMarketMap, useMarketTokens } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { mapModel } from "@/app/lib/map/model";
import { useSession } from "@/app/lib/session/session";
import { AppShell } from "./app-shell";

/** three.js is large: it comes only with this page, and only in the browser. */
const MapCanvas = dynamic(() => import("./map/map-canvas"), {
  ssr: false,
  loading: () => (
    <p className="map-note" role="status">
      Loading…
    </p>
  ),
});

/** "1 token", "12 tokens", "20,000+ connections". */
function count(n: number, one: string, more: string, cut = false): string {
  return `${n.toLocaleString("en-US")}${cut ? "+" : ""} ${n === 1 && !cut ? one : more}`;
}

/**
 * The Map tab (docs/README__Bench.md, Map): every token and every member
 * with a connection as a circle, by TT number, and every connection as a
 * line, in three dimensions. A circle's size follows what its owner is
 * trusted with; who is behind a number is drawn by picture where the viewer
 * may see them, as on the Trade page (app/lib/map/model.ts). Open to
 * everyone, signed in or not.
 */
export function MapView() {
  const { me } = useSession();
  const viewer = me?.tokenNumber ?? null;
  const { people } = usePeople();
  const { map, error } = useMarketMap();
  const { market, error: marketError } = useMarketTokens();
  // The circles' sizes come with the live tokens' figures: the map is laid
  // out once those are in (or can't be had), so no circle grows over its
  // neighbours afterwards.
  const ready = map !== null && (market !== null || marketError !== undefined);
  const model = useMemo(
    () =>
      ready && map !== null ? mapModel({ map, market, people, viewer }) : null,
    [ready, map, market, people, viewer]
  );

  let body;
  if (model === null)
    body = (
      <p className="map-note" role="status">
        {map === null && error
          ? "The map can’t be read right now. Trying again."
          : "Loading…"}
      </p>
    );
  else if (model.points.length === 0)
    body = <p className="map-note">No tokens on the map yet.</p>;
  else body = <MapCanvas model={model} />;

  return (
    <AppShell view="map">
      <section role="tabpanel" aria-label="Map" className="map">
        <div className="map-head">
          <p className="map-legend">
            Each circle is a token, sized by what its owner is trusted with.
            Lines are connections. Drag to turn, scroll or pinch to zoom.
          </p>
          <p className="map-count num">
            {model
              ? `${count(model.tokens, "token", "tokens")} · ${count(
                  model.lines.length,
                  "connection",
                  "connections",
                  !model.complete
                )}`
              : "…"}
          </p>
        </div>
        {body}
      </section>
    </AppShell>
  );
}
