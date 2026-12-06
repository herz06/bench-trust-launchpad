"use client";

import dynamic from "next/dynamic";
import { useMemo } from "react";
import { useMarketMap, useMarketTokens } from "@/app/lib/hooks/use-market";
import { usePeople } from "@/app/lib/hooks/use-people";
import { mapShownTo } from "@/app/lib/map/access";
import { mapModel } from "@/app/lib/map/model";
import { useSession } from "@/app/lib/session/session";
import { AppShell } from "./app-shell";
import { LoadingSign } from "./bench-ui";
import { MapLegend } from "./map/map-legend";

/** The map's middle while it loads: the site's small turning ring. */
function Loading() {
  return (
    <div className="map-note">
      <LoadingSign label="Loading the map" />
    </div>
  );
}

/** three.js is large: it comes only with this page, and only in the browser. */
const MapCanvas = dynamic(() => import("./map/map-canvas"), {
  ssr: false,
  loading: Loading,
});

/**
 * The Map tab (docs/README__Bench.md, Map): every token and every member
 * with a connection as a circle, by TT number, and every connection as a
 * line, in three dimensions, over the whole window between the header and
 * the footer (bench.css: .v-map). A circle's size follows what its owner
 * is trusted with; who is behind a number is drawn by picture where the
 * viewer may see them, as on the Trade page (app/lib/map/model.ts). The
 * counts and the key float at the top left (map/map-legend.tsx). For
 * founders only until it opens to everyone: the page renders it for nobody
 * else (app/lib/map/access.ts).
 */
export function MapView() {
  const { me } = useSession();
  // The page is rendered for a founder alone; should the session stop
  // saying so (taken off the list while the page is open), the map goes at
  // once and isn't asked for again.
  const shown = mapShownTo(me);
  const viewer = me?.tokenNumber ?? null;
  const { people } = usePeople();
  const { map, error } = useMarketMap(shown);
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
  if (!shown) body = null;
  else if (model === null)
    body =
      map === null && error ? (
        <p className="map-note" role="status">
          The map can&rsquo;t be read right now. Trying again.
        </p>
      ) : (
        <Loading />
      );
  else if (model.points.length === 0)
    body = <p className="map-note">No tokens on the map yet.</p>;
  else body = <MapCanvas model={model} />;

  return (
    <AppShell view="map">
      <section role="tabpanel" aria-label="Map" className="map">
        {body}
        {shown && <MapLegend model={model} />}
      </section>
    </AppShell>
  );
}
