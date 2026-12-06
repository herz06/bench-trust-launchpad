import { notFound } from "next/navigation";
import { MapView } from "@/app/components/site/map-view";
import { mapShownTo } from "@/app/lib/map/access";
import { loadMe } from "@/app/lib/server/me";

export const metadata = { title: "Map" };

/**
 * The Map, for founders only until it opens to everyone
 * (app/lib/map/access.ts). Anyone else gets the site's "This page doesn't
 * exist." before anything of the map is rendered; a member who can't be
 * read counts as signed out (app/lib/server/me.ts: loadMe).
 */
export default async function Page() {
  if (!mapShownTo(await loadMe())) notFound();
  return <MapView />;
}
