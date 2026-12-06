import type { MePayload } from "../session/types";

/**
 * Who may see the Map: founders only, until it opens to everyone
 * (docs/docs-index.md, step 49; decided 2026-12-06). The page answers
 * anyone else as if there were no such page (app/(site)/map/page.tsx), the
 * header shows them no tab (app-shell.tsx), and its data refuses them
 * (app/lib/server/market-map-handlers.ts). `founder` comes from the server
 * (app/lib/server/me.ts), which keeps the list.
 */
export function mapShownTo(me: MePayload | null): boolean {
  return me?.founder === true;
}
