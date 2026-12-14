import "./test-env";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { handleMe } from "./auth-handlers";
import {
  handleAnnounceClosingSoon,
  handleClosingSoon,
  type ClosingSoonHandlerDependencies,
} from "./closing-soon-handlers";
import { handleFoundersMap } from "./market-map-handlers";
import { handleMyTokenHolders } from "./my-token-handlers";
import { handleMyPeople } from "./people-handlers";
import { handlePublishProfile } from "./profile-handlers";
import { TEST_APP_ORIGIN } from "./test-env";
import { handleOwnTrustLevel } from "./trust-level-handlers";

/**
 * Two rules about where a route may live, checked against the sources
 * (docs/docs-index.md, step 9: a person is never sent together with a
 * wallet):
 *
 * - **Nothing under /api/market/ reads a session.** Those routes answer the
 *   same to everyone and may be cached by anyone, so nothing they load, at
 *   any depth, may be the session's code or read a request's cookies or
 *   headers.
 * - **Everything under /api/me/ is one member's own.** Each route there
 *   returns what a handler listed here returns, and those answer
 *   `private, no-store` whatever they say. So does everything under
 *   /api/profile/ and /api/my-token/, the owner's own routes of their
 *   profile page.
 *
 * A new route under any of these paths fails here until it keeps to its
 * rule.
 */

const ROOT = path.resolve(import.meta.dir, "../../..");
const relative = (file: string) =>
  path.relative(ROOT, file).split(path.sep).join("/");

/** Every `route.ts` under `directory`, as paths from the repo's root. */
function routeFiles(directory: string): string[] {
  const found: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const file = path.join(current, name);
      if (statSync(file).isDirectory()) walk(file);
      else if (/^route\.tsx?$/.test(name)) found.push(relative(file));
    }
  };
  walk(path.join(ROOT, directory));
  return found.sort();
}

/** A source without its comments: what it does, not what it says about itself. */
const codeOf = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

/** What a source imports: every `from "…"`, bare `import "…"` and `import("…")`. */
function importsOf(source: string): string[] {
  const found = new Set<string>();
  const patterns = [
    /\b(?:import|export)\b[^;'"]*?\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of patterns)
    for (const match of source.matchAll(pattern)) found.add(match[1]);
  return [...found];
}

/** The file an import of the app's own code names, from the repo's root; null for a package. */
function resolve(from: string, specifier: string): string | null {
  let base: string;
  if (specifier.startsWith("@/")) base = path.join(ROOT, specifier.slice(2));
  else if (specifier.startsWith("."))
    base = path.resolve(path.dirname(path.join(ROOT, from)), specifier);
  else return null;
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ]) {
    if (existsSync(candidate) && statSync(candidate).isFile())
      return relative(candidate);
  }
  throw new Error(`${from} imports ${specifier}, which names no file`);
}

/**
 * Everything `entry` loads, followed through the app's own code: the files,
 * and the packages they import.
 */
function loadedBy(entry: string): {
  files: Set<string>;
  packages: Set<string>;
} {
  const files = new Set<string>();
  const packages = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    if (!/\.tsx?$/.test(file)) continue;
    for (const specifier of importsOf(
      readFileSync(path.join(ROOT, file), "utf8")
    )) {
      const resolved = resolve(file, specifier);
      if (resolved === null) packages.add(specifier);
      else queue.push(resolved);
    }
  }
  return { files, packages };
}

describe("how this test reads sources", () => {
  test("it finds every kind of import", () => {
    expect(
      importsOf(`
        import "server-only";
        import { a } from "./a";
        import type { B } from "../b";
        import c, {
          d,
        } from "@/app/c";
        export { e } from './e';
        export * from "./f";
        const g = await import("./g");
      `).sort()
    ).toEqual(
      ["server-only", "./a", "../b", "@/app/c", "./e", "./f", "./g"].sort()
    );
  });

  test("it leaves comments out of what a source does", () => {
    expect(
      codeOf(`
        /** Nothing is taken from the request. */
        // request.headers
        export async function GET() {
          return handle(deps); // as it is
        }
      `).replace(/\s+/g, " ")
    ).toBe(
      " export async function GET() { return handle(deps); // as it is } "
    );
  });

  test("it follows a route to the modules behind it", () => {
    const { files, packages } = loadedBy("app/api/me/route.ts");
    // The member's own route does reach the session, and through it the
    // request's cookies: what the market's routes must not.
    expect(files).toContain("app/lib/server/session.ts");
    expect(packages).toContain("next/headers");
  });
});

describe("the routes under /api/market/", () => {
  const routes = routeFiles("app/api/market");

  test("there are the ten", () => {
    expect(routes).toEqual([
      "app/api/market/leaderboard/route.ts",
      "app/api/market/leaderboard/values/route.ts",
      "app/api/market/people/route.ts",
      "app/api/market/sol-usd/hours/route.ts",
      "app/api/market/tokens/[number]/connections/route.ts",
      "app/api/market/tokens/[number]/holders/route.ts",
      "app/api/market/tokens/[number]/participants/route.ts",
      "app/api/market/tokens/[number]/route.ts",
      "app/api/market/tokens/[number]/trades/route.ts",
      "app/api/market/tokens/route.ts",
    ]);
  });

  test("nothing they load is the session's code, or reads a request's cookies or headers", () => {
    for (const route of routes) {
      const { files, packages } = loadedBy(route);
      const sessions = [...files].filter(
        (file) =>
          /(^|\/)session(\.|\/|-)/.test(file) ||
          file.startsWith("app/lib/session/") ||
          file === "app/lib/server/me.ts" ||
          file === "app/lib/server/auth-handlers.ts" ||
          file === "app/lib/server/people-runtime.ts"
      );
      expect({ route, sessions }).toEqual({ route, sessions: [] });
      expect({ route, headers: packages.has("next/headers") }).toEqual({
        route,
        headers: false,
      });
      // And the modules they do load are the market's own.
      expect(files).toContain("app/lib/server/market-runtime.ts");
    }
    // Reading every module each route loads takes a few seconds on a slow
    // disk: more than a test gets by default.
  }, 30_000);

  /**
   * What a market route reads of a request besides its path: which page is
   * asked for, the trades route's cursor and the leaderboard's offset and
   * limit, and the hours SOL's past prices are asked for. Nothing that says
   * who asks.
   */
  const QUERY: Record<string, readonly string[]> = {
    "app/api/market/tokens/[number]/trades/route.ts": ["before"],
    "app/api/market/leaderboard/route.ts": ["offset", "limit"],
    "app/api/market/sol-usd/hours/route.ts": ["at"],
  };

  test("a route takes nothing from the request but what its path names, and a page's place in a list", () => {
    for (const route of routes) {
      let source = codeOf(readFileSync(path.join(ROOT, route), "utf8"));
      for (const query of QUERY[route] ?? []) {
        // Read once, by its name, and nothing else of the URL.
        const read = `new URL(request.url).searchParams.get("${query}")`;
        expect({ route, query, reads: source.split(read).length - 1 }).toEqual({
          route,
          query,
          reads: 1,
        });
        source = source.replace(read, "");
      }
      // The request itself is never looked at: no cookie, header, query or body.
      expect({ route, reads: /\brequest\s*\./.test(source) }).toEqual({
        route,
        reads: false,
      });
      expect({
        route,
        reads: /\b(cookies|headers|searchParams|nextUrl)\b/.test(source),
      }).toEqual({ route, reads: false });
    }
  });
});

describe("the routes under /api/me/", () => {
  /** Each route's handler, and that handler asked by nobody signed in. */
  const ROUTES: Record<
    string,
    { handler: string; signedOut(): Promise<Response> }
  > = {
    "app/api/me/route.ts": {
      handler: "handleMe",
      signedOut: () =>
        handleMe({
          sessionUser: async () => null,
          memberWallet: async () => null,
          isNetworkMember: async () => false,
          isFounder: () => false,
          acceptedTerms: async () => false,
          emailToConfirm: async () => false,
        }),
    },
    "app/api/me/map/route.ts": {
      handler: "handleFoundersMap",
      signedOut: () =>
        handleFoundersMap({
          member: async () => null,
          isFounder: () => true,
          map: async () => {
            throw new Error("the map was read for nobody");
          },
        }),
    },
    "app/api/me/people/route.ts": {
      handler: "handleMyPeople",
      signedOut: () =>
        handleMyPeople({
          sessionUser: async () => null,
          allow: () => true,
          owners: async () => null,
          knownPeople: async () => [],
          sharedConnections: async () => new Map(),
        }),
    },
    "app/api/me/trusted-sale/level/route.ts": {
      handler: "handleOwnTrustLevel",
      signedOut: () =>
        handleOwnTrustLevel(
          new Request(`${TEST_APP_ORIGIN}/api/me/trusted-sale/level`, {
            method: "POST",
            headers: { origin: TEST_APP_ORIGIN },
            body: JSON.stringify({ mint: "x", seal: "y" }),
          }),
          {
            sameOrigin: () => true,
            sessionUser: async () => null,
            allow: () => true,
            memberWallet: async () => null,
            ownLevel: async () => null,
          }
        ),
    },
  };

  test("every route there is one of these", () => {
    expect(routeFiles("app/api/me")).toEqual(Object.keys(ROUTES).sort());
  });

  test("a route returns what its handler returns, and nothing of its own", () => {
    for (const [route, { handler }] of Object.entries(ROUTES)) {
      const source = codeOf(readFileSync(path.join(ROOT, route), "utf8"));
      const returns = [...source.matchAll(/\breturn\b[^;]*;/g)].map(
        ([statement]) => statement.replace(/\s+/g, " ")
      );
      expect({ route, returns: returns.length }).toEqual({ route, returns: 1 });
      expect(returns[0]).toStartWith(`return ${handler}(`);
      expect({ route, own: /\bResponse\b/.test(source) }).toEqual({
        route,
        own: false,
      });
      // Answered on every request, never at build time.
      expect(source).toContain('export const dynamic = "force-dynamic";');
    }
  });

  test("without a session a handler answers 401, private and kept by nobody", async () => {
    for (const [route, { signedOut }] of Object.entries(ROUTES)) {
      const response = await signedOut();
      expect({ route, status: response.status }).toEqual({
        route,
        status: 401,
      });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });
});

describe("the routes under /api/profile/ and /api/my-token/", () => {
  /** The "closing soon" routes' dependencies with nobody signed in: nothing past the session may be asked. */
  const closingSoonSignedOut = (): ClosingSoonHandlerDependencies => {
    const never = () => {
      throw new Error("asked past the session");
    };
    return {
      sameOrigin: () => true,
      member: async () => null,
      isNetworkMember: async () => never(),
      allow: never,
      memberWallet: async () => never(),
      saleOf: async () => never(),
      press: async () => never(),
      until: async () => never(),
      recipients: async () => never(),
      mail: never,
      now: () => 0,
      closesPaused: never,
    };
  };

  /** Each route's handler, and that handler asked by nobody signed in. */
  const ROUTES: Record<
    string,
    { handler: string; signedOut(): Promise<Response> }
  > = {
    "app/api/my-token/closing-soon/announce/route.ts": {
      handler: "handleAnnounceClosingSoon",
      signedOut: () =>
        handleAnnounceClosingSoon(
          new Request(`${TEST_APP_ORIGIN}/api/my-token/closing-soon/announce`, {
            method: "POST",
            headers: { origin: TEST_APP_ORIGIN },
            body: "{}",
          }),
          closingSoonSignedOut()
        ),
    },
    "app/api/my-token/closing-soon/route.ts": {
      handler: "handleClosingSoon",
      signedOut: () => handleClosingSoon(closingSoonSignedOut()),
    },
    "app/api/my-token/holders/route.ts": {
      handler: "handleMyTokenHolders",
      signedOut: () =>
        handleMyTokenHolders({
          member: async () => null,
          isNetworkMember: async () => true,
          allow: () => true,
          memberWallet: async () => null,
          ownToken: async () => null,
          holders: async () => null,
          depositors: async () => ({ wallets: new Set(), settled: false }),
          partyNumbers: async () => new Map(),
        }),
    },
    "app/api/profile/publish/route.ts": {
      handler: "handlePublishProfile",
      signedOut: () =>
        handlePublishProfile(
          new Request(`${TEST_APP_ORIGIN}/api/profile/publish`, {
            method: "POST",
            headers: { origin: TEST_APP_ORIGIN },
            body: "{}",
          }),
          {
            sameOrigin: () => true,
            member: async () => null,
            isNetworkMember: async () => true,
            allow: () => true,
            publish: async () => new Date(),
          }
        ),
    },
  };

  test("every route there is one of these", () => {
    expect([
      ...routeFiles("app/api/my-token"),
      ...routeFiles("app/api/profile"),
    ]).toEqual(Object.keys(ROUTES).sort());
  });

  test("a route returns what its handler returns, and nothing of its own", () => {
    for (const [route, { handler }] of Object.entries(ROUTES)) {
      const source = codeOf(readFileSync(path.join(ROOT, route), "utf8"));
      const returns = [...source.matchAll(/\breturn\b[^;]*;/g)].map(
        ([statement]) => statement.replace(/\s+/g, " ")
      );
      expect({ route, returns: returns.length }).toEqual({ route, returns: 1 });
      expect(returns[0]).toStartWith(`return ${handler}(`);
      expect({ route, own: /\bResponse\b/.test(source) }).toEqual({
        route,
        own: false,
      });
      expect(source).toContain('export const dynamic = "force-dynamic";');
    }
  });

  test("they read the session, as a member's own route does: none of them is a market route", () => {
    for (const route of Object.keys(ROUTES)) {
      expect(route.startsWith("app/api/market/")).toBe(false);
      expect(loadedBy(route).files).toContain("app/lib/server/session.ts");
    }
    // Each route's walk reads its files from the disk again: on a slow disk
    // (a Windows drive under WSL) that takes more than bun's 5 seconds.
  }, 30_000);

  test("without a session a handler answers 401, private and kept by nobody", async () => {
    for (const [route, { signedOut }] of Object.entries(ROUTES)) {
      const response = await signedOut();
      expect({ route, status: response.status }).toEqual({
        route,
        status: 401,
      });
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
  });
});
