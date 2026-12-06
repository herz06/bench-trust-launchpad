import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import type { MePayload } from "../session/types";
import { mapShownTo } from "./access";

/**
 * Who sees the Map until it opens to everyone: founders only (access.ts).
 * The page and the header are held to it here, by their sources; the data
 * route by its handler's tests (app/lib/server/market-map.test.ts).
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
    const source = codeOf("app/(site)/map/page.tsx");
    const gate = source.indexOf("if (!mapShownTo(await loadMe())) notFound();");
    expect(gate).toBeGreaterThan(-1);
    expect(source.indexOf("return <MapView />;")).toBeGreaterThan(gate);
    expect(source.match(/<MapView\b/g)).toHaveLength(1);
  });

  test("the header: the Map tab is drawn for whoever sees the Map, and only from the filtered list", () => {
    const source = codeOf("app/components/site/app-shell.tsx");
    expect(source).toContain(
      'const shown = TABS.filter((item) => item.key !== "map" || mapShownTo(me));'
    );
    expect(source).toContain("{shown.map((item) => {");
    expect(source.match(/\bTABS\b/g)).toHaveLength(2);
  });
});
