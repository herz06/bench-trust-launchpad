import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { MePayload } from "../session/types";
import { mapShownTo } from "./access";

/**
 * Who sees the Map until it opens to everyone: founders only (access.ts).
 * The page, the header and the map's view are held to it here, by their
 * sources; the data route by its handler's tests, and nothing else reaching
 * the map by a walk of every source (app/lib/server/market-map.test.ts).
 */

const member = (founder: boolean): MePayload => ({
  handle: "lena",
  wallet: "So1Address",
  xHandle: "lena_x",
  benchHandle: "lena",
  name: "Lena",
  avatarUrl: null,
  tokenNumber: 7,
  network: true,
  founder,
  onboarded: true,
  terms: true,
  emailToConfirm: false,
  published: true,
});

const ROOT = path.resolve(import.meta.dir, "../../..");

/** A source without its comments, its white space made single. */
const codeOf = (file: string) =>
  readFileSync(path.join(ROOT, file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\s+/g, " ");

describe("who sees the Map", () => {
  test("a founder, and nobody else: not a visitor, not a member in the network with a public profile", () => {
    expect(mapShownTo(member(true))).toBe(true);
    expect(mapShownTo(member(false))).toBe(false);
    expect(mapShownTo(null)).toBe(false);
    // An answer from before the field: no founder.
    const older: Partial<MePayload> = member(true);
    delete older.founder;
    expect(mapShownTo(older as MePayload)).toBe(false);
  });

  test("the page: anyone else gets the site's page that doesn't exist, before the map is rendered", () => {
    // Word for word: a `try` around the check, say, would catch Next's
    // not-found signal and render the map for everyone.
    expect(codeOf("app/(site)/map/page.tsx").trim()).toBe(
      'import { notFound } from "next/navigation"; import { MapView } from "@/app/components/site/map-view"; import { mapShownTo } from "@/app/lib/map/access"; import { loadMe } from "@/app/lib/server/me"; export const metadata = { title: "Map" }; export default async function Page() { if (!mapShownTo(await loadMe())) notFound(); return <MapView />; }'
    );
  });

  test("the header: the Map tab is drawn for whoever sees the Map, and only from the filtered list", () => {
    const source = codeOf("app/components/site/app-shell.tsx");
    expect(source).toContain(
      'const shown = TABS.filter((item) => item.key !== "map" || mapShownTo(me));'
    );
    expect(source).toContain("{shown.map((item) => {");
    expect(source.match(/\bTABS\b/g)).toHaveLength(2);
  });

  test("the map's view asks for the map only while the session says founder, and shows nothing of it otherwise", () => {
    // A founder taken off the list while the page is open loses the map at
    // the browser's next read of who they are.
    const view = codeOf("app/components/site/map-view.tsx");
    expect(view).toContain("const shown = mapShownTo(me);");
    expect(view.match(/\buseMarketMap\([^)]*\)/g)).toEqual([
      "useMarketMap(shown)",
    ]);
    expect(view).toContain("if (!shown) body = null;");
    expect(view).toContain("{shown && <MapLegend model={model} />}");
    const hook = codeOf("app/lib/hooks/use-market.ts");
    expect(hook).toContain('shown ? (["market", "map"] as const) : null,');
    expect(hook).toContain("map: shown ? (data ?? null) : null,");
  });
});
